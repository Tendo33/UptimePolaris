package polaris

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func hostFixture(t *testing.T) Object {
	t.Helper()
	raw, err := os.ReadFile("../../../../test/fixtures/host-monitor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture Object
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}
func TestHostMonitorContract(t *testing.T) {
	source, err := os.ReadFile("../../../../shared/host-monitor.go")
	if err != nil {
		t.Fatal(err)
	}
	generated, err := os.ReadFile("host_monitor_shared.go")
	if err != nil {
		t.Fatal(err)
	}
	if string(normalizeNewlines(source)) != string(normalizeNewlines(generated)) {
		t.Fatal("shared Go host contract is stale")
	}
	fixture := hostFixture(t)
	for _, value := range array(fixture["invalid_patches"]) {
		if validateHostPatch(object(value)) == nil {
			t.Fatalf("accepted invalid patch %v", value)
		}
	}
	for _, value := range array(fixture["valid_patches"]) {
		if err := validateHostPatch(object(value)); err != nil {
			t.Fatalf("rejected patch %v: %v", value, err)
		}
	}
	for _, value := range []float64{math.Inf(1), math.NaN(), math.Inf(-1)} {
		if validateHostPatch(Object{"billing_amount": value}) == nil {
			t.Fatal("accepted nonfinite amount")
		}
	}
	for _, value := range array(fixture["dual_stack"]) {
		item := object(value)
		if encode(hostDualStack(object(item["input"]))) != encode(item["expected"]) {
			t.Fatal("dual stack mismatch", item)
		}
	}
	for _, value := range array(fixture["cycles"]) {
		item := object(value)
		date, _ := time.Parse(time.RFC3339, str(item, "now"))
		start, end := trafficCycle(date.Unix(), integer(item, "day"))
		if hostISO(start) != str(item, "start") || hostISO(end) != str(item, "end") {
			t.Fatal("cycle mismatch", item)
		}
	}
	target := Object{"name": "Global edge", "protocol": "tcp", "host": "example.com", "port": float64(443)}
	for _, value := range array(fixture["invalid_targets"]) {
		input := clone(target)
		for key, v := range object(value) {
			input[key] = v
		}
		if _, err := validateLatencyTarget(input, nil); err == nil {
			t.Fatal("accepted invalid target", input)
		}
	}
	stamp := int64(1709035200)
	state := advanceTraffic(nil, stamp, 100, 200, 28)
	state = advanceTraffic(state, stamp+1, 150, 280, 28)
	state = advanceTraffic(state, stamp+2, 10, 20, 28)
	if number(state["tx_bytes"]) != 60 || number(state["rx_bytes"]) != 100 {
		t.Fatal(state)
	}
	if encode(advanceTraffic(state, stamp+1, 999, 999, 28)) != encode(state) {
		t.Fatal("out of order changed state")
	}
	for mode, used := range map[string]float64{"both": 160, "tx": 60, "rx": 100} {
		config := hostConfig(Object{"traffic_quota_mode": mode, "traffic_reset_day": 28, "traffic_quota_bytes": 100})
		view := trafficView(config, state, stamp+2)
		if number(view["traffic_used_bytes"]) != used || number(view["traffic_used_percent"]) != used {
			t.Fatal(view)
		}
	}
	state = advanceTraffic(state, 1709078400, 30, 40, 28)
	if number(state["tx_bytes"]) != 20 || number(state["rx_bytes"]) != 20 {
		t.Fatal("reset mismatch", state)
	}
	if !billingDue(hostConfig(Object{"billing_expires_at": "2024-02-28", "billing_alert_days": 1}), stamp) {
		t.Fatal("billing not due")
	}
	points := []Object{{"checked_at": "a", "latency_ms": 10.0, "success": true}, {"checked_at": "b", "latency_ms": nil, "success": false}}
	summary := latencySummary(points)
	if number(summary["loss_percent"]) != 50 || summary["latest_ms"] != nil || number(summary["p95_ms"]) != 10 {
		t.Fatal(summary)
	}
}

func TestHostMonitorAPI(t *testing.T) { testHostMonitorAPI(t, newTestServer(t)) }

func invalidPresetRequests(t *testing.T) []Object {
	t.Helper()
	fixture := hostFixture(t)
	cases := []Object{}
	for _, value := range array(fixture["invalid_preset_requests"]) {
		cases = append(cases, object(value))
	}
	for _, value := range array(fixture["invalid_presets"]) {
		item := object(value)
		preset := clone(object(fixture["preset_base"]))
		for key, value := range object(item["patch"]) {
			preset[key] = value
		}
		cases = append(cases, Object{"input": Object{"presets": []any{preset}}, "error": item["error"]})
	}
	return cases
}

func TestAgentLatencyPresetsContract(t *testing.T) {
	for _, item := range invalidPresetRequests(t) {
		_, err := validateAgentLatencyPresets(object(item["input"]))
		if err == nil || err.Error() != str(item, "error") {
			t.Fatalf("input %s: got %v, want %s", encode(item["input"]), err, str(item, "error"))
		}
	}
	base := object(hostFixture(t)["preset_base"])
	for _, field := range []string{"port", "interval_seconds", "timeout_ms"} {
		for _, value := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
			preset := clone(base)
			preset[field] = value
			if _, err := validateAgentLatencyPresets(Object{"presets": []any{preset}}); err == nil {
				t.Fatal("accepted nonfinite preset", field)
			}
		}
	}
	presets, err := validateAgentLatencyPresets(Object{"presets": []any{base}})
	if err != nil || len(presets) != 1 || presets[0].Name != strings.TrimSpace(str(base, "name")) || presets[0].IntervalSeconds != 60 || presets[0].TimeoutMS != 3000 || !presets[0].IsPublic {
		t.Fatal("preset defaults", presets, err)
	}
	valid := clone(base)
	valid["name"], valid["protocol"], valid["host"], valid["port"] = strings.Repeat("界", 80), "icmp", "2001:db8::1", nil
	valid["interval_seconds"], valid["timeout_ms"], valid["is_public"] = 15, 500, false
	presets, err = validateAgentLatencyPresets(Object{"presets": []any{valid}})
	if err != nil || len(presets) != 1 || presets[0].Port != nil || presets[0].IsPublic {
		t.Fatal("ICMP preset boundaries", presets, err)
	}
	valid["id"], valid["protocol"], valid["host"], valid["port"] = strings.Repeat("x", 128), "tcp", "192.0.2.1", 65535
	valid["interval_seconds"], valid["timeout_ms"] = 3600, 15000
	if _, err := validateAgentLatencyPresets(Object{"presets": []any{valid}}); err != nil {
		t.Fatal("TCP preset boundaries", err)
	}
	valid["host"], valid["port"] = "2001:db8::1", 1
	if _, err := validateAgentLatencyPresets(Object{"presets": []any{valid}}); err != nil {
		t.Fatal("TCP IPv6 preset", err)
	}
}

func testAgentLatencyPresetsAPI(t *testing.T, s *testServer, token string) {
	t.Helper()
	const path = "/api/admin/agent-latency-presets"
	call := func(method string, input any, auth bool, status int) Object {
		t.Helper()
		request := httptest.NewRequest(method, path, bytes.NewBufferString(encode(input)))
		request.Header.Set("Content-Type", "application/json")
		if auth {
			request.Header.Set("Authorization", "Bearer "+s.config.AdminToken)
		}
		response := httptest.NewRecorder()
		s.app.Handler().ServeHTTP(response, request)
		var result Object
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		expectStatus(t, response.Code, status, result)
		if response.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatal("preset response may be cached", response.Header())
		}
		return result
	}
	call("GET", nil, false, 401)
	call("PUT", Object{"presets": []any{}}, false, 401)
	if got := encode(call("GET", nil, true, 200)); got != `{"presets":[]}` {
		t.Fatal("initial presets", got)
	}
	base := object(hostFixture(t)["preset_base"])
	missing, empty := clone(base), clone(base)
	delete(missing, "id")
	empty["id"] = ""
	result := call("PUT", Object{"presets": []any{missing, empty, base}}, true, 200)
	ids := map[string]bool{}
	for _, value := range array(result["presets"]) {
		row := object(value)
		id := str(row, "id")
		if !latencyIDPattern.MatchString(id) || ids[id] || str(row, "name") != strings.TrimSpace(str(base, "name")) || integer(row, "interval_seconds") != 60 || integer(row, "timeout_ms") != 3000 || row["is_public"] != true {
			t.Fatal("preset normalization", row)
		}
		ids[id] = true
	}
	if len(ids) != 3 || !ids[str(base, "id")] || encode(call("GET", nil, true, 200)) != encode(result) {
		t.Fatal("preset round trip", result)
	}
	stored, err := s.app.store.get(context.Background(), "config", "agent_latency_presets")
	if err != nil || encode(stored) != encode(result) {
		t.Fatal("preset config document", stored, err)
	}
	for _, item := range invalidPresetRequests(t) {
		if got := str(call("PUT", item["input"], true, 400), "error"); got != str(item, "error") {
			t.Fatalf("preset error %s, want %s", got, str(item, "error"))
		}
	}
	for _, raw := range []string{"{", `{"presets":[]} {}`} {
		request := httptest.NewRequest("PUT", path, strings.NewReader(raw))
		request.Header.Set("Authorization", "Bearer "+s.config.AdminToken)
		response := httptest.NewRecorder()
		s.app.Handler().ServeHTTP(response, request)
		if response.Code != 400 || strings.TrimSpace(response.Body.String()) != `{"error":"invalid_request"}` {
			t.Fatal("malformed preset request", response.Code, response.Body.String())
		}
	}
	if encode(call("GET", nil, true, 200)) != encode(result) {
		t.Fatal("invalid write replaced presets")
	}
	updated := object(array(result["presets"])[0])
	updated["name"], updated["protocol"], updated["port"], updated["is_public"] = "Updated template", "icmp", nil, false
	result = call("PUT", Object{"presets": []any{updated}}, true, 200)
	if len(array(result["presets"])) != 1 || encode(call("GET", nil, true, 200)) != encode(result) {
		t.Fatal("preset replacement", result)
	}
	settingsCode, settings := s.request(t, "GET", "/api/admin/settings", nil, true)
	expectStatus(t, settingsCode, 200, settings)
	if strings.Contains(encode(settings), "agent_latency_presets") {
		t.Fatal("presets entered settings whitelist", settings)
	}
	settingsCode, settings = s.request(t, "PUT", "/api/admin/settings", Object{"agent_latency_presets": []any{}}, true)
	expectStatus(t, settingsCode, 400, settings)
	if str(settings, "error") != "invalid_settings" {
		t.Fatal(settings)
	}
	settingsCode, settings = s.request(t, "PUT", "/api/admin/settings", Object{"site.title": "Preset fixture"}, true)
	expectStatus(t, settingsCode, 200, settings)
	if encode(call("GET", nil, true, 200)) != encode(result) {
		t.Fatal("settings write replaced presets")
	}
	many := make([]any, 50)
	for i := range many {
		many[i] = missing
	}
	result = call("PUT", Object{"presets": many}, true, 200)
	ids = map[string]bool{}
	for _, value := range array(result["presets"]) {
		ids[str(object(value), "id")] = true
	}
	if len(ids) != 50 {
		t.Fatal("preset capacity or ID uniqueness", result)
	}
	if got := encode(call("PUT", Object{"presets": []any{}}, true, 200)); got != `{"presets":[]}` {
		t.Fatal("clear presets", got)
	}
	if got := encode(call("GET", nil, true, 200)); got != `{"presets":[]}` {
		t.Fatal("cleared presets were not persisted", got)
	}
	call("PUT", Object{"presets": []any{updated}}, true, 200)
	code, poll := s.request(t, "GET", "/api/public/agent/jobs/"+token, nil, false)
	expectStatus(t, code, 200, poll)
	if len(array(poll["jobs"])) != 0 {
		t.Fatal("presets scheduled probe jobs", poll)
	}
	var count int
	if err := s.app.store.db.QueryRow("SELECT COUNT(*) FROM agent_latency_targets").Scan(&count); err != nil || count != 0 {
		t.Fatal("presets created targets", count, err)
	}
	jobs, err := s.app.store.list(context.Background(), "probe_job")
	if err != nil || len(jobs) != 0 {
		t.Fatal("presets created probe jobs", jobs, err)
	}
}
func TestHostMonitorPostgres(t *testing.T) {
	config := DefaultConfig()
	config.DataDir = t.TempDir()
	config.DatabaseURL = setupPostgresFixture(t)
	config.AdminToken = "host-admin"
	config.SetupKey = "host-setup"
	s := openTestServer(t, config)
	code, result := s.request(t, "POST", "/api/auth/setup", Object{"credential": config.SetupKey, "username": "host-owner", "password": "host-session-secret"}, false)
	expectStatus(t, code, 200, result)
	s.client.Jar = nil
	testHostMonitorAPI(t, s)
}
func testHostMonitorAPI(t *testing.T, s *testServer) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().Unix()
	call := func(method, path string, input any, auth bool, want int) Object {
		t.Helper()
		code, result := s.request(t, method, path, input, auth)
		expectStatus(t, code, want, result)
		return result
	}
	presentation := call("GET", "/api/admin/presentation", nil, true, 200)
	config := object(presentation["config"])
	config["agentEnabled"] = true
	config["domains"] = []any{}
	call("PUT", "/api/admin/presentation", Object{"config": config, "revision": presentation["revision"]}, true, 200)
	agent := call("POST", "/api/admin/agents", Object{"name": "Host fixture"}, true, 201)
	id := str(agent, "id")
	pushPath := "/api/public/agent/push/" + str(agent, "token")
	call("POST", pushPath, Object{"method": "basicReport", "params": Object{"name": "Host", "os": "linux", "arch": "x86_64", "kernel": "test", "cpu_model": "CPU", "cpu_cores": 1, "mem_total": 100, "version": "1.0.0", "publicIp": "192.0.2.10", "publicIpv6": "2001:db8::10", "transport": "http", "report_interval_secs": 60, "capabilities": []string{"probe_tcp", "probe_icmp"}}}, false, 200)
	testAgentLatencyPresetsAPI(t, s, str(agent, "token"))
	for _, step := range []struct {
		at     int64
		tx, rx int
	}{{now - 5, 100, 200}, {now - 4, 150, 280}, {now - 3, 10, 20}, {now - 3, 999, 999}, {now - 4, 500, 500}} {
		params := reportParams(step.at)
		params["network"] = Object{"up": 0, "down": 0, "totalUp": step.tx, "totalDown": step.rx}
		call("POST", pushPath, Object{"method": "report", "params": params}, false, 200)
	}
	detail := func() Object { return object(call("GET", "/api/admin/agents/"+id+"/detail", nil, true, 200)["agent"]) }
	row := detail()
	if number(row["traffic_tx_bytes"]) != 60 || number(row["traffic_rx_bytes"]) != 100 || row["has_ipv4"] != true || row["has_ipv6"] != true {
		t.Fatal(row)
	}
	for _, patch := range array(hostFixture(t)["invalid_patches"]) {
		call("PATCH", "/api/admin/agents/"+id, patch, true, 400)
	}
	expires := hostISO(now + 86400)
	call("PUT", "/api/admin/agents/"+id, Object{"billing_amount": 12.5, "billing_currency": "EUR", "billing_cycle": "annual", "billing_expires_at": expires, "billing_alert_days": 3, "traffic_quota_bytes": 100, "traffic_alert_percent": 80}, true, 200)
	for _, path := range []string{"/api/public/agents", "/api/public/agents/" + id, "/api/public/servers/" + id + "?view=agent", "/api/public/servers?view=agent"} {
		response := call("GET", path, nil, false, 200)
		for _, secret := range []string{"192.0.2.10", "2001:db8::10", "billing_amount", "billing_currency", "billing_expires_at"} {
			if strings.Contains(encode(response), secret) {
				t.Fatal("public leak", response)
			}
		}
	}
	for mode, used := range map[string]float64{"both": 160, "tx": 60, "rx": 100} {
		call("PATCH", "/api/admin/agents/"+id, Object{"traffic_quota_mode": mode}, true, 200)
		if number(detail()["traffic_used_bytes"]) != used {
			t.Fatal("wrong quota mode")
		}
	}
	call("PATCH", "/api/admin/agents/"+id, Object{"billing_public": true, "traffic_quota_mode": "both"}, true, 200)
	if number(object(call("GET", "/api/public/agents/"+id, nil, false, 200)["agent"])["billing_amount"]) != 12.5 {
		t.Fatal("missing public bill")
	}
	targetInput := Object{"name": "Global edge", "protocol": "tcp", "host": "example.com", "port": 443, "agent_ids": []string{id}, "interval_seconds": 15}
	for _, patch := range array(hostFixture(t)["invalid_targets"]) {
		input := clone(targetInput)
		for key, value := range object(patch) {
			input[key] = value
		}
		call("POST", "/api/admin/agent-latency-targets", input, true, 400)
	}
	targetsPath := "/api/admin/agent-latency-targets"
	for _, key := range []string{"group_ids", "excluded_agent_ids"} {
		bad := clone(targetInput)
		bad[key] = []string{"missing"}
		call("POST", targetsPath, bad, true, 404)
	}
	groupID := str(call("POST", "/api/admin/agent-groups", Object{"name": "Scope", "weight": 0}, true, 201), "id")
	move := func(group any) {
		call("PUT", "/api/admin/agents/"+id+"/taxonomy", Object{"group_id": group, "tag_ids": []string{}}, true, 200)
	}
	scoped := object(call("POST", targetsPath, Object{"name": "Group edge", "host": "example.com", "port": 443, "group_ids": []string{groupID, groupID}}, true, 201)["target"])
	if len(stringsOf(scoped["group_ids"])) != 1 {
		t.Fatal(scoped)
	}
	scopedPath := targetsPath + "/" + str(scoped, "id")
	visible := func(want int) {
		t.Helper()
		got := object(call("GET", "/api/public/agents/"+id, nil, false, 200)["agent"])["latency_summaries"]
		if len(array(got)) != want {
			t.Fatalf("scope: got %v, want %d", got, want)
		}
	}
	visible(0)
	move(groupID)
	visible(1)
	call("PUT", scopedPath, Object{"agent_ids": []string{id}, "excluded_agent_ids": []string{id}}, true, 200)
	visible(0)
	call("PUT", scopedPath, Object{"agent_ids": []string{}, "excluded_agent_ids": []string{}}, true, 200)
	visible(1)
	scopedJobs := array(call("GET", "/api/public/agent/jobs/"+str(agent, "token"), nil, false, 200)["jobs"])
	if len(scopedJobs) != 1 {
		t.Fatal(scopedJobs)
	}
	scopedJob := object(scopedJobs[0])
	move(nil)
	visible(0)
	call("POST", "/api/public/agent/results/"+str(agent, "token"), Object{"run_id": scopedJob["run_id"], "lease_token": scopedJob["lease_token"], "observed_at": now, "status": 1, "latency_ms": 12, "status_code": 0, "message": "", "addons": Object{}}, false, 409)
	move(groupID)
	call("DELETE", "/api/admin/agent-groups/"+groupID, nil, true, 200)
	visible(0)
	updatedScope := object(call("PUT", scopedPath, Object{"enabled": false}, true, 200)["target"])
	if !contains(stringsOf(updatedScope["group_ids"]), groupID) || boolean(updatedScope["enabled"]) {
		t.Fatal("retired group should remain bound", updatedScope)
	}
	call("PUT", scopedPath, Object{"enabled": true, "group_ids": []string{groupID}}, true, 200)
	visible(0)
	call("PUT", scopedPath, Object{"group_ids": []string{groupID, "missing"}}, true, 404)
	call("DELETE", scopedPath, nil, true, 200)
	target := object(call("POST", "/api/admin/agent-latency-targets", targetInput, true, 201)["target"])
	private := object(call("POST", "/api/admin/agent-latency-targets", Object{"name": "Private edge", "protocol": "icmp", "host": "2001:db8::1", "port": nil, "is_public": false}, true, 201)["target"])
	jobs := array(call("GET", "/api/public/agent/jobs/"+str(agent, "token"), nil, false, 200)["jobs"])
	if len(jobs) != 2 {
		t.Fatal("missing latency jobs", jobs)
	}
	if len(array(call("GET", "/api/public/agent/jobs/"+str(agent, "token"), nil, false, 200)["jobs"])) != 0 {
		t.Fatal("double lease")
	}
	var job, privateJob Object
	for _, value := range jobs {
		row := object(value)
		if str(row, "monitor_id") == "latency:"+str(target, "id") {
			job = row
		} else {
			privateJob = row
		}
	}
	result := Object{"run_id": job["run_id"], "lease_token": job["lease_token"], "observed_at": now, "status": 1, "latency_ms": 12, "status_code": 0, "message": "", "addons": Object{}}
	resultPath := "/api/public/agent/results/" + str(agent, "token")
	call("POST", resultPath, result, false, 200)
	if call("POST", resultPath, result, false, 200)["duplicate"] != true {
		t.Fatal("duplicate not acknowledged")
	}
	if _, err := s.app.store.db.ExecContext(ctx, s.app.store.query("INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at) VALUES (?,?,?,NULL,0,?,?)"), "failure", target["id"], id, "private error", hostISO(now-1)); err != nil {
		t.Fatal(err)
	}
	summaries := array(object(call("GET", "/api/public/agents/"+id, nil, false, 200)["agent"])["latency_summaries"])
	if len(summaries) != 1 || number(object(summaries[0])["loss_percent"]) != 50 {
		t.Fatal(summaries)
	}
	series := call("GET", "/api/public/agents/"+id+"/latency?range=24h", nil, false, 200)
	stats := object(array(series["targets"])[0])
	if number(stats["avg_ms"]) != 12 || number(stats["p95_ms"]) != 12 || len(array(stats["points"])) != 2 {
		t.Fatal(series)
	}
	if strings.Contains(encode(series), "private error") || strings.Contains(encode(series), "Private edge") {
		t.Fatal("latency privacy leak")
	}
	for _, rangeName := range []string{"1h", "6h", "24h", "7d"} {
		call("GET", "/api/public/agents/"+id+"/latency?range="+rangeName, nil, false, 200)
	}
	if str(call("GET", "/api/public/agents/"+id+"/latency?range=bad", nil, false, 400), "error") != "invalid_latency_range" {
		t.Fatal("range error")
	}
	call("GET", "/api/public/agents/"+id+"/latency?range=", nil, false, 400)
	call("PUT", "/api/admin/agent-latency-targets/"+str(private, "id"), Object{"enabled": false}, true, 200)
	result["run_id"], result["lease_token"] = privateJob["run_id"], privateJob["lease_token"]
	call("POST", resultPath, result, false, 409)
	for index := 0; index < 25; index++ {
		if _, err := s.app.store.db.ExecContext(ctx, s.app.store.query("INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at) VALUES (?,?,?,?,1,?)"), fmt.Sprintf("point-%d", index), target["id"], id, index, hostISO(now-30+int64(index))); err != nil {
			t.Fatal(err)
		}
	}
	summaries = array(detail()["latency_summaries"])
	for _, value := range summaries {
		if str(object(value), "target_id") == str(target, "id") && len(array(object(value)["points"])) != 20 {
			t.Fatal("card must contain 20 points", value)
		}
	}
	full := call("GET", "/api/public/agents/"+id+"/latency?range=1h", nil, false, 200)
	if len(array(object(array(full["targets"])[0])["points"])) != 27 {
		t.Fatal("range truncated", full)
	}
	probePath := "/api/admin/agents/" + id + "/probe"
	latencyPath := "/api/public/agents/" + id + "/latency?range=1h"
	call("POST", probePath, Object{"enabled": false}, true, 200)
	paused := object(call("GET", "/api/public/agents/"+id, nil, false, 200)["agent"])
	if paused["latency_probes_paused"] != true || paused["probe_enabled"] != nil || len(array(object(array(paused["latency_summaries"])[0])["points"])) != 20 {
		t.Fatal("paused card lost samples or omitted the public status", paused)
	}
	if call("GET", latencyPath, nil, false, 200)["latency_probes_paused"] != true {
		t.Fatal("paused latency range omitted the status")
	}
	if len(array(call("GET", "/api/public/agent/jobs/"+str(agent, "token"), nil, false, 200)["jobs"])) != 0 {
		t.Fatal("disabled agent received jobs")
	}
	call("POST", probePath, Object{"enabled": true}, true, 200)
	if call("GET", latencyPath, nil, false, 200)["latency_probes_paused"] != nil {
		t.Fatal("resuming probes left the range paused")
	}
	targetPath := "/api/admin/agent-latency-targets/" + str(target, "id")
	call("PUT", targetPath, Object{"is_public": false}, true, 200)
	call("POST", probePath, Object{"enabled": false}, true, 200)
	privateOnly := call("GET", latencyPath, nil, false, 200)
	if privateOnly["latency_probes_paused"] != nil || len(array(privateOnly["targets"])) != 0 {
		t.Fatal("private-only targets must not be disclosed", privateOnly)
	}
	call("POST", probePath, Object{"enabled": true}, true, 200)
	call("PUT", targetPath, Object{"is_public": true, "port": 22}, true, 200)
	if empty := object(array(detail()["latency_summaries"])[0]); len(array(empty["points"])) != 0 || empty["latest_ms"] != nil {
		t.Fatal("previous endpoint still shown after changing its port", empty)
	}
	// Schedule a distinct slot in the recent past, without sleeping for the next interval.
	if err := s.app.scheduleLatencyJobs(ctx, now-60, id); err != nil {
		t.Fatal(err)
	}
	var newJob Object
	for _, raw := range array(call("GET", "/api/public/agent/jobs/"+str(agent, "token"), nil, false, 200)["jobs"]) {
		row := object(raw)
		if str(row, "monitor_id") == "latency:"+str(target, "id") {
			newJob = row
			break
		}
	}
	if str(newJob, "target") != "example.com:22" {
		t.Fatal("no lease for the changed endpoint", newJob)
	}
	newResult := clone(result)
	newResult["run_id"], newResult["lease_token"], newResult["latency_ms"] = newJob["run_id"], newJob["lease_token"], 7
	call("POST", resultPath, newResult, false, 200)
	current := object(array(call("GET", "/api/public/agents/"+id+"/latency?range=1h", nil, false, 200)["targets"])[0])
	if len(array(current["points"])) != 1 || number(current["loss_percent"]) != 0 || number(current["avg_ms"]) != 7 || integer(current, "baseline_sample_count") != 1 {
		t.Fatal("old samples mixed with new lease", current)
	}
	var storedCount int
	if err := s.app.store.db.QueryRowContext(ctx, s.app.store.query("SELECT COUNT(*) FROM agent_latency_samples WHERE target_id=?"), target["id"]).Scan(&storedCount); err != nil || storedCount != 28 {
		t.Fatal("previous endpoint history was removed", storedCount, err)
	}
	if _, err := s.app.store.db.ExecContext(ctx, s.app.store.query("INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,checked_at) VALUES (?,?,?,1,1,?)"), "old", target["id"], id, hostISO(now-8*86400)); err != nil {
		t.Fatal(err)
	}
	call("PUT", "/api/admin/settings", Object{"retention.detailDays": 7}, true, 200)
	if err := s.app.rollupHistory(ctx, true); err != nil {
		t.Fatal(err)
	}
	var old int
	if err := s.app.store.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM agent_latency_samples WHERE id='old'").Scan(&old); err != nil || old != 0 {
		t.Fatal("retention failed", old, err)
	}
	if err := s.app.store.put(ctx, "notification", "host-notify", Object{"id": "host-notify", "name": "Host", "type": "webhook", "active": 1, "config": Object{}, "group_ids": []string{}}); err != nil {
		t.Fatal(err)
	}
	for _, at := range []int64{now, now, now + 10} {
		if err := s.app.checkHostAlerts(ctx, at); err != nil {
			t.Fatal(err)
		}
	}
	markers, err := s.app.store.list(ctx, "agent_host_alert")
	if err != nil || len(markers) != 2 {
		t.Fatal(markers, err)
	}
	outbox, _ := s.app.store.list(ctx, "outbox")
	if len(outbox) != 2 {
		t.Fatal(outbox)
	}
	if err = s.app.checkHostAlerts(ctx, now+86400); err != nil {
		t.Fatal(err)
	}
	outbox, _ = s.app.store.list(ctx, "outbox")
	if len(outbox) != 3 {
		t.Fatal(outbox)
	}
	call("PATCH", "/api/admin/agents/"+id, Object{"billing_auto_renew": true}, true, 200)
	if err = s.app.checkHostAlerts(ctx, now+2*86400); err != nil {
		t.Fatal(err)
	}
	outbox, _ = s.app.store.list(ctx, "outbox")
	if len(outbox) != 3 {
		t.Fatal(outbox)
	}
	call("DELETE", "/api/admin/agent-latency-targets/"+str(target, "id"), nil, true, 200)
	for index := 0; index < 5; index++ {
		call("POST", "/api/admin/agent-latency-targets", Object{"name": fmt.Sprintf("Capacity %d", index), "protocol": "tcp", "host": "example.com", "port": 443, "agent_ids": []string{id}}, true, 201)
	}
	capped := array(call("GET", "/api/public/agent/jobs/"+str(agent, "token"), nil, false, 200)["jobs"])
	if len(capped) != 4 {
		t.Fatal("unchanged Agent accepts four jobs", capped)
	}
	var count int
	if err = s.app.store.db.QueryRowContext(ctx, s.app.store.query("SELECT COUNT(*) FROM agent_latency_samples WHERE target_id=?"), target["id"]).Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
}
