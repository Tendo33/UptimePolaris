package polaris

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	totpDigits               = 6
	totpPeriodSec            = 30
	totpWindow               = 1
	totpIssuer               = "Uptime Polaris"
	recoveryCodeCount        = 8
	twoFactorChallengeTTLSec = 300
	twoFactorMaxAttempts     = 5
	totpCryptoDomain         = "uptime-polaris-totp-secret-v1"
	recoveryAlphabet         = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
)

var (
	totpCodePattern     = regexp.MustCompile(`^\d{6}$`)
	recoveryCodePattern = regexp.MustCompile(`^[A-Z2-9]{8}$`)
	base32NoPad         = base32.StdEncoding.WithPadding(base32.NoPadding)
)

func generateTotpSecret() (string, error) {
	raw := make([]byte, 20)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return base32NoPad.EncodeToString(raw), nil
}

func decodeBase32Secret(input string) ([]byte, bool) {
	cleaned := strings.NewReplacer(" ", "", "\t", "", "\n", "", "\r", "", "-", "").Replace(input)
	cleaned = strings.TrimRight(strings.ToUpper(cleaned), "=")
	if cleaned == "" {
		return nil, false
	}
	raw, err := base32NoPad.DecodeString(cleaned)
	if err != nil || len(raw) == 0 {
		return nil, false
	}
	return raw, true
}

func buildOtpauthURI(secret, accountName, issuer string) string {
	label := url.PathEscape(issuer) + ":" + url.PathEscape(accountName)
	params := url.Values{}
	params.Set("secret", secret)
	params.Set("issuer", issuer)
	params.Set("algorithm", "SHA1")
	params.Set("digits", fmt.Sprintf("%d", totpDigits))
	params.Set("period", fmt.Sprintf("%d", totpPeriodSec))
	return "otpauth://totp/" + label + "?" + params.Encode()
}

func generateTotpCodeForStep(secret string, step int64) (string, error) {
	if step < 0 {
		return "", fmt.Errorf("invalid totp step")
	}
	key, ok := decodeBase32Secret(secret)
	if !ok {
		return "", fmt.Errorf("invalid totp secret")
	}
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(step))
	mac := hmac.New(sha1.New, key)
	mac.Write(counter[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	code := (uint32(sum[offset]&0x7f) << 24) |
		(uint32(sum[offset+1]) << 16) |
		(uint32(sum[offset+2]) << 8) |
		uint32(sum[offset+3])
	return fmt.Sprintf("%06d", code%1000000), nil
}

func normalizeTotpCode(input string) (string, bool) {
	cleaned := strings.Join(strings.Fields(input), "")
	if !totpCodePattern.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func verifyTotpCode(secret, code string, nowSec, lastUsedStep int64) (int64, bool) {
	normalized, ok := normalizeTotpCode(code)
	if !ok {
		return 0, false
	}
	currentStep := nowSec / totpPeriodSec
	matchedStep := int64(-1)
	for delta := int64(-totpWindow); delta <= totpWindow; delta++ {
		candidate := currentStep + delta
		if candidate < 0 || candidate <= lastUsedStep {
			continue
		}
		expected, err := generateTotpCodeForStep(secret, candidate)
		if err != nil {
			return 0, false
		}
		if constantEqual(expected, normalized) && matchedStep == -1 {
			matchedStep = candidate
		}
	}
	if matchedStep == -1 {
		return 0, false
	}
	return matchedStep, true
}

func generateRecoveryCodes(count int) ([]string, error) {
	codes := make([]string, 0, count)
	buf := make([]byte, 8)
	for i := 0; i < count; i++ {
		if _, err := rand.Read(buf); err != nil {
			return nil, err
		}
		var b strings.Builder
		for j := 0; j < 8; j++ {
			b.WriteByte(recoveryAlphabet[buf[j]&31])
		}
		raw := b.String()
		codes = append(codes, raw[:4]+"-"+raw[4:])
	}
	return codes, nil
}

func normalizeRecoveryCode(input string) (string, bool) {
	cleaned := strings.NewReplacer(" ", "", "\t", "", "\n", "", "\r", "", "-", "").Replace(input)
	cleaned = strings.ToUpper(cleaned)
	if !recoveryCodePattern.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func hashRecoveryCode(userID, code string) (string, bool) {
	normalized, ok := normalizeRecoveryCode(code)
	if !ok {
		return "", false
	}
	return digest(userID + ":" + normalized), true
}

func hashRecoveryCodes(userID string, codes []string) []string {
	hashes := make([]string, 0, len(codes))
	for _, code := range codes {
		if h, ok := hashRecoveryCode(userID, code); ok {
			hashes = append(hashes, h)
		}
	}
	return hashes
}

func recoveryHashesFromObject(o Object) []string {
	if o == nil {
		return nil
	}
	raw, ok := o["recovery_codes"].([]any)
	if !ok {
		if typed, ok := o["recovery_codes"].([]string); ok {
			return append([]string(nil), typed...)
		}
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok && len(s) == 64 {
			out = append(out, s)
		}
	}
	return out
}

func consumeRecoveryCode(userID, code string, stored []string) ([]string, bool) {
	candidate, ok := hashRecoveryCode(userID, code)
	if !ok || len(stored) == 0 {
		return nil, false
	}
	matchIdx := -1
	for i, h := range stored {
		if constantEqual(h, candidate) && matchIdx == -1 {
			matchIdx = i
		}
	}
	if matchIdx == -1 {
		return nil, false
	}
	remaining := make([]string, 0, len(stored)-1)
	remaining = append(remaining, stored[:matchIdx]...)
	remaining = append(remaining, stored[matchIdx+1:]...)
	return remaining, true
}

func (a *App) totpCipher(ctx context.Context, create bool) (cipher.AEAD, error) {
	material, err := a.aiKey(ctx, create)
	if err != nil {
		return nil, failure("two_factor_key_unavailable", 503)
	}
	key, err := hkdf.Key(sha256.New, material, []byte(totpCryptoDomain), "totp-secret", 32)
	if err != nil {
		return nil, failure("two_factor_key_unavailable", 503)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, failure("two_factor_key_unavailable", 503)
	}
	return cipher.NewGCM(block)
}

func (a *App) encryptTotpSecret(ctx context.Context, secret, userID string) (string, error) {
	aead, err := a.totpCipher(ctx, true)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", failure("two_factor_key_unavailable", 503)
	}
	encrypted := aead.Seal(nil, nonce, []byte(secret), []byte(totpCryptoDomain+":"+userID))
	return "v1." + base64.StdEncoding.EncodeToString(nonce) + "." + base64.StdEncoding.EncodeToString(encrypted), nil
}

func (a *App) decryptTotpSecret(ctx context.Context, value, userID string) (string, error) {
	parts := strings.Split(value, ".")
	if len(parts) != 3 || parts[0] != "v1" {
		return "", failure("two_factor_decryption_failed", 503)
	}
	aead, err := a.totpCipher(ctx, false)
	if err != nil {
		return "", err
	}
	nonce, e1 := base64.StdEncoding.DecodeString(parts[1])
	encrypted, e2 := base64.StdEncoding.DecodeString(parts[2])
	if e1 != nil || e2 != nil || len(nonce) != aead.NonceSize() {
		return "", failure("two_factor_decryption_failed", 503)
	}
	plain, err := aead.Open(nil, nonce, encrypted, []byte(totpCryptoDomain+":"+userID))
	if err != nil {
		return "", failure("two_factor_decryption_failed", 503)
	}
	return string(plain), nil
}

func (a *App) requireLocalAdmin(r *http.Request) (Object, error) {
	u := a.user(r)
	if u == nil {
		return nil, failure("unauthorized", 401)
	}
	if str(u, "auth_provider") != "" {
		return nil, failure("external_account_managed", 403)
	}
	return u, nil
}

func (a *App) createTwoFactorChallenge(ctx context.Context, userID string) (string, int64, error) {
	challengeToken := token(32)
	now := time.Now().Unix()
	expiresAt := now + twoFactorChallengeTTLSec
	err := a.store.mutateDomain(ctx, domainAccounts, func(t *transaction) error {
		return t.put("two_factor_challenge", digest(challengeToken), Object{
			"user_id":    userID,
			"created_at": now,
			"expires_at": expiresAt,
			"attempts":   0,
		})
	})
	return challengeToken, expiresAt, err
}

func (a *App) twoFactorRoutes() {
	a.route("POST /api/auth/2fa/verify", true, func(w http.ResponseWriter, r *http.Request) error {
		b, err := body(r)
		if err != nil {
			return err
		}
		challengeToken := strings.TrimSpace(str(b, "challengeToken"))
		code := strings.TrimSpace(str(b, "code"))
		if challengeToken == "" || code == "" {
			return failure("invalid_request", 400)
		}

		now := time.Now().Unix()
		ipKey := digest("2fa-ip:" + a.clientIP(r))
		settings, err := a.settings(r.Context())
		if err != nil {
			return err
		}
		window := int64(number(settings["security.loginWindowSec"]))
		maxAttempts := int64(number(settings["security.loginMaxAttempts"]))

		locked := false
		if err = a.store.mutateDomain(r.Context(), domainAccounts, func(t *transaction) error {
			limit, e := t.get("login_limit", ipKey)
			if e != nil {
				return e
			}
			if limit == nil || now-integer(limit, "started") >= window {
				limit = Object{"started": now, "count": 0}
			}
			if integer(limit, "count") >= maxAttempts {
				locked = true
				return nil
			}
			limit["count"] = integer(limit, "count") + 1
			return t.put("login_limit", ipKey, limit)
		}); err != nil {
			return err
		}
		if locked {
			return failure("too_many_attempts", 429)
		}

		tokenHash := digest(challengeToken)
		var verifiedUser Object
		err = a.store.mutateDomain(r.Context(), domainAccounts, func(t *transaction) error {
			challenge, e := t.get("two_factor_challenge", tokenHash)
			if e != nil {
				return e
			}
			if challenge == nil || integer(challenge, "expires_at") <= now {
				if challenge != nil {
					_ = t.remove("two_factor_challenge", tokenHash)
				}
				return failure("two_factor_challenge_expired", 401)
			}
			attempts := integer(challenge, "attempts")
			if attempts >= twoFactorMaxAttempts {
				_ = t.remove("two_factor_challenge", tokenHash)
				return failure("too_many_attempts", 429)
			}

			userID := str(challenge, "user_id")
			u, e := t.get("user", userID)
			if e != nil {
				return e
			}
			totpRec, e := t.get("user_totp", userID)
			if e != nil {
				return e
			}
			if u == nil || totpRec == nil || !boolean(totpRec["enabled"]) {
				_ = t.remove("two_factor_challenge", tokenHash)
				return failure("two_factor_challenge_expired", 401)
			}

			verified := false
			if _, isTotp := normalizeTotpCode(code); isTotp {
				secret, decErr := a.decryptTotpSecret(r.Context(), str(totpRec, "secret_ciphertext"), userID)
				if decErr != nil {
					return decErr
				}
				lastStep := int64(-1)
				if _, has := totpRec["last_used_step"]; has {
					lastStep = integer(totpRec, "last_used_step")
				}
				if step, ok := verifyTotpCode(secret, code, now, lastStep); ok {
					totpRec["last_used_step"] = step
					totpRec["updated_at"] = now
					if e := t.put("user_totp", userID, totpRec); e != nil {
						return e
					}
					verified = true
				}
			} else {
				remaining, ok := consumeRecoveryCode(userID, code, recoveryHashesFromObject(totpRec))
				if ok {
					totpRec["recovery_codes"] = remaining
					totpRec["updated_at"] = now
					if e := t.put("user_totp", userID, totpRec); e != nil {
						return e
					}
					verified = true
				}
			}

			if !verified {
				if attempts+1 >= twoFactorMaxAttempts {
					_ = t.remove("two_factor_challenge", tokenHash)
				} else {
					challenge["attempts"] = attempts + 1
					_ = t.put("two_factor_challenge", tokenHash, challenge)
				}
				return failure("invalid_two_factor_code", 401)
			}

			if e := t.remove("two_factor_challenge", tokenHash); e != nil {
				return e
			}
			_ = t.remove("login_limit", ipKey)
			verifiedUser = u
			return nil
		})
		if err != nil {
			return err
		}

		expires, err := a.createSession(w, r, str(verifiedUser, "id"))
		if err != nil {
			return err
		}
		respond(w, 200, Object{"ok": true, "user": publicUser(verifiedUser), "expiresAt": expires})
		return nil
	})

	a.route("GET /api/admin/auth/2fa/status", false, func(w http.ResponseWriter, r *http.Request) error {
		u, err := a.requireLocalAdmin(r)
		if err != nil {
			return err
		}
		totpRec, err := a.store.get(r.Context(), "user_totp", str(u, "id"))
		if err != nil {
			return err
		}
		enabled := totpRec != nil && boolean(totpRec["enabled"])
		remaining := 0
		var enabledAt any = nil
		if enabled {
			remaining = len(recoveryHashesFromObject(totpRec))
			if v := integer(totpRec, "enabled_at"); v > 0 {
				enabledAt = v
			}
		}
		respond(w, 200, Object{
			"enabled":                enabled,
			"remainingRecoveryCodes": remaining,
			"enabledAt":              enabledAt,
		})
		return nil
	})

	a.route("POST /api/admin/auth/2fa/setup", false, func(w http.ResponseWriter, r *http.Request) error {
		u, err := a.requireLocalAdmin(r)
		if err != nil {
			return err
		}
		userID := str(u, "id")
		secret, err := generateTotpSecret()
		if err != nil {
			return err
		}
		ciphertext, err := a.encryptTotpSecret(r.Context(), secret, userID)
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		err = a.store.mutateDomain(r.Context(), domainAccounts, func(t *transaction) error {
			existing, e := t.get("user_totp", userID)
			if e != nil {
				return e
			}
			if existing != nil && boolean(existing["enabled"]) {
				return failure("two_factor_already_enabled", 409)
			}
			return t.put("user_totp", userID, Object{
				"enabled":           false,
				"secret_ciphertext": ciphertext,
				"recovery_codes":    []string{},
				"last_used_step":    int64(-1),
				"enabled_at":        nil,
				"created_at":        now,
				"updated_at":        now,
			})
		})
		if err != nil {
			return err
		}
		username := str(u, "username")
		respond(w, 200, Object{
			"secret":      secret,
			"otpauthUri":  buildOtpauthURI(secret, username, totpIssuer),
			"issuer":      totpIssuer,
			"accountName": username,
			"period":      totpPeriodSec,
			"digits":      totpDigits,
		})
		return nil
	})

	a.route("POST /api/admin/auth/2fa/enable", false, func(w http.ResponseWriter, r *http.Request) error {
		u, err := a.requireLocalAdmin(r)
		if err != nil {
			return err
		}
		b, err := body(r)
		if err != nil {
			return err
		}
		code, ok := b["code"].(string)
		if !ok {
			return failure("invalid_request", 400)
		}
		userID := str(u, "id")
		now := time.Now().Unix()
		var recoveryCodes []string
		err = a.store.mutateDomain(r.Context(), domainAccounts, func(t *transaction) error {
			rec, e := t.get("user_totp", userID)
			if e != nil {
				return e
			}
			if rec == nil {
				return failure("two_factor_setup_required", 400)
			}
			if boolean(rec["enabled"]) {
				return failure("two_factor_already_enabled", 409)
			}
			secret, decErr := a.decryptTotpSecret(r.Context(), str(rec, "secret_ciphertext"), userID)
			if decErr != nil {
				return decErr
			}
			step, ok := verifyTotpCode(secret, code, now, -1)
			if !ok {
				return failure("invalid_two_factor_code", 400)
			}
			codes, genErr := generateRecoveryCodes(recoveryCodeCount)
			if genErr != nil {
				return genErr
			}
			recoveryCodes = codes
			rec["enabled"] = true
			rec["recovery_codes"] = hashRecoveryCodes(userID, codes)
			rec["last_used_step"] = step
			rec["enabled_at"] = now
			rec["updated_at"] = now
			return t.put("user_totp", userID, rec)
		})
		if err != nil {
			return err
		}
		respond(w, 200, Object{
			"ok":                     true,
			"enabled":                true,
			"recoveryCodes":          recoveryCodes,
			"remainingRecoveryCodes": len(recoveryCodes),
		})
		return nil
	})

	a.route("POST /api/admin/auth/2fa/disable", false, func(w http.ResponseWriter, r *http.Request) error {
		u, err := a.requireLocalAdmin(r)
		if err != nil {
			return err
		}
		b, err := body(r)
		if err != nil {
			return err
		}
		currentPassword, ok1 := b["currentPassword"].(string)
		code, ok2 := b["code"].(string)
		if !ok1 || !ok2 {
			return failure("invalid_request", 400)
		}
		if !verifyPassword(currentPassword, str(u, "password_hash")) {
			return failure("invalid_credentials", 401)
		}
		userID := str(u, "id")
		now := time.Now().Unix()
		err = a.store.mutateDomain(r.Context(), domainAccounts, func(t *transaction) error {
			rec, e := t.get("user_totp", userID)
			if e != nil {
				return e
			}
			if rec == nil || !boolean(rec["enabled"]) {
				return failure("two_factor_not_enabled", 400)
			}
			verified := false
			if _, isTotp := normalizeTotpCode(code); isTotp {
				secret, decErr := a.decryptTotpSecret(r.Context(), str(rec, "secret_ciphertext"), userID)
				if decErr != nil {
					return decErr
				}
				lastStep := int64(-1)
				if _, has := rec["last_used_step"]; has {
					lastStep = integer(rec, "last_used_step")
				}
				_, verified = verifyTotpCode(secret, code, now, lastStep)
			} else {
				_, verified = consumeRecoveryCode(userID, code, recoveryHashesFromObject(rec))
			}
			if !verified {
				return failure("invalid_two_factor_code", 400)
			}
			if e := t.remove("user_totp", userID); e != nil {
				return e
			}
			challenges, e := t.list("two_factor_challenge")
			if e != nil {
				return e
			}
			for _, ch := range challenges {
				if str(ch, "user_id") == userID {
					_, e = t.tx.Exec(t.store.query(`DELETE FROM polaris_documents WHERE kind='two_factor_challenge' AND data=?`), encode(ch))
					if e != nil {
						return e
					}
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		respond(w, 200, Object{"ok": true, "enabled": false})
		return nil
	})

	a.route("POST /api/admin/auth/2fa/recovery-codes/regenerate", false, func(w http.ResponseWriter, r *http.Request) error {
		u, err := a.requireLocalAdmin(r)
		if err != nil {
			return err
		}
		b, err := body(r)
		if err != nil {
			return err
		}
		currentPassword, ok1 := b["currentPassword"].(string)
		code, ok2 := b["code"].(string)
		if !ok1 || !ok2 {
			return failure("invalid_request", 400)
		}
		if !verifyPassword(currentPassword, str(u, "password_hash")) {
			return failure("invalid_credentials", 401)
		}
		userID := str(u, "id")
		now := time.Now().Unix()
		var recoveryCodes []string
		err = a.store.mutateDomain(r.Context(), domainAccounts, func(t *transaction) error {
			rec, e := t.get("user_totp", userID)
			if e != nil {
				return e
			}
			if rec == nil || !boolean(rec["enabled"]) {
				return failure("two_factor_not_enabled", 400)
			}
			secret, decErr := a.decryptTotpSecret(r.Context(), str(rec, "secret_ciphertext"), userID)
			if decErr != nil {
				return decErr
			}
			lastStep := int64(-1)
			if _, has := rec["last_used_step"]; has {
				lastStep = integer(rec, "last_used_step")
			}
			step, ok := verifyTotpCode(secret, code, now, lastStep)
			if !ok {
				return failure("invalid_two_factor_code", 400)
			}
			codes, genErr := generateRecoveryCodes(recoveryCodeCount)
			if genErr != nil {
				return genErr
			}
			recoveryCodes = codes
			rec["recovery_codes"] = hashRecoveryCodes(userID, codes)
			rec["last_used_step"] = step
			rec["updated_at"] = now
			return t.put("user_totp", userID, rec)
		})
		if err != nil {
			return err
		}
		respond(w, 200, Object{
			"ok":                     true,
			"recoveryCodes":          recoveryCodes,
			"remainingRecoveryCodes": len(recoveryCodes),
		})
		return nil
	})
}
