import { query, queryOne } from "../../db/pool";
import { httpError } from "../../utils/http-error";
import { logger } from "../../utils/logger";
import type { TemplateMessage } from "../campaigns/campaigns.types";
import { isSafeMediaKey, signedMediaUrl, tenantOwnsKey } from "../media/media.service";
import { asString, findComponent, hasCarousel, isRecord } from "./carousel-template";
import { storageKeyFromSource } from "./meta-upload";
import { validateTemplate } from "./standard-template";
import { loadTemplateAccount, type TemplateAccount } from "./template-account";
import { checkSetup, deleteTemplateSetups, storeTemplateSetup } from "./template-setup.service";
import {
  createTemplate,
  listTemplates,
  TemplateOutcomeUnknownError,
  type CreateTemplateInput,
  type TemplateComponent,
  type WhatsAppTemplate,
} from "./templates.service";

/**
 * Templates that were not sent for Meta's review yet. A draft may be incomplete; the full check happens when it is
 * submitted. Status: draft -> submitting -> submitted, and back to draft when Meta refuses.
 *
 * `submitting` with a `last_error` means that Meta never answered: the template may or may not exist there. Submitting
 * again first looks it up.
 */
const log = logger.child({ module: "template-drafts" });

const MAX_DRAFTS = 200;
const MAX_COMPONENTS = 20;
const NAME_MAX = 512;
const LANGUAGE_MAX = 10;
/** Longer than the slowest submission (ten carousel files), so an older one was cut off, for example by a restart. */
const ABANDONED_AFTER = "30 minutes";
/** Nothing is being sent to Meta right now. */
const IS_IDLE = `(status = 'draft' OR (status = 'submitting'
  AND (last_error IS NOT NULL OR updated_at < now() - interval '${ABANDONED_AFTER}')))`;
const UNKNOWN_MESSAGE =
  "WhatsApp did not answer, so the template may or may not have arrived. Send it for review again: we check first.";

type DraftStatus = "draft" | "submitting" | "submitted";

interface DraftRow {
  id: string;
  channel_id: string;
  name: string;
  language: string;
  category: "MARKETING" | "UTILITY";
  components: TemplateComponent[];
  setup: Record<string, unknown>;
  status: DraftStatus;
  version: number;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
}

const SUMMARY_COLUMNS =
  "id, channel_id, name, language, category, status, version, last_error, created_at, updated_at, submitted_at";
const COLUMNS = `${SUMMARY_COLUMNS}, components, setup`;

export type TemplateDraftSummary = ReturnType<typeof toSummary>;
export type TemplateDraft = ReturnType<typeof toDraft>;

const toSummary = (row: Omit<DraftRow, "components" | "setup">) => ({
  id: row.id,
  channelId: row.channel_id,
  name: row.name,
  language: row.language,
  category: row.category,
  status: row.status,
  version: row.version,
  lastError: row.last_error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  submittedAt: row.submitted_at,
});

const toDraft = (tenantId: string, row: DraftRow) => ({
  ...toSummary(row),
  components: withFreshLinks(tenantId, row.components) as TemplateComponent[],
  setup: withFreshLinks(tenantId, row.setup) as Record<string, unknown>,
});

const headerHandleOf = (part: Record<string, unknown>): unknown => {
  const handles = isRecord(part.example) ? part.example.header_handle : undefined;
  return Array.isArray(handles) ? handles[0] : undefined;
};

/** The stored file a template part or setup value points at, by key or by one of our own links. */
const storageKeyOf = (part: Record<string, unknown>): unknown =>
  part.mediaStorageKey ?? storageKeyFromSource(headerHandleOf(part)) ?? storageKeyFromSource(part.headerValue);

/** Links to stored files expire, so a saved draft gets new ones each time it is opened. */
function withFreshLinks(tenantId: string, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => withFreshLinks(tenantId, item));
  if (!isRecord(value)) return value;
  const copy = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withFreshLinks(tenantId, item)]));
  const key = storageKeyOf(value);
  if (!isSafeMediaKey(key) || !tenantOwnsKey(tenantId, key)) return copy;
  const link = signedMediaUrl(key);
  return value.type === "HEADER"
    ? { ...copy, example: { ...(isRecord(copy.example) ? copy.example : {}), header_handle: [link] } }
    : { ...copy, headerValue: link };
}

function assertOwnsFiles(tenantId: string, value: unknown): void {
  if (Array.isArray(value)) return value.forEach((item) => assertOwnsFiles(tenantId, item));
  if (!isRecord(value)) return;
  const key = storageKeyOf(value);
  if (key !== undefined && (!isSafeMediaKey(key) || !tenantOwnsKey(tenantId, key))) {
    throw httpError(404, "Media file not found");
  }
  Object.values(value).forEach((item) => assertOwnsFiles(tenantId, item));
}

type DraftContent = Pick<DraftRow, "name" | "language" | "category" | "components" | "setup">;

/** Checks only the shape: a draft may be incomplete. Fields that are not given keep their current value. */
function parseContent(tenantId: string, input: Record<string, unknown>, current: DraftContent): DraftContent {
  const { name = current.name, language = current.language, category = current.category } = input;
  const { components = current.components, setup = current.setup } = input;
  if (typeof name !== "string" || name.length > NAME_MAX) {
    throw httpError(400, `The template name can have at most ${NAME_MAX} characters`);
  }
  if (typeof language !== "string" || !language || language.length > LANGUAGE_MAX) {
    throw httpError(400, "Choose a valid language");
  }
  if (category !== "MARKETING" && category !== "UTILITY") {
    throw httpError(400, "The category must be MARKETING or UTILITY");
  }
  if (!Array.isArray(components) || components.length > MAX_COMPONENTS || !components.every(isRecord)) {
    throw httpError(400, "The template content is invalid");
  }
  if (!isRecord(setup)) throw httpError(400, "The template values are invalid");
  // Postgres cannot store this character.
  if (JSON.stringify([name, language, components, setup]).includes("\\u0000")) {
    throw httpError(400, "The template contains an invalid character");
  }
  assertOwnsFiles(tenantId, [components, setup]);
  return { name, language, category, components: components as unknown as TemplateComponent[], setup };
}

/** Drafts that were not submitted, newest change first, without their content. At most MAX_DRAFTS can exist. */
/** The message itself is included, so that the list can show it; the values are not. */
export async function listTemplateDrafts(
  tenantId: string,
  channelId?: string
): Promise<(TemplateDraftSummary & Pick<TemplateDraft, "components">)[]> {
  const rows = await query<DraftRow>(
    `SELECT ${SUMMARY_COLUMNS}, components FROM template_drafts
     WHERE tenant_id = $1 AND status <> 'submitted' AND ($2::uuid IS NULL OR channel_id = $2)
     ORDER BY updated_at DESC LIMIT ${MAX_DRAFTS}`,
    [tenantId, channelId ?? null]
  );
  return rows.map((row) => ({
    ...toSummary(row),
    components: withFreshLinks(tenantId, row.components) as TemplateComponent[],
  }));
}

async function loadRow(tenantId: string, id: string): Promise<DraftRow> {
  const row = await queryOne<DraftRow>(`SELECT ${COLUMNS} FROM template_drafts WHERE id = $1 AND tenant_id = $2`, [
    id,
    tenantId,
  ]);
  if (!row) throw httpError(404, "Draft not found");
  return row;
}

export async function getTemplateDraft(tenantId: string, id: string): Promise<TemplateDraft> {
  return toDraft(tenantId, await loadRow(tenantId, id));
}

export async function createTemplateDraft(
  tenantId: string,
  userId: string | null,
  channelId: string,
  input: Record<string, unknown>
): Promise<TemplateDraft> {
  await loadTemplateAccount(tenantId, channelId);
  const content = parseContent(tenantId, input, {
    name: "",
    language: "en_US",
    category: "MARKETING",
    components: [],
    setup: {},
  });
  const [{ count }] = await query<{ count: number }>(
    "SELECT COUNT(*)::int AS count FROM template_drafts WHERE tenant_id = $1 AND status <> 'submitted'",
    [tenantId]
  );
  if (count >= MAX_DRAFTS) {
    throw httpError(409, `A workspace can have at most ${MAX_DRAFTS} drafts. Delete one first.`, { code: "DRAFT_LIMIT" });
  }
  const [row] = await query<DraftRow>(
    `INSERT INTO template_drafts (tenant_id, channel_id, name, language, category, components, setup, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING ${COLUMNS}`,
    [
      tenantId,
      channelId,
      content.name,
      content.language,
      content.category,
      JSON.stringify(content.components),
      JSON.stringify(content.setup),
      userId,
    ]
  );
  return toDraft(tenantId, row);
}

/** Why a draft cannot be changed, deleted or submitted right now. */
function conflictOf(row: DraftRow, version?: number): Error {
  if (row.status === "submitted") {
    return httpError(409, "This draft was already sent for review", { code: "DRAFT_SUBMITTED" });
  }
  if (version !== undefined && row.version !== version) {
    return httpError(409, "Someone else changed this draft. Load it again.", {
      code: "DRAFT_CHANGED",
      details: { version: row.version },
    });
  }
  return row.last_error
    ? httpError(409, UNKNOWN_MESSAGE, { code: "SUBMIT_UNKNOWN" })
    : httpError(409, "This draft is being sent for review", { code: "DRAFT_SUBMITTING" });
}

export function parseVersion(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 2_147_483_647) {
    throw httpError(400, "version must be the version of the draft you loaded");
  }
  return value as number;
}

export async function updateTemplateDraft(
  tenantId: string,
  userId: string | null,
  id: string,
  version: number,
  input: Record<string, unknown>
): Promise<TemplateDraft> {
  const content = parseContent(tenantId, input, await loadRow(tenantId, id));
  const row = await queryOne<DraftRow>(
    `UPDATE template_drafts
     SET name = $4, language = $5, category = $6, components = $7, setup = $8, updated_by = $9,
         version = version + 1, last_error = NULL, updated_at = now()
     WHERE id = $1 AND tenant_id = $2 AND version = $3 AND status = 'draft' RETURNING ${COLUMNS}`,
    [
      id,
      tenantId,
      version,
      content.name,
      content.language,
      content.category,
      JSON.stringify(content.components),
      JSON.stringify(content.setup),
      userId,
    ]
  );
  if (!row) throw conflictOf(await loadRow(tenantId, id), version);
  return toDraft(tenantId, row);
}

/** Returns the name and language of the deleted draft, for the audit log. */
export async function deleteTemplateDraft(
  tenantId: string,
  id: string
): Promise<Pick<DraftRow, "name" | "language" | "channel_id">> {
  const row = await queryOne<DraftRow>(
    `DELETE FROM template_drafts WHERE id = $1 AND tenant_id = $2 AND ${IS_IDLE} RETURNING name, language, channel_id`,
    [id, tenantId]
  );
  if (!row) throw conflictOf(await loadRow(tenantId, id));
  return row;
}

/** Runs every check of a template. Throws a 400 or 404 error that says what to change. */
export function assertTemplateValid(tenantId: string, template: Record<keyof CreateTemplateInput, unknown>): void {
  assertOwnsFiles(tenantId, template.components);
  const problem = validateTemplate(template);
  if (problem) {
    throw httpError(400, problem, {
      code: hasCarousel(template.components) ? "INVALID_CAROUSEL_TEMPLATE" : "INVALID_TEMPLATE",
    });
  }
}

/** Takes the draft for one submission, so that a double click submits it once. */
async function claim(tenantId: string, id: string, version: number): Promise<{ wasUnknown: boolean }> {
  const row = await queryOne<{ was: DraftStatus }>(
    `WITH idle AS (
       SELECT id, status FROM template_drafts WHERE id = $1 AND tenant_id = $2 AND version = $3 AND ${IS_IDLE} FOR UPDATE
     )
     UPDATE template_drafts d SET status = 'submitting', last_error = NULL, updated_at = now()
     FROM idle WHERE d.id = idle.id RETURNING idle.status AS was`,
    [id, tenantId, version]
  );
  if (!row) throw conflictOf(await loadRow(tenantId, id), version);
  return { wasUnknown: row.was === "submitting" };
}

async function setOutcome(tenantId: string, id: string, status: DraftStatus, error: string | null): Promise<DraftRow> {
  const [row] = await query<DraftRow>(
    `UPDATE template_drafts SET status = $3, last_error = $4, updated_at = now(),
       submitted_at = CASE WHEN $3 = 'submitted' THEN now() END
     WHERE id = $1 AND tenant_id = $2 RETURNING ${COLUMNS}`,
    [id, tenantId, status, error]
  );
  if (!row) throw httpError(404, "Draft not found"); // its channel was deleted meanwhile
  return row;
}

async function findOnMeta(account: TemplateAccount, row: DraftRow): Promise<WhatsAppTemplate | undefined> {
  const templates = await listTemplates(account.wabaId, account.accessToken, account.apiBaseUrl);
  return templates.find((template) => template.name === row.name && template.language === row.language);
}

const bodyOf = (components: unknown[] | undefined): string => asString(findComponent(components ?? [], "BODY")?.text).trim();

type CreatedTemplate = Pick<WhatsAppTemplate, "id" | "status" | "category">;

/** Creates the template on Meta, or finds it there when an earlier try got no answer. Leaves the draft as it ended. */
async function sendToMeta(
  tenantId: string,
  account: TemplateAccount,
  row: DraftRow,
  wasUnknown: boolean
): Promise<CreatedTemplate> {
  const fail = async (status: DraftStatus, reason: string, error: Error): Promise<never> => {
    await setOutcome(tenantId, row.id, status, reason);
    throw error;
  };

  let existing: WhatsAppTemplate | undefined;
  try {
    existing = await findOnMeta(account, row);
  } catch (err) {
    log.warn("could not look up a template before submitting it", { tenantId, draftId: row.id, error: (err as Error).message });
    if (wasUnknown) return fail("submitting", UNKNOWN_MESSAGE, httpError(502, UNKNOWN_MESSAGE, { expose: true, code: "SUBMIT_UNKNOWN" }));
    const message = "Could not reach WhatsApp. Nothing was sent. Please try again in a moment.";
    return fail("draft", message, httpError(502, message, { expose: true, code: "WHATSAPP_UNREACHABLE" }));
  }
  if (existing) {
    if (wasUnknown && bodyOf(existing.components) === bodyOf(row.components)) return existing;
    const message = "WhatsApp already has a template with this name and language. Choose another name.";
    return fail("draft", message, httpError(409, message, { code: "TEMPLATE_EXISTS" }));
  }

  try {
    return await createTemplate(tenantId, account.wabaId, account.accessToken, account.apiBaseUrl, row);
  } catch (err) {
    const { message } = err as Error;
    if (!(err instanceof TemplateOutcomeUnknownError)) {
      return fail("draft", message, httpError(400, message, { code: "TEMPLATE_REFUSED" }));
    }
    const arrived = await findOnMeta(account, row).catch(() => undefined);
    return (
      arrived ??
      fail("submitting", UNKNOWN_MESSAGE, httpError(502, UNKNOWN_MESSAGE, { expose: true, code: "SUBMIT_UNKNOWN" }))
    );
  }
}

/** Sends a draft for Meta's review and keeps its values as the template's setup. */
export async function submitTemplateDraft(
  tenantId: string,
  userId: string | null,
  id: string,
  version: number
): Promise<{ draft: TemplateDraft; template: CreatedTemplate }> {
  const row = await loadRow(tenantId, id);
  if (row.version !== version || row.status === "submitted") throw conflictOf(row, version);
  const account = await loadTemplateAccount(tenantId, row.channel_id);
  const { name, language, category, components } = row;
  assertTemplateValid(tenantId, { name, language, category, components });
  // Without any values the template works as one made before setups existed: they are asked for when it is used.
  const setup: TemplateMessage | null =
    Object.keys(row.setup).length > 0 ? checkSetup(tenantId, row.setup, { name, language, components }) : null;

  const { wasUnknown } = await claim(tenantId, id, version);
  const { id: metaId, status, category: metaCategory } = await sendToMeta(tenantId, account, row, wasUnknown);

  const key = { tenantId, wabaId: account.wabaId, name, language };
  if (setup) await storeTemplateSetup(key, setup, userId);
  else await deleteTemplateSetups(key); // left over from a template of the same name that was deleted on Meta
  const submitted = await setOutcome(tenantId, id, "submitted", null);
  return { draft: toDraft(tenantId, submitted), template: { id: metaId, status, category: metaCategory } };
}
