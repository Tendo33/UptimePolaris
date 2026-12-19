package polaris

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"time"

	"github.com/gorilla/websocket"
)

var binaryPattern = regexp.MustCompile(`^polaris-agent-(?:(\d+\.\d+\.\d+)-)?(linux-x86_64|linux-aarch64|windows-x86_64|darwin-x86_64|darwin-aarch64)(\.exe)?$`)

func (a *App) agentDownload(w http.ResponseWriter, r *http.Request) error {
	file := r.PathValue("file")
	match := binaryPattern.FindStringSubmatch(file)
	if match == nil || (match[2] == "windows-x86_64") != (match[3] == ".exe") {
		return failure("unsupported_platform", 422)
	}
	mirror, err := a.githubMirror(r.Context())
	if err != nil {
		return err
	}
	manifest, err := latestAgentReleaseWithMirror(mirror)
	if err != nil {
		return err
	}
	for _, v := range array(manifest["platforms"]) {
		entry := object(v)
		if str(entry, "key") == match[2] && (match[1] == "" || file == str(entry, "file")) {
			w.Header().Set("Cache-Control", "no-store")
			http.Redirect(w, r, agentReleaseURLWithMirror(str(manifest, "tag"), str(entry, "file"), mirror), http.StatusFound)
			return nil
		}
	}
	return failure("release_asset_missing", 501)
}

func (a *App) agentTransportRoutes() {
	manifestHandler := func(w http.ResponseWriter, r *http.Request) error {
		mirror, err := a.githubMirror(r.Context())
		if err != nil {
			return err
		}
		manifest, err := latestAgentReleaseWithMirror(mirror)
		if err != nil {
			return err
		}
		respond(w, 200, manifest)
		return nil
	}
	a.route("GET /api/public/agent/capabilities", true, manifestHandler)
	a.route("GET /api/public/agent/manifest", true, manifestHandler)
	a.route("GET /api/public/agent/download/{file}", true, a.agentDownload)
	a.route("POST /api/public/agent/push/{token}", true, a.agentHTTPPush)
	a.route("GET /api/public/agent/push/{token}", true, func(w http.ResponseWriter, r *http.Request) error {
		respond(w, 200, Object{"ok": true, "transport": "http-push", "note": "POST one JSON-RPC frame, or an array of them, to this URL. The token in the path is the credential."})
		return nil
	})
	a.route("GET /api/public/agent/config/{token}", true, a.agentDirectConfigGet)
	a.route("POST /api/public/agent/latency-results/{token}", true, a.agentLatencyResults)
	a.route("POST /api/public/agent/probe-results/{token}", true, a.agentDirectProbeResults)
	a.route("GET /api/public/agent/{token}", true, a.agentWebSocket)
	a.route("GET /api/public/agent/jobs/{token}", true, a.agentPoll)
	a.route("POST /api/public/agent/results/{token}", true, a.agentProbeResult)
	a.route("POST /api/public/agent/commands/{token}/result", true, a.agentCommandResult)
	a.route("POST /api/public/agent/config/{token}", true, a.agentConfigExchange)
}
func validNumber(v any) bool { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }

func validNullableMetric(row Object, key string) bool {
	value, exists := row[key]
	return exists && (value == nil || validNumber(value) && number(value) >= 0)
}

func normalizedMetricRows(value any, keys []string) (any, bool) {
	if value == nil {
		return nil, true
	}
	rows, ok := value.([]any)
	if !ok {
		return nil, false
	}
	out := []Object{}
	for _, v := range rows {
		row := object(v)
		name, ok := row["name"].(string)
		if !ok {
			return nil, false
		}
		valid := true
		for _, key := range keys {
			if !validNumber(row[key]) {
				valid = false
			}
		}
		if !valid {
			return nil, false
		}
		clean := Object{"name": name}
		for _, key := range keys {
			clean[key] = row[key]
		}
		out = append(out, clean)
	}
	return out, true
}
func validSummary(row Object) bool {
	if row == nil {
		return false
	}
	for _, key := range []string{"bucket_ts", "sample_count", "duration_sec", "network_duration_sec"} {
		if !validNumber(row[key]) || number(row[key]) != math.Trunc(number(row[key])) || number(row[key]) < 0 {
			return false
		}
	}
	for _, key := range []string{"cpu_samples", "mem_samples"} {
		if !validNumber(row[key]) {
			return false
		}
	}
	for _, key := range []string{"cpu_avg", "cpu_max", "mem_pct_avg", "mem_pct_max", "load_1_avg", "load_5_avg", "net_up_bytes", "net_down_bytes"} {
		if value, exists := row[key]; !exists || value != nil && !validNumber(value) {
			return false
		}
	}
	return number(row["sample_count"]) > 0
}
func validFrame(frame Object) bool {
	params := object(frame["params"])
	switch str(frame, "method") {
	case "latency_results":
		return validDirectLatencySamples(params, time.Now().Unix())
	case "probe_results":
		return validDirectMonitorProbeSamples(params)
	case "event":
		return true
	case "basicReport":
		for _, key := range []string{"name", "version"} {
			if _, ok := params[key].(string); !ok {
				return false
			}
		}
		for _, key := range []string{"os", "arch", "kernel", "cpu_model", "virtualization"} {
			if value := params[key]; value != nil {
				if _, ok := value.(string); !ok {
					return false
				}
			}
		}
		interval := number(params["report_interval_secs"])
		if !validNumber(params["cpu_cores"]) || !validNumber(params["mem_total"]) || str(params, "version") == "" ||
			!contains([]string{"ws", "http"}, str(params, "transport")) || !validNumber(params["report_interval_secs"]) || interval < 1 || interval > 1800 || interval != math.Trunc(interval) {
			return false
		}
		capabilities, ok := params["capabilities"].([]any)
		if !ok || len(capabilities) > 32 {
			return false
		}
		for _, capability := range capabilities {
			value, ok := capability.(string)
			if !ok || !regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`).MatchString(value) {
				return false
			}
		}
		return true
	case "report":
		if _, ok := normalizedContainers(params["containers"]); !ok {
			return false
		}
		if _, ok := normalizedGPUs(params["gpus"]); !ok {
			return false
		}
		if _, ok := normalizedSensors(params["sensors"]); !ok {
			return false
		}
		fields := map[string][]string{"cpu": {"usage"}, "ram": {"total", "used"}, "swap": {"total", "used"}, "load": {"load1", "load5", "load15"}, "disk": {"total", "used"}, "network": {"up", "down", "totalUp", "totalDown"}, "connections": {"tcp", "udp"}}
		for key, keys := range fields {
			row := object(params[key])
			if row == nil {
				return false
			}
			for _, k := range keys {
				if key == "load" || key == "connections" {
					if !validNullableMetric(row, k) {
						return false
					}
				} else if key == "network" && !hostNumeric(row[k], 0, math.MaxUint64, false) || !validNumber(row[k]) {
					return false
				}
			}
		}
		if !validNumber(params["uptime"]) || !validNullableMetric(params, "process") {
			return false
		}
		if v := params["observed_at"]; !validNumber(v) || number(v) != math.Trunc(number(v)) {
			return false
		}
		if _, ok := params["message"].(string); !ok {
			return false
		}
		summaries, ok := params["summaries"].([]any)
		if !ok || len(summaries) > 32 {
			return false
		}
		for _, summary := range summaries {
			if !validSummary(object(summary)) {
				return false
			}
		}
		for key, fields := range map[string][]string{"interfaces": {"up_rate", "down_rate", "total_up_bytes", "total_down_bytes"}, "mounts": {"total_bytes", "used_bytes", "free_bytes", "used_percent"}} {
			value, exists := params[key]
			if !exists {
				return false
			}
			if _, ok := normalizedMetricRows(value, fields); !ok {
				return false
			}
		}
		return true
	}
	return false
}
func (a *App) dispatchFrame(ctx context.Context, agent, frame Object) (Object, error) {
	ack := Object{"ack": true, "ignored": false}
	if str(frame, "method") == "probe_results" {
		result, err := a.submitDirectMonitorProbeResults(ctx, agent, object(frame["params"]), time.Now().Unix())
		if err != nil {
			return nil, err
		}
		for key, value := range result {
			ack[key] = value
		}
		return ack, nil
	}
	if str(frame, "method") == "latency_results" {
		result, err := a.submitDirectLatencyResults(ctx, agent, object(frame["params"]), time.Now().Unix())
		if err != nil {
			return nil, err
		}
		for key, value := range result {
			ack[key] = value
		}
		return ack, nil
	}
	if !validFrame(frame) {
		return nil, failure("invalid frame", 400)
	}
	p := object(frame["params"])
	now := time.Now().Unix()
	method := str(frame, "method")
	observed := int64(number(p["observed_at"]))
	if method == "report" && observed > now+300 {
		ack["deferred"] = true
		return ack, nil
	}
	if method == "report" && observed < now-86400 {
		ack["ignored"] = true
		return ack, nil
	}
	err := a.store.mutate(ctx, func(t *transaction) error {
		current, e := t.getForUpdate("agent", str(agent, "id"))
		if e != nil {
			return e
		}
		if current == nil || !boolean(current["active"]) {
			ack["ignored"] = true
			return nil
		}
		if method == "event" {
			return nil
		}
		live, e := t.get("machine", str(agent, "id"))
		if e != nil {
			return e
		}
		if live == nil {
			live = Object{"agent_id": agent["id"], "reported_at": nil}
		}
		if method == "basicReport" {
			for _, key := range []string{"os", "arch", "kernel", "cpu_model", "cpu_cores", "version", "isp", "region", "virtualization", "transport", "report_interval_secs"} {
				live[key] = p[key]
			}
			live["public_ip"] = p["publicIp"]
			live["public_ipv6"] = p["publicIpv6"]
			values := array(p["capabilities"])
			capabilities := []string{}
			for _, value := range values {
				capability := value.(string)
				if !contains(capabilities, capability) {
					capabilities = append(capabilities, capability)
				}
			}
			live["capabilities"] = capabilities
			for key, value := range hostDualStack(live) {
				current[key] = value
			}
			if e = t.put("agent", str(agent, "id"), current); e != nil {
				return e
			}
			live["updated_at"] = now
			return t.put("machine", str(agent, "id"), live)
		}

		wroteHistory, e := t.saveAgentSummaries(str(agent, "id"), array(p["summaries"]), observed, now)
		if e != nil {
			return e
		}
		if live["reported_at"] != nil && observed <= integer(live, "reported_at") {
			ack["ignored"] = !wroteHistory
			return nil
		}
		traffic, e := t.get("agent_traffic", str(agent, "id"))
		if e != nil {
			return e
		}
		network := object(p["network"])
		traffic = advanceTraffic(traffic, observed, number(network["totalUp"]), number(network["totalDown"]), integer(hostConfig(current), "traffic_reset_day"))
		if hostNumeric(network["totalUp"], 0, math.MaxFloat64, true) && hostNumeric(network["totalDown"], 0, math.MaxFloat64, true) {
			if e = t.put("agent_traffic", str(agent, "id"), traffic); e != nil {
				return e
			}
		}
		for key, fields := range map[string]map[string]string{"cpu": {"usage": "cpu_usage"}, "ram": {"used": "mem_used", "total": "mem_total"}, "swap": {"used": "swap_used", "total": "swap_total"}, "load": {"load1": "load_1", "load5": "load_5", "load15": "load_15"}, "disk": {"used": "disk_used", "total": "disk_total"}, "network": {"up": "net_up_rate", "down": "net_down_rate", "totalUp": "net_up_total", "totalDown": "net_down_total"}, "connections": {"tcp": "connections_tcp", "udp": "connections_udp"}} {
			values := object(p[key])
			for source, dest := range fields {
				live[dest] = values[source]
			}
		}
		live["uptime"] = p["uptime"]
		live["process_count"] = p["process"]
		live["message"] = p["message"]
		live["interfaces"], _ = normalizedMetricRows(p["interfaces"], []string{"up_rate", "down_rate", "total_up_bytes", "total_down_bytes"})
		live["mounts"], _ = normalizedMetricRows(p["mounts"], []string{"total_bytes", "used_bytes", "free_bytes", "used_percent"})
		live["interfaces_json"] = nil
		live["mounts_json"] = nil
		if live["interfaces"] != nil {
			live["interfaces_json"] = encode(live["interfaces"])
		}
		if live["mounts"] != nil {
			live["mounts_json"] = encode(live["mounts"])
		}
		live["reported_at"] = observed
		if p["gpus"] != nil {
			gpus, _ := normalizedGPUs(p["gpus"])
			live["gpus_json"] = nil
			if len(gpus.([]Object)) > 0 {
				live["gpus_json"] = encode(gpus)
			}
		}
		if p["sensors"] != nil {
			sensors, _ := normalizedSensors(p["sensors"])
			live["sensors_json"] = nil
			if len(sensors.([]Object)) > 0 {
				live["sensors_json"] = encode(sensors)
			}
		}
		if p["containers"] != nil {
			containers, _ := normalizedContainers(p["containers"])
			live["containers_json"] = nil
			if len(containers.([]Object)) > 0 {
				live["containers_json"] = encode(containers)
			}
		}
		live["updated_at"] = now
		return t.put("machine", str(agent, "id"), live)
	})
	return ack, err
}

func (a *App) agentHTTPPush(w http.ResponseWriter, r *http.Request) error {
	agent, e := a.agentByToken(r.Context(), r.PathValue("token"))
	if e != nil {
		return e
	}
	var value any
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&value) != nil {
		return failure("invalid json", 400)
	}
	frames := []any{value}
	if batch, ok := value.([]any); ok {
		frames = batch
	}
	if len(frames) == 0 {
		return failure("empty batch", 400)
	}
	if len(frames) > 40 {
		return failure("batch too large", 413)
	}
	work, maxWork := 0, 40
	for _, v := range frames {
		frame := object(v)
		if !validFrame(frame) {
			if str(frame, "method") == "probe_results" {
				return failure("probe_results_invalid", 400)
			}
			if str(frame, "method") == "latency_results" {
				return failure("latency_results_invalid", 400)
			}
			respond(w, 400, Object{"ok": false, "error": "invalid frame", "applied": 0, "received": len(frames)})
			return nil
		}
		cost := 1
		if str(frame, "method") == "basicReport" {
			cost = 2
		}
		if str(frame, "method") == "report" {
			cost = 2 + len(array(object(frame["params"])["summaries"]))
		}
		if str(frame, "method") == "latency_results" {
			cost = len(array(object(frame["params"])["samples"]))
			maxWork = maxDirectLatencySamples
		}
		if str(frame, "method") == "probe_results" {
			cost = len(array(object(frame["params"])["samples"]))
			maxWork = maxDirectMonitorProbeSamples
		}
		work += cost
	}
	if work > maxWork {
		if maxWork == 40 {
			return failure("batch work too large", 413)
		}
		respond(w, 413, Object{"error": "batch work too large", "maxWork": maxWork, "work": work})
		return nil
	}
	accepted, ignored, deferred := 0, 0, 0
	acks := []Object{}
	for _, v := range frames {
		frame := object(v)
		ack, e := a.dispatchFrame(r.Context(), agent, frame)
		if e != nil {
			return e
		}
		if boolean(ack["deferred"]) {
			deferred++
		} else if boolean(ack["ignored"]) {
			ignored++
		} else {
			accepted++
		}
		ack["id"] = frame["id"]
		acks = append(acks, ack)
	}
	respond(w, 200, Object{"ok": true, "applied": len(frames), "accepted": accepted, "ignored": ignored, "deferred": deferred, "received": len(frames), "acks": acks})
	return nil
}

func (a *App) agentWebSocket(w http.ResponseWriter, r *http.Request) error {
	if !websocket.IsWebSocketUpgrade(r) {
		return failure("upgrade_required", 426)
	}
	a.storeLock.RLock()
	store := a.store
	agent, e := a.agentByToken(r.Context(), r.PathValue("token"))
	a.storeLock.RUnlock()
	if e != nil {
		return e
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return a.sameOrigin(r) }, ReadBufferSize: 4096, WriteBufferSize: 4096}
	conn, e := upgrader.Upgrade(w, r, nil)
	if e != nil {
		return nil
	}
	defer conn.Close()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-a.ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()
	conn.SetReadLimit(2 << 20)
	for {
		var frame Object
		if e = conn.ReadJSON(&frame); e != nil {
			return nil
		}
		a.storeLock.RLock()
		if a.store != store {
			a.storeLock.RUnlock()
			return nil
		}
		ack, e := a.dispatchFrame(a.ctx, agent, frame)
		a.storeLock.RUnlock()
		if e != nil {
			var requestError *apiError
			if (str(frame, "method") == "latency_results" || str(frame, "method") == "probe_results") && errors.As(e, &requestError) && frame["id"] != nil {
				code := -32003
				if requestError.status == 400 {
					code = -32602
				} else if requestError.status == 401 {
					code = -32001
				} else if requestError.status == 409 {
					code = -32009
				}
				_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if err := conn.WriteJSON(Object{"jsonrpc": "2.0", "id": frame["id"], "error": Object{"code": code, "message": requestError.code, "data": Object{"status": requestError.status}}}); err != nil {
					return nil
				}
				continue
			}
			if (str(frame, "method") == "latency_results" || str(frame, "method") == "probe_results") && requestError == nil {
				_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1011, "persistence failed"), time.Now().Add(time.Second))
				return nil
			}
			_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "frame rejected"), time.Now().Add(time.Second))
			return nil
		}
		if frame["id"] != nil {
			_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if e = conn.WriteJSON(Object{"jsonrpc": "2.0", "id": frame["id"], "result": ack}); e != nil {
				return nil
			}
		}
	}
}

func (a *App) agentConfigExchange(w http.ResponseWriter, r *http.Request) error {
	agent, e := a.agentByToken(r.Context(), r.PathValue("token"))
	if e != nil {
		return e
	}
	b, e := body(r)
	if e != nil {
		return e
	}
	config := object(b["config"])
	installation := object(b["installation"])
	_, hasRevision := b["revision"]
	_, hasTier := installation["service_tier"]
	if !hasRevision || !hasTier || !validRuntimeConfig(config) || installation == nil || len(str(installation, "config_path")) > 1024 || len(str(installation, "executable_path")) > 1024 {
		return failure("agent_config_invalid", 400)
	}
	if _, ok := installation["auto_update_supported"].(bool); !ok {
		return failure("agent_config_invalid", 400)
	}
	for _, key := range []string{"config_path", "executable_path"} {
		if _, ok := installation[key].(string); !ok {
			return failure("agent_config_invalid", 400)
		}
	}
	if installation["service_tier"] != nil {
		if _, ok := installation["service_tier"].(string); !ok || len(str(installation, "service_tier")) > 64 {
			return failure("agent_config_invalid", 400)
		}
	}
	if b["revision"] != nil && (!regexp.MustCompile(`^[a-f0-9]{32}$`).MatchString(str(b, "revision"))) {
		return failure("agent_config_invalid", 400)
	}
	var result Object
	var capabilities []string
	e = a.store.mutateDomain(r.Context(), domainInventory, func(t *transaction) error {
		id := str(agent, "id")
		row, e := t.get("runtime_config", id)
		if e != nil {
			return e
		}
		if row == nil {
			row = Object{}
		}
		live, e := t.get("machine", id)
		if e != nil {
			return e
		}
		capabilities = stringsOf(live["capabilities"])
		if contains(capabilities, directMonitorProbeCapability) {
			if version, exists := b["monitor_targets_version"]; exists {
				if _, ok := version.(string); !ok {
					return failure("agent_config_invalid", 400)
				}
			}
		}
		if contains(capabilities, directLatencyCapability) {
			if version, exists := b["latency_targets_version"]; exists {
				if _, ok := version.(string); !ok {
					return failure("agent_config_invalid", 400)
				}
			}
		}
		row["reported"] = Object{"config": config, "installation": installation}
		row["applied_revision"] = nil
		if row["desired_revision"] != nil && row["desired_revision"] == b["revision"] && runtimeConfigsEqual(runtimeConfigForCapabilities(object(row["desired"]), capabilities), runtimeConfigForCapabilities(config, capabilities)) && str(b, "error") == "" {
			row["applied_revision"] = b["revision"]
		}
		row["error"] = nil
		if str(b, "error") != "" {
			if len(str(b, "error")) > 512 {
				return failure("agent_config_invalid", 400)
			}
			row["error"] = b["error"]
		}
		result = row
		return t.put("runtime_config", id, row)
	})
	if e != nil {
		return e
	}
	settings, e := a.settings(r.Context())
	if e != nil {
		return e
	}
	var desired any
	if result["desired_revision"] != nil && result["desired_revision"] != result["applied_revision"] && boolean(settings["security.allowAgentCommands"]) {
		config := object(result["desired"])
		if !validRuntimeConfig(config) {
			return failure("agent_config_invalid", 400)
		}
		desired = Object{"revision": result["desired_revision"], "config": runtimeConfigForCapabilities(config, capabilities)}
	}
	response := Object{"ok": true, "runtime_config": desired}
	if contains(capabilities, directMonitorProbeCapability) {
		monitor, err := a.agentMonitorConfig(r.Context(), agent, capabilities)
		if err != nil {
			return err
		}
		response["monitor_targets_version"] = monitor["monitor_targets_version"]
		if b["monitor_targets_version"] == monitor["monitor_targets_version"] {
			response["monitor_targets_unchanged"] = true
		} else {
			response["monitor_targets"] = monitor["monitor_targets"]
		}
	}
	if contains(capabilities, directLatencyCapability) {
		latency, err := a.agentLatencyConfig(r.Context(), agent, capabilities)
		if err != nil {
			return err
		}
		response["latency_targets_version"] = latency["latency_targets_version"]
		if b["latency_targets_version"] == latency["latency_targets_version"] {
			response["latency_targets_unchanged"] = true
		} else {
			response["latency_targets"] = latency["latency_targets"]
		}
	}
	respond(w, 200, response)
	return nil
}
