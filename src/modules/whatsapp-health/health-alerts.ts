import { query, queryOne } from "../../db/pool";
import { ensureRedisConnected, redis } from "../../db/redis";
import { logger } from "../../utils/logger";
import { AuditService } from "../audit/audit.service";
import { emailService } from "../email/email.service";
import { emitRealtimeEvent } from "../realtime/websocket.service";
import { HealthChange, HealthContext, HealthSource } from "./health-types";
import { labelForField } from "./health-values";

const log = logger.child({ module: "whatsapp-health-alerts" });

/** The same alert (same subject, field and new value) is not repeated within this window. */
const ALERT_COOLDOWN_SECONDS = 6 * 60 * 60;

/** Owners and admins who get the email. Capped so a large workspace cannot turn one alert into a mail storm. */
const MAX_EMAIL_RECIPIENTS = 10;

function describeChange(change: HealthChange): string {
  const what = labelForField(change.field);
  const subject =
    change.subjectType === "template" && change.subjectName
      ? `Template "${change.subjectName}"`
      : change.subjectType === "account"
        ? "WhatsApp account"
        : "Number";
  const from = change.oldValue ? `${change.oldValue} → ` : "";
  const reason = change.reason ? ` (${change.reason})` : "";
  return `${subject}: ${what} ${from}${change.newValue ?? "unknown"}${reason}`;
}

/**
 * Whether this alert is new. Redis SET NX makes the first caller win; if Redis is unavailable the alert is let
 * through, because a duplicate email is better than a missed one.
 */
async function claimAlert(context: HealthContext, change: HealthChange): Promise<boolean> {
  const scope = context.channelId ?? context.wabaId ?? "unknown";
  const key =
    `tenant:${context.tenantId}:health-alert:${scope}:${change.subjectType}:` +
    `${change.subjectName ?? ""}:${change.field}:${change.newValue ?? ""}`;
  try {
    await ensureRedisConnected();
    const claimed = await redis.set(key, "1", { NX: true, EX: ALERT_COOLDOWN_SECONDS });
    return claimed !== null;
  } catch (err) {
    log.warn("alert cooldown check failed; sending anyway", {
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

async function sendAlertEmail(
  context: HealthContext,
  changes: HealthChange[]
): Promise<void> {
  const recipients = await query<{ email: string }>(
    `SELECT email FROM users
      WHERE tenant_id = $1 AND role IN ('owner', 'admin')
      ORDER BY created_at LIMIT $2`,
    [context.tenantId, MAX_EMAIL_RECIPIENTS]
  );
  if (recipients.length === 0) return;

  const tenant = await queryOne<{ name: string }>("SELECT name FROM tenants WHERE id = $1", [
    context.tenantId,
  ]);
  const channel = context.channelId
    ? await queryOne<{ display_name: string }>(
        "SELECT display_name FROM channels WHERE id = $1 AND tenant_id = $2",
        [context.channelId, context.tenantId]
      )
    : null;

  await emailService.sendChannelHealthAlert({
    to: recipients.map((row) => row.email),
    tenantName: tenant?.name ?? "your workspace",
    channelName: channel?.display_name ?? null,
    lines: changes.map(describeChange),
  });
}

/**
 * Tells the tenant about the changes that got worse: audit log always, then (once per cooldown window) a realtime
 * event for open screens and an email to owners and admins. Never throws: a failed alert must not fail the
 * webhook or the reconcile pass that found the change.
 */
export async function notifyHealthChanges(
  context: HealthContext,
  changes: HealthChange[],
  source: HealthSource
): Promise<void> {
  const worsened = changes.filter((change) => change.worsened);
  if (worsened.length === 0) return;

  try {
    await AuditService.record({
      tenantId: context.tenantId,
      action: "whatsapp.health_worsened",
      resourceType: "channel",
      resourceId: context.channelId,
      details: {
        source,
        wabaId: context.wabaId,
        changes: worsened.map((c) => ({
          subjectType: c.subjectType,
          subjectName: c.subjectName,
          field: c.field,
          oldValue: c.oldValue,
          newValue: c.newValue,
        })),
      },
    });

    const fresh: HealthChange[] = [];
    for (const change of worsened) {
      if (await claimAlert(context, change)) fresh.push(change);
    }
    if (fresh.length === 0) return;

    const phoneOrAccount = fresh.filter((c) => c.subjectType !== "template");
    const templates = fresh.filter((c) => c.subjectType === "template");
    const payload = (items: HealthChange[]) => ({
      channelId: context.channelId,
      changes: items.map((c) => ({
        subjectType: c.subjectType,
        subjectName: c.subjectName,
        field: c.field,
        oldValue: c.oldValue,
        newValue: c.newValue,
        summary: describeChange(c),
      })),
    });
    if (phoneOrAccount.length > 0) {
      await emitRealtimeEvent(context.tenantId, "channel:health", payload(phoneOrAccount));
    }
    if (templates.length > 0) {
      await emitRealtimeEvent(context.tenantId, "template:health", payload(templates));
    }

    await sendAlertEmail(context, fresh);
  } catch (err) {
    log.error("failed to send WhatsApp health alert", err, {
      tenantId: context.tenantId,
      channelId: context.channelId,
    });
  }
}
