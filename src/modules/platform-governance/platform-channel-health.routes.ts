import { Router } from "express";
import { asyncHandler } from "../../middleware/async-handler";
import {
  requirePlatformAuth,
  requirePlatformRole,
  PlatformAuthedRequest,
} from "../../middleware/platform-auth";
import { getPlatformHealthOverview } from "../whatsapp-health/health-store";
import { boundedInt } from "../whatsapp-health/health-values";

export const platformChannelHealthRouter = Router();

platformChannelHealthRouter.use(requirePlatformAuth);

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_OFFSET = 100_000;

/**
 * GET /api/platform/channel-health?limit=25&offset=0&attention=true
 * WhatsApp number quality and status across all workspaces. `attention=true` keeps only numbers with a YELLOW or RED
 * rating or a status that stops sending (flagged, restricted, banned...). Super admin, support agent and platform dev
 * only (the same roles that see the page in the admin console).
 */
platformChannelHealthRouter.get(
  "/",
  requirePlatformRole("super_admin", "support_agent", "platform_dev"),
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    const limit = boundedInt(req.query.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
    const offset = boundedInt(req.query.offset, 0, 0, MAX_OFFSET);
    const attentionOnly = req.query.attention === "true";

    const overview = await getPlatformHealthOverview({ limit, offset, attentionOnly });
    res.json({ ...overview, limit, offset });
  })
);
