package polaris

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"time"
)

var errOutbound = errors.New("outbound proxy connection failed")
var errProxyUDP = errors.New("UDP requires a SOCKS5 outbound proxy with UDP support")

func dialOutbound(ctx context.Context, network, addr string) (net.Conn, error) {
	return outbound(ctx).dial(ctx, network, addr)
}

func (r *outboundRoute) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	return r.dialPinned(ctx, network, addr, "")
}

func dialPinnedOutbound(ctx context.Context, network, addr, originalHost string) (net.Conn, error) {
	return outbound(ctx).dialPinned(ctx, network, addr, originalHost)
}

// Evaluate no_proxy once against the requested host, but dial only the validated address.
// 只用原始主机名匹配一次直连规则，连接时始终使用已校验的地址。
func (r *outboundRoute) dialPinned(ctx context.Context, network, addr, originalHost string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if originalHost == "" {
		originalHost = host
	}
	if !r.usesProxy(originalHost, port) {
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	if !validProbeHost(host) || !validProxyPort(port) {
		return nil, errOutbound
	}
	if network == "udp" && r.endpoint.Scheme != "socks5" {
		return nil, errProxyUDP
	}
	// A net/http dial context need not have its parent request's deadline.
	// HTTP 拨号可能不带原请求的截止时间，单独限制代理握手。
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	raw, err := (&net.Dialer{}).DialContext(ctx, "tcp", r.endpoint.Host)
	if err != nil {
		return nil, errOutbound
	}
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	end, _ := ctx.Deadline()
	_ = raw.SetDeadline(end)
	var conn net.Conn
	if r.endpoint.Scheme == "socks5" {
		conn, err = socksTunnel(ctx, raw, r.endpoint.User, network, addr)
	} else {
		conn, err = r.connectTunnel(ctx, raw, addr)
	}
	if !stop() || err != nil || raw.SetDeadline(time.Time{}) != nil {
		if conn != nil {
			_ = conn.Close()
		}
		_ = raw.Close()
		// Never propagate upstream replies or errors that may contain credentials.
		return nil, errOutbound
	}
	return conn, nil
}

type bufferedTunnel struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedTunnel) Read(p []byte) (int, error) { return c.reader.Read(p) }

func (r *outboundRoute) connectTunnel(ctx context.Context, conn net.Conn, addr string) (net.Conn, error) {
	endpoint := r.endpoint
	if r.proxyTLS != nil {
		secure := tls.Client(conn, r.proxyTLS)
		if err := secure.HandshakeContext(ctx); err != nil {
			return nil, err
		}
		conn = secure
	}
	req := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: addr}, Host: addr, Header: make(http.Header)}
	if endpoint.User != nil {
		pass, _ := endpoint.User.Password()
		req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(endpoint.User.Username()+":"+pass)))
	}
	if err := req.Write(conn); err != nil {
		return nil, err
	}
	// Preserve bytes sent immediately after CONNECT, e.g. an SSH banner.
	limited := &io.LimitedReader{R: conn, N: 32 << 10}
	reader := bufio.NewReader(limited)
	res, err := http.ReadResponse(reader, req)
	if err != nil || res.StatusCode/100 != 2 {
		return nil, errOutbound
	}
	limited.N = math.MaxInt64
	return &bufferedTunnel{conn, reader}, nil
}

func routedHTTP(ctx context.Context) *http.Client {
	route := outbound(ctx)
	if route == nil {
		return http.DefaultClient
	}
	return &http.Client{Transport: &http.Transport{DialContext: route.dial, DisableKeepAlives: true, ForceAttemptHTTP2: true}}
}

func notificationClient(ctx context.Context) *http.Client {
	return &http.Client{Transport: routedHTTP(ctx).Transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}
