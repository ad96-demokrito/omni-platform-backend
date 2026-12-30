/**
 * Meta notifies us of template review outcomes through the `message_template_status_update` webhook field
 * (APPROVED, REJECTED, PENDING, PAUSED, DISABLED, ...). Templates themselves are read live from the WABA, so the
 * webhook is only used to tell the tenant's open inbox/channels screens that a status changed.
 */
export const TEMPLATE_STATUS_FIELD = "message_template_status_update";

export interface TemplateStatusUpdate {
  wabaId: string;
  templateId: string | null;
  templateName: string;
  language: string | null;
  event: string;
  reason: string | null;
}

interface RawChange {
  field?: unknown;
  value?: {
    event?: unknown;
    message_template_id?: unknown;
    message_template_name?: unknown;
    message_template_language?: unknown;
    reason?: unknown;
  };
}

interface RawEntry {
  id?: unknown;
  changes?: RawChange[];
}

function asString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number") return String(value);
  return null;
}

export function parseTemplateStatusUpdates(body: unknown): TemplateStatusUpdate[] {
  const entries = (body as { entry?: RawEntry[] } | null)?.entry;
  if (!Array.isArray(entries)) return [];

  const updates: TemplateStatusUpdate[] = [];
  for (const entry of entries) {
    const wabaId = asString(entry?.id);
    if (!wabaId || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (change?.field !== TEMPLATE_STATUS_FIELD) continue;
      const templateName = asString(change.value?.message_template_name);
      const event = asString(change.value?.event);
      if (!templateName || !event) continue;
      updates.push({
        wabaId,
        templateId: asString(change.value?.message_template_id),
        templateName,
        language: asString(change.value?.message_template_language),
        event,
        reason: asString(change.value?.reason),
      });
    }
  }
  return updates;
}
