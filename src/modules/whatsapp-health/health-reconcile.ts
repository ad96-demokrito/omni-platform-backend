import { getGraphApiBaseUrl } from "../../config/meta";
import { query } from "../../db/pool";
import { withLock } from "../../db/redis";
import { logger } from "../../utils/logger";
import { getChannelWithCredentials } from "../channels/channels.service";
import { getMetaPhoneNumberDetails } from "../whatsapp-onboarding/embedded-signup.service";
import { listTemplateHealth } from "../whatsapp-onboarding/templates.service";
import { notifyHealthChanges } from "./health-alerts";
import { applyPhoneHealth, applyTemplateHealth } from "./health-store";
import { HealthChange, HealthSource } from "./health-types";
import { normalizeQuality, normalizeToken, phoneValuesFromMeta } from "./health-values";

const log = logger.child({ module: "whatsapp-health-reconcile" });

const DEFAULT_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MIN_RECONCILE_INTERVAL_MS = 10 * 60 * 1000;

/** WA_HEALTH_RECONCILE_MODE: `on` (default) runs the periodic pass, `off` disables it. */
export function healthReconcileEnabled(): boolean {
  return (process.env.WA_HEALTH_RECONCILE_MODE ?? "on").trim().toLowerCase() !== "off";
}

/** WA_HEALTH_RECONCILE_INTERVAL_MS, default 6 hours, never less than 10 minutes (Meta rate limits per app). */
export function healthReconcileIntervalMs(): number {
  const configured = Number(process.env.WA_HEALTH_RECONCILE_INTERVAL_MS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_RECONCILE_INTERVAL_MS;
  return Math.max(MIN_RECONCILE_INTERVAL_MS, Math.floor(configured));
}

/** Only one API instance runs the periodic pass at a time. Longer than any pass should take. */
const RECONCILE_LOCK_KEY = "whatsapp-health:reconcile";
const RECONCILE_LOCK_TTL_MS = 30 * 60 * 1000;

/** Graph calls in flight at once. Small on purpose: this is background work and Meta rate-limits per app. */
const RECONCILE_CONCURRENCY = 3;

/** Upper bound of numbers refreshed in one pass; the least recently checked go first. */
const RECONCILE_MAX_CHANNELS = 1000;

/**
 * Reads one number's current health from Meta and stores it. Returns the changes, or null when the channel is not
 * an active WhatsApp channel with a token, or Meta could not be reached (nothing is changed in that case).
 */
export async function refreshChannelHealth(
  tenantId: string,
  channelId: string,
  source: HealthSource,
  options: { notify?: boolean } = {}
): Promise<HealthChange[] | null> {
  const channel = await getChannelWithCredentials(tenantId, channelId);
  if (!channel || channel.type !== "whatsapp" || channel.status !== "active") return null;

  const phoneNumberId = channel.credentials?.phoneNumberId as string | undefined;
  const accessToken = channel.credentials?.accessToken as string | undefined;
  if (!phoneNumberId || !accessToken) return null;

  const details = await getMetaPhoneNumberDetails(phoneNumberId, accessToken);
  if (!details) return null;

  return applyPhoneHealth({
    tenantId,
    channelId,
    values: phoneValuesFromMeta(details),
    source,
    notify: options.notify,
  });
}

/**
 * Reads every template of one WABA from Meta and stores status, quality and category. Alerts are sent once for the
 * whole WABA, not per template. Templates Meta no longer lists are marked DELETED (only when the list was complete).
 */
export async function reconcileWabaTemplates(params: {
  tenantId: string;
  wabaId: string;
  channelId: string;
  accessToken: string;
  source: HealthSource;
}): Promise<HealthChange[]> {
  const { tenantId, wabaId, channelId, accessToken, source } = params;
  const context = { tenantId, channelId, wabaId };

  const { templates, complete } = await listTemplateHealth(wabaId, accessToken, getGraphApiBaseUrl());

  const changes: HealthChange[] = [];
  for (const template of templates) {
    const applied = await applyTemplateHealth({
      context,
      name: template.name,
      language: template.language,
      values: {
        metaTemplateId: template.id,
        category: normalizeToken(template.category),
        status: normalizeToken(template.status),
        qualityScore: normalizeQuality(template.qualityScore),
        rejectedReason: template.rejectedReason,
      },
      source,
      notify: false,
    });
    changes.push(...applied);
  }

  if (complete) {
    // Templates Meta did not list are gone. The seen set is compared, not timestamps, so a clock difference between
    // this server and the database cannot mark a fresh template as deleted. A template that just got a webhook is
    // left alone: it may have been created after the list was read.
    await query(
      `UPDATE whatsapp_templates t
          SET status = 'DELETED', updated_at = now()
        WHERE t.tenant_id = $1 AND t.waba_id = $2
          AND t.status IS DISTINCT FROM 'DELETED'
          AND (t.last_event_at IS NULL OR t.last_event_at < now() - interval '5 minutes')
          AND NOT EXISTS (
            SELECT 1 FROM unnest($3::text[], $4::text[]) AS seen(name, language)
             WHERE seen.name = t.name AND seen.language = t.language
          )`,
      [tenantId, wabaId, templates.map((t) => t.name), templates.map((t) => t.language)]
    );
  }

  await notifyHealthChanges(context, changes, source);
  return changes;
}

export interface ReconcileResult {
  channels: number;
  failedChannels: number;
  wabas: number;
  failedWabas: number;
  changes: number;
}

interface ActiveChannelRow {
  id: string;
  tenant_id: string;
  waba_id: string | null;
}

async function inChunks<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += size) {
    await Promise.all(items.slice(start, start + size).map(work));
  }
}

/**
 * Safety net for missed webhooks: refreshes every active WhatsApp number and every connected WABA's templates.
 * One tenant failing never stops the pass. Returns null when another instance already holds the lock.
 */
export async function reconcileAllHealth(): Promise<ReconcileResult | null> {
  const outcome = await withLock(RECONCILE_LOCK_KEY, RECONCILE_LOCK_TTL_MS, async () => {
    // Cross-tenant by design: a background job over every workspace. Each unit of work below is tenant-scoped.
    const channels = await query<ActiveChannelRow>(
      `SELECT id, tenant_id, waba_id FROM channels
        WHERE type = 'whatsapp' AND status = 'active'
        ORDER BY health_synced_at ASC NULLS FIRST
        LIMIT $1`,
      [RECONCILE_MAX_CHANNELS]
    );

    const result: ReconcileResult = {
      channels: channels.length,
      failedChannels: 0,
      wabas: 0,
      failedWabas: 0,
      changes: 0,
    };

    // The numbers with no health stored yet are the first to be filled in (NULLS FIRST above), and their first
    // pass is a baseline, so it raises no alerts.
    await inChunks(channels, RECONCILE_CONCURRENCY, async (row) => {
      try {
        const changes = await refreshChannelHealth(row.tenant_id, row.id, "reconcile");
        if (changes === null) result.failedChannels += 1;
        else result.changes += changes.length;
      } catch (err) {
        result.failedChannels += 1;
        log.error("number health refresh failed", err, { tenantId: row.tenant_id, channelId: row.id });
      }
    });

    // Templates belong to the WABA: one read per WABA, using the first channel that has a token.
    const wabas = new Map<string, ActiveChannelRow>();
    for (const row of channels) {
      if (row.waba_id && !wabas.has(`${row.tenant_id}:${row.waba_id}`)) {
        wabas.set(`${row.tenant_id}:${row.waba_id}`, row);
      }
    }
    result.wabas = wabas.size;

    await inChunks([...wabas.values()], RECONCILE_CONCURRENCY, async (row) => {
      try {
        const channel = await getChannelWithCredentials(row.tenant_id, row.id);
        const accessToken = channel?.credentials?.accessToken as string | undefined;
        if (!channel || !row.waba_id || !accessToken) {
          result.failedWabas += 1;
          return;
        }
        const changes = await reconcileWabaTemplates({
          tenantId: row.tenant_id,
          wabaId: row.waba_id,
          channelId: row.id,
          accessToken,
          source: "reconcile",
        });
        result.changes += changes.length;
      } catch (err) {
        result.failedWabas += 1;
        log.error("template health reconcile failed", err, {
          tenantId: row.tenant_id,
          channelId: row.id,
        });
      }
    });

    return result;
  });

  return outcome === "locked" ? null : outcome;
}
