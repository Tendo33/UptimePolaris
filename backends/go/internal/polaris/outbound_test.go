package polaris

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/miekg/dns"
	"github.com/quic-go/quic-go/http3"
	"golang.org/x/net/http2"
)

func proxyFixture(t *testing.T, endpoint string, bypass ...string) outboundConfig {
	t.Helper()
	config := Object{"default": "edge", "proxies": Object{"edge": endpoint}, "no_proxy": bypass}
	path := filepath.Join(t.TempDir(), "proxies.json")
	if err := os.WriteFile(path, []byte(encode(config)), 0600); err != nil {
		t.Fatal(err)
	}
	policy, err := readOutboundConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	return policy
}

func TestOutboundConfiguration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "proxies.json")
	for _, raw := range []string{
		`null`, `{}`, `{"default":"typo","proxies":{"east":"https://proxy.example:443"}}`,
		`{"default":"east","proxies":{"east":"ftp://host:21"}}`,
		`{"default":"east","proxies":{"east":"http://host:0"}}`,
		`{"default":"east","proxies":{"east":"https://host:443/path"}}`,
		`{"default":"east","proxies":{"east":"socks5://user@host:1080"}}`,
		`{"default":"direct","proxies":{"direct":"http://host:8080"}}`,
		`{"default":"edge","proxies":{"edge":"http://host:8080"},"no_proxy":["https://host/"]}`,
		`{"default":"edge","proxies":{"edge":"http://host:8080"},"no_proxy":["invalid:99999"]}`,
		`{"default":"edge","proxies":{"edge":"http://host:8080"},"unexpected":true}`,
	} {
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := readOutboundConfig(path); err == nil || strings.Contains(err.Error(), "private") {
			t.Fatalf("invalid policy: %v", err)
		}
	}
	cfg := DefaultConfig()
	cfg.DataDir = dir
	cfg.OutboundProxyFile = path
	if app, err := New(context.Background(), cfg); err == nil {
		_ = app.Close()
		t.Fatal("invalid policy did not block startup")
	}
	r := proxyFixture(t, "socks5://[::1]:1080", "*.example.org", "127.0.0.0/8", "[::1]:4000", "internal:80").global()
	for _, tc := range []struct {
		host, port string
		via        bool
	}{
		{"www.example.org.", "443", false}, {"EXAMPLE.ORG", "80", false}, {"notexample.org", "80", true},
		{"127.0.0.4", "80", false}, {"::1", "4000", false}, {"::1", "4001", true}, {"internal", "80", false}, {"internal", "443", true},
	} {
		if r.usesProxy(tc.host, tc.port) != tc.via {
			t.Error(tc)
		}
	}
}

func TestOutboundStartup(t *testing.T) {
	endpoint := middlewareMock(t, func(c net.Conn) {
		req, err := http.ReadRequest(bufio.NewReader(c))
		if err != nil || req.Method != "CONNECT" || req.Host != "check.invalid:443" {
			t.Error("configured proxy not used")
			return
		}
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\nready")
	})
	cfg := DefaultConfig()
	cfg.DataDir = t.TempDir()
	cfg.BasePath = "/ops/polaris/"
	cfg.OutboundProxyFile = filepath.Join(t.TempDir(), "outbound.json")
	policy := Object{"default": "office", "proxies": Object{"office": "http://" + endpoint, "branch": "socks5://relay.invalid:1080"}, "no_proxy": []string{"localhost", "127.0.0.0/8", "::1", "internal.example.com:443"}}
	if err := os.WriteFile(cfg.OutboundProxyFile, []byte(encode(policy)), 0600); err != nil {
		t.Fatal(err)
	}
	s := openTestServer(t, cfg)
	code, caps := s.request(t, "GET", "/ops/polaris/api/capabilities", nil, false)
	expectStatus(t, code, 200, caps)
	if object(caps["monitoring"])["outboundProxies"] != true || strings.Contains(encode(caps), "office") || strings.Contains(encode(caps), endpoint) {
		t.Fatal("unexpected public proxy metadata")
	}
	got := s.app.probe(probeTestDeadline(t), Object{"type": "tcp", "target": "check.invalid:443", "timeout_ms": 1500, "options_json": encode(Object{"expect": "ready"})})
	if got.Status != 1 {
		t.Fatal(got)
	}
}

func TestOutboundMonitorAndChannelAPI(t *testing.T) {
	s := newTestServer(t)
	var hits atomic.Int32
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1); w.WriteHeader(200) }))
	defer origin.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" || r.Header.Get("Proxy-Authorization") == "" {
			t.Error("missing authenticated CONNECT")
		}
		w.WriteHeader(407)
		_, _ = io.WriteString(w, "upstream private response")
	}))
	defer proxy.Close()
	endpoint := &url.URL{Scheme: "http", Host: proxy.Listener.Addr().String(), User: url.UserPassword("operator", "private")}
	policy := proxyFixture(t, endpoint.String())
	policy.profiles["branch"] = proxyFixture(t, "socks5://127.0.0.1:1099").global()
	s.app.outbound = policy
	code, result := s.request(t, "GET", "/api/admin/outbound-proxies", nil, false)
	expectStatus(t, code, 401, result)
	code, result = s.request(t, "GET", "/api/admin/outbound-proxies", nil, true)
	expectStatus(t, code, 200, result)
	if str(result, "default") != "edge" || len(array(result["proxies"])) != 2 || strings.Contains(encode(result), "127.0.0.1") || strings.Contains(encode(result), "private") {
		t.Fatal("unexpected profile list")
	}
	for _, tc := range []struct {
		kind, target string
		options      Object
		problem      string
	}{
		{"tcp", "example.org:22", Object{"outboundProxy": "lost"}, "outbound_proxy_invalid"},
		{"http", origin.URL, Object{"outboundProxy": "http://other.example:80"}, "outbound_proxy_invalid"},
		{"udp", "example.org:123", Object{}, "outbound_proxy_udp_required"},
		{"dns", "example.org", Object{}, "outbound_proxy_resolver_required"},
		{"dns", "example.org", Object{"dns": Object{"resolver": "192.0.2.1:53"}}, "outbound_proxy_udp_required"},
		{"http", "https://example.org", Object{"httpVersion": "3"}, "outbound_proxy_udp_required"},
		{"http", origin.URL, Object{"outboundProxy": true}, "outbound_proxy_invalid"},
	} {
		for _, path := range []string{"/api/monitors", "/api/monitors/check"} {
			code, result = s.request(t, "POST", path, Object{"name": "fixture", "type": tc.kind, "target": tc.target, "options_json": tc.options}, true)
			expectStatus(t, code, 400, result)
			if str(result, "error") != tc.problem {
				t.Errorf("%v: %v", tc, result)
			}
		}
	}
	for _, tc := range []struct {
		option string
		status int64
	}{{"", 0}, {"direct", 1}, {"edge", 0}} {
		options := Object{}
		if tc.option != "" {
			options["outboundProxy"] = tc.option
		}
		code, result = s.request(t, "POST", "/api/monitors/check", Object{"name": "fixture", "type": "http", "target": origin.URL, "options_json": options}, true)
		expectStatus(t, code, 200, result)
		if integer(result, "status") != tc.status || strings.Contains(encode(result), "private") || tc.status == 0 && !strings.Contains(str(result, "message"), "outbound proxy") {
			t.Fatal(result)
		}
	}
	if hits.Load() != 1 {
		t.Fatal("a failed proxy fell back to a direct request")
	}
	id := s.createMonitor(t, "udp", "example.org:53", Object{"outboundProxy": "branch"})
	code, result = s.request(t, "GET", "/api/monitors", nil, true)
	expectStatus(t, code, 200, result)
	if !strings.Contains(encode(result), "branch") || strings.Contains(encode(result), "private") {
		t.Fatal("monitor route not preserved")
	}
	delete(policy.profiles, "branch")
	code, result = s.request(t, "POST", "/api/monitors/"+id+"/check", nil, true)
	expectStatus(t, code, 200, result)
	if !strings.Contains(encode(result), "outbound proxy unavailable") {
		t.Fatal(result)
	}
	code, result = s.request(t, "PUT", "/api/monitors/"+id, Object{"active": false}, true)
	expectStatus(t, code, 200, result)
	channel := Object{"name": "Outbound", "type": "webhook", "config": Object{"url": "https://notify.invalid/event"}, "group_ids": []string{}, "outbound_proxy": "missing"}
	code, result = s.request(t, "POST", "/api/notifications", channel, true)
	expectStatus(t, code, 400, result)
	channel["outbound_proxy"] = "edge"
	code, result = s.request(t, "POST", "/api/notifications", channel, true)
	expectStatus(t, code, 201, result)
	path := "/api/notifications/" + str(result, "id")
	code, result = s.request(t, "GET", "/api/notifications", nil, true)
	expectStatus(t, code, 200, result)
	if str(object(array(result["channels"])[0]), "outbound_proxy") != "edge" {
		t.Fatal(result)
	}
	code, result = s.request(t, "POST", path+"/test", nil, true)
	expectStatus(t, code, 200, result)
	if result["ok"] != false || !strings.Contains(str(result, "error"), "outbound proxy") || strings.Contains(encode(result), "private") {
		t.Fatal(result)
	}
	code, result = s.request(t, "PUT", path, Object{"outbound_proxy": ""}, true)
	expectStatus(t, code, 200, result)
	code, result = s.request(t, "GET", "/api/notifications", nil, true)
	if code != 200 || str(object(array(result["channels"])[0]), "outbound_proxy") != "" {
		t.Fatal(result)
	}
}

// Terminate requests inside these loopback fixtures. They never forward to a requested host.
// 回环夹具自行响应，不向请求中的地址转发。
func TestOutboundCONNECT(t *testing.T) {
	for _, mode := range []string{"http", "https", "untrusted"} {
		t.Run(mode, func(t *testing.T) {
			cfg, roots := middlewareTestTLS(t)
			cfg.NextProtos = nil
			endpoint := middlewareMock(t, func(conn net.Conn) {
				if mode != "http" {
					conn = tls.Server(conn, cfg)
				}
				reader := bufio.NewReader(conn)
				req, err := http.ReadRequest(reader)
				if mode == "untrusted" {
					if err == nil {
						t.Error("unexpected CONNECT before trust")
					}
					return
				}
				if err != nil || req.Method != "CONNECT" || req.Host != "monitor.invalid:80" || req.Header.Get("Proxy-Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte("fixture:p@ss")) {
					t.Error("incorrect CONNECT")
					return
				}
				_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
				req, err = http.ReadRequest(reader)
				if err != nil || req.URL.Path != "/ready" || req.Header.Get("Proxy-Authorization") != "" {
					t.Error("incorrect tunneled request")
					return
				}
				_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nready")
			})
			scheme := "https"
			if mode == "http" {
				scheme = "http"
			}
			r := proxyFixture(t, scheme+"://"+"fixture"+":"+"p%40ss"+"@"+endpoint).global()
			if mode == "https" {
				r.proxyTLS.RootCAs = roots
			}
			m := Object{"target": "http://monitor.invalid/ready", "keyword": "ready", "expected_status": "200"}
			res, err := probeHTTP(withOutbound(probeTestDeadline(t), r), m, Object{})
			if mode == "untrusted" {
				if err == nil || !strings.Contains(err.Error(), "outbound proxy") {
					t.Error(err)
				}
				return
			}
			if err != nil || res.StatusCode != 200 {
				t.Fatal(res, err)
			}
		})
	}
	t.Run("banner", func(t *testing.T) {
		proxy := middlewareMock(t, func(c net.Conn) {
			if _, err := http.ReadRequest(bufio.NewReader(c)); err == nil {
				_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\nfixture-banner")
			}
		})
		ctx := withOutbound(probeTestDeadline(t), proxyFixture(t, "http://"+proxy).global())
		if err := probeSocket(ctx, Object{"type": "tcp", "target": "service.invalid:110"}, Object{"expect": "fixture-banner"}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("websocket", func(t *testing.T) {
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hijacker := w.(http.Hijacker)
			conn, stream, _ := hijacker.Hijack()
			defer conn.Close()
			_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
			req, err := http.ReadRequest(stream.Reader)
			if err != nil || r.Host != "ws.invalid:80" || !websocket.IsWebSocketUpgrade(req) {
				t.Error("missing WebSocket upgrade")
				return
			}
			// Use the local fixture's server side upgrade on a real socket.
			key := req.Header.Get("Sec-WebSocket-Key")
			h := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
			_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: "+base64.StdEncoding.EncodeToString(h[:])+"\r\n\r\n")
		}))
		defer proxy.Close()
		ctx := withOutbound(probeTestDeadline(t), proxyFixture(t, proxy.URL).global())
		if err := probeWebSocket(ctx, Object{"target": "ws://ws.invalid/path", "timeout_ms": 1500}, Object{}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("pinning", func(t *testing.T) {
		proxy := middlewareMock(t, func(c net.Conn) {
			req, err := http.ReadRequest(bufio.NewReader(c))
			if err != nil || req.Host != "1.1.1.1:443" {
				t.Error("unverified destination passed to proxy")
				return
			}
			_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
		})
		r := proxyFixture(t, "http://"+proxy).global()
		ctx := withOutbound(probeTestDeadline(t), r)
		var mixed = true
		dial := publicAddressDialer(func(context.Context, string, string) ([]netip.Addr, error) {
			ips := []netip.Addr{netip.MustParseAddr("1.1.1.1")}
			if mixed {
				ips = append(ips, netip.MustParseAddr("127.0.0.1"))
			}
			return ips, nil
		}, dialPinnedOutbound)
		if _, err := dial(ctx, "tcp", "fixture.invalid:443"); err == nil {
			t.Fatal("mixed answers must be blocked")
		}
		mixed = false
		c, err := dial(ctx, "tcp", "fixture.invalid:443")
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
		if _, err := agentReleaseTransport(r).DialContext(ctx, "tcp", "127.0.0.1:443"); err == nil || err.Error() != "github_mirror_address_blocked" {
			t.Fatal(err)
		}
	})
}

func TestOutboundPinnedRouting(t *testing.T) {
	direct := middlewareMock(t, func(c net.Conn) { _, _ = io.WriteString(c, "direct") })
	proxy := middlewareMock(t, func(c net.Conn) {
		req, err := http.ReadRequest(bufio.NewReader(c))
		if err != nil || req.Method != "CONNECT" || req.Host != direct {
			t.Error("expected CONNECT to the pinned address")
			return
		}
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\ntunnel")
	})
	r := proxyFixture(t, "http://"+proxy, "127.0.0.0/8", "office.invalid").global()
	for host, want := range map[string]string{"office.invalid": "direct", "service.invalid": "tunnel"} {
		conn, err := r.dialPinned(probeTestDeadline(t), "tcp", direct, host)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, len(want))
		_, err = io.ReadFull(conn, buf)
		_ = conn.Close()
		if err != nil || string(buf) != want {
			t.Fatalf("%s: got %q, want %s: %v", host, buf, want, err)
		}
	}
}

func TestOutboundNotificationAndBypass(t *testing.T) {
	proxy := middlewareMock(t, func(c net.Conn) {
		rd := bufio.NewReader(c)
		req, err := http.ReadRequest(rd)
		if err != nil || req.Host != "webhook.invalid:80" {
			t.Error("wrong webhook endpoint")
			return
		}
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
		req, err = http.ReadRequest(rd)
		if err != nil || req.Method != "POST" || req.URL.Path != "/notice" {
			t.Error("missing webhook")
			return
		}
		_, _ = io.WriteString(c, "HTTP/1.1 204 No Content\r\n\r\n")
	})
	app := App{outbound: proxyFixture(t, "http://"+proxy, "127.0.0.1")}
	app.outbound.defaultName = "direct"
	channel := Object{"id": "callback", "type": "webhook", "outbound_proxy": "edge", "config": Object{"url": "http://webhook.invalid/notice"}}
	result, delivery := app.notificationAttempt(context.Background(), channel, Object{"monitorName": "test"})
	if result["ok"] != true || delivery["ok"] != true {
		t.Fatal(result, delivery)
	}
	channel["outbound_proxy"] = "retired"
	result, _ = app.notificationAttempt(context.Background(), channel, Object{})
	if result["ok"] != false || !strings.Contains(str(result, "error"), "outbound proxy unavailable") {
		t.Fatal(result)
	}
	app.outbound.defaultName = "edge"
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer origin.Close()
	if got := app.probe(context.Background(), Object{"target": origin.URL, "timeout_ms": 1000, "type": "http", "expected_status": "200"}); got.Status != 1 {
		t.Fatal(got)
	}
}

func acceptFixtureSOCKS(t *testing.T, c net.Conn, command byte) bool {
	t.Helper()
	for _, step := range []struct{ want, reply []byte }{
		{[]byte{5, 1, 2}, []byte{5, 2}},
		{[]byte{1, 1, 'a', 1, 'b'}, []byte{1, 0}},
		{[]byte{5, command, 0}, nil},
	} {
		in := make([]byte, len(step.want))
		if _, err := io.ReadFull(c, in); err != nil || !bytes.Equal(in, step.want) {
			t.Error("invalid SOCKS5 request")
			return false
		}
		if len(step.reply) > 0 {
			_, _ = c.Write(step.reply)
		}
	}
	return true
}

func TestOutboundSOCKS5(t *testing.T) {
	for _, mode := range []string{"connect", "badAuth", "badRelay", "stall"} {
		t.Run(mode, func(t *testing.T) {
			proxy := middlewareMock(t, func(c net.Conn) {
				if mode == "stall" {
					_, _ = io.Copy(io.Discard, c)
					return
				}
				if mode == "badAuth" {
					_, _ = io.ReadFull(c, make([]byte, 3))
					_, _ = c.Write([]byte{5, 255})
					return
				}
				if mode == "badRelay" {
					if !acceptFixtureSOCKS(t, c, 3) {
						return
					}
					_, _ = io.ReadFull(c, make([]byte, 7))
					_, _ = c.Write([]byte{5, 0, 0, 1, 192, 0, 2, 5, 0, 53})
					return
				}
				if !acceptFixtureSOCKS(t, c, 1) {
					return
				}
				h, p, err := readSocksAddress(c)
				if err != nil || h != "db.invalid" || p != 443 {
					t.Error("SOCKS destination")
					return
				}
				_, _ = c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
				_, _ = io.WriteString(c, "service-ready")
			})
			r := proxyFixture(t, "socks5://"+"a:b"+"@"+proxy).global()
			ctx, cancel := context.WithTimeout(withOutbound(context.Background(), r), 500*time.Millisecond)
			defer cancel()
			kind := "tcp"
			if mode == "badRelay" {
				kind = "udp"
			}
			err := probeSocket(ctx, Object{"type": kind, "target": "db.invalid:443"}, Object{"expect": "service-ready"})
			if mode == "connect" && err != nil || mode != "connect" && err != errOutbound {
				t.Fatal(err)
			}
		})
	}
}

// This relay is restricted to one local fixture, independent of the packet contents.
// 数据报只能送到本测试指定的回环夹具。
func socksFixtureUDP(t *testing.T, target string) (context.Context, *atomic.Int32) {
	t.Helper()
	dest, err := net.ResolveUDPAddr("udp", target)
	if err != nil || !dest.IP.IsLoopback() {
		t.Fatal("expected loopback")
	}
	relay, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	count := new(atomic.Int32)
	done := make(chan struct{})
	go func() {
		defer close(done)
		var client *net.UDPAddr
		header := append([]byte{0, 0, 0}, socksAddress(dest.IP.String(), uint16(dest.Port))...)
		buf := make([]byte, 65536)
		for {
			n, peer, err := relay.ReadFromUDP(buf)
			if err != nil {
				return
			}
			if peer.Port == dest.Port && peer.IP.Equal(dest.IP) {
				if client != nil {
					_, _ = relay.WriteToUDP(append(header, buf[:n]...), client)
				}
			} else if bytes.HasPrefix(buf[:n], header) {
				client = peer
				count.Add(1)
				_, _ = relay.WriteToUDP(buf[len(header):n], dest)
			}
		}
	}()
	t.Cleanup(func() { _ = relay.Close(); <-done })
	proxy := middlewareMock(t, func(c net.Conn) {
		if !acceptFixtureSOCKS(t, c, 3) {
			return
		}
		h, p, err := readSocksAddress(c)
		if err != nil || h != "0.0.0.0" || p != 0 {
			t.Error("invalid UDP association")
			return
		}
		_, _ = c.Write(append([]byte{5, 0, 0}, socksAddress("0.0.0.0", uint16(relay.LocalAddr().(*net.UDPAddr).Port))...))
		_, _ = io.Copy(io.Discard, c)
	})
	return withOutbound(probeTestDeadline(t), proxyFixture(t, "socks5://"+"a:b"+"@"+proxy).global()), count
}

func TestOutboundTLSAndDNS(t *testing.T) {
	for _, mode := range []string{"tls", "tcp", "dot", "http2"} {
		t.Run(mode, func(t *testing.T) {
			cfg, roots := middlewareTestTLS(t)
			if mode != "http2" {
				cfg.NextProtos = nil
			}
			proxy := middlewareMock(t, func(c net.Conn) {
				req, err := http.ReadRequest(bufio.NewReader(c))
				if err != nil || req.Host != "127.0.0.1:8443" || req.Method != "CONNECT" {
					t.Error("missing CONNECT")
					return
				}
				_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
				if mode != "tcp" {
					secure := tls.Server(c, cfg)
					if err := secure.Handshake(); err != nil {
						t.Error(err)
						return
					}
					c = secure
				}
				if mode == "tls" {
					return
				}
				if mode == "http2" {
					server := &http2.Server{}
					server.ServeConn(c, &http2.ServeConnOpts{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })})
					return
				}
				dnsConn := &dns.Conn{Conn: c}
				query, err := dnsConn.ReadMsg()
				if err != nil {
					t.Error(err)
					return
				}
				if err := dnsConn.WriteMsg(dnsFixtureReply(query, true, "192.0.2.10")); err != nil {
					t.Error(err)
				}
			})
			ctx := withOutbound(probeTestDeadline(t), proxyFixture(t, "http://"+proxy).global())
			switch mode {
			case "tls":
				got, err := probeTLSWithTrust(ctx, "127.0.0.1:8443", Object{}, 7, roots)
				if err != nil || got.Status != 1 || got.DaysLeft == nil {
					t.Fatal(got, err)
				}
			case "http2":
				got, err := probeHTTPWithTrust(ctx, Object{"target": "https://127.0.0.1:8443", "expected_status": "204"}, Object{"httpVersion": "2"}, &tls.Config{RootCAs: roots})
				if err != nil || got.StatusCode != 204 || got.Message != "HTTP/2.0" {
					t.Fatal(got, err)
				}
			default:
				got, err := probeDNSWithTrust(ctx, "example.org", Object{"transport": mode, "resolver": "127.0.0.1:8443"}, &tls.Config{RootCAs: roots})
				if err != nil || len(got.Records) != 1 || got.Records[0] != "192.0.2.10" {
					t.Fatal(got, err)
				}
			}
		})
	}
}

func TestOutboundRedirectAndRestrictions(t *testing.T) {
	// Only the first origin is exempt. A redirect must select a route again.
	// 首个站点命中直连规则，重定向后必须按新地址重新选择路由。
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		http.Redirect(w, req, "http://second.invalid/destination", http.StatusFound)
	}))
	defer first.Close()
	proxy := middlewareMock(t, func(c net.Conn) {
		r := bufio.NewReader(c)
		req, err := http.ReadRequest(r)
		if err != nil || req.Host != "second.invalid:80" {
			t.Error("wrong redirected target")
			return
		}
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
		req, err = http.ReadRequest(r)
		if err != nil || req.Header.Get("X-Original") != "" {
			t.Error("origin-only header on redirect")
			return
		}
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
	})
	app := App{outbound: proxyFixture(t, "http://"+proxy, first.Listener.Addr().String())}
	m := Object{"type": "http", "target": first.URL, "method": "GET", "expected_status": "200", "timeout_ms": 2000, "options_json": encode(Object{"headers": Object{"X-Original": "fixture"}})}
	if got := app.probe(context.Background(), m); got.Status != 1 {
		t.Fatal(got)
	}
	for _, opts := range []Object{
		{"outboundProxy": "edge", "check_source": Object{"type": "agent"}},
		{"outboundProxy": "edge", "check_sources": []any{Object{"type": "server"}, Object{"type": "agent"}}},
		{"outboundProxy": "edge", "proxyHealth": true},
	} {
		if err := app.outbound.validateMonitor(m, opts); err == nil {
			t.Fatal("incompatible route", opts)
		}
	}
	ctx := withOutbound(context.Background(), app.outbound.global())
	if _, err := probeDNS(ctx, "localhost", Object{}); err == nil {
		t.Fatal("system DNS cannot silently use the local resolver")
	}
	if err := probeICMP(ctx, "example.invalid"); err == nil || !strings.Contains(err.Error(), "ICMP cannot") {
		t.Fatal(err)
	}
	if _, err := dialOutbound(ctx, "udp", "127.0.0.1:53"); err != errProxyUDP {
		t.Fatal(err)
	}
}

func TestOutboundDatagrams(t *testing.T) {
	t.Run("DNS", func(t *testing.T) {
		resolver := dnsTestServer(t, "udp", nil, func(w dns.ResponseWriter, q *dns.Msg) { _ = w.WriteMsg(dnsFixtureReply(q, true, "192.0.2.9")) })
		ctx, packets := socksFixtureUDP(t, resolver)
		got, err := probeDNS(ctx, "example.org", Object{"transport": "udp", "resolver": resolver})
		if err != nil || len(got.Records) != 1 || got.Records[0] != "192.0.2.9" || packets.Load() == 0 {
			t.Fatal(got, err)
		}
	})
	t.Run("HTTP3", func(t *testing.T) {
		cfg, roots := middlewareTestTLS(t)
		pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		server := &http3.Server{TLSConfig: cfg, Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })}
		go func() { _ = server.Serve(pc) }()
		defer server.Close()
		defer pc.Close()
		target := pc.LocalAddr().String()
		ctx, packets := socksFixtureUDP(t, target)
		got, err := probeHTTPWithTrust(ctx, Object{"target": "https://" + target, "expected_status": "204"}, Object{"httpVersion": "3"}, &tls.Config{RootCAs: roots})
		if err != nil || got.StatusCode != 204 || packets.Load() == 0 {
			t.Fatal(got, err, packets.Load())
		}
	})
}
