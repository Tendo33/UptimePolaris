package polaris

import (
	"context"
	"crypto/sha256"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const directLatencyCapability = "direct_latency_v1"
const maxDirectLatencySamples = 64
const maxDirectLatencyMs = 3600000

var directLatencyVersionPattern = regexp.MustCompile(`^[a-f0-9]{16}$`)

// Match JavaScript String.trim for the shared wire validation.
func directLatencyNonblank(value string) bool {
	return strings.TrimFunc(value, func(r rune) bool {
		return r >= '\t' && r <= '\r' || r == ' ' || r == '\u00a0' || r == '\u1680' || r >= '\u2000' && r <= '\u200a' || r == '\u2028' || r == '\u2029' || r == '\u202f' || r == '\u205f' || r == '\u3000' || r == '\ufeff'
	}) != ""
}

func validDirectLatencySamples(input Object, now int64) bool {
	samples, ok := input["samples"].([]any)
	if !ok || len(samples) == 0 || len(samples) > maxDirectLatencySamples {
		return false
	}
	for _, value := range samples {
		sample := object(value)
		observed := number(sample["observed_at"])
		success, ok := sample["success"].(bool)
		if !directLatencyNonblank(str(sample, "target_id")) || !directLatencyVersionPattern.MatchString(str(sample, "target_version")) || !validNumber(sample["observed_at"]) || observed != math.Trunc(observed) || observed < float64(now-600) || observed > float64(now+15) || !ok {
			return false
		}
		if success {
			if !validNumber(sample["latency_ms"]) || number(sample["latency_ms"]) < 0 || number(sample["latency_ms"]) > maxDirectLatencyMs || sample["error"] != nil {
				return false
			}
		} else {
			if sample["latency_ms"] != nil {
				return false
			}
			if sample["error"] != nil {
				message, ok := sample["error"].(string)
				if !ok || !directLatencyNonblank(message) || utf8.RuneCountInString(message) > 512 {
					return false
				}
			}
		}
	}
	return true
}

func directLatencyTargetsVersion(targets []Object) string {
	var canonical strings.Builder
	for _, target := range targets {
		for _, key := range []string{"id", "target_version", "protocol", "host", "port", "target", "interval_seconds", "timeout_ms"} {
			value := ""
			if target[key] != nil {
				value = fmt.Sprint(target[key])
			}
			fmt.Fprintf(&canonical, "%d:%s", len(value), value)
		}
	}
	digest := sha256.Sum256([]byte(canonical.String()))
	return fmt.Sprintf("%x", digest[:8])
}

func directLatencyTargetVersion(target Object) string {
	var canonical strings.Builder
	for _, key := range []string{"id", "protocol", "host", "port", "interval_seconds", "timeout_ms", "updated_at"} {
		value := ""
		if target[key] != nil {
			value = fmt.Sprint(target[key])
		}
		fmt.Fprintf(&canonical, "%d:%s", len(value), value)
	}
	digest := sha256.Sum256([]byte(canonical.String()))
	return fmt.Sprintf("%x", digest[:8])
}

func (a *App) agentLatencyConfig(ctx context.Context, agent Object, capabilities []string) (Object, error) {
	targets := []Object{}
	if boolean(agent["active"]) && agent["probe_enabled"] != false {
		all, err := a.latencyTargets(ctx)
		if err != nil {
			return nil, err
		}
		for _, target := range all {
			if !boolean(target["enabled"]) || !latencyAssigned(target, str(agent, "id")) || !contains(capabilities, "probe_"+str(target, "protocol")) {
				continue
			}
			row := project(target, []string{"id", "protocol", "host", "port", "interval_seconds", "timeout_ms"})
			row["target"], row["target_version"] = latencyAddress(target), directLatencyTargetVersion(target)
			targets = append(targets, row)
		}
	}
	sort.Slice(targets, func(i, j int) bool { return str(targets[i], "id") < str(targets[j], "id") })
	return Object{"latency_targets_version": directLatencyTargetsVersion(targets), "latency_targets": targets}, nil
}

func (a *App) agentLatencyConfigGet(w http.ResponseWriter, r *http.Request) error {
	agent, err := a.agentByToken(r.Context(), r.PathValue("token"))
	if err != nil {
		return err
	}
	live, err := a.store.get(r.Context(), "machine", str(agent, "id"))
	if err != nil {
		return err
	}
	config, err := a.agentLatencyConfig(r.Context(), agent, stringsOf(live["capabilities"]))
	if err != nil {
		return err
	}
	etag := `"` + str(config, "latency_targets_version") + `"`
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("ETag", etag)
	for _, value := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		value = strings.TrimSpace(value)
		if value == "*" || strings.TrimPrefix(value, "W/") == etag {
			w.WriteHeader(http.StatusNotModified)
			return nil
		}
	}
	respond(w, 200, config)
	return nil
}

func (a *App) submitDirectLatencyResults(ctx context.Context, agent, input Object, now int64) (Object, error) {
	accepted := int64(0)
	err := a.store.mutateDomain(ctx, domainLatency, func(t *transaction) error {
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
		if !validDirectLatencySamples(input, now) {
			return failure("latency_results_invalid", 400)
		}
		live, err := t.getForUpdate("machine", str(agent, "id"))
		if err != nil {
			return err
		}
		samples := array(input["samples"])
		ids := []string{}
		for _, value := range samples {
			id := str(object(value), "target_id")
			if !contains(ids, id) {
				ids = append(ids, id)
			}
		}
		args := make([]any, len(ids))
		for i, id := range ids {
			args[i] = id
		}
		rows, err := t.tx.QueryContext(ctx, t.store.query("SELECT "+latencyColumns+" FROM agent_latency_targets WHERE id IN ("+strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")+")"), args...)
		if err != nil {
			return err
		}
		targets, err := readLatencyTargets(rows)
		if err != nil {
			return err
		}
		if !contains(stringsOf(live["capabilities"]), directLatencyCapability) || len(targets) != len(ids) {
			return failure("latency_target_forbidden", 403)
		}
		for _, target := range targets {
			if !boolean(target["enabled"]) || !latencyAssigned(target, str(agent, "id")) || !contains(stringsOf(live["capabilities"]), "probe_"+str(target, "protocol")) {
				return failure("latency_target_forbidden", 403)
			}
		}
		byID := map[string]Object{}
		for _, target := range targets {
			byID[str(target, "id")] = target
		}
		for _, value := range samples {
			sample := object(value)
			target := byID[str(sample, "target_id")]
			if str(sample, "target_version") != directLatencyTargetVersion(target) {
				return failure("latency_target_stale", 409)
			}
			id := fmt.Sprintf("direct:%s:%s:%d:%s", str(sample, "target_id"), str(agent, "id"), integer(sample, "observed_at"), str(sample, "target_version"))
			result, err := t.tx.ExecContext(ctx, t.store.query("INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at,target_version,endpoint_epoch) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING"), id, sample["target_id"], agent["id"], sample["latency_ms"], boolInt(boolean(sample["success"])), sample["error"], hostISO(integer(sample, "observed_at")), sample["target_version"], str(target, "endpoint_epoch"))
			if err != nil {
				return err
			}
			count, err := result.RowsAffected()
			if err != nil {
				return err
			}
			accepted += count
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if accepted > 0 {
		invalidateLatencySummaryCache(a.store.db)
	}
	return Object{"ok": true, "accepted": accepted, "duplicate": int64(len(array(input["samples"]))) - accepted, "rejected": 0}, nil
}

func (a *App) agentLatencyResults(w http.ResponseWriter, r *http.Request) error {
	agent, err := a.agentByToken(r.Context(), r.PathValue("token"))
	if err != nil {
		return err
	}
	input, err := body(r)
	if err != nil {
		return failure("latency_results_invalid", 400)
	}
	result, err := a.submitDirectLatencyResults(r.Context(), agent, input, time.Now().Unix())
	if err != nil {
		return err
	}
	respond(w, 200, result)
	return nil
}
