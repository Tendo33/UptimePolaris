package polaris

import (
	"fmt"
	"math"
	"net/netip"
	"regexp"
	"sort"
	"strings"
	"time"
)

var hostDefaults = Object{"billing_amount": nil, "billing_currency": "USD", "billing_cycle": nil, "billing_expires_at": nil, "billing_auto_renew": false, "billing_alert_days": nil, "billing_public": false, "traffic_quota_bytes": nil, "traffic_quota_mode": "both", "traffic_reset_day": 1, "traffic_alert_percent": nil}
var billingDatePattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$`)
var currencyPattern = regexp.MustCompile(`^[A-Z]{3}$`)
var latencyIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
var latencyHostPattern = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

func hostConfig(row Object) Object {
	out := clone(hostDefaults)
	for key := range hostDefaults {
		if value, ok := row[key]; ok {
			out[key] = value
		}
	}
	out["billing_auto_renew"] = boolean(out["billing_auto_renew"])
	out["billing_public"] = boolean(out["billing_public"])
	return out
}
func billingDate(value any) (time.Time, bool) {
	text, ok := value.(string)
	if !ok || !billingDatePattern.MatchString(text) || strings.HasPrefix(text, "0000-") {
		return time.Time{}, false
	}
	layout := time.RFC3339Nano
	if len(text) == 10 {
		layout = "2006-01-02"
	}
	date, err := time.Parse(layout, text)
	if len(text) > 10 && text[len(text)-1] != 'Z' {
		if text[len(text)-5:len(text)-3] > "23" || text[len(text)-2:] > "59" {
			return time.Time{}, false
		}
	}
	return date, err == nil
}
func hostNumeric(value any, min, max float64, whole bool) bool {
	return validNumber(value) && number(value) >= min && number(value) <= max && (!whole || math.Trunc(number(value)) == number(value))
}
func validateHostPatch(input Object) error {
	if len(input) == 0 {
		return failure("invalid_request", 400)
	}
	for field, value := range input {
		if field != "sort_order" {
			if _, ok := hostDefaults[field]; !ok {
				return failure("invalid_request", 400)
			}
		}
		valid := false
		switch field {
		case "sort_order":
			valid = hostNumeric(value, -2147483648, 2147483647, true)
		case "billing_amount":
			valid = value == nil || hostNumeric(value, 0, math.MaxFloat64, false)
		case "billing_currency":
			text, ok := value.(string)
			valid = value == nil || ok && currencyPattern.MatchString(text)
		case "billing_cycle":
			valid = value == nil || contains([]string{"monthly", "quarterly", "semiannual", "annual", "biennial", "triennial", "one_time", "free"}, str(input, field))
		case "billing_expires_at":
			_, ok := billingDate(value)
			valid = value == nil || ok
		case "billing_auto_renew", "billing_public":
			_, valid = value.(bool)
		case "billing_alert_days":
			valid = value == nil || hostNumeric(value, 0, 365, true)
		case "traffic_quota_bytes":
			valid = value == nil || hostNumeric(value, 0, 9007199254740991, true)
		case "traffic_quota_mode":
			valid = contains([]string{"both", "tx", "rx"}, str(input, field))
		case "traffic_reset_day":
			valid = hostNumeric(value, 1, 28, true)
		case "traffic_alert_percent":
			valid = value == nil || hostNumeric(value, 1, 100, false)
		}
		if !valid {
			return failure("invalid_"+field, 400)
		}
	}
	return nil
}
func hostIPFamily(value string) int {
	text := strings.Split(strings.Split(strings.TrimSpace(value), "/")[0], "%")[0]
	ip, err := netip.ParseAddr(text)
	if err != nil {
		return 0
	}
	if ip.Is4() || ip.Is4In6() {
		return 4
	}
	return 6
}
func hostDualStack(row Object) Object {
	out := Object{"has_ipv4": false, "has_ipv6": false}
	var visit func(any)
	visit = func(value any) {
		switch v := value.(type) {
		case string:
			if family := hostIPFamily(v); family != 0 {
				out[fmt.Sprintf("has_ipv%d", family)] = true
			}
		case []any:
			for _, item := range v {
				visit(item)
			}
		case []Object:
			for _, item := range v {
				visit(item)
			}
		default:
			if object(value) != nil {
				for _, key := range []string{"ipv4", "ipv6", "public_ip", "public_ipv6", "publicIp", "publicIpv6", "address", "addresses", "ip", "ips", "interfaces"} {
					visit(object(value)[key])
				}
			}
		}
	}
	visit(row)
	return out
}
func trafficCycle(now int64, day int64) (int64, int64) {
	date := time.Unix(now, 0).UTC()
	month := date.Month()
	if date.Day() < int(day) {
		month--
	}
	start := time.Date(date.Year(), month, int(day), 0, 0, 0, 0, time.UTC)
	return start.Unix(), start.AddDate(0, 1, 0).Unix()
}
func advanceTraffic(previous Object, observed int64, tx, rx float64, day int64) Object {
	if previous != nil && observed <= integer(previous, "last_observed_at") {
		return previous
	}
	start, end := trafficCycle(observed, day)
	sent, received := 0.0, 0.0
	if integer(previous, "cycle_start") == start && integer(previous, "reset_day") == day {
		sent = number(previous["tx_bytes"])
		received = number(previous["rx_bytes"])
	}
	if previous != nil {
		if tx >= number(previous["last_tx"]) {
			sent += tx - number(previous["last_tx"])
		} else {
			sent += tx
		}
		if rx >= number(previous["last_rx"]) {
			received += rx - number(previous["last_rx"])
		} else {
			received += rx
		}
	}
	return Object{"cycle_start": start, "cycle_end": end, "reset_day": day, "last_observed_at": observed, "last_tx": tx, "last_rx": rx, "tx_bytes": sent, "rx_bytes": received}
}
func hostISO(seconds int64) string {
	return time.Unix(seconds, 0).UTC().Format("2006-01-02T15:04:05.000Z")
}
func trafficView(config, state Object, now int64) Object {
	start, end := trafficCycle(now, integer(config, "traffic_reset_day"))
	tx, rx := 0.0, 0.0
	if integer(state, "cycle_start") == start && integer(state, "reset_day") == integer(config, "traffic_reset_day") {
		tx = number(state["tx_bytes"])
		rx = number(state["rx_bytes"])
	}
	used := tx + rx
	if str(config, "traffic_quota_mode") == "tx" {
		used = tx
	}
	if str(config, "traffic_quota_mode") == "rx" {
		used = rx
	}
	out := project(config, []string{"traffic_quota_bytes", "traffic_quota_mode", "traffic_reset_day", "traffic_alert_percent"})
	out["traffic_tx_bytes"], out["traffic_rx_bytes"], out["traffic_used_bytes"], out["traffic_used_percent"] = nil, nil, nil, nil
	if validNumber(tx) {
		out["traffic_tx_bytes"] = tx
	}
	if validNumber(rx) {
		out["traffic_rx_bytes"] = rx
	}
	if validNumber(used) {
		out["traffic_used_bytes"] = used
		if quota := number(config["traffic_quota_bytes"]); quota > 0 {
			percent := used / quota * 100
			if validNumber(percent) {
				out["traffic_used_percent"] = percent
			}
		}
	}
	out["traffic_cycle_start"], out["traffic_cycle_end"] = hostISO(start), hostISO(end)
	return out
}
func billingDue(config Object, now int64) bool {
	date, ok := billingDate(config["billing_expires_at"])
	return ok && !boolean(config["billing_auto_renew"]) && number(config["billing_alert_days"]) > 0 && float64(date.UnixMilli())/1000-float64(now) <= number(config["billing_alert_days"])*86400
}
func validateLatencyTarget(input, previous Object) (Object, error) {
	defaults := Object{"name": "", "protocol": "tcp", "host": "", "port": nil, "interval_seconds": float64(60), "timeout_ms": float64(3000), "expected_ms": nil, "agent_ids": []any{}, "group_ids": []any{}, "excluded_agent_ids": []any{}, "is_public": true, "enabled": true, "sort_order": float64(0)}
	if input == nil {
		return nil, failure("invalid_request", 400)
	}
	for key := range input {
		if _, ok := defaults[key]; !ok {
			return nil, failure("invalid_request", 400)
		}
	}
	out := clone(defaults)
	for key := range defaults {
		if previous != nil {
			out[key] = previous[key]
		}
		if value, ok := input[key]; ok {
			out[key] = value
		}
	}
	valid := map[string]bool{}
	name := strings.TrimSpace(str(out, "name"))
	valid["name"] = name != "" && len([]rune(name)) <= 200
	protocol := str(out, "protocol")
	valid["protocol"] = protocol == "tcp" || protocol == "icmp"
	host := str(out, "host")
	validHost := host != "" && len(host) <= 253 && !strings.ContainsAny(host, " /%[]\t\r\n")
	if hostIPFamily(host) == 0 {
		for _, label := range strings.Split(strings.TrimSuffix(host, "."), ".") {
			validHost = validHost && latencyHostPattern.MatchString(label)
		}
	}
	valid["host"] = validHost
	valid["port"] = protocol == "tcp" && hostNumeric(out["port"], 1, 65535, true) || protocol == "icmp" && out["port"] == nil
	valid["interval_seconds"] = hostNumeric(out["interval_seconds"], 15, 3600, true)
	valid["timeout_ms"] = hostNumeric(out["timeout_ms"], 500, 15000, true)
	valid["expected_ms"] = out["expected_ms"] == nil || (hostNumeric(out["expected_ms"], 1, 15000, true) && number(out["expected_ms"]) <= number(out["timeout_ms"]))
	for _, key := range []string{"agent_ids", "group_ids", "excluded_agent_ids"} {
		ids, ok := out[key].([]any)
		valid[key] = ok && len(ids) <= 500
		unique := []string{}
		for _, value := range ids {
			id, ok := value.(string)
			valid[key] = valid[key] && ok && latencyIDPattern.MatchString(id)
			if !contains(unique, id) {
				unique = append(unique, id)
			}
		}
		out[key] = unique
	}
	_, valid["is_public"] = out["is_public"].(bool)
	_, valid["enabled"] = out["enabled"].(bool)
	valid["sort_order"] = hostNumeric(out["sort_order"], -2147483648, 2147483647, true)
	for _, key := range []string{"name", "protocol", "host", "port", "interval_seconds", "timeout_ms", "expected_ms", "agent_ids", "group_ids", "excluded_agent_ids", "is_public", "enabled", "sort_order"} {
		if !valid[key] {
			return nil, failure("invalid_latency_"+key, 400)
		}
	}
	out["name"] = name
	return out, nil
}

type AgentLatencyPreset struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Protocol        string `json:"protocol"`
	Host            string `json:"host"`
	Port            *int64 `json:"port"`
	IntervalSeconds int64  `json:"interval_seconds"`
	TimeoutMS       int64  `json:"timeout_ms"`
	ExpectedMS      *int64 `json:"expected_ms,omitempty"`
	IsPublic        bool   `json:"is_public"`
}

func validateAgentLatencyPresets(input Object) ([]AgentLatencyPreset, error) {
	if input == nil || len(input) > 1 {
		return nil, failure("invalid_request", 400)
	}
	for key := range input {
		if key != "presets" {
			return nil, failure("invalid_request", 400)
		}
	}
	items, ok := input["presets"].([]any)
	if !ok {
		return nil, failure("invalid_latency_presets", 400)
	}
	if len(items) > 50 {
		return nil, failure("latency_preset_limit_exceeded", 400)
	}
	presets := make([]AgentLatencyPreset, 0, len(items))
	ids := map[string]bool{}
	for _, value := range items {
		item := object(value)
		if item == nil {
			return nil, failure("invalid_request", 400)
		}
		for key := range item {
			if !contains([]string{"id", "name", "protocol", "host", "port", "interval_seconds", "timeout_ms", "expected_ms", "is_public"}, key) {
				return nil, failure("invalid_request", 400)
			}
		}
		id, validID := item["id"].(string)
		if _, exists := item["id"]; exists && (!validID || id != "" && !latencyIDPattern.MatchString(id)) {
			return nil, failure("invalid_latency_preset_id", 400)
		}
		if id != "" && ids[id] {
			return nil, failure("duplicate_latency_preset_id", 400)
		}
		if id != "" {
			ids[id] = true
		}
		name := strings.TrimSpace(str(item, "name"))
		if name == "" || len([]rune(name)) > 80 {
			return nil, failure("invalid_latency_name", 400)
		}
		if _, exists := item["protocol"]; !exists {
			return nil, failure("invalid_latency_protocol", 400)
		}
		if _, exists := item["port"]; !exists {
			return nil, failure("invalid_latency_port", 400)
		}
		fields := clone(item)
		delete(fields, "id")
		target, err := validateLatencyTarget(fields, nil)
		if err != nil {
			return nil, err
		}
		var port *int64
		if target["port"] != nil {
			value := integer(target, "port")
			port = &value
		}
		var expectedMS *int64
		if target["expected_ms"] != nil {
			value := integer(target, "expected_ms")
			expectedMS = &value
		}
		presets = append(presets, AgentLatencyPreset{ID: id, Name: str(target, "name"), Protocol: str(target, "protocol"), Host: str(target, "host"), Port: port,
			IntervalSeconds: integer(target, "interval_seconds"), TimeoutMS: integer(target, "timeout_ms"), ExpectedMS: expectedMS, IsPublic: boolean(target["is_public"])})
	}
	for i := range presets {
		if presets[i].ID != "" {
			continue
		}
		for {
			id := uuid()
			if !ids[id] {
				presets[i].ID, ids[id] = id, true
				break
			}
		}
	}
	return presets, nil
}

func latencySummary(points []Object) Object {
	sort.SliceStable(points, func(i, j int) bool { return str(points[i], "checked_at") < str(points[j], "checked_at") })
	values := []float64{}
	lost := 0
	sum := 0.0
	for _, point := range points {
		if !boolean(point["success"]) {
			lost++
		} else if point["latency_ms"] != nil {
			value := number(point["latency_ms"])
			values = append(values, value)
			sum += value
		}
	}
	out := Object{"latest_ms": nil, "avg_ms": nil, "p95_ms": nil, "loss_percent": float64(0), "points": points}
	if len(points) > 0 {
		out["loss_percent"] = float64(lost) / float64(len(points)) * 100
		if last := points[len(points)-1]; boolean(last["success"]) {
			out["latest_ms"] = last["latency_ms"]
		}
	}
	if len(values) > 0 {
		sort.Float64s(values)
		out["avg_ms"] = sum / float64(len(values))
		out["p95_ms"] = values[int(math.Ceil(float64(len(values))*0.95))-1]
	}
	return out
}
