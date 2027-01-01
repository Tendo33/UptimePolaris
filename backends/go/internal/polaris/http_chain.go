package polaris

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/idna"
)

const chainResponseBytes = 1048576

var chainVariablePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
var chainTemplatePattern = regexp.MustCompile(`\{\{([^{}]*)\}\}`)
var chainHeaderPattern = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
var chainPathPartPattern = regexp.MustCompile(`^(?:[A-Za-z_][A-Za-z0-9_-]*|0|[1-9]\d*)$`)
var chainIndexPattern = regexp.MustCompile(`^(0|[1-9]\d*)$`)
var chainStatusPattern = regexp.MustCompile(`^([1-5]\d{2})(?:-([1-5]\d{2}))?$`)

type chainStepResult struct {
	Index      int     `json:"index"`
	Name       string  `json:"name"`
	OK         bool    `json:"ok"`
	StatusCode int     `json:"statusCode"`
	LatencyMs  float64 `json:"latencyMs"`
	Message    string  `json:"message"`
}

func chainVariable(name string) bool {
	return chainVariablePattern.MatchString(name) && !contains([]string{"__proto__", "prototype", "constructor"}, name)
}

func chainTemplateVariables(template string) ([]string, bool) {
	names := []string{}
	for _, match := range chainTemplatePattern.FindAllStringSubmatch(template, -1) {
		if !chainVariable(match[1]) {
			return nil, false
		}
		names = append(names, match[1])
	}
	rest := chainTemplatePattern.ReplaceAllString(template, "")
	return names, !strings.Contains(rest, "{{") && !strings.Contains(rest, "}}")
}

func chainInterpolate(template string, values map[string]string) (string, error) {
	names, valid := chainTemplateVariables(template)
	if !valid {
		return "", fmt.Errorf("undefined variable")
	}
	for _, name := range names {
		if _, ok := values[name]; !ok {
			return "", fmt.Errorf("undefined variable")
		}
	}
	return chainTemplatePattern.ReplaceAllStringFunc(template, func(token string) string { return values[token[2:len(token)-2]] }), nil
}

func chainText(value any, limit int) bool { s, ok := value.(string); return ok && len(s) <= limit }

func chainURL(value string) (*url.URL, error) {
	blocked := func() (*url.URL, error) { return nil, fmt.Errorf("destination blocked") }
	if value == "" || len(value) > 8192 || strings.ContainsAny(value, "\\{}#") || !strings.HasPrefix(value, "https://") && !strings.HasPrefix(value, "http://") {
		return blocked()
	}
	for _, r := range value {
		if r < 0x21 || r > 0x7e {
			return blocked()
		}
	}
	u, err := url.Parse(value)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(u.Host, "%") || strings.HasSuffix(u.Host, ":") {
		return blocked()
	}
	if port := u.Port(); port != "" {
		n, e := strconv.Atoi(port)
		if e != nil || n < 1 || n > 65535 {
			return blocked()
		}
	}
	host := strings.TrimSuffix(u.Hostname(), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" {
			return blocked()
		}
	} else {
		if len(host) > 253 {
			return blocked()
		}
		for _, label := range strings.Split(host, ".") {
			if len(label) > 63 || !regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$`).MatchString(label) {
				return blocked()
			}
			if strings.HasPrefix(strings.ToLower(label), "xn--") {
				if _, err := idna.Lookup.ToASCII(label); err != nil {
					return blocked()
				}
			}
		}
		last := host[strings.LastIndex(host, ".")+1:]
		if regexp.MustCompile(`^(?:\d+|0[xX][0-9a-fA-F]+)$`).MatchString(last) {
			return blocked()
		}
	}
	if _, err := url.QueryUnescape(u.RawQuery); err != nil {
		return blocked()
	}
	return u, nil
}

func chainHeadersValid(raw any) bool {
	headers := object(raw)
	if headers == nil || len(headers) > 100 {
		return false
	}
	seen := map[string]bool{}
	for name, value := range headers {
		key := strings.ToLower(name)
		if len(name) > 128 || !chainHeaderPattern.MatchString(name) || contains([]string{"host", "connection", "content-length", "transfer-encoding", "upgrade", "trailer", "te", "proxy-authorization", "proxy-connection", "expect"}, key) || seen[key] || !chainText(value, 16384) {
			return false
		}
		for _, r := range value.(string) {
			if r < 0x20 || r > 0x7e {
				return false
			}
		}
		seen[key] = true
	}
	return true
}

func chainExpectedStatus(value any) (int, int, bool) {
	if validNumber(value) {
		n := number(value)
		return int(n), int(n), n == math.Trunc(n) && n >= 100 && n <= 599
	}
	s, ok := value.(string)
	if !ok {
		return 0, 0, false
	}
	if regexp.MustCompile(`^[1-5]xx$`).MatchString(s) {
		low := int(s[0]-'0') * 100
		return low, low + 99, true
	}
	match := chainStatusPattern.FindStringSubmatch(s)
	if match == nil {
		return 0, 0, false
	}
	low, _ := strconv.Atoi(match[1])
	high := low
	if match[2] != "" {
		high, _ = strconv.Atoi(match[2])
	}
	return low, high, high >= low
}

func chainJSONPath(path string) []string {
	if path == "" || len(path) > 256 {
		return nil
	}
	parts := strings.Split(path, ".")
	if len(parts) > 32 {
		return nil
	}
	for _, part := range parts {
		if !chainPathPartPattern.MatchString(part) || contains([]string{"__proto__", "prototype", "constructor"}, part) {
			return nil
		}
	}
	return parts
}

func chainExtractJSON(value any, path string) (string, bool) {
	parts := chainJSONPath(path)
	if parts == nil {
		return "", false
	}
	for _, part := range parts {
		switch current := value.(type) {
		case map[string]any:
			var exists bool
			value, exists = current[part]
			if !exists {
				return "", false
			}
		case Object:
			var exists bool
			value, exists = current[part]
			if !exists {
				return "", false
			}
		case []any:
			i, err := strconv.Atoi(part)
			if !chainIndexPattern.MatchString(part) || err != nil || i >= len(current) {
				return "", false
			}
			value = current[i]
		default:
			return "", false
		}
	}
	var text string
	switch v := value.(type) {
	case string:
		text = v
	case bool:
		text = strconv.FormatBool(v)
	case float64:
		if math.Abs(v) > 9007199254740991 || math.Trunc(v) != v {
			return "", false
		}
		if v == 0 {
			text = "0"
		} else {
			text = strconv.FormatFloat(v, 'f', 0, 64)
		}
	default:
		return "", false
	}
	return text, len(text) <= 16384
}

func httpChainOptionsError(o Object, local string) string {
	if code := probeSourceOptionsError("http_chain", o, local); code != "" {
		if code == "check_source_invalid" {
			return "http_chain_source_unsupported"
		}
		return code
	}
	if !knownFields(o, append([]string{"steps", "stepTimeoutMs", "maxLatencyMs", "outboundProxy", "check_source", "check_sources", "check_consensus", "notificationEnabled", "notificationChannelIds"}, monitorAlertOptionFields...)) {
		return "http_chain_options_invalid"
	}
	if n, present := o["stepTimeoutMs"]; present && (!validNumber(n) || number(n) != math.Trunc(number(n)) || number(n) < 100 || number(n) > 60000) {
		return "http_chain_step_timeout_invalid"
	}
	if n, present := o["maxLatencyMs"]; present && (!validNumber(n) || number(n) <= 0 || number(n) > 120000) {
		return "http_chain_max_latency_invalid"
	}
	steps, ok := o["steps"].([]any)
	if !ok || len(steps) < 2 || len(steps) > 5 {
		return "http_chain_steps_invalid"
	}
	defined := map[string]bool{}
	for _, raw := range steps {
		step := object(raw)
		if step == nil || !knownFields(step, []string{"name", "method", "url", "headers", "body", "expected_status", "keyword", "extract"}) {
			return "http_chain_step_invalid"
		}
		if name, present := step["name"]; present {
			if !chainText(name, 80) || str(step, "name") == "" || strings.TrimSpace(str(step, "name")) != str(step, "name") {
				return "http_chain_name_invalid"
			}
			for _, r := range str(step, "name") {
				if r < 0x20 || r == 0x7f || r == '{' || r == '}' {
					return "http_chain_name_invalid"
				}
			}
		}
		if !contains([]string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"}, str(step, "method")) {
			return "http_chain_method_invalid"
		}
		if !chainText(step["url"], 8192) || str(step, "url") == "" {
			return "http_chain_url_invalid"
		}
		if headers, present := step["headers"]; present && !chainHeadersValid(headers) {
			return "http_chain_headers_invalid"
		}
		if body, present := step["body"]; present && (!chainText(body, 16384) || str(step, "method") == "GET" || str(step, "method") == "HEAD") {
			return "http_chain_body_invalid"
		}
		if _, _, ok := chainExpectedStatus(fallback(step, "expected_status", "200-299")); !ok {
			return "http_chain_expected_status_invalid"
		}
		if keyword, present := step["keyword"]; present && (!chainText(keyword, 4096) || strings.Contains(str(step, "keyword"), "{{") || strings.Contains(str(step, "keyword"), "}}")) {
			return "http_chain_keyword_invalid"
		}
		templates := []string{str(step, "url"), str(step, "body")}
		for _, value := range object(step["headers"]) {
			templates = append(templates, value.(string))
		}
		for _, template := range templates {
			names, valid := chainTemplateVariables(template)
			if !valid {
				return "http_chain_template_invalid"
			}
			for _, name := range names {
				if !defined[name] {
					return "http_chain_variable_undefined"
				}
			}
		}
		sample := str(step, "url")
		if strings.HasPrefix(sample, "{{") {
			match := chainTemplatePattern.FindStringIndex(sample)
			if match != nil && match[0] == 0 {
				sample = "https://example.com" + sample[match[1]:]
			}
		}
		sample = chainTemplatePattern.ReplaceAllString(sample, "polaris")
		if _, err := chainURL(sample); err != nil {
			return "http_chain_url_invalid"
		}
		if raw, present := step["extract"]; present {
			rules, ok := raw.([]any)
			if !ok || len(rules) > 20 {
				return "http_chain_extract_invalid"
			}
		}
		for _, raw := range array(step["extract"]) {
			rule := object(raw)
			if rule == nil || !knownFields(rule, []string{"name", "source", "path", "secret"}) || !contains([]string{"json", "header"}, str(rule, "source")) {
				return "http_chain_extract_invalid"
			}
			if secret, present := rule["secret"]; present {
				if _, ok := secret.(bool); !ok {
					return "http_chain_extract_invalid"
				}
			}
			if !chainVariable(str(rule, "name")) {
				return "http_chain_variable_invalid"
			}
			if defined[str(rule, "name")] {
				return "http_chain_variable_duplicate"
			}
			path := str(rule, "path")
			if str(rule, "source") == "json" && chainJSONPath(path) == nil || str(rule, "source") == "header" && (len(path) > 128 || !chainHeaderPattern.MatchString(path)) {
				return "http_chain_extract_path_invalid"
			}
			defined[str(rule, "name")] = true
		}
	}
	return ""
}

func validateHTTPChain(m, input, o Object) error {
	if code := httpChainOptionsError(o, "server"); code != "" {
		return failure(code, 400)
	}
	first := str(object(array(o["steps"])[0]), "url")
	if target, present := input["target"]; present && target != first {
		return failure("http_chain_target_invalid", 400)
	}
	for _, key := range []string{"check_ssl", "check_domain", "check_dns"} {
		if value, exists := input[key]; exists && value == nil {
			return failure("http_chain_addons_unsupported", 400)
		}
		if m[key] != nil && m[key] != false && (m[key] == true || !validNumber(m[key]) && m[key] != 0 || number(m[key]) != 0) {
			return failure("http_chain_addons_unsupported", 400)
		}
	}
	if str(m, "method") != "GET" || str(m, "expected_status") != "200-299" || m["keyword"] != nil {
		return failure("http_chain_transport_invalid", 400)
	}
	if integer(m, "timeout_ms") < 1000 || integer(m, "timeout_ms") > 60000 {
		return failure("timeout_ms_invalid", 400)
	}
	if integer(m, "interval_sec") < 60 {
		return failure("interval_sec_invalid", 400)
	}
	m["target"] = first
	return nil
}

type chainRedactor map[string]bool

func (r chainRedactor) add(value string) {
	if value == "" {
		return
	}
	r[value] = true
	var encoded strings.Builder
	for _, b := range []byte(value) {
		if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.ContainsRune("-_.!~*'()", rune(b)) {
			encoded.WriteByte(b)
		} else {
			fmt.Fprintf(&encoded, "%%%02X", b)
		}
	}
	r[encoded.String()] = true
	b, _ := json.Marshal(value)
	r[string(b[1:len(b)-1])] = true
}
func (r chainRedactor) headers(headers http.Header) {
	for name, values := range headers {
		key := strings.ToLower(name)
		if !regexp.MustCompile(`authorization|cookie|api[-_]?key|token|secret`).MatchString(key) {
			continue
		}
		for _, value := range values {
			r.add(value)
			value = strings.TrimSpace(value)
			if strings.Contains(key, "authorization") {
				if i := strings.IndexByte(value, ' '); i >= 0 {
					r.add(strings.TrimSpace(value[i+1:]))
				}
			}
			if strings.Contains(key, "cookie") {
				for _, part := range strings.FieldsFunc(value, func(r rune) bool { return r == ';' || r == ',' }) {
					if i := strings.IndexByte(part, '='); i >= 0 {
						r.add(strings.TrimSpace(part[i+1:]))
						r.add(strings.Trim(strings.TrimSpace(part[i+1:]), "\""))
					}
				}
			}
		}
	}
}
func (r chainRedactor) redact(value string) string {
	secrets := make([]string, 0, len(r))
	for secret := range r {
		if strings.Contains(value, secret) {
			secrets = append(secrets, secret)
		}
	}
	sort.Slice(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
	if len(secrets) == 0 {
		return value
	}
	pairs := []string{}
	for _, secret := range secrets {
		pairs = append(pairs, secret, "[REDACTED]")
	}
	return strings.NewReplacer(pairs...).Replace(value)
}

func chainPublicURL(value string) (*url.URL, error) {
	u, err := chainURL(value)
	if err != nil {
		return nil, err
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if address, err := netip.ParseAddr(host); err == nil {
		if address.Is4In6() || !publicSubscriptionIP(address) {
			return nil, fmt.Errorf("destination blocked")
		}
		return u, nil
	}
	if !strings.Contains(host, ".") {
		return nil, fmt.Errorf("destination blocked")
	}
	for _, suffix := range []string{"localhost", "local", "internal", "home", "arpa", "invalid", "test", "example"} {
		if strings.HasSuffix(host, "."+suffix) {
			return nil, fmt.Errorf("destination blocked")
		}
	}
	return u, nil
}

func newChainClient() *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext:     publicAddressDialer(net.DefaultResolver.LookupNetIP, dialPinnedOutbound),
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}, DisableKeepAlives: true,
	}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func chainRequest(ctx context.Context, client *http.Client, target, method, body string, headers http.Header, redactor chainRedactor) (*http.Response, error) {
	current, err := chainPublicURL(target)
	if err != nil {
		return nil, err
	}
	for redirects := 0; ; redirects++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		request, err := http.NewRequestWithContext(ctx, method, current.String(), strings.NewReader(body))
		if err != nil {
			return nil, fmt.Errorf("request failed")
		}
		request.Header = headers.Clone()
		response, err := client.Do(request)
		if err != nil {
			var requestError *url.Error
			if errors.As(err, &requestError) && (requestError.Err.Error() == "destination blocked" || requestError.Err.Error() == "destination unavailable") {
				return nil, fmt.Errorf("%s", requestError.Err.Error())
			}
			return nil, fmt.Errorf("request failed")
		}
		redactor.headers(response.Header)
		if !contains([]string{"301", "302", "303", "307", "308"}, strconv.Itoa(response.StatusCode)) || response.Header.Get("Location") == "" {
			return response, nil
		}
		response.Body.Close()
		if redirects >= 3 {
			return nil, fmt.Errorf("request failed")
		}
		next, err := current.Parse(response.Header.Get("Location"))
		if err != nil {
			return nil, fmt.Errorf("request failed")
		}
		if next.User != nil || next.Scheme != "http" && next.Scheme != "https" {
			return nil, fmt.Errorf("request failed")
		}
		if _, err = chainPublicURL(next.String()); err != nil {
			return nil, err
		}
		if current.Scheme == "https" && next.Scheme != "https" {
			return nil, fmt.Errorf("request failed")
		}
		if response.StatusCode == 303 && method != "HEAD" || (response.StatusCode == 301 || response.StatusCode == 302) && method == "POST" {
			method, body = "GET", ""
			headers.Del("Content-Type")
			headers.Del("Content-Length")
		}
		if httpOrigin(next) != httpOrigin(current) {
			if body != "" {
				return nil, fmt.Errorf("request failed")
			}
			for name := range headers {
				if !strings.EqualFold(name, "Accept") && !strings.EqualFold(name, "User-Agent") {
					headers.Del(name)
				}
			}
		}
		current = next
	}
}

func runChainStep(ctx context.Context, client *http.Client, step Object, values map[string]string, redactor chainRedactor, result *chainStepResult) error {
	target, err := chainInterpolate(str(step, "url"), values)
	if err != nil {
		return fmt.Errorf("request failed")
	}
	headers := http.Header{}
	rawHeaders := Object{}
	for name, raw := range object(step["headers"]) {
		value, err := chainInterpolate(raw.(string), values)
		if err != nil {
			return fmt.Errorf("request failed")
		}
		rawHeaders[name] = value
		headers.Set(name, value)
	}
	redactor.headers(headers)
	if !chainHeadersValid(rawHeaders) {
		return fmt.Errorf("invalid request headers")
	}
	body, err := chainInterpolate(str(step, "body"), values)
	if err != nil {
		return fmt.Errorf("request failed")
	}
	if len(body) > 16384 {
		return fmt.Errorf("request body too large")
	}
	response, err := chainRequest(ctx, client, target, str(step, "method"), body, headers, redactor)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	result.StatusCode = response.StatusCode
	low, high, _ := chainExpectedStatus(fallback(step, "expected_status", "200-299"))
	if response.StatusCode < low || response.StatusCode > high {
		return fmt.Errorf("unexpected HTTP status %d", response.StatusCode)
	}
	if str(step, "method") != "HEAD" && response.ContentLength > chainResponseBytes {
		return fmt.Errorf("response body too large")
	}
	content, err := io.ReadAll(io.LimitReader(response.Body, chainResponseBytes+1))
	if err != nil {
		return fmt.Errorf("request failed")
	}
	if len(content) > chainResponseBytes {
		return fmt.Errorf("response body too large")
	}
	if keyword := str(step, "keyword"); keyword != "" && !strings.Contains(string(content), keyword) {
		return fmt.Errorf("response keyword missing")
	}
	var parsed any
	for _, raw := range array(step["extract"]) {
		if str(object(raw), "source") == "json" {
			if json.Unmarshal(content, &parsed) != nil {
				return fmt.Errorf("response is not JSON")
			}
			break
		}
	}
	for _, raw := range array(step["extract"]) {
		rule := object(raw)
		value := ""
		ok := false
		if str(rule, "source") == "json" {
			value, ok = chainExtractJSON(parsed, str(rule, "path"))
		} else {
			parts, exists := response.Header[http.CanonicalHeaderKey(str(rule, "path"))]
			value, ok = strings.Join(parts, ", "), exists
		}
		if !ok || len(value) > 16384 {
			return fmt.Errorf("variable extraction failed")
		}
		redactor.add(value)
		values[str(rule, "name")] = value
	}
	return ctx.Err()
}

func probeHTTPChain(ctx context.Context, m, o Object, client *http.Client) CheckResult {
	result := CheckResult{Status: 1, Steps: []chainStepResult{}}
	if httpChainOptionsError(o, "server") != "" {
		result.Status, result.Message = 0, "invalid HTTP chain configuration"
		return result
	}
	if client == nil {
		client = newChainClient()
		defer client.CloseIdleConnections()
	}
	values := map[string]string{}
	redactor := chainRedactor{}
	for _, raw := range array(o["steps"]) {
		headers := http.Header{}
		for name, value := range object(object(raw)["headers"]) {
			headers.Set(name, value.(string))
		}
		redactor.headers(headers)
	}
	for index, raw := range array(o["steps"]) {
		step := object(raw)
		summary := chainStepResult{Index: index + 1, Name: str(step, "name")}
		started := time.Now()
		timeout := int64(10000)
		if o["stepTimeoutMs"] != nil {
			timeout = integer(o, "stepTimeoutMs")
		}
		stepContext, cancel := context.WithTimeout(ctx, time.Duration(timeout)*time.Millisecond)
		err := runChainStep(stepContext, client, step, values, redactor, &summary)
		if err != nil {
			summary.Message = err.Error()
			if stepContext.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
				summary.Message = "request timed out"
			}
			result.Status, result.Message = 0, fmt.Sprintf("step %d: %s", index+1, summary.Message)
		} else {
			summary.OK = true
		}
		cancel()
		summary.LatencyMs = float64(time.Since(started).Milliseconds())
		result.LatencyMs += summary.LatencyMs
		result.StatusCode = summary.StatusCode
		result.Steps = append(result.Steps, summary)
		if !summary.OK {
			break
		}
	}
	if result.Status == 1 && number(o["maxLatencyMs"]) > 0 && result.LatencyMs > number(o["maxLatencyMs"]) {
		result.Status, result.Message = 2, "response exceeded latency threshold"
	}
	result.Message = redactor.redact(result.Message)
	for index := range result.Steps {
		result.Steps[index].Name = redactor.redact(result.Steps[index].Name)
		result.Steps[index].Message = redactor.redact(result.Steps[index].Message)
	}
	return result
}
