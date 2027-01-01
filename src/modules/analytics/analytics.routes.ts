import { Router } from "express";
import { AuthedRequest, requireAuth } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/async-handler";
import {
  getAnalyticsOverview,
  getSlaPerformanceMetrics,
  getTrafficHeatmap,
  getConversionFunnel,
} from "./analytics.service";

export const analyticsRouter = Router();
analyticsRouter.use(requireAuth);

/** Region names only: runtimes differ in which offsets ("+05:30") they accept. */
function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_+\-/]{1,63}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

analyticsRouter.get(
  "/overview",
  asyncHandler(async (req: AuthedRequest, res) => {
    const data = await getAnalyticsOverview(req.auth!.tenantId);
    res.json(data);
  })
);

analyticsRouter.get(
  "/sla-performance",
  asyncHandler(async (req: AuthedRequest, res) => {
    const threshold = Number(req.query.threshold) || 300;
    const data = await getSlaPerformanceMetrics(req.auth!.tenantId, threshold);
    res.json(data);
  })
);

analyticsRouter.get(
  "/traffic-heatmap",
  asyncHandler(async (req: AuthedRequest, res) => {
    const { timezone } = req.query;
    if (timezone !== undefined && !isTimeZone(timezone)) {
      return res.status(400).json({ error: "timezone must be an IANA time zone, such as Asia/Kolkata" });
    }
    const data = await getTrafficHeatmap(req.auth!.tenantId, timezone);
    res.json(data);
  })
);

analyticsRouter.get(
  "/conversion-funnel",
  asyncHandler(async (req: AuthedRequest, res) => {
    const data = await getConversionFunnel(req.auth!.tenantId);
    res.json(data);
  })
);
