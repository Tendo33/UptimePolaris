package polaris

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"

	"golang.org/x/net/http2"
)

type middlewareProber struct {
	dial  func(context.Context, string, string) (net.Conn, error)
	roots *x509.CertPool
}

func (p *middlewareProber) probe(ctx context.Context, m, o Object) error {
	err := p.check(ctx, m, o)
	if err == nil {
		return nil
	}
	var timeout net.Error
	if ctx.Err() != nil || errors.As(err, &timeout) && timeout.Timeout() {
		return fmt.Errorf("middleware check timed out")
	}
	if err.Error() == "destination blocked" || err.Error() == "destination unavailable" {
		return fmt.Errorf("%s", err.Error())
	}
	return fmt.Errorf("%s check failed", str(m, "type"))
}

func (p *middlewareProber) check(ctx context.Context, m, o Object) error {
	kind := str(m, "type")
	if code := middlewareOptionsError(kind, o); code != "" {
		return errors.New(code)
	}
	target, err := normalizeMiddlewareTarget(kind, str(m, "target"), o)
	if err != nil {
		return err
	}
	dial := publicAddressDialer(net.DefaultResolver.LookupNetIP, dialPinnedOutbound)
	if p != nil && p.dial != nil {
		dial = p.dial
	}
	conn, err := dial(ctx, "tcp", target)
	if err != nil {
		return err
	}
	raw := conn
	defer raw.Close()
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	host, _, _ := net.SplitHostPort(target)
	config := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: host}
	if p != nil {
		config.RootCAs = p.roots
	}
	if name := str(o, "serverName"); name != "" {
		config.ServerName = name
	}
	if kind == "grpc" {
		config.NextProtos = []string{"h2"}
	}
	upgrade := func() error {
		secure := tls.Client(conn, config)
		if err := secure.HandshakeContext(ctx); err != nil {
			return err
		}
		conn = secure
		return nil
	}
	if o["tls"] == true && kind != "postgres" && kind != "mysql" {
		if err := upgrade(); err != nil {
			return err
		}
	}
	switch kind {
	case "redis":
		return middlewareRedis(conn, o)
	case "postgres":
		return middlewarePostgres(&conn, o, upgrade)
	case "mysql":
		return middlewareMySQL(conn, o, upgrade)
	case "grpc":
		if o["tls"] == true && conn.(*tls.Conn).ConnectionState().NegotiatedProtocol != "h2" {
			return errors.New("HTTP/2 required")
		}
		return middlewareGRPC(ctx, conn, target, o)
	case "smtp":
		return middlewareSMTP(&conn, o, upgrade)
	case "imap":
		return middlewareIMAP(&conn, o, upgrade)
	case "mqtt":
		return middlewareMQTT(conn, o)
	}
	return errors.New("unsupported middleware")
}

func middlewareLine(r *bufio.Reader) (string, error) {
	line, err := r.ReadSlice('\n')
	if err != nil {
		return "", err
	}
	if len(line) < 2 || line[len(line)-2] != '\r' {
		return "", errors.New("invalid line")
	}
	return string(line[:len(line)-2]), nil
}

func middlewareRedis(conn net.Conn, o Object) error {
	r := bufio.NewReaderSize(conn, 4096)
	command := func(parts ...string) error {
		var b strings.Builder
		fmt.Fprintf(&b, "*%d\r\n", len(parts))
		for _, s := range parts {
			fmt.Fprintf(&b, "$%d\r\n%s\r\n", len(s), s)
		}
		_, err := io.WriteString(conn, b.String())
		return err
	}
	if secret := str(o, "password"); secret != "" {
		args := []string{"AUTH"}
		if user := str(o, "username"); user != "" {
			args = append(args, user)
		}
		args = append(args, secret)
		if err := command(args...); err != nil {
			return err
		}
		line, err := middlewareLine(r)
		if err != nil {
			return err
		}
		if line != "+OK" {
			return errors.New("authentication failed")
		}
	}
	if err := command("PING"); err != nil {
		return err
	}
	line, err := middlewareLine(r)
	if err != nil {
		return err
	}
	if line != "+PONG" {
		return errors.New("invalid PONG")
	}
	return nil
}

func middlewarePostgres(conn *net.Conn, o Object, upgrade func() error) error {
	if o["tls"] == true {
		if _, err := (*conn).Write([]byte{0, 0, 0, 8, 4, 210, 22, 47}); err != nil {
			return err
		}
		var reply [1]byte
		if _, err := io.ReadFull(*conn, reply[:]); err != nil {
			return err
		}
		if reply[0] != 'S' {
			return errors.New("TLS unavailable")
		}
		if err := upgrade(); err != nil {
			return err
		}
	}
	return middlewarePostgresStartup(*conn, o)
}

func middlewarePostgresStartup(conn net.Conn, o Object) error {
	user, _ := fallback(o, "user", "polaris").(string)
	database, _ := fallback(o, "database", "postgres").(string)
	payload := append([]byte{0, 3, 0, 0}, []byte("user\x00"+user+"\x00database\x00"+database+"\x00\x00")...)
	packet := make([]byte, 4)
	binary.BigEndian.PutUint32(packet, uint32(len(payload)+4))
	packet = append(packet, payload...)
	if _, err := conn.Write(packet); err != nil {
		return err
	}
	var header [5]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(header[1:])
	if n < 4 || n > 65536 {
		return errors.New("invalid postgres packet")
	}
	body := make([]byte, int(n)-4)
	if _, err := io.ReadFull(conn, body); err != nil {
		return err
	}
	if header[0] == 'Z' && len(body) == 1 && bytes.ContainsRune([]byte("ITE"), rune(body[0])) {
		return nil
	}
	if header[0] != 'R' || len(body) < 4 {
		return errors.New("unexpected postgres response")
	}
	switch binary.BigEndian.Uint32(body) {
	case 0, 3:
		if len(body) == 4 {
			return nil
		}
	case 5:
		if len(body) == 8 {
			return nil
		}
	case 10:
		mechanisms := body[4:]
		if len(mechanisms) > 2 && mechanisms[len(mechanisms)-1] == 0 && mechanisms[len(mechanisms)-2] == 0 {
			for _, s := range bytes.Split(mechanisms[:len(mechanisms)-2], []byte{0}) {
				if len(s) == 0 || len(s) > 128 {
					return errors.New("invalid SASL")
				}
				for _, c := range s {
					if c < 33 || c > 126 {
						return errors.New("invalid SASL")
					}
				}
			}
			return nil
		}
	}
	return errors.New("invalid postgres authentication")
}

func middlewareMySQL(conn net.Conn, o Object, upgrade func() error) error {
	var header [4]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return err
	}
	n := int(header[0]) | int(header[1])<<8 | int(header[2])<<16
	if n < 34 || n > 65536 || header[3] != 0 {
		return errors.New("invalid mysql header")
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(conn, b); err != nil {
		return err
	}
	if b[0] != 10 {
		return errors.New("invalid mysql version")
	}
	end := bytes.IndexByte(b[1:], 0) + 1
	if end < 2 || end > 256 || len(b) < end+32 {
		return errors.New("invalid mysql greeting")
	}
	for _, c := range b[1:end] {
		if c < 33 || c > 126 {
			return errors.New("invalid server version")
		}
	}
	if b[1] < '0' || b[1] > '9' || !bytes.Contains(b[1:end], []byte(".")) || b[end+13] != 0 {
		return errors.New("invalid mysql greeting")
	}
	caps := uint32(binary.LittleEndian.Uint16(b[end+14:])) | uint32(binary.LittleEndian.Uint16(b[end+19:]))<<16
	if caps&0x200 == 0 || b[end+16] == 0 {
		return errors.New("mysql protocol 4.1 required")
	}
	if !bytes.Equal(b[end+22:end+32], make([]byte, 10)) {
		return errors.New("invalid mysql reserved fields")
	}
	if o["tls"] == true {
		if caps&0x800 == 0 {
			return errors.New("TLS unavailable")
		}
		request := make([]byte, 36)
		request[0] = 32
		request[3] = 1
		binary.LittleEndian.PutUint32(request[4:], caps&(0x1|0x200|0x800|0x8000|0x80000)|0x200|0x800)
		binary.LittleEndian.PutUint32(request[8:], 65536)
		request[12] = b[end+16]
		if _, err := conn.Write(request); err != nil {
			return err
		}
		return upgrade()
	}
	return nil
}

func protobufString(value string) []byte {
	if value == "" {
		return nil
	}
	b := []byte{10}
	b = binary.AppendUvarint(b, uint64(len(value)))
	return append(b, []byte(value)...)
}

func grpcServing(b []byte) bool {
	found := false
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 || key>>3 == 0 || key>>3 > 0x1fffffff {
			return false
		}
		b = b[n:]
		if key>>3 == 1 && key&7 != 0 {
			return false
		}
		switch key & 7 {
		case 0:
			v, n := binary.Uvarint(b)
			if n <= 0 {
				return false
			}
			b = b[n:]
			if key>>3 == 1 {
				if found || v != 1 {
					return false
				}
				found = true
			}
		case 1:
			if len(b) < 8 {
				return false
			}
			b = b[8:]
		case 2:
			v, n := binary.Uvarint(b)
			if n <= 0 || v > uint64(len(b)-n) {
				return false
			}
			b = b[n+int(v):]
		case 5:
			if len(b) < 4 {
				return false
			}
			b = b[4:]
		default:
			return false
		}
	}
	return found
}

func middlewareGRPC(ctx context.Context, conn net.Conn, target string, o Object) error {
	transport := &http2.Transport{}
	client, err := transport.NewClientConn(conn)
	if err != nil {
		return err
	}
	defer client.Close()
	body := protobufString(str(o, "service"))
	frame := make([]byte, 5)
	binary.BigEndian.PutUint32(frame[1:], uint32(len(body)))
	frame = append(frame, body...)
	scheme := "http"
	if o["tls"] == true {
		scheme = "https"
	}
	request, err := http.NewRequestWithContext(ctx, "POST", scheme+"://"+target+"/grpc.health.v1.Health/Check", bytes.NewReader(frame))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/grpc")
	request.Header.Set("TE", "trailers")
	response, err := client.RoundTrip(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 65537))
	if err != nil {
		return err
	}
	contentType := response.Header.Get("Content-Type")
	if response.StatusCode != 200 || !(contentType == "application/grpc" || strings.HasPrefix(contentType, "application/grpc+") || strings.HasPrefix(contentType, "application/grpc;")) {
		return errors.New("invalid gRPC response")
	}
	statuses := response.Trailer.Values("Grpc-Status")
	if len(statuses) > 0 && len(response.Header.Values("Grpc-Status")) > 0 {
		return errors.New("ambiguous gRPC status")
	}
	if len(statuses) == 0 {
		statuses = response.Header.Values("Grpc-Status")
	}
	if len(statuses) != 1 || statuses[0] != "0" || len(data) < 5 || len(data) > 65536 || data[0] != 0 || int(binary.BigEndian.Uint32(data[1:5])) != len(data)-5 || !grpcServing(data[5:]) {
		return errors.New("gRPC health not serving")
	}
	return nil
}

func smtpReply(r *bufio.Reader, want string) ([]string, error) {
	lines := []string{}
	for i := 0; i < 100; i++ {
		line, err := middlewareLine(r)
		if err != nil {
			return nil, err
		}
		if len(line) < 4 || line[:3] != want || line[3] != ' ' && line[3] != '-' {
			return nil, errors.New("unexpected smtp reply")
		}
		lines = append(lines, line[4:])
		if line[3] == ' ' {
			return lines, nil
		}
	}
	return nil, errors.New("smtp reply too long")
}

func middlewareSMTP(conn *net.Conn, o Object, upgrade func() error) error {
	r := bufio.NewReaderSize(*conn, 4096)
	if _, err := smtpReply(r, "220"); err != nil {
		return err
	}
	ehlo := func() ([]string, error) {
		if _, err := io.WriteString(*conn, "EHLO polaris.invalid\r\n"); err != nil {
			return nil, err
		}
		return smtpReply(r, "250")
	}
	lines, err := ehlo()
	if err != nil {
		return err
	}
	if o["starttls"] == true {
		supported := false
		for _, s := range lines {
			if strings.EqualFold(s, "STARTTLS") {
				supported = true
			}
		}
		if !supported {
			return errors.New("STARTTLS unavailable")
		}
		if _, err := io.WriteString(*conn, "STARTTLS\r\n"); err != nil {
			return err
		}
		if _, err := smtpReply(r, "220"); err != nil {
			return err
		}
		if r.Buffered() != 0 {
			return errors.New("unexpected plaintext after STARTTLS")
		}
		if err := upgrade(); err != nil {
			return err
		}
		r.Reset(*conn)
		if _, err := ehlo(); err != nil {
			return err
		}
	}
	_, err = io.WriteString(*conn, "QUIT\r\n")
	return err
}

func imapReply(r *bufio.Reader, tag string) error {
	for i := 0; i < 100; i++ {
		line, err := middlewareLine(r)
		if err != nil {
			return err
		}
		parts := strings.Fields(line)
		if len(parts) < 2 {
			return errors.New("invalid imap reply")
		}
		if parts[0] == tag {
			if strings.EqualFold(parts[1], "OK") {
				return nil
			}
			return errors.New("imap command rejected")
		}
		if parts[0] != "*" {
			return errors.New("unexpected imap tag")
		}
		if strings.EqualFold(parts[1], "BYE") {
			return errors.New("imap closed")
		}
	}
	return errors.New("imap reply too long")
}

func middlewareIMAP(conn *net.Conn, o Object, upgrade func() error) error {
	r := bufio.NewReaderSize(*conn, 4096)
	line, err := middlewareLine(r)
	if err != nil {
		return err
	}
	parts := strings.Fields(line)
	if len(parts) < 2 || parts[0] != "*" || !strings.EqualFold(parts[1], "OK") {
		return errors.New("invalid imap greeting")
	}
	if o["starttls"] == true {
		if _, err := io.WriteString(*conn, "A000 STARTTLS\r\n"); err != nil {
			return err
		}
		if err := imapReply(r, "A000"); err != nil {
			return err
		}
		if r.Buffered() != 0 {
			return errors.New("unexpected plaintext after STARTTLS")
		}
		if err := upgrade(); err != nil {
			return err
		}
		r.Reset(*conn)
	}
	if _, err := io.WriteString(*conn, "A001 NOOP\r\n"); err != nil {
		return err
	}
	if err := imapReply(r, "A001"); err != nil {
		return err
	}
	_, err = io.WriteString(*conn, "A002 LOGOUT\r\n")
	return err
}

func mqttString(b []byte, s string) []byte {
	b = binary.BigEndian.AppendUint16(b, uint16(len(s)))
	return append(b, []byte(s)...)
}

func middlewareMQTT(conn net.Conn, o Object) error {
	flags := byte(2)
	user, secret := str(o, "username"), str(o, "password")
	if user != "" {
		flags |= 0x80
	}
	if secret != "" {
		flags |= 0x40
	}
	body := []byte{0, 4, 'M', 'Q', 'T', 'T', 4, flags, 0, 10}
	id := str(o, "clientId")
	if id == "" {
		id = "polaris" + token(8)
	}
	body = mqttString(body, id)
	if user != "" {
		body = mqttString(body, user)
	}
	if secret != "" {
		body = mqttString(body, secret)
	}
	packet := []byte{0x10}
	for n := len(body); ; {
		digit := byte(n % 128)
		n /= 128
		if n > 0 {
			digit |= 128
		}
		packet = append(packet, digit)
		if n == 0 {
			break
		}
	}
	packet = append(packet, body...)
	if _, err := conn.Write(packet); err != nil {
		return err
	}
	var reply [4]byte
	if _, err := io.ReadFull(conn, reply[:]); err != nil {
		return err
	}
	if reply != [4]byte{0x20, 2, 0, 0} {
		return errors.New("MQTT connection rejected")
	}
	_, err := conn.Write([]byte{0xe0, 0})
	return err
}
