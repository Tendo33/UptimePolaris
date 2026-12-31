// Local SFTP fixture: no shell, filesystem or external network access.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"golang.org/x/crypto/ssh"
	"io"
	"net"
	"os"
	"time"
)

func main() {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		panic(err)
	}
	cfg := &ssh.ServerConfig{PasswordCallback: func(meta ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		fmt.Println("auth")
		if meta.User() != "probe" || string(p) != "fixture" {
			return nil, fmt.Errorf("denied")
		}
		return nil, nil
	}}
	cfg.AddHostKey(signer)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	defer l.Close()
	fmt.Println(l.Addr(), ssh.FingerprintSHA256(signer.PublicKey()))
	go func() { io.Copy(io.Discard, os.Stdin); l.Close() }()
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go serve(c, cfg)
	}
}
func serve(c net.Conn, cfg *ssh.ServerConfig) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	conn, channels, requests, err := ssh.NewServerConn(c, cfg)
	if err != nil {
		return
	}
	defer conn.Close()
	go ssh.DiscardRequests(requests)
	ch := <-channels
	if ch == nil || ch.ChannelType() != "session" {
		return
	}
	s, reqs, err := ch.Accept()
	if err != nil {
		return
	}
	defer s.Close()
	req := <-reqs
	if req == nil || req.Type != "subsystem" || string(req.Payload) != "\x00\x00\x00\x04sftp" {
		return
	}
	req.Reply(true, nil)
	var init [9]byte
	if _, err := io.ReadFull(s, init[:]); err != nil || string(init[:]) != "\x00\x00\x00\x05\x01\x00\x00\x00\x03" {
		return
	}
	s.Write([]byte{0, 0, 0, 5, 2, 0, 0, 0, 3})
	var path [14]byte
	if _, err := io.ReadFull(s, path[:]); err != nil || string(path[:]) != "\x00\x00\x00\x0a\x10\x00\x00\x00\x01\x00\x00\x00\x01." {
		return
	}
	fmt.Println("realpath")
	s.Write([]byte{0, 0, 0, 22, 104, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, '/', 0, 0, 0, 0, 0, 0, 0, 0})
}
