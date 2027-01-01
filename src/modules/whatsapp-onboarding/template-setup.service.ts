import { query, queryOne } from "../../db/pool";
import { httpError } from "../../utils/http-error";
import { interpolate } from "../../utils/interpolate";
import { normalizeTemplateMessage, type BroadcastDefinition, type TemplateMessage } from "../campaigns/campaigns.types";
import {
  assertTenantOwnsCarouselMedia,
  findBlankTemplateValue,
  mapCarouselCardTexts,
  normalizeCarouselCards,
} from "../channels/carousel-send";
import { getChannelWithCredentials } from "../channels/channels.service";
import { mapButtonValues } from "../channels/template-button-values";
import { getFieldDefaults } from "../contact-fields/contact-fields.service";
import { contactVariables } from "../contacts/contact-variables";
import { signedMediaUrl, tenantOwnsKey } from "../media/media.service";
import { findMissingValue, keepNeededValues, type TemplateContent } from "./template-values";
import type { WhatsAppTemplate } from "./templates.service";

/**
 * Where the values of a template come from, set up once per WhatsApp account, template and language. A setup is an
 * ordinary TemplateMessage whose values can hold {{field}} or {{field|used when empty}}.
 */

/** `{{city}}`, `{{contact.city}}` and `{{contact.attributes.city}}` all read the field `city`. */
const FIELD_REFERENCE = /\{\{\s*(?:contact\.(?:attributes\.)?)?(\w+)\s*(?:\|([^{}]*))?\}\}/g;

/** Identifies a template; `wabaId` is the WhatsApp account. */
export interface TemplateKey {
  tenantId: string;
  wabaId: string;
  name: string;
  language: string;
}

/** Applies `fn` to every value a person typed or chose. */
function mapValues(message: TemplateMessage, fn: (value: string) => string): TemplateMessage {
  return {
    ...message,
    ...(message.params && {
      params: Object.fromEntries(Object.entries(message.params).map(([key, value]) => [key, fn(value)])),
    }),
    // The link of a stored file is not a text.
    ...(message.headerValue && !message.mediaStorageKey && { headerValue: fn(message.headerValue) }),
    ...(message.buttonParams && { buttonParams: mapButtonValues(message.buttonParams, fn) }),
    ...(message.carouselCards && { carouselCards: mapCarouselCardTexts(message.carouselCards, fn) }),
  };
}

/** The contact fields a setup reads. */
export function fieldsUsedBy(setup: TemplateMessage): Set<string> {
  const keys = new Set<string>();
  mapValues(setup, (value) => {
    for (const match of value.matchAll(FIELD_REFERENCE)) keys.add(match[1]);
    return value;
  });
  return keys;
}

/** Writes each field's default into the values; a fallback given in the setup itself wins. */
export function applyFieldDefaults(setup: TemplateMessage, defaults: Map<string, string>): TemplateMessage {
  return mapValues(setup, (value) =>
    value.replace(FIELD_REFERENCE, (reference: string, key: string, fallback?: string) => {
      const defaultValue = fallback?.trim() ? undefined : defaults.get(key);
      return defaultValue ? `{{${reference.slice(2, -2).split("|")[0].trim()}|${defaultValue}}}` : reference;
    })
  );
}

/** Validates a setup from a request. Throws a 400 error when a value is invalid. */
export function parseSetup(tenantId: string, raw: unknown, key: Pick<TemplateKey, "name" | "language">): TemplateMessage {
  const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const setup = normalizeTemplateMessage({ ...input, ...{ name: key.name, language: key.language } });
  if ("error" in setup) throw httpError(400, `The setup ${setup.error}`);
  if (setup.mediaStorageKey) {
    if (!tenantOwnsKey(tenantId, setup.mediaStorageKey)) throw httpError(404, "Media file not found");
    delete setup.headerValue; // a link to the file, which expires; signed again when it is read
  }
  if (input.carouselCards !== undefined) {
    const cards = normalizeCarouselCards(input.carouselCards);
    assertTenantOwnsCarouselMedia(tenantId, cards);
    setup.carouselCards = cards.map((card) => (card.mediaStorageKey ? { ...card, headerValue: undefined } : card));
  }
  return setup;
}

interface SetupRow {
  name: string;
  language: string;
  setup: TemplateMessage;
}

/** What is missing in a setup for the template as it is now on Meta, or null. */
const describeMissing = (setup: TemplateMessage, template: TemplateContent): string | null => {
  const blank = findBlankTemplateValue(undefined, setup.carouselCards);
  return findMissingValue(setup, template) ?? (blank && `needs a value for ${blank}`);
};

/** Validates a setup against its template; values the template does not ask for are left out. */
export function checkSetup(tenantId: string, raw: unknown, template: TemplateContent): TemplateMessage {
  const setup = keepNeededValues(parseSetup(tenantId, raw, template), template);
  const missing = describeMissing(setup, template);
  if (missing) throw httpError(400, `The template ${missing}`, { code: "SETUP_INCOMPLETE" });
  return setup;
}

/** Saves the setup of a template. */
export async function saveTemplateSetup(
  key: TemplateKey,
  raw: unknown,
  template: WhatsAppTemplate,
  userId: string | null
): Promise<TemplateMessage> {
  const setup = checkSetup(key.tenantId, raw, template);
  await storeTemplateSetup(key, setup, userId);
  return setup;
}

/** Stores a setup that was already validated. */
export async function storeTemplateSetup(key: TemplateKey, setup: TemplateMessage, userId: string | null): Promise<void> {
  await query(
    `INSERT INTO template_setups (tenant_id, waba_id, name, language, setup, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, waba_id, name, language)
     DO UPDATE SET setup = EXCLUDED.setup, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key.tenantId, key.wabaId, key.name, key.language, JSON.stringify(setup), userId]
  );
}

/** The setups of the given templates with the fields' current defaults filled in; templates without one are left out. */
export async function resolveTemplateSetups(
  tenantId: string,
  wabaId: string,
  templates: Pick<TemplateKey, "name" | "language">[]
): Promise<TemplateMessage[]> {
  const rows = await query<SetupRow>(
    `SELECT name, language, setup FROM template_setups
     WHERE tenant_id = $1 AND waba_id = $2
       AND (name, language) IN (SELECT * FROM unnest($3::text[], $4::text[]))`,
    [tenantId, wabaId, templates.map((t) => t.name), templates.map((t) => t.language)]
  );
  if (rows.length === 0) return [];
  const defaults = await getFieldDefaults(tenantId);
  return rows.map(({ name, language, setup }) => ({ ...applyFieldDefaults(setup, defaults), name, language }));
}

/** The WhatsApp account of a channel, or undefined when it has none. */
export async function getWabaId(tenantId: string, channelId: string): Promise<string | undefined> {
  const channel = await getChannelWithCredentials(tenantId, channelId);
  if (channel?.type !== "whatsapp") return undefined;
  return (channel.credentials as { wabaId?: string } | null)?.wabaId || undefined;
}

/** Adds links to stored files, so a screen can show them. */
function withMediaLinks(tenantId: string, setup: TemplateMessage): TemplateMessage {
  const linkTo = (key: string | undefined) => (key && tenantOwnsKey(tenantId, key) ? signedMediaUrl(key) : undefined);
  return {
    ...setup,
    ...(setup.mediaStorageKey && { headerValue: linkTo(setup.mediaStorageKey) }),
    ...(setup.carouselCards && {
      carouselCards: setup.carouselCards.map((card) =>
        card.mediaStorageKey ? { ...card, headerValue: linkTo(card.mediaStorageKey) } : card
      ),
    }),
  };
}

export interface TemplateWithSetup extends WhatsAppTemplate {
  /** As it was set up, for editing; null when the template was never set up. */
  setup: TemplateMessage | null;
  /** With the fields' defaults filled in, for sending. */
  resolvedSetup: TemplateMessage | null;
  /** Set when the template changed on Meta and now needs more than the setup gives. */
  setupMissing: string | null;
}

/** Adds the workspace's setups to a list of templates of one WhatsApp account. */
export async function withSetups(
  tenantId: string,
  wabaId: string,
  templates: WhatsAppTemplate[]
): Promise<TemplateWithSetup[]> {
  const [rows, defaults] = await Promise.all([
    query<SetupRow>("SELECT name, language, setup FROM template_setups WHERE tenant_id = $1 AND waba_id = $2", [
      tenantId,
      wabaId,
    ]),
    getFieldDefaults(tenantId),
  ]);
  const setups = new Map(rows.map((row) => [`${row.name}:${row.language}`, row.setup]));
  return templates.map((template) => {
    const setup = setups.get(`${template.name}:${template.language}`);
    if (!setup) return { ...template, setup: null, resolvedSetup: null, setupMissing: null };
    return {
      ...template,
      setup: withMediaLinks(tenantId, setup),
      resolvedSetup: withMediaLinks(tenantId, applyFieldDefaults(setup, defaults)),
      setupMissing: describeMissing(setup, template),
    };
  });
}

/** Removes the setup of one language, or of every language, as deleting a template does on Meta. */
export async function deleteTemplateSetups(
  key: Omit<TemplateKey, "language"> & Partial<Pick<TemplateKey, "language">>
): Promise<void> {
  await query(
    `DELETE FROM template_setups
     WHERE tenant_id = $1 AND waba_id = $2 AND name = $3 AND ($4::text IS NULL OR language = $4)`,
    [key.tenantId, key.wabaId, key.name, key.language ?? null]
  );
}

/**
 * Values of the last campaign that used the template, to start a setup from. Nothing is saved. Null when it was never
 * used, or when nothing of it fits the template any more.
 */
export async function suggestSetup(
  key: TemplateKey & { channelId: string },
  template: WhatsAppTemplate
): Promise<TemplateMessage | null> {
  const { tenantId, wabaId, channelId, name, language } = key;
  const row = await queryOne<{ type: string; definition: BroadcastDefinition & { steps?: { template?: TemplateMessage }[] } }>(
    `SELECT k.type, k.definition FROM campaigns k JOIN channels c ON c.id = k.channel_id AND c.tenant_id = k.tenant_id
     WHERE k.tenant_id = $1 AND (c.waba_id = $2 OR c.id = $5)
       AND ((k.type = 'broadcast' AND k.definition->>'templateName' = $3
             AND COALESCE(k.definition->>'templateLanguage', 'en') = $4)
         OR (k.type = 'drip' AND k.definition->'steps' @> jsonb_build_array(
             jsonb_build_object('template', jsonb_build_object('name', $3::text, 'language', $4::text)))))
     ORDER BY k.created_at DESC LIMIT 1`,
    [tenantId, wabaId, name, language, channelId]
  );
  if (!row) return null;
  const used: unknown =
    row.type === "drip"
      ? row.definition.steps?.find((step) => step.template?.name === name && step.template.language === language)?.template
      : { ...row.definition, params: row.definition.templateParams };
  try {
    const suggestion = keepNeededValues(parseSetup(tenantId, used, key), template);
    const hasValues = Object.keys(suggestion).length > 2; // more than name and language
    return hasValues ? withMediaLinks(tenantId, suggestion) : null;
  } catch {
    return null; // an old campaign whose values would not be accepted today
  }
}

export interface FlowReference {
  id: string;
  name: string;
}

/**
 * Published flows with a node that follows the template's setup. A flow is not tied to one WhatsApp account, so the
 * same template name on a second account counts as well.
 */
export async function flowsFollowing(
  tenantId: string,
  templates: Pick<TemplateKey, "name" | "language">[]
): Promise<FlowReference[]> {
  if (templates.length === 0) return [];
  const nodes = templates.map(({ name, language }) =>
    JSON.stringify([{ type: "template", useTemplateSetup: true, templateName: name, language }])
  );
  return query<FlowReference>(
    `SELECT id, name FROM flows
     WHERE tenant_id = $1 AND status = 'published' AND deleted_at IS NULL
       AND definition->'nodes' @> ANY($2::jsonb[])
     ORDER BY name`,
    [tenantId, nodes]
  );
}

/** The templates whose setup reads a contact field, and the published flows that a changed default reaches. */
export async function usageOfField(
  tenantId: string,
  field: string
): Promise<{ templates: Pick<TemplateKey, "name" | "language">[]; flows: FlowReference[] }> {
  const rows = await query<SetupRow>(
    "SELECT name, language, setup FROM template_setups WHERE tenant_id = $1 ORDER BY name, language",
    [tenantId]
  );
  const templates = rows.filter((row) => fieldsUsedBy(row.setup).has(field));
  // A value with its own fallback never uses the field's default.
  const probe = new Map([[field, "default"]]);
  const affected = templates.filter(
    ({ setup }) => JSON.stringify(applyFieldDefaults(setup, probe)) !== JSON.stringify(setup)
  );
  return {
    templates: templates.map(({ name, language }) => ({ name, language })),
    flows: await flowsFollowing(tenantId, affected),
  };
}

/** The setup filled in for the contact of a conversation, or null when the template has no setup. */
export async function getValuesForConversation(
  tenantId: string,
  conversationId: string,
  template: Pick<TemplateKey, "name" | "language">
): Promise<TemplateMessage | null> {
  const row = await queryOne<{
    name: string | null;
    external_id: string | null;
    attributes: Record<string, unknown> | null;
    channel_id: string;
  }>(
    `SELECT ct.name, ct.external_id, ct.attributes, c.channel_id
     FROM conversations c
     JOIN contacts ct ON ct.id = c.contact_id AND ct.tenant_id = c.tenant_id
     WHERE c.id = $1 AND c.tenant_id = $2`,
    [conversationId, tenantId]
  );
  if (!row) throw httpError(404, "Conversation not found");
  const wabaId = await getWabaId(tenantId, row.channel_id);
  const [setup] = wabaId ? await resolveTemplateSetups(tenantId, wabaId, [template]) : [];
  if (!setup) return null;
  const variables = contactVariables(row);
  return withMediaLinks(tenantId, mapValues(setup, (value) => interpolate(value, variables)));
}
