import { Router } from "express";
import { AuthedRequest, requireAuth } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/async-handler";
import { isValidUuid } from "../channels/channels.service";
import { getTenantHealthSummary, listHealthEvents } from "./health-store";
import { boundedInt } from "./health-values";

export const healthRouter = Router();
healthRouter.use(requireAuth);

const DEFAULT_EVENTS_LIMIT = 20;
const MAX_EVENTS_LIMIT = 100;
const MAX_EVENTS_OFFSET = 10_000;

/**
 * GET /api/channels/health
 * Health of every WhatsApp number of the workspace plus template counts by status and quality.
 */
healthRouter.get(
  "/health",
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json(await getTenantHealthSummary(req.auth!.tenantId));
  })
);

/**
 * GET /api/channels/:id/health/events?limit=20&offset=0
 * Recent changes (newest first) for one number, plus the template and account events of its WABA.
 */
healthRouter.get(
  "/:id/health/events",
  asyncHandler(async (req: AuthedRequest, res) => {
    if (!isValidUuid(req.params.id)) return res.status(404).json({ error: "Channel not found" });
    const limit = boundedInt(req.query.limit, DEFAULT_EVENTS_LIMIT, 1, MAX_EVENTS_LIMIT);
    const offset = boundedInt(req.query.offset, 0, 0, MAX_EVENTS_OFFSET);

    const events = await listHealthEvents(req.auth!.tenantId, req.params.id, limit, offset);
    if (!events) return res.status(404).json({ error: "Channel not found" });
    res.json({ events, limit, offset });
  })
);
