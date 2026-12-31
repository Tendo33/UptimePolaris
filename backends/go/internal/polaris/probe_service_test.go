package polaris

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"encoding/asn1"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"go.mongodb.org/mongo-driver/v2/bson"
	"golang.org/x/crypto/ssh"
)

func TestServerProbeAPI(t *testing.T) {
	s := newTestServer(t)
	code, caps := s.request(t, "GET", "/api/capabilities", nil, true)
	expectStatus(t, code, 200, caps)
	for _, kind := range serverProbeTypes {
		t.Run(kind, func(t *testing.T) {
			if !contains(stringsOf(object(caps["monitoring"])["nativeTypes"]), kind) {
				t.Fatal("not advertised")
			}
			o := Object{"check_source": Object{"type": "server"}}
			if kind == "sftp" {
				o["username"] = "monitor"
				o["host_key_fingerprint"] = "SHA256:" + strings.Repeat("A", 43)
			}
			if kind == "sftp" || kind == "snmp" {
				o["password"] = "fixture-secret"
			}
			body := Object{"name": kind, "type": kind, "target": "example.test", "options_json": o, "active": false}
			code, result := s.request(t, "POST", "/api/monitors", body, true)
			expectStatus(t, code, 201, result)
			path := "/api/monitors/" + str(result, "id")
			code, result = s.request(t, "GET", path, nil, true)
			expectStatus(t, code, 200, result)
			m := object(result["monitor"])
			if str(m, "target") != fmt.Sprintf("example.test:%d", serverProbes[kind].Port) || strings.Contains(encode(result), "fixture-secret") {
				t.Fatal(kind, "target or redaction")
			}
			if o["password"] != nil {
				if !boolean(m["hasPassword"]) {
					t.Fatal("missing secret flag")
				}
				code, result = s.request(t, "PUT", path, Object{"target": "other.test"}, true)
				expectStatus(t, code, 400, result)
			}
			o["check_source"] = Object{"type": "agent", "agent_id": "77777777-7777-4777-8777-777777777777"}
			code, result = s.request(t, "POST", "/api/monitors/check", body, true)
			expectStatus(t, code, 400, result)
			if str(result, "error") != "agent_probe_capability_required" {
				t.Fatal(result)
			}
		})
	}
}

func TestServerProbeScheduledReadings(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	ids := map[string]string{}
	for _, kind := range []string{"memcached", "pop3", "ftp"} {
		target := middlewareMock(t, func(c net.Conn) {
			if kind == "ftp" {
				io.WriteString(c, "220 ready\r\n")
			}
			if kind == "pop3" {
				io.WriteString(c, "+OK ready\r\n")
			}
			line, err := bufio.NewReader(c).ReadString('\n')
			if err != nil {
				t.Error(err)
				return
			}
			if kind == "memcached" {
				if line != "version\r\n" {
					t.Errorf("expected version, got %q", line)
				}
				io.WriteString(c, "VERSION 1.6.26\r\n")
				return
			}
			if line != "QUIT\r\n" {
				t.Errorf("expected QUIT, got %q", line)
			}
			if kind == "ftp" {
				io.WriteString(c, "221 done\r\n")
			} else {
				io.WriteString(c, "+OK done\r\n")
			}
		})
		ids[kind] = s.createMonitor(t, kind, target, nil)
	}
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	go func() {
		packet := make([]byte, 48)
		if n, addr, err := pc.ReadFrom(packet); err == nil && n == 48 {
			packet[0], packet[1] = 36, 2
			copy(packet[24:32], packet[40:])
			copy(packet[32:40], packet[40:])
			pc.WriteTo(packet, addr)
		}
	}()
	ids["ntp"] = s.createMonitor(t, "ntp", pc.LocalAddr().String(), nil)
	s.app.cycle(ctx, true)
	code, overview := s.request(t, "GET", "/api/overview", nil, true)
	expectStatus(t, code, 200, overview)
	for _, row := range array(overview["monitors"]) {
		m := object(row)
		kind := str(m, "type")
		if id, ok := ids[kind]; ok && id == str(m, "id") {
			if integer(m, "st") != 1 || integer(m, "checked_at") == 0 || str(m, "msg") == "" || len(array(m["ring"])) != 1 {
				t.Fatalf("%s missing scheduled reading: %v", kind, m)
			}
			if kind == "ntp" && !strings.Contains(str(m, "msg"), "offset") {
				t.Fatal(m)
			}
			delete(ids, kind)
		}
	}
	if len(ids) > 0 {
		t.Fatalf("not in overview: %v", ids)
	}
}

func TestServerDatagrams(t *testing.T) {
	for _, kind := range []string{"ntp", "stun", "snmp"} {
		for _, bad := range []bool{false, true} {
			t.Run(fmt.Sprint(kind, bad), func(t *testing.T) {
				pc, err := net.ListenPacket("udp", "127.0.0.1:0")
				if err != nil {
					t.Fatal(err)
				}
				defer pc.Close()
				go func() {
					b := make([]byte, 1024)
					n, addr, err := pc.ReadFrom(b)
					if err != nil {
						return
					}
					b = b[:n]
					var response []byte
					switch kind {
					case "ntp":
						if n != 48 || b[0] != 35 {
							return
						}
						response = make([]byte, 48)
						response[0] = 36
						response[1] = 2
						copy(response[24:], b[40:])
						copy(response[32:], b[40:])
						copy(response[40:], b[40:])
						if bad {
							response[24] ^= 1
						}
					case "stun":
						if n != 20 || b[1] != 1 {
							return
						}
						response = append(b, 0, 32, 0, 8, 0, 1, 12, 42, 1, 2, 3, 4)
						response[0] = 1
						response[3] = 12
						if bad {
							response[9] ^= 1
						}
					case "snmp":
						var msg snmpMessage
						var pdu snmpPDU
						if _, err := asn1.Unmarshal(b, &msg); err != nil || string(msg.Community) != "monitor" {
							return
						}
						if _, err := asn1.UnmarshalWithParams(msg.PDU.FullBytes, &pdu, "tag:0"); err != nil || !pdu.Vars[0].Name.Equal(uptimeOID) {
							return
						}
						if bad {
							pdu.ID++
						}
						pdu.Vars[0].Value = asn1.RawValue{Class: 1, Tag: 3, Bytes: []byte{42}}
						response, _ = snmpPacket("monitor", pdu, 2)
					}
					pc.WriteTo(response, addr)
				}()
				got, err := probeServerService(probeTestDeadline(t), kind, pc.LocalAddr().String(), Object{"password": "monitor"})
				if (err != nil) != bad || (!bad && got == "") {
					t.Fatal(got, err)
				}
			})
		}
	}
}

func TestServerStreamProbes(t *testing.T) {
	for _, kind := range []string{"ftp", "ftps", "pop3", "socks5", "http_proxy", "memcached", "amqp", "mongodb", "ldap"} {
		for _, bad := range []bool{false, true} {
			t.Run(fmt.Sprint(kind, bad), func(t *testing.T) {
				cfg, roots := middlewareTestTLS(t)
				target := middlewareMock(t, func(c net.Conn) {
					if kind == "ftps" {
						c = tls.Server(c, cfg)
					}
					read := func(n int) []byte {
						b := make([]byte, n)
						if _, err := io.ReadFull(c, b); err != nil {
							t.Error(err)
						}
						return b
					}
					send := func(ok string) {
						if bad {
							ok = "-ERR\r\n"
						}
						io.WriteString(c, ok)
					}
					switch kind {
					case "ftp", "ftps", "pop3":
						line := "220-server\r\nwelcome\r\n220 ready\r\n"
						end := "221 bye\r\n"
						if kind == "pop3" {
							line = "+OK ready\r\n"
							end = "+OK bye\r\n"
						}
						io.WriteString(c, line)
						if string(read(6)) != "QUIT\r\n" {
							t.Error("expected QUIT")
						}
						send(end)
					case "socks5":
						if string(read(4)) != "\x05\x02\x00\x02" {
							t.Error("invalid SOCKS request")
						}
						send("\x05\x02")
					case "http_proxy":
						r, err := http.ReadRequest(bufio.NewReader(c))
						if err != nil || r.RequestURI != "*" || r.Header.Get("Max-Forwards") != "0" {
							t.Error("invalid proxy probe")
						}
						if bad {
							io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
						} else {
							send("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n")
						}
					case "memcached":
						if string(read(9)) != "version\r\n" {
							t.Error("invalid version command")
						}
						send("VERSION 1.6.0\r\n")
					case "amqp":
						if string(read(8)) != "AMQP\x00\x00\x09\x01" {
							t.Error("invalid AMQP protocol header")
						}
						send("\x01\x00\x00\x00\x00\x00\x1c\x00\x0a\x00\x0a\x00\x09\x00\x00\x00\x00\x00\x00\x00\x05PLAIN\x00\x00\x00\x05en_US\xce")
					case "ldap":
						if read(14)[5] != 0x60 {
							t.Error("missing bind")
						}
						send("\x30\x0c\x02\x01\x01\x61\x07\x0a\x01\x00\x04\x00\x04\x00")
					case "mongodb":
						h := read(21)
						req := bson.Raw(read(int(binary.LittleEndian.Uint32(h)) - 21))
						if req.Lookup("hello").Int32() != 1 {
							t.Error("missing hello")
						}
						doc, _ := bson.Marshal(bson.D{{Key: "ok", Value: 1.0}})
						copy(h[8:], h[4:8])
						if bad {
							h[8] ^= 1
						}
						binary.LittleEndian.PutUint32(h, uint32(21+len(doc)))
						c.Write(append(h, doc...))
					}
				})
				_, err := probeServiceWithTrust(probeTestDeadline(t), kind, target, Object{}, roots)
				if (err != nil) != bad {
					t.Fatalf("%s %v", kind, err)
				}
			})
		}
	}
}

func TestServerQUIC(t *testing.T) {
	cfg, roots := middlewareTestTLS(t)
	cfg.NextProtos = []string{"h3"}
	listener, err := quic.ListenAddr("127.0.0.1:0", cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx := probeTestDeadline(t)
	go func() { _, _ = listener.Accept(ctx) }()
	target := listener.Addr().String()
	if _, err := probeServiceWithTrust(ctx, "quic", target, Object{}, roots); err != nil {
		t.Fatal(err)
	}
	if _, err := probeServiceWithTrust(ctx, "quic", target, Object{"alpn": "wrong"}, roots); err == nil {
		t.Fatal("ALPN mismatch accepted")
	}
	if _, err := probeServerService(ctx, "quic", target, Object{}); err == nil {
		t.Fatal("untrusted certificate accepted")
	}
}

func TestServerSFTP(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(priv)
	for _, bad := range []bool{true, false} {
		cfg := &ssh.ServerConfig{PasswordCallback: func(meta ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
			if bad || meta.User() != "probe" || string(p) != "fixture" {
				t.Error("unexpected authentication")
			}
			return nil, nil
		}}
		cfg.AddHostKey(signer)
		target := middlewareMock(t, func(c net.Conn) {
			transport, channels, requests, err := ssh.NewServerConn(c, cfg)
			if err != nil {
				return
			}
			defer transport.Close()
			go ssh.DiscardRequests(requests)
			channel := <-channels
			if channel == nil {
				return
			}
			ch, reqs, err := channel.Accept()
			if err != nil {
				return
			}
			defer ch.Close()
			req := <-reqs
			if req == nil || req.Type != "subsystem" || string(req.Payload) != "\x00\x00\x00\x04sftp" {
				return
			}
			req.Reply(true, nil)
			// Only INIT and REALPATH are expected. This fixture has no filesystem access.
			for _, op := range []byte{1, 16} {
				var header [4]byte
				if _, err := io.ReadFull(ch, header[:]); err != nil {
					return
				}
				n := binary.BigEndian.Uint32(header[:])
				if n < 5 || n > 128 {
					return
				}
				data := make([]byte, n)
				if _, err := io.ReadFull(ch, data); err != nil || data[0] != op {
					return
				}
				if op == 1 {
					ch.Write([]byte{0, 0, 0, 5, 2, 0, 0, 0, 3})
				} else {
					reply := append([]byte{0, 0, 0, 22, 104}, data[1:5]...)
					ch.Write(append(reply, 0, 0, 0, 1, 0, 0, 0, 1, '/', 0, 0, 0, 0, 0, 0, 0, 0))
				}
			}
		})
		pin := ssh.FingerprintSHA256(signer.PublicKey())
		if bad {
			pin = "SHA256:" + strings.Repeat("A", 43)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, err := probeServerService(ctx, "sftp", target, Object{"host_key_fingerprint": pin, "username": "probe", "password": "fixture"})
		cancel()
		if (err != nil) != bad {
			t.Fatal(err)
		}
	}
}
