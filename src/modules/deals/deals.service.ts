import { query, queryOne } from "../../db/pool";
import { httpError } from "../../utils/http-error";

export interface Deal {
  id: string;
  tenant_id: string;
  contact_id: string;
  title: string;
  stage: string;
  value: string | null; // numeric comes back as string from pg — caller parses if needed
  created_at: string;
  updated_at: string;
  /** The same in the names the web app uses, with who the deal is about. */
  contactId: string;
  contactName: string | null;
  contactExternalId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Reads deals from `source`, a table or the rows a statement just changed. The name is only joined within a workspace. */
const selectDeals = (source: string): string =>
  `SELECT d.*, d.contact_id AS "contactId", c.name AS "contactName", c.external_id AS "contactExternalId",
          d.created_at AS "createdAt", d.updated_at AS "updatedAt"
   FROM ${source} d
   LEFT JOIN contacts c ON c.id = d.contact_id AND c.tenant_id = d.tenant_id`;

/** Returns null when this workspace has no such contact: the foreign key alone would accept any workspace's. */
export async function createDeal(params: {
  tenantId: string;
  contactId: string;
  title: string;
  stage?: string;
  value?: number;
}): Promise<Deal | null> {
  return queryOne<Deal>(
    `WITH changed AS (
       INSERT INTO deals (tenant_id, contact_id, title, stage, value)
       SELECT c.tenant_id, c.id, $3, COALESCE($4, 'new'), $5::numeric
       FROM contacts c WHERE c.id = $2 AND c.tenant_id = $1
       RETURNING *
     ) ${selectDeals("changed")}`,
    [params.tenantId, params.contactId, params.title, params.stage ?? null, params.value ?? null]
  );
}

export async function listDeals(
  tenantId: string,
  filter: { stage?: string; contactId?: string } = {}
): Promise<Deal[]> {
  return query<Deal>(
    `${selectDeals("deals")}
     WHERE d.tenant_id = $1 AND ($2::text IS NULL OR d.stage = $2) AND ($3::uuid IS NULL OR d.contact_id = $3)
     ORDER BY d.updated_at DESC`,
    [tenantId, filter.stage ?? null, filter.contactId ?? null]
  );
}

export async function updateDealStage(
  tenantId: string,
  dealId: string,
  stage: string
): Promise<Deal | null> {
  return queryOne<Deal>(
    `WITH changed AS (
       UPDATE deals SET stage = $1, updated_at = now() WHERE id = $2 AND tenant_id = $3 RETURNING *
     ) ${selectDeals("changed")}`,
    [stage, dealId, tenantId]
  );
}

const MAX_TITLE_LENGTH = 500;
const MAX_STAGE_LENGTH = 100;
/** What the column holds: NUMERIC(12, 2). */
const MAX_VALUE = 9_999_999_999.99;

export interface DealChanges {
  title?: string;
  stage?: string;
  /** In the smallest unit of the workspace's currency; null clears it. */
  value?: number | null;
}

function parseText(raw: unknown, name: string, maxLength: number): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text.length > maxLength) throw httpError(400, `${name} must be text of 1 to ${maxLength} characters`);
  return text;
}

/** Validates the fields of a change; fields that are not given stay as they are. */
export function parseDealChanges(body: unknown): DealChanges {
  const { title, stage, value } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const changes: DealChanges = {};
  if (title !== undefined) changes.title = parseText(title, "title", MAX_TITLE_LENGTH);
  if (stage !== undefined) changes.stage = parseText(stage, "stage", MAX_STAGE_LENGTH);
  if (value !== undefined) {
    if (value !== null && !(typeof value === "number" && value >= 0 && value <= MAX_VALUE)) {
      throw httpError(400, `value must be a number from 0 to ${MAX_VALUE}`);
    }
    changes.value = value;
  }
  if (Object.keys(changes).length === 0) throw httpError(400, "Nothing to change: send title, stage or value");
  return changes;
}

export async function updateDeal(tenantId: string, dealId: string, changes: DealChanges): Promise<Deal | null> {
  return queryOne<Deal>(
    `WITH changed AS (
       UPDATE deals
       SET title = COALESCE($3, title),
           stage = COALESCE($4, stage),
           value = CASE WHEN $5 THEN $6::numeric ELSE value END,
           updated_at = now()
       WHERE id = $1 AND tenant_id = $2
       RETURNING *
     ) ${selectDeals("changed")}`,
    [dealId, tenantId, changes.title ?? null, changes.stage ?? null, changes.value !== undefined, changes.value ?? null]
  );
}

/** Returns the deleted deal, or null when this workspace has no such deal. */
export async function deleteDeal(
  tenantId: string,
  dealId: string
): Promise<Pick<Deal, "id" | "stage" | "value"> | null> {
  return queryOne("DELETE FROM deals WHERE id = $1 AND tenant_id = $2 RETURNING id, stage, value", [dealId, tenantId]);
}

/** Simple pipeline summary: count + total value per stage. Powers a Kanban-style board. */
export async function getPipelineSummary(
  tenantId: string
): Promise<{ stage: string; count: number; totalValue: number }[]> {
  const rows = await query<{ stage: string; count: string; total_value: string | null }>(
    `SELECT stage, COUNT(*) as count, COALESCE(SUM(value), 0) as total_value
     FROM deals WHERE tenant_id = $1 GROUP BY stage`,
    [tenantId]
  );
  return rows.map((r) => ({
    stage: r.stage,
    count: Number(r.count),
    totalValue: Number(r.total_value),
  }));
}
