package polaris

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"sort"
	"testing"
	"time"
)

func telemetryFixture(t *testing.T) (Object, Object) {
	t.Helper()
	raw, err := os.ReadFile("../../../../test/fixtures/agent-telemetry-config.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture Object
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return object(fixture["core"]), object(fixture["defaults"])
}

func TestAgentTelemetryConfigValidation(t *testing.T) {
	core, defaults := telemetryFixture(t)
	full := clone(core)
	keys := []string{}
	for key, value := range defaults {
		full[key] = value
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for mask := 0; mask < 1<<len(keys); mask++ {
		partial, expected := clone(core), clone(full)
		for i, key := range keys {
			if mask&(1<<i) != 0 {
				partial[key] = !defaults[key].(bool)
				expected[key] = partial[key]
			}
		}
		if !validRuntimeConfig(partial) || !reflect.DeepEqual(partial, expected) {
			t.Fatalf("subset %d: %v, want %v", mask, partial, expected)
		}
	}
	for key, value := range defaults {
		for _, invalid := range []any{nil, float64(0), float64(1), "true", []any{}, Object{}} {
			config := clone(core)
			config[key] = invalid
			if validRuntimeConfig(config) {
				t.Fatalf("accepted %s=%v", key, invalid)
			}
		}
		changed := clone(full)
		changed[key] = !value.(bool)
		if runtimeConfigsEqual(full, changed) {
			t.Fatalf("ignored %s", key)
		}
	}
	for key := range core {
		config := clone(full)
		delete(config, key)
		if validRuntimeConfig(config) {
			t.Fatalf("accepted missing %s", key)
		}
	}
	for _, key := range []string{"unknown", "collect_unknown", "constructor", "__proto__"} {
		config := clone(core)
		config[key] = true
		if validRuntimeConfig(config) {
			t.Fatalf("accepted %s", key)
		}
	}
	for _, key := range []string{"sample_interval_secs", "report_interval_secs"} {
		for _, invalid := range []any{"5", nil, math.NaN(), math.Inf(1), 1.5} {
			config := clone(full)
			config[key] = invalid
			if validRuntimeConfig(config) {
				t.Fatalf("accepted %s=%v", key, invalid)
			}
		}
	}
	if validRuntimeConfig(nil) {
		t.Fatal("accepted nil config")
	}
	for _, capabilities := range [][]string{nil, {"commands"}, {"Telemetry_config_v1"}, {"telemetry_config_v1"}} {
		expected := core
		if contains(capabilities, "telemetry_config_v1") {
			expected = full
		}
		if got := runtimeConfigForCapabilities(full, capabilities); !reflect.DeepEqual(got, expected) {
			t.Fatalf("dispatch: %v, want %v", got, expected)
		}
	}
}

func TestAgentTelemetryConfigExchange(t *testing.T) {
	s := newTestServer(t)
	core, defaults := telemetryFixture(t)
	code, agent := s.request(t, "POST", "/api/admin/agents", Object{"name": "Telemetry"}, true)
	expectStatus(t, code, 201, agent)
	id := str(agent, "id")
	code, out := s.request(t, "PUT", "/api/admin/settings", Object{"security.allowAgentCommands": true}, true)
	expectStatus(t, code, 200, out)
	installation := Object{"service_tier": nil, "config_path": "/config", "executable_path": "/polaris-agent", "auto_update_supported": true}
	exchange := func(config Object, revision any, status int) Object {
		t.Helper()
		code, out := s.request(t, "POST", "/api/public/agent/config/"+str(agent, "token"), Object{"config": config, "revision": revision, "installation": installation}, false)
		expectStatus(t, code, status, out)
		return out
	}
	exchange(core, nil, 200)
	full := clone(core)
	for key, value := range defaults {
		full[key] = value
	}
	code, out = s.request(t, "GET", "/api/admin/agents/"+id+"/config", nil, true)
	expectStatus(t, code, 200, out)
	if !reflect.DeepEqual(object(out["current"]), full) {
		t.Fatal("defaults missing", out)
	}
	for _, change := range []Object{{"collect_gpus": nil}, {"collect_containers": 1}, {"extra": true}} {
		invalid := clone(core)
		for key, value := range change {
			invalid[key] = value
		}
		exchange(invalid, nil, 400)
		code, out = s.request(t, "PUT", "/api/admin/agents/"+id+"/config", Object{"config": invalid, "expected_revision": nil}, true)
		expectStatus(t, code, 400, out)
	}
	partial := clone(core)
	partial["collect_gpus"] = false
	partial["collect_containers"] = true
	desired := clone(full)
	desired["collect_gpus"] = false
	desired["collect_containers"] = true
	code, out = s.request(t, "PUT", "/api/admin/agents/"+id+"/config", Object{"config": partial, "expected_revision": nil}, true)
	expectStatus(t, code, 200, out)
	revision := out["revision"]
	code, out = s.request(t, "GET", "/api/admin/agents/"+id+"/config", nil, true)
	expectStatus(t, code, 200, out)
	if !reflect.DeepEqual(object(out["desired"]), desired) {
		t.Fatal("desired defaults missing", out)
	}
	for _, capabilities := range [][]string{{}, {"commands"}, {"telemetry_config_v1"}} {
		basic := Object{"name": "Telemetry", "cpu_cores": 2, "mem_total": 1024, "version": "1.0.0", "transport": "http", "report_interval_secs": 60, "capabilities": capabilities}
		code, out = s.request(t, "POST", "/api/public/agent/push/"+str(agent, "token"), Object{"method": "basicReport", "params": basic}, false)
		expectStatus(t, code, 200, out)
		delivery := object(exchange(core, nil, 200)["runtime_config"])
		expected := core
		if contains(capabilities, "telemetry_config_v1") {
			expected = desired
		}
		if delivery["revision"] != revision || !reflect.DeepEqual(object(delivery["config"]), expected) {
			t.Fatal("wrong delivery", delivery)
		}
		if result := exchange(object(delivery["config"]), revision, 200); result["runtime_config"] != nil {
			t.Fatal("ACK remained pending", result)
		}
	}
	for key := range defaults {
		changed := clone(desired)
		changed[key] = !desired[key].(bool)
		if result := exchange(changed, revision, 200); object(result["runtime_config"])["revision"] != revision {
			t.Fatal("ignored telemetry mismatch", key, result)
		}
	}
	if result := exchange(desired, revision, 200); result["runtime_config"] != nil {
		t.Fatal(result)
	}
}

func TestAgentTelemetryReportClearing(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	code, agent := s.request(t, "POST", "/api/admin/agents", Object{"name": "Privacy"}, true)
	expectStatus(t, code, 201, agent)
	push := func(method string, params Object, status int) Object {
		t.Helper()
		code, out := s.request(t, "POST", "/api/public/agent/push/"+str(agent, "token"), Object{"method": method, "params": params}, false)
		expectStatus(t, code, status, out)
		return out
	}
	read := func(keys []string) Object {
		t.Helper()
		live, err := s.app.store.get(ctx, "machine", str(agent, "id"))
		if err != nil {
			t.Fatal(err)
		}
		return project(live, keys)
	}
	basic := Object{"name": "Privacy", "cpu_cores": 2, "mem_total": 1024, "version": "1.0.0", "transport": "http", "report_interval_secs": 60, "capabilities": []any{}}
	metadata := Object{"os": "Linux", "arch": "x86_64", "kernel": "6.1", "cpu_model": "Private CPU", "virtualization": "kvm"}
	keys := []string{"os", "arch", "kernel", "cpu_model", "virtualization"}
	cleared := Object{}
	for _, key := range keys {
		cleared[key] = nil
	}
	for _, omit := range []bool{true, false} {
		params := clone(basic)
		for key, value := range metadata {
			params[key] = value
		}
		push("basicReport", params, 200)
		if got := read(keys); !reflect.DeepEqual(got, metadata) {
			t.Fatal(got)
		}
		for _, key := range keys {
			if omit {
				delete(params, key)
			} else {
				params[key] = nil
			}
		}
		push("basicReport", params, 200)
		if got := read(keys); !reflect.DeepEqual(got, cleared) {
			t.Fatal("metadata residue", got)
		}
	}
	for _, key := range keys {
		for _, invalid := range []any{0, false, []any{}, Object{}} {
			params := clone(basic)
			params[key] = invalid
			push("basicReport", params, 400)
		}
	}
	populated := Object{"gpus": []any{Object{"index": 0, "name": "GPU"}}, "sensors": []any{Object{"name": "CPU", "temp_c": 42}}, "containers": []any{Object{"id": "container", "name": "Private container", "runtime": "docker", "state": "running"}}}
	keys = []string{"gpus_json", "sensors_json", "containers_json"}
	cleared = Object{"gpus_json": nil, "sensors_json": nil, "containers_json": nil}
	empty := Object{"gpus": []any{}, "sensors": []any{}, "containers": []any{}}
	observed := time.Now().Unix() - 100
	report := func(extra Object, at int64) Object {
		params := reportParams(at)
		for key, value := range extra {
			params[key] = value
		}
		return push("report", params, 200)
	}
	report(empty, observed)
	if got := read(keys); !reflect.DeepEqual(got, cleared) {
		t.Fatal("empty initial report", got)
	}
	observed++
	report(populated, observed)
	stored := read(keys)
	for _, key := range keys {
		if stored[key] == nil {
			t.Fatal("missing collection", key)
		}
	}
	for _, extra := range []Object{{}, {"gpus": nil, "sensors": nil, "containers": nil}} {
		observed++
		report(extra, observed)
		if got := read(keys); !reflect.DeepEqual(got, stored) {
			t.Fatal("omitted/null changed collections", got)
		}
	}
	report(empty, observed-10)
	if got := read(keys); !reflect.DeepEqual(got, stored) {
		t.Fatal("stale report changed collections", got)
	}
	for key := range populated {
		observed++
		report(populated, observed)
		observed++
		report(Object{key: []any{}}, observed)
		expected := clone(stored)
		expected[key+"_json"] = nil
		if got := read(keys); !reflect.DeepEqual(got, expected) {
			t.Fatal("independent clearing", key, got)
		}
	}
	observed++
	report(empty, observed)
	if got := read(keys); !reflect.DeepEqual(got, cleared) {
		t.Fatal("collection residue", got)
	}
}
