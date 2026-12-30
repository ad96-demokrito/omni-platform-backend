import express, { Router } from "express";
import { asyncHandler } from "../../middleware/async-handler";
import { rateLimitByIp } from "../../middleware/rate-limit";
import {
  MetaCallbackKind,
  MetaSignedRequestError,
  getMetaDeletionStatus,
  parseMetaSignedRequest,
  processMetaCallback,
} from "../compliance/meta-callbacks.service";
import { logger } from "../../utils/logger";

const log = logger.child({ module: "meta-callbacks-routes" });

const CALLBACK_LIMIT = 30;
const STATUS_LIMIT = 60;
const WINDOW_SECONDS = 60;
const FORM_BODY_LIMIT = "16kb";

export const metaCallbacksRouter = Router();

// Meta posts these callbacks as application/x-www-form-urlencoded (`signed_request=...`).
metaCallbacksRouter.use(express.urlencoded({ extended: false, limit: FORM_BODY_LIMIT }));

function buildStatusUrl(confirmationCode: string): string {
  const base = (process.env.PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  return `${base}/data-deletion?code=${encodeURIComponent(confirmationCode)}`;
}

function handleCallback(kind: MetaCallbackKind) {
  return asyncHandler(async (req, res) => {
    const appSecret = process.env.META_APP_SECRET;
    if (!appSecret) {
      log.error("META_APP_SECRET is not configured; cannot verify Meta callback");
      return res.status(503).json({ error: "Meta integration is not configured" });
    }

    let metaUserId: string;
    try {
      metaUserId = parseMetaSignedRequest(req.body?.signed_request, appSecret);
    } catch (err) {
      if (err instanceof MetaSignedRequestError) {
        log.warn("Rejected Meta callback", { kind, reason: err.message });
        return res.status(400).json({ error: "Invalid signed_request" });
      }
      throw err;
    }

    const result = await processMetaCallback(kind, metaUserId);
    // Shape required by Meta for the Data Deletion callback; harmless for deauthorize.
    res.json({ url: buildStatusUrl(result.confirmationCode), confirmation_code: result.confirmationCode });
  });
}

metaCallbacksRouter.post(
  "/data-deletion",
  rateLimitByIp("meta-data-deletion", CALLBACK_LIMIT, WINDOW_SECONDS),
  handleCallback("data_deletion")
);

metaCallbacksRouter.post(
  "/deauthorize",
  rateLimitByIp("meta-deauthorize", CALLBACK_LIMIT, WINDOW_SECONDS),
  handleCallback("deauthorize")
);

/** Public status lookup used by the /data-deletion page. The confirmation code is the only credential. */
metaCallbacksRouter.get(
  "/data-deletion/status",
  rateLimitByIp("meta-data-deletion-status", STATUS_LIMIT, WINDOW_SECONDS),
  asyncHandler(async (req, res) => {
    const status = await getMetaDeletionStatus(req.query.code);
    if (!status) return res.status(404).json({ error: "No request found for that confirmation code" });
    res.json(status);
  })
);
