package polaris

import (
	"bufio"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
)

func TestProxyHealthAPI(t *testing.T) {
	s := newTestServer(t)
	for _, raw := range []string{"http://example.com/health", "https://bad@example.com/", "https://example.com/?x=1", "https://example.com:2222/", "https://127.0.0.1/", "https://example.com/#fragment"} {
		if validProxyHealthURL(raw) {
			t.Fatal(raw)
		}
	}
	create := func(kind, target string, o Object, want int) {
		t.Helper()
		status, res := s.request(t, "POST", "/api/monitors", Object{"type": kind, "name": "Client", "target": target, "options_json": o, "active": false}, true)
		expectStatus(t, status, want, res)
	}
	options := Object{"proxyHealth": true}
	create("socks5", "127.0.0.1", options, 400)
	s.app.config.ProxyHealthURL = "https://example.com/ready"
	code, caps := s.request(t, "GET", "/api/capabilities", nil, true)
	expectStatus(t, code, 200, caps)
	if object(caps["monitoring"])["proxyHealth"] != true || strings.Contains(encode(caps), s.app.config.ProxyHealthURL) {
		t.Fatal(caps)
	}
	create("socks5", "127.0.0.1", options, 201)
	create("http_proxy", "[::1]:8888", options, 201)
	create("http_proxy", "other.example:1080", options, 400)
	create("socks5", "127.0.0.1.example:1080", options, 400)
	create("http_proxy", "127.0.0.1", Object{"proxyHealth": true, "tls": true}, 400)
	create("socks5", "127.0.0.1", Object{"proxyHealth": "yes"}, 400)
	create("ntp", "127.0.0.1", options, 400)
}

func TestProxyHealthLocalClients(t *testing.T) {
	for _, kind := range []string{"socks5", "http_proxy"} {
		for _, mode := range []string{"ok", "mismatch", "redirect", "untrusted", "oversized"} {
			t.Run(kind+"/"+mode, func(t *testing.T) {
				cfg, roots := middlewareTestTLS(t)
				cfg.NextProtos = nil
				// Terminate both protocols in this fixture. No forwarding or external lookup.
				target := middlewareMock(t, func(c net.Conn) {
					r := bufio.NewReader(c)
					if kind == "http_proxy" {
						req, err := http.ReadRequest(r)
						if err != nil || req.Method != "CONNECT" || req.Host != "example.com:443" {
							t.Errorf("unexpected request: %v %v", req, err)
							return
						}
						io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
					} else {
						read := func(n int) string {
							b := make([]byte, n)
							if _, err := io.ReadFull(r, b); err != nil {
								t.Error(err)
							}
							return string(b)
						}
						if read(3) != "\x05\x01\x00" {
							t.Error("unexpected greeting")
							return
						}
						c.Write([]byte{5, 0})
						if read(18) != "\x05\x01\x00\x03\x0bexample.com\x01\xbb" {
							t.Error("wrong health destination")
							return
						}
						c.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 1, 1})
					}
					secure := tls.Server(c, cfg)
					if err := secure.Handshake(); err != nil {
						if mode != "untrusted" {
							t.Error(err)
						}
						return
					}
					req, err := http.ReadRequest(bufio.NewReader(secure))
					if err != nil || req.Method != "GET" || req.Host != "example.com" || req.URL.Path != "/ready" || req.Header.Get("Authorization") != "" {
						t.Errorf("health request: %v %v", req, err)
						return
					}
					body := "polaris-ok\n"
					switch mode {
					case "mismatch":
						body = "wrong-content"
					case "oversized":
						body += strings.Repeat(" ", 100)
					case "redirect":
						io.WriteString(secure, "HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\n\r\n")
						return
					}
					fmt.Fprintf(secure, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
				})
				if mode == "untrusted" {
					roots = nil
				}
				_, err := proxyHealthCheck(probeTestDeadline(t), kind, target, "https://example.com/ready", roots)
				if (err == nil) != (mode == "ok") {
					t.Fatal(mode, err)
				}
			})
		}
	}
}
