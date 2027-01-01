package polaris

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Credentials stay in the operator's file. Only profile IDs enter application data.
// 凭据只从运维文件读取，业务数据只保存配置名。
type outboundConfig struct {
	defaultName string
	profiles    map[string]*outboundRoute
}

type outboundRoute struct {
	name     string
	endpoint *url.URL
	proxyTLS *tls.Config
	bypass   []bypassRule
}

type bypassRule struct {
	host, port string
	network    netip.Prefix
}

var outboundName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)

func readOutboundConfig(path string) (outboundConfig, error) {
	var config outboundConfig
	data, err := os.ReadFile(path)
	if err != nil {
		return config, errors.New("cannot read outbound-proxy-file")
	}
	var input struct {
		Default string            `json:"default"`
		Proxies map[string]string `json:"proxies"`
		NoProxy []string          `json:"no_proxy"`
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || d.Decode(new(any)) != io.EOF || len(input.Proxies) == 0 {
		return config, errors.New("invalid outbound-proxy-file: expected default, proxies and optional no_proxy")
	}
	var rules []bypassRule
	for _, raw := range input.NoProxy {
		rule, ok := parseBypass(raw)
		if !ok {
			return config, errors.New("invalid outbound no_proxy entry")
		}
		rules = append(rules, rule)
	}
	config.profiles = make(map[string]*outboundRoute)
	for name, raw := range input.Proxies {
		endpoint, ok := proxyEndpoint(raw)
		if !outboundName.MatchString(name) || name == "direct" || !ok {
			return outboundConfig{}, errors.New("invalid outbound proxy name or URL")
		}
		profile := &outboundRoute{name: name, endpoint: endpoint, bypass: rules}
		if endpoint.Scheme == "https" {
			profile.proxyTLS = &tls.Config{ServerName: endpoint.Hostname(), MinVersion: tls.VersionTLS12}
		}
		config.profiles[name] = profile
	}
	if input.Default != "direct" && config.profiles[input.Default] == nil {
		return outboundConfig{}, errors.New("outbound default must be direct or a configured proxy name")
	}
	config.defaultName = input.Default
	return config, nil
}

func proxyEndpoint(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	if err != nil || !contains([]string{"http", "https", "socks5"}, u.Scheme) || !validProbeHost(u.Hostname()) || (u.EscapedPath() != "" && u.EscapedPath() != "/") || strings.ContainsAny(raw, "?#") {
		return nil, false
	}
	if !validProxyPort(u.Port()) {
		return nil, false
	}
	if u.User != nil {
		user := u.User.Username()
		pass, ok := u.User.Password()
		if !ok || user == "" || pass == "" || len(user) > 255 || len(pass) > 255 || strings.Contains(user, ":") || strings.ContainsAny(user+pass, "\r\n\x00") {
			return nil, false
		}
	}
	return u, true
}

func validProxyPort(port string) bool {
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0
}

func parseBypass(raw string) (bypassRule, bool) {
	if p, err := netip.ParsePrefix(raw); err == nil {
		return bypassRule{network: p}, true
	}
	host, port, err := net.SplitHostPort(raw)
	if err != nil {
		host, port = raw, ""
	} else if !validProxyPort(port) {
		return bypassRule{}, false
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if ip, err := netip.ParseAddr(host); err == nil && ip.Zone() == "" {
		ip = ip.Unmap()
		return bypassRule{network: netip.PrefixFrom(ip, ip.BitLen()), port: port}, true
	}
	host = strings.TrimPrefix(host, "*.")
	host = strings.TrimPrefix(host, ".")
	return bypassRule{host: host, port: port}, validProbeHost(host)
}

// Match the requested hostname, not an IP obtained by resolving it for no_proxy.
// 不为绕过列表额外解析域名；需要校验目标 IP 的调用仍会在拨号前单独校验。
func (r *outboundRoute) usesProxy(host, port string) bool {
	if r == nil || r.endpoint == nil {
		return false
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	ip, _ := netip.ParseAddr(host)
	for _, rule := range r.bypass {
		if rule.port != "" && rule.port != port {
			continue
		}
		if rule.network.IsValid() {
			if rule.network.Contains(ip.Unmap()) {
				return false
			}
		} else if host == rule.host || strings.HasSuffix(host, "."+rule.host) {
			return false
		}
	}
	return true
}

var directOutbound = &outboundRoute{name: "direct"}

func (c outboundConfig) global() *outboundRoute {
	if c.defaultName == "direct" {
		return directOutbound
	}
	// An unconfigured instance retains its original transport settings.
	// 未加载策略的实例沿用原有传输设置。
	return c.profiles[c.defaultName]
}

func (c outboundConfig) selectRoute(o Object, key string) (*outboundRoute, error) {
	raw, exists := o[key]
	if !exists || raw == "" {
		return c.global(), nil
	}
	name, _ := raw.(string)
	if name == "direct" {
		return directOutbound, nil
	}
	if r := c.profiles[name]; r != nil {
		return r, nil
	}
	return nil, failure("outbound_proxy_invalid", 400)
}

func (c outboundConfig) validateMonitor(m, o Object) error {
	kind := str(m, "type")
	_, explicit := o["outboundProxy"]
	if kind == "push" || kind == "agent" || o["proxyHealth"] == true || str(object(o["check_source"]), "type") == "agent" {
		if explicit {
			return failure("outbound_proxy_unsupported", 400)
		}
		return nil
	}
	if nodes, multi := o["check_sources"]; multi {
		if explicit {
			return failure("outbound_proxy_unsupported", 400)
		}
		local := false
		for _, node := range array(nodes) {
			if str(object(node), "type") == "server" {
				local = true
				break
			}
		}
		if !local {
			return nil
		}
	}
	r, err := c.selectRoute(o, "outboundProxy")
	if err != nil || r == nil || r.endpoint == nil {
		return err
	}
	host, addr := targetHost(m)
	_, port, _ := net.SplitHostPort(addr)
	if kind == "icmp" && r.usesProxy(host, "") {
		return failure("outbound_proxy_unsupported", 400)
	}
	if (contains([]string{"udp", "quic", "ntp", "stun", "snmp"}, kind) || str(o, "httpVersion") == "3") && r.usesProxy(host, port) && r.endpoint.Scheme != "socks5" {
		return failure("outbound_proxy_udp_required", 400)
	}
	if kind == "dns" || boolean(m["check_dns"]) {
		opts := object(o["dns"])
		if str(opts, "resolver") == "" && r.usesProxy(host, "") {
			return failure("outbound_proxy_resolver_required", 400)
		}
		if contains([]string{"", "udp", "doq"}, str(opts, "transport")) && r.endpoint.Scheme != "socks5" {
			for _, key := range []string{"resolver", "compareResolver"} {
				h, p, e := net.SplitHostPort(str(opts, key))
				if e == nil && r.usesProxy(h, p) {
					return failure("outbound_proxy_udp_required", 400)
				}
			}
		}
	}
	return nil
}

func (a *App) outboundProxies(w http.ResponseWriter, _ *http.Request) error {
	names := make([]string, 0, len(a.outbound.profiles))
	for name := range a.outbound.profiles {
		names = append(names, name)
	}
	sort.Strings(names)
	profiles := make([]Object, 0, len(names))
	for _, name := range names {
		profiles = append(profiles, Object{"name": name, "protocol": a.outbound.profiles[name].endpoint.Scheme})
	}
	w.Header().Set("Cache-Control", "private, no-store")
	respond(w, 200, Object{"default": a.outbound.defaultName, "proxies": profiles})
	return nil
}

type outboundKey struct{}

func withOutbound(ctx context.Context, r *outboundRoute) context.Context {
	if r == nil {
		return ctx
	}
	return context.WithValue(ctx, outboundKey{}, r)
}

func outbound(ctx context.Context) *outboundRoute {
	r, _ := ctx.Value(outboundKey{}).(*outboundRoute)
	return r
}
