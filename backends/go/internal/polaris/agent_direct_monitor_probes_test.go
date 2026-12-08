package polaris

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func directMonitorFixture(t *testing.T) Object {
	t.Helper()
	raw, err := os.ReadFile("../../../../test/fixtures/agent-direct-monitor-probes.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture Object
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func TestDirectMonitorProbeContract(t *testing.T) {
	fixture := directMonitorFixture(t)
	if directMonitorProbeCapability != str(fixture, "capability") {
		t.Fatal("capability mismatch")
	}
	targets := []Object{}
	for _, raw := range array(fixture["targets"]) {
		targets = append(targets, object(raw))
	}
	if directMonitorTargetsVersion(targets) != str(fixture, "version") || directMonitorTargetsVersion(nil) != "e3b0c44298fc1c14" {
		t.Fatal("fingerprint mismatch", directMonitorTargetsVersion(targets))
	}
	targets[0], targets[1] = targets[1], targets[0]
	if directMonitorTargetsVersion(targets) != str(fixture, "version") {
		t.Fatal("target ordering")
	}
	for _, raw := range array(fixture["samples"]) {
		item := object(raw)
		sample := latencyFixtureSample(fixture, item)
		if validDirectMonitorProbeSamples(Object{"samples": []any{sample}}) != boolean(item["valid"]) {
			t.Fatal(item)
		}
	}
	for _, raw := range array(fixture["details"]) {
		item := object(raw)
		status, valid := directMonitorProbeStatus(latencyFixtureSample(fixture, item), targets[1], integer(fixture, "now"))
		if valid != (item["status"] != nil) || valid && status != integer(item, "status") {
			t.Fatal(item, status, valid)
		}
	}
	for _, samples := range []any{nil, Object{}, []any{}, []any{nil}, make([]any, 65)} {
		if validDirectMonitorProbeSamples(Object{"samples": samples}) {
			t.Fatal("invalid batch", samples)
		}
	}
	for _, n := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		for _, key := range []string{"latency_ms", "observed_at", "scheduled_at", "status_code", "status"} {
			sample := clone(object(fixture["base"]))
			sample[key] = n
			if validDirectMonitorProbeSamples(Object{"samples": []any{sample}}) {
				t.Fatal("nonfinite", key)
			}
		}
	}
	for _, count := range []int{128, 129} {
		sample := clone(object(fixture["base"]))
		sample["message"] = strings.Repeat("🛰", count)
		if validDirectMonitorProbeSamples(Object{"samples": []any{sample}}) != (count == 128) {
			t.Fatal("UTF-8 message limit")
		}
	}
}

func TestDirectMonitorProbeAPI(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	call := func(method, path string, input any, status int) Object {
		t.Helper()
		code, result := s.request(t, method, path, input, strings.HasPrefix(path, "/api/admin/") || path == "/api/monitors")
		expectStatus(t, code, status, result)
		return result
	}
	load := func(kind, id string) Object {
		t.Helper()
		value, err := s.app.store.get(ctx, kind, id)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.app.store.db.Exec(s.app.store.query(sql), args...); err != nil {
			t.Fatal(err)
		}
	}
	report := func(agent Object, capabilities []string) {
		call("POST", "/api/public/agent/push/"+str(agent, "token"), Object{"method": "basicReport", "params": Object{"name": "Probe", "cpu_cores": 1, "mem_total": 1024, "version": "0.3.3", "transport": "http", "report_interval_secs": 60, "capabilities": capabilities}}, 200)
		live := load("machine", str(agent, "id"))
		live["reported_at"] = time.Now().Unix()
		if err := s.app.store.put(ctx, "machine", str(agent, "id"), live); err != nil {
			t.Fatal(err)
		}
	}
	caps := []string{directMonitorProbeCapability, directLatencyCapability, "probe_http", "probe_tcp"}
	agents := []Object{}
	for _, capabilities := range [][]string{caps, {directMonitorProbeCapability, "probe_http"}, {"probe_http"}} {
		agent := call("POST", "/api/admin/agents", Object{"name": "Probe"}, 201)
		agents = append(agents, agent)
		report(agent, capabilities)
	}
	agent, second, legacy := agents[0], agents[1], agents[2]
	id, secret := str(agent, "id"), str(agent, "token")
	create := func(options Object) Object {
		options["alert_fail_threshold"], options["alert_recovery_threshold"] = 1, 1
		created := call("POST", "/api/monitors", Object{"name": "Probe", "type": "http", "target": "https://example.test", "interval_sec": 60, "options_json": options}, 201)
		return load("monitor", str(created, "id"))
	}
	single := create(Object{"check_source": Object{"type": "agent", "agent_id": id}})
	multi := create(Object{"check_sources": []Object{{"type": "agent", "agent_id": id}, {"type": "agent", "agent_id": second["id"]}}, "check_consensus": "any_down"})
	old := create(Object{"check_source": Object{"type": "agent", "agent_id": legacy["id"]}})
	foreign := create(Object{"check_source": Object{"type": "agent", "agent_id": second["id"]}})
	paused := create(Object{"check_source": Object{"type": "agent", "agent_id": id}})
	paused["active"] = false
	if err := s.app.store.put(ctx, "monitor", str(paused, "id"), paused); err != nil {
		t.Fatal(err)
	}
	for _, m := range []Object{single, multi, old} {
		if err := s.app.scheduleAgentProbe(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	jobs, err := s.app.store.list(ctx, "probe_job")
	if err != nil || len(jobs) != 1 || str(jobs[0], "agent_id") != str(legacy, "id") {
		t.Fatal("queue bypass", jobs, err)
	}
	core, _ := telemetryFixture(t)
	configBody := Object{"config": core, "revision": nil, "installation": Object{"service_tier": nil, "config_path": "/config", "executable_path": "/pa", "auto_update_supported": false}}
	configPath := "/api/public/agent/config/" + secret
	config := call("GET", configPath, nil, 200)
	targets := array(config["monitor_targets"])
	if len(targets) != 2 || len(str(config, "monitor_targets_version")) != 16 {
		t.Fatal(config)
	}
	if str(object(targets[0]), "monitor_id") > str(object(targets[1]), "monitor_id") {
		t.Fatal("ordering")
	}
	for _, raw := range targets {
		target := object(raw)
		if str(target, "source_version") != sourceVersion(load("monitor", str(target, "monitor_id"))) {
			t.Fatal("source version")
		}
		for _, key := range []string{"check_source", "check_sources", "check_consensus"} {
			if _, ok := object(target["options"])[key]; ok {
				t.Fatal("routing options leaked")
			}
		}
	}
	etag := `"` + str(config, "latency_targets_version") + "." + str(config, "monitor_targets_version") + `"`
	conditional := func(path, match string, status int) string {
		t.Helper()
		req, err := http.NewRequest("GET", s.server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("If-None-Match", match)
		res, err := s.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status || res.Header.Get("Cache-Control") != "private, no-cache" {
			t.Fatal("conditional response", res.StatusCode)
		}
		return res.Header.Get("ETag")
	}
	for _, match := range []string{etag, "W/" + etag, `"other", ` + etag, "*"} {
		if conditional(configPath, match, 304) != etag {
			t.Fatal("etag")
		}
	}
	exchange := call("POST", configPath, configBody, 200)
	if encode(exchange["monitor_targets"]) != encode(config["monitor_targets"]) || exchange["latency_targets"] == nil {
		t.Fatal(exchange)
	}
	unchanged := clone(configBody)
	unchanged["monitor_targets_version"], unchanged["latency_targets_version"] = config["monitor_targets_version"], config["latency_targets_version"]
	exchange = call("POST", configPath, unchanged, 200)
	if exchange["monitor_targets_unchanged"] != true || exchange["latency_targets_unchanged"] != true || exchange["monitor_targets"] != nil {
		t.Fatal(exchange)
	}
	invalidConfig := clone(configBody)
	invalidConfig["monitor_targets_version"] = nil
	call("POST", configPath, invalidConfig, 400)
	secondPath := "/api/public/agent/config/" + str(second, "token")
	secondConfig := call("GET", secondPath, nil, 200)
	if secondConfig["latency_targets"] != nil || conditional(secondPath, `"`+str(secondConfig, "monitor_targets_version")+`"`, 304) != `"`+str(secondConfig, "monitor_targets_version")+`"` {
		t.Fatal("monitor-only config")
	}
	if encode(call("POST", "/api/public/agent/config/"+str(legacy, "token"), configBody, 200)) != encode(Object{"ok": true, "runtime_config": nil}) {
		t.Fatal("legacy config")
	}
	now := time.Now().Unix()
	slot := now / 60 * 60
	sample := Object{"monitor_id": single["id"], "source_version": sourceVersion(single), "scheduled_at": slot, "observed_at": now, "status": 1, "latency_ms": 12.5, "status_code": 200, "message": ""}
	multiSample := clone(sample)
	multiSample["monitor_id"], multiSample["source_version"] = multi["id"], sourceVersion(multi)
	path, push := "/api/public/agent/probe-results/"+secret, "/api/public/agent/push/"+secret
	frame := func(samples []any) Object {
		return Object{"jsonrpc": "2.0", "id": 1, "method": "probe_results", "params": Object{"samples": samples}}
	}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.server.URL, "http")+"/api/public/agent/"+secret, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	send := func(message Object) Object {
		t.Helper()
		if err := ws.WriteJSON(message); err != nil {
			t.Fatal(err)
		}
		if err := ws.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		var result Object
		if err := ws.ReadJSON(&result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	reject := func(samples []any, status int, code int64, message string) {
		t.Helper()
		if str(call("POST", path, Object{"samples": samples}, status), "error") != message || str(call("POST", push, frame(samples), status), "error") != message {
			t.Fatal(message)
		}
		rpc := object(send(frame(samples))["error"])
		if integer(rpc, "code") != code || str(rpc, "message") != message || integer(object(rpc["data"]), "status") != int64(status) {
			t.Fatal(rpc)
		}
	}
	fixture := directMonitorFixture(t)
	for _, raw := range array(fixture["samples"]) {
		item := object(raw)
		if boolean(item["valid"]) {
			continue
		}
		invalid := clone(sample)
		for key, value := range object(item["patch"]) {
			invalid[key] = value
		}
		for _, key := range stringsOf(item["omit"]) {
			delete(invalid, key)
		}
		reject([]any{sample, invalid}, 400, -32602, "probe_results_invalid")
	}
	for _, patch := range []Object{{"scheduled_at": slot + 1}, {"scheduled_at": slot - 3600}, {"observed_at": now + 3600}, {"observed_at": now - 3600}, {"addons": nil}, {"days_left": 10}, {"steps": []any{}}, {"records": []any{}}} {
		invalid := clone(sample)
		for key, value := range patch {
			invalid[key] = value
		}
		reject([]any{invalid}, 400, -32602, "probe_results_invalid")
	}
	for _, samples := range [][]any{{}, {nil}, make([]any, 65)} {
		reject(samples, 400, -32602, "probe_results_invalid")
	}
	for _, monitorID := range []string{"missing", str(foreign, "id"), str(paused, "id")} {
		invalid := clone(sample)
		invalid["monitor_id"] = monitorID
		reject([]any{sample, invalid}, 403, -32003, "monitor_target_forbidden")
	}
	stale := clone(sample)
	stale["source_version"] = "old-version"
	reject([]any{stale}, 409, -32009, "monitor_target_stale")
	for _, capabilities := range [][]string{{directMonitorProbeCapability}, {"probe_http"}} {
		report(agent, capabilities)
		reject([]any{sample}, 403, -32003, "monitor_target_forbidden")
	}
	report(agent, caps)
	count := func() int {
		t.Helper()
		var n int
		if err := s.app.store.db.QueryRow("SELECT COUNT(*) FROM polaris_documents WHERE kind='probe_sample'").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count() != 0 {
		t.Fatal("rejected batch persisted")
	}
	exec("CREATE TRIGGER direct_probe_fail BEFORE INSERT ON polaris_documents WHEN NEW.kind='probe_sample' AND json_extract(NEW.data,'$.latency_ms')=77 BEGIN SELECT RAISE(ABORT,'fixture failure'); END")
	failing := clone(multiSample)
	failing["latency_ms"] = 77
	call("POST", path, Object{"samples": []any{sample, failing}}, 500)
	call("POST", push, frame([]any{sample, failing}), 500)
	if count() != 0 {
		t.Fatal("batch not rolled back")
	}
	exec("DROP TRIGGER direct_probe_fail")
	result := call("POST", path, Object{"samples": []any{sample, multiSample, sample}}, 200)
	if encode(result) != encode(Object{"ok": true, "accepted": 2, "duplicate": 1, "rejected": 0}) {
		t.Fatal(result)
	}
	if integer(object(array(call("POST", push, frame([]any{sample, multiSample}), 200)["acks"])[0]), "duplicate") != 2 || integer(object(send(frame([]any{sample, multiSample}))["result"]), "duplicate") != 2 {
		t.Fatal("transport duplicate")
	}
	prior := clone(sample)
	prior["scheduled_at"] = slot - 60
	if integer(object(send(frame([]any{prior}))["result"]), "accepted") != 1 {
		t.Fatal("WebSocket insert")
	}
	prior = clone(multiSample)
	prior["scheduled_at"] = slot - 60
	if integer(object(array(call("POST", push, frame([]any{prior}), 200)["acks"])[0]), "accepted") != 1 {
		t.Fatal("HTTP-Push insert")
	}
	batch := make([]any, 64)
	for i := range batch {
		batch[i] = sample
	}
	if integer(object(send(frame(batch))["result"]), "duplicate") != 64 {
		t.Fatal("64 samples")
	}
	call("POST", push, frame(batch), 200)
	call("POST", push, []any{frame(batch), frame([]any{sample})}, 413)
	secondSample := clone(multiSample)
	secondSample["status"] = 0
	results := make(chan Object, 2)
	var group sync.WaitGroup
	for i := 0; i < 2; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			results <- call("POST", "/api/public/agent/probe-results/"+str(second, "token"), Object{"samples": []any{secondSample}}, 200)
		}()
	}
	group.Wait()
	close(results)
	accepted, duplicate := int64(0), int64(0)
	for result := range results {
		accepted += integer(result, "accepted")
		duplicate += integer(result, "duplicate")
	}
	if accepted != 1 || duplicate != 1 {
		t.Fatal("concurrent duplicates", accepted, duplicate)
	}
	stored := load("probe_sample", fmt.Sprintf("%s:%s:%d", str(single, "id"), id, slot))
	if str(stored, "node_id") != id || integer(stored, "status") != 1 || number(stored["latency_ms"]) != 12.5 {
		t.Fatal(stored)
	}
	prefix := str(single, "id") + ":" + id
	plan, err := s.app.store.db.Query("EXPLAIN QUERY PLAN "+directMonitorSamplesQuery(s.app.store), prefix+":", prefix+";", sourceVersion(single), now-86400)
	if err != nil {
		t.Fatal(err)
	}
	indexed := false
	for plan.Next() {
		var id, parent, unused int
		var detail string
		if err := plan.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(detail, "SCAN polaris_documents") {
			t.Fatal(detail)
		}
		indexed = indexed || strings.Contains(detail, "(kind=? AND id>? AND id<?)")
	}
	if err := plan.Err(); err != nil {
		t.Fatal(err)
	}
	plan.Close()
	if !indexed {
		t.Fatal("direct samples must use the document primary key")
	}
	exec("UPDATE polaris_leases SET expires_at=0,next_due=0")
	if err := s.app.scheduleAgentProbe(ctx, single); err != nil {
		t.Fatal(err)
	}
	live := load("live", str(single, "id"))
	if integer(live, "st") != 1 || number(live["v"]) != 12.5 || integer(live, "source_observed_at") != now {
		t.Fatal("single direct observation", live)
	}
	if err := s.app.runConsensusRound(ctx, multi, slot+60); err != nil {
		t.Fatal(err)
	}
	live = load("live", str(multi, "id"))
	if integer(live, "st") != 0 {
		t.Fatal("direct consensus", live)
	}
	poll := call("GET", "/api/public/agent/jobs/"+str(legacy, "token"), nil, 200)
	job := object(array(poll["jobs"])[0])
	legacySample := Object{"run_id": job["run_id"], "lease_token": job["lease_token"], "observed_at": time.Now().Unix(), "status": 1, "status_code": 200, "latency_ms": 3, "message": "legacy", "addons": Object{}}
	call("POST", "/api/public/agent/results/"+str(legacy, "token"), legacySample, 200)
	if call("POST", "/api/public/agent/results/"+str(legacy, "token"), legacySample, 200)["duplicate"] != true {
		t.Fatal("legacy duplicate")
	}
	exec("UPDATE polaris_leases SET expires_at=0,next_due=0")
	if err := s.app.scheduleAgentProbe(ctx, old); err != nil {
		t.Fatal(err)
	}
	if str(load("live", str(old, "id")), "msg") != "legacy" {
		t.Fatal("legacy observation")
	}
	jobs, err = s.app.store.list(ctx, "probe_job")
	if err != nil {
		t.Fatal(err)
	}
	for _, job := range jobs {
		if str(job, "agent_id") != str(legacy, "id") {
			t.Fatal("direct queue write", job)
		}
	}
	mixed := create(Object{"check_sources": []Object{{"type": "agent", "agent_id": id}, {"type": "agent", "agent_id": legacy["id"]}}, "check_consensus": "any_down"})
	if err := s.app.scheduleAgentProbe(ctx, mixed); err != nil {
		t.Fatal(err)
	}
	mixedSample := clone(sample)
	mixedSample["monitor_id"], mixedSample["source_version"] = mixed["id"], sourceVersion(mixed)
	call("POST", push, frame([]any{mixedSample}), 200)
	poll = call("GET", "/api/public/agent/jobs/"+str(legacy, "token"), nil, 200)
	var mixedJob Object
	for _, raw := range array(poll["jobs"]) {
		if str(object(raw), "monitor_id") == str(mixed, "id") {
			mixedJob = object(raw)
		}
	}
	if mixedJob == nil {
		t.Fatal("mixed legacy job missing")
	}
	mixedResult := clone(legacySample)
	mixedResult["run_id"], mixedResult["lease_token"], mixedResult["status"] = mixedJob["run_id"], mixedJob["lease_token"], 0
	call("POST", "/api/public/agent/results/"+str(legacy, "token"), mixedResult, 200)
	exec("UPDATE polaris_leases SET expires_at=0,next_due=0")
	if err := s.app.runConsensusRound(ctx, mixed, slot+60); err != nil {
		t.Fatal(err)
	}
	if integer(load("live", str(mixed, "id")), "st") != 0 {
		t.Fatal("mixed direct/legacy consensus")
	}
	single["timeout_ms"] = integer(single, "timeout_ms") + 1
	if err := s.app.store.put(ctx, "monitor", str(single, "id"), single); err != nil {
		t.Fatal(err)
	}
	if conditional(configPath, etag, 200) == etag {
		t.Fatal("changed etag")
	}
	reject([]any{sample}, 409, -32009, "monitor_target_stale")
	if samples, err := s.app.directMonitorSamples(ctx, single, id, now); err != nil || len(samples) != 0 {
		t.Fatal("stale samples selected", samples, err)
	}
	for _, field := range []string{"probe", "active"} {
		input, restore := Object{"enabled": false}, Object{"enabled": true}
		if field == "active" {
			input, restore = Object{"active": false}, Object{"active": true}
		}
		endpoint := "/api/admin/agents/" + id + "/" + field
		call("POST", endpoint, input, 200)
		if len(array(call("GET", configPath, nil, 200)["monitor_targets"])) != 0 {
			t.Fatal("disabled target distribution")
		}
		reject([]any{sample}, 403, -32003, "agent_probe_disabled")
		call("POST", endpoint, restore, 200)
	}
	for _, endpoint := range []string{"/api/public/agent/probe-results/bad", "/api/public/agent/push/bad"} {
		call("POST", endpoint, frame([]any{sample}), 401)
	}
	call("GET", "/api/public/agent/config/bad", nil, 401)
}
