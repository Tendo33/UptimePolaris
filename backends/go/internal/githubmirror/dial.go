package githubmirror

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"time"
)

var (
	ErrBlockedAddress = errors.New("github_mirror_address_blocked")

	blockedPrefixes = func() []netip.Prefix {
		cidrs := []string{
			"0.0.0.0/8",
			"10.0.0.0/8",
			"100.64.0.0/10",
			"127.0.0.0/8",
			"169.254.0.0/16",
			"172.16.0.0/12",
			"192.0.0.0/24",
			"192.0.2.0/24",
			"192.168.0.0/16",
			"198.18.0.0/15",
			"198.51.100.0/24",
			"203.0.113.0/24",
			"224.0.0.0/4",
			"240.0.0.0/4",
			"::/128",
			"::1/128",
			"fc00::/7",
			"fe80::/10",
			"ff00::/8",
			"2001:db8::/32",
			"2001::/32",
			"2002::/16",
		}
		out := make([]netip.Prefix, 0, len(cidrs))
		for _, cidr := range cidrs {
			out = append(out, netip.MustParsePrefix(cidr))
		}
		return out
	}()
)

// IsPublicIP reports whether ip is a globally routable public IP address.
func IsPublicIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return false
	}
	for _, prefix := range blockedPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

// SafeDialContext resolves hostnames and refuses to connect if any resolved IP is non-public,
// dialing the verified public IP directly to prevent DNS rebinding.
func SafeDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	return DialPublic(ctx, network, addr, dialer.DialContext)
}

// DialPublic passes only checked IP addresses to the selected transport.
// 仅把已校验的公网 IP 交给选定的传输层。
func DialPublic(ctx context.Context, network, addr string, dial func(context.Context, string, string) (net.Conn, error)) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, ErrBlockedAddress
	}
	if ip := net.ParseIP(host); ip != nil {
		if !IsPublicIP(ip) {
			return nil, ErrBlockedAddress
		}
		return dial(ctx, network, net.JoinHostPort(ip.String(), port))
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, ErrBlockedAddress
	}
	for _, ip := range ips {
		if !IsPublicIP(ip) {
			return nil, ErrBlockedAddress
		}
	}
	var lastErr error
	for _, ip := range ips {
		conn, dialErr := dial(ctx, network, net.JoinHostPort(ip.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, ErrBlockedAddress
}

// NewSafeTransport creates an http.Transport pinned to public IP resolution.
func NewSafeTransport() *http.Transport {
	base := http.DefaultTransport.(*http.Transport).Clone()
	base.DialContext = SafeDialContext
	return base
}
