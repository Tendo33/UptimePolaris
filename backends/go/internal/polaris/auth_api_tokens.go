package polaris

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const apiTokenKind = "admin_api_token"
const apiTokenPath = "/api/admin/auth/tokens"

var apiTokenPattern = regexp.MustCompile(`^upa_([a-f0-9-]{36})\.[\w-]{43}$`)
var invalidTokenName = regexp.MustCompile(`[\x00-\x1f\x7f]`)

// Match registered route patterns. New operations are denied unless explicitly granted.
// 按已注册的路由授权，新增操作默认不开放。
var apiPermissions = map[string]string{
	"GET /api/overview":                            "read",
	"GET /api/monitors":                            "read",
	"GET /api/admin/agents":                        "read",
	"GET /api/admin/agent-latency-targets":         "read",
	"POST /api/monitors":                           "monitors:write",
	"PUT /api/monitors/{id}":                       "monitors:write",
	"DELETE /api/monitors/{id}":                    "monitors:write",
	"POST /api/admin/agents/{id}/rename":           "agents:write",
	"POST /api/admin/agents/{id}/active":           "agents:write",
	"POST /api/admin/agents/{id}/probe":            "agents:write",
	"DELETE /api/admin/agents/{id}":                "agents:write",
	"POST /api/admin/agent-latency-targets":        "agents:write",
	"PUT /api/admin/agent-latency-targets/{id}":    "agents:write",
	"DELETE /api/admin/agent-latency-targets/{id}": "agents:write",
}

type apiScopesKey struct{}

func apiScopes(r *http.Request) []string {
	scopes, _ := r.Context().Value(apiScopesKey{}).([]string)
	return scopes
}

func tokenFields(row Object, fields ...string) Object {
	result := Object{}
	for _, key := range fields {
		if v, exists := row[key]; exists {
			result[key] = v
		}
	}
	return result
}

func tokenMonitorView(row Object) Object {
	return tokenFields(row, "id", "num_id", "name", "type", "active", "group_id", "agent_id", "interval_sec", "timeout_ms", "warn_days", "st", "checked_at", "v", "daysLeft", "uptime", "has_history")
}

func (a *App) apiTokenRoutes() {
	a.route("GET "+apiTokenPath, false, func(w http.ResponseWriter, r *http.Request) error {
		rows, err := a.store.list(r.Context(), apiTokenKind)
		if err != nil {
			return err
		}
		for i, row := range rows {
			rows[i] = tokenFields(row, "id", "name", "scopes", "created_at", "expires_at", "last_used_at")
		}
		sort.Slice(rows, func(i, j int) bool {
			if integer(rows[i], "created_at") == integer(rows[j], "created_at") {
				return str(rows[i], "id") < str(rows[j], "id")
			}
			return integer(rows[i], "created_at") > integer(rows[j], "created_at")
		})
		respond(w, 200, Object{"tokens": rows})
		return nil
	})
	a.route("POST "+apiTokenPath, false, func(w http.ResponseWriter, r *http.Request) error {
		b, err := body(r)
		if err != nil {
			return err
		}
		name := strings.TrimSpace(str(b, "name"))
		now, expires := time.Now().Unix(), integer(b, "expires_at")
		requested := stringsOf(b["scopes"])
		scopes := []string{}
		for _, scope := range []string{"read", "monitors:write", "agents:write"} {
			if contains(requested, scope) {
				scopes = append(scopes, scope)
			}
		}
		if name == "" || utf8.RuneCountInString(name) > 80 || invalidTokenName.MatchString(name) ||
			expires <= now || expires > 253402300799 || number(b["expires_at"]) != float64(expires) ||
			!contains(scopes, "read") || len(scopes) != len(array(b["scopes"])) {
			return failure("invalid_request", 400)
		}
		id := uuid()
		var entropy [32]byte
		rand.Read(entropy[:])
		secret := "upa_" + id + "." + base64.RawURLEncoding.EncodeToString(entropy[:])
		item := Object{"id": id, "name": name, "scopes": scopes, "created_at": now, "expires_at": expires, "last_used_at": nil}
		stored := clone(item)
		stored["token_hash"] = digest(secret)
		if err = a.store.put(r.Context(), apiTokenKind, id, stored); err != nil {
			return err
		}
		respond(w, 201, Object{"item": item, "token": secret})
		return nil
	})
	a.route("DELETE "+apiTokenPath+"/{id}", false, func(w http.ResponseWriter, r *http.Request) error {
		result, err := a.store.db.ExecContext(r.Context(), a.store.query("DELETE FROM polaris_documents WHERE kind=? AND id=?"), apiTokenKind, r.PathValue("id"))
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return failure("not_found", 404)
		}
		respond(w, 200, Object{"ok": true})
		return nil
	})
}

// Explicit script credentials must not inherit the browser session or external identity.
// 显式脚本凭据不继承浏览器会话或外部身份。
func (a *App) authorizeRoute(r *http.Request, pattern string, public bool) (*http.Request, error) {
	if public && !strings.HasPrefix(r.URL.Path, "/api/auth/") {
		return r, nil
	}
	if a.bearer(r) {
		return r, nil
	}
	scheme, secret, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	secret = strings.TrimSpace(secret)
	if strings.EqualFold(scheme, "Bearer") && (!public || strings.HasPrefix(secret, "upa_")) {
		return a.authorizeAPIToken(r, secret, pattern)
	}
	if public || a.user(r) != nil {
		return r, nil
	}
	return nil, failure("unauthorized", 401)
}

func (a *App) authorizeAPIToken(r *http.Request, secret, pattern string) (*http.Request, error) {
	match := apiTokenPattern.FindStringSubmatch(secret)
	if match == nil {
		return nil, failure("unauthorized", 401)
	}
	id := match[1]
	row, err := a.store.get(r.Context(), apiTokenKind, id)
	if err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	if row == nil || integer(row, "expires_at") <= now || !constantEqual(str(row, "token_hash"), digest(secret)) {
		return nil, failure("unauthorized", 401)
	}
	required, ok := apiPermissions[pattern]
	scopes := stringsOf(row["scopes"])
	if !ok || !contains(scopes, required) || r.Method == http.MethodHead {
		return nil, failure("insufficient_scope", 403)
	}
	if integer(row, "last_used_at") <= now-60 {
		// A conditional UPDATE avoids a write lock on every read and cannot recreate a revoked token.
		// 条件更新避免每次读取都抢写锁，也不会重新创建已撤销的令牌。
		row["last_used_at"] = now
		query := "UPDATE polaris_documents SET data=?,updated_at=? WHERE kind=? AND id=? AND COALESCE(CAST(" + a.store.jsonField("last_used_at") + " AS BIGINT),0)<=?"
		if _, err := a.store.db.ExecContext(r.Context(), a.store.query(query), encode(row), now, apiTokenKind, id, now-60); err != nil {
			return nil, err
		}
	}
	return r.WithContext(context.WithValue(r.Context(), apiScopesKey{}, scopes)), nil
}
