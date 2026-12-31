package polaris

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

const directMonitorProbeCapability = "direct_monitor_probe_v1"
const maxDirectMonitorProbeSamples = 64

func directProbeInteger(value any, low, high float64) bool {
	return resultNumber(value, low, high) && number(value) == math.Trunc(number(value))
}

func validDirectMonitorProbeSamples(input Object) bool {
	samples, ok := input["samples"].([]any)
	if !ok || len(samples) == 0 || len(samples) > maxDirectMonitorProbeSamples {
		return false
	}
	for _, raw := range samples {
		sample := object(raw)
		if !resultText(sample["monitor_id"], 128) || !directLatencyNonblank(str(sample, "monitor_id")) || !directLatencyNonblank(str(sample, "source_version")) ||
			!directProbeInteger(sample["scheduled_at"], 1, 9007199254740991) || !directProbeInteger(sample["observed_at"], 1, 9007199254740991) ||
			!directProbeInteger(sample["status"], 0, 2) || !resultNumber(sample["latency_ms"], 0, 3600000) ||
			!directProbeInteger(sample["status_code"], 0, 999) || !resultText(sample["message"], 512) {
			return false
		}
	}
	return true
}

func directMonitorProbeStatus(sample, target Object, now int64) (int64, bool) {
	window := int64(math.Ceil(number(target["timeout_ms"])/1000)) + 120
	scheduled, observed := integer(sample, "scheduled_at"), integer(sample, "observed_at")
	if scheduled%integer(target, "interval_sec") != 0 || scheduled > now+15 || scheduled < now-integer(target, "interval_sec")-window ||
		observed < scheduled-30 || observed > scheduled+window || observed < now-window || observed > now+15 {
		return 0, false
	}
	if _, valid := probeResultDetails(str(target, "type"), sample, len(array(object(target["options"])["steps"]))); !valid {
		return 0, false
	}
	status := integer(sample, "status")
	if raw, present := sample["addons"]; present {
		addons := object(raw)
		if addons == nil {
			return 0, false
		}
		for key, raw := range addons {
			value := object(raw)
			if !contains([]string{"ssl", "domain", "dns"}, key) || !boolean(target["check_"+key]) || value == nil ||
				!directProbeInteger(value["status"], 1, 2) || !resultText(value["message"], 512) ||
				!directProbeInteger(value["observed_at"], float64(scheduled-30), float64(min(now+15, scheduled+window))) {
				return 0, false
			}
			warning := integer(value, "status") == 2
			if key == "dns" {
				if raw, present := value["records"]; present {
					records, ok := raw.([]any)
					if !ok || len(records) > 64 {
						return 0, false
					}
					for _, record := range records {
						if !resultText(record, 2048) {
							return 0, false
						}
					}
				}
				if rcode, present := value["rcode"]; present && !resultText(rcode, 32) {
					return 0, false
				}
			} else {
				days, present := value["days_left"]
				if !present || days != nil && !resultNumber(days, -365000, 365000) {
					return 0, false
				}
				warning = warning || days == nil || number(days) <= float64(addonWarnDays(target, object(target["options"]), key))
				if key == "ssl" {
					valid, ok := value["tls_valid"].(bool)
					if !ok {
						return 0, false
					}
					warning = warning || !valid
				}
			}
			if status != 0 && warning {
				status = 2
			}
		}
	}
	return status, true
}

func directProbeFrame(value string) string { return fmt.Sprintf("%d:%s", len(value), value) }

func canonicalProbeValue(value any) string {
	if value == nil {
		return "z"
	}
	if text, ok := value.(string); ok {
		return "s" + directProbeFrame(text)
	}
	if flag, ok := value.(bool); ok {
		if flag {
			return "b1"
		}
		return "b0"
	}
	if validNumber(value) {
		n := number(value)
		if n == 0 {
			n = 0
		}
		return fmt.Sprintf("n%016x", math.Float64bits(n))
	}
	var out strings.Builder
	if values, ok := value.([]any); ok {
		for _, item := range values {
			out.WriteString(directProbeFrame(canonicalProbeValue(item)))
		}
		return "a" + directProbeFrame(out.String())
	}
	o := object(value)
	keys := make([]string, 0, len(o))
	for key := range o {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		out.WriteString(directProbeFrame(key))
		out.WriteString(directProbeFrame(canonicalProbeValue(o[key])))
	}
	return "o" + directProbeFrame(out.String())
}

func directMonitorTargetsVersion(targets []Object) string {
	ordered := append([]Object(nil), targets...)
	sort.Slice(ordered, func(i, j int) bool { return str(ordered[i], "monitor_id") < str(ordered[j], "monitor_id") })
	var canonical strings.Builder
	for _, target := range ordered {
		for _, key := range []string{"monitor_id", "source_version", "type", "target", "method", "options", "expected_status", "keyword", "interval_sec", "timeout_ms", "check_ssl", "check_domain", "check_dns", "warn_days"} {
			value := ""
			if key == "options" {
				value = canonicalProbeValue(target[key])
			} else if target[key] != nil {
				value = fmt.Sprint(target[key])
			}
			canonical.WriteString(directProbeFrame(value))
		}
	}
	digest := sha256.Sum256([]byte(canonical.String()))
	return fmt.Sprintf("%x", digest[:8])
}

func directMonitorTarget(m Object, agentID string) Object {
	o := options(m)
	delete(o, "check_source")
	delete(o, "check_sources")
	delete(o, "check_consensus")
	target := project(m, []string{"type", "target", "method", "expected_status", "keyword", "interval_sec", "timeout_ms", "warn_days"})
	target["monitor_id"], target["source_version"], target["options"] = m["id"], sourceVersion(m, agentID), o
	for _, key := range []string{"check_ssl", "check_domain", "check_dns"} {
		target[key] = boolInt(boolean(m[key]))
	}
	return target
}

func directMonitorAssigned(m Object, agentID string, capabilities []string) bool {
	return boolean(m["active"]) && isActiveProbeType(str(m, "type")) && monitorUsesAgent(m, agentID) && supportsMonitorProbe(m, Object{"capabilities": capabilities})
}

func (a *App) agentMonitorConfig(ctx context.Context, agent Object, capabilities []string) (Object, error) {
	targets := []Object{}
	if boolean(agent["active"]) && agent["probe_enabled"] != false {
		monitors, err := a.store.list(ctx, "monitor")
		if err != nil {
			return nil, err
		}
		for _, m := range monitors {
			if directMonitorAssigned(m, str(agent, "id"), capabilities) {
				targets = append(targets, directMonitorTarget(m, str(agent, "id")))
			}
		}
	}
	sort.Slice(targets, func(i, j int) bool { return str(targets[i], "monitor_id") < str(targets[j], "monitor_id") })
	return Object{"monitor_targets_version": directMonitorTargetsVersion(targets), "monitor_targets": targets}, nil
}

func (a *App) agentDirectConfigGet(w http.ResponseWriter, r *http.Request) error {
	agent, err := a.agentByToken(r.Context(), r.PathValue("token"))
	if err != nil {
		return err
	}
	live, err := a.store.get(r.Context(), "machine", str(agent, "id"))
	if err != nil {
		return err
	}
	caps := stringsOf(live["capabilities"])
	if !contains(caps, directMonitorProbeCapability) {
		return a.agentLatencyConfigGet(w, r)
	}
	config, err := a.agentMonitorConfig(r.Context(), agent, caps)
	if err != nil {
		return err
	}
	version := str(config, "monitor_targets_version")
	if contains(caps, directLatencyCapability) {
		latency, err := a.agentLatencyConfig(r.Context(), agent, caps)
		if err != nil {
			return err
		}
		for key, value := range latency {
			config[key] = value
		}
		version = str(latency, "latency_targets_version") + "." + version
	}
	etag := `"` + version + `"`
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("ETag", etag)
	for _, value := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		value = strings.TrimSpace(value)
		if value == "*" || strings.TrimPrefix(value, "W/") == etag {
			w.WriteHeader(304)
			return nil
		}
	}
	respond(w, 200, config)
	return nil
}

func (a *App) submitDirectMonitorProbeResults(ctx context.Context, agent, input Object, now int64) (Object, error) {
	accepted := 0
	err := a.store.mutate(ctx, func(t *transaction) error {
		current, err := t.getForUpdate("agent", str(agent, "id"))
		if err != nil {
			return err
		}
		if current == nil || !constantEqual(str(current, "token"), str(agent, "token")) {
			return failure("invalid token", 401)
		}
		if !boolean(current["active"]) || current["probe_enabled"] == false {
			return failure("agent_probe_disabled", 403)
		}
		if !validDirectMonitorProbeSamples(input) {
			return failure("probe_results_invalid", 400)
		}
		live, err := t.get("machine", str(agent, "id"))
		if err != nil {
			return err
		}
		caps := stringsOf(live["capabilities"])
		if !contains(caps, directMonitorProbeCapability) {
			return failure("monitor_target_forbidden", 403)
		}
		monitors := map[string]Object{}
		for _, raw := range array(input["samples"]) {
			monitors[str(object(raw), "monitor_id")] = nil
		}
		ids := make([]string, 0, len(monitors))
		for id := range monitors {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			monitors[id], err = t.getForUpdate("monitor", id)
			if err != nil {
				return err
			}
		}
		for _, raw := range array(input["samples"]) {
			sample := object(raw)
			m := monitors[str(sample, "monitor_id")]
			if !directMonitorAssigned(m, str(agent, "id"), caps) {
				return failure("monitor_target_forbidden", 403)
			}
			target := directMonitorTarget(m, str(agent, "id"))
			if sample["source_version"] != target["source_version"] {
				return failure("monitor_target_stale", 409)
			}
			status, valid := directMonitorProbeStatus(sample, target, now)
			if !valid {
				return failure("probe_results_invalid", 400)
			}
			id := fmt.Sprintf("%s:%s:%d:%s", str(sample, "monitor_id"), str(agent, "id"), integer(sample, "scheduled_at"), str(sample, "source_version"))
			row := project(sample, []string{"monitor_id", "scheduled_at", "source_version", "observed_at", "latency_ms", "status_code", "message"})
			for _, key := range []string{"steps", "days_left", "records", "registration", "addons"} {
				if value, present := sample[key]; present {
					row[key] = value
				}
			}
			row["node_id"], row["status"] = agent["id"], status
			inserted, err := t.insert("probe_sample", id, row)
			if err != nil {
				return err
			}
			if inserted {
				accepted++
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return Object{"ok": true, "accepted": accepted, "duplicate": len(array(input["samples"])) - accepted, "rejected": 0}, nil
}

func (a *App) agentDirectProbeResults(w http.ResponseWriter, r *http.Request) error {
	agent, err := a.agentByToken(r.Context(), r.PathValue("token"))
	if err != nil {
		return err
	}
	input, err := body(r)
	if err != nil {
		return failure("probe_results_invalid", 400)
	}
	result, err := a.submitDirectMonitorProbeResults(r.Context(), agent, input, time.Now().Unix())
	if err != nil {
		return err
	}
	respond(w, 200, result)
	return nil
}

func directMonitorSamplesQuery(s *Store) string {
	return "SELECT data FROM polaris_documents WHERE kind='probe_sample' AND id>=? AND id<? AND " + s.jsonField("source_version") + "=? AND CAST(" + s.jsonField("scheduled_at") + " AS BIGINT)>=? ORDER BY CAST(" + s.jsonField("scheduled_at") + " AS BIGINT) DESC LIMIT 120"
}

func (a *App) directMonitorSamples(ctx context.Context, m Object, agentID string, now int64) ([]Object, error) {
	prefix := str(m, "id") + ":" + agentID
	rows, err := a.store.selectDocuments(ctx, directMonitorSamplesQuery(a.store), prefix+":", prefix+";", sourceVersion(m, agentID), now-86400)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		row["primary"], _ = probeResultDetails(str(m, "type"), row, len(array(options(m)["steps"])))
	}
	for i, j := 0, len(rows)-1; i < j; i, j = i+1, j-1 {
		rows[i], rows[j] = rows[j], rows[i]
	}
	return rows, nil
}

func (a *App) completeDirectMonitorProbe(ctx context.Context, m Object, agentID string, now int64) error {
	samples, err := a.directMonitorSamples(ctx, m, agentID, now)
	if err != nil {
		return err
	}
	live, err := a.validLive(ctx, str(m, "id"))
	if err != nil {
		return err
	}
	for i := len(samples) - 1; i >= 0; i-- {
		sample := samples[i]
		if integer(sample, "observed_at") <= integer(live, "source_observed_at") || integer(sample, "observed_at") < now-integer(m, "interval_sec") {
			continue
		}
		snapshot := clone(m)
		snapshot["_source_observed_at"] = sample["observed_at"]
		primary := CheckResult{Status: int(integer(sample, "status")), LatencyMs: number(sample["latency_ms"]), StatusCode: int(integer(sample, "status_code")), Message: str(sample, "message")}
		details, _ := probeResultDetails(str(m, "type"), sample, len(array(options(m)["steps"])))
		if err = json.Unmarshal([]byte(encode(details)), &primary); err != nil {
			return err
		}
		addons := Object{}
		host, _ := targetHost(m)
		for kind, raw := range object(sample["addons"]) {
			v := object(raw)
			reading := Object{"st": v["status"], "msg": v["message"], "ts": v["observed_at"]}
			if kind == "dns" {
				reading["records"], reading["rcode"] = v["records"], v["rcode"]
				reading["hostname"], reading["recordType"] = host, fallback(object(options(m)["dns"]), "recordType", "A")
			} else {
				reading["days"] = v["days_left"]
				if v["days_left"] == nil || number(v["days_left"]) <= float64(addonWarnDays(m, options(m), kind)) {
					reading["st"] = 2
				}
				if kind == "ssl" {
					reading["tls_valid"], reading["checkKey"] = v["tls_valid"], sslCacheKey(m, "agent:"+agentID, integer(v, "observed_at"))
					if !boolean(v["tls_valid"]) {
						reading["st"] = 2
					}
				}
			}
			addons[kind] = reading
		}
		if boolean(m["check_ssl"]) && addons["ssl"] == nil {
			if cached := cachedAgentSSL(m, live, agentID, now); cached != nil {
				addons["ssl"] = cached
			}
		}
		_, err = a.persistCheck(ctx, snapshot, primary, addons, false)
		return err
	}
	return nil
}
