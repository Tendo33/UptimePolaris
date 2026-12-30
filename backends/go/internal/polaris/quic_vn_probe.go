package polaris

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"time"
)

const (
	quicVNOption     = "quic_version_negotiation"
	quicVNCapability = "probe_quic_vn"
	quicProbeVersion = 0x1a2a3a4a // Reserved for version negotiation (RFC 9000 §15).
	quicProbeCIDSize = 8
	quicProbeSize    = 1200
)

func udpQUICVersionNegotiation(o Object) bool {
	enabled, _ := o[quicVNOption].(bool)
	return enabled
}

func probeQUICVersionNegotiation(ctx context.Context, target string) (float64, error) {
	var ids [2 * quicProbeCIDSize]byte
	rand.Read(ids[:])
	dcid, scid := ids[:quicProbeCIDSize], ids[quicProbeCIDSize:]
	var request [quicProbeSize]byte
	// Only the invariant long header is needed for an unsupported version.
	request[0] = 0xc0
	binary.BigEndian.PutUint32(request[1:5], quicProbeVersion)
	request[5], request[14] = quicProbeCIDSize, quicProbeCIDSize
	copy(request[6:14], dcid)
	copy(request[15:23], scid)

	conn, closeSocket, err := dialProbeSocket(ctx, "udp", target)
	if err != nil {
		return 0, err
	}
	defer closeSocket()
	start := time.Now()
	if _, err := conn.Write(request[:]); err != nil {
		return 0, err
	}
	var reply [65536]byte
	for {
		n, err := conn.Read(reply[:])
		rtt := time.Since(start)
		if err != nil {
			return 0, err
		}
		if matchesQUICVersionNegotiation(reply[:n], dcid, scid) {
			return float64(rtt) / float64(time.Millisecond), nil
		}
	}
}

func matchesQUICVersionNegotiation(reply, dcid, scid []byte) bool {
	// A VN packet swaps the two IDs; the other seven bits of byte zero are arbitrary.
	if len(reply) < 27 || reply[0]&0x80 == 0 || binary.BigEndian.Uint32(reply[1:5]) != 0 ||
		reply[5] != quicProbeCIDSize || reply[14] != quicProbeCIDSize ||
		!bytes.Equal(reply[6:14], scid) || !bytes.Equal(reply[15:23], dcid) {
		return false
	}
	versions := reply[23:]
	if len(versions)%4 != 0 {
		return false
	}
	for offset := 0; offset < len(versions); offset += 4 {
		version := binary.BigEndian.Uint32(versions[offset : offset+4])
		if version == 0 || version == quicProbeVersion {
			return false
		}
	}
	return true
}
