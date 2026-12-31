package polaris

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// Use a QUIC-enabled sing-box 1.14.12; regular tests do not need the binary.
func TestProxyHealthThroughRealQUICClients(t *testing.T) {
	binary := os.Getenv("POLARIS_TEST_SING_BOX")
	if binary == "" {
		t.Skip("set POLARIS_TEST_SING_BOX to a local sing-box binary")
	}
	dir := t.TempDir()
	const hostname = "health.polaris.test"
	// The Hysteria2 HTTP/3 listener in this version interoperates with P-256.
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: hostname}, DNSNames: []string{hostname},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, KeyUsage: x509.KeyUsageDigitalSignature,
	}
	cert, err := x509.CreateCertificate(rand.Reader, template, template, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	write := func(path string, data []byte) {
		t.Helper()
		if e := os.WriteFile(path, data, 0600); e != nil {
			t.Fatal(e)
		}
	}
	write(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert}))
	write(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key}))
	pair, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	parsed, err := x509.ParseCertificate(cert)
	if err != nil {
		t.Fatal(err)
	}
	roots.AddCert(parsed)
	var deliveries atomic.Int32
	health := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != hostname || r.URL.Path != "/ready" || r.Method != http.MethodGet || r.TLS == nil {
			t.Errorf("unexpected health request: %s %s %s", r.Method, r.Host, r.URL.Path)
			http.Error(w, "bad request", 400)
			return
		}
		deliveries.Add(1)
		io.WriteString(w, "polaris-ok")
	}))
	health.TLS = &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}
	health.StartTLS()
	t.Cleanup(health.Close)
	endpoint := "https://" + hostname + "/ready"
	start := func(t *testing.T, name string, cfg Object) {
		t.Helper()
		dir := t.TempDir()
		file := filepath.Join(dir, name+".json")
		jsonBytes, e := json.Marshal(cfg)
		if e != nil {
			t.Fatal(e)
		}
		write(file, jsonBytes)
		log, e := os.Create(filepath.Join(dir, name+".log"))
		if e != nil {
			t.Fatal(e)
		}
		cmd := exec.Command(binary, "run", "-c", file)
		cmd.Stdout = log
		cmd.Stderr = log
		if e = cmd.Start(); e != nil {
			log.Close()
			t.Fatal(e)
		}
		t.Cleanup(func() {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			log.Close()
			if t.Failed() {
				data, _ := os.ReadFile(log.Name())
				t.Logf("%s: %s", name, data)
			}
		})
	}
	freeUDP := func(t *testing.T) int {
		t.Helper()
		l, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if e != nil {
			t.Fatal(e)
		}
		defer l.Close()
		return l.LocalAddr().(*net.UDPAddr).Port
	}
	freeTCP := func(t *testing.T) int {
		t.Helper()
		l, e := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if e != nil {
			t.Fatal(e)
		}
		defer l.Close()
		return l.Addr().(*net.TCPAddr).Port
	}
	for _, protocol := range []string{"hysteria2", "tuic"} {
		t.Run(protocol, func(t *testing.T) {
			udp := freeUDP(t)
			user := Object{"name": "test-client", "password": "fixture-only"}
			outbound := Object{"type": protocol, "tag": "quic-upstream", "server": "127.0.0.1", "server_port": udp, "network": "tcp", "tls": Object{"enabled": true, "server_name": hostname, "certificate_path": certFile}}
			if protocol == "tuic" {
				user["uuid"] = "62f95b83-e409-4c1e-b3a9-3eb443d4f301"
				outbound["uuid"] = user["uuid"]
			}
			start(t, protocol+"-server", Object{
				"inbounds":  []Object{{"type": protocol, "listen": "127.0.0.1", "listen_port": udp, "users": []Object{user}, "tls": Object{"enabled": true, "certificate_path": certFile, "key_path": keyFile}}},
				"outbounds": []Object{{"type": "direct", "tag": "health-origin"}},
				"route": Object{"rules": []Object{
					{"domain": []string{hostname}, "port": 443, "action": "route", "outbound": "health-origin", "override_address": "127.0.0.1", "override_port": health.Listener.Addr().(*net.TCPAddr).Port},
					{"action": "reject"},
				}},
			})
			// Wait until the listener is bound before trying authentication.
			// The only allowed route terminates at the loopback TLS origin above.
			for i := 0; i < 45; i++ {
				l, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: udp})
				if e != nil {
					break
				}
				l.Close()
				if i == 44 {
					t.Fatal("QUIC service did not bind")
				}
				time.Sleep(50 * time.Millisecond)
			}
			for _, valid := range []bool{true, false} {
				name := map[bool]string{true: "valid", false: "wrong-login"}[valid]
				t.Run(name, func(t *testing.T) {
					tcp := freeTCP(t)
					target := fmt.Sprintf("127.0.0.1:%d", tcp)
					outbound["password"] = map[bool]string{true: "fixture-only", false: "fixture-deliberately-wrong"}[valid]
					start(t, protocol+"-client-"+name, Object{
						"inbounds":  []Object{{"type": "mixed", "listen": "127.0.0.1", "listen_port": tcp}},
						"outbounds": []Object{outbound}, "route": Object{"final": "quic-upstream"},
					})
					for i := 0; i < 45; i++ {
						c, e := net.DialTimeout("tcp", target, 50*time.Millisecond)
						if e == nil {
							c.Close()
							break
						}
						if i == 44 {
							t.Fatal("local client did not bind")
						}
						time.Sleep(50 * time.Millisecond)
					}
					before := deliveries.Load()
					for _, kind := range []string{"socks5", "http_proxy"} {
						ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
						msg, e := proxyHealthCheck(ctx, kind, target, endpoint, roots)
						cancel()
						if valid && e != nil {
							t.Errorf("%s: %v", kind, e)
						}
						if !valid && e == nil {
							t.Errorf("%s succeeded with wrong fixture identity: %s", kind, msg)
						}
					}
					want := before
					if valid {
						want += 2
					}
					if n := deliveries.Load() - before; n != want-before {
						t.Errorf("health origin got %d requests, expected %d", n, want-before)
					}
				})
			}
		})
	}
}
