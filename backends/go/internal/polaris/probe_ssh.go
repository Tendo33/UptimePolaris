package polaris

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/crypto/ssh"
	"golang.org/x/net/idna"
)

const sshFingerprintOption = "host_key_fingerprint"

var (
	sshTargetPattern       = regexp.MustCompile(`(?i)^(?:\[([0-9a-f:.]+)\]|([^:\[\]\s]+))(?::([0-9]{1,5}))?$`)
	sshFingerprintPattern  = regexp.MustCompile(`^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$`)
	sshVerified            = errors.New("SSH host key verified; stop before authentication")
	sshFingerprintMismatch = errors.New("SSH host key fingerprint mismatch")
)

func sshAddress(target string) (string, bool) {
	match := sshTargetPattern.FindStringSubmatch(strings.TrimSpace(target))
	if match == nil {
		return "", false
	}
	host := match[2]
	if match[1] != "" {
		host = match[1]
		if !strings.Contains(host, ":") {
			return "", false
		}
	}
	if !validProbeHost(host) {
		return "", false
	}
	port := 22
	if match[3] != "" {
		port, _ = strconv.Atoi(match[3])
		if port < 1 || port > 65535 {
			return "", false
		}
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), true
}

var sshDNSLabel = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`)
var sshDottedDecimal = regexp.MustCompile(`^\d+(?:\.\d+){3}$`)

func validProbeHost(host string) bool {
	if strings.Contains(host, ":") {
		ip, err := netip.ParseAddr(host)
		return err == nil && ip.Is6() && ip.Zone() == ""
	}
	host = strings.TrimSuffix(host, ".")
	if sshDottedDecimal.MatchString(host) {
		ip, err := netip.ParseAddr(host)
		return err == nil && ip.Is4()
	}
	if len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) > 63 || !sshDNSLabel.MatchString(label) {
			return false
		}
		if strings.HasPrefix(strings.ToLower(label), "xn--") {
			decoded, err := idna.Punycode.ToUnicode(strings.ToLower(label))
			if err != nil || strings.IndexFunc(decoded, func(r rune) bool { return r > 127 }) < 0 ||
				strings.ContainsAny(decoded, "\x7f") || strings.IndexFunc(decoded, func(r rune) bool { return r < 32 || r >= 128 && r <= 159 }) >= 0 {
				return false
			}
		}
	}
	return true
}

func sshFingerprint(o Object) (string, bool) {
	raw, exists := o[sshFingerprintOption]
	if !exists {
		return "", true
	}
	pin, ok := raw.(string)
	return pin, ok && sshFingerprintPattern.MatchString(pin)
}

func validSSHOptions(o Object) bool {
	if _, ok := sshFingerprint(o); !ok {
		return false
	}
	return knownFields(o, append([]string{sshFingerprintOption, "outboundProxy", "check_source", "check_sources", "check_consensus", "notificationChannelIds", "notificationEnabled"}, monitorAlertOptionFields...))
}

func probeSSH(ctx context.Context, target string, o Object) error {
	address, validTarget := sshAddress(target)
	pin, validPin := sshFingerprint(o)
	if !validTarget || !validPin {
		return errors.New("Invalid SSH configuration")
	}
	conn, closeConn, err := dialProbeSocket(ctx, "tcp", address)
	if err == nil {
		defer closeConn()
		// x/crypto/ssh checks the exchange signature before this callback.
		// Returning our sentinel stops NewClientConn before it requests user auth.
		client, _, _, handshakeErr := ssh.NewClientConn(conn, address, &ssh.ClientConfig{
			Config: ssh.Config{
				KeyExchanges: []string{ssh.KeyExchangeCurve25519},
				Ciphers:      []string{ssh.CipherAES128CTR, ssh.CipherAES256CTR},
				MACs:         []string{ssh.HMACSHA256, ssh.HMACSHA512},
			},
			ClientVersion:     "SSH-2.0-UptimePolaris",
			HostKeyAlgorithms: []string{ssh.KeyAlgoED25519},
			HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
				if pin != "" && ssh.FingerprintSHA256(key) != pin {
					return sshFingerprintMismatch
				}
				return sshVerified
			},
		})
		if client != nil {
			_ = client.Close()
		}
		err = handshakeErr
	}
	switch {
	case errors.Is(err, sshVerified):
		return nil
	case errors.Is(err, sshFingerprintMismatch):
		return sshFingerprintMismatch
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return errors.New("SSH handshake timed out")
	default:
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return errors.New("SSH handshake timed out")
		}
		return errors.New("SSH connection or key exchange failed")
	}
}
