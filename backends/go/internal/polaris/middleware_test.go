package polaris

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"
)

func TestMiddlewareContract(t *testing.T) {
	data, err := os.ReadFile("../../../../test/monitors/fixtures/middleware.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures Object
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, raw := range array(fixtures["validation"]) {
		r := object(raw)
		t.Run(str(r, "name"), func(t *testing.T) {
			if got := middlewareOptionsError(str(r, "type"), object(r["options"])); got != str(r, "error") {
				t.Fatalf("got %s want %s", got, str(r, "error"))
			}
		})
	}
	for _, raw := range array(fixtures["targets"]) {
		r := object(raw)
		t.Run("target/"+fmt.Sprint(r["target"]), func(t *testing.T) {
			value, err := normalizeMiddlewareTarget(str(r, "type"), str(r, "target"), object(r["options"]))
			if r["normalized"] == nil {
				if err == nil || err.Error() != "middleware_target_invalid" {
					t.Fatalf("accepted target %q", value)
				}
			} else if err != nil || value != r["normalized"] {
				t.Fatalf("got %q %v want %q", value, err, r["normalized"])
			}
		})
	}
	for _, raw := range array(fixtures["fields"]) {
		r := object(raw)
		if got := middlewareFieldsError(object(r["fields"])); got != str(r, "error") {
			t.Fatalf("fields %v: %s", r, got)
		}
	}
}

func middlewareTestTLS(t *testing.T) (*tls.Config, *x509.CertPool) {
	t.Helper()
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer server.Close()
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	return &tls.Config{Certificates: server.TLS.Certificates, MinVersion: tls.VersionTLS12, NextProtos: []string{"h2"}}, roots
}

func middlewareMock(t *testing.T, serve func(net.Conn)) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		serve(conn)
	}()
	t.Cleanup(func() {
		listener.Close()
		select {
		case <-done:
		case <-time.After(4 * time.Second):
			t.Error("mock did not stop")
		}
	})
	return listener.Addr().String()
}

func mockRESP(r *bufio.Reader) ([]string, error) {
	line, err := middlewareLine(r)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(line, "*") {
		return nil, io.ErrUnexpectedEOF
	}
	n, err := strconv.Atoi(line[1:])
	if err != nil {
		return nil, err
	}
	result := []string{}
	for i := 0; i < n; i++ {
		line, err = middlewareLine(r)
		if err != nil {
			return nil, err
		}
		if !strings.HasPrefix(line, "$") {
			return nil, io.ErrUnexpectedEOF
		}
		size, err := strconv.Atoi(line[1:])
		if err != nil || size < 0 || size > 8192 {
			return nil, io.ErrUnexpectedEOF
		}
		b := make([]byte, size+2)
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, err
		}
		result = append(result, string(b[:size]))
	}
	return result, nil
}

func mockMQTT(r io.Reader) ([]byte, error) {
	var h [1]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return nil, err
	}
	if h[0] != 0x10 {
		return nil, io.ErrUnexpectedEOF
	}
	n, m := 0, 1
	for i := 0; i < 4; i++ {
		if _, err := io.ReadFull(r, h[:]); err != nil {
			return nil, err
		}
		n += int(h[0]&127) * m
		if h[0]&128 == 0 {
			b := make([]byte, n)
			_, err := io.ReadFull(r, b)
			return b, err
		}
		m *= 128
	}
	return nil, io.ErrUnexpectedEOF
}

func middlewareMockProtocol(t *testing.T, kind string, o Object, secure *tls.Config, invalid bool) func(net.Conn) {
	t.Helper()
	return func(conn net.Conn) {
		upgrade := func() bool {
			conn = tls.Server(conn, secure)
			if err := conn.(*tls.Conn).Handshake(); err != nil {
				return false
			}
			return true
		}
		if o["tls"] == true && kind != "postgres" && kind != "mysql" {
			if !upgrade() {
				return
			}
		}
		r := bufio.NewReader(conn)
		fail := func() { _, _ = io.WriteString(conn, "-ERR orchid/probe+value\r\n") }
		switch kind {
		case "redis":
			if str(o, "password") != "" {
				parts, err := mockRESP(r)
				if err != nil {
					return
				}
				want := []string{"AUTH"}
				if str(o, "username") != "" {
					want = append(want, str(o, "username"))
				}
				want = append(want, str(o, "password"))
				if encode(parts) != encode(want) {
					t.Error("wrong AUTH")
				}
				if invalid {
					fail()
					return
				}
				_, _ = io.WriteString(conn, "+OK\r\n")
			}
			parts, err := mockRESP(r)
			if err != nil {
				return
			}
			if encode(parts) != encode([]string{"PING"}) {
				t.Error("wrong PING")
			}
			if invalid {
				fail()
				return
			}
			_, _ = io.WriteString(conn, "+PONG\r\n")
		case "postgres":
			if o["tls"] == true {
				b := make([]byte, 8)
				if _, err := io.ReadFull(conn, b); err != nil {
					return
				}
				if !bytes.Equal(b, []byte{0, 0, 0, 8, 4, 210, 22, 47}) {
					t.Error("wrong SSLRequest")
				}
				_, _ = conn.Write([]byte{'S'})
				if !upgrade() {
					return
				}
			}
			var header [4]byte
			if _, err := io.ReadFull(conn, header[:]); err != nil {
				return
			}
			n := int(binary.BigEndian.Uint32(header[:]))
			if n < 8 || n > 4096 {
				t.Error("bad startup size")
				return
			}
			b := make([]byte, n-4)
			if _, err := io.ReadFull(conn, b); err != nil {
				return
			}
			user, _ := fallback(o, "user", "polaris").(string)
			database, _ := fallback(o, "database", "postgres").(string)
			if !bytes.Equal(b, append([]byte{0, 3, 0, 0}, []byte("user\x00"+user+"\x00database\x00"+database+"\x00\x00")...)) {
				t.Error("wrong startup")
			}
			if invalid {
				_, _ = conn.Write([]byte{'E', 0, 0, 0, 5, 0})
				return
			}
			_, _ = conn.Write([]byte{'R', 0, 0, 0, 8, 0, 0, 0, 0})
		case "mysql":
			b := append([]byte{10}, []byte("8.0.36\x00")...)
			b = append(b, make([]byte, 4)...)
			b = append(b, []byte("12345678")...)
			b = append(b, 0, 0, 0x8a, 45, 2, 0, 8, 0, 21)
			b = append(b, make([]byte, 10)...)
			b = append(b, []byte("123456789012\x00mysql_native_password\x00")...)
			if invalid {
				b[0] = 9
			}
			header := []byte{byte(len(b)), byte(len(b) >> 8), 0, 0}
			_, _ = conn.Write(append(header, b...))
			if o["tls"] == true && !invalid {
				b := make([]byte, 36)
				if _, err := io.ReadFull(conn, b); err != nil {
					return
				}
				if b[0] != 32 || b[3] != 1 || binary.LittleEndian.Uint32(b[4:])&0x800 == 0 {
					t.Error("wrong MySQL SSLRequest")
				}
				upgrade()
			}
		case "grpc":
			server := &http2.Server{}
			server.ServeConn(conn, &http2.ServeConnOpts{Handler: http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
				b, _ := io.ReadAll(request.Body)
				want := protobufString(str(o, "service"))
				frame := make([]byte, 5)
				binary.BigEndian.PutUint32(frame[1:], uint32(len(want)))
				frame = append(frame, want...)
				if request.Method != "POST" || request.URL.Path != "/grpc.health.v1.Health/Check" || request.Header.Get("Content-Type") != "application/grpc" || !bytes.Equal(b, frame) {
					t.Error("wrong health request")
				}
				w.Header().Set("Content-Type", "application/grpc")
				w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
				_, _ = w.Write([]byte{0, 0, 0, 0, 2, 8, 1})
				if invalid {
					w.Header().Set("Grpc-Status", "7")
					w.Header().Set("Grpc-Message", "orchid/probe+value")
				} else {
					w.Header().Set("Grpc-Status", "0")
				}
			})})
		case "smtp":
			if invalid {
				_, _ = io.WriteString(conn, "500 orchid/probe+value\r\n")
				return
			}
			_, _ = io.WriteString(conn, "220 smtp ready\r\n")
			ehlo := func() bool {
				line, err := middlewareLine(r)
				if err != nil {
					return false
				}
				if line != "EHLO polaris.invalid" {
					t.Error("wrong EHLO")
				}
				_, _ = io.WriteString(conn, "250-localhost\r\n250 STARTTLS\r\n")
				return true
			}
			if !ehlo() {
				return
			}
			if o["starttls"] == true {
				line, err := middlewareLine(r)
				if err != nil {
					return
				}
				if line != "STARTTLS" {
					t.Error("wrong STARTTLS")
				}
				_, _ = io.WriteString(conn, "220 go ahead\r\n")
				if !upgrade() {
					return
				}
				r.Reset(conn)
				if !ehlo() {
					return
				}
			}
			line, err := middlewareLine(r)
			if err == nil && line != "QUIT" {
				t.Error("wrong QUIT")
			}
		case "imap":
			if invalid {
				_, _ = io.WriteString(conn, "* BYE orchid/probe+value\r\n")
				return
			}
			_, _ = io.WriteString(conn, "* OK imap ready\r\n")
			if o["starttls"] == true {
				line, err := middlewareLine(r)
				if err != nil {
					return
				}
				if line != "A000 STARTTLS" {
					t.Error("wrong IMAP STARTTLS")
				}
				_, _ = io.WriteString(conn, "A000 OK start tls\r\n")
				if !upgrade() {
					return
				}
				r.Reset(conn)
			}
			line, err := middlewareLine(r)
			if err != nil {
				return
			}
			if line != "A001 NOOP" {
				t.Error("wrong NOOP")
			}
			_, _ = io.WriteString(conn, "* 1 EXISTS\r\nA001 OK done\r\n")
			line, err = middlewareLine(r)
			if err == nil && line != "A002 LOGOUT" {
				t.Error("wrong LOGOUT")
			}
		case "mqtt":
			b, err := mockMQTT(conn)
			if err != nil {
				return
			}
			if len(b) < 12 || !bytes.Equal(b[:7], []byte{0, 4, 'M', 'Q', 'T', 'T', 4}) || b[7]&2 == 0 {
				t.Error("wrong MQTT CONNECT")
			}
			for _, key := range []string{"clientId", "username", "password"} {
				if value := str(o, key); value != "" && !bytes.Contains(b, mqttString(nil, value)) {
					t.Error("MQTT field missing", key)
				}
			}
			if invalid {
				_, _ = conn.Write([]byte{0x20, 2, 0, 5})
				return
			}
			_, _ = conn.Write([]byte{0x20, 2, 0, 0})
			var quit [2]byte
			if _, err := io.ReadFull(conn, quit[:]); err == nil && quit != [2]byte{0xe0, 0} {
				t.Error("wrong DISCONNECT")
			}
		}
	}
}

func TestMiddlewareProtocols(t *testing.T) {
	secure, roots := middlewareTestTLS(t)
	for _, kind := range middlewareTypes {
		t.Run(kind+"/defaults", func(t *testing.T) {
			address := middlewareMock(t, middlewareMockProtocol(t, kind, Object{}, secure, false))
			a := &App{middleware: &middlewareProber{dial: (&net.Dialer{}).DialContext}}
			if result := a.probe(t.Context(), Object{"type": kind, "target": address, "timeout_ms": 1000, "options_json": "{}"}); result.Status != 1 {
				t.Fatal(result)
			}
		})
		modes := []string{"plain", "tls"}
		if kind == "smtp" || kind == "imap" {
			modes = append(modes, "starttls")
		}
		for _, mode := range modes {
			for _, invalid := range []bool{false, true} {
				t.Run(kind+"/"+mode+fmt.Sprint(invalid), func(t *testing.T) {
					o := Object{}
					if mode != "plain" {
						o[mode] = true
						o["serverName"] = "example.com"
					}
					if kind == "redis" || kind == "mqtt" {
						o["username"] = "probe"
						o["password"] = "orchid/probe+value"
					}
					if kind == "postgres" {
						o["user"] = "probe"
						o["database"] = "health"
					}
					if kind == "grpc" {
						o["service"] = "app.health"
					}
					if kind == "mqtt" {
						o["clientId"] = "polaris-probe"
					}
					address := middlewareMock(t, middlewareMockProtocol(t, kind, o, secure, invalid))
					a := &App{middleware: &middlewareProber{dial: (&net.Dialer{}).DialContext, roots: roots}}
					result := a.probe(context.Background(), Object{"type": kind, "target": address, "timeout_ms": 1500, "options_json": encode(o)})
					want := 1
					if invalid {
						want = 0
					}
					if result.Status != want {
						t.Fatalf("result: %v", result)
					}
					if strings.Contains(encode(result), "orchid") {
						t.Fatal("credential leaked")
					}
				})
			}
		}
		t.Run(kind+"/timeout", func(t *testing.T) {
			address := middlewareMock(t, func(c net.Conn) { _, _ = io.Copy(io.Discard, c) })
			a := &App{middleware: &middlewareProber{dial: (&net.Dialer{}).DialContext}}
			started := time.Now()
			result := a.probe(context.Background(), Object{"type": kind, "target": address, "timeout_ms": 100, "options_json": "{}"})
			if result.Status != 0 || result.Message != "middleware check timed out" || time.Since(started) > time.Second {
				t.Fatalf("timeout %v", result)
			}
		})
	}
}

func TestMiddlewareSafetyAndTLS(t *testing.T) {
	secure, roots := middlewareTestTLS(t)
	for _, kind := range middlewareTypes {
		t.Run(kind, func(t *testing.T) {
			o := Object{"tls": true, "serverName": "wrong.invalid"}
			addr := middlewareMock(t, middlewareMockProtocol(t, kind, o, secure, false))
			a := &App{middleware: &middlewareProber{dial: (&net.Dialer{}).DialContext, roots: roots}}
			result := a.probe(context.Background(), Object{"type": kind, "target": addr, "timeout_ms": 500, "options_json": encode(o)})
			if result.Status != 0 || result.Message != kind+" check failed" {
				t.Fatal(result)
			}
		})
	}
	a := &App{}
	for _, host := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "[::1]"} {
		result := a.probe(context.Background(), Object{"type": "redis", "target": host, "timeout_ms": 1000, "options_json": "{}"})
		if result.Message != "destination blocked" {
			t.Fatal(result)
		}
	}
	called := false
	dial := publicAddressDialer(func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("127.0.0.1")}, nil
	}, func(context.Context, string, string, string) (net.Conn, error) { called = true; return nil, io.EOF })
	if _, err := dial(context.Background(), "tcp", "example.com:6379"); err == nil || called {
		t.Fatal("unsafe mixed DNS")
	}
}

func TestMiddlewareAPI(t *testing.T) {
	s := newTestServer(t)
	testMiddlewareAPI(t, s)
}

func TestMiddlewarePostgres(t *testing.T) {
	config := DefaultConfig()
	config.DataDir = t.TempDir()
	config.DatabaseURL = setupPostgresFixture(t)
	config.AdminToken = "middleware-admin"
	config.SetupKey = "middleware-setup"
	s := openTestServer(t, config)
	code, result := s.request(t, "POST", "/api/auth/setup", Object{"credential": config.SetupKey, "username": "middleware-owner", "password": "middleware-session-secret"}, false)
	expectStatus(t, code, 200, result)
	testMiddlewareAPI(t, s)
}

func testMiddlewareAPI(t *testing.T, s *testServer) {
	code, caps := s.request(t, "GET", "/api/capabilities", nil, false)
	expectStatus(t, code, 200, caps)
	for _, kind := range middlewareTypes {
		for _, key := range []string{"types", "nativeTypes"} {
			if !contains(stringsOf(object(caps["monitoring"])[key]), kind) {
				t.Fatal("missing capability", kind)
			}
		}
		input := Object{"name": "Middleware", "type": kind, "target": "Example.com", "options_json": Object{}}
		if kind == "redis" || kind == "mqtt" {
			input["options_json"] = Object{"username": "probe", "password": "orchid/probe+value"}
		}
		code, result := s.request(t, "POST", "/api/monitors", input, true)
		expectStatus(t, code, 201, result)
		id := str(result, "id")
		code, result = s.request(t, "GET", "/api/monitors/"+id, nil, true)
		expectStatus(t, code, 200, result)
		view := object(result["monitor"])
		if strings.Contains(encode(view), "orchid") || view["hasPassword"] != (kind == "redis" || kind == "mqtt") {
			t.Fatal("unsafe detail", view)
		}
		if str(view, "target") != net.JoinHostPort("example.com", strconv.Itoa(middlewarePort(kind, Object{}))) {
			t.Fatal("not normalized")
		}
		for _, raw := range array(middlewareFixtures(t)["validation"]) {
			row := object(raw)
			if str(row, "type") != kind || row["error"] == nil {
				continue
			}
			for _, route := range []struct{ method, path string }{{"POST", "/api/monitors/check"}, {"POST", "/api/monitors"}, {"PUT", "/api/monitors/" + id}} {
				code, result = s.request(t, route.method, route.path, Object{"name": "Middleware", "type": kind, "target": "example.com", "options_json": row["options"]}, true)
				if code != 400 || result["error"] != row["error"] {
					t.Fatal("API validation", row["name"], route.path, code, result)
				}
			}
		}
		for _, raw := range array(middlewareFixtures(t)["fields"]) {
			row := object(raw)
			if row["error"] == nil {
				continue
			}
			payload := Object{"name": "Middleware", "type": kind, "target": "example.com", "options_json": Object{}}
			for key, value := range object(row["fields"]) {
				payload[key] = value
			}
			code, result = s.request(t, "POST", "/api/monitors", payload, true)
			if code != 400 || result["error"] != row["error"] {
				t.Fatal("API fields", code, result)
			}
		}
		updated := Object{"tls": true}
		if kind == "redis" || kind == "mqtt" {
			updated["username"] = "probe"
		}
		code, result = s.request(t, "PUT", "/api/monitors/"+id, Object{"options_json": updated}, true)
		expectStatus(t, code, 200, result)
		stored, _ := s.app.store.get(context.Background(), "monitor", id)
		if kind == "redis" || kind == "mqtt" {
			if str(options(stored), "password") != "orchid/probe+value" {
				t.Fatal("secret not retained")
			}
			code, result = s.request(t, "PUT", "/api/monitors/"+id, Object{"options_json": Object{"username": "probe", "password": "tulip/probe"}}, true)
			expectStatus(t, code, 200, result)
			stored, _ = s.app.store.get(context.Background(), "monitor", id)
			if str(options(stored), "password") != "tulip/probe" {
				t.Fatal("secret not replaced")
			}
			code, result = s.request(t, "PUT", "/api/monitors/"+id, Object{"options_json": Object{"password": ""}}, true)
			expectStatus(t, code, 200, result)
			stored, _ = s.app.store.get(context.Background(), "monitor", id)
			if str(options(stored), "password") != "" {
				t.Fatal("secret not cleared")
			}
		}
		code, result = s.request(t, "DELETE", "/api/monitors/"+id, nil, true)
		expectStatus(t, code, 200, result)
	}
}

func middlewareFixtures(t *testing.T) Object {
	t.Helper()
	b, err := os.ReadFile("../../../../test/monitors/fixtures/middleware.json")
	if err != nil {
		t.Fatal(err)
	}
	var o Object
	if err := json.Unmarshal(b, &o); err != nil {
		t.Fatal(err)
	}
	return o
}
