package polaris

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLatencySchemaUpgradesLegacySamples(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "schema.db")
	store, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.db.Exec(`INSERT INTO agent_latency_targets(id,name,protocol,host,port,interval_seconds,timeout_ms,agent_ids,is_public,enabled,sort_order,created_at,updated_at) VALUES('t1','Legacy','tcp','1.1.1.1',443,60,3000,'[]',1,1,0,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')`); err != nil {
		store.db.Close()
		t.Fatal(err)
	}
	for _, statement := range []string{
		"DROP INDEX idx_agent_latency_samples_endpoint",
		"ALTER TABLE agent_latency_samples DROP COLUMN endpoint_epoch",
		"ALTER TABLE agent_latency_targets DROP COLUMN endpoint_epoch",
		"ALTER TABLE agent_latency_targets DROP COLUMN group_ids",
		"ALTER TABLE agent_latency_targets DROP COLUMN excluded_agent_ids",
		"ALTER TABLE agent_latency_samples DROP COLUMN target_version",
	} {
		if _, err = store.db.Exec(statement); err != nil {
			store.db.Close()
			t.Fatal(err)
		}
	}
	if _, err = store.db.Exec(`INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at) VALUES('s1','t1','a1',12.5,1,NULL,'2025-01-01T00:01:00Z')`); err != nil {
		store.db.Close()
		t.Fatal(err)
	}
	store.db.Close()

	upgraded, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatalf("expected legacy schema to upgrade on open: %v (cause: %v)", err, err.(*databaseOpenError).Unwrap())
	}
	var legacyVersion *string
	var targetEpoch, sampleEpoch, groups, excluded string
	if err = upgraded.db.QueryRow(`SELECT s.target_version,t.endpoint_epoch,s.endpoint_epoch,t.group_ids,t.excluded_agent_ids FROM agent_latency_samples s JOIN agent_latency_targets t ON t.id=s.target_id WHERE s.id='s1'`).Scan(&legacyVersion, &targetEpoch, &sampleEpoch, &groups, &excluded); err != nil {
		upgraded.db.Close()
		t.Fatal(err)
	}
	if groups != "[]" || excluded != "[]" || targetEpoch != "" || sampleEpoch != targetEpoch {
		upgraded.db.Close()
		t.Fatal("the legacy target and its sample should remain in the initial series", targetEpoch, sampleEpoch)
	}
	if legacyVersion != nil {
		upgraded.db.Close()
		t.Fatalf("expected legacy row target_version to stay NULL, got %q", *legacyVersion)
	}
	if _, err = upgraded.db.Exec(`INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at,target_version) VALUES('s2','t1','a1',8.2,1,NULL,'2025-01-01T00:02:00Z','v2')`); err != nil {
		upgraded.db.Close()
		t.Fatal(err)
	}
	upgraded.db.Close()

	reopened, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatalf("expected idempotent reopen after upgrade: %v", err)
	}
	reopened.db.Close()
}

func TestDirectProbeDetailsAndVersionedSlot(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	call := func(t *testing.T, path string, input Object, status int) Object {
		t.Helper()
		code, result := s.request(t, "POST", path, input, true)
		expectStatus(t, code, status, result)
		return result
	}
	raw, err := os.ReadFile("../../../../test/fixtures/agent-probe-capabilities.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []Object
	if err = json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	agent := call(t, "/api/admin/agents", Object{"name": "Tail probe"}, 201)
	id := str(agent, "id")
	caps := []string{directMonitorProbeCapability, "probe_http", "probe_tls", "probe_dns", "probe_http_chain", "probe_ssl", "probe_domain"}
	now := time.Now().Unix()
	if err = s.app.store.put(ctx, "machine", id, Object{"capabilities": caps, "reported_at": now}); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range fixtures {
		kind := str(fixture, "type")
		if !contains([]string{"http", "tls", "dns", "http_chain"}, kind) {
			continue
		}
		t.Run(kind, func(t *testing.T) {
			opts := clone(object(fixture["options"]))
			opts["check_source"] = Object{"type": "agent", "agent_id": id}
			input := Object{"name": kind, "type": kind, "target": fixture["target"], "interval_sec": 60, "options_json": opts}
			if kind == "http" {
				opts["dns"] = Object{"recordType": "A", "resolver": "https://cloudflare-dns.com/dns-query", "expected": ""}
				input["check_ssl"], input["check_domain"], input["check_dns"] = 1, 1, 1
			}
			created := call(t, "/api/monitors", input, 201)
			m, err := s.app.store.get(ctx, "monitor", str(created, "id"))
			if err != nil {
				t.Fatal(err)
			}
			sample := clone(object(fixture["result"]))
			sample["monitor_id"], sample["source_version"], sample["scheduled_at"], sample["observed_at"] = m["id"], sourceVersion(m, id), now/60*60, now
			sample["status"], sample["status_code"], sample["latency_ms"], sample["message"] = 1, 201, 12.5, "probe detail"
			if kind == "http" {
				sample["status"] = 0
				sample["addons"] = Object{
					"ssl":    Object{"status": 2, "message": "untrusted", "observed_at": now, "days_left": 2, "tls_valid": false},
					"domain": Object{"status": 1, "message": "registered", "observed_at": now, "days_left": 300},
					"dns":    Object{"status": 1, "message": "resolved", "observed_at": now, "records": []any{"192.0.2.1"}, "rcode": "NOERROR"},
				}
			}
			sample = clone(sample)
			result, err := s.app.submitDirectMonitorProbeResults(ctx, agent, Object{"samples": []any{sample}}, now)
			if err != nil || integer(result, "accepted") != 1 {
				t.Fatal(result, err)
			}
			stored, err := s.app.directMonitorSamples(ctx, m, id, now)
			if err != nil || len(stored) != 1 {
				t.Fatal(stored, err)
			}
			for _, key := range []string{"status_code", "message", "steps", "days_left", "records", "addons"} {
				if encode(stored[0][key]) != encode(sample[key]) {
					t.Fatal("lost detail", key, stored)
				}
			}
			if err = s.app.completeDirectMonitorProbe(ctx, m, id, now); err != nil {
				t.Fatal(err)
			}
			live, err := s.app.store.get(ctx, "live", str(m, "id"))
			if err != nil || integer(live, "code") != 201 {
				t.Fatal(live, err)
			}
			for key, value := range object(stored[0]["primary"]) {
				if encode(live[key]) != encode(value) {
					t.Fatal("lost live detail", key, live)
				}
			}
			if kind == "http" && (object(live["ssl"])["tls_valid"] != false || number(object(live["ssl"])["days"]) != 2 || number(object(live["domain"])["days"]) != 300 || encode(object(live["dns"])["records"]) != encode([]any{"192.0.2.1"})) {
				t.Fatal("lost addons", live)
			}
			m["timeout_ms"] = integer(m, "timeout_ms") + 1
			if err = s.app.store.put(ctx, "monitor", str(m, "id"), m); err != nil {
				t.Fatal(err)
			}
			sample["source_version"] = sourceVersion(m, id)
			result, err = s.app.submitDirectMonitorProbeResults(ctx, agent, Object{"samples": []any{sample}}, now)
			if err != nil || integer(result, "accepted") != 1 {
				t.Fatal("new version discarded as duplicate", result, err)
			}
			result, err = s.app.submitDirectMonitorProbeResults(ctx, agent, Object{"samples": []any{sample}}, now)
			if err != nil || integer(result, "duplicate") != 1 {
				t.Fatal(result, err)
			}
			stored, err = s.app.directMonitorSamples(ctx, m, id, now)
			if err != nil || len(stored) != 1 || stored[0]["source_version"] != sample["source_version"] {
				t.Fatal("version projection", stored, err)
			}
		})
	}
}

func TestTrafficViewNonfiniteTotals(t *testing.T) {
	now := int64(1700000000)
	start, _ := trafficCycle(now, 1)
	config := Object{"traffic_reset_day": 1, "traffic_quota_mode": "both", "traffic_quota_bytes": 1}
	for _, values := range [][2]float64{{1e308, 1e308}, {math.Inf(1), 1}, {math.NaN(), 1}} {
		state := Object{"cycle_start": start, "reset_day": 1, "tx_bytes": values[0], "rx_bytes": values[1]}
		view := trafficView(config, state, now)
		if view["traffic_used_bytes"] != nil || view["traffic_used_percent"] != nil {
			t.Fatal("invalid aggregate must be unknown", view)
		}
		if _, err := json.Marshal(view); err != nil {
			t.Fatal(err)
		}
	}
	view := trafficView(config, Object{"cycle_start": start, "reset_day": 1, "tx_bytes": 1e308, "rx_bytes": 0}, now)
	if view["traffic_used_bytes"] != 1e308 || view["traffic_used_percent"] != nil {
		t.Fatal("percentage overflow", view)
	}
	view = trafficView(config, Object{"cycle_start": start, "reset_day": 1, "tx_bytes": 10, "rx_bytes": 20}, now)
	if number(view["traffic_used_bytes"]) != 30 || number(view["traffic_used_percent"]) != 3000 {
		t.Fatal(view)
	}
}

func TestThemeRepeatableDefault(t *testing.T) {
	for _, flag := range []any{nil, true, false} {
		declaration := themeLayoutDeclarationFixture()
		block := object(array(declaration["blocks"])[0])
		if flag != nil {
			block["repeatable"] = flag
		}
		declaration["defaults"] = Object{"list": []any{"hero_block", "hero_block"}}
		if validateThemeLayoutDeclaration(declaration) != (flag != false) {
			t.Fatalf("declaration repeatable=%v", flag)
		}
		layout := Object{"version": 1, "preset": "compact", "list": Object{"blocks": []any{
			Object{"id": "first", "type": "hero_block", "visible": true},
			Object{"id": "second", "type": "hero_block", "visible": true},
		}}}
		if validateThemePageLayout(layout, declaration) != (flag != false) {
			t.Fatalf("page repeatable=%v", flag)
		}
	}
}
