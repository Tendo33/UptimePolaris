package polaris

import (
	"context"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (a *App) operationsObservation(ctx context.Context, m Object) (Object, error) {
	live, err := a.store.get(ctx, "live", str(m, "id"))
	if err != nil {
		return nil, err
	}
	days, err := a.store.list(ctx, "day_stat")
	if err != nil {
		return nil, err
	}
	selected := []Object{}
	for _, day := range days {
		if str(day, "monitor_id") == str(m, "id") {
			selected = append(selected, day)
		}
	}
	sort.Slice(selected, func(i, j int) bool { return str(selected[i], "d") < str(selected[j], "d") })
	if len(selected) > 90 {
		selected = selected[len(selected)-90:]
	}
	available := live["source_available"] != false
	if str(m, "type") != "agent" && str(m, "type") != "push" {
		grace := integer(m, "interval_sec") + min(3600, max(60, int64(number(m["timeout_ms"])/1000)))
		available = available && integer(live, "ts") > 0 && time.Now().Unix()-integer(live, "ts") <= grace
		nodes := checkNodes(m)
		selectedAgent := false
		healthy := false
		for _, node := range nodes {
			if str(node, "type") == "agent" {
				selectedAgent = true
			}
			state, err := a.probeNodeState(ctx, m, node, time.Now().Unix())
			if err != nil {
				return nil, err
			}
			if state["reason"] == nil {
				healthy = true
			}
		}
		if multiProbe(m) {
			available = available && healthy
		} else if selectedAgent {
			available = available && healthy && live["source_available"] == true
		}
	}
	row := Object{"st": nil, "v": nil, "uptime": overall(selected), "source_available": available}
	if available {
		row["st"] = live["st"]
		if str(m, "type") != "push" {
			row["v"] = live["v"]
		}
	}
	return row, nil
}

func publicOutput(w http.ResponseWriter, r *http.Request, body, contentType string) {
	etag := outputEtag(body)
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("ETag", etag)
	if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.URL.Query().Has("preview") {
		w.Header().Set("Cache-Control", "private, no-store")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=0, must-revalidate")
	}
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(304)
		return
	}
	_, _ = w.Write([]byte(body))
}
func (a *App) operationsVisible(r *http.Request) ([]Object, error) {
	rows, err := a.pageMonitors(r)
	if err != nil {
		return nil, err
	}
	out := []Object{}
	for _, m := range rows {
		if str(m, "type") == "agent" || str(m, "type") == "push" {
			out = append(out, m)
			continue
		}
		live, err := a.store.get(r.Context(), "live", str(m, "id"))
		if err != nil {
			return nil, err
		}
		if integer(live, "ts") > 0 {
			out = append(out, m)
		}
	}
	return out, nil
}

var badgeMonitorPath = regexp.MustCompile(`^/api/public/badge/monitors/([1-9]\d*)\.svg$`)

func (a *App) statusOperationsRoutes() {
	a.incidentRoutes()
	a.operationRoute("GET /api/public/badge/status.svg", true, a.statusBadge)
	a.operationRoute("GET /api/public/badge/monitors/{num}", true, a.statusBadge)
	a.operationRoute("GET /api/public/incidents", true, func(w http.ResponseWriter, r *http.Request) error {
		rows, err := a.publicIncidents(r)
		if err != nil {
			return err
		}
		publicOutput(w, r, canonicalJSON(Object{"incidents": rows}), "application/json; charset=utf-8")
		return nil
	})
	for _, format := range []string{"rss", "atom"} {
		a.operationRoute("GET /api/public/feed."+format, true, func(w http.ResponseWriter, r *http.Request) error {
			rows, err := a.publicIncidents(r)
			if err != nil {
				return err
			}
			settings, err := a.settings(r.Context())
			if err != nil {
				return err
			}
			scheme := "http"
			if r.TLS != nil || a.config.TrustProxy && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
				scheme = "https"
			}
			meta := Object{"title": settings["site.title"], "description": settings["site.description"], "origin": scheme + "://" + r.Host + a.config.BasePath, "path": r.URL.Path}
			publicOutput(w, r, renderFeed(format, meta, rows), "application/"+format+"+xml; charset=utf-8")
			return nil
		})
	}
	a.operationRoute("GET /metrics", true, a.metricsExport)
}
func (a *App) statusBadge(w http.ResponseWriter, r *http.Request) error {
	match := badgeMonitorPath.FindStringSubmatch(r.URL.Path)
	if r.URL.Path != "/api/public/badge/status.svg" && match == nil {
		return failure("not_found", 404)
	}
	rows, err := a.operationsVisible(r)
	if err != nil {
		return err
	}
	if match != nil {
		n, err := strconv.ParseInt(match[1], 10, 64)
		if err != nil {
			return failure("not_found", 404)
		}
		selected := []Object{}
		for _, m := range rows {
			if integer(m, "num_id") == n {
				selected = append(selected, m)
			}
		}
		rows = selected
		if len(rows) == 0 {
			return failure("not_found", 404)
		}
	}
	options, code := parseBadgeOptions(r.URL.Query())
	if code != "" {
		return failure(code, 400)
	}
	statuses, percentages := []any{}, []any{}
	for _, m := range rows {
		row, err := a.operationsObservation(r.Context(), m)
		if err != nil {
			return err
		}
		statuses = append(statuses, row["st"])
		if !boolean(row["source_available"]) {
			row["uptime"] = nil
		}
		percentages = append(percentages, row["uptime"])
	}
	value, color := badgeValue(options.metric, statuses, percentages)
	label := options.metric
	if match != nil {
		label = str(rows[0], "name")
	}
	if options.label != nil {
		label = *options.label
	}
	publicOutput(w, r, renderBadge(label, value, color, options.style), "image/svg+xml; charset=utf-8")
	return nil
}

var metricsBearer = regexp.MustCompile(`(?i)^Bearer\s+(\S+)$`)

func (a *App) metricsExport(w http.ResponseWriter, r *http.Request) error {
	settings, err := a.settings(r.Context())
	if err != nil {
		return err
	}
	if !boolean(settings["metrics.enabled"]) {
		return failure("not_found", 404)
	}
	bearer := metricsBearer.FindStringSubmatch(r.Header.Get("Authorization"))
	authorized := false
	if bearer != nil {
		authorized = str(settings, "metrics.token") != "" && constantEqual(bearer[1], str(settings, "metrics.token")) || a.config.AdminToken != "" && constantEqual(bearer[1], a.config.AdminToken)
	}
	if !authorized && a.user(r) == nil {
		return failure("unauthorized", 401)
	}
	monitors, err := a.store.list(r.Context(), "monitor")
	if err != nil {
		return err
	}
	agents, err := a.store.list(r.Context(), "agent")
	if err != nil {
		return err
	}
	models, err := a.store.list(r.Context(), "ai_model")
	if err != nil {
		return err
	}
	snapshot := Object{"monitors": []any{}, "agents": []any{}, "models": []any{}}
	for _, m := range monitors {
		if !boolean(m["active"]) {
			continue
		}
		row, err := a.operationsObservation(r.Context(), m)
		if err != nil {
			return err
		}
		var uptime any
		if row["uptime"] != nil {
			uptime = number(row["uptime"]) / 100
		}
		snapshot["monitors"] = append(array(snapshot["monitors"]), Object{"id": m["id"], "name": m["name"], "type": m["type"], "status": row["st"], "latency": row["v"], "uptime": uptime})
	}
	for _, agent := range agents {
		if !boolean(agent["active"]) {
			continue
		}
		live, err := a.store.get(r.Context(), "machine", str(agent, "id"))
		if err != nil {
			return err
		}
		var online any
		if state := agentOnline(live, time.Now().Unix()); state != nil {
			online = 0
			if *state {
				online = 1
			}
		}
		row := Object{"id": agent["id"], "name": agent["name"], "online": online}
		for _, key := range []string{"cpu_usage", "mem_used", "mem_total", "disk_used", "disk_total", "load_1", "load_5", "load_15"} {
			row[key] = live[key]
		}
		snapshot["agents"] = append(array(snapshot["agents"]), row)
	}
	views, err := a.aiModelViews(r.Context(), models)
	if err != nil {
		return err
	}
	for _, m := range views {
		if !boolean(m["enabled"]) {
			continue
		}
		live := object(m["live"])
		var status, latency, uptime any
		if str(live, "freshness") == "current" {
			status = 0
			if str(live, "outcome") == "ok" {
				status = 1
			}
			latency = live["latencyMs"]
		}
		if live["availabilityPct"] != nil {
			uptime = number(live["availabilityPct"]) / 100
		}
		snapshot["models"] = append(array(snapshot["models"]), Object{"id": m["id"], "name": m["name"], "channel_id": m["channelId"], "status": status, "latency": latency, "uptime": uptime})
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	_, _ = w.Write([]byte(renderPrometheus(metricsFamilies(snapshot))))
	return nil
}
