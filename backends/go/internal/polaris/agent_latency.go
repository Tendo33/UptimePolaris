package polaris

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	latencySeriesColumns = "agent_id, target_id, checked_at, id, success, latency_ms"
	latencySeriesIndex   = "CREATE INDEX IF NOT EXISTS idx_agent_latency_samples_series ON agent_latency_samples(" + latencySeriesColumns + ")"
	latencyEndpointIndex = `CREATE INDEX IF NOT EXISTS idx_agent_latency_samples_endpoint ON agent_latency_samples(agent_id, target_id, endpoint_epoch, checked_at, id, success, latency_ms)`
)

var latencySchema = []string{
	`CREATE TABLE IF NOT EXISTS agent_latency_targets(id TEXT PRIMARY KEY,name TEXT NOT NULL,protocol TEXT NOT NULL CHECK(protocol IN ('tcp','icmp')),host TEXT NOT NULL,port INTEGER,interval_seconds INTEGER NOT NULL DEFAULT 60 CHECK(interval_seconds BETWEEN 15 AND 3600),timeout_ms INTEGER NOT NULL DEFAULT 3000 CHECK(timeout_ms BETWEEN 500 AND 15000),agent_ids TEXT NOT NULL DEFAULT '[]',is_public INTEGER NOT NULL DEFAULT 1 CHECK(is_public IN (0,1)),enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),sort_order INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,expected_ms INTEGER CHECK(expected_ms IS NULL OR (expected_ms BETWEEN 1 AND 15000 AND expected_ms <= timeout_ms)),endpoint_epoch TEXT NOT NULL DEFAULT '',group_ids TEXT NOT NULL DEFAULT '[]',excluded_agent_ids TEXT NOT NULL DEFAULT '[]',CHECK((protocol='tcp' AND port BETWEEN 1 AND 65535 AND port IS NOT NULL) OR(protocol='icmp' AND port IS NULL)))`,
	`CREATE TABLE IF NOT EXISTS agent_latency_samples(id TEXT PRIMARY KEY,target_id TEXT NOT NULL REFERENCES agent_latency_targets(id) ON DELETE CASCADE,agent_id TEXT NOT NULL,latency_ms DOUBLE PRECISION,success INTEGER NOT NULL CHECK(success IN (0,1)),error TEXT,checked_at TEXT NOT NULL,target_version TEXT,endpoint_epoch TEXT NOT NULL DEFAULT '')`,
	latencySeriesIndex,
	`CREATE INDEX IF NOT EXISTS idx_agent_latency_samples_retention ON agent_latency_samples(checked_at)`,
}

const latencySchemaCheck = `SELECT t.expected_ms, t.endpoint_epoch, t.group_ids, t.excluded_agent_ids, s.target_version, s.endpoint_epoch FROM agent_latency_targets t LEFT JOIN agent_latency_samples s ON s.target_id = t.id LIMIT 0`

func sqliteHasColumn(ctx context.Context, tx *sql.Tx, table, column string) (bool, error) {
	rows, err := tx.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return false, err
		}
		if name == column {
			return true, nil
		}
	}
	return false, rows.Err()
}

func upgradeLatencySchema(ctx context.Context, db *sql.DB, pg bool, existingTx *sql.Tx) error {
	run := func(tx *sql.Tx) error {
		if pg {
			if existingTx == nil {
				if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(751425306)`); err != nil {
					return err
				}
			}
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_samples ADD COLUMN IF NOT EXISTS target_version TEXT`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_targets ADD COLUMN IF NOT EXISTS expected_ms INTEGER CHECK(expected_ms IS NULL OR (expected_ms BETWEEN 1 AND 15000 AND expected_ms <= timeout_ms))`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_targets ADD COLUMN IF NOT EXISTS endpoint_epoch TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_samples ADD COLUMN IF NOT EXISTS endpoint_epoch TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_targets ADD COLUMN IF NOT EXISTS group_ids TEXT NOT NULL DEFAULT '[]', ADD COLUMN IF NOT EXISTS excluded_agent_ids TEXT NOT NULL DEFAULT '[]'`); err != nil {
				return err
			}
			var indexDef string
			err := tx.QueryRowContext(ctx, `SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_agent_latency_samples_series'`).Scan(&indexDef)
			if err != nil && err != sql.ErrNoRows {
				return err
			}
			if !strings.Contains(indexDef, "("+latencySeriesColumns+")") {
				if _, err := tx.ExecContext(ctx, `DROP INDEX IF EXISTS idx_agent_latency_samples_series`); err != nil {
					return err
				}
				if _, err := tx.ExecContext(ctx, latencySeriesIndex); err != nil {
					return err
				}
			}
			_, err = tx.ExecContext(ctx, latencyEndpointIndex)
			return err
		}
		hasTargetVersion, err := sqliteHasColumn(ctx, tx, "agent_latency_samples", "target_version")
		if err != nil {
			return err
		}
		if !hasTargetVersion {
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_samples ADD COLUMN target_version TEXT`); err != nil {
				return err
			}
		}
		hasExpectedMS, err := sqliteHasColumn(ctx, tx, "agent_latency_targets", "expected_ms")
		if err != nil {
			return err
		}
		if !hasExpectedMS {
			if _, err := tx.ExecContext(ctx, `ALTER TABLE agent_latency_targets ADD COLUMN expected_ms INTEGER CHECK(expected_ms IS NULL OR (expected_ms BETWEEN 1 AND 15000 AND expected_ms <= timeout_ms))`); err != nil {
				return err
			}
		}
		for _, table := range []string{"agent_latency_targets", "agent_latency_samples"} {
			hasEpoch, err := sqliteHasColumn(ctx, tx, table, "endpoint_epoch")
			if err != nil {
				return err
			}
			if !hasEpoch {
				if _, err := tx.ExecContext(ctx, "ALTER TABLE "+table+" ADD COLUMN endpoint_epoch TEXT NOT NULL DEFAULT ''"); err != nil {
					return err
				}
			}
		}
		for _, column := range []string{"group_ids", "excluded_agent_ids"} {
			exists, err := sqliteHasColumn(ctx, tx, "agent_latency_targets", column)
			if err != nil {
				return err
			}
			if !exists {
				if _, err := tx.ExecContext(ctx, "ALTER TABLE agent_latency_targets ADD COLUMN "+column+" TEXT NOT NULL DEFAULT '[]'"); err != nil {
					return err
				}
			}
		}
		idxRows, err := tx.QueryContext(ctx, `PRAGMA index_info('idx_agent_latency_samples_series')`)
		if err != nil {
			return err
		}
		var idxCols []string
		for idxRows.Next() {
			var seq, cid int
			var name string
			if err = idxRows.Scan(&seq, &cid, &name); err != nil {
				idxRows.Close()
				return err
			}
			idxCols = append(idxCols, name)
		}
		if err = idxRows.Err(); err != nil {
			idxRows.Close()
			return err
		}
		if err = idxRows.Close(); err != nil {
			return err
		}
		if strings.Join(idxCols, ", ") != latencySeriesColumns {
			if _, err := tx.ExecContext(ctx, `DROP INDEX IF EXISTS idx_agent_latency_samples_series`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, latencySeriesIndex); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, latencyEndpointIndex)
		return err
	}
	if existingTx != nil {
		return run(existingTx)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := run(tx); err != nil {
		return err
	}
	return tx.Commit()
}

const latencyColumns = "id,name,protocol,host,port,interval_seconds,timeout_ms,agent_ids,is_public,enabled,sort_order,created_at,updated_at,expected_ms,endpoint_epoch,group_ids,excluded_agent_ids"

func readLatencyTargets(rows *sql.Rows) ([]Object, error) {
	defer rows.Close()
	out := []Object{}
	for rows.Next() {
		var id, name, protocol, host, ids, created, updated, endpointEpoch, groups, excluded string
		var port, expectedMS *int64
		var interval, timeout, public, enabled, order int64
		if err := rows.Scan(&id, &name, &protocol, &host, &port, &interval, &timeout, &ids, &public, &enabled, &order, &created, &updated, &expectedMS, &endpointEpoch, &groups, &excluded); err != nil {
			return nil, err
		}
		var portValue, expectedValue any
		if port != nil {
			portValue = *port
		}
		if expectedMS != nil {
			expectedValue = *expectedMS
		}
		out = append(out, Object{"id": id, "name": name, "protocol": protocol, "host": host, "port": portValue, "interval_seconds": interval, "timeout_ms": timeout, "expected_ms": expectedValue, "agent_ids": decodeStrings(ids), "group_ids": decodeStrings(groups), "excluded_agent_ids": decodeStrings(excluded), "is_public": public == 1, "enabled": enabled == 1, "sort_order": order, "created_at": created, "updated_at": updated, "endpoint_epoch": endpointEpoch})
	}
	return out, rows.Err()
}
func (a *App) latencyTargets(ctx context.Context) ([]Object, error) {
	rows, err := a.store.db.QueryContext(ctx, "SELECT "+latencyColumns+" FROM agent_latency_targets ORDER BY sort_order,name,id")
	if err != nil {
		return nil, err
	}
	return readLatencyTargets(rows)
}
func (t *transaction) latencyTarget(id string) (Object, error) {
	rows, err := t.tx.Query(t.store.query("SELECT "+latencyColumns+" FROM agent_latency_targets WHERE id=?"), id)
	if err != nil {
		return nil, err
	}
	targets, err := readLatencyTargets(rows)
	if err != nil || len(targets) == 0 {
		return nil, err
	}
	return targets[0], nil
}
func latencyAssigned(target, agent Object) bool {
	id := str(agent, "id")
	if contains(stringsOf(target["excluded_agent_ids"]), id) {
		return false
	}
	ids, groups := stringsOf(target["agent_ids"]), stringsOf(target["group_ids"])
	return len(ids) == 0 && len(groups) == 0 || contains(ids, id) || contains(groups, str(agent, "group_id"))
}
func latencyVersion(target Object) string {
	return encode(project(target, []string{"protocol", "host", "port", "interval_seconds", "timeout_ms", "agent_ids", "enabled", "updated_at"}))
}
func latencyAddress(target Object) string {
	if str(target, "protocol") == "icmp" {
		return str(target, "host")
	}
	return net.JoinHostPort(str(target, "host"), fmt.Sprint(integer(target, "port")))
}
func (a *App) latencyRoutes() {
	a.route("GET /api/admin/agent-latency-presets", false, func(w http.ResponseWriter, r *http.Request) error {
		stored, err := a.store.get(r.Context(), "config", "agent_latency_presets")
		if err != nil {
			return err
		}
		if stored == nil {
			stored = Object{"presets": []AgentLatencyPreset{}}
		}
		respond(w, 200, stored)
		return nil
	})
	a.route("PUT /api/admin/agent-latency-presets", false, func(w http.ResponseWriter, r *http.Request) error {
		input, err := body(r)
		if err != nil {
			return err
		}
		presets, err := validateAgentLatencyPresets(input)
		if err != nil {
			return err
		}
		stored := Object{"presets": presets}
		if err := a.store.put(r.Context(), "config", "agent_latency_presets", stored); err != nil {
			return err
		}
		respond(w, 200, stored)
		return nil
	})
	a.route("PUT /api/admin/agents/{id}", false, a.updateHost)
	a.route("PATCH /api/admin/agents/{id}", false, a.updateHost)
	a.route("GET /api/admin/agent-latency-targets", false, func(w http.ResponseWriter, r *http.Request) error {
		targets, err := a.latencyTargets(r.Context())
		if err != nil {
			return err
		}
		for _, target := range targets {
			delete(target, "endpoint_epoch")
		}
		respond(w, 200, Object{"targets": targets})
		return nil
	})
	a.route("POST /api/admin/agent-latency-targets", false, a.saveLatencyTarget)
	a.route("PUT /api/admin/agent-latency-targets/{id}", false, a.saveLatencyTarget)
	a.route("DELETE /api/admin/agent-latency-targets/{id}", false, func(w http.ResponseWriter, r *http.Request) error {
		err := a.store.mutateDomain(r.Context(), domainLatency, func(t *transaction) error {
			result, err := t.tx.Exec(t.store.query("DELETE FROM agent_latency_targets WHERE id=?"), r.PathValue("id"))
			if err != nil {
				return err
			}
			count, err := result.RowsAffected()
			if err != nil {
				return err
			}
			if count == 0 {
				return failure("latency_target_not_found", 404)
			}
			_, err = t.tx.Exec(t.store.query("DELETE FROM polaris_documents WHERE kind='probe_job' AND "+t.store.jsonField("latency_target_id")+"=?"), r.PathValue("id"))
			return err
		})
		if err != nil {
			return err
		}
		invalidateLatencySummaryCache(a.store.db)
		respond(w, 200, Object{"ok": true})
		return nil
	})
	a.route("GET /api/public/agents", true, a.publicServers)
	a.route("GET /api/public/agents/{id}", true, a.publicServers)
	a.route("GET /api/public/agents/{id}/latency", true, a.publicLatency)
}

// Preserve retired IDs on edits. Removing the last binding would silently select every agent.
// 编辑时保留已下线的绑定，避免移除最后一个 ID 时把目标变成全局目标。
func (t *transaction) checkLatencyScope(target, previous Object) error {
	for _, field := range []string{"group_ids", "agent_ids", "excluded_agent_ids"} {
		kind, missing := "agent", "agent_not_found"
		if field == "group_ids" {
			kind, missing = "agent_group", "group_not_found"
		}
		existing := stringsOf(previous[field])
		args := []any{kind}
		for _, id := range stringsOf(target[field]) {
			if !slices.Contains(existing, id) {
				args = append(args, id)
			}
		}
		if len(args) == 1 {
			continue
		}
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(args)-1), ",")
		query := "SELECT COUNT(*) FROM polaris_documents WHERE kind=? AND id IN (" + placeholders + ")"
		var count int
		if err := t.tx.QueryRow(t.store.query(query), args...).Scan(&count); err != nil {
			return err
		}
		if count != len(args)-1 {
			return failure(missing, 404)
		}
	}
	return nil
}

func (a *App) saveLatencyTarget(w http.ResponseWriter, r *http.Request) error {
	input, err := body(r)
	if err != nil {
		return failure("invalid_request", 400)
	}
	id := r.PathValue("id")
	var target Object
	err = a.store.mutateDomain(r.Context(), domainLatency, func(t *transaction) error {
		var previous Object
		if id != "" {
			var err error
			previous, err = t.latencyTarget(id)
			if err != nil {
				return err
			}
			if previous == nil {
				return failure("latency_target_not_found", 404)
			}
		}
		var err error
		target, err = validateLatencyTarget(input, clone(previous))
		if err != nil {
			return err
		}
		if err = t.checkLatencyScope(target, previous); err != nil {
			return err
		}
		target["id"] = id
		if id == "" {
			target["id"] = uuid()
		}
		now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		if previous != nil && now <= str(previous, "updated_at") {
			stamp, _ := time.Parse(time.RFC3339Nano, str(previous, "updated_at"))
			now = stamp.Add(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
		}
		target["created_at"], target["updated_at"] = now, now
		if previous != nil {
			target["created_at"] = previous["created_at"]
		}
		// A->B->A must not revive the first A's history. Metadata edits keep the series.
		endpointEpoch := str(previous, "endpoint_epoch")
		if previous != nil && (str(previous, "protocol") != str(target, "protocol") ||
			str(previous, "host") != str(target, "host") || integer(previous, "port") != integer(target, "port")) {
			endpointEpoch = uuid()
		}
		_, err = t.tx.Exec(t.store.query(`INSERT INTO agent_latency_targets (`+latencyColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,protocol=excluded.protocol,host=excluded.host,port=excluded.port,interval_seconds=excluded.interval_seconds,timeout_ms=excluded.timeout_ms,agent_ids=excluded.agent_ids,group_ids=excluded.group_ids,excluded_agent_ids=excluded.excluded_agent_ids,is_public=excluded.is_public,enabled=excluded.enabled,sort_order=excluded.sort_order,updated_at=excluded.updated_at,expected_ms=excluded.expected_ms,endpoint_epoch=excluded.endpoint_epoch`), target["id"], target["name"], target["protocol"], target["host"], target["port"], target["interval_seconds"], target["timeout_ms"], encode(target["agent_ids"]), boolInt(boolean(target["is_public"])), boolInt(boolean(target["enabled"])), target["sort_order"], target["created_at"], target["updated_at"], target["expected_ms"], endpointEpoch, encode(target["group_ids"]), encode(target["excluded_agent_ids"]))
		if err != nil {
			return err
		}
		if id != "" {
			jobs, err := t.list("probe_job")
			if err != nil {
				return err
			}
			for _, job := range jobs {
				if str(job, "latency_target_id") == id && contains([]string{"pending", "leased"}, str(job, "state")) {
					job["state"] = "expired"
					if err = t.put("probe_job", str(job, "run_id"), job); err != nil {
						return err
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	invalidateLatencySummaryCache(a.store.db)
	status := 200
	if id == "" {
		status = 201
	}
	respond(w, status, Object{"target": target})
	return nil
}
func (a *App) scheduleLatencyJobs(ctx context.Context, now int64, agentID string) error {
	targets, err := a.latencyTargets(ctx)
	if err != nil {
		return err
	}
	if len(targets) == 0 {
		return nil
	}
	return a.store.mutateDomain(ctx, domainLatency, func(t *transaction) error {
		agents, err := t.list("agent")
		if err != nil {
			return err
		}
		for _, agent := range agents {
			id := str(agent, "id")
			if agentID != "" && id != agentID || !boolean(agent["active"]) || !boolean(agent["probe_enabled"]) {
				continue
			}
			live, err := t.get("machine", id)
			if err != nil {
				return err
			}
			if contains(stringsOf(live["capabilities"]), directLatencyCapability) {
				continue
			}
			online := agentOnline(live, now)
			if online == nil || !*online {
				continue
			}
			for _, candidate := range targets {
				target, err := t.latencyTarget(str(candidate, "id"))
				if err != nil {
					return err
				}
				if target == nil || !boolean(target["enabled"]) || !latencyAssigned(target, agent) || !contains(stringsOf(live["capabilities"]), "probe_"+str(target, "protocol")) {
					continue
				}
				interval := integer(target, "interval_seconds")
				scheduled := now / interval * interval
				run := fmt.Sprintf("latency:%s:%s:%d", str(target, "id"), id, scheduled)
				existing, err := t.get("probe_job", run)
				if err != nil {
					return err
				}
				if existing != nil {
					continue
				}
				job := Object{"run_id": run, "monitor_id": "latency:" + str(target, "id"), "latency_target_id": target["id"], "agent_id": id, "target": latencyAddress(target), "probe_type": target["protocol"], "type": target["protocol"], "method": "GET", "options_json": "{}", "expected_status": "200-299", "keyword": nil, "timeout_ms": target["timeout_ms"], "interval_sec": interval, "scheduled_at": scheduled, "source_version": latencyVersion(target), "state": "pending", "attempts": 0, "consumed": false}
				if err = t.put("probe_job", run, job); err != nil {
					return err
				}
			}
		}
		return nil
	})
}
func (t *transaction) latencyJobTarget(job, agent Object) (Object, error) {
	live, err := t.get("machine", str(job, "agent_id"))
	if err != nil {
		return nil, err
	}
	if !contains(stringsOf(live["capabilities"]), "probe_"+str(job, "probe_type")) {
		return nil, nil
	}
	target, err := t.latencyTarget(str(job, "latency_target_id"))
	if err != nil || target == nil {
		return nil, err
	}
	if !boolean(target["enabled"]) || !latencyAssigned(target, agent) || latencyVersion(target) != str(job, "source_version") {
		return nil, nil
	}
	return target, nil
}

func (a *App) latencyQueue(ctx context.Context, t *transaction, id string, now int64) ([]Object, error) {
	query := `SELECT data FROM polaris_documents WHERE kind='probe_job' AND ` + t.store.jsonField("agent_id") + `=? AND ` + t.store.jsonField("latency_target_id") + ` IS NOT NULL AND (` + t.store.jsonField("state") + `='pending' OR (` + t.store.jsonField("state") + `='leased' AND CAST(` + t.store.jsonField("lease_until") + ` AS BIGINT)<=?)) ORDER BY ` + t.store.jsonField("scheduled_at") + `,id LIMIT 128`
	rows, err := t.tx.QueryContext(ctx, t.store.query(query), id, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Object{}
	for rows.Next() {
		var raw string
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		job, err := decodeObject(raw)
		if err != nil {
			return nil, err
		}
		out = append(out, job)
	}
	return out, rows.Err()
}
func (t *transaction) saveLatencySample(job, target Object) error {
	success := integer(job, "status") == 1
	var latency, message any
	if success {
		latency = job["latency_ms"]
	} else {
		message = job["message"]
	}
	_, err := t.tx.Exec(t.store.query("INSERT INTO agent_latency_samples(id,target_id,agent_id,latency_ms,success,error,checked_at,endpoint_epoch) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING"), job["run_id"], job["latency_target_id"], job["agent_id"], latency, boolInt(success), message, hostISO(integer(job, "observed_at")), str(target, "endpoint_epoch"))
	return err
}

const (
	latencyBaselineWindowSec  int64 = 604800
	latencyBaselineMinSamples int64 = 30
	latencySummaryCacheTTL          = 30 * time.Second
	latencySummaryCacheMax          = 128
	latencyBatchChunkSize           = 40
)

type latencySummaryCacheEntry struct {
	expires time.Time
	data    map[string][]Object
}

var (
	latencyCacheMu sync.Mutex
	latencyCache   = map[*sql.DB]map[string]latencySummaryCacheEntry{}
)

func invalidateLatencySummaryCache(db *sql.DB) {
	if db == nil {
		return
	}
	latencyCacheMu.Lock()
	delete(latencyCache, db)
	latencyCacheMu.Unlock()
}

func cloneLatencySummaryMap(src map[string][]Object) map[string][]Object {
	out := make(map[string][]Object, len(src))
	for k, list := range src {
		copied := make([]Object, len(list))
		for i, item := range list {
			copied[i] = clone(item)
		}
		out[k] = copied
	}
	return out
}

type latencyBaselineEntry struct {
	baselineMS  any
	sampleCount int64
	jitterMS    any
}

func (a *App) latencySummariesBatch(ctx context.Context, agents []Object, public bool, since, now int64) (map[string][]Object, error) {
	result := make(map[string][]Object, len(agents))
	if len(agents) == 0 {
		return result, nil
	}
	uniqueAgents := make([]string, 0, len(agents))
	byID := make(map[string]Object, len(agents))
	memberships := make(map[string]string, len(agents))
	for _, agent := range agents {
		id := str(agent, "id")
		if _, found := byID[id]; !found {
			uniqueAgents = append(uniqueAgents, id)
		}
		byID[id] = agent
		memberships[id] = str(agent, "group_id")
		result[id] = []Object{}
	}
	targets, err := a.latencyTargets(ctx)
	if err != nil {
		return nil, err
	}
	var cacheKey string
	if since == 0 {
		// Key cached samples by the same target snapshot used for every statistic.
		revisions := make([][3]string, 0, len(targets))
		for _, target := range targets {
			revisions = append(revisions, [3]string{str(target, "id"), str(target, "updated_at"), str(target, "endpoint_epoch")})
		}
		cacheKey = encode([]any{public, memberships, revisions})
		latencyCacheMu.Lock()
		if dbCache := latencyCache[a.store.db]; dbCache != nil {
			if entry, ok := dbCache[cacheKey]; ok && time.Now().Before(entry.expires) {
				cached := cloneLatencySummaryMap(entry.data)
				latencyCacheMu.Unlock()
				return cached, nil
			}
		}
		latencyCacheMu.Unlock()
	}

	relevant := make([]Object, 0, len(targets))
	for _, target := range targets {
		if public && (!boolean(target["is_public"]) || !boolean(target["enabled"])) {
			continue
		}
		assignedAny := false
		for _, id := range uniqueAgents {
			if latencyAssigned(target, byID[id]) {
				assignedAny = true
				break
			}
		}
		if assignedAny {
			relevant = append(relevant, target)
		}
	}
	if len(relevant) == 0 {
		return result, nil
	}

	nowISO := hostISO(now)
	baselineSinceISO := hostISO(now - latencyBaselineWindowSec)
	pointsByPair := map[string][]Object{}
	baselineByPair := map[string]latencyBaselineEntry{}
	readPoints := func(query string, args []any) error {
		rows, err := a.store.db.QueryContext(ctx, a.store.query(query), args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var agentID, targetID, checked string
			var latency *float64
			var success int
			if err := rows.Scan(&agentID, &targetID, &latency, &success, &checked); err != nil {
				return err
			}
			var value any
			if latency != nil {
				value = *latency
			}
			key := agentID + "\x00" + targetID
			pointsByPair[key] = append(pointsByPair[key], Object{"latency_ms": value, "success": success == 1, "checked_at": checked})
		}
		return rows.Err()
	}
	if since == 0 {
		// The baseline window does not limit the latest readings for quiet agents.
		// 基线窗口不限制低频上报 Agent 的最近样本。
		const latest = `SELECT * FROM (
			SELECT agent_id,target_id,latency_ms,success,checked_at,id FROM agent_latency_samples
			WHERE agent_id=? AND target_id=? AND endpoint_epoch=? AND checked_at<=?
			ORDER BY checked_at DESC,id DESC LIMIT 20
		) AS recent`
		var seeks []string
		var args []any
		flush := func() error {
			if len(seeks) == 0 {
				return nil
			}
			query := "SELECT agent_id,target_id,latency_ms,success,checked_at FROM (" + strings.Join(seeks, " UNION ALL ") + ") AS points ORDER BY agent_id,target_id,checked_at,id"
			err := readPoints(query, args)
			seeks, args = seeks[:0], args[:0]
			return err
		}
		for _, target := range relevant {
			for _, id := range uniqueAgents {
				if !latencyAssigned(target, byID[id]) {
					continue
				}
				seeks = append(seeks, latest)
				args = append(args, id, str(target, "id"), str(target, "endpoint_epoch"), nowISO)
				if len(seeks) == latencyBatchChunkSize {
					if err := flush(); err != nil {
						return nil, err
					}
				}
			}
		}
		if err := flush(); err != nil {
			return nil, err
		}
	}

	for targetChunk := range slices.Chunk(relevant, latencyBatchChunkSize) {
		targetEpochs := `selected_targets(selected_id, epoch) AS (VALUES ` + strings.TrimSuffix(strings.Repeat("(CAST(? AS TEXT),CAST(? AS TEXT)),", len(targetChunk)), ",") + `)`
		for agentChunk := range slices.Chunk(uniqueAgents, latencyBatchChunkSize) {
			agentPlaceholders := strings.TrimSuffix(strings.Repeat("?,", len(agentChunk)), ",")
			baseArgs := make([]any, 0, len(agentChunk)+2*len(targetChunk)+2)
			for _, target := range targetChunk {
				baseArgs = append(baseArgs, str(target, "id"), str(target, "endpoint_epoch"))
			}
			for _, id := range agentChunk {
				baseArgs = append(baseArgs, id)
			}

			if since != 0 {
				pointsQuery := `WITH ` + targetEpochs + `
					SELECT agent_id,target_id,latency_ms,success,checked_at
					FROM selected_targets JOIN agent_latency_samples ON target_id=selected_id AND endpoint_epoch=epoch
					WHERE agent_id IN (` + agentPlaceholders + `)
					  AND checked_at<=? AND checked_at>=?
					ORDER BY agent_id,target_id,checked_at ASC,id ASC`
				if err := readPoints(pointsQuery, append(baseArgs, nowISO, hostISO(since))); err != nil {
					return nil, err
				}
			}

			baselineQuery := fmt.Sprintf(`WITH %s, ranked AS (
				SELECT agent_id,target_id,latency_ms,
				       ROW_NUMBER() OVER (PARTITION BY agent_id,target_id ORDER BY latency_ms ASC,id ASC) AS rn,
				       COUNT(*) OVER (PARTITION BY agent_id,target_id) AS cnt
				FROM selected_targets JOIN agent_latency_samples ON target_id=selected_id AND endpoint_epoch=epoch
				WHERE agent_id IN (%s)
				  AND checked_at>=? AND checked_at<=?
				  AND success=1 AND latency_ms IS NOT NULL
			)
			SELECT agent_id,target_id,
			       MAX(cnt) AS sample_count,
			       MAX(CASE WHEN cnt>=%d AND rn=((cnt+9)/10) THEN latency_ms END) AS p10_ms,
			       MAX(CASE WHEN cnt>=%d AND rn=((cnt+1)/2) THEN latency_ms END) AS p50_ms,
			       MAX(CASE WHEN cnt>=%d AND rn=((19*cnt+19)/20) THEN latency_ms END) AS p95_ms
			FROM ranked
			WHERE rn IN (1, (cnt+9)/10, (cnt+1)/2, (19*cnt+19)/20)
			GROUP BY agent_id,target_id`, targetEpochs, agentPlaceholders, latencyBaselineMinSamples, latencyBaselineMinSamples, latencyBaselineMinSamples)
			baselineArgs := append(append([]any{}, baseArgs...), baselineSinceISO, nowISO)
			bRows, err := a.store.db.QueryContext(ctx, a.store.query(baselineQuery), baselineArgs...)
			if err != nil {
				return nil, err
			}
			for bRows.Next() {
				var agentID, targetID string
				var sampleCount int64
				var p10, p50, p95 *float64
				if err = bRows.Scan(&agentID, &targetID, &sampleCount, &p10, &p50, &p95); err != nil {
					bRows.Close()
					return nil, err
				}
				entry := latencyBaselineEntry{sampleCount: sampleCount}
				if sampleCount >= latencyBaselineMinSamples && p10 != nil {
					entry.baselineMS = *p10
				}
				if sampleCount >= latencyBaselineMinSamples && p50 != nil && p95 != nil {
					jitter := *p95 - *p50
					if jitter < 0 {
						jitter = 0
					}
					entry.jitterMS = jitter
				}
				baselineByPair[agentID+"\x00"+targetID] = entry
			}
			if err = bRows.Err(); err != nil {
				bRows.Close()
				return nil, err
			}
			if err = bRows.Close(); err != nil {
				return nil, err
			}
		}
	}

	for _, id := range uniqueAgents {
		out := make([]Object, 0, len(relevant))
		for _, target := range relevant {
			if !latencyAssigned(target, byID[id]) {
				continue
			}
			key := id + "\x00" + str(target, "id")
			points := pointsByPair[key]
			if points == nil {
				points = []Object{}
			}
			summary := latencySummary(points)
			summary["target_id"], summary["name"], summary["protocol"] = target["id"], target["name"], target["protocol"]
			summary["expected_ms"] = target["expected_ms"]
			entry := baselineByPair[key]
			summary["baseline_ms"] = entry.baselineMS
			summary["baseline_sample_count"] = entry.sampleCount
			summary["jitter_ms"] = entry.jitterMS
			if since == 0 {
				delete(summary, "avg_ms")
				delete(summary, "p95_ms")
			}
			out = append(out, summary)
		}
		result[id] = out
	}
	if since == 0 {
		latencyCacheMu.Lock()
		dbCache := latencyCache[a.store.db]
		if dbCache == nil || len(dbCache) >= latencySummaryCacheMax {
			dbCache = map[string]latencySummaryCacheEntry{}
			latencyCache[a.store.db] = dbCache
		}
		dbCache[cacheKey] = latencySummaryCacheEntry{
			expires: time.Now().Add(latencySummaryCacheTTL),
			data:    cloneLatencySummaryMap(result),
		}
		latencyCacheMu.Unlock()
	}
	return result, nil
}

func (a *App) latencySummaries(ctx context.Context, agent Object, public bool, since, now int64) ([]Object, error) {
	batch, err := a.latencySummariesBatch(ctx, []Object{agent}, public, since, now)
	if err != nil {
		return nil, err
	}
	return batch[str(agent, "id")], nil
}
func latencyProbesPaused(agent Object, targets []Object) bool {
	return len(targets) > 0 && agent["probe_enabled"] == false
}

func (a *App) publicLatency(w http.ResponseWriter, r *http.Request) error {
	rangeName := r.URL.Query().Get("range")
	if !r.URL.Query().Has("range") {
		rangeName = "24h"
	}
	seconds, ok := map[string]int64{"1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800}[rangeName]
	if !ok {
		return failure("invalid_latency_range", 400)
	}
	kind, enabled, configured, _, err := a.pageContext(r)
	if err != nil {
		return err
	}
	if kind != "agent" || !enabled || !configured {
		return failure("not_found", 404)
	}
	id := r.PathValue("id")
	agent, err := a.store.get(r.Context(), "agent", id)
	if err != nil {
		return err
	}
	live, err := a.store.get(r.Context(), "machine", id)
	if err != nil {
		return err
	}
	if agent == nil || !boolean(agent["active"]) || !boolean(agent["is_public"]) || live["reported_at"] == nil {
		return failure("not_found", 404)
	}
	now := time.Now().Unix()
	targets, err := a.latencySummaries(r.Context(), agent, true, now-seconds, now)
	if err != nil {
		return err
	}
	result := Object{"agent_id": id, "range": rangeName, "targets": targets, "now": now}
	if latencyProbesPaused(agent, targets) {
		result["latency_probes_paused"] = true
	}
	respond(w, 200, result)
	return nil
}

func decodeStrings(raw string) []string {
	value, _ := decodeObject(`{"values":` + raw + `}`)
	return stringsOf(value["values"])
}
func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}

func validateLatencyPostgres(ctx context.Context, tx *sql.Tx, willUpgrade bool) error {
	columns := map[string]map[string]string{
		"agent_latency_targets": {"id": "text:NO", "name": "text:NO", "protocol": "text:NO", "host": "text:NO", "port": "integer:YES", "interval_seconds": "integer:NO", "timeout_ms": "integer:NO", "agent_ids": "text:NO", "group_ids": "text:NO", "excluded_agent_ids": "text:NO", "is_public": "integer:NO", "enabled": "integer:NO", "sort_order": "integer:NO", "created_at": "text:NO", "updated_at": "text:NO", "expected_ms": "integer:YES", "endpoint_epoch": "text:NO"},
		"agent_latency_samples": {"id": "text:NO", "target_id": "text:NO", "agent_id": "text:NO", "latency_ms": "double precision:YES", "success": "integer:NO", "error": "text:YES", "checked_at": "text:NO", "target_version": "text:YES", "endpoint_epoch": "text:NO"},
	}
	rows, err := tx.QueryContext(ctx, `SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema=current_schema() AND table_name IN ('agent_latency_targets','agent_latency_samples')`)
	if err != nil {
		return err
	}
	seen := 0
	epochColumns, scopeColumns := 0, 0
	for rows.Next() {
		var table, column, kind, nullable string
		if err = rows.Scan(&table, &column, &kind, &nullable); err != nil {
			rows.Close()
			return err
		}
		if columns[table][column] != kind+":"+nullable {
			rows.Close()
			return fmt.Errorf("incompatible latency schema")
		}
		seen++
		if column == "group_ids" || column == "excluded_agent_ids" {
			scopeColumns++
		}
		if column == "endpoint_epoch" {
			epochColumns++
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	// The setup path that owns the upgrade may accept the previous complete schema.
	expected := len(columns["agent_latency_targets"]) + len(columns["agent_latency_samples"])
	missing := 0
	if willUpgrade {
		if epochColumns == 0 {
			missing += 2
		}
		if scopeColumns == 0 {
			missing += 2
		}
	}
	if seen != expected-missing {
		return fmt.Errorf("incomplete latency schema")
	}
	return nil
}
func isPublicAgentsPath(path string) bool {
	return path == "/api/public/agents" || strings.HasPrefix(path, "/api/public/agents/")
}
