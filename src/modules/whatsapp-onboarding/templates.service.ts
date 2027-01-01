import { logger } from "../../utils/logger";
import { isMetaUploadHandle, uploadHeaderSample } from "./meta-upload";

const log = logger.child({ module: "templates" });

export interface TemplateButton {
  type: "QUICK_REPLY" | "URL" | "PHONE_NUMBER" | "COPY_CODE" | string;
  text?: string;
  url?: string;
  phone_number?: string;
  phoneNumber?: string;
  code?: string;
  example?: string | string[];
}

/** One card of a media-card carousel: HEADER (IMAGE/VIDEO) + optional BODY + BUTTONS. */
export interface TemplateCarouselCard {
  components: TemplateComponent[];
}

export interface TemplateComponent {
  type: "HEADER" | "BODY" | "FOOTER" | "BUTTONS" | "CAROUSEL";
  format?: "TEXT" | "IMAGE" | "VIDEO" | "DOCUMENT";
  /** Object-storage key of the uploaded header sample; converted to a Meta upload handle on create. */
  mediaStorageKey?: string;
  text?: string;
  buttons?: TemplateButton[];
  /** Only for type "CAROUSEL". */
  cards?: TemplateCarouselCard[];
  example?: {
    header_text?: string[];
    header_handle?: string[];
    body_text?: string[][];
  };
}

export interface CreateTemplateInput {
  name: string;
  language: string; // e.g. "en_US"
  category: "MARKETING" | "UTILITY" | "AUTHENTICATION";
  components: TemplateComponent[];
}

export interface WhatsAppTemplate {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string; // APPROVED | PENDING | REJECTED
  components: TemplateComponent[];
  /** GREEN | YELLOW | RED | UNKNOWN, as reported by Meta (plan/024). */
  quality_score?: string | null;
  /** Why Meta rejected the template; null unless it is REJECTED. */
  rejected_reason?: string | null;
  previous_category?: string | null;
  correct_category?: string | null;
}

/** Shape of one template as the Graph API returns it: `quality_score` is an object, not a string. */
interface MetaTemplateRaw extends Omit<WhatsAppTemplate, "quality_score"> {
  quality_score?: { score?: string } | string | null;
}

function normalizeMetaTemplate(raw: MetaTemplateRaw): WhatsAppTemplate {
  const score = typeof raw.quality_score === "string" ? raw.quality_score : raw.quality_score?.score;
  const reason = typeof raw.rejected_reason === "string" ? raw.rejected_reason : null;
  return {
    ...raw,
    quality_score: score ? score.toUpperCase() : null,
    rejected_reason: reason && reason.toUpperCase() !== "NONE" ? reason : null,
  };
}

const TEMPLATE_HEALTH_FIELDS =
  "name,status,category,language,quality_score,rejected_reason,previous_category,correct_category";

const TEMPLATE_PAGE_SIZE = 100;
const TEMPLATE_MAX_PAGES = 20;
const TEMPLATE_PAGE_TIMEOUT_MS = 15_000;
const TEMPLATE_CREATE_TIMEOUT_MS = 30_000;
/** A message waits for this lookup, so it must be short. */
const TEMPLATE_LOOKUP_TIMEOUT_MS = 4_000;

/** Meta did not give a usable answer to a new template, so it may or may not exist there now. */
export class TemplateOutcomeUnknownError extends Error {
  constructor(readonly cause?: unknown) {
    super("WhatsApp did not answer. Check the template list before you try again.");
  }
}

/** Meta's own words for a failed request, without the raw body. */
async function describeMetaError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  return body?.error?.message ? `Meta: ${body.error.message}` : `Meta API error (${response.status})`;
}

/**
 * Reads every template of a WABA (paged, bounded, with a timeout). `complete` is false when the page cap was hit, so
 * callers do not treat unseen templates as deleted.
 */
async function fetchTemplatePages(
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string,
  fields: string,
  options: { name?: string; timeoutMs?: number } = {}
): Promise<{ templates: WhatsAppTemplate[]; complete: boolean }> {
  const templates: WhatsAppTemplate[] = [];
  let url: string | null =
    `${apiBaseUrl}/${wabaId}/message_templates?fields=${fields}&limit=${TEMPLATE_PAGE_SIZE}` +
    (options.name ? `&name=${encodeURIComponent(options.name)}` : "");

  for (let page = 0; page < TEMPLATE_MAX_PAGES && url; page += 1) {
    const response: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? TEMPLATE_PAGE_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(await describeMetaError(response));
    const body = (await response.json()) as { data?: MetaTemplateRaw[]; paging?: { next?: string } };
    for (const raw of body.data ?? []) {
      if (raw?.name && raw.language) templates.push(normalizeMetaTemplate(raw));
    }
    // The bearer token is sent to the next page, so only follow links that stay on the Graph API's own origin.
    const next: string | null = body.paging?.next ?? null;
    url = next && new URL(next).origin === new URL(apiBaseUrl).origin ? next : null;
    if (next && !url) return { templates, complete: false };
  }
  return { templates, complete: url === null };
}

/**
 * Every call needs the tenant's own WABA id + access token (from their
 * channel credentials) — templates are submitted and approved per-WABA,
 * not globally. This is the Tech Provider difference: a Solution Partner
 * customer wouldn't call the Graph API directly for this at all.
 */
export function listAllTemplates(
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string
): Promise<{ templates: WhatsAppTemplate[]; complete: boolean }> {
  return fetchTemplatePages(wabaId, accessToken, apiBaseUrl, `${TEMPLATE_HEALTH_FIELDS},components`);
}

export async function listTemplates(
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string
): Promise<WhatsAppTemplate[]> {
  return (await listAllTemplates(wabaId, accessToken, apiBaseUrl)).templates;
}

/** The templates with this name, one per language. Meta also returns longer names that contain it. */
export async function findTemplatesByName(
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string,
  name: string
): Promise<WhatsAppTemplate[]> {
  const options = { name, timeoutMs: TEMPLATE_LOOKUP_TIMEOUT_MS };
  const { templates } = await fetchTemplatePages(wabaId, accessToken, apiBaseUrl, "name,language,category,components", options);
  return templates.filter((template) => template.name === name);
}

/** One template's health as Meta reports it, without the (large) components. */
export interface TemplateHealthSnapshot {
  id: string | null;
  name: string;
  language: string;
  category: string | null;
  status: string | null;
  qualityScore: string | null;
  rejectedReason: string | null;
}

/** Status, quality score and category of every template of a WABA. See fetchTemplatePages for `complete`. */
export async function listTemplateHealth(
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string
): Promise<{ templates: TemplateHealthSnapshot[]; complete: boolean }> {
  const { templates, complete } = await fetchTemplatePages(wabaId, accessToken, apiBaseUrl, TEMPLATE_HEALTH_FIELDS);
  return {
    complete,
    templates: templates.map((template) => ({
      id: template.id ?? null,
      name: template.name,
      language: template.language,
      category: template.category ?? null,
      status: template.status ?? null,
      qualityScore: template.quality_score ?? null,
      rejectedReason: template.rejected_reason ?? null,
    })),
  };
}

interface MetaUploadContext {
  tenantId: string;
  accessToken: string;
  apiBaseUrl: string;
}

/** Meta wants only what replaces {{1}}; people often paste the whole link. */
function urlSampleValue(url: string | undefined, sample: string): string {
  const fixedPart = url?.split("{{")[0];
  return fixedPart && sample.startsWith(fixedPart) ? sample.slice(fixedPart.length) || sample : sample;
}

/** Maps our button form to Meta's button objects. Shared by the top-level BUTTONS and carousel cards. */
function buildMetaButtons(buttons: TemplateButton[]): Record<string, unknown>[] {
  return buttons.map((btn) => {
    const b: Record<string, unknown> = { type: btn.type };
    if (btn.type === "QUICK_REPLY") {
      b.text = btn.text;
    } else if (btn.type === "URL") {
      b.text = btn.text;
      b.url = btn.url;
      if (btn.example) {
        b.example = [btn.example].flat().map((sample) => urlSampleValue(btn.url, sample));
      }
    } else if (btn.type === "PHONE_NUMBER") {
      b.text = btn.text;
      b.phone_number = btn.phone_number || btn.phoneNumber;
    } else if (btn.type === "COPY_CODE") {
      b.example = btn.code || btn.example;
    } else {
      if (btn.text) b.text = btn.text;
      if (btn.url) b.url = btn.url;
      if (btn.phone_number || btn.phoneNumber) b.phone_number = btn.phone_number || btn.phoneNumber;
    }
    return b;
  });
}

/** Media header: Meta needs a resumable-upload handle for the sample, not a URL. */
async function buildMediaHeaderExample(
  comp: TemplateComponent,
  ctx: MetaUploadContext
): Promise<{ header_handle: string[] }> {
  const given = comp.example?.header_handle?.[0];
  const handle = isMetaUploadHandle(given)
    ? given!
    : await uploadHeaderSample({
        tenantId: ctx.tenantId,
        accessToken: ctx.accessToken,
        apiBaseUrl: ctx.apiBaseUrl,
        format: comp.format,
        mediaStorageKey: comp.mediaStorageKey,
        source: given,
      });
  return { header_handle: [handle] };
}

/** Builds one carousel card (HEADER + optional BODY + BUTTONS) in Meta's shape. */
async function buildMetaCard(
  card: TemplateCarouselCard,
  ctx: MetaUploadContext
): Promise<{ components: Record<string, unknown>[] }> {
  const components: Record<string, unknown>[] = [];
  for (const comp of card.components) {
    if (comp.type === "HEADER") {
      components.push({
        type: "HEADER",
        format: comp.format,
        example: await buildMediaHeaderExample(comp, ctx),
      });
    } else if (comp.type === "BODY") {
      const body: Record<string, unknown> = { type: "BODY", text: comp.text };
      if (comp.example?.body_text?.length) {
        body.example = { body_text: comp.example.body_text };
      }
      components.push(body);
    } else if (comp.type === "BUTTONS" && Array.isArray(comp.buttons)) {
      components.push({ type: "BUTTONS", buttons: buildMetaButtons(comp.buttons) });
    }
  }
  return { components };
}

interface MetaCreateAnswer {
  id?: string;
  status?: string;
  category?: string;
  error?: { message?: string; code?: number; error_user_title?: string; error_user_msg?: string };
}

/** Throws TemplateOutcomeUnknownError when the template may exist although there was no answer. */
export async function createTemplate(
  tenantId: string,
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string,
  template: CreateTemplateInput
): Promise<{ id: string; status: string; category: string }> {
  const url = `${apiBaseUrl}/${wabaId}/message_templates`;
  const uploadCtx: MetaUploadContext = { tenantId, accessToken, apiBaseUrl };

  // Normalize components for Meta Cloud API
  const formattedComponents = await Promise.all((template.components || []).map(async (comp) => {
    const formatted: any = { type: comp.type };

    if (comp.type === "HEADER") {
      formatted.format = comp.format || "TEXT";
      if (formatted.format === "TEXT" && comp.text) {
        formatted.text = comp.text;
      }
      if (formatted.format !== "TEXT") {
        formatted.example = await buildMediaHeaderExample(comp, uploadCtx);
      } else if (comp.example?.header_text?.length) {
        formatted.example = { header_text: comp.example.header_text };
      }
    } else if (comp.type === "BODY") {
      formatted.text = comp.text;
      if (comp.example?.body_text?.length) {
        formatted.example = { body_text: comp.example.body_text };
      }
    } else if (comp.type === "FOOTER") {
      formatted.text = comp.text;
    } else if (comp.type === "BUTTONS" && Array.isArray(comp.buttons)) {
      formatted.buttons = buildMetaButtons(comp.buttons);
    } else if (comp.type === "CAROUSEL" && Array.isArray(comp.cards)) {
      // Sequential on purpose: each card header is a separate resumable upload to Meta.
      formatted.cards = [];
      for (const card of comp.cards) {
        formatted.cards.push(await buildMetaCard(card, uploadCtx));
      }
    }

    return formatted;
  }));

  const payload = {
    name: template.name,
    language: template.language,
    category: template.category,
    components: formattedComponents,
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TEMPLATE_CREATE_TIMEOUT_MS),
    });
  } catch (err) {
    log.warn("no answer from Meta to a new template", { tenantId, wabaId, error: (err as Error).message });
    throw new TemplateOutcomeUnknownError(err);
  }
  const answer = (await response.json().catch(() => null)) as MetaCreateAnswer | null;
  if (response.ok && answer?.id) {
    return { id: answer.id, status: answer.status ?? "PENDING", category: answer.category ?? template.category };
  }
  const { message, code, error_user_title: title, error_user_msg: text } = answer?.error ?? {};
  log.warn("Meta did not accept a new template", { tenantId, wabaId, status: response.status, code });
  if (response.ok || response.status >= 500) throw new TemplateOutcomeUnknownError();
  if (!message) throw new Error(`Meta API error (${response.status})`);
  const detail = [title, text].filter(Boolean).join(" — ");
  throw new Error(`Meta: ${message}${detail ? ` (${detail})` : ""}`);
}

/**
 * Deletes every language version of a template by name (`DELETE /{waba}/message_templates?name=`).
 * Meta blocks reuse of the name for 30 days afterwards; the caller should say so in the UI.
 */
export async function deleteTemplate(
  wabaId: string,
  accessToken: string,
  apiBaseUrl: string,
  name: string
): Promise<void> {
  const url = new URL(`${apiBaseUrl}/${wabaId}/message_templates`);
  url.searchParams.set("name", name);
  const response = await fetch(url.toString(), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.ok) return;

  let message = `Meta API error (${response.status})`;
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    if (body?.error?.message) message = `Meta: ${body.error.message}`;
  } catch {
    // Non-JSON error body: keep the status-only message.
  }
  throw new Error(message);
}
