import { Router } from "express";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/async-handler";
import { httpError, isUuid } from "../../utils/http-error";
import {
  createFlow,
  saveFlowDraft,
  publishFlow,
  discardFlowDraft,
  getFlow,
  listFlows,
  listFlowVersions,
  getFlowVersion,
  restoreFlowVersionToDraft,
  deleteFlow,
  FlowActor,
  FLOW_NOTE_MAX_LENGTH,
  FLOW_VERSIONS_MAX_LIMIT,
} from "./flows.service";
import { validateFlowDefinition, FlowDefinition } from "./flows.types";

export const flowsRouter = Router();
flowsRouter.use(requireAuth);

const MAX_VERSION_NUMBER = 2_147_483_647;

function actorOf(req: AuthedRequest): FlowActor {
  return { userId: req.auth!.userId, email: req.auth?.email, ipAddress: req.ip };
}

/** Rejects ids that are not UUIDs before they reach SQL (Postgres would answer 500 for a bad uuid). */
function flowIdOf(req: AuthedRequest): string {
  const id = req.params.id;
  if (!isUuid(id)) throw httpError(404, "Flow not found");
  return id;
}

function versionOf(req: AuthedRequest): number {
  const raw = req.params.version;
  const version = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION_NUMBER) {
    throw httpError(404, "Version not found");
  }
  return version;
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : fallback;
  return Math.min(Math.max(parsed, min), max);
}

flowsRouter.get(
  "/",
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json(await listFlows(req.auth!.tenantId));
  })
);

flowsRouter.get(
  "/:id",
  asyncHandler(async (req: AuthedRequest, res) => {
    const flow = await getFlow(req.auth!.tenantId, flowIdOf(req));
    if (!flow) return res.sendStatus(404);
    res.json(flow);
  })
);

flowsRouter.post(
  "/",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { name, definition } = req.body || {};
    if (!name) return res.status(400).json({ error: "name is required" });

    const def: FlowDefinition = definition || { entryNodeId: "", nodes: [] };
    const errors = validateFlowDefinition(def);
    if (errors.length) return res.status(400).json({ errors });

    const flow = await createFlow({ tenantId: req.auth!.tenantId, name, definition: def });
    res.status(201).json(flow);
  })
);

flowsRouter.put(
  "/:id",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { definition, expectedUpdatedAt } = req.body || {};
    // Bug found during the route error-handling audit: validateFlowDefinition
    // assumes definition.nodes exists and throws a TypeError if `definition`
    // is missing entirely. Previously this crashed as an unhandled rejection
    // with no response ever sent (asyncHandler would now catch it regardless,
    // but this explicit check gives a real error message instead of a
    // generic 500).
    if (!definition || typeof definition !== "object") {
      return res.status(400).json({ error: "definition is required" });
    }

    const errors = validateFlowDefinition(definition);
    if (errors.length) return res.status(400).json({ errors });

    if (
      expectedUpdatedAt !== undefined &&
      (typeof expectedUpdatedAt !== "string" || Number.isNaN(Date.parse(expectedUpdatedAt)))
    ) {
      return res.status(400).json({ error: "expectedUpdatedAt must be an ISO timestamp" });
    }

    // Saves the DRAFT only; the live definition changes on publish.
    const result = await saveFlowDraft(
      req.auth!.tenantId,
      flowIdOf(req),
      definition,
      expectedUpdatedAt
    );
    if (result.ok) return res.json(result.flow);
    if (result.reason === "conflict") {
      return res.status(409).json({
        error: "This flow was changed somewhere else. Reload to get the latest version.",
        code: "FLOW_CONFLICT",
      });
    }
    return res.status(404).json({ error: "Flow not found" });
  })
);

flowsRouter.delete(
  "/:id",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const deleted = await deleteFlow(req.auth!.tenantId, req.params.id);
    if (!deleted) return res.sendStatus(404);
    res.json({ success: true });
  })
);

flowsRouter.post(
  "/:id/publish",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { note } = req.body || {};
    if (note !== undefined && (typeof note !== "string" || note.length > FLOW_NOTE_MAX_LENGTH)) {
      return res
        .status(400)
        .json({ error: `note must be text of at most ${FLOW_NOTE_MAX_LENGTH} characters` });
    }

    const result = await publishFlow(
      req.auth!.tenantId,
      flowIdOf(req),
      actorOf(req),
      typeof note === "string" ? note.trim() : undefined
    );
    if (result.ok) return res.json(result.flow);
    if (result.reason === "not_found") return res.sendStatus(404);
    if (result.reason === "nothing_to_publish") {
      return res
        .status(400)
        .json({ error: "There are no changes to publish", code: "NOTHING_TO_PUBLISH" });
    }
    return res.status(400).json({ error: "Cannot publish an invalid flow", errors: result.errors });
  })
);

flowsRouter.delete(
  "/:id/draft",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const result = await discardFlowDraft(req.auth!.tenantId, flowIdOf(req), actorOf(req));
    if (result.ok) return res.json(result.flow);
    if (result.reason === "not_found") return res.sendStatus(404);
    return res.status(400).json({ error: "There is no draft to discard", code: "NO_DRAFT" });
  })
);

flowsRouter.get(
  "/:id/versions",
  asyncHandler(async (req: AuthedRequest, res) => {
    const limit = boundedInt(req.query.limit, 20, 1, FLOW_VERSIONS_MAX_LIMIT);
    const offset = boundedInt(req.query.offset, 0, 0, MAX_VERSION_NUMBER);
    const page = await listFlowVersions(req.auth!.tenantId, flowIdOf(req), limit, offset);
    if (!page) return res.sendStatus(404);
    res.json({ ...page, limit, offset });
  })
);

flowsRouter.get(
  "/:id/versions/:version",
  asyncHandler(async (req: AuthedRequest, res) => {
    const version = await getFlowVersion(req.auth!.tenantId, flowIdOf(req), versionOf(req));
    if (!version) return res.sendStatus(404);
    res.json(version);
  })
);

flowsRouter.post(
  "/:id/versions/:version/restore",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const flow = await restoreFlowVersionToDraft(
      req.auth!.tenantId,
      flowIdOf(req),
      versionOf(req),
      actorOf(req)
    );
    if (!flow) return res.sendStatus(404);
    res.json(flow);
  })
);
