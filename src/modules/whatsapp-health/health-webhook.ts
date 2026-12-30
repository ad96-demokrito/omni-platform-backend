import { logger } from "../../utils/logger";
import type { Channel } from "../channels/channels.service";
import type { TemplateStatusUpdate } from "../whatsapp-onboarding/template-status";
import { refreshChannelHealth } from "./health-reconcile";
import {
  applyPhoneHealth,
  applyTemplateHealth,
  listWabaChannels,
  recordSignalEvent,
} from "./health-store";
import { HealthContext } from "./health-types";
import {
  isAccountEventWorse,
  isQualityEventWorse,
  normalizeDigits,
  normalizeQuality,
  normalizeReason,
  normalizeToken,
  templateStatusFromEvent,
} from "./health-values";

const log = logger.child({ module: "whatsapp-health-webhook" });

/** The Meta webhook fields this module understands (plan/024). Subscribe the app to all of them in the dashboard. */
export const HEALTH_WEBHOOK_FIELDS = [
  "phone_number_quality_update",
  "phone_number_name_update",
  "account_update",
  "account_alerts",
  "message_template_quality_update",
  "template_category_update",
] as const;

export type HealthSignal =
  | { kind: "phone_quality"; wabaId: string; digits: string | null; event: string | null; currentLimit: string | null }
  | {
      kind: "phone_name";
      wabaId: string;
      digits: string | null;
      decision: string | null;
      reason: string | null;
    }
  | { kind: "account_update"; wabaId: string; event: string | null; detail: string | null }
  | {
      kind: "account_alert";
      wabaId: string;
      alertType: string | null;
      severity: string | null;
      status: string | null;
      description: string | null;
    }
  | {
      kind: "template_quality";
      wabaId: string;
      name: string;
      language: string;
      templateId: string | null;
      previous: string | null;
      current: string | null;
    }
  | {
      kind: "template_category";
      wabaId: string;
      name: string;
      language: string;
      templateId: string | null;
      previous: string | null;
      current: string | null;
    };

type RawValue = Record<string, unknown>;

function asText(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number") return String(value);
  return null;
}

function asObject(value: unknown): RawValue {
  return value && typeof value === "object" ? (value as RawValue) : {};
}

/**
 * Reads the health-related changes out of a Meta webhook body. Every value is normalised; anything that does not
 * look right is dropped rather than stored. Field shapes follow Meta's documentation and must be confirmed against a
 * live account (qa/024), so unknown keys are ignored instead of rejected.
 */
export function parseHealthSignals(body: unknown): HealthSignal[] {
  const entries = (body as { entry?: unknown[] } | null)?.entry;
  if (!Array.isArray(entries)) return [];

  const signals: HealthSignal[] = [];
  for (const rawEntry of entries) {
    const entry = asObject(rawEntry);
    const wabaId = asText(entry.id);
    if (!wabaId || !Array.isArray(entry.changes)) continue;

    for (const rawChange of entry.changes) {
      const change = asObject(rawChange);
      const value = asObject(change.value);

      switch (change.field) {
        case "phone_number_quality_update":
          signals.push({
            kind: "phone_quality",
            wabaId,
            digits: normalizeDigits(value.display_phone_number),
            event: normalizeToken(value.event),
            currentLimit: normalizeToken(value.current_limit),
          });
          break;
        case "phone_number_name_update":
          signals.push({
            kind: "phone_name",
            wabaId,
            digits: normalizeDigits(value.display_phone_number),
            decision: normalizeToken(value.decision),
            reason: normalizeReason(value.rejection_reason),
          });
          break;
        case "account_update": {
          const banInfo = asObject(value.ban_info);
          const violation = asObject(value.violation_info);
          signals.push({
            kind: "account_update",
            wabaId,
            event: normalizeToken(value.event),
            detail: normalizeReason(
              asText(banInfo.waba_ban_state) ?? asText(violation.violation_type)
            ),
          });
          break;
        }
        case "account_alerts":
          signals.push({
            kind: "account_alert",
            wabaId,
            alertType: normalizeToken(value.alert_type),
            severity: normalizeToken(value.alert_severity),
            status: normalizeToken(value.alert_status),
            description: normalizeReason(value.alert_description),
          });
          break;
        case "message_template_quality_update": {
          const name = asText(value.message_template_name);
          const language = asText(value.message_template_language);
          if (!name || !language) break;
          signals.push({
            kind: "template_quality",
            wabaId,
            name,
            language,
            templateId: asText(value.message_template_id),
            previous: normalizeQuality(value.previous_quality_score),
            current: normalizeQuality(value.new_quality_score),
          });
          break;
        }
        case "template_category_update": {
          const name = asText(value.message_template_name);
          const language = asText(value.message_template_language);
          if (!name || !language) break;
          signals.push({
            kind: "template_category",
            wabaId,
            name,
            language,
            templateId: asText(value.message_template_id),
            previous: normalizeToken(value.previous_category),
            current: normalizeToken(value.new_category),
          });
          break;
        }
        default:
          break;
      }
    }
  }
  return signals;
}

/** The WABA a resolved channel belongs to, from the plain column or (older rows) the decrypted credentials. */
function channelWabaId(channel: Channel): string | null {
  return channel.waba_id ?? (channel.credentials?.wabaId as string | undefined) ?? null;
}

/**
 * Picks the number a phone-level event is about. The payload carries the display number, not the phone number id,
 * so match it against the tenant's channels in that WABA. Returns the matching channels; when the number cannot be
 * matched (health not stored yet) every channel of the WABA is returned so each gets refreshed from Meta.
 */
async function channelsForPhoneEvent(
  tenantId: string,
  wabaId: string,
  digits: string | null
): Promise<string[]> {
  const channels = await listWabaChannels(tenantId, wabaId);
  if (digits) {
    const matched = channels.filter((c) => c.display_phone_digits === digits);
    if (matched.length > 0) return matched.map((c) => c.id);
  }
  return channels.map((c) => c.id);
}

/** Refreshes numbers from Meta without holding up the webhook response; a failure is only logged. */
function refreshInBackground(tenantId: string, channelIds: string[]): void {
  for (const channelId of channelIds) {
    refreshChannelHealth(tenantId, channelId, "webhook").catch((err) => {
      log.error("background number refresh failed", err, { tenantId, channelId });
    });
  }
}

/**
 * Applies the health-related fields of a verified Meta webhook. `channel` is the channel the webhook resolved to; its
 * tenant is the only tenant anything is written for, and a change is applied only when its WABA is that channel's
 * WABA, so a payload can never touch another workspace's data. Never throws: the webhook must still answer 200 and
 * go on to process messages.
 */
export async function handleHealthWebhook(channel: Channel, body: unknown): Promise<void> {
  const signals = parseHealthSignals(body);
  if (signals.length === 0) return;

  const tenantId = channel.tenant_id;
  const ownWabaId = channelWabaId(channel);

  for (const signal of signals) {
    if (!ownWabaId || signal.wabaId !== ownWabaId) {
      log.warn("ignoring health webhook for a WABA that is not the resolved channel's", {
        tenantId,
        channelId: channel.id,
      });
      continue;
    }
    try {
      await applySignal(channel, tenantId, signal);
    } catch (err) {
      log.error("failed to apply health webhook", err, {
        tenantId,
        channelId: channel.id,
        kind: signal.kind,
      });
    }
  }
}

async function applySignal(channel: Channel, tenantId: string, signal: HealthSignal): Promise<void> {
  const wabaContext = (channelId: string | null): HealthContext => ({
    tenantId,
    channelId,
    wabaId: signal.wabaId,
  });

  switch (signal.kind) {
    case "phone_quality": {
      const channelIds = await channelsForPhoneEvent(tenantId, signal.wabaId, signal.digits);
      // The payload says what happened and the new tier, not the rating: record it, then read the rating from Meta.
      for (const channelId of channelIds) {
        await recordSignalEvent(
          wabaContext(channelId),
          {
            subjectType: "phone",
            subjectName: null,
            field: "quality_event",
            oldValue: null,
            newValue: signal.event,
            worsened: isQualityEventWorse(signal.event),
          },
          "webhook"
        );
        if (signal.currentLimit && channelIds.length === 1) {
          await applyPhoneHealth({
            tenantId,
            channelId,
            values: { messagingLimitTier: signal.currentLimit },
            source: "webhook",
          });
        }
      }
      refreshInBackground(tenantId, channelIds);
      return;
    }
    case "phone_name": {
      const channelIds = await channelsForPhoneEvent(tenantId, signal.wabaId, signal.digits);
      for (const channelId of channelIds) {
        await recordSignalEvent(
          wabaContext(channelId),
          {
            subjectType: "phone",
            subjectName: null,
            field: "name_decision",
            oldValue: null,
            newValue: signal.decision,
            worsened: signal.decision === "REJECTED" || signal.decision === "DECLINED",
            reason: signal.reason,
          },
          "webhook"
        );
      }
      refreshInBackground(tenantId, channelIds);
      return;
    }
    case "account_update":
      await recordSignalEvent(
        wabaContext(channel.id),
        {
          subjectType: "account",
          subjectName: null,
          field: "account_update",
          oldValue: null,
          newValue: signal.event,
          worsened: isAccountEventWorse(signal.event),
          reason: signal.detail,
        },
        "webhook"
      );
      refreshInBackground(tenantId, [channel.id]);
      return;
    case "account_alert":
      await recordSignalEvent(
        wabaContext(channel.id),
        {
          subjectType: "account",
          subjectName: null,
          field: "account_alert",
          oldValue: signal.status,
          newValue: signal.alertType,
          worsened: signal.severity === "CRITICAL" && signal.status !== "RESOLVED",
          reason: signal.description,
        },
        "webhook"
      );
      return;
    case "template_quality":
      await applyTemplateHealth({
        context: wabaContext(channel.id),
        name: signal.name,
        language: signal.language,
        values: {
          metaTemplateId: signal.templateId,
          qualityScore: signal.current,
          previousQualityScore: signal.previous,
        },
        source: "webhook",
      });
      return;
    case "template_category":
      await applyTemplateHealth({
        context: wabaContext(channel.id),
        name: signal.name,
        language: signal.language,
        values: {
          metaTemplateId: signal.templateId,
          category: signal.current,
          previousCategory: signal.previous,
        },
        source: "webhook",
      });
      return;
  }
}

/**
 * Stores the outcome of a `message_template_status_update` (approved, rejected, paused...) next to the existing
 * audit entry and realtime toast, so the template's status survives a page reload. Never throws.
 */
export async function recordTemplateStatusUpdate(
  channel: Channel,
  update: TemplateStatusUpdate
): Promise<void> {
  try {
    const ownWabaId = channelWabaId(channel);
    const status = templateStatusFromEvent(update.event);
    if (!ownWabaId || update.wabaId !== ownWabaId || !status || !update.language) return;

    await applyTemplateHealth({
      context: { tenantId: channel.tenant_id, channelId: channel.id, wabaId: ownWabaId },
      name: update.templateName,
      language: update.language,
      values: {
        metaTemplateId: update.templateId,
        status,
        rejectedReason: normalizeReason(update.reason),
      },
      source: "webhook",
    });
  } catch (err) {
    log.error("failed to store template status update", err, {
      tenantId: channel.tenant_id,
      channelId: channel.id,
    });
  }
}
