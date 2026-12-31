package polaris

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
)

// Only the operator configures the HTTPS destination. The panel can select a
// local client, never an arbitrary forwarding target, request body or headers.
func validProxyHealthURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.User == nil && u.Host == u.Hostname() &&
		validRegistration(strings.ToLower(u.Hostname())) && !strings.ContainsAny(raw, "?#")
}

func localHealthClient(target string) bool {
	addr, err := netip.ParseAddrPort(target)
	return err == nil && addr.Port() > 0 && (addr.Addr().String() == "127.0.0.1" || addr.Addr().String() == "::1")
}

func proxyHealthCheck(ctx context.Context, kind, target, endpoint string, roots *x509.CertPool) (string, error) {
	if !validProxyHealthURL(endpoint) || !localHealthClient(target) {
		return "", errors.New("local proxy health check unavailable")
	}
	scheme := "socks5"
	if kind == "http_proxy" {
		scheme = "http"
	} else if kind != "socks5" {
		return "", errors.New("unsupported proxy client")
	}
	tr := &http.Transport{
		Proxy:             http.ProxyURL(&url.URL{Scheme: scheme, Host: target}),
		TLSClientConfig:   &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots},
		DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 16 << 10,
	}
	defer tr.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", errors.New("invalid proxy health endpoint")
	}
	req.Header.Set("Cache-Control", "no-store")
	// RoundTrip issues exactly one request and never follows a redirect.
	res, err := tr.RoundTrip(req)
	if err != nil {
		return "", errors.New("proxy HTTPS check failed")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", errors.New("proxy health endpoint did not return HTTP 200")
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, 65))
	if err != nil || len(data) > 64 || strings.TrimSpace(string(data)) != "polaris-ok" {
		return "", errors.New("proxy health response mismatch")
	}
	return "HTTPS via local client · HTTP 200 · polaris-ok", nil
}
