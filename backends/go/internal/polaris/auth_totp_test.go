package polaris

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestTotpRFC6238VectorsAndReplay(t *testing.T) {
	// RFC 6238 Appendix B SHA1 test secret: "12345678901234567890"
	const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	vectors := []struct {
		ts   int64
		want string
	}{
		{59, "287082"},
		{1111111109, "081804"},
		{1111111111, "050471"},
		{1234567890, "005924"},
		{2000000000, "279037"},
	}
	for _, tc := range vectors {
		got, err := generateTotpCodeForStep(secret, tc.ts/30)
		if err != nil {
			t.Fatalf("ts=%d: %v", tc.ts, err)
		}
		if got != tc.want {
			t.Fatalf("ts=%d: got %s, want %s", tc.ts, got, tc.want)
		}
	}

	// ±1 window acceptance and anti-replay via lastUsedStep
	const baseNow = int64(1700000010)
	prevStep := (baseNow / 30) - 1
	currStep := baseNow / 30
	nextStep := (baseNow / 30) + 1
	prevCode, _ := generateTotpCodeForStep(secret, prevStep)
	currCode, _ := generateTotpCodeForStep(secret, currStep)
	nextCode, _ := generateTotpCodeForStep(secret, nextStep)

	if step, ok := verifyTotpCode(secret, prevCode, baseNow, -1); !ok || step != prevStep {
		t.Fatalf("expected prev step match, got step=%d ok=%v", step, ok)
	}
	if _, ok := verifyTotpCode(secret, prevCode, baseNow, prevStep); ok {
		t.Fatal("replayed prev step should be rejected")
	}
	if step, ok := verifyTotpCode(secret, currCode, baseNow, prevStep); !ok || step != currStep {
		t.Fatalf("expected curr step match, got step=%d ok=%v", step, ok)
	}
	if _, ok := verifyTotpCode(secret, currCode, baseNow, currStep); ok {
		t.Fatal("replayed curr step should be rejected")
	}
	if step, ok := verifyTotpCode(secret, nextCode, baseNow, currStep); !ok || step != nextStep {
		t.Fatalf("expected next step match, got step=%d ok=%v", step, ok)
	}
}

func TestTwoFactorEndToEnd(t *testing.T) {
	s := newTestServer(t)

	// Log in with seeded admin to get a local session cookie (newTestServer seeds admin / admin-password-123).
	doReq := func(method, path string, payload Object, cookie *http.Cookie) (*httptest.ResponseRecorder, Object) {
		t.Helper()
		var bodyReader *strings.Reader
		if payload != nil {
			bodyReader = strings.NewReader(encode(payload))
		} else {
			bodyReader = strings.NewReader("")
		}
		req := httptest.NewRequest(method, "http://polaris.test"+path, bodyReader)
		req.Header.Set("Origin", "http://polaris.test")
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		s.app.Handler().ServeHTTP(rec, req)
		var out Object
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec, out
	}

	// Ensure a known local password for the seeded user.
	users, err := s.app.store.list(context.Background(), "user")
	if err != nil || len(users) == 0 {
		t.Fatalf("missing seeded user: %v", err)
	}
	u := users[0]
	const username = "admin"
	const password = "AdminPassword123!"
	u["username"] = username
	u["password_hash"] = hashPassword(password)
	if err := s.app.store.put(context.Background(), "user", str(u, "id"), u); err != nil {
		t.Fatal(err)
	}

	rec, loginOut := doReq("POST", "/api/auth/login", Object{"username": username, "password": password}, nil)
	if rec.Code != 200 || loginOut["requiresTwoFactor"] == true {
		t.Fatalf("expected normal login before 2fa, got %d %v", rec.Code, loginOut)
	}
	var sessionCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == "polaris_session" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("missing session cookie")
	}

	// 1. Status before enable
	rec, status := doReq("GET", "/api/admin/auth/2fa/status", nil, sessionCookie)
	if rec.Code != 200 || boolean(status["enabled"]) || integer(status, "remainingRecoveryCodes") != 0 {
		t.Fatalf("unexpected initial status: %d %v", rec.Code, status)
	}

	// 2. Setup
	rec, setup := doReq("POST", "/api/admin/auth/2fa/setup", nil, sessionCookie)
	if rec.Code != 200 {
		t.Fatalf("setup failed: %d %v", rec.Code, setup)
	}
	secret := str(setup, "secret")
	uri := str(setup, "otpauthUri")
	if secret == "" || !strings.HasPrefix(uri, "otpauth://totp/") || !strings.Contains(uri, "secret="+secret) {
		t.Fatalf("invalid setup payload: %v", setup)
	}

	// Secret must be encrypted at rest in storage
	storedTotp, err := s.app.store.get(context.Background(), "user_totp", str(u, "id"))
	if err != nil || storedTotp == nil {
		t.Fatalf("missing stored user_totp: %v", err)
	}
	if strings.Contains(str(storedTotp, "secret_ciphertext"), secret) {
		t.Fatal("TOTP secret stored in plaintext!")
	}

	// 3. Enable rejects bad code, accepts valid code from step-1 so step and step+1 remain unused for login tests
	rec, _ = doReq("POST", "/api/admin/auth/2fa/enable", Object{"code": "000000"}, sessionCookie)
	if rec.Code != 400 {
		t.Fatalf("expected 400 for invalid code, got %d", rec.Code)
	}
	nowStep := time.Now().Unix() / 30
	stepMinus1Code, err := generateTotpCodeForStep(secret, nowStep-1)
	if err != nil {
		t.Fatal(err)
	}
	rec, enableOut := doReq("POST", "/api/admin/auth/2fa/enable", Object{"code": stepMinus1Code}, sessionCookie)
	if rec.Code != 200 || !boolean(enableOut["enabled"]) {
		t.Fatalf("enable failed: %d %v", rec.Code, enableOut)
	}
	rawCodes, _ := enableOut["recoveryCodes"].([]any)
	if len(rawCodes) != recoveryCodeCount {
		t.Fatalf("expected %d recovery codes, got %d", recoveryCodeCount, len(rawCodes))
	}
	firstRecovery := rawCodes[0].(string)
	secondRecovery := rawCodes[1].(string)

	// Duplicate setup while enabled -> 409
	rec, _ = doReq("POST", "/api/admin/auth/2fa/setup", nil, sessionCookie)
	if rec.Code != 409 {
		t.Fatalf("expected 409 on duplicate setup, got %d", rec.Code)
	}

	// 4. Login now returns challengeToken without issuing session cookie
	rec, challengeOut := doReq("POST", "/api/auth/login", Object{"username": username, "password": password}, nil)
	if rec.Code != 200 || !boolean(challengeOut["requiresTwoFactor"]) || str(challengeOut, "challengeToken") == "" {
		t.Fatalf("expected 2fa challenge, got %d %v", rec.Code, challengeOut)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == "polaris_session" {
			t.Fatal("session cookie must not be issued before 2FA verification")
		}
	}
	challengeToken := str(challengeOut, "challengeToken")

	// Replay of code used during enable must fail
	rec, _ = doReq("POST", "/api/auth/2fa/verify", Object{"challengeToken": challengeToken, "code": stepMinus1Code}, nil)
	if rec.Code != 401 {
		t.Fatalf("expected 401 on replayed step, got %d", rec.Code)
	}

	// Verify with current step succeeds and sets session cookie
	currCode, _ := generateTotpCodeForStep(secret, nowStep)
	rec, verifyOut := doReq("POST", "/api/auth/2fa/verify", Object{"challengeToken": challengeToken, "code": currCode}, nil)
	if rec.Code != 200 || str(object(verifyOut["user"]), "username") != username {
		t.Fatalf("expected 200 verify, got %d %v", rec.Code, verifyOut)
	}
	hasSession := false
	for _, c := range rec.Result().Cookies() {
		if c.Name == "polaris_session" && c.Value != "" {
			hasSession = true
		}
	}
	if !hasSession {
		t.Fatal("expected session cookie after 2FA verify")
	}

	rec, issued := doReq("POST", apiTokenPath, Object{"name": "TOTP automation", "scopes": []string{"read"}, "expires_at": time.Now().Unix() + 3600}, sessionCookie)
	if rec.Code != 201 || rec.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatal("session could not create API token")
	}
	for _, example := range []struct {
		path, secret string
		want         int
	}{
		{"/api/monitors", str(issued, "token"), 200},
		{apiTokenPath, str(issued, "token"), 403},
		{apiTokenPath, "invalid", 401},
	} {
		path, want := example.path, example.want
		req := httptest.NewRequest("GET", "http://polaris.test"+path, nil)
		req.Header.Set("Authorization", "Bearer "+example.secret)
		if path == apiTokenPath {
			req.AddCookie(sessionCookie)
		}
		response := httptest.NewRecorder()
		s.app.Handler().ServeHTTP(response, req)
		if response.Code != want || len(response.Result().Cookies()) > 0 {
			t.Fatal("script identity must stay separate from web login")
		}
	}

	// 5. Login + verify with recovery code consumes it
	rec, ch2 := doReq("POST", "/api/auth/login", Object{"username": username, "password": password}, nil)
	if rec.Code != 200 || str(ch2, "challengeToken") == "" {
		t.Fatalf("expected second challenge, got %d", rec.Code)
	}
	rec, _ = doReq("POST", "/api/auth/2fa/verify", Object{"challengeToken": str(ch2, "challengeToken"), "code": firstRecovery}, nil)
	if rec.Code != 200 {
		t.Fatalf("recovery code login failed: %d", rec.Code)
	}
	// Status shows 7 remaining recovery codes
	rec, status = doReq("GET", "/api/admin/auth/2fa/status", nil, sessionCookie)
	if integer(status, "remainingRecoveryCodes") != recoveryCodeCount-1 {
		t.Fatalf("expected %d remaining recovery codes, got %v", recoveryCodeCount-1, status)
	}
	// Reusing consumed recovery code fails
	rec, ch3 := doReq("POST", "/api/auth/login", Object{"username": username, "password": password}, nil)
	rec, _ = doReq("POST", "/api/auth/2fa/verify", Object{"challengeToken": str(ch3, "challengeToken"), "code": firstRecovery}, nil)
	if rec.Code != 401 {
		t.Fatalf("expected 401 for consumed recovery code, got %d", rec.Code)
	}

	// 6. Regenerate recovery codes requires currentPassword + unused TOTP code (step+1)
	rec, _ = doReq("POST", "/api/admin/auth/2fa/recovery-codes/regenerate", Object{"currentPassword": "wrong", "code": currCode}, sessionCookie)
	if rec.Code != 401 {
		t.Fatalf("expected 401 for wrong password, got %d", rec.Code)
	}
	nextCode, _ := generateTotpCodeForStep(secret, nowStep+1)
	rec, regenOut := doReq("POST", "/api/admin/auth/2fa/recovery-codes/regenerate", Object{"currentPassword": password, "code": nextCode}, sessionCookie)
	if rec.Code != 200 || integer(regenOut, "remainingRecoveryCodes") != recoveryCodeCount {
		t.Fatalf("regenerate failed: %d %v", rec.Code, regenOut)
	}
	newCodes, _ := regenOut["recoveryCodes"].([]any)
	newRecovery := newCodes[0].(string)

	// Old unused recovery code is now invalid; new recovery code works to disable 2FA
	rec, _ = doReq("POST", "/api/admin/auth/2fa/disable", Object{"currentPassword": password, "code": secondRecovery}, sessionCookie)
	if rec.Code != 400 {
		t.Fatalf("expected 400 for invalidated recovery code, got %d", rec.Code)
	}
	rec, disableOut := doReq("POST", "/api/admin/auth/2fa/disable", Object{"currentPassword": password, "code": newRecovery}, sessionCookie)
	if rec.Code != 200 || boolean(disableOut["enabled"]) {
		t.Fatalf("disable failed: %d %v", rec.Code, disableOut)
	}

	// Login now works directly without 2FA
	rec, finalLogin := doReq("POST", "/api/auth/login", Object{"username": username, "password": password}, nil)
	if rec.Code != 200 || finalLogin["requiresTwoFactor"] == true {
		t.Fatalf("expected direct login after disable, got %d %v", rec.Code, finalLogin)
	}
}
