package polaris

import (
	"bytes"
	"context"
	"encoding/binary"
	"net"
	"testing"
	"time"
)

func quicVNFixtureReply(request []byte) []byte {
	// Write a VN datagram independently of the probe parser; include QUIC v1 and v2.
	reply := []byte{0x80, 0, 0, 0, 0, 8}
	reply = append(reply, request[15:23]...)
	reply = append(reply, 8)
	reply = append(reply, request[6:14]...)
	return append(reply, 0, 0, 0, 1, 0x6b, 0x33, 0x43, 0xcf)
}

func TestQUICVNResponse(t *testing.T) {
	dcid, scid := []byte("DCID1234"), []byte("SCID4321")
	request := make([]byte, 23)
	copy(request[6:14], dcid)
	copy(request[15:23], scid)
	valid := quicVNFixtureReply(request)
	if !matchesQUICVersionNegotiation(valid, dcid, scid) {
		t.Fatal("valid response with fixed bit clear was rejected")
	}
	for size := range len(valid) {
		if size == 27 { // A single supported version is valid, too.
			continue
		}
		if matchesQUICVersionNegotiation(valid[:size], dcid, scid) {
			t.Fatalf("accepted truncated response of %d bytes", size)
		}
	}
	for _, index := range []int{0, 4, 5, 6, 14, 15} {
		reply := bytes.Clone(valid)
		reply[index] ^= 0x80
		if matchesQUICVersionNegotiation(reply, dcid, scid) {
			t.Fatalf("accepted malformed response at offset %d", index)
		}
	}
	for _, version := range []uint32{0, quicProbeVersion} {
		reply := bytes.Clone(valid)
		binary.BigEndian.PutUint32(reply[23:27], version)
		if matchesQUICVersionNegotiation(reply, dcid, scid) {
			t.Fatalf("accepted invalid advertised version %#x", version)
		}
	}
	if matchesQUICVersionNegotiation(valid, scid, dcid) {
		t.Fatal("accepted connection IDs in request order")
	}
}

func TestQUICVNLoopback(t *testing.T) {
	for _, tc := range []struct{ network, ip string }{{"udp4", "127.0.0.1"}, {"udp6", "::1"}} {
		t.Run(tc.network, func(t *testing.T) {
			server, err := net.ListenUDP(tc.network, &net.UDPAddr{IP: net.ParseIP(tc.ip)})
			if err != nil {
				if tc.network == "udp6" {
					t.Skipf("IPv6 loopback unavailable: %v", err)
				}
				t.Fatal(err)
			}
			defer server.Close()
			_ = server.SetDeadline(time.Now().Add(3 * time.Second))
			done := make(chan struct{})
			go func() {
				defer close(done)
				buf := make([]byte, 1500)
				n, peer, err := server.ReadFromUDP(buf)
				if err != nil {
					t.Error(err)
					return
				}
				if n != 1200 || buf[0] != 0xc0 || binary.BigEndian.Uint32(buf[1:5]) != 0x1a2a3a4a || buf[5] != 8 || buf[14] != 8 {
					t.Errorf("unexpected QUIC VN trigger of %d bytes", n)
					return
				}
				_, _ = server.WriteToUDP([]byte{0x80, 0, 0, 0, 0}, peer)
				time.Sleep(20 * time.Millisecond)
				_, _ = server.WriteToUDP(quicVNFixtureReply(buf[:n]), peer)
			}()
			s := newTestServer(t)
			code, result := s.request(t, "POST", "/api/monitors/check", Object{
				"name": "Local QUIC listener", "type": "udp", "target": server.LocalAddr().String(), "timeout_ms": 2000,
				"options_json": Object{quicVNOption: true, "maxLatencyMs": 10},
			}, true)
			<-done
			expectStatus(t, code, 200, result)
			if integer(result, "status") != 2 || number(result["latencyMs"]) < 10 {
				t.Fatalf("expected a slow valid reply, got %+v", result)
			}
		})
	}
}

func TestQUICVNRejectsUDPEchoUntilDeadline(t *testing.T) {
	server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	_ = server.SetDeadline(time.Now().Add(time.Second))
	done := make(chan error, 1)
	go func() {
		buf := make([]byte, 1500)
		n, peer, err := server.ReadFromUDP(buf)
		if err == nil {
			_, err = server.WriteToUDP(buf[:n], peer)
		}
		done <- err
	}()
	result := (&App{}).probe(context.Background(), Object{"type": "udp", "target": server.LocalAddr().String(),
		"timeout_ms": 150, "options_json": encode(Object{quicVNOption: true})})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if result.Status != 0 || result.LatencyMs < 100 {
		t.Fatalf("expected timeout, got %+v", result)
	}
}

func TestQUICVNMonitorOptionsAndCapability(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	agents := consensusAgents(t, s, time.Now().Unix())
	var nodes []any
	for _, agent := range agents {
		nodes = append(nodes, Object{"type": "agent", "agent_id": agent["id"]})
	}
	create := func(o Object, want int, code string) Object {
		t.Helper()
		status, result := s.request(t, "POST", "/api/monitors", Object{
			"name": "QUIC listener", "type": "udp", "target": "127.0.0.1:443", "options_json": o,
		}, true)
		expectStatus(t, status, want, result)
		if str(result, "error") != code {
			t.Fatalf("expected %q, got %v", code, result)
		}
		return result
	}
	for _, o := range []Object{{quicVNOption: "true"}, {quicVNOption: nil}, {quicVNOption: true, "expect": ""}} {
		create(o, 400, "udp_options_invalid")
	}
	create(Object{quicVNOption: false, "send": "abc", "expect": "def"}, 201, "")
	create(Object{quicVNOption: true, "check_source": Object{"type": "server"}}, 201, "")
	create(Object{quicVNOption: true, "check_source": nodes[0]}, 400, "agent_probe_capability_required")
	create(Object{quicVNOption: true, "check_sources": nodes, "check_consensus": "majority"}, 400, "agent_probe_capability_required")
	legacy := create(Object{"check_source": nodes[0]}, 201, "")
	status, updated := s.request(t, "PUT", "/api/monitors/"+str(legacy, "id"), Object{
		"options_json": Object{quicVNOption: true, "check_source": nodes[0]},
	}, true)
	expectStatus(t, status, 400, updated)
	if str(updated, "error") != "agent_probe_capability_required" {
		t.Fatal(updated)
	}
	for _, agent := range agents {
		id := str(agent, "id")
		live, err := s.app.store.get(ctx, "machine", id)
		if err != nil {
			t.Fatal(err)
		}
		live["capabilities"] = []string{"probe_udp", quicVNCapability, directMonitorProbeCapability}
		if err := s.app.store.put(ctx, "machine", id, live); err != nil {
			t.Fatal(err)
		}
	}
	created := create(Object{quicVNOption: true, "check_source": nodes[0]}, 201, "")
	create(Object{quicVNOption: true, "check_sources": nodes, "check_consensus": "majority"}, 201, "")
	monitor, err := s.app.store.get(ctx, "monitor", str(created, "id"))
	if err != nil || !udpQUICVersionNegotiation(options(monitor)) {
		t.Fatal(monitor, err)
	}
	agentID := str(agents[0], "id")
	if directMonitorAssigned(monitor, agentID, []string{"probe_udp", directMonitorProbeCapability}) ||
		!directMonitorAssigned(monitor, agentID, []string{"probe_udp", quicVNCapability, directMonitorProbeCapability}) {
		t.Fatal("VN direct targets must require both capabilities")
	}
}
