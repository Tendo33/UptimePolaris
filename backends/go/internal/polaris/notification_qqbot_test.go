package polaris

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestQQBotNotificationValidationAndDelivery(t *testing.T) {
	resetQQBotTokenCache()
	t.Cleanup(resetQQBotTokenCache)
	s := newTestServer(t)

	for _, tc := range []struct {
		name   string
		config Object
		want   string
	}{
		{"missing app_id", Object{"client_secret": "sec", "target_type": "group", "target_id": "GRP_1"}, "qqbot_app_id_required"},
		{"missing client_secret", Object{"app_id": "102030", "target_type": "group", "target_id": "GRP_1"}, "qqbot_client_secret_required"},
		{"invalid target_type", Object{"app_id": "102030", "client_secret": "sec", "target_type": "room", "target_id": "GRP_1"}, "qqbot_target_type_invalid"},
		{"missing target_id", Object{"app_id": "102030", "client_secret": "sec", "target_type": "c2c", "target_id": "  "}, "qqbot_target_id_required"},
		{"unsafe target_id", Object{"app_id": "102030", "client_secret": "sec", "target_type": "channel", "target_id": "../evil"}, "qqbot_target_id_invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := s.request(t, "POST", "/api/notifications", Object{
				"name":   "QQ Bot",
				"type":   "qqbot",
				"config": tc.config,
			}, true)
			expectStatus(t, code, 400, body)
			if str(body, "error") != tc.want {
				t.Fatalf("got error %q, want %q", str(body, "error"), tc.want)
			}
		})
	}

	var gotPaths []string
	var gotAuth string
	var gotPayloads []Object
	tokenCalls := 0
	mode := "ok"
	mockQQ := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body Object
		_ = json.NewDecoder(r.Body).Decode(&body)
		if r.URL.Path == "/app/getAppAccessToken" {
			tokenCalls++
			if str(body, "appId") != "102030405" || str(body, "clientSecret") != "qq-secret-xyz" {
				w.WriteHeader(401)
				_ = json.NewEncoder(w).Encode(Object{"code": 11244, "message": "invalid credentials"})
				return
			}
			tok := "qq-access-token-999"
			if tokenCalls > 1 {
				tok = "qq-access-token-refreshed"
			}
			_ = json.NewEncoder(w).Encode(Object{"access_token": tok, "expires_in": "7200"})
			return
		}
		gotPaths = append(gotPaths, r.URL.Path)
		gotAuth = r.Header.Get("Authorization")
		gotPayloads = append(gotPayloads, body)
		switch mode {
		case "429":
			w.WriteHeader(429)
			_ = json.NewEncoder(w).Encode(Object{
				"code":    304023,
				"message": "rate limited QQBot qq-access-token-refreshed qq-secret-xyz",
			})
		case "401_once":
			mode = "ok"
			w.WriteHeader(401)
			_ = json.NewEncoder(w).Encode(Object{"code": 11244, "message": "token expired"})
		case "empty_200":
			w.WriteHeader(200)
		case "missing_id":
			_ = json.NewEncoder(w).Encode(Object{"ok": true})
		case "oversized":
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"id":"` + strings.Repeat("x", qqBotMaxResponseBytes+64) + `"}`))
		case "redirect":
			http.Redirect(w, r, "https://evil.example/steal", http.StatusFound)
		default:
			_ = json.NewEncoder(w).Encode(Object{"id": "msg-ok"})
		}
	}))
	defer mockQQ.Close()

	prevTokenURL, prevAPIBase := qqBotTokenURL, qqBotAPIBaseURL
	qqBotTokenURL = mockQQ.URL + "/app/getAppAccessToken"
	qqBotAPIBaseURL = mockQQ.URL
	t.Cleanup(func() {
		qqBotTokenURL = prevTokenURL
		qqBotAPIBaseURL = prevAPIBase
	})

	for _, tc := range []struct {
		targetType string
		targetID   string
		wantPath   string
		wantMsgTyp bool
	}{
		{"group", "GROUP_OPENID_1", "/v2/groups/GROUP_OPENID_1/messages", true},
		{"c2c", "USER_OPENID_2", "/v2/users/USER_OPENID_2/messages", true},
		{"channel", "99887766", "/channels/99887766/messages", false},
	} {
		code, created := s.request(t, "POST", "/api/notifications", Object{
			"name": "QQ " + tc.targetType,
			"type": "qqbot",
			"config": Object{
				"app_id":        "102030405",
				"client_secret": "qq-secret-xyz",
				"target_type":   tc.targetType,
				"target_id":     tc.targetID,
				"language":      "zh-CN",
			},
		}, true)
		expectStatus(t, code, 201, created)

		code, testRes := s.request(t, "POST", "/api/notifications/"+str(created, "id")+"/test", nil, true)
		expectStatus(t, code, 200, testRes)
		if testRes["ok"] != true {
			t.Fatalf("%s test send failed: %v", tc.targetType, testRes)
		}
		if gotAuth != "QQBot qq-access-token-999" {
			t.Fatalf("unexpected auth header: %q", gotAuth)
		}
		lastPath := gotPaths[len(gotPaths)-1]
		if lastPath != tc.wantPath {
			t.Fatalf("got path %q, want %q", lastPath, tc.wantPath)
		}
		lastPayload := gotPayloads[len(gotPayloads)-1]
		if _, hasMsgType := lastPayload["msg_type"]; hasMsgType != tc.wantMsgTyp {
			t.Fatalf("%s payload msg_type presence=%v, want %v: %v", tc.targetType, hasMsgType, tc.wantMsgTyp, lastPayload)
		}
	}
	if tokenCalls != 1 {
		t.Fatalf("expected cached token reuse (1 call), got %d", tokenCalls)
	}

	// 401 refreshes cached token once and retries.
	mode = "401_once"
	if err := sendQQBotNotification(context.Background(), Object{
		"app_id": "102030405", "client_secret": "qq-secret-xyz", "target_type": "group", "target_id": "GROUP_OPENID_1",
	}, "hello"); err != nil {
		t.Fatalf("expected 401 refresh retry to succeed, got %v", err)
	}
	if tokenCalls != 2 || gotAuth != "QQBot qq-access-token-refreshed" {
		t.Fatalf("expected refreshed token on retry: calls=%d auth=%q", tokenCalls, gotAuth)
	}

	// Unicode rune truncation: 2000 for group/c2c, 1000 for channel.
	longMsg := strings.Repeat("警报🔥", 800)
	if err := sendQQBotNotification(context.Background(), Object{
		"app_id": "102030405", "client_secret": "qq-secret-xyz", "target_type": "group", "target_id": "GROUP_OPENID_1",
	}, longMsg); err != nil {
		t.Fatalf("group long message failed: %v", err)
	}
	if n := utf8.RuneCountInString(str(gotPayloads[len(gotPayloads)-1], "content")); n != qqBotMaxRunesGroupC2C {
		t.Fatalf("group truncated length=%d, want %d", n, qqBotMaxRunesGroupC2C)
	}
	if err := sendQQBotNotification(context.Background(), Object{
		"app_id": "102030405", "client_secret": "qq-secret-xyz", "target_type": "channel", "target_id": "99887766",
	}, longMsg); err != nil {
		t.Fatalf("channel long message failed: %v", err)
	}
	if n := utf8.RuneCountInString(str(gotPayloads[len(gotPayloads)-1], "content")); n != qqBotMaxRunesChannel {
		t.Fatalf("channel truncated length=%d, want %d", n, qqBotMaxRunesChannel)
	}

	// Strict 2xx JSON / missing id / oversized / redirect must all fail.
	for _, tc := range []struct {
		mode string
		want string
	}{
		{"empty_200", "qqbot_invalid_response"},
		{"missing_id", "qqbot_invalid_response"},
		{"oversized", "exceeds"},
		{"redirect", "http_302"},
	} {
		mode = tc.mode
		err := sendQQBotNotification(context.Background(), Object{
			"app_id": "102030405", "client_secret": "qq-secret-xyz", "target_type": "group", "target_id": "GROUP_OPENID_1",
		}, "test")
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("mode %s: got err %v, want substring %q", tc.mode, err, tc.want)
		}
	}

	// Verify secret & access_token scrubbing on error.
	mode = "429"
	code, created := s.request(t, "POST", "/api/notifications", Object{
		"name": "QQ Scrub",
		"type": "qqbot",
		"config": Object{
			"app_id":        "102030405",
			"client_secret": "qq-secret-xyz",
			"target_type":   "group",
			"target_id":     "GROUP_OPENID_1",
		},
	}, true)
	expectStatus(t, code, 201, created)
	code, failRes := s.request(t, "POST", "/api/notifications/"+str(created, "id")+"/test", nil, true)
	expectStatus(t, code, 200, failRes)
	if failRes["ok"] != false {
		t.Fatalf("expected failure, got %v", failRes)
	}
	errText := str(failRes, "error")
	if !strings.Contains(errText, "rate limited") {
		t.Fatalf("expected provider diagnostic in %q", errText)
	}
	if strings.Contains(errText, "qq-access-token-refreshed") || strings.Contains(errText, "qq-secret-xyz") {
		t.Fatalf("secret leaked in error: %q", errText)
	}
}
