package polaris

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func directLatencyFixture(t *testing.T) Object {
	t.Helper()
	raw, err := os.ReadFile("../../../../test/fixtures/agent-direct-latency.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture Object
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func latencyFixtureSample(fixture, item Object) Object {
	sample := clone(object(fixture["base"]))
	for key, value := range object(item["patch"]) {
		sample[key] = value
	}
	for _, key := range stringsOf(item["omit"]) {
		delete(sample, key)
	}
	return sample
}

func TestDirectLatencyContract(t *testing.T) {
	fixture := directLatencyFixture(t)
	if directLatencyCapability != str(fixture, "capability") {
		t.Fatal("capability differs from Worker")
	}
	now := integer(fixture, "now")
	for _, value := range array(fixture["samples"]) {
		item := object(value)
		sample := latencyFixtureSample(fixture, item)
		if validDirectLatencySamples(Object{"samples": []any{sample}}, now) != boolean(item["valid"]) {
			t.Fatal(str(item, "name"))
		}
	}
	for _, samples := range []any{nil, Object{}, []any{}, []any{nil}, make([]any, 65)} {
		if validDirectLatencySamples(Object{"samples": samples}, now) {
			t.Fatal("invalid samples", samples)
		}
	}
	for _, value := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		for _, key := range []string{"observed_at", "latency_ms"} {
			sample := clone(object(fixture["base"]))
			sample[key] = value
			if validDirectLatencySamples(Object{"samples": []any{sample}}, now) {
				t.Fatal("non-finite", key)
			}
		}
	}
	for _, length := range []int{512, 513} {
		sample := clone(object(fixture["base"]))
		sample["success"], sample["latency_ms"], sample["error"] = false, nil, strings.Repeat("😞", length)
		if validDirectLatencySamples(Object{"samples": []any{sample}}, now) != (length == 512) {
			t.Fatal("error length", length)
		}
	}
	targets := []Object{}
	for _, target := range array(fixture["targets"]) {
		targets = append(targets, object(target))
	}
	if directLatencyTargetsVersion(targets) != str(fixture, "version") || directLatencyTargetsVersion(nil) != "e3b0c44298fc1c14" {
		t.Fatal("version differs from Worker", directLatencyTargetsVersion(targets))
	}
}

func TestDirectLatencyAPI(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	call := func(method, path string, input any, status int) Object {
		t.Helper()
		code, result := s.request(t, method, path, input, strings.HasPrefix(path, "/api/admin/"))
		expectStatus(t, code, status, result)
		return result
	}
	agent := call("POST", "/api/admin/agents", Object{"name": "Direct"}, 201)
	other := call("POST", "/api/admin/agents", Object{"name": "Legacy"}, 201)
	id, secret := str(agent, "id"), str(agent, "token")
	capabilities := []string{directLatencyCapability, "probe_tcp", "probe_icmp"}
	report := func(agent Object, capabilities []string) {
		call("POST", "/api/public/agent/push/"+str(agent, "token"), Object{"method": "basicReport", "params": Object{"name": "Probe", "cpu_cores": 1, "mem_total": 1024, "version": "0.3.3", "transport": "http", "report_interval_secs": 60, "capabilities": capabilities}}, 200)
	}
	report(agent, capabilities)
	report(other, []string{"probe_tcp", "probe_icmp"})
	now := time.Now().Unix()
	for _, item := range []Object{agent, other} {
		live, err := s.app.store.get(ctx, "machine", str(item, "id"))
		if err != nil {
			t.Fatal(err)
		}
		live["reported_at"] = now
		if err := s.app.store.put(ctx, "machine", str(item, "id"), live); err != nil {
			t.Fatal(err)
		}
	}
	createTarget := func(patch Object) Object {
		input := Object{"name": "Target", "protocol": "tcp", "host": "example.com", "port": 443}
		for key, value := range patch {
			input[key] = value
		}
		return object(call("POST", "/api/admin/agent-latency-targets", input, 201)["target"])
	}
	tcp := createTarget(nil)
	icmp := createTarget(Object{"protocol": "icmp", "host": "2001:db8::1", "port": nil, "agent_ids": []string{id}})
	ipv6 := createTarget(Object{"host": "2001:db8::2", "agent_ids": []string{id}})
	foreign := createTarget(Object{"agent_ids": []string{str(other, "id")}})
	disabled := createTarget(Object{"enabled": false})
	if err := s.app.scheduleLatencyJobs(ctx, now, ""); err != nil {
		t.Fatal(err)
	}
	jobs, err := s.app.store.list(ctx, "probe_job")
	if err != nil || len(jobs) != 2 {
		t.Fatal("legacy jobs", jobs, err)
	}
	for _, job := range jobs {
		if str(job, "agent_id") == id {
			t.Fatal("scheduled direct agent", job)
		}
	}
	core, _ := telemetryFixture(t)
	configBody := Object{"config": core, "revision": nil, "installation": Object{"service_tier": nil, "config_path": "/config", "executable_path": "/pa", "auto_update_supported": false}}
	legacyConfig := call("POST", "/api/public/agent/config/"+str(other, "token"), configBody, 200)
	if encode(legacyConfig) != encode(Object{"ok": true, "runtime_config": nil}) {
		t.Fatal("legacy response changed", legacyConfig)
	}
	configPath := "/api/public/agent/config/" + secret
	config := call("GET", configPath, nil, 200)
	targets := array(config["latency_targets"])
	if len(targets) != 3 {
		t.Fatal(config)
	}
	for _, value := range targets {
		target := object(value)
		if len(target) != 8 || !contains([]string{str(tcp, "id"), str(icmp, "id"), str(ipv6, "id")}, str(target, "id")) {
			t.Fatal(target)
		}
		if str(target, "id") == str(ipv6, "id") && str(target, "target") != "[2001:db8::2]:443" || str(target, "id") == str(icmp, "id") && str(target, "target") != "2001:db8::1" {
			t.Fatal("address", target)
		}
	}
	etag := `"` + str(config, "latency_targets_version") + `"`
	conditional := func(match string, status int) {
		t.Helper()
		req, err := http.NewRequest("GET", s.server.URL+configPath, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("If-None-Match", match)
		res, err := s.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != status || res.Header.Get("Cache-Control") != "private, no-cache" {
			t.Fatal(res.StatusCode, string(raw), err)
		}
		if status == 304 && (len(raw) != 0 || res.Header.Get("ETag") != etag) {
			t.Fatal("304 body or ETag", string(raw), res.Header)
		}
	}
	for _, match := range []string{etag, "W/" + etag, `"other", ` + etag, "*"} {
		conditional(match, 304)
	}
	conditional(`"other"`, 200)
	exchange := call("POST", configPath, configBody, 200)
	if !reflect.DeepEqual(exchange["latency_targets"], config["latency_targets"]) || exchange["latency_targets_version"] != config["latency_targets_version"] {
		t.Fatal("POST/GET mismatch", exchange, config)
	}
	unchanged := clone(configBody)
	unchanged["latency_targets_version"] = config["latency_targets_version"]
	response := call("POST", configPath, unchanged, 200)
	if response["latency_targets_unchanged"] != true || response["latency_targets"] != nil {
		t.Fatal(response)
	}
	unchanged["latency_targets_version"] = nil
	call("POST", configPath, unchanged, 400)
	call("PUT", "/api/admin/agent-latency-targets/"+str(tcp, "id"), Object{"interval_seconds": 90}, 200)
	conditional(etag, 200)
	call("GET", "/api/public/agent/config/bad", nil, 401)
	call("POST", "/api/public/agent/latency-results/bad", Object{}, 401)
	path := "/api/public/agent/latency-results/" + secret
	pushPath := "/api/public/agent/push/" + secret
	frame := func(samples []any) Object {
		return Object{"jsonrpc": "2.0", "id": 1, "method": "latency_results", "params": Object{"samples": samples}}
	}
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.server.URL, "http")+"/api/public/agent/"+secret, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	send := func(message Object) Object {
		t.Helper()
		if err := conn.WriteJSON(message); err != nil {
			t.Fatal(err)
		}
		if err := conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		var result Object
		if err := conn.ReadJSON(&result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	versions := map[string]string{}
	for _, raw := range array(call("GET", configPath, nil, 200)["latency_targets"]) {
		target := object(raw)
		versions[str(target, "id")] = str(target, "target_version")
	}
	sample := Object{"target_id": tcp["id"], "target_version": versions[str(tcp, "id")], "observed_at": now, "success": true, "latency_ms": 12.5}
	fixture := directLatencyFixture(t)
	for _, value := range array(fixture["samples"]) {
		item := object(value)
		if boolean(item["valid"]) {
			continue
		}
		invalid := latencyFixtureSample(fixture, item)
		if str(invalid, "target_id") == "tcp" {
			invalid["target_id"] = tcp["id"]
		}
		if validNumber(invalid["observed_at"]) {
			invalid["observed_at"] = number(invalid["observed_at"]) + float64(now-integer(fixture, "now"))
		}
		if str(item, "name") == "future" {
			invalid["observed_at"] = time.Now().Unix() + 3600
		}
		samples := []any{sample, invalid}
		if str(call("POST", path, Object{"samples": samples}, 400), "error") != "latency_results_invalid" || str(call("POST", pushPath, frame(samples), 400), "error") != "latency_results_invalid" {
			t.Fatal(str(item, "name"))
		}
		if integer(object(send(frame(samples))["error"]), "code") != -32602 {
			t.Fatal("RPC invalid params", str(item, "name"))
		}
	}
	for _, samples := range [][]any{{}, {nil}, make([]any, 65)} {
		call("POST", path, Object{"samples": samples}, 400)
		call("POST", pushPath, frame(samples), 400)
		if integer(object(send(frame(samples))["error"]), "code") != -32602 {
			t.Fatal("RPC batch validation")
		}
	}
	rejectTarget := func(targetID string) {
		t.Helper()
		bad := clone(sample)
		bad["target_id"] = targetID
		samples := []any{sample, bad}
		for _, route := range []string{path, pushPath} {
			input := Object{"samples": samples}
			if route == pushPath {
				input = frame(samples)
			}
			if str(call("POST", route, input, 403), "error") != "latency_target_forbidden" {
				t.Fatal("target authorization")
			}
		}
		err := object(send(frame(samples))["error"])
		if integer(err, "code") != -32003 || str(err, "message") != "latency_target_forbidden" || integer(object(err["data"]), "status") != 403 {
			t.Fatal(err)
		}
	}
	for _, target := range []string{"missing", str(foreign, "id"), str(disabled, "id")} {
		rejectTarget(target)
	}
	report(agent, []string{directLatencyCapability, "probe_tcp"})
	rejectTarget(str(icmp, "id"))
	if len(array(call("GET", configPath, nil, 200)["latency_targets"])) != 2 {
		t.Fatal("capability filter")
	}
	report(agent, capabilities)
	var count int
	if err := s.app.store.db.QueryRow("SELECT COUNT(*) FROM agent_latency_samples").Scan(&count); err != nil || count != 0 {
		t.Fatal("invalid batch wrote samples", count, err)
	}
	if _, err := s.app.store.db.Exec("CREATE TRIGGER direct_latency_fail BEFORE INSERT ON agent_latency_samples WHEN NEW.error='rollback' BEGIN SELECT RAISE(ABORT,'fixture failure'); END"); err != nil {
		t.Fatal(err)
	}
	failing := []any{sample, Object{"target_id": icmp["id"], "target_version": versions[str(icmp, "id")], "observed_at": now, "success": false, "error": "rollback"}}
	if str(call("POST", path, Object{"samples": failing}, 500), "error") != "internal_error" || str(call("POST", pushPath, frame(failing), 500), "error") != "internal_error" {
		t.Fatal("persistence failure response")
	}
	if err := s.app.store.db.QueryRow("SELECT COUNT(*) FROM agent_latency_samples").Scan(&count); err != nil || count != 0 {
		t.Fatal("failed batch did not roll back", count, err)
	}
	if _, err := s.app.store.db.Exec("DROP TRIGGER direct_latency_fail"); err != nil {
		t.Fatal(err)
	}
	samples := []any{sample, Object{"target_id": icmp["id"], "target_version": versions[str(icmp, "id")], "observed_at": now, "success": false, "error": "timeout"}, sample}
	response = call("POST", path, Object{"samples": samples}, 200)
	if integer(response, "accepted") != 2 || integer(response, "duplicate") != 1 || integer(response, "rejected") != 0 || response["ok"] != true {
		t.Fatal(response)
	}
	response = object(array(call("POST", pushPath, frame(samples), 200)["acks"])[0])
	if integer(response, "accepted") != 0 || integer(response, "duplicate") != 3 || response["ack"] != true {
		t.Fatal(response)
	}
	if integer(object(send(frame(samples))["result"]), "duplicate") != 3 {
		t.Fatal("WS duplicate")
	}
	concurrent := clone(sample)
	concurrent["observed_at"] = float64(now - 1)
	results := make(chan Object, 2)
	errors := make(chan error, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			result, err := s.app.submitDirectLatencyResults(ctx, agent, Object{"samples": []any{concurrent}}, now)
			results <- result
			errors <- err
		}()
	}
	wg.Wait()
	close(results)
	close(errors)
	for err := range errors {
		if err != nil {
			t.Fatal(err)
		}
	}
	accepted, duplicate := int64(0), int64(0)
	for result := range results {
		accepted += integer(result, "accepted")
		duplicate += integer(result, "duplicate")
	}
	if accepted != 1 || duplicate != 1 {
		t.Fatal("concurrent replay", accepted, duplicate)
	}
	batch := []any{}
	for i := 0; i < 64; i++ {
		row := clone(sample)
		row["observed_at"] = now - 2 - int64(i)
		batch = append(batch, row)
	}
	if integer(object(array(call("POST", pushPath, frame(batch), 200)["acks"])[0]), "accepted") != 64 || integer(object(send(frame(batch))["result"]), "duplicate") != 64 || integer(call("POST", path, Object{"samples": batch}, 200), "duplicate") != 64 {
		t.Fatal("64 sample batch")
	}
	call("POST", pushPath, []any{frame(batch), frame([]any{sample})}, 413)
	for _, action := range []string{"probe", "active"} {
		key := "enabled"
		if action == "active" {
			key = "active"
		}
		call("POST", "/api/admin/agents/"+id+"/"+action, Object{key: false}, 200)
		if len(array(call("GET", configPath, nil, 200)["latency_targets"])) != 0 || len(array(call("POST", configPath, configBody, 200)["latency_targets"])) != 0 {
			t.Fatal("disabled config")
		}
		if str(call("POST", path, Object{"samples": samples}, 403), "error") != "agent_probe_disabled" || str(call("POST", pushPath, frame(samples), 403), "error") != "agent_probe_disabled" || str(object(send(frame(samples))["error"]), "message") != "agent_probe_disabled" {
			t.Fatal("disabled agent accepted")
		}
		call("POST", "/api/admin/agents/"+id+"/"+action, Object{key: true}, 200)
	}
	presentation := call("GET", "/api/admin/presentation", nil, 200)
	presentationConfig := object(presentation["config"])
	presentationConfig["agentEnabled"] = true
	call("PUT", "/api/admin/presentation", Object{"config": presentationConfig, "revision": presentation["revision"]}, 200)
	groupID := str(call("POST", "/api/admin/agent-groups", Object{"name": "Direct group", "weight": 0}, 201), "id")
	scoped := createTarget(Object{"group_ids": []string{groupID}})
	move := func(group any) {
		call("PUT", "/api/admin/agents/"+id+"/taxonomy", Object{"group_id": group, "tag_ids": []string{}}, 200)
	}
	inherited := func() Object {
		for _, item := range array(call("GET", configPath, nil, 200)["latency_targets"]) {
			if object(item)["id"] == scoped["id"] {
				return object(item)
			}
		}
		return nil
	}
	if inherited() != nil {
		t.Fatal("group target assigned before joining")
	}
	move(groupID)
	issued := inherited()
	if issued == nil || issued["group_ids"] != nil {
		t.Fatal(issued)
	}
	move(nil)
	if inherited() != nil {
		t.Fatal("group target retained after leaving")
	}
	old := clone(sample)
	old["target_id"], old["target_version"] = scoped["id"], issued["target_version"]
	if str(call("POST", path, Object{"samples": []any{old}}, 403), "error") != "latency_target_forbidden" {
		t.Fatal("accepted removed group")
	}
	call("DELETE", "/api/admin/agent-latency-targets/"+str(scoped, "id"), nil, 200)
	editPath := "/api/admin/agent-latency-targets/" + str(tcp, "id")
	findTarget := func(targets any) Object {
		t.Helper()
		for _, raw := range array(targets) {
			row := object(raw)
			if str(row, "target_id") == str(tcp, "id") {
				return row
			}
		}
		t.Fatal("public TCP target missing", targets)
		return nil
	}
	readSummary := func() Object {
		return findTarget(object(call("GET", "/api/public/agents/"+id, nil, 200)["agent"])["latency_summaries"])
	}
	readRange := func() Object {
		return findTarget(call("GET", "/api/public/agents/"+id+"/latency?range=24h", nil, 200)["targets"])
	}
	oldFailure := clone(sample)
	oldFailure["observed_at"], oldFailure["success"], oldFailure["latency_ms"], oldFailure["error"] = now-66, false, nil, "old port"
	if integer(call("POST", path, Object{"samples": []any{oldFailure}}, 200), "accepted") != 1 {
		t.Fatal("old endpoint failure was not saved")
	}
	if before := readRange(); len(array(before["points"])) != 67 || integer(before, "baseline_sample_count") != 66 {
		t.Fatal("old endpoint history missing", before)
	}
	_ = readSummary() // Cache the old endpoint before making the change.
	call("PUT", editPath, Object{"port": 22}, 200)
	if empty := readSummary(); len(array(empty["points"])) != 0 || empty["latest_ms"] != nil || integer(empty, "baseline_sample_count") != 0 {
		t.Fatal("old series leaked into the new endpoint", empty)
	}
	if str(call("POST", path, Object{"samples": []any{sample}}, 409), "error") != "latency_target_stale" {
		t.Fatal("old target version accepted")
	}
	next := clone(sample)
	next["latency_ms"] = 3
	for _, raw := range array(call("GET", configPath, nil, 200)["latency_targets"]) {
		target := object(raw)
		if target["id"] == tcp["id"] {
			next["target_version"] = target["target_version"]
		}
	}
	if next["target_version"] == sample["target_version"] || integer(call("POST", path, Object{"samples": []any{next}}, 200), "accepted") != 1 {
		t.Fatal("new target version in same second not accepted")
	}
	current := readSummary()
	if len(array(current["points"])) != 1 || number(current["latest_ms"]) != 3 || number(current["loss_percent"]) != 0 || integer(current, "baseline_sample_count") != 1 || current["baseline_ms"] != nil || current["jitter_ms"] != nil {
		t.Fatal("new direct sample was not isolated", current)
	}
	if ranged := readRange(); len(array(ranged["points"])) != 1 || number(ranged["avg_ms"]) != 3 {
		t.Fatal("range mixed endpoint history", ranged)
	}
	renamed := call("PUT", editPath, Object{"name": "Renamed", "agent_ids": []string{id}, "sort_order": 2}, 200)
	if strings.Contains(encode(renamed), "endpoint_epoch") || strings.Contains(encode(call("GET", "/api/admin/agent-latency-targets", nil, 200)), "endpoint_epoch") {
		t.Fatal("internal endpoint epoch leaked into the management API")
	}
	if afterRename := readSummary(); !reflect.DeepEqual(afterRename["points"], current["points"]) {
		t.Fatal("metadata edit reset history", afterRename)
	}
	call("PUT", editPath, Object{"port": 443}, 200)
	if len(array(readSummary()["points"])) != 0 || len(array(readRange()["points"])) != 0 {
		t.Fatal("returning to the old port revived an earlier series")
	}
	if err := s.app.store.db.QueryRow("SELECT COUNT(*) FROM agent_latency_samples WHERE target_id=?", tcp["id"]).Scan(&count); err != nil || count != 68 {
		t.Fatal("old series must remain in storage", count, err)
	}
	call("PUT", editPath, Object{"enabled": false}, 200)
	rejectTarget(str(tcp, "id"))
	currentJobs, err := s.app.store.list(ctx, "probe_job")
	if err != nil || len(currentJobs) != len(jobs) {
		t.Fatal("direct writes created jobs", err)
	}
	legacyJobs := array(call("GET", "/api/public/agent/jobs/"+str(other, "token"), nil, 200)["jobs"])
	if len(legacyJobs) == 0 {
		t.Fatal("legacy queue empty")
	}
	job := object(legacyJobs[0])
	legacy := Object{"run_id": job["run_id"], "lease_token": job["lease_token"], "observed_at": time.Now().Unix(), "status": 1, "status_code": 0, "latency_ms": 3, "message": "", "addons": Object{}}
	call("POST", "/api/public/agent/results/"+str(other, "token"), legacy, 200)
	if call("POST", "/api/public/agent/results/"+str(other, "token"), legacy, 200)["duplicate"] != true {
		t.Fatal("legacy duplicate")
	}
}
