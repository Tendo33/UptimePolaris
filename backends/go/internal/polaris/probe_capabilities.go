package polaris

import (
	_ "embed"
	"encoding/json"
)

//go:embed probe-capabilities.json
var probeCapabilitiesJSON []byte

var activeProbeTypes = func() []string {
	var types []string
	if err := json.Unmarshal(probeCapabilitiesJSON, &types); err != nil {
		panic(err)
	}
	return types
}()

func isActiveProbeType(kind string) bool { return contains(activeProbeTypes, kind) }

func supportsMonitorProbe(m, live Object) bool {
	var o Object
	if str(m, "type") == "udp" {
		o = options(m)
	}
	return supportsMonitorProbeOptions(m, o, live)
}

func supportsMonitorProbeOptions(m, o, live Object) bool {
	kind, capabilities := str(m, "type"), stringsOf(live["capabilities"])
	if !isActiveProbeType(kind) || !contains(capabilities, "probe_"+kind) ||
		kind == "udp" && udpQUICVersionNegotiation(o) && !contains(capabilities, quicVNCapability) {
		return false
	}
	for _, addon := range []string{"ssl", "domain", "dns"} {
		if boolean(m["check_"+addon]) && !contains(capabilities, "probe_"+addon) {
			return false
		}
	}
	return true
}

func probeSourceOptionsError(kind string, o Object, local string) string {
	if code := multiProbeOptionsError(kind, o, local); code != "" {
		return code
	}
	source, present := o["check_source"]
	if !present {
		return ""
	}
	node := object(source)
	if str(node, "type") == local && len(node) == 1 {
		return ""
	}
	if str(node, "type") == "agent" && len(node) == 2 && probeNodeIDPattern.MatchString(str(node, "agent_id")) {
		return ""
	}
	return "check_source_invalid"
}
