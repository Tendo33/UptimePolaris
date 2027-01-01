package polaris

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed notification-copy.json
var notificationCopyJSON []byte
var notificationCopy = func() map[string]Object {
	var copy map[string]Object
	if e := json.Unmarshal(notificationCopyJSON, &copy); e != nil {
		panic(e)
	}
	return copy
}()
var notificationTypes = []string{"telegram", "feishu", "slack", "discord", "webhook", "apprise", "serverchan", "qqbot", "smtp"}
var (
	qqBotTokenURL   = "https://bots.qq.com/app/getAppAccessToken"
	qqBotAPIBaseURL = "https://api.sgroup.qq.com"
	qqBotTargetRe   = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

func notificationConfigError(kind string, config Object) string {
	if value, ok := config["language"]; ok && notificationCopy[fmt.Sprint(value)] == nil {
		return "notification_language_invalid"
	}
	required := func(key, code string) string {
		if strings.TrimSpace(str(config, key)) == "" {
			return code
		}
		return ""
	}
	switch kind {
	case "smtp":
		if !validMailConfig(config) {
			return "smtp_invalid"
		}
		return ""
	case "telegram":
		if code := required("bot_token", "telegram_token_required"); code != "" {
			return code
		}
		return required("chat_id", "telegram_chat_required")
	case "serverchan":
		if str(config, "sendkey") == "" {
			return "serverchan_key_required"
		}
		if !regexp.MustCompile(`^sctp\d+t[A-Za-z0-9_-]+$`).MatchString(str(config, "sendkey")) {
			return "serverchan_key_invalid"
		}
		return ""
	case "qqbot":
		if code := required("app_id", "qqbot_app_id_required"); code != "" {
			return code
		}
		if code := required("client_secret", "qqbot_client_secret_required"); code != "" {
			return code
		}
		targetType := strings.TrimSpace(str(config, "target_type"))
		if !contains([]string{"group", "c2c", "channel"}, targetType) {
			return "qqbot_target_type_invalid"
		}
		targetID := strings.TrimSpace(str(config, "target_id"))
		if targetID == "" {
			return "qqbot_target_id_required"
		}
		if !qqBotTargetRe.MatchString(targetID) {
			return "qqbot_target_id_invalid"
		}
		return ""
	default:
		key := "url"
		if contains([]string{"feishu", "slack", "discord"}, kind) {
			key = "webhook_url"
		}
		if str(config, key) == "" {
			return kind + "_url_required"
		}
		u, e := url.Parse(str(config, key))
		if e != nil || u.Scheme != "https" || u.Host == "" {
			return kind + "_url_invalid"
		}
		if kind == "apprise" && str(config, "key") == "" && str(config, "urls") == "" {
			return "apprise_urls_required"
		}
		return ""
	}
}

func (a *App) notificationRoutes() {
	a.route("POST /api/notifications/resolve", false, a.notificationResolve)
	a.route("GET /api/notifications", false, func(w http.ResponseWriter, r *http.Request) error {
		rows, e := a.store.list(r.Context(), "notification")
		if e != nil {
			return e
		}
		channels := make([]Object, 0, len(rows))
		for _, row := range rows {
			channel := Object{}
			for _, field := range []string{"id", "name", "type", "config", "outbound_proxy", "group_ids", "active", "event_kinds", "source_types", "created_at", "updated_at"} {
				if value, exists := row[field]; exists {
					channel[field] = value
				}
			}
			if str(row, "type") == "smtp" {
				cfg := clone(object(row["config"]))
				channel["password_set"] = str(cfg, "password_ciphertext") != ""
				delete(cfg, "password")
				delete(cfg, "password_ciphertext")
				channel["config"] = cfg
			}
			channels = append(channels, channel)
		}
		respond(w, 200, Object{"channels": channels})
		return nil
	})
	for _, method := range []string{"POST", "PUT", "DELETE"} {
		pattern := method + " /api/notifications"
		if method != "POST" {
			pattern += "/{id}"
		}
		a.route(pattern, false, a.notificationWrite)
	}
	a.route("POST /api/notifications/{id}/test", false, func(w http.ResponseWriter, r *http.Request) error {
		channel, e := a.store.get(r.Context(), "notification", r.PathValue("id"))
		if e != nil {
			return e
		}
		if channel == nil {
			return failure("not_found", 404)
		}
		copy := notificationCopy[str(object(channel["config"]), "language")]
		if copy == nil {
			copy = notificationCopy["en-US"]
		}
		event := Object{"monitorName": copy["testName"], "monitorTarget": "https://example.com", "monitorType": "http", "status": 0, "prevStatus": 1, "message": copy["testBody"], "at": time.Now().Unix()}
		result, err := a.sendNotification(r.Context(), channel, event)
		if err != nil {
			return err
		}
		respond(w, 200, result)
		return nil
	})
	a.route("GET /api/notifications/deliveries", false, func(w http.ResponseWriter, r *http.Request) error {
		rows, e := a.store.list(r.Context(), "delivery")
		if e != nil {
			return e
		}
		sort.Slice(rows, func(i, j int) bool { return integer(rows[i], "created_at") > integer(rows[j], "created_at") })
		if limit := queryLimit(r, 20, 100); len(rows) > limit {
			rows = rows[:limit]
		}
		respond(w, 200, Object{"deliveries": rows})
		return nil
	})
	a.route("GET /api/notifications/stats", false, a.notificationStats)
}

// 渠道与待投递记录在同一事务删除，避免留下孤立重试。
// Remove channels and pending deliveries in one transaction to avoid orphaned retries.
func deleteNotification(t *transaction, id string) error {
	if e := t.remove("notification", id); e != nil {
		return e
	}
	for _, kind := range []string{"delivery", "outbox"} {
		records, e := t.list(kind)
		if e != nil {
			return e
		}
		for _, record := range records {
			if str(record, "channel_id") != id {
				continue
			}
			if e = t.remove(kind, str(record, "id")); e != nil {
				return e
			}
		}
	}
	return nil
}

func writeNotification(t *transaction, id string, row, input Object, material []byte) error {
	if !knownFields(input, []string{"name", "type", "config", "outbound_proxy", "group_ids", "active", "event_kinds", "source_types"}) {
		return failure("invalid_request", 400)
	}
	previousType := str(row, "type")
	previous := object(row["config"])
	if row == nil {
		row = Object{"id": id, "name": "", "type": "", "config": Object{}, "group_ids": []string{}, "active": 1, "created_at": time.Now().Unix()}
	}
	for _, key := range []string{"name", "type", "config", "outbound_proxy", "group_ids", "active", "event_kinds", "source_types"} {
		if v, exists := input[key]; exists {
			row[key] = v
		}
	}
	for _, key := range []string{"event_kinds", "source_types"} {
		if raw, exists := input[key]; exists {
			values, ok := raw.([]any)
			if !ok || len(values) > 100 {
				return failure("notification_scope_invalid", 400)
			}
			seen := map[string]bool{}
			for _, raw := range values {
				value, ok := raw.(string)
				if !ok || value == "" || len(value) > 64 || seen[value] {
					return failure("notification_scope_invalid", 400)
				}
				seen[value] = true
				if key == "event_kinds" && !contains([]string{"monitor_state", "ai_state", "agent_resource", "subscription_sync"}, value) || key == "source_types" && !contains([]string{"local", "subscription"}, value) {
					return failure("notification_scope_invalid", 400)
				}
			}
		}
	}
	if strings.TrimSpace(str(row, "name")) == "" || len(str(row, "name")) > 120 {
		return failure("name_required", 400)
	}
	if !contains(notificationTypes, str(row, "type")) {
		return failure("unsupported_type", 400)
	}
	config := object(row["config"])
	if config == nil {
		return failure("invalid_config", 400)
	}
	if _, exists := config["language"]; exists && notificationCopy[str(config, "language")] == nil {
		return failure("notification_language_invalid", 400)
	}
	smtpChannel := str(row, "type") == "smtp"
	if _, provided := input["config"]; smtpChannel && provided && !knownFields(config, []string{"host", "port", "encryption", "username", "password", "from", "to", "cc", "subject", "language"}) {
		return failure("smtp_invalid", 400)
	}
	clean := Object{}
	for k, v := range config {
		if s, ok := v.(string); ok {
			clean[k] = s
		} else if smtpChannel {
			port, numeric := v.(float64)
			if k != "port" || !numeric {
				return failure("smtp_invalid", 400)
			}
			clean[k] = strconv.FormatFloat(port, 'f', -1, 64)
		}
	}
	if previousType != "" && (previousType == "smtp") != smtpChannel {
		return failure("invalid_type", 400)
	}
	if smtpChannel {
		if !smtpAllowed(str(clean, "host"), smtpPort(clean)) {
			return failure("smtp_host_not_allowed", 400)
		}
		if _, provided := input["config"]; !provided || str(clean, "password") == "" {
			if smtpEndpoint(clean) != smtpEndpoint(previous) || str(clean, "username") != str(previous, "username") {
				return failure("smtp_password_required", 400)
			}
			password, err := openSMTP(id, previous, material)
			if err != nil {
				return failure("smtp_password_required", 400)
			}
			clean["password"] = password
		}
		delete(clean, "password_ciphertext")
	}
	if code := notificationConfigError(str(row, "type"), clean); code != "" {
		return failure(code, 400)
	}
	if smtpChannel && sealSMTP(id, clean, material) != nil {
		return failure("smtp_key_unavailable", 503)
	}
	row["config"] = clean
	if e := validateNotificationGroups(t, stringsOf(row["group_ids"])); e != nil {
		return e
	}
	row["updated_at"] = time.Now().Unix()
	return t.put("notification", id, row)
}

func validateNotificationGroups(t *transaction, ids []string) error {
	for _, id := range ids {
		group, e := t.get("group", id)
		if e != nil {
			return e
		}
		if group == nil {
			return failure("group_not_found", 400)
		}
	}
	return nil
}

func (a *App) notificationWrite(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	created := id == ""
	if created {
		id = uuid()
	}
	var input Object
	var e error
	if r.Method != "DELETE" {
		input, e = body(r)
		if e != nil {
			return e
		}
	}
	if _, ok := input["outbound_proxy"]; ok {
		if _, err := a.outbound.selectRoute(input, "outbound_proxy"); err != nil {
			return err
		}
	}
	// Key creation checks other credential stores before the write transaction.
	// 在写事务之前检查其他凭据并初始化密钥。
	var material []byte
	if created && str(input, "type") == "smtp" {
		material, e = a.aiKey(r.Context(), true)
		if e != nil {
			return failure("smtp_key_unavailable", 503)
		}
	}
	e = a.store.mutateDomain(r.Context(), domainNotifications, func(t *transaction) error {
		row, e := t.getForUpdate("notification", id)
		if e != nil {
			return e
		}
		if !created && row == nil {
			return failure("not_found", 404)
		}
		if r.Method == "DELETE" {
			return deleteNotification(t, id)
		}
		if _, supplied := input["outbound_proxy"]; !supplied && boolean(input["active"]) {
			if _, err := a.outbound.selectRoute(row, "outbound_proxy"); err != nil {
				return err
			}
		}
		if !created && str(row, "type") == "smtp" {
			// A missing key must not prevent pausing a channel.
			if len(input) == 1 && input["active"] == float64(0) {
				row["active"] = 0
				row["updated_at"] = time.Now().Unix()
				return t.put("notification", id, row)
			}
			material, e = a.aiKey(r.Context(), false)
			if e != nil {
				return failure("smtp_key_unavailable", 503)
			}
		}
		return writeNotification(t, id, row, input, material)
	})
	if e != nil {
		return e
	}
	if created {
		respond(w, 201, Object{"id": id})
	} else {
		respond(w, 200, Object{"ok": true})
	}
	return nil
}

func formatCopy(template string, values map[string]string) string {
	pairs := make([]string, 0, len(values)*2)
	for key, value := range values {
		pairs = append(pairs, "{"+key+"}", value)
	}
	return strings.NewReplacer(pairs...).Replace(template)
}
func notificationMessage(event, config Object) (string, string) {
	copy := notificationCopy[str(config, "language")]
	if copy == nil {
		copy = notificationCopy["en-US"]
	}
	if event["eventKind"] == "subscription_sync" {
		titleKey, actionKey := "syncFailed", "syncActionFailed"
		if integer(event, "status") == 1 {
			titleKey, actionKey = "syncRecovered", "syncActionRecovered"
		}
		title := formatCopy(str(copy, titleKey), map[string]string{"name": str(event, "monitorName")})
		last := "—"
		if integer(event, "subscriptionLastSuccessAt") > 0 {
			last = time.Unix(integer(event, "subscriptionLastSuccessAt"), 0).UTC().Format("2006-01-02 15:04:05 UTC")
		}
		lines := []string{title, formatCopy(str(copy, "syncLastSuccess"), map[string]string{"value": last}), formatCopy(str(copy, "syncAffected"), map[string]string{"value": fmt.Sprint(integer(event, "subscriptionAffectedItems"))})}
		if str(event, "message") != "" {
			lines = append(lines, formatCopy(str(copy, "detail"), map[string]string{"value": str(event, "message")}))
		}
		lines = append(lines, formatCopy(str(copy, "action"), map[string]string{"value": str(copy, actionKey)}), formatCopy(str(copy, "time"), map[string]string{"value": time.Unix(integer(event, "at"), 0).UTC().Format("2006-01-02 15:04:05 UTC")}))
		return title, strings.Join(lines, "\n")
	}
	states := []string{str(copy, "down"), str(copy, "up"), str(copy, "warn")}
	status := int(integer(event, "status"))
	if status < 0 || status > 2 {
		status = 2
	}
	template := str(copy, "headline")
	transition := formatCopy(str(copy, "firstState"), map[string]string{"state": states[status]})
	if event["prevStatus"] == nil {
		template = str(copy, "firstHeadline")
	} else {
		previous := int(integer(event, "prevStatus"))
		if previous < 0 || previous > 2 {
			previous = 2
		}
		transition = states[previous] + " -> " + states[status]
		if status == 1 && previous == 0 {
			template = str(copy, "recovered")
		}
	}
	title := formatCopy(template, map[string]string{"name": str(event, "monitorName"), "state": states[status]})
	actionKey := "actionWarn"
	if status == 0 {
		actionKey = "actionDown"
	} else if status == 1 {
		actionKey = "actionUpCurrent"
		if event["prevStatus"] != nil && (integer(event, "prevStatus") == 0 || integer(event, "prevStatus") == 2) {
			actionKey = "actionUp"
		}
	}
	lines := []string{title, formatCopy(str(copy, "target"), map[string]string{"value": str(event, "monitorTarget")}), formatCopy(str(copy, "type"), map[string]string{"value": str(event, "monitorType")}), formatCopy(str(copy, "state"), map[string]string{"value": transition})}
	if str(event, "message") != "" {
		lines = append(lines, formatCopy(str(copy, "detail"), map[string]string{"value": str(event, "message")}))
	}
	if code := integer(event, "statusCode"); code > 0 {
		lines = append(lines, formatCopy(str(copy, "response"), map[string]string{"value": fmt.Sprint(code)}))
	}
	if value := event["latencyMs"]; value != nil {
		latency := number(value)
		if latency >= 0 && !math.IsNaN(latency) && !math.IsInf(latency, 0) {
			lines = append(lines, formatCopy(str(copy, "latency"), map[string]string{"value": fmt.Sprintf("%.0f ms", math.Round(latency))}))
		}
	}
	lines = append(lines, formatCopy(str(copy, "action"), map[string]string{"value": str(copy, actionKey)}))
	lines = append(lines, formatCopy(str(copy, "time"), map[string]string{"value": time.Unix(integer(event, "at"), 0).UTC().Format("2006-01-02 15:04:05 UTC")}))
	return title, strings.Join(lines, "\n")
}
func scrubNotificationText(message string, config Object, monitorTarget bool) string {
	secrets := map[string]struct{}{}
	redact := func(value string) {
		if value == "" {
			return
		}
		for _, variant := range []string{value, url.QueryEscape(value), url.PathEscape(value)} {
			secrets[variant] = struct{}{}
		}
	}
	for key, v := range config {
		value, ok := v.(string)
		if !ok || !contains([]string{"bot_token", "client_secret", "secret", "sendkey", "key", "url", "webhook_url", "urls"}, key) {
			continue
		}
		value = strings.TrimSpace(value)
		redact(value)
		if key != "url" && key != "webhook_url" && key != "urls" {
			continue
		}
		for _, part := range strings.FieldsFunc(value, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' }) {
			redact(part)
			address := part
			if !targetSchemePattern.MatchString(address) {
				address = "http://" + address
			}
			if u, err := url.Parse(address); err == nil {
				if u.User != nil {
					redact(u.User.Username())
					password, _ := u.User.Password()
					redact(password)
				}
				if !monitorTarget {
					for _, segment := range strings.Split(u.Path, "/") {
						if len(segment) >= 4 {
							redact(segment)
						}
					}
				}
				for _, values := range u.Query() {
					for _, secret := range values {
						redact(secret)
					}
				}
				redact(u.Fragment)
				if fragment, err := url.ParseQuery(u.Fragment); err == nil {
					for _, values := range fragment {
						for _, secret := range values {
							redact(secret)
						}
					}
				}
			}
		}
	}
	values := make([]string, 0, len(secrets))
	for secret := range secrets {
		values = append(values, secret)
	}
	sort.Slice(values, func(i, j int) bool { return len(values[i]) > len(values[j]) })
	patterns := []string{
		`(?i)\b[a-z][a-z0-9+.-]*://[^\s"'<>]+`,
		`\b\d{6,}:[A-Za-z0-9_-]{20,}\b`,
		`(?i)\bBearer\s+[^\s"']+`,
		`(?i)\bQQBot\s+[^\s"']+`,
		`(?i)\b(bot_token|client_secret|access_token|api_key|token|key|secret|password|sendkey)["']?\s*[:=]\s*["']?[^\s&,"'}]+`,
	}
	for _, value := range values {
		pattern := regexp.QuoteMeta(value)
		if len(value) <= 3 && regexp.MustCompile(`^\w+$`).MatchString(value) {
			pattern = `\b` + pattern + `\b`
		}
		patterns = append(patterns, pattern)
	}
	credentialField := regexp.MustCompile(`(?i)^(bot_token|client_secret|access_token|api_key|token|key|secret|password|sendkey)["']?\s*[:=]`)
	return regexp.MustCompile(strings.Join(patterns, "|")).ReplaceAllStringFunc(message, func(match string) string {
		if field := credentialField.FindStringSubmatch(match); field != nil {
			return field[1] + "=[redacted]"
		}
		if strings.HasPrefix(strings.ToLower(match), "bearer ") {
			return "Bearer [redacted]"
		}
		if strings.HasPrefix(strings.ToLower(match), "qqbot ") {
			return "QQBot [redacted]"
		}
		return "[redacted]"
	})
}

func scrubProviderError(message string, config Object) string {
	message = scrubNotificationText(message, config, false)
	runes := []rune(message)
	if len(runes) > 400 {
		message = string(runes[:400])
	}
	return message
}

// 通知正文清理监控目标中的凭据；提供商错误在写入投递记录前脱敏。
// Scrub monitored-target credentials from messages and provider errors from delivery records.
func (a *App) sendNotification(ctx context.Context, channel, event Object) (Object, error) {
	result, delivery := a.notificationAttempt(ctx, channel, event)
	return result, a.store.put(ctx, "delivery", str(delivery, "id"), delivery)
}

func (a *App) notificationAttempt(ctx context.Context, channel, event Object) (Object, Object) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	config := object(channel["config"])
	kind := str(channel, "type")
	event = clone(event)
	targetValue := str(event, "monitorTarget")
	event["monitorTarget"] = publicTarget(targetValue)
	event["message"] = scrubNotificationText(str(event, "message"), Object{"url": targetValue}, true)
	title, message := notificationMessage(event, config)
	result := Object{"ok": false}
	route, routeErr := a.outbound.selectRoute(channel, "outbound_proxy")
	ctx = withOutbound(ctx, route)
	var e error
	if routeErr != nil {
		e = errors.New("outbound proxy unavailable")
	} else if kind == "smtp" {
		material, keyErr := a.aiKey(ctx, false)
		if keyErr != nil {
			e = errors.New("smtp_key_unavailable")
		} else if password, err := openSMTP(str(channel, "id"), config, material); err != nil {
			e = err
		} else {
			smtpConfig := clone(config)
			smtpConfig["password"] = password
			delete(smtpConfig, "password_ciphertext")
			e = deliverSMTP(ctx, smtpConfig, title, message)
		}
	} else if kind == "qqbot" {
		e = sendQQBotNotification(ctx, config, message)
	} else {
		target := ""
		payload := Object{}
		contentType := "application/json"
		var raw []byte
		switch kind {
		case "telegram":
			target = "https://api.telegram.org/bot" + str(config, "bot_token") + "/sendMessage"
			payload = Object{"chat_id": config["chat_id"], "text": html.EscapeString(message), "parse_mode": "HTML", "disable_web_page_preview": true}
		case "feishu":
			target = str(config, "webhook_url")
			payload = Object{"msg_type": "text", "content": Object{"text": message}}
		case "slack":
			target = str(config, "webhook_url")
			payload = Object{"text": message, "unfurl_links": false, "unfurl_media": false}
		case "discord":
			target = str(config, "webhook_url")
			runes := []rune(message)
			if len(runes) > 2000 {
				message = string(runes[:2000])
			}
			payload = Object{"content": message}
		case "apprise":
			target = strings.TrimRight(str(config, "url"), "/")
			severity := "info"
			switch integer(event, "status") {
			case 0:
				severity = "failure"
			case 2:
				severity = "warning"
			case 1:
				if event["prevStatus"] != nil && integer(event, "prevStatus") == 0 {
					severity = "success"
				}
			}
			payload = Object{"title": title, "body": message, "type": severity}
			if key := str(config, "key"); key != "" {
				target += "/" + url.PathEscape(key)
			} else {
				payload["urls"] = config["urls"]
			}
		case "serverchan":
			key := str(config, "sendkey")
			match := regexp.MustCompile(`^sctp(\d+)t[A-Za-z0-9_-]+$`).FindStringSubmatch(key)
			if match != nil {
				target = "https://" + match[1] + ".push.ft07.com/send/" + url.PathEscape(key) + ".send"
			}
			contentType = "application/x-www-form-urlencoded"
			raw = []byte(url.Values{"title": {title}, "desp": {message}}.Encode())
		case "webhook":
			target = str(config, "url")
			state := map[int64]string{0: "down", 1: "up", 2: "warn"}[integer(event, "status")]
			transition := strings.ToUpper(state) + " (first reading)"
			if event["prevStatus"] != nil {
				transition = map[int64]string{0: "DOWN", 1: "UP", 2: "WARN"}[integer(event, "prevStatus")] + " -> " + strings.ToUpper(state)
			}
			payload = Object{"event": state, "monitor": Object{"name": event["monitorName"], "target": event["monitorTarget"], "type": event["monitorType"]}, "status": event["status"], "prevStatus": event["prevStatus"], "transition": transition, "recovered": integer(event, "status") == 1 && event["prevStatus"] != nil && integer(event, "prevStatus") == 0, "message": event["message"], "time": iso(integer(event, "at")), "text": message}
			for _, key := range []string{"eventKind", "eventKey", "sourceType", "subscriptionId", "subscriptionItemId", "syncRevision"} {
				if event[key] != nil {
					payload[key] = event[key]
				}
			}
		}
		if raw == nil {
			raw = []byte(encode(payload))
		}
		var req *http.Request
		req, e = http.NewRequestWithContext(ctx, "POST", target, bytes.NewReader(raw))
		if e == nil {
			req.Header.Set("Content-Type", contentType)
			if kind == "webhook" && str(config, "secret") != "" {
				req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(str(config, "secret")))
			}
			client := notificationClient(ctx)
			response, err := client.Do(req)
			e = err
			if e == nil {
				body, readErr := io.ReadAll(io.LimitReader(response.Body, 65536))
				closeErr := response.Body.Close()
				if readErr != nil {
					e = readErr
				} else if closeErr != nil {
					e = closeErr
				} else if response.StatusCode < 200 || response.StatusCode >= 300 {
					reason := strings.TrimSpace(string(body))
					if reason != "" {
						e = fmt.Errorf("http_%d: %s", response.StatusCode, reason)
					} else {
						e = fmt.Errorf("http_%d", response.StatusCode)
					}
				} else if kind == "telegram" || kind == "feishu" || kind == "serverchan" {
					data, err := decodeObject(string(body))
					if err != nil {
						e = fmt.Errorf("%s response is not a JSON object", kind)
					} else {
						switch kind {
						case "telegram":
							if data["ok"] != true {
								e = fmt.Errorf("telegram_not_ok: %s", str(data, "description"))
							}
						case "feishu", "serverchan":
							code, ok := data["code"].(float64)
							if !ok || code != 0 {
								e = fmt.Errorf("%s_not_ok: %s", kind, str(data, "msg")+str(data, "message"))
							}
						}
					}
				}
			}
		}
	}
	if e == nil {
		result["ok"] = true
	} else {
		result["error"] = scrubProviderError(e.Error(), config)
	}
	id := uuid()
	delivery := Object{"id": id, "channel_id": channel["id"], "monitor_id": event["monitorId"], "monitor_name": event["monitorName"], "status": event["status"], "ok": result["ok"], "latency_ms": elapsed(start), "error": result["error"], "created_at": time.Now().Unix()}
	return result, delivery
}

const (
	qqBotMaxRunesGroupC2C = 2000
	qqBotMaxRunesChannel  = 1000
	qqBotMaxResponseBytes = 65536
	qqBotTokenSafety      = 60 * time.Second
)

type qqTokenEntry struct {
	token     string
	expiresAt time.Time
}

type qqTokenCall struct {
	done  chan struct{}
	token string
	err   error
}

var (
	qqTokenMu       sync.Mutex
	qqTokenCache    = map[string]qqTokenEntry{}
	qqTokenInflight = map[string]*qqTokenCall{}
)

func resetQQBotTokenCache() {
	qqTokenMu.Lock()
	defer qqTokenMu.Unlock()
	qqTokenCache = map[string]qqTokenEntry{}
	qqTokenInflight = map[string]*qqTokenCall{}
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes-1]) + "…"
}

func readStrictBounded(r io.Reader, limit int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("response exceeds %d bytes", limit)
	}
	return b, nil
}

func parseQQExpiresIn(v any) time.Duration {
	switch n := v.(type) {
	case float64:
		if n > 0 {
			return time.Duration(n) * time.Second
		}
	case string:
		if parsed, err := strconv.ParseInt(strings.TrimSpace(n), 10, 64); err == nil && parsed > 0 {
			return time.Duration(parsed) * time.Second
		}
	}
	return 0
}

func fetchQQBotToken(ctx context.Context, client *http.Client, appID, clientSecret string) (string, error) {
	cacheKey := appID + "\x00" + clientSecret
	qqTokenMu.Lock()
	if entry, ok := qqTokenCache[cacheKey]; ok && time.Now().Before(entry.expiresAt) {
		qqTokenMu.Unlock()
		return entry.token, nil
	}
	if call, ok := qqTokenInflight[cacheKey]; ok {
		qqTokenMu.Unlock()
		select {
		case <-call.done:
			return call.token, call.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	call := &qqTokenCall{done: make(chan struct{})}
	qqTokenInflight[cacheKey] = call
	qqTokenMu.Unlock()

	defer func() {
		qqTokenMu.Lock()
		delete(qqTokenInflight, cacheKey)
		qqTokenMu.Unlock()
		close(call.done)
	}()

	tokenReq, err := http.NewRequestWithContext(ctx, "POST", qqBotTokenURL, bytes.NewReader([]byte(encode(Object{
		"appId":        appID,
		"clientSecret": clientSecret,
	}))))
	if err != nil {
		call.err = err
		return "", err
	}
	tokenReq.Header.Set("Content-Type", "application/json")
	tokenRes, err := client.Do(tokenReq)
	if err != nil {
		call.err = err
		return "", err
	}
	tokenBody, readErr := readStrictBounded(tokenRes.Body, qqBotMaxResponseBytes)
	closeErr := tokenRes.Body.Close()
	if readErr != nil {
		call.err = readErr
		return "", readErr
	}
	if closeErr != nil {
		call.err = closeErr
		return "", closeErr
	}
	tokenData, _ := decodeObject(string(tokenBody))
	if tokenRes.StatusCode < 200 || tokenRes.StatusCode >= 300 {
		if msg := strings.TrimSpace(str(tokenData, "message")); msg != "" {
			call.err = fmt.Errorf("%s", msg)
		} else {
			call.err = fmt.Errorf("http_%d", tokenRes.StatusCode)
		}
		return "", call.err
	}
	accessToken := strings.TrimSpace(str(tokenData, "access_token"))
	if accessToken == "" {
		if msg := strings.TrimSpace(str(tokenData, "message")); msg != "" {
			call.err = fmt.Errorf("%s", msg)
		} else {
			call.err = fmt.Errorf("qqbot_token_failed")
		}
		return "", call.err
	}
	if ttl := parseQQExpiresIn(tokenData["expires_in"]) - qqBotTokenSafety; ttl > 0 {
		qqTokenMu.Lock()
		qqTokenCache[cacheKey] = qqTokenEntry{token: accessToken, expiresAt: time.Now().Add(ttl)}
		qqTokenMu.Unlock()
	}
	call.token = accessToken
	return accessToken, nil
}

func sendQQBotNotification(ctx context.Context, config Object, message string) error {
	if code := notificationConfigError("qqbot", config); code != "" {
		return fmt.Errorf("%s", code)
	}
	appID := strings.TrimSpace(str(config, "app_id"))
	clientSecret := strings.TrimSpace(str(config, "client_secret"))
	targetType := strings.TrimSpace(str(config, "target_type"))
	targetID := strings.TrimSpace(str(config, "target_id"))
	cacheKey := appID + "\x00" + clientSecret

	client := notificationClient(ctx)

	base := strings.TrimRight(qqBotAPIBaseURL, "/")
	escapedID := url.PathEscape(targetID)
	var endpoint string
	var payload Object
	switch targetType {
	case "group":
		endpoint = base + "/v2/groups/" + escapedID + "/messages"
		payload = Object{"content": truncateRunes(message, qqBotMaxRunesGroupC2C), "msg_type": 0}
	case "c2c":
		endpoint = base + "/v2/users/" + escapedID + "/messages"
		payload = Object{"content": truncateRunes(message, qqBotMaxRunesGroupC2C), "msg_type": 0}
	case "channel":
		endpoint = base + "/channels/" + escapedID + "/messages"
		payload = Object{"content": truncateRunes(message, qqBotMaxRunesChannel)}
	default:
		return fmt.Errorf("qqbot_target_type_invalid")
	}

	rawPayload := []byte(encode(payload))
	for attempt := 0; attempt < 2; attempt++ {
		accessToken, err := fetchQQBotToken(ctx, client, appID, clientSecret)
		if err != nil {
			return err
		}
		scrub := func(s string) string {
			return strings.ReplaceAll(s, accessToken, "[redacted]")
		}

		req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(rawPayload))
		if err != nil {
			return fmt.Errorf("%s", scrub(err.Error()))
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "QQBot "+accessToken)
		res, err := client.Do(req)
		if err != nil {
			return fmt.Errorf("%s", scrub(err.Error()))
		}
		body, readErr := readStrictBounded(res.Body, qqBotMaxResponseBytes)
		closeErr := res.Body.Close()
		if readErr != nil {
			return fmt.Errorf("%s", scrub(readErr.Error()))
		}
		if closeErr != nil {
			return fmt.Errorf("%s", scrub(closeErr.Error()))
		}
		if res.StatusCode == http.StatusUnauthorized && attempt == 0 {
			qqTokenMu.Lock()
			delete(qqTokenCache, cacheKey)
			qqTokenMu.Unlock()
			continue
		}
		data, decodeErr := decodeObject(string(body))
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			if decodeErr == nil {
				if msg := strings.TrimSpace(str(data, "message")); msg != "" {
					return fmt.Errorf("%s", scrub(msg))
				}
			}
			return fmt.Errorf("http_%d", res.StatusCode)
		}
		if decodeErr != nil {
			return fmt.Errorf("qqbot_invalid_response")
		}
		if code, ok := data["code"].(float64); ok && code != 0 {
			if msg := strings.TrimSpace(str(data, "message")); msg != "" {
				return fmt.Errorf("%s", scrub(msg))
			}
			return fmt.Errorf("qqbot_code_%d", int(code))
		}
		if strings.TrimSpace(str(data, "id")) == "" {
			return fmt.Errorf("qqbot_invalid_response")
		}
		return nil
	}
	return fmt.Errorf("qqbot_token_failed")
}

func (a *App) queueNotifications(t *transaction, m, live Object) (bool, error) {
	channels, e := t.list("notification")
	if e != nil {
		return false, e
	}
	ids := stringsOf(options(m)["notificationChannelIds"])
	if str(m, "_aiModelId") != "" {
		ids = stringsOf(m["notificationChannelIds"])
	}
	queued := false
	for _, channel := range channels {
		ai := str(m, "_aiModelId") != ""
		routing := Object{"notificationChannelIds": ids, "notificationEnabled": options(m)["notificationEnabled"] != false, "monitorType": m["type"], "groupId": m["group_id"]}
		if ai {
			routing["notificationEnabled"], routing["aiChannelId"] = m["notificationEnabled"] != false, m["aiChannelId"]
		}
		if !boolean(channel["active"]) || notificationRoutingReason(channel, routing) != "" {
			continue
		}
		id := uuid()
		event := Object{"monitorId": m["id"], "monitorName": m["name"], "monitorTarget": m["target"], "monitorType": m["type"], "status": live["st"], "prevStatus": live["prev_st"], "message": live["msg"], "statusCode": live["code"], "latencyMs": live["v"], "at": live["ts"]}
		if live["eventKey"] != nil {
			event["eventKey"] = live["eventKey"]
		}
		if ai {
			event["aiModelId"], event["aiRevision"], event["aiChannelRevision"] = m["_aiModelId"], m["revision"], m["_aiChannelRevision"]
			id = "ai:" + str(m, "_aiModelId") + ":" + str(live, "runId") + ":" + str(channel, "id")
			if existing, err := t.get("outbox", id); err != nil {
				return false, err
			} else if existing != nil {
				continue
			}
		}
		sequence, e := t.next("outbox")
		if e != nil {
			return false, e
		}
		now := time.Now().Unix()
		row := Object{"id": id, "channel_id": channel["id"], "event": event, "sequence": sequence, "created_at": now, "attempts": 0, "next_at": now, "state": "pending"}
		if e = t.put("outbox", id, row); e != nil {
			return false, e
		}
		queued = true
	}
	return queued, nil
}

func (a *App) notificationStats(w http.ResponseWriter, r *http.Request) error {
	rows, e := a.store.list(r.Context(), "delivery")
	if e != nil {
		return e
	}
	now := time.Now().Unix()
	channels := Object{}
	sums := map[string]float64{}
	for _, row := range rows {
		if integer(row, "created_at") < now-86400 {
			continue
		}
		id := str(row, "channel_id")
		stats := object(channels[id])
		if stats == nil {
			stats = Object{"sent24h": 0, "failed24h": 0, "avgLatencyMs": 0, "lastSentAt": nil, "lastOk": nil, "hourly": make([]int, 24)}
			channels[id] = stats
		}
		stats["sent24h"] = integer(stats, "sent24h") + 1
		if !boolean(row["ok"]) {
			stats["failed24h"] = integer(stats, "failed24h") + 1
		}
		sums[id] += number(row["latency_ms"])
		stats["avgLatencyMs"] = sums[id] / number(stats["sent24h"])
		if integer(row, "created_at") >= integer(stats, "lastSentAt") {
			stats["lastSentAt"] = row["created_at"]
			stats["lastOk"] = row["ok"]
		}
		hourly := stats["hourly"].([]int)
		index := 23 - int((now/3600)-(integer(row, "created_at")/3600))
		if index >= 0 && index < 24 {
			hourly[index]++
		}
	}
	respond(w, 200, Object{"channels": channels, "now": now})
	return nil
}
