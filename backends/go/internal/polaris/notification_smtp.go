package polaris

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/mail"
	"net/netip"
	"net/smtp"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var smtpHost = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$`)
var smtpLocal = regexp.MustCompile(`^[a-zA-Z0-9_+%-]+(\.[a-zA-Z0-9_+%-]+)*$`)

func smtpAddresses(s string) []string {
	if s == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	for i, p := range parts {
		parts[i] = strings.TrimSpace(p)
	}
	return parts
}
func smtpPort(c Object) string {
	if _, exists := c["port"]; exists {
		return str(c, "port")
	}
	return "465"
}

func smtpMode(c Object) string {
	if _, exists := c["encryption"]; exists {
		return str(c, "encryption")
	}
	return "auto"
}

func smtpImplicit(c Object) bool {
	return smtpMode(c) == "tls" || (smtpMode(c) == "auto" && (smtpPort(c) == "465" || smtpPort(c) == "2465"))
}

func smtpEndpoint(c Object) string {
	target := str(c, "host")
	if smtpPort(c) != "465" {
		target = net.JoinHostPort(target, smtpPort(c))
	}
	if smtpMode(c) != "auto" {
		target = smtpMode(c) + "://" + target
	}
	return target
}

func validSMTPPort(port string) bool {
	n, err := strconv.Atoi(port)
	return err == nil && n > 0 && n <= 65535 && n != 25 && strconv.Itoa(n) == port
}

func validMailConfig(c Object) bool {
	if !validSMTPPort(smtpPort(c)) || !contains([]string{"auto", "tls", "starttls"}, smtpMode(c)) {
		return false
	}
	host := strings.ToLower(str(c, "host"))
	if len(str(c, "username")) > 256 || len(str(c, "password")) > 1024 || len(str(c, "subject")) > 512 || len(str(c, "to"))+len(str(c, "cc")) > 5500 {
		return false
	}
	if _, err := subscriptionURL("https://" + host); err != nil || !strings.ContainsAny(host[strings.LastIndex(host, ".")+1:], "abcdefghijklmnopqrstuvwxyz") {
		return false
	}
	for _, k := range []string{"host", "username", "password", "from", "to", "cc", "subject"} {
		if strings.IndexFunc(str(c, k), func(r rune) bool { return r < 32 || r == 127 }) >= 0 {
			return false
		}
	}
	if !smtpHost.MatchString(str(c, "host")) || len(str(c, "host")) > 253 || str(c, "username") == "" || str(c, "password") == "" || str(c, "to") == "" {
		return false
	}
	recipients := append(smtpAddresses(str(c, "to")), smtpAddresses(str(c, "cc"))...)
	if len(recipients) > 20 {
		return false
	}
	for _, a := range append(recipients, str(c, "from")) {
		local, domain, _ := strings.Cut(a, "@")
		if len(a) > 254 || len(local) > 64 || !smtpLocal.MatchString(local) || !smtpHost.MatchString(domain) {
			return false
		}
		if _, err := mail.ParseAddress(a); err != nil {
			return false
		}
	}
	return true
}

func mailBody(c Object, title, body string) string {
	if len(title) > 720 {
		title = string([]rune(title)[:180])
	}
	if template := str(c, "subject"); template != "" {
		title = strings.ReplaceAll(template, "{{title}}", title)
	}
	title = strings.NewReplacer("\r", " ", "\n", " ").Replace(title)
	if len([]rune(title)) > 180 {
		title = string([]rune(title)[:180])
	}
	head := fmt.Sprintf("Date: %s\r\nFrom: %s\r\nTo: %s\r\n", time.Now().Format(time.RFC1123Z), str(c, "from"), strings.Join(smtpAddresses(str(c, "to")), ",\r\n "))
	if cc := str(c, "cc"); cc != "" {
		head += "Cc: " + strings.Join(smtpAddresses(cc), ",\r\n ") + "\r\n"
	}
	head += "Subject: " + mime.BEncoding.Encode("utf-8", title) + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
	data := base64.StdEncoding.EncodeToString([]byte(body))
	var b strings.Builder
	b.WriteString(head)
	for len(data) > 76 {
		b.WriteString(data[:76] + "\r\n")
		data = data[76:]
	}
	return b.String() + data + "\r\n"
}

// Require TLS before authentication. Never persist raw server replies in delivery history.
func deliverSMTP(ctx context.Context, c Object, title, body string) error {
	if !validMailConfig(c) {
		return errors.New("smtp_invalid")
	}
	host := str(c, "host")
	port := smtpPort(c)
	implicit := smtpImplicit(c)
	tlsConfig := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	if !smtpAllowed(host, port) {
		return errors.New("smtp_host_not_allowed")
	}
	// Validate every answer and dial the checked IP while retaining the TLS hostname.
	// 检查所有地址后直接连接已验证的 IP，TLS 仍校验主机名。
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || !smtpPublicAddresses(ips) {
		return errors.New("smtp_destination_unavailable")
	}
	var conn net.Conn
	for _, ip := range ips {
		conn, err = outbound(ctx).dialPinned(ctx, "tcp", net.JoinHostPort(ip.String(), port), host)
		if err == nil && implicit {
			secure := tls.Client(conn, tlsConfig)
			err = secure.HandshakeContext(ctx)
			if err != nil {
				_ = conn.Close()
			} else {
				conn = secure
			}
		}
		if err == nil || ctx.Err() != nil {
			break
		}
	}
	if err != nil {
		return errors.New("smtp_connect_failed")
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	if t, ok := ctx.Deadline(); ok {
		conn.SetDeadline(t)
	}
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return errors.New("smtp_greeting_failed")
	}
	defer client.Close()
	if !implicit {
		if ok, _ := client.Extension("STARTTLS"); !ok || client.StartTLS(tlsConfig) != nil {
			return errors.New("smtp_tls_required")
		}
	}
	return smtpSubmit(client, c, title, body)
}

// LOGIN is only used over verified TLS when PLAIN is unavailable.
// 仅在已验证的 TLS 连接上且不支持 PLAIN 时使用 LOGIN。
type smtpLogin struct {
	host, user, password string
	step                 int
}

func (a *smtpLogin) Start(server *smtp.ServerInfo) (string, []byte, error) {
	if !server.TLS || server.Name != a.host {
		return "", nil, errors.New("smtp_tls_required")
	}
	return "LOGIN", nil, nil
}

func (a *smtpLogin) Next(_ []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	a.step++
	switch a.step {
	case 1:
		return []byte(a.user), nil
	case 2:
		return []byte(a.password), nil
	default:
		return nil, errors.New("smtp_auth_failed")
	}
}

func smtpSubmit(client *smtp.Client, c Object, title, body string) error {
	_, mechanisms := client.Extension("AUTH")
	host, user, password := str(c, "host"), str(c, "username"), str(c, "password")
	var auth smtp.Auth
	for _, m := range strings.Fields(strings.ToUpper(mechanisms)) {
		if m == "PLAIN" {
			auth = smtp.PlainAuth("", user, password, host)
			break
		}
		if m == "LOGIN" {
			auth = &smtpLogin{host: host, user: user, password: password}
		}
	}
	if auth == nil || client.Auth(auth) != nil {
		return errors.New("smtp_auth_failed")
	}
	if client.Mail(str(c, "from")) != nil {
		return errors.New("smtp_sender_failed")
	}
	for _, a := range append(smtpAddresses(str(c, "to")), smtpAddresses(str(c, "cc"))...) {
		if client.Rcpt(a) != nil {
			return errors.New("smtp_recipient_failed")
		}
	}
	w, err := client.Data()
	if err != nil {
		return errors.New("smtp_data_failed")
	}
	if _, err = w.Write([]byte(mailBody(c, title, body))); err != nil || w.Close() != nil {
		return errors.New("smtp_delivery_failed")
	}
	_ = client.Quit()
	return nil
}

func smtpPublicAddresses(ips []netip.Addr) bool {
	for _, ip := range ips {
		if !publicSubscriptionIP(ip) {
			return false
		}
	}
	return len(ips) > 0
}
