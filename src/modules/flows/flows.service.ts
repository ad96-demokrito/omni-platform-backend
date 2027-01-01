import { query, queryOne, withTransaction } from "../../db/pool";
import { AuditService } from "../audit/audit.service";
import { isUuid } from "../../utils/http-error";
import { findSetupProblems } from "./flow-template-setups";
import { FlowDefinition, validateFlowDefinition } from "./flows.types";

export interface Flow {
  id: string;
  tenant_id: string;
  name: string;
  definition: FlowDefinition;
  status: "draft" | "published";
  /** Number of the LIVE version. `definition` is always the live (published) graph. */
  version: number;
  /** Unpublished edits; null when there are none. The editor works on this, never on `definition`. */
  draft_definition?: FlowDefinition | null;
  draft_updated_at?: string | null;
  /** True when a draft exists and differs from the live graph. */
  has_draft?: boolean;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface FlowVersionSummary {
  version: number;
  note: string | null;
  published_by_email: string | null;
  created_at: string;
}

export interface FlowVersion extends FlowVersionSummary {
  definition: FlowDefinition;
}

/** Who performed a draft/publish action; recorded on the version and in the audit log. */
export interface FlowActor {
  userId: string;
  email?: string;
  ipAddress?: string;
}

export const FLOW_VERSIONS_MAX_LIMIT = 50;
export const FLOW_NOTE_MAX_LENGTH = 500;

const HAS_DRAFT_SQL = "(draft_definition IS NOT NULL AND draft_definition IS DISTINCT FROM definition) AS has_draft";

export interface FlowRun {
  id: string;
  conversation_id: string;
  flow_id: string;
  current_node_id: string | null;
  variables: Record<string, any>;
  status: "running" | "completed" | "handed_off" | "failed";
  /** Set when the run was started by a campaign; answers are then recorded per recipient. */
  campaign_id: string | null;
  campaign_recipient_id: string | null;
  created_at: string;
  updated_at: string;
}

export async function createFlow(params: {
  tenantId: string;
  name: string;
  definition: FlowDefinition;
}): Promise<Flow> {
  const row = await queryOne<Flow>(
    `INSERT INTO flows (tenant_id, name, definition) VALUES ($1, $2, $3) RETURNING *`,
    [params.tenantId, params.name, params.definition]
  );
  return row!;
}

export type SaveDraftResult =
  | { ok: true; flow: Flow }
  | { ok: false; reason: "not_found" | "conflict" };

/**
 * Saves editor changes as the DRAFT. The live `definition` is never touched, so a flow that is running on a
 * channel keeps behaving exactly as published until publishFlow() is called.
 * `expectedUpdatedAt` (the `updated_at` the editor last saw) turns a stale save into a "conflict" instead of a silent
 * overwrite. The route answers it directly (not via the error handler, which would log the request body).
 */
export async function saveFlowDraft(
  tenantId: string,
  flowId: string,
  definition: FlowDefinition,
  expectedUpdatedAt?: string
): Promise<SaveDraftResult> {
  // date_trunc: the API serialises timestamps with millisecond precision, Postgres stores microseconds.
  const saved = await queryOne<Flow>(
    `UPDATE flows SET draft_definition = $1, draft_updated_at = now(), updated_at = now()
     WHERE id = $2 AND tenant_id = $3 AND deleted_at IS NULL
       AND ($4::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = $4::timestamptz)
     RETURNING *, ${HAS_DRAFT_SQL}`,
    [definition, flowId, tenantId, expectedUpdatedAt ?? null]
  );
  if (saved) return { ok: true, flow: saved };

  const exists = await queryOne<{ id: string }>(
    "SELECT id FROM flows WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL",
    [flowId, tenantId]
  );
  return { ok: false, reason: exists ? "conflict" : "not_found" };
}

export async function deleteFlow(tenantId: string, flowId: string): Promise<boolean> {
  // Soft delete the flow record
  const res = await query(
    `UPDATE flows
     SET deleted_at = now(), updated_at = now()
     WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
     RETURNING id`,
    [flowId, tenantId]
  );
  if (res.length === 0) return false;

  // Detach / unlink any channels where this flow is configured as default
  await query(
    `UPDATE channels
     SET default_flow_id = NULL
     WHERE tenant_id = $1 AND default_flow_id = $2`,
    [tenantId, flowId]
  );

  // Terminate any in-flight running flow executions for this flow
  await query(
    `UPDATE flow_runs
     SET status = 'completed', updated_at = now()
     WHERE flow_id = $1 AND status = 'running'`,
    [flowId]
  );

  return true;
}

export type PublishResult =
  | { ok: true; flow: Flow }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "nothing_to_publish" }
  | { ok: false; reason: "invalid"; errors: string[] };

function actorUserId(actor: FlowActor): string | null {
  return isUuid(actor.userId) ? actor.userId : null;
}

/**
 * Makes the draft live: validates it, snapshots it as the next version, swaps it into `definition`, clears the
 * draft. One transaction under a row lock so two publishes cannot produce the same version number.
 * A flow that was never published may be published from its `definition` when it has no draft.
 */
export async function publishFlow(
  tenantId: string,
  flowId: string,
  actor: FlowActor,
  note?: string
): Promise<PublishResult> {
  const result = await withTransaction<PublishResult>(async (client) => {
    const locked = await client.query(
      `SELECT *, (draft_definition IS NOT DISTINCT FROM definition) AS draft_is_live
         FROM flows WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [flowId, tenantId]
    );
    const current = locked.rows[0] as (Flow & { draft_is_live: boolean }) | undefined;
    if (!current) return { ok: false, reason: "not_found" };

    const neverPublished = current.status !== "published";
    const source = current.draft_definition ?? (neverPublished ? current.definition : null);
    if (!source || (!neverPublished && current.draft_is_live)) {
      return { ok: false, reason: "nothing_to_publish" };
    }

    const errors = [
      ...validateFlowDefinition(source, { isPublishing: true }),
      ...(await findSetupProblems(client, tenantId, source)),
    ];
    if (errors.length) return { ok: false, reason: "invalid", errors };

    const nextVersion = current.version + 1;
    await client.query(
      `INSERT INTO flow_versions
         (tenant_id, flow_id, version, definition, note, published_by, published_by_email)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, flowId, nextVersion, source, note || null, actorUserId(actor), actor.email ?? null]
    );
    const updated = await client.query(
      `UPDATE flows
          SET definition = $1, draft_definition = NULL, draft_updated_at = NULL,
              status = 'published', version = $2, updated_at = now()
        WHERE id = $3 AND tenant_id = $4
        RETURNING *, ${HAS_DRAFT_SQL}`,
      [source, nextVersion, flowId, tenantId]
    );
    return { ok: true, flow: updated.rows[0] as Flow };
  });

  if (result.ok) {
    await AuditService.record({
      tenantId,
      userId: actor.userId,
      userEmail: actor.email,
      action: "flow.publish",
      resourceType: "flow",
      resourceId: flowId,
      details: { version: result.flow.version, hasNote: Boolean(note) },
      ipAddress: actor.ipAddress,
    });
  }
  return result;
}

export type DiscardDraftResult =
  | { ok: true; flow: Flow }
  | { ok: false; reason: "not_found" | "no_draft" };

/** Drops unpublished edits so the editor goes back to the live version. Only meaningful for a published flow. */
export async function discardFlowDraft(
  tenantId: string,
  flowId: string,
  actor: FlowActor
): Promise<DiscardDraftResult> {
  const flow = await queryOne<Flow>(
    `UPDATE flows SET draft_definition = NULL, draft_updated_at = NULL, updated_at = now()
      WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
        AND status = 'published' AND draft_definition IS NOT NULL
      RETURNING *, ${HAS_DRAFT_SQL}`,
    [flowId, tenantId]
  );
  if (!flow) {
    const exists = await getFlow(tenantId, flowId);
    return { ok: false, reason: exists ? "no_draft" : "not_found" };
  }
  await AuditService.record({
    tenantId,
    userId: actor.userId,
    userEmail: actor.email,
    action: "flow.discard_draft",
    resourceType: "flow",
    resourceId: flowId,
    details: { liveVersion: flow.version },
    ipAddress: actor.ipAddress,
  });
  return { ok: true, flow };
}

/** Versions newest first, without their definitions (fetch one with getFlowVersion). null = flow not found. */
export async function listFlowVersions(
  tenantId: string,
  flowId: string,
  limit: number,
  offset: number
): Promise<{ versions: FlowVersionSummary[]; total: number } | null> {
  const exists = await queryOne<{ id: string }>(
    "SELECT id FROM flows WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL",
    [flowId, tenantId]
  );
  if (!exists) return null;

  const [versions, count] = await Promise.all([
    query<FlowVersionSummary>(
      `SELECT version, note, published_by_email, created_at
         FROM flow_versions WHERE tenant_id = $1 AND flow_id = $2
        ORDER BY version DESC LIMIT $3 OFFSET $4`,
      [tenantId, flowId, limit, offset]
    ),
    queryOne<{ total: string }>(
      "SELECT count(*)::text AS total FROM flow_versions WHERE tenant_id = $1 AND flow_id = $2",
      [tenantId, flowId]
    ),
  ]);
  return { versions, total: Number(count?.total ?? 0) };
}

export async function getFlowVersion(
  tenantId: string,
  flowId: string,
  version: number
): Promise<FlowVersion | null> {
  return queryOne<FlowVersion>(
    `SELECT v.version, v.note, v.published_by_email, v.created_at, v.definition
       FROM flow_versions v
       JOIN flows f ON f.id = v.flow_id AND f.tenant_id = v.tenant_id AND f.deleted_at IS NULL
      WHERE v.tenant_id = $1 AND v.flow_id = $2 AND v.version = $3`,
    [tenantId, flowId, version]
  );
}

/** Copies an old version into the DRAFT. Live behaviour is unchanged until the user publishes. */
export async function restoreFlowVersionToDraft(
  tenantId: string,
  flowId: string,
  version: number,
  actor: FlowActor
): Promise<Flow | null> {
  const flow = await queryOne<Flow>(
    `UPDATE flows f
        SET draft_definition = v.definition, draft_updated_at = now(), updated_at = now()
       FROM flow_versions v
      WHERE f.id = $1 AND f.tenant_id = $2 AND f.deleted_at IS NULL
        AND v.flow_id = f.id AND v.tenant_id = f.tenant_id AND v.version = $3
      RETURNING f.*, (f.draft_definition IS NOT NULL AND f.draft_definition IS DISTINCT FROM f.definition) AS has_draft`,
    [flowId, tenantId, version]
  );
  if (!flow) return null;
  await AuditService.record({
    tenantId,
    userId: actor.userId,
    userEmail: actor.email,
    action: "flow.restore_draft",
    resourceType: "flow",
    resourceId: flowId,
    details: { restoredVersion: version, liveVersion: flow.version },
    ipAddress: actor.ipAddress,
  });
  return flow;
}

export async function getFlow(tenantId: string, flowId: string): Promise<Flow | null> {
  return queryOne<Flow>(
    `SELECT *, ${HAS_DRAFT_SQL} FROM flows WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
    [flowId, tenantId]
  );
}

/**
 * The list omits draft bodies (they can be large); `has_draft` says whether unpublished edits exist.
 * For a never-published flow `definition` is its working copy (draft if any), so cards show what the editor shows.
 */
export async function listFlows(tenantId: string): Promise<Flow[]> {
  return query<Flow>(
    `SELECT id, tenant_id, name,
            CASE WHEN status = 'published' THEN definition ELSE COALESCE(draft_definition, definition) END AS definition,
            status, version, draft_updated_at, ${HAS_DRAFT_SQL},
            deleted_at, created_at, updated_at
       FROM flows WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY updated_at DESC`,
    [tenantId]
  );
}

export async function getActiveFlowRun(conversationId: string): Promise<FlowRun | null> {
  return queryOne<FlowRun>(
    `SELECT * FROM flow_runs WHERE conversation_id = $1 AND status = 'running'
     ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );
}

export async function getLatestFlowRun(conversationId: string): Promise<FlowRun | null> {
  return queryOne<FlowRun>(
    `SELECT * FROM flow_runs WHERE conversation_id = $1
     ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );
}

export async function createFlowRun(params: {
  conversationId: string;
  flowId: string;
  campaignId?: string;
  campaignRecipientId?: string;
}): Promise<FlowRun> {
  const row = await queryOne<FlowRun>(
    `INSERT INTO flow_runs (conversation_id, flow_id, campaign_id, campaign_recipient_id)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [params.conversationId, params.flowId, params.campaignId ?? null, params.campaignRecipientId ?? null]
  );
  return row!;
}

/** Attributes an already-running run to a campaign recipient, unless it already has one. */
export async function attachFlowRunToCampaign(
  flowRunId: string,
  campaignId: string,
  campaignRecipientId: string
): Promise<void> {
  await query(
    `UPDATE flow_runs SET campaign_id = $2, campaign_recipient_id = $3, updated_at = now()
     WHERE id = $1 AND campaign_id IS NULL`,
    [flowRunId, campaignId, campaignRecipientId]
  );
}

/** Ends a run without touching its state, so it no longer counts as the conversation's active run. */
export async function endFlowRun(flowRunId: string, status: "completed" | "failed"): Promise<void> {
  await query(
    `UPDATE flow_runs SET status = $2, updated_at = now() WHERE id = $1 AND status = 'running'`,
    [flowRunId, status]
  );
}

/** Ends every running flow of a contact (they opted out). */
export async function endFlowRunsForContact(tenantId: string, contactId: string): Promise<void> {
  await query(
    `UPDATE flow_runs fr SET status = 'completed', updated_at = now()
     FROM conversations c
     WHERE c.id = fr.conversation_id AND c.tenant_id = $1 AND c.contact_id = $2 AND fr.status = 'running'`,
    [tenantId, contactId]
  );
}

export async function isFlowRunActive(flowRunId: string): Promise<boolean> {
  const row = await queryOne("SELECT 1 FROM flow_runs WHERE id = $1 AND status = 'running'", [flowRunId]);
  return row !== null;
}

/**
 * Saves a pass's result. Returns false, changing nothing, when the run ended meanwhile (for example the customer
 * sent STOP), so a pass in progress never brings an ended run back.
 */
export async function updateFlowRun(
  flowRunId: string,
  updates: { currentNodeId: string | null; variables: Record<string, any>; status: FlowRun["status"] }
): Promise<boolean> {
  const rows = await query(
    `UPDATE flow_runs SET current_node_id = $1, variables = $2, status = $3, updated_at = now()
     WHERE id = $4 AND status = 'running'
     RETURNING id`,
    [updates.currentNodeId, updates.variables, updates.status, flowRunId]
  );
  return rows.length > 0;
}
