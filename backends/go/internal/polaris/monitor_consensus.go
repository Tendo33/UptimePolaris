package polaris

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strings"
	"time"
)

var probeNodeIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func multiProbe(m Object) bool { _, ok := options(m)["check_sources"]; return ok }
func checkNodes(m Object) []Object {
	if multiProbe(m) {
		nodes := []Object{}
		for _, raw := range array(options(m)["check_sources"]) {
			nodes = append(nodes, object(raw))
		}
		return nodes
	}
	kind, id := checkSource(m)
	if kind == "agent" {
		return []Object{{"type": "agent", "agent_id": id}}
	}
	return []Object{{"type": "server"}}
}
func probeNodeID(node Object) string {
	if str(node, "type") == "agent" {
		return str(node, "agent_id")
	}
	return str(node, "type")
}
func monitorUsesAgent(m Object, id string) bool {
	for _, node := range checkNodes(m) {
		if str(node, "type") == "agent" && str(node, "agent_id") == id {
			return true
		}
	}
	return false
}

func multiProbeOptionsError(kind string, o Object, local string) string {
	raw, present := o["check_sources"]
	if !present {
		if _, exists := o["check_consensus"]; exists {
			return "check_sources_required"
		}
		return ""
	}
	if _, exists := o["check_source"]; exists {
		return "check_source_conflict"
	}
	if !isActiveProbeType(kind) {
		return "check_sources_type_unsupported"
	}
	nodes, ok := raw.([]any)
	if !ok {
		return "check_sources_invalid"
	}
	if len(nodes) < 2 || len(nodes) > 8 {
		return "check_sources_count_invalid"
	}
	seen := map[string]bool{}
	for _, raw := range nodes {
		node := object(raw)
		if node == nil {
			return "check_sources_invalid"
		}
		if str(node, "type") == local && len(node) == 1 {
			if kind == "udp" || kind == "icmp" {
				return "agent_source_required"
			}
		} else if str(node, "type") != "agent" || len(node) != 2 || !probeNodeIDPattern.MatchString(str(node, "agent_id")) {
			return "check_sources_invalid"
		}
		id := probeNodeID(node)
		if seen[id] {
			return "check_sources_duplicate"
		}
		seen[id] = true
	}
	if !contains([]string{"majority", "all_down", "any_down"}, str(o, "check_consensus")) {
		return "check_consensus_invalid"
	}
	return ""
}

func validateMultiProbeSource(t *transaction, m, stored, o Object) error {
	if code := multiProbeOptionsError(str(m, "type"), o, "server"); code != "" {
		return failure(code, 400)
	}
	if _, present := o["check_sources"]; !present {
		return nil
	}
	preserve := stored != nil && str(m, "type") == str(stored, "type") && encode(o["check_sources"]) == encode(options(stored)["check_sources"])
	for _, addon := range []string{"check_ssl", "check_domain", "check_dns"} {
		if boolean(m[addon]) != boolean(stored[addon]) {
			preserve = false
		}
	}
	m["agent_id"] = nil
	if preserve {
		return nil
	}
	for _, raw := range array(o["check_sources"]) {
		node := object(raw)
		if str(node, "type") != "agent" {
			continue
		}
		sourceOptions := clone(o)
		sourceOptions["check_source"] = node
		if err := validateMonitorSource(t, clone(m), nil, sourceOptions); err != nil {
			return err
		}
	}
	return nil
}

func probeMaxAge(m Object) int64 {
	return integer(m, "interval_sec") + max(60, int64(math.Ceil(number(m["timeout_ms"])/1000)))
}

func probeConsensus(strategy string, samples []Object) Object {
	down, count := 0, 0
	latency := 0.0
	warning := false
	for _, sample := range samples {
		status := integer(sample, "status")
		if status == 0 {
			down++
		} else {
			latency += number(sample["latency_ms"])
			count++
		}
		warning = warning || status != 1
	}
	failed := down*2 > len(samples)
	if strategy == "any_down" {
		failed = down > 0
	}
	if strategy == "all_down" {
		failed = down == len(samples)
	}
	status := 1
	if len(samples) == 0 {
		status = 4
	} else if failed {
		status = 0
	} else if warning {
		status = 2
	}
	var ms any
	if count > 0 {
		ms = math.Floor(latency/float64(count)*100+0.5) / 100
	}
	return Object{"status": status, "latency_ms": ms, "valid_nodes": len(samples), "down_nodes": down}
}

func (a *App) probeNodeState(ctx context.Context, m, node Object, now int64) (Object, error) {
	if str(node, "type") != "agent" {
		return Object{"name": "Server", "country": nil, "reason": nil}, nil
	}
	agent, err := a.store.get(ctx, "agent", str(node, "agent_id"))
	if err != nil {
		return nil, err
	}
	live, err := a.store.get(ctx, "machine", str(node, "agent_id"))
	if err != nil {
		return nil, err
	}
	state := Object{"name": fallback(agent, "name", "Agent"), "country": publicCountry(live["region"]), "reason": nil}
	switch {
	case agent == nil:
		state["reason"] = "agent_missing"
	case !boolean(agent["active"]):
		state["reason"] = "agent_disabled"
	case !boolean(agent["probe_enabled"]):
		state["reason"] = "probe_disabled"
	default:
		if !supportsMonitorProbe(m, live) {
			state["reason"] = "capability_missing"
			return state, nil
		}
		online := agentOnline(live, now)
		if online == nil || !*online {
			state["reason"] = "agent_offline"
		}
	}
	return state, nil
}

func (a *App) probeNodeSamples(ctx context.Context, m, node Object, now int64) ([]Object, error) {
	kind, field := "probe_sample", "node_id"
	if str(node, "type") == "agent" {
		live, err := a.store.get(ctx, "machine", str(node, "agent_id"))
		if err != nil {
			return nil, err
		}
		if contains(stringsOf(live["capabilities"]), directMonitorProbeCapability) {
			return a.directMonitorSamples(ctx, m, str(node, "agent_id"), now)
		}
		kind, field = "probe_job", "agent_id"
	}
	s := a.store
	query := `SELECT data FROM polaris_documents WHERE kind=? AND ` + s.jsonField("monitor_id") + `=? AND ` + s.jsonField(field) + `=? AND ` + s.jsonField("source_version") + `=? AND CAST(` + s.jsonField("observed_at") + ` AS BIGINT)>=?`
	if kind == "probe_job" {
		query += ` AND ` + s.jsonField("state") + `='completed'`
	}
	query += ` ORDER BY CAST(` + s.jsonField("scheduled_at") + ` AS BIGINT) DESC LIMIT 120`
	rows, err := s.db.QueryContext(ctx, s.query(query), kind, str(m, "id"), probeNodeID(node), sourceVersion(m, str(node, "agent_id")), now-86400)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	samples := []Object{}
	for rows.Next() {
		var raw string
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		sample, err := decodeObject(raw)
		if err != nil {
			return nil, err
		}
		if integer(sample, "status") != 0 {
			for _, addon := range object(sample["addons"]) {
				if integer(object(addon), "st") != 1 {
					sample["status"] = 2
				}
			}
		}
		samples = append(samples, sample)
	}
	for i, j := 0, len(samples)-1; i < j; i, j = i+1, j-1 {
		samples[i], samples[j] = samples[j], samples[i]
	}
	return samples, rows.Err()
}

func (a *App) monitorProbeDetail(ctx context.Context, m Object, now int64, public bool) (Object, error) {
	out := Object{"check_consensus": nil, "probe_nodes": []Object{}}
	if !multiProbe(m) {
		return out, nil
	}
	nodes := []Object{}
	for _, node := range checkNodes(m) {
		state, err := a.probeNodeState(ctx, m, node, now)
		if err != nil {
			return nil, err
		}
		samples, err := a.probeNodeSamples(ctx, m, node, now)
		if err != nil {
			return nil, err
		}
		var latest Object
		if len(samples) > 0 {
			latest = samples[len(samples)-1]
		}
		reason := state["reason"]
		if !boolean(m["active"]) {
			reason = "monitor_paused"
		} else if reason == nil {
			if latest == nil {
				reason = "no_sample"
			} else if now-integer(latest, "observed_at") > probeMaxAge(m) {
				reason = "sample_expired"
			}
		}
		status := int64(4)
		var latency any
		if reason == nil {
			status = integer(latest, "status")
			latency = latest["latency_ms"]
		}
		name := state["name"]
		if public && str(node, "type") == "agent" {
			name = "Agent " + str(node, "agent_id")[:8]
		}
		history := []Object{}
		for _, sample := range samples {
			history = append(history, Object{"timestamp": sample["observed_at"], "status": sample["status"], "latency_ms": sample["latency_ms"]})
		}
		nodeDetail := Object{"node_id": probeNodeID(node), "name": name, "region": state["country"], "country": state["country"], "status": status, "available": reason == nil, "reason": reason, "latency_ms": latency, "observed_at": latest["observed_at"], "history": history}
		if !public {
			for key, value := range object(latest["primary"]) {
				nodeDetail[key] = value
			}
		}
		nodes = append(nodes, nodeDetail)
	}
	out["check_consensus"], out["probe_nodes"] = options(m)["check_consensus"], nodes
	return out, nil
}

func (a *App) runConsensusRound(ctx context.Context, m Object, now int64) error {
	owner := token(12)
	claimed, err := a.store.claim(ctx, "monitor:"+str(m, "id"), owner, time.Now().Unix(), integer(m, "timeout_ms")/1000+30, false)
	if err != nil || !claimed {
		return err
	}
	defer a.releaseMonitorLease(str(m, "id"), owner, now+1)
	interval := integer(m, "interval_sec")
	slot := now / interval * interval
	for _, node := range checkNodes(m) {
		state, err := a.probeNodeState(ctx, m, node, now)
		if err != nil {
			return err
		}
		if state["reason"] != nil {
			continue
		}
		if str(node, "type") == "agent" {
			if err = a.enqueueProbeNode(ctx, m, str(node, "agent_id"), slot); err != nil {
				return err
			}
		} else {
			samples, err := a.probeNodeSamples(ctx, m, node, now)
			if err != nil {
				return err
			}
			if len(samples) > 0 && integer(samples[len(samples)-1], "scheduled_at") == slot {
				continue
			}
			primary := a.probe(ctx, m)
			addons := a.addons(ctx, m, nil)
			if primary.Status != 0 {
				for _, addon := range addons {
					if integer(object(addon), "st") != 1 {
						primary.Status = 2
					}
				}
			}
			err = a.store.mutate(ctx, func(t *transaction) error {
				current, e := t.getForUpdate("monitor", str(m, "id"))
				if e != nil {
					return e
				}
				if current == nil || !boolean(current["active"]) || sourceVersion(current, "") != sourceVersion(m, "") {
					return failure("monitor_changed", 409)
				}
				id := fmt.Sprintf("%s:server:%d", str(m, "id"), slot)
				details := checkResultDetails(primary)
				if primary.Registration != nil {
					details["registration"] = primary.Registration
				}
				return t.put("probe_sample", id, Object{"monitor_id": m["id"], "node_id": "server", "scheduled_at": slot, "source_version": sourceVersion(m, ""), "observed_at": now, "status": primary.Status, "latency_ms": primary.LatencyMs, "primary": details})
			})
			if err != nil {
				return err
			}
		}
	}
	round := slot - interval
	samples := []Object{}
	reasons := []string{}
	for _, node := range checkNodes(m) {
		state, err := a.probeNodeState(ctx, m, node, now)
		if err != nil {
			return err
		}
		history, err := a.probeNodeSamples(ctx, m, node, now)
		if err != nil {
			return err
		}
		var sample Object
		for _, entry := range history {
			if integer(entry, "scheduled_at") == round {
				sample = entry
			}
		}
		reason := str(state, "reason")
		if reason == "" {
			if sample == nil {
				reason = "no_sample"
				for _, older := range history {
					if integer(older, "scheduled_at") < round {
						reason = "sample_expired"
						break
					}
				}
			} else if now-integer(sample, "observed_at") > probeMaxAge(m) {
				reason = "sample_expired"
			}
		}
		if reason != "" {
			reasons = append(reasons, probeNodeID(node)+":"+reason)
		} else {
			samples = append(samples, sample)
		}
	}
	consensus := probeConsensus(str(options(m), "check_consensus"), samples)
	previous, err := a.validLive(ctx, str(m, "id"))
	if err != nil {
		return err
	}
	if integer(previous, "consensus_round") == round && str(previous, "consensus_version") == sourceVersion(m, "") && integer(consensus, "status") != 4 {
		return nil
	}
	message := fmt.Sprintf("%s: %d/%d nodes down", str(options(m), "check_consensus"), integer(consensus, "down_nodes"), integer(consensus, "valid_nodes"))
	if integer(consensus, "status") == 4 {
		message = "probe nodes unavailable: " + strings.Join(reasons, ", ")
	}
	snapshot := clone(m)
	if integer(previous, "consensus_round") == round && str(previous, "consensus_version") == sourceVersion(m, "") && integer(previous, "st") == 4 && str(previous, "msg") == message {
		return nil
	}
	snapshot["_consensus"] = Object{"round": round, "version": sourceVersion(m, ""), "latency_ms": consensus["latency_ms"], "available": len(samples) > 0}
	primary := CheckResult{Status: int(integer(consensus, "status")), LatencyMs: number(consensus["latency_ms"]), Message: message}
	if str(m, "type") == "rdap" {
		primary.Registration = agreedRegistration(samples, len(checkNodes(m)))
	}
	_, err = a.persistCheck(ctx, snapshot, primary, Object{}, false, owner)
	return err
}

func (a *App) enqueueProbeNode(ctx context.Context, m Object, agentID string, slot int64) error {
	runID := fmt.Sprintf("%s:%s:%d", str(m, "id"), agentID, slot)
	return a.store.mutate(ctx, func(t *transaction) error {
		live, err := t.get("machine", agentID)
		if err != nil {
			return err
		}
		if contains(stringsOf(live["capabilities"]), directMonitorProbeCapability) {
			return nil
		}
		existing, err := t.get("probe_job", runID)
		if err != nil || existing != nil {
			return err
		}
		current, err := t.getForUpdate("monitor", str(m, "id"))
		if err != nil {
			return err
		}
		if current == nil || !boolean(current["active"]) || sourceVersion(current, agentID) != sourceVersion(m, agentID) {
			return failure("monitor_changed", 409)
		}
		job := clone(m)
		for k, v := range (Object{"run_id": runID, "monitor_id": m["id"], "monitor_name": m["name"], "agent_id": agentID, "probe_type": m["type"], "scheduled_at": slot, "source_version": sourceVersion(m, agentID), "state": "pending", "attempts": 0, "consumed": false}) {
			job[k] = v
		}
		return t.put("probe_job", runID, job)
	})
}

func (a *App) adminMonitorDetail(w http.ResponseWriter, r *http.Request) error {
	m, err := a.store.get(r.Context(), "monitor", r.PathValue("id"))
	if err != nil {
		return err
	}
	if m == nil {
		return failure("not_found", 404)
	}
	detail, err := a.monitorProbeDetail(r.Context(), m, time.Now().Unix(), false)
	if err != nil {
		return err
	}
	live, err := a.store.get(r.Context(), "live", str(m, "id"))
	if err != nil {
		return err
	}
	detail["monitor"], detail["live"] = middlewareMonitorView(m), live
	if multiProbe(m) {
		available := false
		for _, raw := range detail["probe_nodes"].([]Object) {
			available = available || boolean(raw["available"])
		}
		if !available {
			entry := clone(live)
			if entry == nil {
				entry = Object{"ts": 0}
			}
			entry["st"], entry["v"], entry["source_available"], entry["fails"], entry["successes"] = 4, nil, false, 0, 0
			reasons := []string{}
			for _, node := range detail["probe_nodes"].([]Object) {
				reasons = append(reasons, str(node, "node_id")+":"+str(node, "reason"))
			}
			entry["code"], entry["msg"] = 0, "probe nodes unavailable: "+strings.Join(reasons, ", ")
			detail["live"] = entry
		}
	}
	w.Header().Set("Cache-Control", "private, no-store")
	respond(w, 200, detail)
	return nil
}
