package polaris

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type invalidSshSigner struct{ ssh.Signer }

func (s invalidSshSigner) Sign(r io.Reader, data []byte) (*ssh.Signature, error) {
	sig, err := s.Signer.Sign(r, data)
	if err == nil {
		sig.Blob[0] ^= 1
	}
	return sig, err
}

func sshTestListener(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener
}

func sshTestHost(t *testing.T, mode string) (string, string, <-chan struct{}, *atomic.Int32) {
	t.Helper()
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	pin := ssh.FingerprintSHA256(signer.PublicKey())
	auth := new(atomic.Int32)
	config := &ssh.ServerConfig{NoClientAuth: true, NoClientAuthCallback: func(ssh.ConnMetadata) (*ssh.Permissions, error) {
		auth.Add(1)
		return nil, errors.New("unexpected user authentication")
	}}
	if mode == "invalid signature" {
		signer = invalidSshSigner{signer}
	}
	config.AddHostKey(signer)
	if mode == "incompatible" {
		config.KeyExchanges = []string{ssh.KeyExchangeECDHP256}
	}
	listener := sshTestListener(t)
	ended := make(chan struct{}, 8)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
			session, _, _, _ := ssh.NewServerConn(conn, config)
			if session != nil {
				_ = session.Close()
			}
			_ = conn.Close()
			ended <- struct{}{}
		}
	}()
	return listener.Addr().String(), pin, ended, auth
}

func awaitSshEnd(t *testing.T, ended <-chan struct{}) {
	t.Helper()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("SSH connection did not close")
	}
}

func TestSSHProbe(t *testing.T) {
	for _, tc := range []struct{ name, mode, pinMode, errorText string }{
		{name: "host proof"}, {name: "matching pin", pinMode: "valid"},
		{name: "wrong pin", pinMode: "wrong", errorText: "SSH host key fingerprint mismatch"},
		{name: "invalid signature with matching pin", mode: "invalid signature", pinMode: "valid", errorText: "SSH connection or key exchange failed"},
		{name: "no shared key exchange", mode: "incompatible", errorText: "SSH connection or key exchange failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			target, pin, ended, auth := sshTestHost(t, tc.mode)
			o := Object{}
			switch tc.pinMode {
			case "valid":
				o[sshFingerprintOption] = pin
			case "wrong":
				o[sshFingerprintOption] = "SHA256:" + strings.Repeat("A", 43)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			err := probeSSH(ctx, target, o)
			if tc.errorText == "" && err != nil || tc.errorText != "" && (err == nil || err.Error() != tc.errorText) {
				t.Fatalf("probe: %v; want %q", err, tc.errorText)
			}
			awaitSshEnd(t, ended)
			if auth.Load() != 0 {
				t.Fatal("probe requested user authentication")
			}
		})
	}
	t.Run("deadline closes a stalled connection", func(t *testing.T) {
		listener := sshTestListener(t)
		ended := make(chan struct{})
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
			_, _ = io.WriteString(conn, "SSH-2.0-Fixture\r\n")
			_, err = io.Copy(io.Discard, conn)
			var timeout net.Error
			if !errors.As(err, &timeout) || !timeout.Timeout() {
				close(ended)
			}
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer cancel()
		if err := probeSSH(ctx, listener.Addr().String(), Object{}); err == nil || err.Error() != "SSH handshake timed out" {
			t.Fatalf("probe: %v", err)
		}
		awaitSshEnd(t, ended)
	})
}

func TestSSHMonitorAPI(t *testing.T) {
	s := newTestServer(t)
	target, pin, ended, auth := sshTestHost(t, "")
	body := Object{"name": "SSH fixture", "type": "ssh", "target": target, "options_json": Object{sshFingerprintOption: pin, "notificationEnabled": false}}
	code, result := s.request(t, "POST", "/api/monitors", body, true)
	expectStatus(t, code, 201, result)
	id := str(result, "id")
	code, result = s.request(t, "POST", "/api/monitors/check", body, true)
	expectStatus(t, code, 200, result)
	if integer(result, "status") != 1 {
		t.Fatal(result)
	}
	awaitSshEnd(t, ended)
	s.app.cycle(context.Background(), true)
	awaitSshEnd(t, ended)
	live, err := s.app.store.get(context.Background(), "live", id)
	if err != nil || integer(live, "st") != 1 {
		t.Fatal(live, err)
	}
	code, result = s.request(t, "POST", "/api/monitors/"+id+"/check", Object{}, true)
	expectStatus(t, code, 200, result)
	if integer(result, "status") != 1 {
		t.Fatal(result)
	}
	awaitSshEnd(t, ended)
	if auth.Load() != 0 {
		t.Fatal("probe requested user authentication")
	}
}
