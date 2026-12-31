package polaris

import (
	"bufio"
	"crypto/rand"
	"encoding/asn1"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"

	"github.com/pkg/sftp"
	"go.mongodb.org/mongo-driver/v2/bson"
	"golang.org/x/crypto/ssh"
)

// The caller owns the connection, including the shared deadline and cancellation.
func probeStream(conn net.Conn, kind, target string, o Object) (string, error) {
	switch kind {
	case "sftp":
		return checkSFTP(conn, target, o)
	case "socks5":
		// Method negotiation only. Never request a tunnel or authenticate to a destination.
		if _, err := conn.Write([]byte{5, 2, 0, 2}); err != nil {
			return "", err
		}
		var reply [2]byte
		if _, err := io.ReadFull(conn, reply[:]); err != nil {
			return "", err
		}
		if reply[0] != 5 || reply[1] != 0 && reply[1] != 2 {
			return "", errors.New("SOCKS5 negotiation rejected")
		}
		if reply[1] == 2 {
			return "SOCKS5 · authentication required", nil
		}
		return "SOCKS5 · negotiation OK", nil
	case "http_proxy":
		if _, err := io.WriteString(conn, "OPTIONS * HTTP/1.1\r\nHost: "+target+"\r\nMax-Forwards: 0\r\nConnection: close\r\n\r\n"); err != nil {
			return "", err
		}
		res, err := http.ReadResponse(bufio.NewReader(io.LimitReader(conn, 32768)), &http.Request{Method: "OPTIONS"})
		if err != nil {
			return "", errors.New("invalid proxy response")
		}
		if res.StatusCode == 407 && res.Header.Get("Proxy-Authenticate") != "" {
			return "HTTP proxy · authentication required", nil
		}
		if res.StatusCode/100 == 2 && res.Header.Get("Via") != "" {
			return "HTTP proxy · OPTIONS OK", nil
		}
		return "", fmt.Errorf("HTTP %d without a valid proxy response", res.StatusCode)
	case "ftp", "ftps":
		r := bufio.NewReader(conn)
		if err := ftpReply(r, "220"); err != nil {
			return "", err
		}
		if _, err := io.WriteString(conn, "QUIT\r\n"); err != nil {
			return "", err
		}
		if err := ftpReply(r, "221"); err != nil {
			return "", err
		}
		return strings.ToUpper(kind) + " · greeting and QUIT OK", nil
	case "pop3":
		r := bufio.NewReader(conn)
		for i := 0; i < 2; i++ {
			if i == 1 {
				if _, err := io.WriteString(conn, "QUIT\r\n"); err != nil {
					return "", err
				}
			}
			line, err := middlewareLine(r)
			if err != nil || line != "+OK" && !strings.HasPrefix(line, "+OK ") {
				return "", errors.New("invalid POP3 reply")
			}
		}
		return "POP3 · greeting and QUIT OK", nil
	case "memcached":
		if _, err := io.WriteString(conn, "version\r\n"); err != nil {
			return "", err
		}
		line, err := middlewareLine(bufio.NewReader(conn))
		if err != nil || !strings.HasPrefix(line, "VERSION ") || len(strings.Fields(line)) != 2 {
			return "", errors.New("invalid Memcached reply")
		}
		return "Memcached · VERSION OK", nil
	case "amqp":
		return checkAMQP(conn)
	case "ldap":
		return checkLDAP(conn)
	case "mongodb":
		return checkMongo(conn)
	default:
		return "", errors.New("unsupported protocol")
	}
}

func ftpReply(r *bufio.Reader, code string) error {
	for i := 0; i < 100; i++ {
		line, err := middlewareLine(r)
		if err != nil {
			return err
		}
		if strings.HasPrefix(line, code+" ") {
			return nil
		}
		if i == 0 && !strings.HasPrefix(line, code+"-") {
			break
		}
	}
	return errors.New("unexpected FTP reply")
}

func checkSFTP(conn net.Conn, target string, o Object) (string, error) {
	pin, ok := sshFingerprint(o)
	if !ok || pin == "" {
		return "", errors.New("SFTP host key fingerprint required")
	}
	cfg := &ssh.ClientConfig{User: str(o, "username"), Auth: []ssh.AuthMethod{ssh.Password(str(o, "password"))}, HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
		if ssh.FingerprintSHA256(key) != pin {
			return sshFingerprintMismatch
		}
		return nil
	}}
	transport, ch, reqs, err := ssh.NewClientConn(conn, target, cfg)
	if err != nil {
		if errors.Is(err, sshFingerprintMismatch) {
			return "", sshFingerprintMismatch
		}
		return "", errors.New("SFTP SSH handshake or authentication failed")
	}
	client := ssh.NewClient(transport, ch, reqs)
	defer client.Close()
	sub, err := sftp.NewClient(client)
	if err != nil {
		return "", errors.New("SFTP subsystem unavailable")
	}
	defer sub.Close()
	if _, err = sub.Getwd(); err != nil {
		return "", errors.New("SFTP REALPATH failed")
	}
	return "SFTP · REALPATH OK", nil
}

func checkAMQP(conn net.Conn) (string, error) {
	if _, err := conn.Write([]byte{'A', 'M', 'Q', 'P', 0, 0, 9, 1}); err != nil {
		return "", err
	}
	var header [7]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return "", err
	}
	n := binary.BigEndian.Uint32(header[3:])
	if header[0] != 1 || header[1] != 0 || header[2] != 0 || n < 18 || n > 65536 {
		return "", errors.New("invalid AMQP method frame")
	}
	frame := make([]byte, n+1)
	if _, err := io.ReadFull(conn, frame); err != nil {
		return "", err
	}
	if binary.BigEndian.Uint32(frame) != 0x000a000a || frame[4] != 0 || frame[5] != 9 || frame[n] != 0xce {
		return "", errors.New("expected AMQP connection.start")
	}
	fields := frame[6:n]
	for i := 0; i < 3; i++ {
		if len(fields) < 4 {
			return "", errors.New("incomplete AMQP connection.start")
		}
		size := binary.BigEndian.Uint32(fields)
		fields = fields[4:]
		if size > uint32(len(fields)) || i > 0 && size == 0 {
			return "", errors.New("invalid AMQP field")
		}
		fields = fields[size:]
	}
	if len(fields) != 0 {
		return "", errors.New("trailing AMQP data")
	}
	return "AMQP 0-9-1 · connection.start", nil
}

// LDAPv3 anonymous BindRequest, message ID 1. No search or directory reads.
func checkLDAP(conn net.Conn) (string, error) {
	if _, err := conn.Write([]byte{0x30, 12, 2, 1, 1, 0x60, 7, 2, 1, 3, 4, 0, 0x80, 0}); err != nil {
		return "", err
	}
	var head [2]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil {
		return "", err
	}
	size := int(head[1])
	header := head[:]
	if size >= 128 {
		count := size & 127
		if count == 0 || count > 2 {
			return "", errors.New("invalid LDAP length")
		}
		ext := make([]byte, count)
		if _, err := io.ReadFull(conn, ext); err != nil {
			return "", err
		}
		header = append(header, ext...)
		size = 0
		for _, n := range ext {
			size = size*256 + int(n)
		}
	}
	if head[0] != 0x30 || size > 8192 {
		return "", errors.New("invalid LDAP response")
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(conn, data); err != nil {
		return "", err
	}
	var reply struct {
		ID   int
		Bind asn1.RawValue
	}
	if _, err := asn1.Unmarshal(append(header, data...), &reply); err != nil || reply.ID != 1 || reply.Bind.Class != 1 || reply.Bind.Tag != 1 || !reply.Bind.IsCompound {
		return "", errors.New("invalid LDAP BindResponse")
	}
	var code asn1.Enumerated
	var name, diagnostic []byte
	rest, err := asn1.Unmarshal(reply.Bind.Bytes, &code)
	if err == nil {
		rest, err = asn1.Unmarshal(rest, &name)
	}
	if err == nil {
		_, err = asn1.Unmarshal(rest, &diagnostic)
	}
	if err != nil || code != 0 {
		return "", errors.New("LDAP anonymous bind rejected")
	}
	return "LDAPv3 · anonymous bind OK", nil
}

func checkMongo(conn net.Conn) (string, error) {
	doc, err := bson.Marshal(bson.D{{Key: "hello", Value: int32(1)}, {Key: "$db", Value: "admin"}})
	if err != nil {
		return "", err
	}
	request := make([]byte, 21)
	binary.LittleEndian.PutUint32(request, uint32(len(doc)+21))
	rand.Read(request[4:8])
	binary.LittleEndian.PutUint32(request[12:], 2013)
	if _, err = conn.Write(append(request, doc...)); err != nil {
		return "", err
	}
	var header [21]byte
	if _, err = io.ReadFull(conn, header[:]); err != nil {
		return "", err
	}
	u32 := binary.LittleEndian.Uint32
	n := u32(header[:])
	if n < 26 || n > 1<<20 || u32(header[8:]) != u32(request[4:]) || u32(header[12:]) != 2013 || u32(header[16:]) != 0 || header[20] != 0 {
		return "", errors.New("invalid MongoDB OP_MSG")
	}
	reply := make(bson.Raw, n-21)
	if _, err = io.ReadFull(conn, reply); err != nil {
		return "", err
	}
	if u32(reply) != uint32(len(reply)) || reply.Validate() != nil {
		return "", errors.New("invalid MongoDB hello document")
	}
	ok := reply.Lookup("ok")
	value, numeric := ok.DoubleOK()
	if !numeric {
		v, isInt := ok.Int32OK()
		if isInt {
			value = float64(v)
		}
	}
	if value != 1 {
		return "", errors.New("MongoDB hello rejected")
	}
	return "MongoDB · hello OK", nil
}
