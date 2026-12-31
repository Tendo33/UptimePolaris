package polaris

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/asn1"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"time"
)

func probeDatagram(ctx context.Context, kind, target string, o Object) (string, error) {
	conn, closeConn, err := dialProbeSocket(ctx, "udp", target)
	if err != nil {
		return "", err
	}
	defer closeConn()
	switch kind {
	case "ntp":
		return probeNTP(conn, number(o["maxOffsetMs"]))
	case "stun":
		return probeSTUN(conn)
	case "snmp":
		return probeSNMP(conn, str(o, "password"))
	default:
		return "", errors.New("unsupported datagram protocol")
	}
}

func datagramReply(conn net.Conn, request []byte) ([]byte, error) {
	if _, err := conn.Write(request); err != nil {
		return nil, err
	}
	buf := make([]byte, 8193)
	n, err := conn.Read(buf)
	if err != nil {
		return nil, err
	}
	if n >= len(buf) {
		return nil, errors.New("datagram too large")
	}
	return buf[:n], nil
}

// Subtraction modulo 2^64 handles NTP era rollover for offsets below 68 years.
func ntpTimestamp(t time.Time) uint64 {
	return uint64(t.Unix()+2208988800)<<32 | (uint64(t.Nanosecond())<<32)/1e9
}
func probeNTP(conn net.Conn, limit float64) (string, error) {
	request := make([]byte, 48)
	request[0] = 0x23
	sent := ntpTimestamp(time.Now())
	binary.BigEndian.PutUint64(request[40:], sent)
	reply, err := datagramReply(conn, request)
	received := ntpTimestamp(time.Now())
	if err != nil {
		return "", err
	}
	if len(reply) < 48 || reply[0]&7 != 4 || reply[0]>>3&7 < 3 || reply[0]>>3&7 > 4 || binary.BigEndian.Uint64(reply[24:]) != sent {
		return "", errors.New("invalid NTP server response")
	}
	if reply[0]>>6 == 3 || reply[1] == 0 || reply[1] > 15 {
		return "", errors.New("NTP server unavailable or unsynchronised")
	}
	rx, tx := binary.BigEndian.Uint64(reply[32:]), binary.BigEndian.Uint64(reply[40:])
	if rx == 0 || tx == 0 || int64(tx-rx) < 0 {
		return "", errors.New("invalid NTP timestamps")
	}
	offset := (float64(int64(rx-sent)) + float64(int64(tx-received))) * 500 / (1 << 32)
	detail := fmt.Sprintf("NTP stratum %d · offset %+.2f ms", reply[1], offset)
	if limit > 0 && math.Abs(offset) > limit {
		return "", fmt.Errorf("%s exceeds %.2f ms", detail, limit)
	}
	return detail, nil
}

func probeSTUN(conn net.Conn) (string, error) {
	request := make([]byte, 20)
	request[1] = 1
	binary.BigEndian.PutUint32(request[4:], 0x2112a442)
	rand.Read(request[8:])
	reply, err := datagramReply(conn, request)
	if err != nil {
		return "", err
	}
	if len(reply) < 20 || len(reply)%4 != 0 || binary.BigEndian.Uint16(reply) != 0x101 || int(binary.BigEndian.Uint16(reply[2:])) != len(reply)-20 || !bytes.Equal(reply[4:20], request[4:]) {
		return "", errors.New("invalid STUN Binding response")
	}
	mapped := false
	for attrs := reply[20:]; len(attrs) > 0; {
		typ, size := binary.BigEndian.Uint16(attrs), int(binary.BigEndian.Uint16(attrs[2:]))
		n := 4 + ((size + 3) &^ 3)
		if n > len(attrs) {
			return "", errors.New("invalid STUN attribute length")
		}
		if typ == 0x20 || typ == 1 {
			if (size != 8 && size != 20) || attrs[4] != 0 || size == 8 && attrs[5] != 1 || size == 20 && attrs[5] != 2 {
				return "", errors.New("invalid STUN mapped address")
			}
			port := binary.BigEndian.Uint16(attrs[6:])
			if typ == 0x20 {
				port ^= 0x2112
			}
			if port == 0 {
				return "", errors.New("invalid STUN mapped port")
			}
			mapped = true
		}
		attrs = attrs[n:]
	}
	if !mapped {
		return "", errors.New("STUN mapped address missing")
	}
	// The observed public address belongs to the probe, not the service.
	return "STUN Binding OK", nil
}

// A single read-only SNMPv2c GetRequest for sysUpTime.0. Do not log packet contents.
var uptimeOID = asn1.ObjectIdentifier{1, 3, 6, 1, 2, 1, 1, 3, 0}

type snmpVar struct {
	Name  asn1.ObjectIdentifier
	Value asn1.RawValue
}
type snmpPDU struct {
	ID, Status, Index int
	Vars              []snmpVar
}
type snmpMessage struct {
	Version   int
	Community []byte
	PDU       asn1.RawValue
}

func snmpPacket(community string, pdu snmpPDU, tag int) ([]byte, error) {
	data, err := asn1.Marshal(pdu)
	if err != nil {
		return nil, err
	}
	var raw asn1.RawValue
	if _, err = asn1.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	raw.Class = asn1.ClassContextSpecific
	raw.Tag = tag
	raw.FullBytes = nil
	return asn1.Marshal(snmpMessage{1, []byte(community), raw})
}
func probeSNMP(conn net.Conn, community string) (string, error) {
	var nonce [4]byte
	rand.Read(nonce[:])
	id := int(binary.BigEndian.Uint32(nonce[:]) & 0x7fffffff)
	req, err := snmpPacket(community, snmpPDU{ID: id, Vars: []snmpVar{{uptimeOID, asn1.NullRawValue}}}, 0)
	if err != nil {
		return "", err
	}
	reply, err := datagramReply(conn, req)
	if err != nil {
		return "", err
	}
	var msg snmpMessage
	rest, err := asn1.Unmarshal(reply, &msg)
	if err != nil || len(rest) != 0 || msg.Version != 1 || string(msg.Community) != community || msg.PDU.Class != 2 || msg.PDU.Tag != 2 || !msg.PDU.IsCompound {
		return "", errors.New("invalid SNMP response")
	}
	var pdu snmpPDU
	rest, err = asn1.UnmarshalWithParams(msg.PDU.FullBytes, &pdu, "tag:2")
	if err != nil || len(rest) != 0 || pdu.ID != id || pdu.Status != 0 || pdu.Index != 0 || len(pdu.Vars) != 1 || !pdu.Vars[0].Name.Equal(uptimeOID) {
		return "", errors.New("SNMP sysUpTime unavailable")
	}
	v := pdu.Vars[0].Value
	if v.Class != 1 || v.Tag != 3 || v.IsCompound || len(v.Bytes) < 1 || len(v.Bytes) > 5 || len(v.Bytes) == 5 && v.Bytes[0] != 0 || v.Bytes[0]&128 != 0 {
		return "", errors.New("invalid SNMP TimeTicks")
	}
	var ticks uint32
	for _, b := range v.Bytes {
		ticks = ticks<<8 | uint32(b)
	}
	return fmt.Sprintf("SNMP sysUpTime %.2f s", float64(ticks)/100), nil
}
