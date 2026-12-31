package polaris

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRegistrationChanges(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	webhook := make(chan Object, 1)
	receiver := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload Object
		if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&payload) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		select {
		case webhook <- payload:
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusConflict)
		}
	}))
	defer receiver.Close()
	defaultTransport := http.DefaultTransport
	http.DefaultTransport = receiver.Client().Transport
	defer func() { http.DefaultTransport = defaultTransport }()
	code, channel := s.request(t, "POST", "/api/notifications", Object{"name": "RDAP", "type": "webhook", "config": Object{"url": receiver.URL}}, true)
	expectStatus(t, code, 201, channel)
	parent := s.createMonitor(t, "push", "", nil)
	id := s.createMonitor(t, "rdap", "example.test", Object{"alert_parent_monitor_id": parent})
	m, err := s.app.store.get(ctx, "monitor", id)
	if err != nil {
		t.Fatal(err)
	}
	write := func(snapshot Object, days float64, event, notified bool) {
		t.Helper()
		result, err := s.app.persistCheck(ctx, m, CheckResult{Status: 1, StatusCode: 200, Message: "registration valid", DaysLeft: &days, Registration: snapshot}, Object{}, false)
		if err != nil || boolean(result["event"]) != event || boolean(result["notified"]) != notified || integer(result, "status") != 1 {
			t.Fatalf("reading: %v (%v)", result, err)
		}
	}
	a := registrationSnapshot("Example  Registrar", []string{"active", "client transfer prohibited"})
	b := registrationSnapshot("Next Registrar", []string{"active"})
	write(a, 100, false, false)
	write(registrationSnapshot(" example registrar ", []string{"Client Transfer Prohibited", "ACTIVE", "active"}), 99, false, false)
	write(nil, 98, false, false)
	write(b, 97, true, true)
	write(b, 96, false, false)
	rows, err := s.app.store.list(ctx, "outbox")
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	evt := object(rows[0]["event"])
	if str(evt, "eventKey") != "rdap-change" || integer(evt, "status") != 1 || integer(evt, "prevStatus") != 1 || !strings.Contains(str(evt, "message"), "example registrar → next registrar") || !strings.Contains(str(evt, "message"), "removed: client transfer prohibited") {
		t.Fatal(evt)
	}
	if found, err := s.app.deliverNextNotification(ctx); err != nil || !found {
		t.Fatal("deliver registration webhook", found, err)
	}
	select {
	case payload := <-webhook:
		if str(payload, "eventKey") != "rdap-change" || integer(payload, "status") != 1 || integer(payload, "prevStatus") != 1 || payload["recovered"] != false || str(payload, "message") != str(evt, "message") {
			t.Fatal(payload)
		}
	default:
		t.Fatal("missing registration webhook")
	}
	if err := s.app.store.put(ctx, "live", parent, Object{"st": 0}); err != nil {
		t.Fatal(err)
	}
	write(a, 95, true, false)
	if err := s.app.store.put(ctx, "live", parent, Object{"st": 1}); err != nil {
		t.Fatal(err)
	}
	write(a, 94, false, false)
	code, result := s.request(t, "PUT", "/api/admin/settings", Object{"maintenance.enabled": true}, true)
	expectStatus(t, code, 200, result)
	write(b, 93, true, false)
	events, err := s.app.store.list(ctx, "event")
	if err != nil || len(events) != 3 {
		t.Fatal(events, err)
	}
	if updateRegistration(Object{"type": "rdap", "target": "other.test"}, Object{"rdapTarget": "example.test", "registration": a}, Object{"st": 1}, b) != "" {
		t.Fatal("target changed")
	}
}

func TestAgentRegistrationDetails(t *testing.T) {
	input := Object{"days_left": 72.0, "status_code": 200.0, "registration": Object{"registrar": "Name", "statuses": []any{"ACTIVE", "active"}}}
	details, ok := probeResultDetails("rdap", input, 0)
	if !ok || str(object(details["registration"]), "registrar") != "name" {
		t.Fatal(details)
	}
	one := Object{"primary": details}
	other := Object{"primary": Object{"registration": registrationSnapshot("other", []string{"active"})}}
	if agreedRegistration([]Object{one, one}, 2) == nil || agreedRegistration([]Object{one}, 2) != nil || agreedRegistration([]Object{one, other}, 2) != nil {
		t.Fatal("inconsistent registration agreement")
	}
	if _, ok = probeResultDetails("tls", input, 0); ok {
		t.Fatal("accepted a TLS registration")
	}
	for _, invalid := range []any{nil, Object{}, Object{"registrar": "name", "statuses": []any{1.0}}, Object{"registrar": "bad\nname", "statuses": []any{"active"}}} {
		input["registration"] = invalid
		if _, ok = probeResultDetails("rdap", input, 0); ok {
			t.Fatal(invalid)
		}
	}
}
