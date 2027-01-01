package polaris

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func chainFixtures(t *testing.T) Object {
	t.Helper()
	data, err := os.ReadFile("../../../../test/monitors/fixtures/http-chain.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures Object
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	return fixtures
}

type chainTransport func(*http.Request) (*http.Response, error)

func (f chainTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type chainWaitingBody struct{ ctx context.Context }

func (b chainWaitingBody) Read([]byte) (int, error) { <-b.ctx.Done(); return 0, b.ctx.Err() }
func (b chainWaitingBody) Close() error             { return nil }

func fixtureChainClient(t *testing.T, responses []any) (*http.Client, *int) {
	t.Helper()
	hits := 0
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	client.Transport = chainTransport(func(request *http.Request) (*http.Response, error) {
		if hits >= len(responses) {
			t.Errorf("unexpected request %d", hits)
			return nil, fmt.Errorf("unexpected request")
		}
		row := object(responses[hits])
		hits++
		expect := object(row["expect"])
		if want := str(expect, "url"); want != "" && request.URL.String() != want {
			t.Errorf("URL mismatch")
		}
		if want := str(expect, "method"); want != "" && request.Method != want {
			t.Errorf("method mismatch")
		}
		for name, want := range object(expect["headers"]) {
			if request.Header.Get(name) != want {
				t.Errorf("header mismatch: %s", name)
			}
		}
		for _, name := range stringsOf(expect["absentHeaders"]) {
			if request.Header.Get(name) != "" {
				t.Errorf("header forwarded: %s", name)
			}
		}
		if want, exists := expect["body"]; exists {
			content, _ := io.ReadAll(request.Body)
			if string(content) != want {
				t.Errorf("body mismatch")
			}
		}
		if delay := integer(row, "delay"); delay > 0 {
			select {
			case <-time.After(time.Duration(delay) * time.Millisecond):
			case <-request.Context().Done():
				return nil, request.Context().Err()
			}
		}
		if message := str(row, "error"); message != "" {
			return nil, fmt.Errorf("%s", message)
		}
		status := int(integer(row, "status"))
		if status == 0 {
			status = 200
		}
		body := str(row, "body")
		if integer(row, "repeat") > 0 {
			body = strings.Repeat("x", int(integer(row, "repeat")))
		}
		headers := http.Header{}
		for name, value := range object(row["headers"]) {
			headers.Set(name, value.(string))
		}
		var reader io.ReadCloser = io.NopCloser(strings.NewReader(body))
		if boolean(row["bodyHang"]) {
			reader = chainWaitingBody{request.Context()}
		}
		length := int64(len(body))
		if declared := headers.Get("Content-Length"); declared != "" {
			length = int64(numberString(declared, 0))
		}
		return &http.Response{StatusCode: status, Header: headers, Body: reader, ContentLength: length, Request: request}, nil
	})
	return client, &hits
}

func chainMonitorInput(options Object) Object {
	return Object{"name": "Chain", "type": "http_chain", "timeout_ms": 1000, "interval_sec": 60, "options_json": options}
}

func TestHTTPChainContract(t *testing.T) {
	fixtures := chainFixtures(t)
	for _, raw := range array(fixtures["validation"]) {
		row := object(raw)
		t.Run(str(row, "name"), func(t *testing.T) {
			for _, local := range []string{"server", "worker"} {
				if got := httpChainOptionsError(object(row["options"]), local); got != str(row, "error") {
					t.Fatalf("got %s, want %s", got, str(row, "error"))
				}
			}
		})
	}
	for _, raw := range array(fixtures["extraction"]) {
		row := object(raw)
		got, ok := chainExtractJSON(row["value"], str(row, "path"))
		if row["expected"] == nil {
			if ok {
				t.Fatal("unexpected extraction")
			}
		} else if !ok || got != row["expected"] {
			t.Fatal("extraction mismatch", row["path"])
		}
	}
	r := chainRedactor{}
	r.add("orchid/+\"")
	if got := r.redact("orchid/+\" orchid%2F%2B%22 orchid/+\\\""); got != "[REDACTED] [REDACTED] [REDACTED]" {
		t.Fatal(got)
	}
	got, err := chainInterpolate("{{token}}/{{token}}", map[string]string{"token": "{{literal}}"})
	if err != nil || got != "{{literal}}/{{literal}}" {
		t.Fatal("recursive interpolation")
	}
}

func TestHTTPChainAPI(t *testing.T) {
	s := newTestServer(t)
	fixtures := chainFixtures(t)
	base := object(object(array(fixtures["validation"])[0])["options"])
	code, created := s.request(t, "POST", "/api/monitors", chainMonitorInput(base), true)
	expectStatus(t, code, 201, created)
	id := str(created, "id")
	stored, _ := s.app.store.get(context.Background(), "monitor", id)
	if str(stored, "target") != "https://example.com/start" {
		t.Fatal("derived target missing")
	}
	for _, raw := range array(fixtures["validation"]) {
		row := object(raw)
		if row["error"] == nil {
			continue
		}
		for _, route := range []struct{ method, path string }{{"POST", "/api/monitors"}, {"PUT", "/api/monitors/" + id}, {"POST", "/api/monitors/check"}} {
			code, body := s.request(t, route.method, route.path, chainMonitorInput(object(row["options"])), true)
			if code != 400 || body["error"] != row["error"] {
				t.Fatalf("%s %s: %d %v", str(row, "name"), route.path, code, body)
			}
		}
	}
	for _, raw := range array(fixtures["fields"]) {
		row := object(raw)
		input := chainMonitorInput(base)
		for key, value := range row {
			if key != "error" {
				input[key] = value
			}
		}
		for _, route := range []struct{ method, path string }{{"POST", "/api/monitors"}, {"PUT", "/api/monitors/" + id}, {"POST", "/api/monitors/check"}} {
			code, body := s.request(t, route.method, route.path, input, true)
			if code != 400 || body["error"] != row["error"] {
				t.Fatalf("field %s: %d %v", route.path, code, body)
			}
		}
	}
	for _, raw := range array(fixtures["execution"]) {
		row := object(raw)
		t.Run(str(row, "name"), func(t *testing.T) {
			client, hits := fixtureChainClient(t, array(row["responses"]))
			s.app.chainClient = client
			input := chainMonitorInput(object(row["options"]))
			input["timeout_ms"] = fallback(row, "timeoutMs", 10000)
			code, result := s.request(t, "POST", "/api/monitors/check", input, true)
			expectStatus(t, code, 200, result)
			if result["status"] != row["status"] || result["message"] != row["message"] {
				t.Fatalf("verdict %v", result)
			}
			if *hits != len(array(row["responses"])) {
				t.Fatalf("requests %d", *hits)
			}
			steps := array(result["steps"])
			if len(steps) == 0 {
				t.Fatal("missing summaries")
			}
			sum := 0.0
			for index, raw := range steps {
				step := object(raw)
				sum += number(step["latencyMs"])
				if integer(step, "index") != int64(index+1) {
					t.Fatal("step index")
				}
				if name := object(row["redactedNames"])[fmt.Sprint(index+1)]; name != nil && name != step["name"] {
					t.Fatal("name not redacted")
				}
			}
			if sum != number(result["latencyMs"]) {
				t.Fatal("latency not summed")
			}
			for _, secret := range stringsOf(row["secrets"]) {
				if strings.Contains(encode(result), secret) {
					t.Fatal("secret in summary")
				}
			}
			if integer(row, "status") == 0 && boolean(object(steps[len(steps)-1])["ok"]) {
				t.Fatal("failed step marked successful")
			}
		})
	}
	changed := clone(base)
	object(array(changed["steps"])[0])["url"] = "https://example.com/changed"
	code, result := s.request(t, "PUT", "/api/monitors/"+id, Object{"options_json": changed}, true)
	expectStatus(t, code, 200, result)
	stored, _ = s.app.store.get(context.Background(), "monitor", id)
	if str(stored, "target") != "https://example.com/changed" {
		t.Fatal("stale target")
	}
}

func TestHTTPChainPersistenceAndAlerts(t *testing.T) {
	s := newTestServer(t)
	testHTTPChainPersistence(t, s)
}

func testHTTPChainPersistence(t *testing.T, s *testServer) {
	fixtures := chainFixtures(t)
	var scenario Object
	for _, raw := range array(fixtures["execution"]) {
		if str(object(raw), "name") == "upstream exception sanitized" {
			scenario = object(raw)
		}
	}
	o := clone(object(scenario["options"]))
	o["alert_fail_threshold"] = 1
	o["alert_recovery_threshold"] = 2
	o["notificationEnabled"] = false
	code, created := s.request(t, "POST", "/api/monitors", chainMonitorInput(o), true)
	expectStatus(t, code, 201, created)
	id := str(created, "id")
	s.app.chainClient, _ = fixtureChainClient(t, array(scenario["responses"]))
	code, result := s.request(t, "POST", "/api/monitors/"+id+"/check", nil, true)
	expectStatus(t, code, 200, result)
	if integer(result, "status") != 0 || len(array(object(result["primary"])["steps"])) != 2 {
		t.Fatal("persisted verdict", result)
	}
	for _, kind := range []string{"live", "event", "outbox"} {
		rows, err := s.app.store.list(context.Background(), kind)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(encode(rows), "private-value-001") || kind != "live" && strings.Contains(encode(rows), `"steps"`) {
			t.Fatal("execution context persisted", kind)
		}
	}
	var message string
	if err := s.app.store.db.QueryRow(s.app.store.query("SELECT message FROM polaris_readings WHERE monitor_id=?"), id).Scan(&message); err != nil {
		t.Fatal(err)
	}
	if message != "step 2: request failed" {
		t.Fatal("unsafe history message")
	}
	for _, want := range []int64{0, 1} {
		responses := array(scenario["responses"])
		responses[1] = Object{}
		s.app.chainClient, _ = fixtureChainClient(t, responses)
		code, result = s.request(t, "POST", "/api/monitors/"+id+"/check", nil, true)
		expectStatus(t, code, 200, result)
		if integer(result, "status") != want {
			t.Fatal("recovery threshold", result)
		}
	}
}

func TestHTTPChainPostgres(t *testing.T) {
	base := os.Getenv("POLARIS_TEST_POSTGRES_URL")
	if base == "" {
		t.Skip("owned PostgreSQL runner required")
	}
	u, err := url.Parse(base)
	if err != nil || u.Hostname() != "127.0.0.1" {
		t.Fatal("owned loopback PostgreSQL required")
	}
	db, err := sql.Open("pgx", base)
	if err != nil {
		t.Fatal(err)
	}
	name := "polaris_chain_" + strings.ReplaceAll(uuid(), "-", "")
	if _, err = db.Exec("CREATE DATABASE " + name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = db.Exec("DROP DATABASE " + name + " WITH (FORCE)"); _ = db.Close() })
	u.Path = "/" + name
	config := DefaultConfig()
	config.DataDir = t.TempDir()
	config.DatabaseURL = u.String()
	config.AdminToken = "chain-fixture"
	config.SetupKey = "chain-setup"
	s := openTestServer(t, config)
	code, result := s.request(t, "POST", "/api/auth/setup", Object{"credential": config.SetupKey, "username": "owner", "password": "chain-test-secret"}, false)
	expectStatus(t, code, 200, result)
	testHTTPChainPersistence(t, s)
}

func TestHTTPChainDNSGuard(t *testing.T) {
	for _, address := range []string{"10.0.0.1", "127.0.0.1", "169.254.169.254", "::1"} {
		called := false
		dial := publicAddressDialer(func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr(address)}, nil
		}, func(context.Context, string, string, string) (net.Conn, error) { called = true; return nil, io.EOF })
		if _, err := dial(context.Background(), "tcp", "example.com:443"); err == nil || called {
			t.Fatal("private DNS dialed")
		}
	}
	client := newChainClient()
	defer client.CloseIdleConnections()
	if client.Transport.(*http.Transport).Proxy != nil {
		t.Fatal("proxy bypasses IP pinning")
	}
}
