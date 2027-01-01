package polaris

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"

	"github.com/quic-go/quic-go"
)

// RFC 1928 CONNECT and UDP ASSOCIATE share the same method selection and
// optional RFC 1929 authentication. The target name is resolved by the proxy.
// 两种关联方式共用协商与认证，未固定 IP 的目的地址交给代理解析。
func socksTunnel(ctx context.Context, control net.Conn, user *url.Userinfo, network, target string) (net.Conn, error) {
	method := byte(0)
	if user != nil {
		method = 2
	}
	if err := socksExchange(control, []byte{5, 1, method}, [2]byte{5, method}); err != nil {
		return nil, err
	}
	if user != nil {
		pass, _ := user.Password()
		request := append([]byte{1, byte(len(user.Username()))}, user.Username()...)
		request = append(request, byte(len(pass)))
		if err := socksExchange(control, append(request, pass...), [2]byte{1, 0}); err != nil {
			return nil, err
		}
	}
	host, port, _ := net.SplitHostPort(target)
	n, _ := strconv.ParseUint(port, 10, 16)
	destination := socksAddress(host, uint16(n))
	request := append([]byte{5, 1, 0}, destination...)
	if network == "udp" {
		request = []byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0}
	}
	if _, err := control.Write(request); err != nil {
		return nil, err
	}
	var reply [3]byte
	if _, err := io.ReadFull(control, reply[:]); err != nil || reply != [3]byte{5, 0, 0} {
		return nil, errOutbound
	}
	relay, relayPort, err := readSocksAddress(control)
	if err != nil {
		return nil, err
	}
	if network != "udp" {
		return control, nil
	}
	// Never let a relay reply redirect UDP traffic to a third host.
	// UDP 只发给控制连接对应的代理主机。
	peer := control.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
	ip, err := netip.ParseAddr(relay)
	if err != nil || relayPort == 0 || !ip.IsUnspecified() && ip.Unmap() != peer {
		return nil, errOutbound
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "udp", netip.AddrPortFrom(peer, relayPort).String())
	if err != nil {
		return nil, err
	}
	return &socksDatagrams{Conn: conn, control: control, header: append([]byte{0, 0, 0}, destination...), host: host, port: uint16(n)}, nil
}

func socksExchange(conn net.Conn, request []byte, want [2]byte) error {
	if _, err := conn.Write(request); err != nil {
		return err
	}
	var reply [2]byte
	if _, err := io.ReadFull(conn, reply[:]); err != nil || reply != want {
		return errOutbound
	}
	return nil
}

func socksAddress(host string, port uint16) []byte {
	var addr []byte
	if ip, err := netip.ParseAddr(host); err == nil {
		kind := byte(1)
		if ip.Is6() {
			kind = 4
		}
		addr = append([]byte{kind}, ip.AsSlice()...)
	} else {
		addr = append([]byte{3, byte(len(host))}, host...)
	}
	return binary.BigEndian.AppendUint16(addr, port)
}

func readSocksAddress(r io.Reader) (string, uint16, error) {
	var code [1]byte
	if _, err := io.ReadFull(r, code[:]); err != nil {
		return "", 0, err
	}
	kind := code[0]
	var n int
	switch kind {
	case 1:
		n = 4
	case 4:
		n = 16
	case 3:
		if _, err := io.ReadFull(r, code[:]); err != nil || code[0] == 0 {
			return "", 0, errOutbound
		}
		n = int(code[0])
	default:
		return "", 0, errOutbound
	}
	b := make([]byte, n+2)
	if _, err := io.ReadFull(r, b); err != nil {
		return "", 0, err
	}
	host := string(b[:n])
	if kind != 3 {
		host = net.IP(b[:n]).String()
	}
	return host, binary.BigEndian.Uint16(b[n:]), nil
}

// A single destination per association keeps UDP, DNS and QUIC scoped to the probe.
// 每个关联仅服务一个目的地址，控制连接与数据连接一起释放。
type socksDatagrams struct {
	net.Conn
	control net.Conn
	header  []byte
	host    string
	port    uint16
}

func (c *socksDatagrams) SetReadBuffer(n int) error  { return c.Conn.(*net.UDPConn).SetReadBuffer(n) }
func (c *socksDatagrams) SetWriteBuffer(n int) error { return c.Conn.(*net.UDPConn).SetWriteBuffer(n) }
func (c *socksDatagrams) Close() error {
	_ = c.control.Close()
	return c.Conn.Close()
}
func (c *socksDatagrams) Write(p []byte) (int, error) {
	packet := make([]byte, len(c.header)+len(p))
	copy(packet, c.header)
	copy(packet[len(c.header):], p)
	if _, err := c.Conn.Write(packet); err != nil {
		return 0, err
	}
	return len(p), nil
}
func (c *socksDatagrams) Read(p []byte) (int, error) {
	packet := make([]byte, min(len(p)+262, 65535))
	n, err := c.Conn.Read(packet)
	if err != nil {
		return 0, err
	}
	if n < 4 || packet[0] != 0 || packet[1] != 0 || packet[2] != 0 {
		return 0, errOutbound
	}
	reader := bytes.NewReader(packet[3:n])
	host, port, err := readSocksAddress(reader)
	if err != nil || port != c.port {
		return 0, errOutbound
	}
	if ip, e := netip.ParseAddr(c.host); e == nil {
		from, err := netip.ParseAddr(host)
		if err != nil || from.Unmap() != ip.Unmap() {
			return 0, errOutbound
		}
	} else if net.ParseIP(host) == nil && !strings.EqualFold(host, c.host) {
		return 0, errOutbound
	}
	return copy(p, packet[n-reader.Len():n]), nil
}
func (c *socksDatagrams) ReadFrom(p []byte) (int, net.Addr, error) {
	n, err := c.Read(p)
	return n, c.RemoteAddr(), err
}
func (c *socksDatagrams) WriteTo(p []byte, addr net.Addr) (int, error) {
	if addr.String() != c.RemoteAddr().String() {
		return 0, errOutbound
	}
	return c.Write(p)
}

func dialProbeQUIC(ctx context.Context, addr string, cfg *tls.Config, options *quic.Config) (*quic.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if !outbound(ctx).usesProxy(host, port) {
		return quic.DialAddr(ctx, addr, cfg, options)
	}
	conn, err := dialOutbound(ctx, "udp", addr)
	if err != nil {
		return nil, err
	}
	// The packet socket belongs to the caller of quic.Dial, not the QUIC library.
	// quic.Dial 不接管传入的 UDP 套接字。
	q, err := quic.Dial(ctx, conn.(net.PacketConn), conn.RemoteAddr(), cfg, options)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	context.AfterFunc(q.Context(), func() { _ = conn.Close() })
	return q, nil
}
