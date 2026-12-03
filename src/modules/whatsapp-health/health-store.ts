import type { PoolClient } from "pg";
import { query, queryOne, withTransaction } from "../../db/pool";
import { notifyHealthChanges } from "./health-alerts";
import { HealthChange, HealthContext, HealthSource, PhoneHealthValues } from "./health-types";
import {
  ATTENTION_PHONE_STATUSES,
  isPhoneChangeWorse,
  isTemplateChangeWorse,
  PhoneHealthField,
  TemplateHealthField,
} from "./health-values";

/**
 * All reads and writes of WhatsApp health data (plan/024). Every statement filters by tenant_id except the
 * platform overview, which is the one deliberate cross-tenant read and is only reachable through platform auth.
 *
 * A change is recorded only when a value actually differs, so a webhook Meta delivers twice produces one history
 * row and one alert. The first value ever seen (nothing stored before) is a baseline, not a change, unless it
 * arrives by webhook: then Meta is telling us something just happened.
 */

const PHONE_COLUMNS: ReadonlyArray<{
  key: Exclude<keyof PhoneHealthValues, "displayPhoneDigits">;
  column: PhoneHealthField;
}> = [
  { key: "qualityRating", column: "quality_rating" },
  { key: "phoneStatus", column: "phone_status" },
  { key: "nameStatus", column: "name_status" },
  { key: "codeVerificationStatus", column: "code_verification_status" },
  { key: "messagingLimitTier", column: "messaging_limit_tier" },
  { key: "throughputLevel", column: "throughput_level" },
];

interface ChannelHealthRow {
  waba_id: string | null;
  quality_rating: string | null;
  phone_status: string | null;
  name_status: string | null;
  code_verification_status: string | null;
  messaging_limit_tier: string | null;
  throughput_level: string | null;
  display_phone_digits: string | null;
}

async function insertEvents(
  client: PoolClient,
  context: HealthContext,
  changes: HealthChange[],
  source: HealthSource
): Promise<void> {
  for (const change of changes) {
    await client.query(
      `INSERT INTO whatsapp_health_events
         (tenant_id, channel_id, waba_id, subject_type, subject_name, field, old_value, new_value,
          worsened, source, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        context.tenantId,
        context.channelId,
        context.wabaId,
        change.subjectType,
        change.subjectName,
        change.field,
        change.oldValue,
        change.newValue,
        change.worsened,
        source,
        change.reason ?? null,
      ]
    );
  }
}

/**
 * Stores the number's health values on its channel and records what changed. Only provided (non-null) values are
 * written: a webhook that carries just the messaging tier leaves the quality rating alone.
 * Returns the changes, and alerts the tenant about the ones that got worse unless `notify` is false (the
 * reconcile pass batches its alerts).
 */
export async function applyPhoneHealth(params: {
  tenantId: string;
  channelId: string;
  values: PhoneHealthValues;
  source: HealthSource;
  notify?: boolean;
}): Promise<HealthChange[]> {
  const { tenantId, channelId, values, source } = params;

  const outcome = await withTransaction(async (client) => {
    const found = await client.query<ChannelHealthRow>(
      `SELECT waba_id, quality_rating, phone_status, name_status, code_verification_status,
              messaging_limit_tier, throughput_level, display_phone_digits
         FROM channels
        WHERE id = $1 AND tenant_id = $2 AND type = 'whatsapp'
        FOR UPDATE`,
      [channelId, tenantId]
    );
    const current = found.rows[0];
    if (!current) return null;

    const sets: string[] = ["health_synced_at = now()"];
    const args: unknown[] = [channelId, tenantId];
    const changes: HealthChange[] = [];

    for (const { key, column } of PHONE_COLUMNS) {
      const next = values[key] ?? null;
      if (next === null) continue;
      const previous = current[column];
      if (next === previous) continue;

      args.push(next);
      sets.push(`${column} = $${args.length}`);
      if (column === "quality_rating") sets.push("quality_changed_at = now()");

      if (previous === null && source !== "webhook") continue;
      changes.push({
        subjectType: "phone",
        subjectName: null,
        field: column,
        oldValue: previous,
        newValue: next,
        worsened: isPhoneChangeWorse(column, previous, next),
      });
    }

    const digits = values.displayPhoneDigits ?? null;
    if (digits !== null && digits !== current.display_phone_digits) {
      args.push(digits);
      sets.push(`display_phone_digits = $${args.length}`);
    }

    // `sets` only ever holds the fixed column names above; values travel as parameters.
    await client.query(`UPDATE channels SET ${sets.join(", ")} WHERE id = $1 AND tenant_id = $2`, args);

    const context: HealthContext = { tenantId, channelId, wabaId: current.waba_id };
    await insertEvents(client, context, changes, source);
    return { context, changes };
  });

  if (!outcome) return [];
  if (params.notify !== false) await notifyHealthChanges(outcome.context, outcome.changes, source);
  return outcome.changes;
}

export interface TemplateHealthValues {
  metaTemplateId?: string | null;
  category?: string | null;
  /** What Meta says the category was before this update; used when we have no stored value yet. */
  previousCategory?: string | null;
  status?: string | null;
  qualityScore?: string | null;
  /** What Meta says the score was before this update; used when we have no stored value yet. */
  previousQualityScore?: string | null;
  rejectedReason?: string | null;
}

interface TemplateRow {
  category: string | null;
  status: string | null;
  quality_score: string | null;
  rejected_reason: string | null;
}

/**
 * Stores a template's status, quality score and category (templates belong to the WABA, so the key is
 * tenant + WABA + name + language) and records what changed. Same rules as {@link applyPhoneHealth}.
 */
export async function applyTemplateHealth(params: {
  context: HealthContext;
  name: string;
  language: string;
  values: TemplateHealthValues;
  source: HealthSource;
  notify?: boolean;
}): Promise<HealthChange[]> {
  const { context, name, language, values, source } = params;
  if (!context.wabaId) return [];
  const { tenantId, wabaId } = context;

  const changes = await withTransaction(async (client) => {
    const found = await client.query<TemplateRow>(
      `SELECT category, status, quality_score, rejected_reason
         FROM whatsapp_templates
        WHERE tenant_id = $1 AND waba_id = $2 AND name = $3 AND language = $4
        FOR UPDATE`,
      [tenantId, wabaId, name, language]
    );
    const current = found.rows[0] ?? null;

    const nextStatus = values.status ?? current?.status ?? null;
    const nextQuality = values.qualityScore ?? current?.quality_score ?? null;
    const nextCategory = values.category ?? current?.category ?? null;
    // A reason only makes sense while the template is rejected.
    const nextReason =
      nextStatus && nextStatus !== "REJECTED"
        ? null
        : (values.rejectedReason ?? current?.rejected_reason ?? null);

    const previousQuality = current?.quality_score ?? values.previousQualityScore ?? null;
    const previousCategory = current?.category ?? values.previousCategory ?? null;

    const candidates: Array<{
      field: TemplateHealthField;
      previous: string | null;
      next: string | null;
    }> = [
      { field: "status", previous: current?.status ?? null, next: nextStatus },
      { field: "quality_score", previous: previousQuality, next: nextQuality },
      { field: "category", previous: previousCategory, next: nextCategory },
    ];

    const detected: HealthChange[] = [];
    for (const { field, previous, next } of candidates) {
      if (next === null || next === previous) continue;
      if (previous === null && source !== "webhook") continue; // baseline
      detected.push({
        subjectType: "template",
        subjectName: name,
        field,
        oldValue: previous,
        newValue: next,
        worsened: isTemplateChangeWorse(field, previous, next),
        reason: field === "status" ? nextReason : null,
      });
    }

    const touchedColumn = source === "webhook" ? "last_event_at" : "synced_at";
    await client.query(
      `INSERT INTO whatsapp_templates
         (tenant_id, waba_id, meta_template_id, name, language, category, previous_category,
          status, quality_score, rejected_reason, ${touchedColumn})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       ON CONFLICT (tenant_id, waba_id, name, language) DO UPDATE SET
         meta_template_id  = COALESCE(EXCLUDED.meta_template_id, whatsapp_templates.meta_template_id),
         category          = EXCLUDED.category,
         previous_category = CASE
                               WHEN EXCLUDED.category IS DISTINCT FROM whatsapp_templates.category
                               THEN COALESCE(whatsapp_templates.category, EXCLUDED.previous_category)
                               ELSE whatsapp_templates.previous_category
                             END,
         status            = EXCLUDED.status,
         quality_score     = EXCLUDED.quality_score,
         rejected_reason   = EXCLUDED.rejected_reason,
         ${touchedColumn}  = now(),
         updated_at        = now()`,
      [
        tenantId,
        wabaId,
        values.metaTemplateId ?? null,
        name,
        language,
        nextCategory,
        previousCategory !== nextCategory ? previousCategory : null,
        nextStatus,
        nextQuality,
        nextReason,
      ]
    );

    await insertEvents(client, context, detected, source);
    return detected;
  });

  if (params.notify !== false) await notifyHealthChanges(context, changes, source);
  return changes;
}

/**
 * Records a signal Meta sent that is not a stored value (quality event, display-name decision, account update or
 * alert). A repeat of the same signal within an hour is a webhook retry and is dropped. Returns whether it was new.
 */
export async function recordSignalEvent(
  context: HealthContext,
  change: HealthChange,
  source: HealthSource
): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    `INSERT INTO whatsapp_health_events
       (tenant_id, channel_id, waba_id, subject_type, subject_name, field, old_value, new_value,
        worsened, source, reason)
     SELECT $1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
            $9::boolean, $10::text, $11::text
      WHERE NOT EXISTS (
        SELECT 1 FROM whatsapp_health_events
         WHERE tenant_id = $1::uuid
           AND channel_id IS NOT DISTINCT FROM $2::uuid
           AND waba_id IS NOT DISTINCT FROM $3::text
           AND subject_type = $4::text
           AND COALESCE(subject_name, '') = COALESCE($5::text, '')
           AND field = $6::text
           AND COALESCE(new_value, '') = COALESCE($8::text, '')
           AND created_at > now() - interval '1 hour'
      )
     RETURNING id`,
    [
      context.tenantId,
      context.channelId,
      context.wabaId,
      change.subjectType,
      change.subjectName,
      change.field,
      change.oldValue,
      change.newValue,
      change.worsened,
      source,
      change.reason ?? null,
    ]
  );
  if (!row) return false;
  await notifyHealthChanges(context, [change], source);
  return true;
}

export interface WabaChannel {
  id: string;
  display_phone_digits: string | null;
}

/** Active WhatsApp channels of a tenant that belong to one WABA. */
export async function listWabaChannels(tenantId: string, wabaId: string): Promise<WabaChannel[]> {
  return query<WabaChannel>(
    `SELECT id, display_phone_digits FROM channels
      WHERE tenant_id = $1 AND waba_id = $2 AND type = 'whatsapp' AND status = 'active'
      ORDER BY created_at DESC LIMIT 50`,
    [tenantId, wabaId]
  );
}

export interface HealthEventRow {
  id: string;
  channel_id: string | null;
  subject_type: string;
  subject_name: string | null;
  field: string;
  old_value: string | null;
  new_value: string | null;
  worsened: boolean;
  source: string;
  reason: string | null;
  created_at: string;
}

/**
 * History for one channel: its own number events plus the template and account events of its WABA.
 * Returns null when the channel is not this tenant's, so the route answers 404.
 */
export async function listHealthEvents(
  tenantId: string,
  channelId: string,
  limit: number,
  offset: number
): Promise<HealthEventRow[] | null> {
  const channel = await queryOne<{ waba_id: string | null }>(
    "SELECT waba_id FROM channels WHERE id = $1 AND tenant_id = $2 AND type = 'whatsapp'",
    [channelId, tenantId]
  );
  if (!channel) return null;

  return query<HealthEventRow>(
    `SELECT id, channel_id, subject_type, subject_name, field, old_value, new_value, worsened, source,
            reason, created_at
       FROM whatsapp_health_events
      WHERE tenant_id = $1
        AND (channel_id = $2
             OR (subject_type <> 'phone' AND $3::text IS NOT NULL AND waba_id = $3::text))
      ORDER BY created_at DESC, id DESC
      LIMIT $4 OFFSET $5`,
    [tenantId, channelId, channel.waba_id, limit, offset]
  );
}

export interface TenantHealthSummary {
  channels: Array<{
    id: string;
    displayName: string;
    status: string;
    qualityRating: string | null;
    phoneStatus: string | null;
    nameStatus: string | null;
    messagingLimitTier: string | null;
    throughputLevel: string | null;
    qualityChangedAt: string | null;
    healthSyncedAt: string | null;
  }>;
  templates: {
    total: number;
    byStatus: Record<string, number>;
    byQuality: Record<string, number>;
  };
}

export async function getTenantHealthSummary(tenantId: string): Promise<TenantHealthSummary> {
  const channels = await query<{
    id: string;
    display_name: string;
    status: string;
    quality_rating: string | null;
    phone_status: string | null;
    name_status: string | null;
    messaging_limit_tier: string | null;
    throughput_level: string | null;
    quality_changed_at: string | null;
    health_synced_at: string | null;
  }>(
    `SELECT id, display_name, status, quality_rating, phone_status, name_status, messaging_limit_tier,
            throughput_level, quality_changed_at, health_synced_at
       FROM channels
      WHERE tenant_id = $1 AND type = 'whatsapp'
      ORDER BY created_at DESC
      LIMIT 200`,
    [tenantId]
  );

  const templateCounts = await query<{ status: string | null; quality_score: string | null; n: string }>(
    `SELECT status, quality_score, COUNT(*) AS n
       FROM whatsapp_templates
      WHERE tenant_id = $1
      GROUP BY status, quality_score`,
    [tenantId]
  );

  const templates = { total: 0, byStatus: {} as Record<string, number>, byQuality: {} as Record<string, number> };
  for (const row of templateCounts) {
    const n = Number(row.n);
    templates.total += n;
    const status = row.status ?? "UNKNOWN";
    const quality = row.quality_score ?? "UNKNOWN";
    templates.byStatus[status] = (templates.byStatus[status] ?? 0) + n;
    templates.byQuality[quality] = (templates.byQuality[quality] ?? 0) + n;
  }

  return {
    channels: channels.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      status: row.status,
      qualityRating: row.quality_rating,
      phoneStatus: row.phone_status,
      nameStatus: row.name_status,
      messagingLimitTier: row.messaging_limit_tier,
      throughputLevel: row.throughput_level,
      qualityChangedAt: row.quality_changed_at,
      healthSyncedAt: row.health_synced_at,
    })),
    templates,
  };
}

export interface PlatformHealthOverview {
  summary: {
    activeNumbers: number;
    byQuality: Record<string, number>;
    byStatus: Record<string, number>;
    templatesRed: number;
    templatesPausedOrDisabled: number;
  };
  total: number;
  items: Array<{
    channelId: string;
    tenantId: string;
    tenantName: string;
    displayName: string;
    phoneLast4: string | null;
    qualityRating: string | null;
    phoneStatus: string | null;
    nameStatus: string | null;
    messagingLimitTier: string | null;
    qualityChangedAt: string | null;
    healthSyncedAt: string | null;
  }>;
}

/**
 * Cross-tenant health overview for platform staff. Deliberately tenant-agnostic (staff see every workspace), so
 * it must only ever be reached through the platform-auth router. Phone numbers are masked to the last four digits.
 */
export async function getPlatformHealthOverview(params: {
  limit: number;
  offset: number;
  attentionOnly: boolean;
}): Promise<PlatformHealthOverview> {
  const { limit, offset, attentionOnly } = params;
  const attention = attentionOnly
    ? "AND (c.quality_rating IN ('RED', 'YELLOW') OR c.phone_status = ANY($1::text[]))"
    : "AND $1::text[] IS NOT NULL";

  const [totals, templateRow, countRow, rows] = await Promise.all([
    query<{ quality_rating: string | null; phone_status: string | null; n: string }>(
      `SELECT quality_rating, phone_status, COUNT(*) AS n FROM channels
        WHERE type = 'whatsapp' AND status = 'active'
        GROUP BY quality_rating, phone_status`
    ),
    queryOne<{ red: string; paused: string }>(
      `SELECT COUNT(*) FILTER (WHERE quality_score = 'RED') AS red,
              COUNT(*) FILTER (WHERE status IN ('PAUSED', 'DISABLED')) AS paused
         FROM whatsapp_templates`
    ),
    queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM channels c
        WHERE c.type = 'whatsapp' AND c.status = 'active' ${attention}`,
      [ATTENTION_PHONE_STATUSES]
    ),
    query<{
      id: string;
      tenant_id: string;
      tenant_name: string;
      display_name: string;
      display_phone_digits: string | null;
      quality_rating: string | null;
      phone_status: string | null;
      name_status: string | null;
      messaging_limit_tier: string | null;
      quality_changed_at: string | null;
      health_synced_at: string | null;
    }>(
      `SELECT c.id, c.tenant_id, t.name AS tenant_name, c.display_name, c.display_phone_digits,
              c.quality_rating, c.phone_status, c.name_status, c.messaging_limit_tier,
              c.quality_changed_at, c.health_synced_at
         FROM channels c
         JOIN tenants t ON t.id = c.tenant_id
        WHERE c.type = 'whatsapp' AND c.status = 'active' ${attention}
        ORDER BY (c.quality_rating = 'RED') DESC NULLS LAST,
                 (c.phone_status = ANY($1::text[])) DESC NULLS LAST,
                 (c.quality_rating = 'YELLOW') DESC NULLS LAST,
                 c.quality_changed_at DESC NULLS LAST,
                 c.id
        LIMIT $2 OFFSET $3`,
      [ATTENTION_PHONE_STATUSES, limit, offset]
    ),
  ]);

  const byQuality: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let activeNumbers = 0;
  for (const row of totals) {
    const n = Number(row.n);
    activeNumbers += n;
    const quality = row.quality_rating ?? "UNKNOWN";
    const status = row.phone_status ?? "UNKNOWN";
    byQuality[quality] = (byQuality[quality] ?? 0) + n;
    byStatus[status] = (byStatus[status] ?? 0) + n;
  }

  return {
    summary: {
      activeNumbers,
      byQuality,
      byStatus,
      templatesRed: Number(templateRow?.red ?? 0),
      templatesPausedOrDisabled: Number(templateRow?.paused ?? 0),
    },
    total: Number(countRow?.n ?? 0),
    items: rows.map((row) => ({
      channelId: row.id,
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      displayName: row.display_name,
      phoneLast4: row.display_phone_digits ? row.display_phone_digits.slice(-4) : null,
      qualityRating: row.quality_rating,
      phoneStatus: row.phone_status,
      nameStatus: row.name_status,
      messagingLimitTier: row.messaging_limit_tier,
      qualityChangedAt: row.quality_changed_at,
      healthSyncedAt: row.health_synced_at,
    })),
  };
}
