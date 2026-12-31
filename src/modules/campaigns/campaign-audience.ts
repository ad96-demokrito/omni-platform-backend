import { query } from "../../db/pool";
import { httpError, isUuid } from "../../utils/http-error";
import { normalizeTags } from "../contacts/contacts.service";

/** Who a campaign goes to. A rule, not a list, so "all" really means every contact however many there are. */
export type CampaignAudience =
  | { mode: "all" }
  | { mode: "tags"; tags: string[] }
  | { mode: "manual"; contactIds: string[] };

interface AudienceInput {
  audience?: unknown;
  /** Older callers: a list of contacts, or tags, instead of `audience`. */
  contactIds?: unknown;
  tags?: unknown;
}

function parseContactIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isUuid)) {
    throw httpError(400, "contactIds must be a list of valid contacts");
  }
  if (value.length === 0) throw httpError(400, "Select at least one contact");
  return [...new Set(value.map((id) => id.toLowerCase()))];
}

function parseTags(value: unknown): string[] {
  const tags = Array.isArray(value) || typeof value === "string" ? normalizeTags(value) : [];
  if (tags.length === 0) throw httpError(400, "Select at least one tag");
  return tags;
}

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/**
 * Reads the audience of a request. An empty list never widens to "everyone": that takes `{ mode: "all" }`, or an older
 * caller that sends neither contacts nor tags.
 */
export function parseAudience(input: AudienceInput): CampaignAudience {
  const { audience, contactIds, tags } = input;
  if (audience !== undefined) {
    const { mode, ...rule } = (audience ?? {}) as { mode?: unknown; tags?: unknown; contactIds?: unknown };
    if (mode === "all") return { mode };
    if (mode === "tags") return { mode, tags: parseTags(rule.tags) };
    if (mode === "manual") return { mode, contactIds: parseContactIds(rule.contactIds) };
    throw httpError(400, "audience.mode must be 'all', 'tags' or 'manual'");
  }

  const hasTags = tags !== undefined && tags !== null && !isEmptyList(tags);
  const hasContactIds = contactIds !== undefined && contactIds !== null;
  if (hasContactIds && !(isEmptyList(contactIds) && hasTags)) {
    return { mode: "manual", contactIds: parseContactIds(contactIds) };
  }
  return hasTags ? { mode: "tags", tags: parseTags(tags) } : { mode: "all" };
}

/** WHERE clause on `contacts` for the audience; `params` is extended with the values it needs. */
export function audienceCondition(
  audience: CampaignAudience,
  scope: { tenantId: string; channelId: string },
  params: unknown[]
): string {
  const bind = (value: unknown): string => `$${params.push(value)}`;
  const conditions = [`tenant_id = ${bind(scope.tenantId)}`, `channel_id = ${bind(scope.channelId)}`];
  if (audience.mode === "tags") conditions.push(`attributes->'tags' ?| ${bind(audience.tags)}::text[]`);
  if (audience.mode === "manual") conditions.push(`id = ANY(${bind(audience.contactIds)}::uuid[])`);
  return conditions.join(" AND ");
}

export interface AudienceSummary {
  total: number;
  optedIn: number;
  unknown: number;
  optedOut: number;
}

/** How many contacts the audience has right now, by consent. */
export async function summarizeAudience(
  tenantId: string,
  channelId: string,
  audience: CampaignAudience
): Promise<AudienceSummary> {
  const params: unknown[] = [];
  const where = audienceCondition(audience, { tenantId, channelId }, params);
  const [row] = await query<AudienceSummary>(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE opt_in_status = 'opted_in')::int AS "optedIn",
            COUNT(*) FILTER (WHERE opt_in_status = 'opted_out')::int AS "optedOut",
            COUNT(*) FILTER (WHERE opt_in_status = 'unknown')::int AS "unknown"
     FROM contacts WHERE ${where}`,
    params
  );
  return row;
}
