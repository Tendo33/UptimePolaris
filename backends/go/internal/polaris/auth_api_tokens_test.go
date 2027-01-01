package polaris

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestAdminAPITokens(t *testing.T) { testAdminAPITokens(t, newTestServer(t)) }

func TestAdminAPITokensPostgres(t *testing.T) {
	config := DefaultConfig()
	config.DataDir = t.TempDir()
	config.DatabaseURL = setupPostgresFixture(t)
	config.AdminToken = "api-tokens-fixture"
	config.SetupKey = "api-tokens-setup"
	s := openTestServer(t, config)
	code, result := s.request(t, "POST", "/api/auth/setup", Object{"credential": config.SetupKey, "username": "api-owner", "password": "fixture-owner-secret"}, false)
	expectStatus(t, code, 200, result)
	s.client.Jar = nil
	testAdminAPITokens(t, s)
}

func testAdminAPITokens(t *testing.T, s *testServer) {
	t.Helper()
	ctx := context.Background()
	admin := s.config.AdminToken
	call := func(secret, method, path string, input Object, want int) Object {
		t.Helper()
		client := *s
		client.config.AdminToken = secret
		code, out := client.request(t, method, path, input, secret != "")
		if code != want {
			t.Fatalf("%s %s: got %d, expected %d (%s)", method, path, code, want, str(out, "error"))
		}
		return out
	}
	now := time.Now().Unix()
	call("", "GET", apiTokenPath, nil, 401)
	for _, scopes := range [][]string{nil, {"admin"}, {"read", "admin"}, {"read", "read"}, {"agents:write"}} {
		call(admin, "POST", apiTokenPath, Object{"name": "test", "scopes": scopes, "expires_at": now + 120}, 400)
	}
	call(admin, "POST", apiTokenPath, Object{"name": "test", "scopes": []string{"read"}, "expires_at": now}, 400)
	issue := func(scopes ...string) (string, string) {
		t.Helper()
		res := call(admin, "POST", apiTokenPath, Object{"name": "  Sync  ", "scopes": scopes, "expires_at": now + 3600}, 201)
		item := object(res["item"])
		id, secret := str(item, "id"), str(res, "token")
		if !apiTokenPattern.MatchString(secret) || str(item, "name") != "Sync" || len(item) != 6 {
			t.Fatal("invalid token response")
		}
		row, err := s.app.store.get(ctx, apiTokenKind, id)
		if err != nil || str(row, "token_hash") != digest(secret) || strings.Contains(encode(row), secret) {
			t.Fatal("expected digest-only storage")
		}
		return secret, id
	}
	read, id := issue("read")
	monitors, _ := issue("read", "monitors:write")
	agents, _ := issue("read", "agents:write")
	all, _ := issue("read", "agents:write", "monitors:write")
	call(read+"x", "GET", "/api/overview", nil, 401)
	altered := read[:len(read)-1] + "x"
	if altered == read {
		altered = read[:len(read)-1] + "y"
	}
	call(altered, "GET", "/api/overview", nil, 401)
	call(read, "POST", "/api/monitors", Object{}, 403)
	call(monitors, "POST", "/api/admin/agent-latency-targets", Object{}, 403)
	call(agents, "POST", "/api/monitors", Object{}, 403)
	for _, path := range []string{apiTokenPath, "/api/admin/settings", "/api/admin/auth/2fa/status", "/api/admin/agents/a/config", "/api/monitors/a"} {
		call(all, "GET", path, nil, 403)
	}
	for _, path := range []string{apiTokenPath, "/api/admin/agents/a/commands", "/api/admin/agents", "/api/auth/account", "/api/monitors/push-credentials"} {
		call(all, "POST", path, Object{}, 403)
	}
	call(all, "DELETE", apiTokenPath+"/"+id, nil, 403)
	call(monitors, "POST", "/api/monitors", Object{"name": "push", "type": "push"}, 403)
	push := call(admin, "POST", "/api/monitors", Object{"name": "push", "type": "push", "target": ""}, 201)
	pushPath := "/api/monitors/" + str(push, "id")
	if len(call(monitors, "PUT", pushPath, Object{"name": "renamed"}, 200)) != 1 {
		t.Fatal("push update returned credentials")
	}
	call(monitors, "PUT", pushPath, Object{"target": "example.org"}, 403)
	for _, path := range []string{"/api/overview", "/api/monitors"} {
		rows := array(call(read, "GET", path, nil, 200)["monitors"])
		if len(rows) != 1 || str(object(rows[0]), "name") != "renamed" || strings.Contains(encode(rows), str(push, "push_token")) || strings.Contains(encode(rows), "options_json") {
			t.Fatal("unsafe monitor projection")
		}
	}
	call(monitors, "DELETE", pushPath, nil, 200)
	monitor := call(monitors, "POST", "/api/monitors", Object{"name": "tcp", "type": "tcp", "target": "example.org:443"}, 201)
	call(monitors, "DELETE", "/api/monitors/"+str(monitor, "id"), nil, 200)
	agent := call(admin, "POST", "/api/admin/agents", Object{"name": "agent"}, 201)
	agentPath := "/api/admin/agents/" + str(agent, "id")
	call(agents, "POST", agentPath+"/rename", Object{"name": "edge"}, 200)
	call(agents, "POST", agentPath+"/active", Object{"active": false, "pause_monitors": true}, 403)
	call(all, "POST", agentPath+"/active", Object{"active": false, "pause_monitors": true}, 200)
	rows := array(call(read, "GET", "/api/admin/agents", nil, 200)["agents"])
	if len(rows) != 1 || len(object(rows[0])) != 7 || str(object(rows[0]), "name") != "edge" {
		t.Fatal("unsafe fleet projection")
	}
	targets := "/api/admin/agent-latency-targets"
	target := object(call(agents, "POST", targets, Object{"name": "target", "host": "example.com", "port": 443}, 201)["target"])
	targetPath := targets + "/" + str(target, "id")
	call(agents, "PUT", targetPath, Object{"enabled": false}, 200)
	call(read, "GET", targets, nil, 200)
	call(agents, "DELETE", targetPath, nil, 200)
	call(agents, "DELETE", agentPath, nil, 200)
	listed := call(admin, "GET", apiTokenPath, nil, 200)
	if len(array(listed["tokens"])) != 4 || strings.Contains(encode(listed), read) || strings.Contains(encode(listed), "token_hash") {
		t.Fatal("unsafe token list")
	}
	row, _ := s.app.store.get(ctx, apiTokenKind, id)
	if integer(row, "last_used_at") < now {
		t.Fatal("last used missing")
	}
	row["last_used_at"] = now - 10
	if err := s.app.store.put(ctx, apiTokenKind, id, row); err != nil {
		t.Fatal(err)
	}
	call(read, "GET", "/api/monitors", nil, 200)
	row, err := s.app.store.get(ctx, apiTokenKind, id)
	if err != nil || integer(row, "last_used_at") != now-10 {
		t.Fatal("a recent use should not trigger another timestamp write", err)
	}
	row["expires_at"] = now
	if err := s.app.store.put(ctx, apiTokenKind, id, row); err != nil {
		t.Fatal(err)
	}
	call(read, "GET", "/api/overview", nil, 401)
	call(admin, "DELETE", apiTokenPath+"/"+id, nil, 200)
	call(admin, "DELETE", apiTokenPath+"/"+id, nil, 404)
	call(admin, "DELETE", apiTokenPath+"/"+apiTokenPattern.FindStringSubmatch(all)[1], nil, 200)
	call(all, "GET", "/api/overview", nil, 401)
}
