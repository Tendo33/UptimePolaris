package polaris

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
)

func probeTestDeadline(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func TestHTTPProbeVersions(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("X-Fixture") != "request" {
			http.Error(w, "bad request", 400)
			return
		}
		w.Header().Set("X-Protocol", r.Proto)
		fmt.Fprint(w, "service ready")
	})
	h1 := httptest.NewTLSServer(handler)
	t.Cleanup(h1.Close)
	h2 := httptest.NewUnstartedServer(handler)
	h2.EnableHTTP2 = true
	h2.StartTLS()
	t.Cleanup(h2.Close)
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h3 := &http3.Server{Handler: handler, TLSConfig: h1.TLS.Clone()}
	go func() { _ = h3.Serve(pc) }()
	t.Cleanup(func() { _ = h3.Close(); _ = pc.Close() })
	pool := x509.NewCertPool()
	pool.AddCert(h1.Certificate())
	pool.AddCert(h2.Certificate())
	for _, tc := range []struct {
		name, version, endpoint, proto string
		ok                             bool
	}{
		{"default preserves HTTP/1.1", "", h2.URL, "HTTP/1.1", true},
		{"explicit HTTP/1.1", "1.1", h2.URL, "HTTP/1.1", true},
		{"HTTP/2", "2", h2.URL, "HTTP/2.0", true},
		{"HTTP/2 refuses HTTP/1.1", "2", h1.URL, "", false},
		{"HTTP/3", "3", "https://" + pc.LocalAddr().String(), "HTTP/3.0", true},
		{"HTTP/3 refuses TCP", "3", h2.URL, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := Object{"method": "POST", "target": tc.endpoint, "keyword": "service ready", "expected_status": "200"}
			o := Object{"httpVersion": tc.version, "headers": Object{"X-Fixture": "request"}, "headerName": "X-Protocol", "headerExpected": tc.proto}
			got, err := probeHTTPWithTrust(probeTestDeadline(t), m, o, &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12})
			if tc.ok && (err != nil || got.StatusCode != 200 || tc.version != "" && got.Message != tc.proto) || !tc.ok && err == nil {
				t.Fatalf("result=%+v err=%v", got, err)
			}
		})
	}
}

func TestTLSProbeRequirements(t *testing.T) {
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	server.EnableHTTP2 = true
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, NextProtos: []string{"h2"}}
	server.StartTLS()
	t.Cleanup(server.Close)
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	addr := strings.TrimPrefix(server.URL, "https://")
	pin := fmt.Sprintf("%x", sha256.Sum256(server.Certificate().Raw))
	for _, tc := range []struct {
		name    string
		o       Object
		status  int
		failure string
	}{
		{"version ALPN and fingerprint", Object{"tlsVersion": "1.3", "alpn": "h2", "tlsFingerprint": strings.ToUpper(pin)}, 1, ""},
		{"version required", Object{"tlsVersion": "1.2"}, 0, "protocol version"},
		{"ALPN required", Object{"alpn": "custom"}, 0, "application protocol"},
		{"changed certificate", Object{"tlsFingerprint": strings.Repeat("0", 64)}, 0, "certificate SHA-256 mismatch"},
		{"wrong SNI", Object{"serverName": "wrong.example"}, 2, "certificate verification failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := probeTLSWithTrust(probeTestDeadline(t), addr, tc.o, 1, pool)
			if tc.status == 0 {
				if err == nil || !strings.Contains(err.Error(), tc.failure) {
					t.Fatalf("got %+v / %v", result, err)
				}
				return
			}
			if err != nil || result.Status != tc.status || !strings.Contains(result.Message, tc.failure) || result.DaysLeft == nil || result.LatencyMs <= 0 {
				t.Fatalf("got %+v / %v", result, err)
			}
		})
	}
	result, err := probeTLSWithTrust(probeTestDeadline(t), addr, Object{"tlsFingerprint": pin}, 1, x509.NewCertPool())
	if err != nil || result.Status != 2 {
		t.Fatalf("a matching pin must not waive trust validation: %+v %v", result, err)
	}
}

func dnsFixtureReply(q *dns.Msg, ad bool, values ...string) *dns.Msg {
	m := new(dns.Msg).SetReply(q)
	m.AuthenticatedData = ad
	for _, ip := range values {
		m.Answer = append(m.Answer, &dns.A{Hdr: dns.RR_Header{Name: q.Question[0].Name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 60}, A: net.ParseIP(ip)})
	}
	return m
}

func dnsTestServer(t *testing.T, mode string, conf *tls.Config, handler dns.HandlerFunc) string {
	t.Helper()
	s := &dns.Server{Handler: handler}
	if mode == "udp" {
		pc, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		s.PacketConn = pc
	} else {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		s.Listener = l
		if mode == "dot" {
			s.Listener = tls.NewListener(l, conf)
		}
	}
	ready := make(chan struct{})
	s.NotifyStartedFunc = func() { close(ready) }
	go func() { _ = s.ActivateAndServe() }()
	select {
	case <-ready:
	case <-time.After(3 * time.Second):
		t.Fatal("DNS fixture failed to start")
	}
	t.Cleanup(func() { _ = s.Shutdown() })
	if s.Listener != nil {
		return s.Listener.Addr().String()
	}
	return s.PacketConn.LocalAddr().String()
}

func TestDNSProbeTransportsAndAssertions(t *testing.T) {
	fixture := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Accept") != "application/dns-message" || r.Header.Get("Content-Type") != "application/dns-message" {
			http.Error(w, "expected RFC 8484 wire format", 400)
			return
		}
		body, err := io.ReadAll(r.Body)
		q := new(dns.Msg)
		if err != nil || q.Unpack(body) != nil || q.Id != 0 || len(q.Question) != 1 {
			http.Error(w, "bad DNS query", 400)
			return
		}
		signed := q.Question[0].Name == "signed.example." && q.IsEdns0() != nil && q.IsEdns0().Do()
		answer := dnsFixtureReply(q, signed, "192.0.2.1", "192.0.2.2")
		switch q.Question[0].Name {
		case "redirect.example.":
			if r.URL.Path != "/elsewhere" {
				w.Header().Set("Location", "/elsewhere")
				w.WriteHeader(http.StatusTemporaryRedirect)
				return
			}
			t.Error("DoH query unexpectedly followed a redirect")
		case "wrong-question.example.":
			answer.Question[0].Name = "other.example."
		case "unrelated.example.", "alias.example.":
			for _, rr := range answer.Answer {
				rr.Header().Name = "records.example."
			}
			if q.Question[0].Name == "alias.example." {
				answer.Answer = append(answer.Answer, &dns.CNAME{
					Hdr: dns.RR_Header{Name: "alias.example.", Rrtype: dns.TypeCNAME, Class: dns.ClassINET}, Target: "records.example.",
				})
			}
		}
		wire, _ := answer.Pack()
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(wire)
	}))
	fixture.StartTLS()
	t.Cleanup(fixture.Close)
	makeHandler := func(values ...string) dns.HandlerFunc {
		return func(w dns.ResponseWriter, q *dns.Msg) {
			_ = w.WriteMsg(dnsFixtureReply(q, q.IsEdns0() != nil && q.IsEdns0().Do(), values...))
		}
	}
	udp := dnsTestServer(t, "udp", nil, makeHandler("192.0.2.1", "192.0.2.2"))
	tcp := dnsTestServer(t, "tcp", nil, makeHandler("192.0.2.2", "192.0.2.1", "192.0.2.1"))
	other := dnsTestServer(t, "tcp", nil, makeHandler("192.0.2.1", "192.0.2.2"))
	mismatch := dnsTestServer(t, "tcp", nil, makeHandler("192.0.2.3"))
	dot := dnsTestServer(t, "dot", fixture.TLS.Clone(), makeHandler("192.0.2.1", "192.0.2.2"))
	qConfig := fixture.TLS.Clone()
	qConfig.NextProtos = []string{"doq"}
	doq, err := quic.ListenAddr("127.0.0.1:0", qConfig, nil)
	if err != nil {
		t.Fatal(err)
	}
	doqCtx, stopDoQ := context.WithCancel(context.Background())
	t.Cleanup(func() { stopDoQ(); _ = doq.Close() })
	go func() {
		for {
			conn, err := doq.Accept(doqCtx)
			if err != nil {
				return
			}
			go serveDoQFixture(doqCtx, conn)
		}
	}()
	pool := x509.NewCertPool()
	pool.AddCert(fixture.Certificate())
	cfg := &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
	for _, tc := range []struct {
		name, transport, resolver, comparison, failure string
		ad                                             bool
		baseline                                       []string
	}{
		{"UDP", "udp", udp, "", "", false, []string{"192.0.2.2", "192.0.2.1"}},
		{"TCP and duplicate collapse", "tcp", tcp, "", "", false, []string{"192.0.2.1", "192.0.2.2"}},
		{"DoH AD", "doh", fixture.URL, "", "", true, nil},
		{"DoH missing AD", "doh", fixture.URL, "", "authenticate", true, nil},
		{"DoH wrong question", "doh", fixture.URL, "", "question mismatch", false, nil},
		{"DoH redirect", "doh", fixture.URL, "", "HTTP 307", false, nil},
		{"DoH unrelated records", "doh", fixture.URL, "", "contained no A records", false, nil},
		{"DoH CNAME chain", "doh", fixture.URL, "", "", false, nil},
		{"DoT", "dot", dot, "", "", true, nil},
		{"DoQ", "doq", doq.Addr().String(), "", "", true, nil},
		{"DoQ invalid frame", "doq", doq.Addr().String(), "", "invalid DoQ frame", false, nil},
		{"DoQ timeout", "doq", doq.Addr().String(), "", "", false, nil},
		{"same resolver sets", "tcp", tcp, other, "", false, nil},
		{"different resolver sets", "tcp", tcp, mismatch, "disagree", false, nil},
		{"changed record set", "udp", udp, "", "record set changed", false, []string{"192.0.2.9"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := "signed.example"
			timeout := 2 * time.Second
			switch tc.name {
			case "DoH missing AD":
				host = "unsigned.example"
			case "DoH wrong question":
				host = "wrong-question.example"
			case "DoH redirect":
				host = "redirect.example"
			case "DoH unrelated records":
				host = "unrelated.example"
			case "DoH CNAME chain":
				host = "alias.example"
			case "DoQ invalid frame":
				host = "bad-frame.example"
			case "DoQ timeout":
				host = "stall.example"
				timeout = 500 * time.Millisecond
			}
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			defer cancel()
			o := Object{"recordType": "A", "transport": tc.transport, "resolver": tc.resolver, "compareResolver": tc.comparison, "expectedSet": tc.baseline, "exact": true, "expected": "192.0.2.1", "requireAD": tc.ad}
			start := time.Now()
			got, err := probeDNSWithTrust(ctx, host, o, cfg)
			if host == "stall.example" {
				if err == nil || time.Since(start) < timeout-25*time.Millisecond || time.Since(start) > 2*time.Second {
					t.Fatalf("expected timeout, got %+v %v", got, err)
				}
				return
			}
			if tc.failure != "" {
				if err == nil || !strings.Contains(err.Error(), tc.failure) {
					t.Fatalf("got %+v / %v", got, err)
				}
				return
			}
			if err != nil || got.Status != 1 || len(got.Records) < 2 {
				t.Fatalf("got %+v / %v", got, err)
			}
		})
	}
	for _, transport := range []string{"doh", "dot", "doq"} {
		address := map[string]string{"doh": fixture.URL, "dot": dot, "doq": doq.Addr().String()}[transport]
		if _, err := probeDNSWithTrust(probeTestDeadline(t), "signed.example", Object{"transport": transport, "resolver": address}, &tls.Config{RootCAs: x509.NewCertPool()}); err == nil {
			t.Fatalf("%s accepted untrusted certificate", transport)
		}
	}
}

func serveDoQFixture(ctx context.Context, conn *quic.Conn) {
	stream, err := conn.AcceptStream(ctx)
	if err != nil {
		return
	}
	defer stream.Close()
	frame, err := io.ReadAll(io.LimitReader(stream, 65538))
	if err != nil || len(frame) < 14 || int(binary.BigEndian.Uint16(frame)) != len(frame)-2 {
		return
	}
	q := new(dns.Msg)
	if q.Unpack(frame[2:]) != nil || q.Id != 0 || len(q.Question) != 1 {
		return
	}
	if q.Question[0].Name == "stall.example." {
		<-conn.Context().Done()
		return
	}
	answer := dnsFixtureReply(q, q.IsEdns0() != nil && q.IsEdns0().Do(), "192.0.2.1", "192.0.2.2")
	wire, err := answer.Pack()
	if err != nil {
		return
	}
	n := len(wire)
	if q.Question[0].Name == "bad-frame.example." {
		n++
	}
	_, _ = stream.Write(append(binary.BigEndian.AppendUint16(nil, uint16(n)), wire...))
}
