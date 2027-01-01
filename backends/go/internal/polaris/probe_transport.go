package polaris

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/miekg/dns"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
)

func httpProbeClient(ctx context.Context, version string, config *tls.Config) (*http.Client, func()) {
	client := &http.Client{CheckRedirect: monitorRedirect}
	if version == "3" {
		transport := &http3.Transport{TLSClientConfig: config}
		if route := outbound(ctx); route != nil {
			transport.Dial = func(dialCtx context.Context, addr string, cfg *tls.Config, opts *quic.Config) (*quic.Conn, error) {
				return dialProbeQUIC(withOutbound(dialCtx, route), addr, cfg, opts)
			}
		}
		client.Transport = transport
		return client, func() { _ = transport.Close() }
	}
	protocols := new(http.Protocols)
	protocols.SetHTTP1(version != "2")
	// The default preserves the HTTP/1.1 transport used by existing monitors.
	protocols.SetHTTP2(version == "2")
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment, DisableKeepAlives: true, TLSClientConfig: config, Protocols: protocols}
	if route := outbound(ctx); route != nil {
		transport.Proxy = nil
		transport.DialContext = route.dial
	}
	client.Transport = transport
	return client, transport.CloseIdleConnections
}

var certificatePin = regexp.MustCompile("^[a-fA-F0-9]{64}$")
var alpnID = regexp.MustCompile("^[!-~]{1,255}$")

// Reject unsupported options instead of recording a successful automatic fallback.
func validateProtocolSelection(kind, target string, o Object) error {
	invalid := failure("options_json_invalid", 400)
	advanced := false
	if raw, ok := o["httpVersion"]; ok {
		value, valid := raw.(string)
		if kind != "http" || !valid || (value != "1.1" && value != "2" && value != "3") {
			return invalid
		}
		if value != "1.1" && !strings.HasPrefix(strings.ToLower(target), "https://") {
			return failure("target_invalid", 400)
		}
		advanced = true
	}
	for _, key := range []string{"tlsVersion", "alpn", "tlsFingerprint"} {
		if kind == "quic" && key == "alpn" {
			continue
		}
		if _, ok := o[key]; !ok {
			continue
		}
		advanced = true
		value := str(o, key)
		if kind != "tls" || key == "tlsVersion" && value != "1.2" && value != "1.3" || key == "alpn" && !alpnID.MatchString(value) || key == "tlsFingerprint" && !certificatePin.MatchString(value) {
			return invalid
		}
	}
	opts := object(o["dns"])
	if opts != nil {
		for _, key := range []string{"transport", "exact", "requireAD", "compareResolver", "expectedSet"} {
			if _, ok := opts[key]; ok {
				if kind != "dns" {
					return failure("dns_options_invalid", 400)
				}
				advanced = true
			}
		}
	}
	if advanced && (str(object(o["check_source"]), "type") == "agent" || o["check_sources"] != nil) {
		return failure("agent_probe_capability_required", 400)
	}
	return nil
}

func validResolver(address, transport string) bool {
	if address == "" {
		return transport == ""
	}
	if strings.HasPrefix(address, "https://") {
		u, err := url.Parse(address)
		return (transport == "" || transport == "doh") && err == nil && u.Hostname() != "" && u.User == nil && u.Fragment == ""
	}
	host, port, err := net.SplitHostPort(address)
	n, e := strconv.Atoi(port)
	return err == nil && e == nil && n > 0 && n <= 65535 && validProbeHost(host) && contains([]string{"", "udp", "tcp", "dot", "doq"}, transport)
}

func validateDNSSelection(opts Object) error {
	invalid := failure("dns_options_invalid", 400)
	for _, k := range []string{"resolver", "transport", "compareResolver"} {
		if raw, ok := opts[k]; ok {
			if _, ok := raw.(string); !ok {
				return invalid
			}
		}
	}
	for _, k := range []string{"exact", "requireAD"} {
		if raw, ok := opts[k]; ok {
			if _, ok := raw.(bool); !ok {
				return invalid
			}
		}
	}
	resolver, transport := str(opts, "resolver"), str(opts, "transport")
	if !validResolver(resolver, transport) || boolean(opts["requireAD"]) && !encryptedDNS(transport) {
		return invalid
	}
	if other := str(opts, "compareResolver"); other != "" {
		if other == resolver || !validResolver(other, transport) {
			return invalid
		}
	}
	if raw, ok := opts["expectedSet"]; ok {
		entries, ok := raw.([]any)
		if !ok || len(entries) == 0 || len(entries) > 64 {
			return invalid
		}
		for _, e := range entries {
			s, valid := e.(string)
			if !valid || strings.TrimSpace(s) == "" || len(s) > 4096 {
				return invalid
			}
			if err := validateDNSExpected(str(opts, "recordType"), s); err != nil {
				return err
			}
		}
	}
	return nil
}

func encryptedDNS(transport string) bool {
	return transport == "doh" || transport == "dot" || transport == "doq"
}

func canonicalRR(kind, value string) string {
	switch kind {
	case "CNAME", "NS", "MX":
		return strings.ToLower(strings.TrimSuffix(value, "."))
	case "A", "AAAA":
		if ip := net.ParseIP(value); ip != nil {
			return ip.String()
		}
	}
	return value
}
func sameRRSet(kind string, a, b []string) bool {
	normalize := func(values []string) []string {
		keys := make([]string, 0, len(values))
		for _, v := range values {
			keys = append(keys, canonicalRR(kind, v))
		}
		slices.Sort(keys)
		return slices.Compact(keys)
	}
	return slices.Equal(normalize(a), normalize(b))
}

func exchangeDNS(ctx context.Context, resolver, transport string, query *dns.Msg, cfg *tls.Config) (*dns.Msg, error) {
	client := &dns.Client{Net: "udp", Timeout: 5 * time.Second}
	switch transport {
	case "tcp":
		client.Net = "tcp"
	case "dot", "doq":
		host, _, err := net.SplitHostPort(resolver)
		if err != nil {
			return nil, err
		}
		cfg = cfg.Clone()
		cfg.ServerName = host
		if transport == "doq" {
			return exchangeDoQ(ctx, resolver, query, cfg)
		}
		client.Net = "tcp-tls"
		client.TLSConfig = cfg
	}
	exchange := func() (*dns.Msg, error) {
		if outbound(ctx) == nil {
			answer, _, err := client.ExchangeContext(ctx, query, resolver)
			return answer, err
		}
		network := strings.TrimSuffix(client.Net, "-tls")
		conn, closeConn, err := dialProbeSocket(ctx, network, resolver)
		if err != nil {
			return nil, err
		}
		defer closeConn()
		if client.TLSConfig != nil {
			secure := tls.Client(conn, client.TLSConfig)
			if err := secure.HandshakeContext(ctx); err != nil {
				return nil, err
			}
			conn = secure
		}
		answer, _, err := client.ExchangeWithConnContext(ctx, query, &dns.Conn{Conn: conn})
		return answer, err
	}
	answer, err := exchange()
	if err == nil && answer.Truncated && transport == "" {
		client.Net = "tcp"
		answer, err = exchange()
	}
	if err != nil {
		return nil, err
	}
	return answer, validateDNSReply(query, answer)
}

func validateDNSReply(query, answer *dns.Msg) error {
	if answer.Truncated {
		return fmt.Errorf("truncated DNS response")
	}
	if answer.Id != query.Id || !answer.Response || answer.Opcode != query.Opcode || len(answer.Question) != 1 {
		return fmt.Errorf("invalid DNS response")
	}
	q, a := query.Question[0], answer.Question[0]
	if !strings.EqualFold(q.Name, a.Name) || q.Qtype != a.Qtype || q.Qclass != a.Qclass {
		return fmt.Errorf("DNS response question mismatch")
	}
	return nil
}

func exchangeDoH(ctx context.Context, transport http.RoundTripper, resolver string, query *dns.Msg) (*dns.Msg, error) {
	query.Id = 0
	wire, err := query.Pack()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, resolver, bytes.NewReader(wire))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/dns-message")
	req.Header.Set("Accept", "application/dns-message")
	// Check the configured resolver itself; a redirect is not a DNS reply.
	response, err := transport.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("DNS resolver returned HTTP %d", response.StatusCode)
	}
	if !strings.EqualFold(strings.TrimSpace(strings.SplitN(response.Header.Get("Content-Type"), ";", 2)[0]), "application/dns-message") {
		return nil, fmt.Errorf("invalid DoH response content type")
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 65536))
	if err != nil {
		return nil, err
	}
	if len(body) > 65535 {
		return nil, fmt.Errorf("DoH response is too large")
	}
	answer := new(dns.Msg)
	if err = answer.Unpack(body); err != nil {
		return nil, err
	}
	return answer, validateDNSReply(query, answer)
}

// Follow only IN-class aliases rooted at the question. Unrelated records
// cannot satisfy a transport check or a record set assertion.
func dnsAnswerOwners(query, answer *dns.Msg) map[string]bool {
	question := query.Question[0]
	owner := strings.ToLower(question.Name)
	owners := map[string]bool{owner: true}
	if question.Qtype == dns.TypeCNAME {
		return owners
	}
	aliases := map[string]string{}
	for _, rr := range answer.Answer {
		if alias, ok := rr.(*dns.CNAME); ok && alias.Hdr.Class == question.Qclass {
			aliases[strings.ToLower(alias.Hdr.Name)] = strings.ToLower(alias.Target)
		}
	}
	for next := aliases[owner]; next != "" && !owners[next]; next = aliases[next] {
		owners[next] = true
	}
	return owners
}

// RFC 9250: one length-prefixed query per bidirectional stream, DNS ID zero.
func exchangeDoQ(ctx context.Context, resolver string, query *dns.Msg, cfg *tls.Config) (*dns.Msg, error) {
	cfg.NextProtos = []string{"doq"}
	conn, err := dialProbeQUIC(ctx, resolver, cfg, nil)
	if err != nil {
		return nil, err
	}
	defer conn.CloseWithError(0, "")
	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	if end, ok := ctx.Deadline(); ok {
		if err = stream.SetDeadline(end); err != nil {
			return nil, err
		}
	}
	stop := context.AfterFunc(ctx, func() { stream.CancelRead(3); stream.CancelWrite(3) })
	defer stop()
	query.Id = 0
	wire, err := query.Pack()
	if err != nil {
		return nil, err
	}
	frame := binary.BigEndian.AppendUint16(nil, uint16(len(wire)))
	if _, err = stream.Write(append(frame, wire...)); err != nil {
		return nil, err
	}
	if err = stream.Close(); err != nil {
		return nil, err
	}
	reply, err := io.ReadAll(io.LimitReader(stream, 65538))
	if err != nil {
		return nil, err
	}
	if len(reply) < 14 || int(binary.BigEndian.Uint16(reply)) != len(reply)-2 {
		return nil, fmt.Errorf("invalid DoQ frame")
	}
	answer := new(dns.Msg)
	if err = answer.Unpack(reply[2:]); err != nil {
		return nil, err
	}
	return answer, validateDNSReply(query, answer)
}
