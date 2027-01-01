package polaris

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/miekg/dns"
	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
	"golang.org/x/net/ipv6"
	"golang.org/x/net/publicsuffix"
)

type CheckResult struct {
	Steps        []chainStepResult `json:"steps,omitempty"`
	Status       int               `json:"status"`
	LatencyMs    float64           `json:"latencyMs"`
	StatusCode   int               `json:"statusCode"`
	Message      string            `json:"message"`
	DaysLeft     *float64          `json:"daysLeft,omitempty"`
	Records      []string          `json:"records,omitempty"`
	Registration Object            `json:"registration,omitempty"`
}

func options(m Object) Object {
	var o Object
	_ = json.Unmarshal([]byte(str(m, "options_json")), &o)
	if o == nil {
		return Object{}
	}
	return o
}
func checkSource(m Object) (string, string) {
	if str(m, "type") == "push" || str(m, "type") == "agent" {
		return "server", ""
	}
	source := object(options(m)["check_source"])
	if str(source, "type") == "agent" {
		return "agent", str(source, "agent_id")
	}
	return "server", ""
}
func elapsed(start time.Time) float64 { return float64(time.Since(start).Microseconds()) / 1000 }
func expectedStatus(spec string, code int) bool {
	for _, part := range strings.Split(spec, ",") {
		rangeParts := strings.Split(strings.TrimSpace(part), "-")
		lo, e := strconv.Atoi(rangeParts[0])
		if e != nil {
			continue
		}
		hi := lo
		if len(rangeParts) == 2 {
			hi, _ = strconv.Atoi(rangeParts[1])
		}
		if code >= lo && code <= hi {
			return true
		}
	}
	return false
}

// 主动检查共用总超时；传输错误归为 DOWN，成功但超出延迟阈值归为 WARN。
// Active checks share an overall deadline; transport errors become DOWN, slow successes become WARN.
func (a *App) probe(ctx context.Context, m Object) CheckResult {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(integer(m, "timeout_ms"))*time.Millisecond)
	defer cancel()
	start := time.Now()
	o := options(m)
	route, routeErr := a.outbound.selectRoute(o, "outboundProxy")
	if routeErr != nil {
		return CheckResult{Message: "outbound proxy unavailable"}
	}
	ctx = withOutbound(ctx, route)
	result := CheckResult{Status: 1}
	var err error
	switch str(m, "type") {
	case "redis", "postgres", "mysql", "grpc", "smtp", "imap", "mqtt":
		err = a.middleware.probe(ctx, m, o)
	case "http_chain":
		return probeHTTPChain(ctx, m, o, a.chainClient)
	case "http":
		result, err = probeHTTP(ctx, m, o)
	case "tcp", "udp":
		if str(m, "type") == "udp" && udpQUICVersionNegotiation(o) {
			result.LatencyMs, err = probeQUICVersionNegotiation(ctx, str(m, "target"))
		} else {
			err = probeSocket(ctx, m, o)
		}
	case "rdap":
		result, err = lookupDomain(ctx, str(m, "target"), integer(m, "warn_days"))
		if err != nil && result.StatusCode != 404 {
			result.Message = "RDAP lookup unavailable"
			err = nil
		}
		if result.DaysLeft != nil && *result.DaysLeft <= 0 {
			result.Status = 0
		}
	case "ssh":
		err = probeSSH(ctx, str(m, "target"), o)
	case "icmp":
		err = probeICMP(ctx, str(m, "target"))
	case "dns":
		result, err = probeDNS(ctx, str(m, "target"), object(o["dns"]))
	case "tls":
		result, err = probeTLS(ctx, str(m, "target"), o, integer(m, "warn_days"))
	case "websocket":
		err = probeWebSocket(ctx, m, o)
	default:
		if o["proxyHealth"] == true {
			result.Message, err = proxyHealthCheck(ctx, str(m, "type"), str(m, "target"), a.config.ProxyHealthURL, nil)
		} else if isServerProbe(str(m, "type")) {
			result.Message, err = probeServerService(ctx, str(m, "type"), str(m, "target"), o)
		} else {
			err = fmt.Errorf("monitor is not actively probeable")
		}
	}
	if result.LatencyMs == 0 {
		result.LatencyMs = elapsed(start)
	}
	if err != nil {
		result.Status = 0
		result.Message = err.Error()
		if len(result.Message) > 1024 {
			result.Message = result.Message[:1024]
		}
	}
	if result.Status == 1 && number(o["maxLatencyMs"]) > 0 && result.LatencyMs > number(o["maxLatencyMs"]) {
		result.Status = 2
		result.Message = "response exceeded latency threshold"
	}
	return result
}

// 仅在正文断言需要时读取响应体，最多读取 4 MiB。
// Read at most 4 MiB of response content, only when body assertions require it.
func probeHTTP(ctx context.Context, m, o Object) (CheckResult, error) {
	return probeHTTPWithTrust(ctx, m, o, &tls.Config{MinVersion: tls.VersionTLS12})
}

func probeHTTPWithTrust(ctx context.Context, m, o Object, cfg *tls.Config) (CheckResult, error) {
	result := CheckResult{Status: 1}
	req, err := http.NewRequestWithContext(ctx, str(m, "method"), str(m, "target"), strings.NewReader(str(o, "body")))
	if err != nil {
		return result, err
	}
	for k, v := range object(o["headers"]) {
		if s, ok := v.(string); ok {
			req.Header.Set(k, s)
		}
	}
	auth := object(o["auth"])
	switch str(auth, "type") {
	case "basic":
		req.SetBasicAuth(str(auth, "username"), str(auth, "password"))
	case "bearer":
		req.Header.Set("Authorization", "Bearer "+str(auth, "token"))
	}
	version := str(o, "httpVersion")
	client, closeClient := httpProbeClient(ctx, version, cfg)
	defer closeClient()
	response, err := client.Do(req)
	if err != nil {
		return result, err
	}
	defer response.Body.Close()
	result.StatusCode = response.StatusCode
	if version != "" {
		if version == "1.1" && response.Proto != "HTTP/1.1" || version == "2" && response.ProtoMajor != 2 || version == "3" && response.ProtoMajor != 3 {
			return result, fmt.Errorf("HTTP version mismatch: %s", response.Proto)
		}
		result.Message = response.Proto
	}
	if !expectedStatus(str(m, "expected_status"), response.StatusCode) {
		return result, fmt.Errorf("unexpected HTTP status %d", response.StatusCode)
	}
	var content []byte
	if str(m, "keyword") != "" || str(o, "jsonPath") != "" {
		content, err = io.ReadAll(io.LimitReader(response.Body, 4<<20))
		if err != nil {
			return result, err
		}
	}
	if keyword := str(m, "keyword"); keyword != "" && !bytes.Contains(content, []byte(keyword)) {
		return result, fmt.Errorf("response keyword missing")
	}
	if name := str(o, "headerName"); name != "" {
		values, exists := response.Header[http.CanonicalHeaderKey(name)]
		if !exists || !strings.Contains(strings.Join(values, ", "), str(o, "headerExpected")) {
			return result, fmt.Errorf("response header mismatch")
		}
	}
	if path := str(o, "jsonPath"); path != "" {
		var value any
		if err = json.Unmarshal(content, &value); err != nil {
			return result, fmt.Errorf("response is not JSON")
		}
		path = regexp.MustCompile(`\[(\d+)\]`).ReplaceAllString(path, ".$1")
		for _, part := range strings.Split(strings.TrimPrefix(path, "."), ".") {
			switch current := value.(type) {
			case map[string]any:
				var exists bool
				value, exists = current[part]
				if !exists {
					return result, fmt.Errorf("JSON path not found")
				}
			case []any:
				i, e := strconv.Atoi(part)
				if e != nil || i < 0 || i >= len(current) {
					return result, fmt.Errorf("JSON path not found")
				} else {
					value = current[i]
				}
			default:
				return result, fmt.Errorf("JSON path not found")
			}
		}
		text, ok := value.(string)
		if !ok {
			text = encode(value)
		}
		if text != str(o, "jsonExpected") {
			return result, fmt.Errorf("JSON value mismatch")
		}
	}
	return result, nil
}

func packetBytes(value, encoding string) ([]byte, error) {
	if encoding == "hex" {
		return hex.DecodeString(strings.Join(strings.Fields(value), ""))
	}
	return []byte(value), nil
}
func dialProbeSocket(ctx context.Context, network, target string) (net.Conn, func(), error) {
	conn, err := dialOutbound(ctx, network, target)
	if err != nil {
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	return conn, func() {
		stop()
		_ = conn.Close()
	}, nil
}

func probeSocket(ctx context.Context, m, o Object) error {
	network := str(m, "type")
	conn, closeSocket, err := dialProbeSocket(ctx, network, str(m, "target"))
	if err != nil {
		return err
	}
	defer closeSocket()
	send := str(o, "send")
	if network == "udp" {
		send, _ = fallback(o, "send", "ping").(string)
	}
	encoding := str(o, "encoding")
	payload, err := packetBytes(send, encoding)
	if err != nil {
		return err
	}
	expected, err := packetBytes(str(o, "expect"), encoding)
	if err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err = conn.Write(payload); err != nil {
			return err
		}
	}
	if network == "udp" || len(expected) > 0 {
		buffer := make([]byte, 65536)
		received := 0
		for received < len(buffer) {
			n, err := conn.Read(buffer[received:])
			received += n
			if network == "udp" && n == 0 && err != nil {
				return err
			}
			if bytes.Contains(buffer[:received], expected) {
				return nil
			}
			if err != nil {
				return err
			}
			if network == "udp" {
				break
			}
		}
		return fmt.Errorf("response did not match expected bytes")
	}
	return nil
}

func probeWebSocket(ctx context.Context, m, o Object) error {
	headers := http.Header{}
	for k, v := range object(o["headers"]) {
		if s, ok := v.(string); ok {
			headers.Set(k, s)
		}
	}
	dialer := websocket.Dialer{HandshakeTimeout: time.Duration(integer(m, "timeout_ms")) * time.Millisecond, Proxy: http.ProxyFromEnvironment, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}}
	if route := outbound(ctx); route != nil {
		dialer.Proxy = nil
		dialer.NetDialContext = route.dial
	}
	conn, response, err := dialer.DialContext(ctx, str(m, "target"), headers)
	if response != nil && response.Body != nil {
		defer response.Body.Close()
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	conn.SetReadLimit(4 << 20)
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetReadDeadline(deadline)
		_ = conn.SetWriteDeadline(deadline)
	}
	if send := str(o, "send"); send != "" {
		if err = conn.WriteMessage(websocket.TextMessage, []byte(send)); err != nil {
			return err
		}
	}
	if expect := str(o, "expect"); expect != "" {
		_, message, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		if !bytes.Contains(message, []byte(expect)) {
			return fmt.Errorf("WebSocket response mismatch")
		}
	}
	return nil
}

func probeTLS(ctx context.Context, target string, o Object, warnDays int64) (CheckResult, error) {
	return probeTLSWithTrust(ctx, target, o, warnDays, nil)
}

func probeTLSWithTrust(ctx context.Context, target string, o Object, warnDays int64, roots *x509.CertPool) (CheckResult, error) {
	serverName := str(o, "serverName")
	result := CheckResult{Status: 1}
	host, _, err := net.SplitHostPort(target)
	if err != nil {
		return result, err
	}
	if serverName == "" {
		serverName = host
	}
	conn, err := dialOutbound(ctx, "tcp", target)
	if err != nil {
		return result, err
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	// Read the served chain even when verification fails. / 验证失败也保留真实证书链。
	cfg := &tls.Config{ServerName: serverName, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}
	switch str(o, "tlsVersion") {
	case "1.2":
		cfg.MaxVersion = tls.VersionTLS12
	case "1.3":
		cfg.MinVersion = tls.VersionTLS13
		cfg.MaxVersion = tls.VersionTLS13
	}
	alpn := str(o, "alpn")
	if alpn != "" {
		cfg.NextProtos = []string{alpn}
	}
	secured := tls.Client(conn, cfg)
	handshakeStart := time.Now()
	err = secured.HandshakeContext(ctx)
	result.LatencyMs = elapsed(handshakeStart)
	if err != nil {
		return result, err
	}
	state := secured.ConnectionState()
	if len(state.PeerCertificates) == 0 {
		return result, fmt.Errorf("server provided no certificate")
	}
	leaf := state.PeerCertificates[0]
	days := time.Until(leaf.NotAfter).Hours() / 24
	result.DaysLeft = &days
	fingerprint := fmt.Sprintf("%x", sha256.Sum256(leaf.Raw))
	if pin := str(o, "tlsFingerprint"); pin != "" && !strings.EqualFold(fingerprint, pin) {
		return result, fmt.Errorf("TLS certificate SHA-256 mismatch")
	}
	if alpn != "" && state.NegotiatedProtocol != alpn {
		return result, fmt.Errorf("TLS ALPN mismatch")
	}
	intermediates := x509.NewCertPool()
	for _, certificate := range state.PeerCertificates[1:] {
		intermediates.AddCert(certificate)
	}
	if _, err = leaf.Verify(x509.VerifyOptions{DNSName: serverName, Roots: roots, Intermediates: intermediates}); err != nil {
		result.Status = 2
		result.Message = "certificate verification failed: " + err.Error()
	} else if days <= float64(warnDays) {
		result.Status = 2
		result.Message = "certificate expires soon"
	} else {
		result.Message = "certificate valid"
		if str(o, "tlsVersion") != "" || alpn != "" || str(o, "tlsFingerprint") != "" {
			result.Message += " · " + tls.VersionName(state.Version)
			if state.NegotiatedProtocol != "" {
				result.Message += " · " + state.NegotiatedProtocol
			}
			result.Message += " · SHA256:" + fingerprint
		}
	}
	return result, nil
}

func probeDNS(ctx context.Context, host string, o Object) (CheckResult, error) {
	return probeDNSWithTrust(ctx, host, o, &tls.Config{MinVersion: tls.VersionTLS12})
}

func probeDNSWithTrust(ctx context.Context, host string, o Object, tlsConfig *tls.Config) (CheckResult, error) {
	result, err := queryDNS(ctx, host, o, tlsConfig)
	if err != nil {
		return result, err
	}
	if baseline := stringsOf(o["expectedSet"]); len(baseline) > 0 && !sameRRSet(str(o, "recordType"), baseline, result.Records) {
		return result, fmt.Errorf("DNS record set changed")
	}
	if other := str(o, "compareResolver"); other != "" {
		second := clone(o)
		second["resolver"] = other
		delete(second, "expected")
		check, err := queryDNS(ctx, host, second, tlsConfig)
		if err != nil {
			return result, fmt.Errorf("second DNS resolver: %w", err)
		}
		if !sameRRSet(str(o, "recordType"), result.Records, check.Records) {
			return result, fmt.Errorf("DNS resolvers disagree")
		}
	}
	return result, nil
}

func queryDNS(ctx context.Context, host string, o Object, tlsConfig *tls.Config) (CheckResult, error) {
	if o == nil {
		o = Object{}
	}
	result := CheckResult{Status: 1, Records: []string{}}
	recordType := str(o, "recordType")
	if recordType == "" {
		recordType = "A"
	}
	qtype, ok := dns.StringToType[recordType]
	if !ok {
		return result, fmt.Errorf("invalid DNS record type")
	}
	resolver := str(o, "resolver")
	transport := str(o, "transport")
	if resolver != "" && !validResolver(resolver, transport) {
		return result, fmt.Errorf("invalid DNS resolver")
	}
	if resolver == "" {
		var err error
		if outbound(ctx).usesProxy(host, "") {
			return result, fmt.Errorf("outbound proxy requires an explicit DNS resolver")
		}
		result.Records, err = systemDNS(ctx, host, recordType)
		if err != nil {
			return result, err
		}
	} else if strings.HasPrefix(resolver, "https://") && transport != "doh" {
		u, err := url.Parse(resolver)
		if err != nil {
			return result, err
		}
		query := u.Query()
		query.Set("name", host)
		query.Set("type", recordType)
		u.RawQuery = query.Encode()
		req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
		if err != nil {
			return result, err
		}
		req.Header.Set("Accept", "application/dns-json")
		client, closeClient := httpProbeClient(ctx, "", tlsConfig)
		defer closeClient()
		response, err := client.Do(req)
		if err != nil {
			return result, err
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			return result, fmt.Errorf("DNS resolver returned HTTP %d", response.StatusCode)
		}
		var answer struct {
			Status int
			Answer []struct {
				Type uint16
				Data string
			}
		}
		if err = json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&answer); err != nil {
			return result, err
		}
		if answer.Status != 0 {
			return result, fmt.Errorf("DNS response code %d", answer.Status)
		}
		for _, row := range answer.Answer {
			if row.Type == qtype {
				result.Records = append(result.Records, row.Data)
			}
		}
	} else {
		message := new(dns.Msg)
		message.SetQuestion(dns.Fqdn(host), qtype)
		if boolean(o["requireAD"]) {
			message.SetEdns0(1232, true)
		}
		var answer *dns.Msg
		var err error
		if transport == "doh" {
			client, closeClient := httpProbeClient(ctx, "", tlsConfig)
			defer closeClient()
			answer, err = exchangeDoH(ctx, client.Transport, resolver, message)
		} else {
			answer, err = exchangeDNS(ctx, resolver, transport, message, tlsConfig)
		}
		if err != nil {
			return result, err
		}
		if boolean(o["requireAD"]) && !answer.AuthenticatedData {
			return result, fmt.Errorf("resolver did not authenticate DNS response")
		}
		if answer.Rcode != dns.RcodeSuccess {
			return result, fmt.Errorf("DNS response code %s", dns.RcodeToString[answer.Rcode])
		}
		owners := dnsAnswerOwners(message, answer)
		for _, rr := range answer.Answer {
			header := rr.Header()
			if header.Rrtype != qtype || transport != "" && (header.Class != dns.ClassINET || !owners[strings.ToLower(header.Name)]) {
				continue
			}
			switch value := rr.(type) {
			case *dns.A:
				result.Records = append(result.Records, value.A.String())
			case *dns.AAAA:
				result.Records = append(result.Records, value.AAAA.String())
			case *dns.CNAME:
				result.Records = append(result.Records, value.Target)
			case *dns.MX:
				result.Records = append(result.Records, fmt.Sprintf("%d %s", value.Preference, value.Mx))
			case *dns.TXT:
				result.Records = append(result.Records, strings.Join(value.Txt, ""))
			case *dns.NS:
				result.Records = append(result.Records, value.Ns)
			}
		}
	}
	if len(result.Records) == 0 {
		return result, fmt.Errorf("DNS response contained no %s records", recordType)
	}
	if expected := str(o, "expected"); expected != "" {
		matched := false
		for _, value := range result.Records {
			if boolean(o["exact"]) && canonicalRR(recordType, value) == canonicalRR(recordType, expected) || !boolean(o["exact"]) && strings.Contains(value, expected) {
				matched = true
			}
		}
		if !matched {
			return result, fmt.Errorf("DNS answer mismatch")
		}
	}
	result.Message = strings.Join(result.Records, ", ")
	return result, nil
}

func systemDNS(ctx context.Context, host, kind string) ([]string, error) {
	out := []string{}
	resolver := net.DefaultResolver
	switch kind {
	case "A", "AAAA":
		addresses, e := resolver.LookupIPAddr(ctx, host)
		if e != nil {
			return nil, e
		}
		for _, address := range addresses {
			if kind == "A" && address.IP.To4() != nil || kind == "AAAA" && address.IP.To4() == nil {
				out = append(out, address.IP.String())
			}
		}
	case "CNAME":
		canonical, e := resolver.LookupCNAME(ctx, host)
		if e != nil {
			return nil, e
		}
		if !strings.EqualFold(strings.TrimSuffix(canonical, "."), strings.TrimSuffix(host, ".")) {
			out = append(out, canonical)
		}
	case "MX":
		records, e := resolver.LookupMX(ctx, host)
		if e != nil {
			return nil, e
		}
		for _, record := range records {
			out = append(out, fmt.Sprintf("%d %s", record.Pref, record.Host))
		}
	case "TXT":
		return resolver.LookupTXT(ctx, host)
	case "NS":
		records, e := resolver.LookupNS(ctx, host)
		if e != nil {
			return nil, e
		}
		for _, record := range records {
			out = append(out, record.Host)
		}
	}
	return out, nil
}

func icmpPermission() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	return probeICMP(ctx, "127.0.0.1") == nil
}
func probeICMP(ctx context.Context, host string) error {
	if outbound(ctx).usesProxy(host, "") {
		return fmt.Errorf("ICMP cannot use an outbound proxy")
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return err
	}
	if len(addresses) == 0 {
		return fmt.Errorf("no IP address")
	}
	address := addresses[0]
	network, listen, protocol := "ip4:icmp", "0.0.0.0", 1
	var echoType icmp.Type = ipv4.ICMPTypeEcho
	var replyType icmp.Type = ipv4.ICMPTypeEchoReply
	if address.IP.To4() == nil {
		network, listen, protocol = "ip6:ipv6-icmp", "::", 58
		echoType = ipv6.ICMPTypeEchoRequest
		replyType = ipv6.ICMPTypeEchoReply
	}
	conn, err := icmp.ListenPacket(network, listen)
	if err != nil {
		return fmt.Errorf("ICMP permission unavailable: %w", err)
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	id := int(time.Now().UnixNano() & 0xffff)
	payload := []byte(token(12))
	packet, err := (&icmp.Message{Type: echoType, Code: 0, Body: &icmp.Echo{ID: id, Seq: 1, Data: payload}}).Marshal(nil)
	if err != nil {
		return err
	}
	if _, err = conn.WriteTo(packet, &net.IPAddr{IP: address.IP, Zone: address.Zone}); err != nil {
		return err
	}
	buffer := make([]byte, 1500)
	for {
		n, _, err := conn.ReadFrom(buffer)
		if err != nil {
			return err
		}
		message, err := icmp.ParseMessage(protocol, buffer[:n])
		if err != nil {
			continue
		}
		if message.Type == replyType {
			if echo, ok := message.Body.(*icmp.Echo); ok && echo.ID == id && bytes.Equal(echo.Data, payload) {
				return nil
			}
		}
	}
}

func targetHost(m Object) (string, string) {
	target := str(m, "target")
	switch str(m, "type") {
	case "http", "websocket":
		u, e := url.Parse(target)
		if e != nil {
			return "", ""
		}
		port := u.Port()
		if port == "" {
			if u.Scheme == "https" || u.Scheme == "wss" {
				port = "443"
			} else {
				port = "80"
			}
		}
		return u.Hostname(), net.JoinHostPort(u.Hostname(), port)
	case "dns", "icmp":
		return target, net.JoinHostPort(target, "443")
	default:
		host, _, _ := net.SplitHostPort(target)
		return host, target
	}
}

func addonWarnDays(m, opts Object, kind string) int64 {
	if days := integer(opts, kind+"WarnDays"); days >= 1 && days <= 365 {
		return days
	}
	return integer(m, "warn_days")
}

func sslCacheKey(m Object, source string, now int64) string {
	host, _ := targetHost(m)
	authority := sslAuthority(m)
	return fmt.Sprintf("%s|%s|%s|%s|%d", source, host, authority, str(options(m), "serverName"), now/86400)
}
func sslAuthority(m Object) string {
	host, authority := targetHost(m)
	if str(m, "type") == "http" || str(m, "type") == "websocket" {
		u, e := url.Parse(str(m, "target"))
		if e == nil && u.Port() == "" {
			return net.JoinHostPort(host, "443")
		}
	}
	return authority
}

func (a *App) addons(ctx context.Context, m, previous Object) Object {
	out := Object{}
	host, _ := targetHost(m)
	if host == "" || net.ParseIP(host) != nil {
		return out
	}
	now := time.Now().Unix()
	route, routeErr := a.outbound.selectRoute(options(m), "outboundProxy")
	ctx = withOutbound(ctx, route)
	var mu chan struct{} = make(chan struct{}, 1)
	done := make(chan struct{}, 3)
	count := 0
	for _, kind := range []string{"ssl", "domain", "dns"} {
		if !boolean(m["check_"+kind]) {
			continue
		}
		if routeErr != nil {
			out[kind] = Object{"st": 2, "msg": "outbound proxy unavailable", "ts": now}
			continue
		}
		count++
		go func(kind string) {
			defer func() { done <- struct{}{} }()
			ctx, cancel := context.WithTimeout(ctx, time.Duration(integer(m, "timeout_ms"))*time.Millisecond)
			defer cancel()
			reading := probeAddon(ctx, m, previous, kind, now)
			mu <- struct{}{}
			out[kind] = reading
			<-mu
		}(kind)
	}
	for range count {
		<-done
	}
	return out
}

// 同日同来源的 TLS 读数复用，告警阈值仍按本次配置重新判断。
// Reuse same-day TLS observations for the same source, but reevaluate the current warning threshold.
func probeAddon(ctx context.Context, m, previous Object, kind string, now int64) Object {
	host, _ := targetHost(m)
	authority := sslAuthority(m)
	o := options(m)
	cached := object(previous[kind])
	reading := Object{"st": 2, "days": nil, "msg": "", "ts": now}
	var result CheckResult
	var err error
	key := sslCacheKey(m, "server", now)
	if r := outbound(ctx); r != nil {
		key += "|" + r.name
	}
	if kind == "ssl" && cached != nil && str(cached, "checkKey") == key {
		reading = clone(cached)
		if reading["days"] != nil && str(reading, "verification") == "valid" {
			if number(reading["days"]) > float64(addonWarnDays(m, o, kind)) {
				reading["st"] = 1
			} else {
				reading["st"] = 2
			}
		}
		return reading
	}
	switch kind {
	case "ssl":
		result, err = probeTLS(ctx, authority, Object{"serverName": str(o, "serverName")}, addonWarnDays(m, o, kind))
		reading["checkKey"] = key
	case "domain":
		result, err = probeDomain(ctx, host, addonWarnDays(m, o, kind))
	case "dns":
		result, err = probeDNS(ctx, host, object(o["dns"]))
	}
	if err != nil {
		reading["msg"] = err.Error()
		return reading
	}
	reading["st"] = result.Status
	reading["msg"] = result.Message
	if result.DaysLeft != nil {
		reading["days"] = *result.DaysLeft
	}
	if kind == "ssl" && (result.Status == 1 || result.Message == "certificate expires soon") {
		reading["verification"] = "valid"
	}
	if kind == "dns" {
		reading["records"] = result.Records
	}
	return reading
}

func validRegistration(name string) bool {
	dot := strings.LastIndexByte(name, '.')
	return dot > 0 && dot+1 < len(name) && name[dot+1] >= 'a' && name[dot+1] <= 'z' && !strings.Contains(name, ":") && validProbeHost(name)
}

func probeDomain(ctx context.Context, host string, warnDays int64) (CheckResult, error) {
	domain, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil {
		return CheckResult{Status: 2}, err
	}
	return lookupDomain(ctx, domain, warnDays)
}

func lookupDomain(ctx context.Context, domain string, warnDays int64) (CheckResult, error) {
	result := CheckResult{Status: 2}
	if !validRegistration(domain) {
		return result, fmt.Errorf("invalid RDAP target")
	}
	base, e := rdapBase(ctx, domain)
	if e != nil {
		return result, e
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", base+"domain/"+url.PathEscape(domain), nil)
	response, err := routedHTTP(ctx).Do(req)
	if err != nil {
		return result, err
	}
	defer response.Body.Close()
	result.StatusCode = response.StatusCode
	if response.StatusCode != 200 {
		return result, fmt.Errorf("RDAP returned HTTP %d", response.StatusCode)
	}
	var data struct {
		LdhName  string
		Status   []string
		Entities []struct {
			Roles      []string
			VcardArray []json.RawMessage
		}
		Events []struct {
			EventAction string `json:"eventAction"`
			EventDate   string `json:"eventDate"`
		}
	}
	if err = json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&data); err != nil {
		return result, err
	}
	if data.LdhName != "" && !strings.EqualFold(strings.TrimSuffix(data.LdhName, "."), domain) {
		return result, fmt.Errorf("RDAP domain mismatch")
	}
	for _, event := range data.Events {
		if event.EventAction == "expiration" {
			expiry, e := time.Parse(time.RFC3339, event.EventDate)
			if e != nil {
				continue
			}
			days := time.Until(expiry).Hours() / 24
			result.DaysLeft = &days
			if days > float64(warnDays) {
				result.Status = 1
			}
			result.Message = fmt.Sprintf("%s · expires %s · %.0f days left", domain, expiry.Format("2006-01-02"), days)
			var registrar string
			for _, entity := range data.Entities {
				if !contains(entity.Roles, "registrar") || len(entity.VcardArray) < 2 {
					continue
				}
				var rows [][]any
				if json.Unmarshal(entity.VcardArray[1], &rows) == nil {
					for _, row := range rows {
						if len(row) > 3 && row[0] == "fn" {
							if name, ok := row[3].(string); ok && len(name) <= 128 {
								registrar = name
								result.Message += " · " + name
							}
							break
						}
					}
				}
				break
			}
			result.Registration = registrationSnapshot(registrar, data.Status)
			for _, state := range data.Status {
				if contains([]string{"client hold", "server hold", "inactive", "redemption period", "pending delete"}, strings.ToLower(state)) {
					result.Status = 2
				}
				if len(result.Message)+len(state) < 450 {
					result.Message += " · " + state
				}
			}
			return result, nil
		}
	}
	result.Message = "domain expiry is not publicly available"
	return result, nil
}

var rdapBootstrapMu sync.RWMutex
var rdapBootstrapAt time.Time
var rdapBootstrap map[string]string

func rdapBase(ctx context.Context, domain string) (string, error) {
	tld := domain[strings.LastIndex(domain, ".")+1:]
	rdapBootstrapMu.RLock()
	cached := time.Since(rdapBootstrapAt) < 24*time.Hour
	base := rdapBootstrap[tld]
	rdapBootstrapMu.RUnlock()
	if cached && base != "" {
		return base, nil
	}
	if mapping, err := fetchRdapBootstrap(ctx); err == nil {
		rdapBootstrapMu.Lock()
		rdapBootstrap = mapping
		rdapBootstrapAt = time.Now()
		rdapBootstrapMu.Unlock()
		if mapping[tld] != "" {
			return mapping[tld], nil
		}
	}
	fallback := map[string]string{"com": "https://rdap.verisign.com/com/v1/", "net": "https://rdap.verisign.com/net/v1/", "org": "https://rdap.publicinterestregistry.org/rdap/", "io": "https://rdap.identitydigital.services/rdap/", "dev": "https://rdap.nic.google/", "app": "https://rdap.nic.google/"}
	if fallback[tld] != "" {
		return fallback[tld], nil
	}
	return "", fmt.Errorf("no authoritative RDAP endpoint for .%s", tld)
}

func fetchRdapBootstrap(ctx context.Context) (map[string]string, error) {
	req, _ := http.NewRequestWithContext(ctx, "GET", "https://data.iana.org/rdap/dns.json", nil)
	response, err := routedHTTP(ctx).Do(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("RDAP bootstrap returned HTTP %d", response.StatusCode)
	}
	var data struct {
		Services [][][]string `json:"services"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 2<<20)).Decode(&data); err != nil {
		return nil, err
	}
	mapping := map[string]string{}
	for _, service := range data.Services {
		if len(service) < 2 {
			continue
		}
		endpoint := ""
		for _, candidate := range service[1] {
			u, err := url.Parse(candidate)
			if err == nil && u.Scheme == "https" && u.Host != "" {
				endpoint = strings.TrimRight(candidate, "/") + "/"
				break
			}
		}
		if endpoint == "" {
			continue
		}
		for _, tld := range service[0] {
			mapping[strings.ToLower(tld)] = endpoint
		}
	}
	return mapping, nil
}
