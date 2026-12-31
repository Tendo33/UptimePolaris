package polaris

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"time"
)

func (a *App) logHostError(phase string, err error) { log.Printf("host_monitor %s: %v", phase, err) }

func (a *App) hostView(ctx context.Context, agent, live Object, public bool) (Object, error) {
	summaries, err := a.latencySummaries(ctx, str(agent, "id"), public, 0, time.Now().Unix())
	if err != nil {
		return nil, err
	}
	return a.hostViewWithLatency(ctx, agent, live, public, summaries)
}

func (a *App) hostViewWithLatency(ctx context.Context, agent, live Object, public bool, summaries []Object) (Object, error) {
	config := hostConfig(agent)
	state, err := a.store.get(ctx, "agent_traffic", str(agent, "id"))
	if err != nil {
		return nil, err
	}
	out := Object{"billing_public": boolean(config["billing_public"])}
	if !public || boolean(config["billing_public"]) {
		for key, value := range config {
			if public && (key == "billing_auto_renew" || key == "billing_alert_days") {
				continue
			}
			out[key] = value
		}
	}
	flags := hostDualStack(live)
	for key, value := range flags {
		out[key] = boolean(agent[key]) || boolean(value)
	}
	for key, value := range trafficView(config, state, time.Now().Unix()) {
		out[key] = value
	}
	if summaries == nil {
		summaries = []Object{}
	}
	out["latency_summaries"] = summaries
	if public && latencyProbesPaused(agent, summaries) {
		out["latency_probes_paused"] = true
	}
	return out, nil
}
func (a *App) updateHost(w http.ResponseWriter, r *http.Request) error {
	input, err := body(r)
	if err != nil {
		return failure("invalid_request", 400)
	}
	if err = validateHostPatch(input); err != nil {
		return err
	}
	var agent Object
	err = a.store.mutate(r.Context(), func(t *transaction) error {
		agent, err = t.getForUpdate("agent", r.PathValue("id"))
		if err != nil {
			return err
		}
		if agent == nil {
			return failure("agent_not_found", 404)
		}
		for key, value := range input {
			agent[key] = value
		}
		agent["updated_at"] = time.Now().Unix()
		return t.put("agent", str(agent, "id"), agent)
	})
	if err != nil {
		return err
	}
	row, err := a.fleetRow(r.Context(), agent)
	if err != nil {
		return err
	}
	respond(w, 200, Object{"ok": true, "agent": row})
	return nil
}
func (a *App) checkHostAlerts(ctx context.Context, now int64) error {
	settings, err := a.settings(ctx)
	if err != nil {
		return err
	}
	if boolean(maintenance(settings)["active"]) {
		return nil
	}
	return a.store.mutate(ctx, func(t *transaction) error {
		agents, err := t.list("agent")
		if err != nil {
			return err
		}
		channels, err := t.list("notification")
		if err != nil {
			return err
		}
		for _, agent := range agents {
			if !boolean(agent["active"]) {
				continue
			}
			config := hostConfig(agent)
			state, err := t.get("agent_traffic", str(agent, "id"))
			if err != nil {
				return err
			}
			view := trafficView(config, state, now)
			alerts := []Object{}
			if billingDue(config, now) {
				alerts = append(alerts, Object{"key": fmt.Sprintf("billing:%s:%d", str(config, "billing_expires_at"), now/86400), "message": fmt.Sprintf("Billing expires at %s. %v %v (%v).", str(config, "billing_expires_at"), config["billing_amount"], config["billing_currency"], config["billing_cycle"])})
			}
			if config["traffic_alert_percent"] != nil && view["traffic_used_percent"] != nil && number(view["traffic_used_percent"]) >= number(config["traffic_alert_percent"]) {
				alerts = append(alerts, Object{"key": "traffic:" + str(view, "traffic_cycle_start"), "message": fmt.Sprintf("Traffic usage %.2f%% (%v / %v bytes, %s); cycle ends %s.", number(view["traffic_used_percent"]), view["traffic_used_bytes"], config["traffic_quota_bytes"], str(config, "traffic_quota_mode"), str(view, "traffic_cycle_end"))})
			}
			for _, alert := range alerts {
				key := str(agent, "id") + ":" + str(alert, "key")
				claimed, err := t.insert("agent_host_alert", key, Object{"id": key, "agent_id": agent["id"], "event_key": alert["key"], "created_at": now})
				if err != nil {
					return err
				}
				if !claimed {
					continue
				}
				event := Object{"agentId": agent["id"], "eventKind": "agent_resource", "eventKey": alert["key"], "monitorName": agent["name"], "monitorTarget": agent["name"], "monitorType": "agent", "status": 2, "message": alert["message"], "at": now, "groupId": agent["group_id"]}
				queued := false
				for _, channel := range channels {
					if !boolean(channel["active"]) || notificationRoutingReason(channel, event) != "" {
						continue
					}
					seq, err := t.next("outbox")
					if err != nil {
						return err
					}
					id := uuid()
					if err = t.put("outbox", id, Object{"id": id, "channel_id": channel["id"], "event": event, "sequence": seq, "created_at": now, "attempts": 0, "next_at": now, "state": "pending"}); err != nil {
						return err
					}
					queued = true
				}
				if !queued {
					if err = t.remove("agent_host_alert", key); err != nil {
						return err
					}
				}
			}
		}
		return nil
	})
}
