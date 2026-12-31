package polaris

import (
	"bufio"
	"encoding/base64"
	"fmt"
	"net"
	"net/netip"
	"net/smtp"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func smtpFixture() Object {
	return Object{"host": "smtp.example.org", "from": "sender@example.org", "to": "a@example.org, b@example.org", "cc": "c@example.org", "username": "user", "password": "test-only", "subject": "[Alert] {{title}}"}
}
func TestSMTPValidation(t *testing.T) {
	if !validMailConfig(smtpFixture()) {
		t.Fatal("valid fixture")
	}
	for k, v := range map[string]string{"subject": "x\r\nBcc: bad@example.org", "to": "a@example.org,", "from": "Display <a@example.org>", "cc": "bad", "password": "", "host": "https://mail.example.org", "username": "a\x00b"} {
		c := smtpFixture()
		c[k] = v
		if validMailConfig(c) {
			t.Fatal(k)
		}
	}
}
func TestSMTPSubmit(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	a.SetDeadline(time.Now().Add(3 * time.Second))
	done := make(chan string, 1)
	go func() {
		defer b.Close()
		fmt.Fprint(b, "220 fixture\r\n")
		scanner := bufio.NewScanner(b)
		var lines []string
		data := false
		for scanner.Scan() {
			line := scanner.Text()
			lines = append(lines, line)
			if data && line != "." {
				continue
			}
			switch {
			case strings.HasPrefix(line, "EHLO"):
				fmt.Fprint(b, "250-fixture\r\n250 AUTH PLAIN\r\n")
			case strings.HasPrefix(line, "AUTH PLAIN "):
				fmt.Fprint(b, "235 ok\r\n")
			case line == "DATA":
				data = true
				fmt.Fprint(b, "354 continue\r\n")
			case line == "QUIT":
				fmt.Fprint(b, "221 bye\r\n")
				done <- strings.Join(lines, "\n")
				return
			default:
				data = false
				fmt.Fprint(b, "250 ok\r\n")
			}
		}
	}()
	client, err := smtp.NewClient(a, "localhost")
	if err != nil {
		t.Fatal(err)
	}
	c := smtpFixture()
	c["host"] = "localhost"
	if err := smtpSubmit(client, c, "警告", "復旧しました"); err != nil {
		t.Fatal(err)
	}
	transcript := <-done
	if strings.Count(transcript, "RCPT TO:") != 3 || !strings.Contains(transcript, base64.StdEncoding.EncodeToString([]byte("復旧しました"))) || !strings.Contains(transcript, "Cc: c@example.org") {
		t.Fatal("incorrect SMTP envelope or MIME")
	}
}

func TestSMTPSecretLifecycle(t *testing.T) {
	t.Setenv("SMTP_ALLOWED_HOSTS", "")
	s := newTestServer(t)
	code, ch := s.request(t, "POST", "/api/notifications", Object{"name": "smtp", "type": "smtp", "config": smtpFixture()}, true)
	expectStatus(t, code, 201, ch)
	id := str(ch, "id")
	saved, err := s.app.store.get(t.Context(), "notification", id)
	if err != nil || strings.Contains(encode(saved), "test-only") {
		t.Fatal("unsafe stored credential")
	}
	material, err := s.app.aiKey(t.Context(), false)
	if err != nil || len(material) != 32 {
		t.Fatal("missing shared key")
	}
	cfg := object(saved["config"])
	if pass, err := openSMTP(id, cfg, material); err != nil || pass != "test-only" {
		t.Fatal("round trip")
	}
	if _, err := openSMTP("other", cfg, material); err == nil {
		t.Fatal("wrong channel")
	}
	code, list := s.request(t, "GET", "/api/notifications", nil, true)
	if code != 200 || strings.Contains(encode(list), "test-only") || strings.Contains(encode(list), "password_ciphertext") {
		t.Fatal("credential response")
	}
	edit := smtpFixture()
	delete(edit, "password")
	edit["subject"] = "Status"
	for _, field := range []string{"", "host", "username", "port"} {
		next := clone(edit)
		expected := 200
		if field != "" {
			next[field] = "other.example.org"
			if field == "port" {
				next[field] = "587"
			}
			expected = 400
		}
		code, result := s.request(t, "PUT", "/api/notifications/"+id, Object{"config": next}, true)
		expectStatus(t, code, expected, result)
	}
	if _, err := openSMTP(id, cfg, nil); err == nil {
		t.Fatal("missing key")
	}
	if err := os.Remove(filepath.Join(s.config.DataDir, "ai-credential.key")); err != nil {
		t.Fatal(err)
	}
	code, result := s.request(t, "PUT", "/api/notifications/"+id, Object{"active": 0}, true)
	expectStatus(t, code, 200, result)
	code, result = s.request(t, "PUT", "/api/notifications/"+id, Object{"active": 1}, true)
	expectStatus(t, code, 503, result)
	if _, err := s.app.aiKey(t.Context(), true); err == nil {
		t.Fatal("lost key was replaced")
	}
}
func TestSMTPOptionalAllowlist(t *testing.T) {
	t.Setenv("SMTP_ALLOWED_HOSTS", "")
	if !smtpAllowed("smtp.example.org", "465") {
		t.Fatal("unexpected restriction")
	}
	t.Setenv("SMTP_ALLOWED_HOSTS", "other.example.org, SMTP.EXAMPLE.ORG")
	if !smtpAllowed("smtp.example.org", "465") || smtpAllowed("x.smtp.example.org", "465") {
		t.Fatal("expected exact match")
	}
}
func TestSMTPDestinations(t *testing.T) {
	public := netip.MustParseAddr("1.1.1.1")
	if !smtpPublicAddresses([]netip.Addr{public}) || smtpPublicAddresses(nil) {
		t.Fatal("address policy")
	}
	for _, ip := range []string{"127.0.0.1", "10.0.0.1", "::1", "::ffff:192.168.1.1", "fe80::1", "169.254.1.2", "fc00::1"} {
		if smtpPublicAddresses([]netip.Addr{public, netip.MustParseAddr(ip)}) {
			t.Fatal(ip)
		}
	}
	for k, v := range map[string]string{"host": "127.0.0.1", "username": strings.Repeat("x", 257), "password": strings.Repeat("x", 1025), "subject": strings.Repeat("x", 513)} {
		c := smtpFixture()
		c[k] = v
		if validMailConfig(c) {
			t.Fatal(k)
		}
	}
}

// An unavailable key must not prevent startup or disable other providers.
// 密钥不可用时应仅拒绝 SMTP 配置，不影响启动和其他通知渠道。
func TestSMTPMissingKeyIsIsolated(t *testing.T) {
	cfg := DefaultConfig()
	cfg.DataDir = t.TempDir()
	cfg.FrontendDir = t.TempDir()
	cfg.AdminToken = "fixture-admin-token"
	cfg.SetupKey = "integration-setup-key"
	cfg.AICredentialKeyFile = filepath.Join(cfg.DataDir, "missing.key")
	s := openTestServer(t, cfg)
	status, setup := s.request(t, "POST", "/api/auth/setup", Object{"credential": cfg.SetupKey, "username": "fixture-owner", "password": "fixture-owner-secret"}, false)
	expectStatus(t, status, 200, setup)
	code, result := s.request(t, "POST", "/api/notifications", Object{"name": "mail", "type": "smtp", "config": smtpFixture()}, true)
	expectStatus(t, code, 503, result)
	if result["error"] != "smtp_key_unavailable" {
		t.Fatal(result)
	}
	code, result = s.request(t, "POST", "/api/notifications", Object{"name": "other", "type": "webhook", "config": Object{"url": "https://notify.example.org/hook"}}, true)
	expectStatus(t, code, 201, result)
	id := str(result, "id")
	code, result = s.request(t, "PUT", "/api/notifications/"+id, Object{"name": "updated"}, true)
	expectStatus(t, code, 200, result)
	code, result = s.request(t, "GET", "/api/notifications", nil, true)
	expectStatus(t, code, 200, result)
	if !strings.Contains(encode(result), "updated") || strings.Contains(encode(result), str(smtpFixture(), "password")) || strings.Contains(encode(result), `"type":"smtp"`) {
		t.Fatal("unexpected notification state")
	}
}

func TestSMTPTransportInput(t *testing.T) {
	t.Setenv("SMTP_ALLOWED_HOSTS", "")
	s := newTestServer(t)
	cfg := smtpFixture()
	missing := clone(cfg)
	delete(missing, "password")
	code, result := s.request(t, "POST", "/api/notifications", Object{"type": "smtp", "name": "mail", "config": missing}, true)
	expectStatus(t, code, 400, result)
	if result["error"] != "smtp_password_required" {
		t.Fatal(result)
	}
	cfg["port"] = 587
	cfg["encryption"] = "starttls"
	code, ch := s.request(t, "POST", "/api/notifications", Object{"type": "smtp", "name": "mail", "config": cfg}, true)
	expectStatus(t, code, 201, ch)
	id := str(ch, "id")
	saved, err := s.app.store.get(t.Context(), "notification", id)
	if err != nil || str(object(saved["config"]), "port") != "587" {
		t.Fatal("numeric port was lost")
	}
	for k, v := range (Object{"port": 25, "encryption": false, "cc": 123, "bcc": "extra@example.org", "password_ciphertext": "ignored"}) {
		bad := clone(cfg)
		bad[k] = v
		code, result := s.request(t, "PUT", "/api/notifications/"+id, Object{"config": bad}, true)
		expectStatus(t, code, 400, result)
	}
}

func TestSMTPPortsAndLogin(t *testing.T) {
	t.Setenv("SMTP_ALLOWED_HOSTS", "smtp.example.org,relay.example.org:1465")
	if smtpAllowed("smtp.example.org", "1465") || smtpAllowed("relay.example.org", "1466") || !smtpAllowed("relay.example.org", "1465") {
		t.Fatal("custom endpoint policy")
	}
	for _, tc := range []struct {
		port, mode string
		implicit   bool
	}{{"465", "auto", true}, {"587", "auto", false}, {"1465", "auto", false}, {"587", "tls", true}, {"465", "starttls", false}} {
		if smtpImplicit(Object{"port": tc.port, "encryption": tc.mode}) != tc.implicit {
			t.Fatal(tc)
		}
	}

	for _, port := range []string{"465", "587", "2465", "2525", "2587", "25", "80", "65536"} {
		c := smtpFixture()
		c["port"] = port
		want := port != "25" && port != "65536"
		if validMailConfig(c) != want {
			t.Fatal(port)
		}
	}
	login := &smtpLogin{host: "smtp.example.org", user: "user", password: "test-only"}
	server := &smtp.ServerInfo{Name: login.host}
	if _, _, err := login.Start(server); err == nil {
		t.Fatal("plaintext LOGIN")
	}
	server.TLS = true
	if mech, _, err := login.Start(server); err != nil || mech != "LOGIN" {
		t.Fatal("LOGIN unavailable")
	}
	for _, want := range []string{login.user, login.password} {
		if response, err := login.Next(nil, true); err != nil || string(response) != want {
			t.Fatal("incorrect LOGIN response")
		}
	}
	if _, err := login.Next(nil, true); err == nil {
		t.Fatal("extra challenge")
	}
}
