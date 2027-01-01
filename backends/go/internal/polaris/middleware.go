package polaris

import (
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var middlewareTypes = []string{"redis", "postgres", "mysql", "grpc", "smtp", "imap", "mqtt"}
var middlewareFields = map[string][]string{
	"redis": {"username", "password"}, "postgres": {"user", "database"}, "mysql": {}, "grpc": {"service"},
	"smtp": {"starttls"}, "imap": {"starttls"}, "mqtt": {"clientId", "username", "password"},
}
var middlewarePorts = map[string]int{"redis": 6379, "postgres": 5432, "mysql": 3306, "grpc": 50051, "smtp": 25, "imap": 143, "mqtt": 1883}

func isMiddleware(kind string) bool { return contains(middlewareTypes, kind) || isServerProbe(kind) }

func middlewarePort(kind string, o Object) int {
	if probe, ok := serverProbes[kind]; ok {
		if probe.TLSPort != 0 && o["tls"] == true {
			return probe.TLSPort
		}
		return probe.Port
	}
	if o["tls"] == true {
		if p := map[string]int{"grpc": 443, "smtp": 465, "imap": 993, "mqtt": 8883}[kind]; p != 0 {
			return p
		}
	}
	if kind == "smtp" && o["starttls"] == true {
		return 587
	}
	return middlewarePorts[kind]
}

func middlewareHostValid(host string) bool {
	if strings.ContainsAny(host, "%[]/\\@?#") {
		return false
	}
	for _, c := range host {
		if c < 0x21 || c > 0x7e {
			return false
		}
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Zone() == ""
	}
	if strings.Contains(host, ":") {
		return false
	}
	if strings.HasSuffix(host, ".") && net.ParseIP(strings.TrimSuffix(host, ".")) != nil {
		return false
	}
	_, err := chainURL("http://" + host + "/")
	return err == nil
}

func normalizeMiddlewareTarget(kind, input string, o Object) (string, error) {
	invalid := func() (string, error) { return "", failure("middleware_target_invalid", 400) }
	target := strings.Trim(input, " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
	if target == "" || len(target) > 1024 || strings.ContainsAny(target, "/\\@?#%") {
		return invalid()
	}
	for _, c := range target {
		if c < 0x21 || c > 0x7e {
			return invalid()
		}
	}
	host, port := target, strconv.Itoa(middlewarePort(kind, o))
	if strings.HasPrefix(target, "[") {
		match := regexp.MustCompile(`^\[([^\]]+)\](?::([0-9]+))?$`).FindStringSubmatch(target)
		if match == nil || !strings.Contains(match[1], ":") {
			return invalid()
		}
		host = match[1]
		if match[2] != "" {
			port = match[2]
		}
	} else if strings.Count(target, ":") == 1 {
		host, port, _ = strings.Cut(target, ":")
	}
	n, err := strconv.Atoi(strings.TrimLeft(port, "0"))
	if !middlewareHostValid(host) || !regexp.MustCompile(`^[0-9]+$`).MatchString(port) || err != nil || n < 1 || n > 65535 {
		return invalid()
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		host = ip.String()
		// URL's IPv6 form uses hexadecimal for embedded IPv4.
		if ip.Is4In6() {
			b := ip.As16()
			host = "::ffff:" + strconv.FormatUint(uint64(b[12])<<8|uint64(b[13]), 16) + ":" + strconv.FormatUint(uint64(b[14])<<8|uint64(b[15]), 16)
		}
	} else {
		host = strings.TrimSuffix(strings.ToLower(host), ".")
	}
	return net.JoinHostPort(host, strconv.Itoa(n)), nil
}

func middlewareText(v any, limit int, empty bool) bool {
	s, ok := v.(string)
	if !ok || !utf8.ValidString(s) || len(s) > limit || !empty && len(s) == 0 {
		return false
	}
	for _, c := range s {
		if c < 0x20 || c >= 0x7f && c <= 0x9f {
			return false
		}
	}
	return true
}

func middlewareOptionsError(kind string, o Object) string {
	if o == nil || len(encode(o)) > 64000 {
		return "middleware_options_invalid"
	}
	if code := probeSourceOptionsError(kind, o, "server"); code != "" {
		if code == "check_source_invalid" {
			return "middleware_source_unsupported"
		}
		return code
	}
	allowed := append([]string{"tls", "serverName", "maxLatencyMs", "outboundProxy", "check_source", "check_sources", "check_consensus", "notificationEnabled", "notificationChannelIds"}, monitorAlertOptionFields...)
	if spec, ok := serverProbes[kind]; ok {
		if o["proxyHealth"] == true && (str(object(o["check_source"]), "type") == "agent" || o["check_sources"] != nil) {
			return "middleware_source_unsupported"
		}
		allowed = append([]string{"maxLatencyMs", "outboundProxy", "check_source", "check_sources", "check_consensus", "notificationEnabled", "notificationChannelIds"}, monitorAlertOptionFields...)
		allowed = append(allowed, spec.Fields...)
		if code := serverOptionsError(kind, o); code != "" {
			return code
		}
	} else {
		allowed = append(allowed, middlewareFields[kind]...)
	}
	if !knownFields(o, allowed) {
		return "middleware_options_invalid"
	}
	for _, key := range []string{"tls", "starttls"} {
		if v, ok := o[key]; ok {
			if _, ok := v.(bool); !ok {
				return "middleware_" + key + "_invalid"
			}
		}
	}
	if o["tls"] == true && o["starttls"] == true {
		return "middleware_tls_conflict"
	}
	if v, ok := o["serverName"]; ok && (!middlewareText(v, 253, false) || !middlewareHostValid(str(o, "serverName"))) {
		return "middleware_server_name_invalid"
	}
	if v, ok := o["maxLatencyMs"]; ok && (!validNumber(v) || number(v) <= 0 || number(v) > 120000) {
		return "middleware_max_latency_invalid"
	}
	for _, spec := range []struct {
		key   string
		limit int
		empty bool
	}{{"username", 256, true}, {"password", 4096, true}, {"user", 256, false}, {"database", 256, false}, {"service", 1024, true}, {"clientId", 128, false}} {
		if v, ok := o[spec.key]; ok && !middlewareText(v, spec.limit, spec.empty) {
			key := spec.key
			if key == "clientId" {
				key = "client_id"
			}
			return "middleware_" + key + "_invalid"
		}
	}
	if kind == "mqtt" && str(o, "password") != "" && str(o, "username") == "" {
		return "middleware_credentials_invalid"
	}
	if err := validateMonitorAlertOptions(o); err != nil {
		return err.Error()
	}
	if v, ok := o["notificationEnabled"]; ok {
		if _, ok := v.(bool); !ok {
			return "options_json_invalid"
		}
	}
	if v, ok := o["notificationChannelIds"]; ok && !validNotificationIDs(v) {
		return "options_json_invalid"
	}
	return ""
}

func middlewareFieldsError(m Object) string {
	for _, key := range []string{"check_ssl", "check_domain", "check_dns"} {
		if v, ok := m[key]; ok && v != false && v != 0 && v != int64(0) && v != float64(0) {
			return "middleware_addons_unsupported"
		}
	}
	if v, ok := m["method"]; ok && v != "GET" {
		return "middleware_transport_invalid"
	}
	if v, ok := m["expected_status"]; ok && v != "200-299" {
		return "middleware_transport_invalid"
	}
	if m["keyword"] != nil {
		return "middleware_transport_invalid"
	}
	return ""
}

func middlewareMonitorView(m Object) Object {
	if !isMiddleware(str(m, "type")) {
		return m
	}
	view := clone(m)
	o := options(m)
	view["hasPassword"] = str(o, "password") != ""
	delete(o, "password")
	view["options_json"] = encode(o)
	return view
}
