import { validMailConfig } from './smtp';
import type { Env, NotificationScope } from '../../types';
import { D1Adapter } from '../db/d1';
import { getDB } from '../db/factory';
import { deliveriesSQL } from '../db/sql/deliveries';
import { placeholderFor } from '../db/sql/dialect';
import { notificationSQL } from '../db/sql/notifications';
import { isNotificationLanguage } from '../../../../../shared/notification-language';
import type { NotificationRoutingScope } from '../../../../../shared/notification-policy';

/** Notification providers; keep validation, delivery and console fields aligned when adding one. / 通知提供商；新增时须保持验证、投递和控制台字段一致。 */
export type NotificationType =
  | 'telegram'
  | 'feishu'
  | 'slack'
  | 'discord'
  | 'webhook'
  | 'apprise'
  | 'serverchan'
  | 'smtp'
  | 'qqbot';

/** Runtime provider allow-list, checked for completeness against NotificationType below. / 运行时提供商白名单，下方与 NotificationType 比较以检查完整性。 */
export const NOTIFICATION_TYPES = [
  'telegram',
  'feishu',
  'slack',
  'discord',
  'webhook',
  'apprise',
  'serverchan',
  'smtp',
  'qqbot',
] as const;

/** Fail compilation when the runtime allow-list omits a NotificationType. / 运行时白名单遗漏 NotificationType 时使编译失败。 */
type MissingType = Exclude<NotificationType, (typeof NOTIFICATION_TYPES)[number]>;

const _allTypesListed: MissingType extends never ? true : never = true;

void _allTypesListed;

export interface NotificationChannel extends NotificationRoutingScope {
  id: string;
  name: string;
  type: NotificationType;
  /** Parsed from config_json. Never returned raw to a logger. / 从 config_json 解析，绝不向日志器返回原始内容。 */
  config: Record<string, string>;
  /** Group UUIDs; an empty scope accepts every monitor, including ungrouped monitors. / 分组 UUID；空范围接受所有监控，包括未分组监控。 */
  group_ids: NotificationScope;
  active: number;
  created_at: number;
  updated_at: number;
}

export async function loadChannels(
  env: Env,
  opts?: { activeOnly?: boolean },
): Promise<NotificationChannel[]> {
  const db = getDB(env);
  const sql = opts?.activeOnly
    ? notificationSQL[db.type].listActive
    : notificationSQL[db.type].listAll;
  const rows = await db.query<StoredChannel>(sql);
  const channels = rows.map(toChannel);
  if (channels.length === 0) return channels;

  const scopes: { notification_id: string; group_id: string }[] = [];
  for (let offset = 0; offset < channels.length; offset += 80) {
    const batch = channels.slice(offset, offset + 80);
    const placeholders = batch.map(() => '?').join(',');
    scopes.push(...await db.query<{ notification_id: string; group_id: string }>(
      notificationSQL[db.type].scopesForChannels(placeholders),
      batch.map((ch) => ch.id),
    ));
  }

  const byChannel = new Map<string, string[]>();
  for (const row of scopes) {
    const list = byChannel.get(row.notification_id) ?? [];
    list.push(row.group_id);
    byChannel.set(row.notification_id, list);
  }
  // channel with no rows is unscoped, and an unscoped channel is `[]`, which
  // `scopeMatches` reads as "every monitor".
  // 没有关联行的渠道不限制范围；其值为 `[]`，`scopeMatches` 将其解释为“所有监控”。
  for (const ch of channels) ch.group_ids = byChannel.get(ch.id) ?? [];
  return channels;
}

interface StoredChannel {
  event_kinds?: string;
  source_types?: string;
  id: string;
  name: string;
  type: NotificationType;
  config_json: string;
  active: number;
  created_at: number;
  updated_at: number;
}

function toChannel(row: StoredChannel): NotificationChannel {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config: parseConfig(row.config_json),
    // `groups` is loaded with the channel; empty means every group. / `groups` 随渠道加载；空表示全部。
    group_ids: [],
    event_kinds: JSON.parse(row.event_kinds ?? '["monitor_state","ai_state","agent_resource"]'),
    source_types: JSON.parse(row.source_types ?? '["local"]'),
    active: row.active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Keep only string config values; drop the rest instead of coercing. / 只保留字符串配置值，其余丢弃而不强转。 */
export function sanitizeConfig(v: unknown): Record<string, string> {
  if (v === null || typeof v !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

function parseConfig(json: string): Record<string, string> {
  try {
    return sanitizeConfig(JSON.parse(json));
  } catch {
    return {};
  }
}

/** Channel settings and scope become visible together. / 渠道配置与投递范围原子生效。 */
export async function createChannel(
  env: Env,
  input: {
    event_kinds?: NotificationRoutingScope['event_kinds'];
    source_types?: NotificationRoutingScope['source_types'];
    name: string;
    type: NotificationType;
    config: Record<string, string>;
    group_ids?: string[];
    active?: number;
  },
  channelId?: string,
): Promise<string> {
  const id = channelId ?? crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const db = getDB(env);
  const scopeDefaults = { event_kinds: input.event_kinds ?? ['monitor_state', 'ai_state', 'agent_resource'], source_types: input.source_types ?? ['local'] };
  const columns = ['id', 'name', 'type', 'config_json', 'active', 'created_at', 'updated_at', 'event_kinds', 'source_types'];
  await db.commit([{ sql: `INSERT INTO notifications (${columns.join(',')}) VALUES (${columns.map((_, index) => placeholderFor(db.type, index + 1)).join(',')})`, params: [
    id,
    input.name,
    input.type,
    JSON.stringify(input.config),
    input.active ?? 1,
    now,
    now,
    ...Object.values(scopeDefaults).map(value => JSON.stringify(value)),
  ] }, ...channelGroupWrites(db.type, id, input.group_ids)]);
  return id;
}

/**
 * Partial update; omitted fields keep their stored value.
 *
 * `config` replaces the whole object, because the form edits every provider
 * field at once and a merge would make an emptied input indistinguishable
 * from an omitted one. `group_ids` follows the same rule, with `[]` meaning
 * "clear the scope" and absent meaning "leave it alone" — test against
 * `undefined`, never truthiness or length.
 * `config` 整体替换；`group_ids` 用 undefined 判断，`[]` 清空范围。
 */
export async function updateChannel(
  env: Env,
  id: string,
  input: Partial<{
    event_kinds: NotificationRoutingScope['event_kinds'];
    source_types: NotificationRoutingScope['source_types'];
    name: string;
    type: NotificationType;
    config: Record<string, string>;
    group_ids: string[];
    active: number;
  }>,
): Promise<boolean> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const db = getDB(env);
  let position = 1;
  const token = () => placeholderFor(db.type, position++);
  for (const field of ['event_kinds', 'source_types'] as const) {
    if (input[field] !== undefined) { sets.push(`${field} = ${token()}`); values.push(JSON.stringify(input[field])); }
  }

  if (input.name !== undefined) {
    sets.push(`name = ${token()}`);
    values.push(input.name);
  }
  if (input.type !== undefined) {
    sets.push(`type = ${token()}`);
    values.push(input.type);
  }
  if (input.config !== undefined) {
    sets.push(`config_json = ${token()}`);
    values.push(JSON.stringify(input.config));
  }
  /** `active` is checked against undefined so paused (0) is not ignored. / `active` 用 undefined 判断，避免忽略暂停值 0。 */
  if (input.active !== undefined) {
    sets.push(`active = ${token()}`);
    values.push(input.active ? 1 : 0);
  }

  /** A scope-only update still touches `updated_at`; a no-op request reads, not writes. / 只改范围也要更新 `updated_at`；无变更请求只读不写。 */
  const touched = sets.length > 0 || input.group_ids !== undefined;
  if (!touched) return (await loadChannels(env)).some((ch) => ch.id === id);

  sets.push(`updated_at = ${token()}`);
  values.push(Math.floor(Date.now() / 1000));
  const idPlaceholder = placeholderFor(db.type, position);
  values.push(id);

  const changes = await db.commit([{
    sql: notificationSQL[db.type].updateById(sets.join(', '), idPlaceholder),
    params: values,
  }, ...channelGroupWrites(db.type, id, input.group_ids)]);
  return changes[0] > 0;
}

function channelGroupWrites(type: 'd1' | 'postgres', id: string, groupIds?: string[]): { sql: string; params: unknown[] }[] {
  if (groupIds === undefined) return [];
  const token = (position: number) => placeholderFor(type, position);
  return [
    { sql: notificationSQL[type].deleteScopeForChannel, params: [id] },
    ...[...new Set(groupIds)].map(groupId => ({
      sql: `INSERT INTO notification_groups (notification_id, group_id)
        SELECT ${token(1)}, ${token(2)} WHERE EXISTS (SELECT 1 FROM notifications WHERE id=${token(3)})`,
      params: [id, groupId, id],
    })),
  ];
}

/**
 * Delete a channel, its scope rows and its delivery history in one batch.
 *
 * Delivery rows carry `channel_id` and `/stats` aggregates by that column
 * without joining `notifications`; if they survived, a deleted channel would
 * keep contributing to `sent24h` and look like sends from nowhere. The first
 * DELETE's `changes` answers whether the channel existed (the route's 404).
 * 一次批量删除渠道、范围行和投递历史；否则已删除渠道仍会计入统计。
 */
export async function deleteChannel(env: Env, id: string): Promise<boolean> {
  const db = getDB(env);

  // Single transaction; the first DELETE's changes is the 404 signal. / 单事务；首个 DELETE 的变更数决定 404。
  if (db instanceof D1Adapter) {
    const changes = await db.batchAll([
      { sql: notificationSQL.d1.delete, params: [id] },
      { sql: notificationSQL.d1.deleteScopeForChannel, params: [id] },
      { sql: deliveriesSQL.d1.deleteForChannel, params: [id] },
    ]);
    return (changes[0] ?? 0) > 0;
  }
  return db.transaction(async (tx) => {
    const r = await tx.execute(notificationSQL[db.type].delete, [id]);
    await tx.execute(notificationSQL[db.type].deleteScopeForChannel, [id]);
    await tx.execute(deliveriesSQL[db.type].deleteForChannel, [id]);
    return r.rowsAffected > 0;
  });
}

/**
 * Validate a channel config; returns an error code or null.
 *
 * Codes because the console translates them. URL fields must be `https:`:
 * these URLs carry a credential in the path or are the credential itself, and
 * `http://` would put it on the wire in the clear.
 * URL 字段必须是 https，否则凭据会明文传输。
 */
export function validateConfig(
  type: NotificationType,
  config: Record<string, string>,
): string | null {
  if (config.language !== undefined && !isNotificationLanguage(config.language)) return 'notification_language_invalid';
  /** Shared rule for the providers whose whole config is one webhook URL. / 整个配置只有一个 webhook URL 的提供商共用规则。 */
  const requireHttpsUrl = (field: string, code: string): string | null => {
    const url = config[field]?.trim();
    if (!url) return code;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') return code;
      if (!parsed.hostname) return code;
    } catch {
      return code;
    }
    return null;
  };

  switch (type) {
    case 'telegram':
      if (!config.bot_token?.trim()) return 'telegram_token_required';
      if (!config.chat_id?.trim()) return 'telegram_chat_required';
      return null;

    case 'feishu':
      return requireHttpsUrl('webhook_url', 'feishu_url_invalid') === null
        ? null
        : config.webhook_url?.trim()
          ? 'feishu_url_invalid'
          : 'feishu_url_required';

    case 'slack':
      // A Slack incoming-webhook URL is a credential: anyone holding it can post
      // to the channel. Hence https, and hence not accepting a bare channel name.
      // Slack incoming-webhook URL 是凭据：持有者可向渠道发帖，因此要求 HTTPS，
      // 也不接受仅有渠道名称的值。
      return requireHttpsUrl('webhook_url', 'slack_url_invalid') === null
        ? null
        : config.webhook_url?.trim()
          ? 'slack_url_invalid'
          : 'slack_url_required';

    case 'discord':
      return requireHttpsUrl('webhook_url', 'discord_url_invalid') === null
        ? null
        : config.webhook_url?.trim()
          ? 'discord_url_invalid'
          : 'discord_url_required';

    case 'apprise': {
      /** Apprise needs `url` plus either `urls` or `key`; missing both would notify nobody. / Apprise 需要 `url` 加上 `urls` 或 `key`，两者都缺会无人收到通知。 */
      const urlError = requireHttpsUrl('url', 'apprise_url_invalid');
      if (urlError) return config.url?.trim() ? 'apprise_url_invalid' : 'apprise_url_required';
      if (!config.key?.trim() && !config.urls?.trim()) return 'apprise_urls_required';
      return null;
    }

    case 'serverchan':
      if (!config.sendkey?.trim()) return 'serverchan_key_required';
      return /^sctp\d+t[A-Za-z0-9_-]+$/.test(config.sendkey.trim()) ? null : 'serverchan_key_invalid';

    case 'smtp': return validMailConfig(config) ? null : 'smtp_invalid';
    case 'qqbot': {
      if (!config.app_id?.trim()) return 'qqbot_app_id_required';
      if (!config.client_secret?.trim()) return 'qqbot_client_secret_required';
      const targetType = config.target_type?.trim() ?? '';
      if (!['group', 'c2c', 'channel'].includes(targetType)) return 'qqbot_target_type_invalid';
      const targetId = config.target_id?.trim() ?? '';
      if (!targetId) return 'qqbot_target_id_required';
      return /^[A-Za-z0-9_-]+$/.test(targetId) ? null : 'qqbot_target_id_invalid';
    }

    case 'webhook':
      return requireHttpsUrl('url', 'webhook_url_invalid') === null
        ? null
        : config.url?.trim()
          ? 'webhook_url_invalid'
          : 'webhook_url_required';

    default:
      // Unknown type from a newer deployment: refuse rather than pass silently. / 来自更新版本的未知类型：拒绝而不是静默通过。
      return 'unsupported_type';
  }
}
