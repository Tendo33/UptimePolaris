package polaris

import (
	"context"
	"testing"
	"time"
)

func enablePublicAgentPage(t *testing.T, s *testServer) {
	t.Helper()
	code, presentation := s.request(t, "GET", "/api/admin/presentation", nil, true)
	expectStatus(t, code, 200, presentation)
	config := object(presentation["config"])
	config["agentEnabled"] = true
	config["domains"] = []any{}
	code, res := s.request(t, "PUT", "/api/admin/presentation", Object{"config": config, "revision": presentation["revision"]}, true)
	expectStatus(t, code, 200, res)
}

func TestAgentSortOrderAndMutationStability(t *testing.T) {
	s := newTestServer(t)
	enablePublicAgentPage(t, s)
	call := func(method, path string, input any, auth bool, want int) Object {
		t.Helper()
		code, result := s.request(t, method, path, input, auth)
		expectStatus(t, code, want, result)
		return result
	}

	gHeavy := str(call("POST", "/api/admin/agent-groups", Object{"name": "Asia", "weight": 20}, true, 201), "id")
	gLight := str(call("POST", "/api/admin/agent-groups", Object{"name": "Europe", "weight": 10}, true, 201), "id")

	createAgent := func(name string) string {
		res := call("POST", "/api/admin/agents", Object{"name": name, "probe_enabled": true, "is_public": true}, true, 201)
		token := str(res, "token")
		call("POST", "/api/public/agent/push/"+token, Object{
			"method": "basicReport",
			"params": Object{
				"name": name, "os": "linux", "arch": "x86_64", "kernel": "test",
				"cpu_model": "CPU", "cpu_cores": 1, "mem_total": 100, "version": "1.0.0",
				"transport": "http", "report_interval_secs": 60,
				"capabilities": []string{"probe_tcp", "probe_icmp"},
			},
		}, false, 200)
		call("POST", "/api/public/agent/push/"+token, Object{
			"method": "report",
			"params": reportParams(time.Now().Unix()),
		}, false, 200)
		return str(res, "id")
	}

	a1 := createAgent("zeta-light")
	a2 := createAgent("alpha-light")
	a3 := createAgent("beta-heavy")
	a4 := createAgent("ungrouped-b")
	a5 := createAgent("ungrouped-a")

	call("PUT", "/api/admin/agents/"+a1+"/taxonomy", Object{"group_id": gLight, "tag_ids": []any{}}, true, 200)
	call("PUT", "/api/admin/agents/"+a2+"/taxonomy", Object{"group_id": gLight, "tag_ids": []any{}}, true, 200)
	call("PUT", "/api/admin/agents/"+a3+"/taxonomy", Object{"group_id": gHeavy, "tag_ids": []any{}}, true, 200)

	// Set explicit sort_order: a1 (-5) should come before a2 (0); a4 (-10) before a5 (0).
	call("PUT", "/api/admin/agents/"+a1, Object{"sort_order": -5}, true, 200)
	call("PUT", "/api/admin/agents/"+a4, Object{"sort_order": -10}, true, 200)

	// Reject out-of-range or non-integer sort_order.
	call("PUT", "/api/admin/agents/"+a1, Object{"sort_order": 1.5}, true, 400)
	call("PUT", "/api/admin/agents/"+a1, Object{"sort_order": "10"}, true, 400)

	wantOrder := []string{a1, a2, a3, a4, a5}
	checkOrder := func(label string) {
		t.Helper()
		adminResp := call("GET", "/api/admin/agents", nil, true, 200)
		adminAgents := array(adminResp["agents"])
		if len(adminAgents) != len(wantOrder) {
			t.Fatalf("%s admin count = %d, want %d", label, len(adminAgents), len(wantOrder))
		}
		for i, id := range wantOrder {
			if got := str(object(adminAgents[i]), "id"); got != id {
				t.Fatalf("%s admin[%d] = %s, want %s", label, i, got, id)
			}
		}

		pubResp := call("GET", "/api/public/servers?view=agent", nil, false, 200)
		pubServers := array(pubResp["servers"])
		if len(pubServers) != len(wantOrder) {
			t.Fatalf("%s public count = %d, want %d", label, len(pubServers), len(wantOrder))
		}
		for i, id := range wantOrder {
			if got := str(object(pubServers[i]), "id"); got != id {
				t.Fatalf("%s public[%d] = %s, want %s", label, i, got, id)
			}
		}
	}

	checkOrder("initial")

	// Renaming and editing metadata on a1 must NOT push it to the bottom (Issue #55).
	call("POST", "/api/admin/agents/"+a1+"/rename", Object{"name": "zzz-renamed"}, true, 200)
	call("PUT", "/api/admin/agents/"+a1, Object{"billing_currency": "EUR"}, true, 200)
	checkOrder("after rename and metadata update")
}

func TestLatencyExpectedMsAndSevenDayBaseline(t *testing.T) {
	s := newTestServer(t)
	enablePublicAgentPage(t, s)
	ctx := context.Background()
	now := time.Now().Unix()
	call := func(method, path string, input any, auth bool, want int) Object {
		t.Helper()
		code, result := s.request(t, method, path, input, auth)
		expectStatus(t, code, want, result)
		return result
	}

	agent := call("POST", "/api/admin/agents", Object{"name": "tokyo-edge", "probe_enabled": true, "is_public": true}, true, 201)
	agentID := str(agent, "id")
	call("POST", "/api/public/agent/push/"+str(agent, "token"), Object{
		"method": "basicReport",
		"params": Object{
			"name": "tokyo-edge", "os": "linux", "arch": "x86_64", "kernel": "test",
			"cpu_model": "CPU", "cpu_cores": 1, "mem_total": 100, "version": "1.0.0",
			"transport": "http", "report_interval_secs": 60,
			"capabilities": []string{"probe_tcp", "probe_icmp"},
		},
	}, false, 200)
	call("POST", "/api/public/agent/push/"+str(agent, "token"), Object{
		"method": "report",
		"params": reportParams(now),
	}, false, 200)

	// Reject invalid expected_ms values.
	call("POST", "/api/admin/agent-latency-targets", Object{
		"name": "BadZero", "protocol": "tcp", "host": "1.1.1.1", "port": 443,
		"timeout_ms": 5000, "expected_ms": 0, "agent_ids": []any{agentID},
	}, true, 400)
	call("POST", "/api/admin/agent-latency-targets", Object{
		"name": "BadExceedsTimeout", "protocol": "tcp", "host": "1.1.1.1", "port": 443,
		"timeout_ms": 1000, "expected_ms": 1200, "agent_ids": []any{agentID},
	}, true, 400)

	// Create valid target with expected_ms.
	created := call("POST", "/api/admin/agent-latency-targets", Object{
		"name": "US-West", "protocol": "tcp", "host": "8.8.8.8", "port": 443,
		"timeout_ms": 5000, "expected_ms": 150, "agent_ids": []any{agentID}, "is_public": true, "enabled": true,
	}, true, 201)
	targetID := str(object(created["target"]), "id")
	if integer(object(created["target"]), "expected_ms") != 150 {
		t.Fatalf("expected_ms = %v, want 150", object(created["target"])["expected_ms"])
	}

	insertSample := func(offsetSec int64, ms *float64, success int) {
		t.Helper()
		var err error
		ts := hostISO(now - offsetSec)
		if ms == nil {
			_, err = s.app.store.db.ExecContext(ctx,
				"INSERT INTO agent_latency_samples(agent_id,target_id,checked_at,latency_ms,success) VALUES(?,?,?,NULL,?)",
				agentID, targetID, ts, success)
		} else {
			_, err = s.app.store.db.ExecContext(ctx,
				"INSERT INTO agent_latency_samples(agent_id,target_id,checked_at,latency_ms,success) VALUES(?,?,?,?,?)",
				agentID, targetID, ts, *ms, success)
		}
		if err != nil {
			t.Fatal(err)
		}
	}

	// Insert 29 successful samples (< 30 min threshold) + 5 failed samples + 5 samples older than 7 days.
	for i := 1; i <= 29; i++ {
		v := float64(100 + i)
		insertSample(int64(i*60), &v, 1)
	}
	for i := 1; i <= 5; i++ {
		insertSample(int64(i*30), nil, 0)
	}
	for i := 1; i <= 5; i++ {
		v := float64(50)
		insertSample(7*86400+int64(i*60), &v, 1)
	}

	// Under 30 samples: baseline_ms and jitter_ms must be nil, baseline_sample_count == 29.
	under := call("GET", "/api/public/agents/"+agentID+"/latency?range=1h", nil, false, 200)
	t0 := object(array(under["targets"])[0])
	if integer(t0, "expected_ms") != 150 {
		t.Fatalf("under expected_ms = %v, want 150", t0["expected_ms"])
	}
	if integer(t0, "baseline_sample_count") != 29 {
		t.Fatalf("under baseline_sample_count = %v, want 29", t0["baseline_sample_count"])
	}
	if t0["baseline_ms"] != nil || t0["jitter_ms"] != nil {
		t.Fatalf("under baseline/jitter should be nil, got baseline=%v jitter=%v", t0["baseline_ms"], t0["jitter_ms"])
	}

	// Add 71 more successful samples (130..200) so total 7d successful samples = 100 (values 101..200).
	// Nearest-rank for n=100: p10 = 10th = 110, p50 = 50th = 150, p95 = 95th = 195 => jitter = 45.
	for i := 30; i <= 100; i++ {
		v := float64(100 + i)
		insertSample(int64(i*60), &v, 1)
	}

	full := call("GET", "/api/public/agents/"+agentID+"/latency?range=1h", nil, false, 200)
	tf := object(array(full["targets"])[0])
	if integer(tf, "baseline_sample_count") != 100 {
		t.Fatalf("full baseline_sample_count = %v, want 100", tf["baseline_sample_count"])
	}
	if number(tf["baseline_ms"]) != 110 {
		t.Fatalf("full baseline_ms = %v, want 110", tf["baseline_ms"])
	}
	if number(tf["jitter_ms"]) != 45 {
		t.Fatalf("full jitter_ms = %v, want 45", tf["jitter_ms"])
	}

	// The latest samples and the baseline deliberately use different windows.
	if _, err := s.app.store.db.ExecContext(ctx, "DELETE FROM agent_latency_samples WHERE target_id=? AND checked_at>=?", targetID, hostISO(now-7*86400)); err != nil {
		t.Fatal(err)
	}
	latest, err := s.app.latencySummaries(ctx, Object{"id": agentID}, true, 0, now)
	if err != nil || len(latest) != 1 {
		t.Fatalf("latest quiet-agent samples: %v, %v", latest, err)
	}
	points, _ := latest[0]["points"].([]Object)
	if len(points) != 5 || number(latest[0]["latest_ms"]) != 50 || integer(latest[0], "baseline_sample_count") != 0 {
		t.Fatalf("expected older samples without a 7-day baseline, got %v", latest[0])
	}

	// Clear expected_ms to null and confirm persistence.
	updated := call("PUT", "/api/admin/agent-latency-targets/"+targetID, Object{"expected_ms": nil}, true, 200)
	if object(updated["target"])["expected_ms"] != nil {
		t.Fatalf("cleared expected_ms = %v, want nil", object(updated["target"])["expected_ms"])
	}
}
