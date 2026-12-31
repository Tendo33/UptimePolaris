package polaris

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"
)

const (
	notificationWorkers = 4
	notificationBatch   = 16
	outboxLifetime      = 7 * 86400
)

func (a *App) startNotificationWorkers() {
	a.notificationWake = make(chan struct{}, notificationWorkers)
	for range notificationWorkers {
		a.notificationWG.Add(1)
		go func() {
			defer a.notificationWG.Done()
			select {
			case <-a.ctx.Done():
				return
			case <-a.setupReady:
			}
			for {
				select {
				case <-a.ctx.Done():
					return
				case <-a.notificationWake:
					for i := 0; i < notificationBatch && a.ctx.Err() == nil; i++ {
						ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
						found, err := a.deliverNextNotification(ctx)
						cancel()
						if err != nil && a.ctx.Err() == nil {
							slog.Error("notification outbox failed", "error", err)
						}
						if err != nil || !found {
							break
						}
					}
				}
			}
		}()
	}
}

func (a *App) deliverPending() {
	for range notificationWorkers {
		select {
		case a.notificationWake <- struct{}{}:
		default:
			return
		}
	}
}

func (a *App) deliverNextNotification(ctx context.Context) (found bool, err error) {
	store := a.store

	owner := token(12)
	id, row, err := store.claimNotification(ctx, owner, time.Now().Unix())
	if err != nil || row == nil {
		return false, err
	}
	lease := "outbox:" + id
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		if _, releaseErr := store.db.ExecContext(cleanup, store.query("DELETE FROM polaris_leases WHERE id=? AND owner=?"), lease, owner); releaseErr != nil {
			err = errors.Join(err, fmt.Errorf("release notification %s: %w", id, releaseErr))
		}
	}()

	now := time.Now().Unix()
	var delivery Object
	if integer(row, "created_at")+outboxLifetime <= now {
		row["state"] = "failed"
	} else {
		channel, err := store.get(ctx, "notification", str(row, "channel_id"))
		if err != nil {
			return true, err
		}
		event := object(row["event"])
		current, err := a.notificationCurrent(ctx, event, channel)
		if err != nil {
			return true, err
		}
		settings, err := a.settings(ctx)
		if err != nil {
			return true, err
		}
		switch {
		case !current:
			row["state"] = "cancelled"
		case boolean(maintenance(settings)["active"]):
			row["next_at"] = now + 30
		default:
			var result Object
			result, delivery = a.notificationAttempt(ctx, channel, event)
			if a.ctx.Err() != nil {
				return true, a.ctx.Err()
			}
			attempts := integer(row, "attempts") + 1
			row["attempts"] = attempts
			switch {
			case boolean(result["ok"]):
				row["state"] = "delivered"
			case attempts >= 8:
				row["state"] = "failed"
			default:
				row["next_at"] = time.Now().Unix() + attempts*30
			}
		}
	}
	return true, store.finishNotification(ctx, id, owner, row, delivery)
}

func (a *App) notificationCurrent(ctx context.Context, event, channel Object) (bool, error) {
	if channel == nil || !boolean(channel["active"]) {
		return false, nil
	}
	if id := str(event, "subscriptionId"); id != "" {
		return a.subscriptionNotificationCurrent(ctx, event, channel)
	}
	if id := str(event, "agentId"); id != "" {
		agent, err := a.store.get(ctx, "agent", id)
		if err != nil || agent == nil || !boolean(agent["active"]) {
			return false, err
		}
		event["groupId"] = agent["group_id"]
		return notificationRoutingReason(channel, event) == "", nil
	}
	if str(event, "aiModelId") != "" {
		return a.aiNotificationCurrent(ctx, event, str(channel, "id"))
	}
	if id := str(event, "monitorId"); id != "" {
		monitor, err := a.store.get(ctx, "monitor", id)
		if err != nil || monitor == nil || !boolean(monitor["active"]) {
			return false, err
		}
		policy, err := decodeMonitorOptions(monitor)
		if err != nil {
			return false, err
		}
		event["notificationEnabled"], event["notificationChannelIds"], event["groupId"] = policy["notificationEnabled"] != false, policy["notificationChannelIds"], monitor["group_id"]
		return notificationRoutingReason(channel, event) == "", nil
	}
	return true, nil
}

func (s *Store) outboxSource(column string) string {
	agent := s.jsonPath(column, "event", "agentId")
	monitor := s.jsonPath(column, "event", "monitorId")
	return "(CASE WHEN COALESCE(" + agent + ",'') <> '' THEN 'agent:' || " + agent + " ELSE COALESCE(" + monitor + ",'') END)"
}

func (s *Store) outboxHeadQuery() string {
	state := func(column string) string { return s.jsonPath(column, "state") }
	channel := func(column string) string { return "COALESCE(" + s.jsonPath(column, "channel_id") + ",'')" }
	seq := func(column string) string { return s.documentInt(column, "sequence") }
	query := "SELECT q.id,q.data FROM polaris_documents q WHERE q.kind='outbox' AND " + state("q.data") + "='pending'" +
		" AND (" + s.documentInt("q.data", "next_at") + "<=? OR " + s.documentInt("q.data", "created_at") + "<=?)" +
		" AND NOT EXISTS(SELECT 1 FROM polaris_leases l WHERE l.id='outbox:' || q.id AND l.expires_at>?)" +
		" AND NOT EXISTS(SELECT 1 FROM polaris_documents p WHERE p.kind='outbox' AND " + state("p.data") + "='pending'" +
		" AND " + channel("p.data") + "=" + channel("q.data") + " AND " + s.outboxSource("p.data") + "=" + s.outboxSource("q.data") +
		" AND (" + seq("p.data") + ",p.id)<(" + seq("q.data") + ",q.id))" +
		" ORDER BY " + s.documentInt("q.data", "next_at") + "," + seq("q.data") + ",q.id LIMIT 1"
	if s.postgres {
		query += " FOR UPDATE OF q SKIP LOCKED"
	}
	return query
}

func (s *Store) claimNotification(ctx context.Context, owner string, now int64) (string, Object, error) {
	var id string
	var row Object
	err := s.mutate(ctx, func(t *transaction) error {
		var raw string
		err := t.tx.QueryRowContext(ctx, s.query(s.outboxHeadQuery()), now, now-outboxLifetime, now).Scan(&id, &raw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		claimed, err := s.claimLease(ctx, t.tx, "outbox:"+id, owner, now, 30, false)
		if err != nil || !claimed {
			return err
		}
		row, err = decodeObject(raw)
		return err
	})
	return id, row, err
}

func (s *Store) finishNotification(ctx context.Context, id, owner string, row, delivery Object) error {
	raw, err := json.Marshal(row)
	if err != nil {
		return err
	}
	return s.mutate(ctx, func(t *transaction) error {
		now := time.Now().Unix()
		res, err := t.tx.ExecContext(ctx, s.query("UPDATE polaris_documents SET data=?,updated_at=? WHERE kind='outbox' AND id=? AND "+
			s.jsonPath("data", "state")+"='pending' AND EXISTS(SELECT 1 FROM polaris_leases WHERE id=? AND owner=? AND expires_at>?)"),
			string(raw), now, id, "outbox:"+id, owner, now)
		if err != nil {
			return err
		}
		count, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if count == 1 && delivery != nil {
			return t.put("delivery", str(delivery, "id"), delivery)
		}
		return nil
	})
}

func (t *transaction) pruneNotificationOutbox(now int64) error {
	s := t.store
	state := s.jsonPath("data", "state")
	next := s.documentInt("data", "next_at")
	created := s.documentInt("data", "created_at")
	query := "DELETE FROM polaris_documents WHERE kind='outbox' AND id IN (SELECT id FROM polaris_documents WHERE kind='outbox' AND " + state + "<>'pending' AND " + next + "<? ORDER BY " + next + ",id LIMIT 5000)"
	if _, err := t.tx.Exec(s.query(query), now-86400); err != nil {
		return err
	}
	data := "json_set(data,'$.state','failed')"
	if s.postgres {
		data = "jsonb_set(data::jsonb,'{state}',to_jsonb('failed'::text))::text"
	}
	query = "UPDATE polaris_documents SET data=" + data + ",updated_at=? WHERE kind='outbox' AND " + state + "='pending' AND id IN (SELECT id FROM polaris_documents WHERE kind='outbox' AND " + state + "='pending' AND " + created + "<=? ORDER BY " + created + ",id LIMIT 5000)"
	_, err := t.tx.Exec(s.query(query), now, now-outboxLifetime)
	return err
}
