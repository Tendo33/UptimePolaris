package polaris

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestAgentProbeCapabilities(t *testing.T) {
	testAgentProbeCapabilities(t, newTestServer)
}

func TestAgentProbeCapabilitiesPostgres(t *testing.T) {
	if os.Getenv("POLARIS_TEST_POSTGRES_URL") == "" {
		t.Skip("owned PostgreSQL fixture required")
	}
	testAgentProbeCapabilities(t, func(t *testing.T) *testServer {
		config := DefaultConfig()
		config.DataDir = t.TempDir()
		config.DatabaseURL = setupPostgresFixture(t)
		config.AdminToken = "probe-admin"
		config.SetupKey = "probe-setup"
		s := openTestServer(t, config)
		code, response := s.request(t, "POST", "/api/auth/setup", Object{"credential": config.SetupKey, "username": "probe-owner", "password": "probe-owner-secret"}, false)
		expectStatus(t, code, 200, response)
		return s
	})
}

func testAgentProbeCapabilities(t *testing.T, newServer func(*testing.T) *testServer) {
	raw, err := os.ReadFile("../../../../test/fixtures/agent-probe-capabilities.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []Object
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range cases {
		t.Run(str(fixture, "type"), func(t *testing.T) {
			s := newServer(t)
			ctx := context.Background()
			now := time.Now().Unix()
			agents := consensusAgents(t, s, now)
			kind := str(fixture, "type")
			capabilities := func(index int, values []string) {
				t.Helper()
				if err := s.app.store.put(ctx, "machine", str(agents[index], "id"), Object{"capabilities": values, "reported_at": now, "report_interval_secs": 60}); err != nil {
					t.Fatal(err)
				}
			}
			for i := range agents {
				capabilities(i, []string{})
			}
			source := Object{"type": "agent", "agent_id": agents[0]["id"]}
			opts := clone(object(fixture["options"]))
			opts["check_source"] = source
			input := Object{"name": kind, "type": kind, "target": fixture["target"], "interval_sec": 60, "timeout_ms": 10000, "warn_days": 30, "options_json": opts}
			code, response := s.request(t, "POST", "/api/monitors", input, true)
			expectStatus(t, code, 400, response)
			if response["error"] != "agent_probe_capability_required" {
				t.Fatal(response)
			}
			capabilities(0, []string{"probe_" + kind})
			code, response = s.request(t, "POST", "/api/monitors", input, true)
			expectStatus(t, code, 201, response)
			id := str(response, "id")
			monitor, _ := s.app.store.get(ctx, "monitor", id)
			multiOpts := clone(object(fixture["options"]))
			multiOpts["check_sources"] = []Object{source, {"type": "agent", "agent_id": agents[1]["id"]}}
			multiOpts["check_consensus"] = "majority"
			multiInput := clone(input)
			multiInput["options_json"] = multiOpts
			code, response = s.request(t, "POST", "/api/monitors", multiInput, true)
			expectStatus(t, code, 400, response)
			if response["error"] != "agent_probe_capability_required" {
				t.Fatal(response)
			}
			capabilities(1, []string{"probe_" + kind})
			code, response = s.request(t, "POST", "/api/monitors", multiInput, true)
			expectStatus(t, code, 201, response)
			multi, _ := s.app.store.get(ctx, "monitor", str(response, "id"))
			if opts["password"] != nil {
				path := "/api/monitors/" + id
				visible := clone(opts)
				delete(visible, "password")
				code, response = s.request(t, "PUT", path, Object{"options_json": visible}, true)
				expectStatus(t, code, 200, response)
				visible["check_source"] = Object{"type": "agent", "agent_id": agents[1]["id"]}
				more := clone(multiOpts)
				delete(more, "password")
				for _, next := range []Object{visible, more} {
					code, response = s.request(t, "PUT", path, Object{"options_json": next}, true)
					if code != 400 || response["error"] != "middleware_credentials_invalid" {
						t.Fatal("saved credential sent to new node", code, response)
					}
				}
			}
			capabilities(0, []string{})
			for _, item := range []struct {
				id      string
				options Object
			}{{id, opts}, {str(multi, "id"), multiOpts}} {
				code, response = s.request(t, "PUT", "/api/monitors/"+item.id, Object{"options_json": item.options}, true)
				expectStatus(t, code, 400, response)
				if response["error"] != "agent_probe_capability_required" {
					t.Fatal(response)
				}
			}
			if err := s.app.scheduleAgentProbe(ctx, monitor); err != nil {
				t.Fatal(err)
			}
			jobs, _ := s.app.store.list(ctx, "probe_job")
			if len(jobs) != 0 {
				t.Fatal("scheduled unsupported probe", jobs)
			}
			capabilities(0, []string{"probe_" + kind})
			if _, err := s.app.store.db.Exec(s.app.store.query("DELETE FROM polaris_leases WHERE id=?"), "monitor:"+id); err != nil {
				t.Fatal(err)
			}
			if err := s.app.scheduleAgentProbe(ctx, monitor); err != nil {
				t.Fatal(err)
			}
			capabilities(0, []string{})
			poll := "/api/public/agent/jobs/" + str(agents[0], "token")
			code, response = s.request(t, "GET", poll, nil, false)
			expectStatus(t, code, 200, response)
			if len(array(response["jobs"])) != 0 {
				t.Fatal("leased unsupported probe", response)
			}
			capabilities(0, []string{"probe_" + kind})
			code, response = s.request(t, "GET", poll, nil, false)
			expectStatus(t, code, 200, response)
			if len(array(response["jobs"])) != 1 {
				t.Fatal(response)
			}
			job := object(array(response["jobs"])[0])
			if encode(job["options"]) != encode(fixture["options"]) {
				t.Fatal("options", job)
			}
			if (kind == "tls" || kind == "rdap") && integer(job, "warn_days") != 30 {
				t.Fatal(job)
			}
			body := Object{"run_id": job["run_id"], "lease_token": job["lease_token"], "observed_at": now, "status": 1, "status_code": 200, "latency_ms": 25, "message": "ok", "addons": Object{}}
			for k, v := range object(fixture["result"]) {
				body[k] = v
			}
			bad := clone(body)
			bad["records"] = []any{1}
			resultURL := "/api/public/agent/results/" + str(agents[0], "token")
			code, response = s.request(t, "POST", resultURL, bad, false)
			expectStatus(t, code, 400, response)
			code, response = s.request(t, "POST", resultURL, body, false)
			expectStatus(t, code, 200, response)
			code, response = s.request(t, "POST", resultURL, body, false)
			expectStatus(t, code, 200, response)
			if !boolean(response["duplicate"]) {
				t.Fatal(response)
			}
			saved, _ := s.app.store.get(ctx, "probe_job", str(job, "run_id"))
			want, valid := probeResultDetails(kind, body, 2)
			if !valid {
				t.Fatal("invalid probe fixture", kind)
			}
			if encode(saved["primary"]) != encode(want) {
				t.Fatal(saved)
			}
			if err := s.app.completeProbeJobs(ctx, monitor, []Object{saved}, str(agents[0], "id"), now); err != nil {
				t.Fatal(err)
			}
			code, response = s.request(t, "GET", "/api/monitors/"+id, nil, true)
			expectStatus(t, code, 200, response)
			for k, v := range want {
				if encode(object(response["live"])[k]) != encode(v) {
					t.Fatal("live details", response)
				}
			}
			if err := s.app.runConsensusRound(ctx, multi, now); err != nil {
				t.Fatal(err)
			}
			jobs, _ = s.app.store.list(ctx, "probe_job")
			count := 0
			for _, row := range jobs {
				if row["monitor_id"] == multi["id"] {
					count++
				}
			}
			if count != 2 {
				t.Fatal("multi scheduling", jobs)
			}
			reopened, err := OpenStore(ctx, s.app.config.DatabaseURL)
			if err != nil {
				t.Fatal(err)
			}
			defer reopened.Close()
			reread, err := reopened.get(ctx, "probe_job", str(job, "run_id"))
			if err != nil || encode(reread["primary"]) != encode(want) {
				t.Fatal("reopen", reread, err)
			}
		})
	}
}

func TestAgentProbeResultDetailsValidation(t *testing.T) {
	raw, err := os.ReadFile("../../../../test/fixtures/agent-probe-results-invalid.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []Object
	if err = json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range fixtures {
		if _, ok := probeResultDetails(str(fixture, "type"), object(fixture["input"]), 2); ok {
			t.Fatal("accepted", fixture)
		}
	}

	for _, fixture := range []struct {
		kind  string
		input Object
	}{
		{"tls", Object{"days_left": nil}}, {"tls", Object{"days_left": "2"}}, {"tls", Object{"days_left": 365001}},
		{"dns", Object{"records": nil}}, {"dns", Object{"records": []any{1}}}, {"http", Object{"days_left": 1}},
		{"http_chain", Object{"steps": nil}}, {"http_chain", Object{"steps": []any{Object{"index": 0}}}},
	} {
		if _, ok := probeResultDetails(fixture.kind, fixture.input, 2); ok {
			t.Fatal("accepted", fixture)
		}
	}
}
