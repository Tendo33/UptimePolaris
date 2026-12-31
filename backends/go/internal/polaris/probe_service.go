package polaris

import (
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/json"
	"errors"
	"net"
	"strings"

	"github.com/quic-go/quic-go"
)

//go:embed server-probes.json
var serverProbeJSON []byte

type serverProbe struct {
	Type          string
	Port, TLSPort int
	Fields        []string
}

var serverProbes, serverProbeTypes = func() (map[string]serverProbe, []string) {
	var rows []serverProbe
	if err := json.Unmarshal(serverProbeJSON, &rows); err != nil {
		panic(err)
	}
	specs := map[string]serverProbe{}
	var kinds []string
	for _, row := range rows {
		specs[row.Type] = row
		kinds = append(kinds, row.Type)
	}
	return specs, kinds
}()

func isServerProbe(kind string) bool { _, ok := serverProbes[kind]; return ok }

func serverOptionsError(kind string, o Object) string {
	if _, ok := o["serverName"]; ok && kind != "ftps" && kind != "quic" && o["tls"] != true {
		return "middleware_server_name_invalid"
	}
	switch kind {
	case "quic":
		if _, ok := o["alpn"]; ok && !alpnID.MatchString(str(o, "alpn")) {
			return "options_json_invalid"
		}
	case "ntp":
		if v, exists := o["maxOffsetMs"]; exists && (!validNumber(v) || number(v) <= 0 || number(v) > 86400000) {
			return "options_json_invalid"
		}
	case "sftp":
		if pin, valid := sshFingerprint(o); !valid || pin == "" || strings.TrimSpace(str(o, "username")) == "" || str(o, "password") == "" {
			return "middleware_credentials_invalid"
		}
	case "snmp":
		if secret := str(o, "password"); secret == "" || len(secret) > 255 {
			return "middleware_credentials_invalid"
		}
	}
	return ""
}

func probeServerService(ctx context.Context, kind, target string, o Object) (string, error) {
	return probeServiceWithTrust(ctx, kind, target, o, nil)
}
func probeServiceWithTrust(ctx context.Context, kind, target string, o Object, roots *x509.CertPool) (string, error) {
	host, _, err := net.SplitHostPort(target)
	if err != nil {
		return "", err
	}
	config := &tls.Config{RootCAs: roots, ServerName: cmp.Or(str(o, "serverName"), host), MinVersion: tls.VersionTLS12}
	switch kind {
	case "quic":
		return probeQUIC(ctx, target, cmp.Or(str(o, "alpn"), "h3"), config)
	case "ntp", "stun", "snmp":
		return probeDatagram(ctx, kind, target, o)
	}
	conn, closeConn, err := dialProbeSocket(ctx, "tcp", target)
	if err != nil {
		return "", err
	}
	defer closeConn()
	if kind == "ftps" || o["tls"] == true {
		secure := tls.Client(conn, config)
		if err := secure.HandshakeContext(ctx); err != nil {
			return "", err
		}
		conn = secure
	}
	return probeStream(conn, kind, target, o)
}

func probeQUIC(ctx context.Context, target, protocol string, config *tls.Config) (string, error) {
	cfg := config.Clone()
	cfg.NextProtos = []string{protocol}
	cfg.MinVersion = tls.VersionTLS13
	conn, err := quic.DialAddr(ctx, target, cfg, nil)
	if err != nil {
		return "", err
	}
	defer conn.CloseWithError(0, "")
	state := conn.ConnectionState()
	if !state.TLS.HandshakeComplete || state.TLS.NegotiatedProtocol != protocol {
		return "", errors.New("QUIC handshake incomplete")
	}
	return "QUIC " + state.Version.String() + " · TLS 1.3 · " + protocol, nil
}
