import { Router, Response } from "express";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/async-handler";
import {
  createCampaign,
  listCampaigns,
  getCampaign,
  Campaign,
  deleteCampaign,
  getCampaignRecipients,
  getCampaignAnalytics,
  getCampaignConsentSummary,
} from "./campaigns.service";
import { assertCampaignCanSend, describeLaunchProblem, launchCampaign, startDrip } from "./campaign-sender";
import { cancelCampaign, pauseCampaign, resumeCampaign, retryFailedRecipients } from "./campaign-queue";
import { wakeCampaignWorker } from "./campaign-worker";
import { httpError, isUuid } from "../../utils/http-error";
import { parseAudience, summarizeAudience } from "./campaign-audience";
import { DripStep, normalizeDripSteps } from "./campaigns.types";
import {
  getCampaignExportData,
  buildCampaignExportWorkbook,
  campaignExportFileName,
} from "./campaign-export";
import { AuditService } from "../audit/audit.service";
import {
  CarouselCardInput,
  assertTenantOwnsCarouselMedia,
  normalizeCarouselCards,
} from "../channels/carousel-send";
import { normalizeButtonValues, type TemplateButtonValue } from "../channels/template-button-values";
import { getChannelWithCredentials } from "../channels/channels.service";
import { isSafeMediaKey, tenantOwnsKey } from "../media/media.service";

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const campaignsRouter = Router();
campaignsRouter.use(requireAuth);

campaignsRouter.get(
  "/",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    res.json(await listCampaigns(req.auth!.tenantId));
  })
);

campaignsRouter.get(
  "/:id",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const campaign = await getCampaign(req.auth!.tenantId, req.params.id);
    if (!campaign) return res.sendStatus(404);
    res.json(campaign);
  })
);

campaignsRouter.get(
  "/:id/consent",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const campaign = await getCampaign(req.auth!.tenantId, req.params.id);
    if (!campaign) return res.sendStatus(404);
    res.json(await getCampaignConsentSummary(req.auth!.tenantId, req.params.id));
  })
);

campaignsRouter.get(
  "/:id/analytics",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const analytics = await getCampaignAnalytics(req.auth!.tenantId, req.params.id);
    if (!analytics) return res.sendStatus(404);
    res.json(analytics);
  })
);

campaignsRouter.get(
  "/:id/recipients",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { status, search, limit, offset } = req.query;
    const recipients = await getCampaignRecipients(req.auth!.tenantId, req.params.id, {
      status: typeof status === "string" ? status : undefined,
      search: typeof search === "string" ? search : undefined,
      limit: limit ? parseInt(limit as string, 10) : 50,
      offset: offset ? parseInt(offset as string, 10) : 0,
    });
    res.json(recipients);
  })
);

/** Excel export: one row per recipient with delivery status and the flow questions they answered. */
campaignsRouter.get(
  "/:id/export",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { tenantId, userId, email } = req.auth!;
    const data = await getCampaignExportData(tenantId, req.params.id);
    if (!data) return res.sendStatus(404);

    const file = buildCampaignExportWorkbook(data);

    await AuditService.record({
      tenantId,
      userId,
      userEmail: email,
      action: "campaign.export",
      resourceType: "campaign",
      resourceId: req.params.id,
      details: { recipients: data.rows.length, questions: data.columns.length },
      ipAddress: req.ip,
    });

    res.setHeader("Content-Type", XLSX_CONTENT_TYPE);
    res.setHeader("Content-Disposition", `attachment; filename="${campaignExportFileName(data.campaignName)}"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(file);
  })
);

campaignsRouter.delete(
  "/:id",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const deleted = await deleteCampaign(req.auth!.tenantId, req.params.id);
    if (!deleted) return res.sendStatus(404);
    res.json({ success: true });
  })
);

/**
 * Who an audience rule reaches right now, before the campaign exists.
 * Body: { channelId, audience } as in POST /. Answers { total, optedIn, unknown, optedOut }.
 */
campaignsRouter.post(
  "/audience",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { channelId, audience } = req.body || {};
    if (audience === undefined) throw httpError(400, "audience is required");
    const rule = parseAudience({ audience });
    const channel = isUuid(channelId) ? await getChannelWithCredentials(req.auth!.tenantId, channelId) : null;
    if (!channel) throw httpError(404, "Channel not found");
    res.json(await summarizeAudience(req.auth!.tenantId, channelId, rule));
  })
);

/**
 * Body shape:
 *   broadcast: { channelId, name, type: "broadcast", audience, definition: { text } or { templateName, ... } }
 *   flow:      { channelId, name, type: "flow", audience, definition: { flowId } }
 *   drip:      { channelId, name, type: "drip", audience, definition: { steps: [{ delayHours, text | template }, ...] } }
 * audience: { mode: "all" } | { mode: "tags", tags } | { mode: "manual", contactIds }
 *   Older callers may send `contactIds` or `tags` instead; with neither, every contact of the channel is targeted.
 * The answer carries `launch_problem` when the saved draft could not be sent as it is.
 */
campaignsRouter.post(
  "/",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { channelId, name, type, contactIds, definition } = req.body || {};

    if (!channelId || !name || !type) {
      return res.status(400).json({ error: "channelId, name, and type are required" });
    }

    if (type !== "broadcast" && type !== "drip" && type !== "flow") {
      return res.status(400).json({ error: "type must be 'broadcast', 'flow', or 'drip'" });
    }

    if (type === "flow" && !definition?.flowId && !req.body.flowId) {
      return res.status(400).json({ error: "flow campaign requires a valid flowId in definition" });
    }

    if (
      type === "broadcast" &&
      !definition?.text &&
      !definition?.flowId &&
      !definition?.templateName &&
      !req.body.flowId &&
      !req.body.message &&
      !req.body.templateName
    ) {
      return res.status(400).json({ error: "broadcast definition requires a text, templateName, or flowId field" });
    }

    let dripSteps: DripStep[] | undefined;
    if (type === "drip") {
      const normalized = normalizeDripSteps(definition?.steps);
      if ("error" in normalized) return res.status(400).json({ error: normalized.error });
      dripSteps = normalized.steps;
      const foreignMedia = dripSteps.some(
        ({ template }) => template?.mediaStorageKey && !tenantOwnsKey(req.auth!.tenantId, template.mediaStorageKey)
      );
      if (foreignMedia) return res.status(400).json({ error: "Invalid media reference" });
    }

    // Uploaded template media is read from object storage by key: it must be this tenant's own file.
    let carouselCards: CarouselCardInput[] | undefined;
    let buttonParams: TemplateButtonValue[] | undefined;
    if (type === "broadcast") {
      try {
        buttonParams = normalizeButtonValues(definition?.buttonParams);
        if (definition?.carouselCards !== undefined) {
          carouselCards = normalizeCarouselCards(definition.carouselCards);
          assertTenantOwnsCarouselMedia(req.auth!.tenantId, carouselCards);
        }
        const headerKey: unknown = definition?.mediaStorageKey;
        if (headerKey !== undefined && !(isSafeMediaKey(headerKey) && tenantOwnsKey(req.auth!.tenantId, headerKey))) {
          return res.status(400).json({ error: "Invalid media reference" });
        }
      } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : "Invalid carousel cards" });
      }
    }

    const audience = parseAudience({
      audience: req.body.audience,
      contactIds,
      tags: req.body.tags ?? definition?.tags,
    });

    const mergedDefinition = {
      ...definition,
      ...(carouselCards ? { carouselCards } : {}),
      ...(buttonParams ? { buttonParams } : {}),
      ...(dripSteps ? { steps: dripSteps } : {}),
      ...(type === "flow" && req.body.flowId ? { flowId: req.body.flowId } : {}),
      ...(type === "broadcast" && req.body.message ? { text: req.body.message } : {}),
      ...(type === "broadcast" && req.body.templateName ? { templateName: req.body.templateName } : {}),
      // Shown on the campaign page.
      tags: audience.mode === "tags" ? audience.tags : undefined,
    };

    try {
      const campaign = await createCampaign({
        tenantId: req.auth!.tenantId,
        channelId,
        name,
        type,
        definition: mergedDefinition,
        audience,
      });
      const launchProblem = await describeLaunchProblem(req.auth!.tenantId, campaign);
      res.status(201).json(launchProblem ? { ...campaign, launch_problem: launchProblem } : campaign);
    } catch (err: any) {
      if (err?.code === "23503") {
        return res.status(400).json({
          error: "Some contacts do not belong to this workspace and channel",
        });
      }
      res.status(400).json({ error: err?.message || "Failed to create campaign" });
    }
  })
);

/**
 * Trigger send for a broadcast or flow campaign, or start a draft drip sequence.
 * Only a draft can be sent; anything else answers 409.
 * Messages go out in the background, so both answers carry `sent: 0, failed: 0`:
 *   broadcast/flow: 202 { queued }     drip: 200 { started: true, scheduled }
 */
campaignsRouter.post(
  "/:id/send",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    try {
      const tenantId = req.auth!.tenantId;
      const campaign = await getCampaign(tenantId, req.params.id);
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });

      if (campaign.type === "drip") {
        const started = await startDrip(tenantId, campaign);
        if (!started) return res.status(409).json({ error: "This drip campaign has already been started" });
        wakeCampaignWorker({ tenantId, channelId: campaign.channel_id });
        return res.json({ sent: 0, failed: 0, started: true, scheduled: started.scheduled });
      }

      const launched = await launchCampaign(tenantId, campaign);
      if (!launched) return res.status(409).json({ error: "This campaign has already been sent or is being sent" });
      wakeCampaignWorker({ tenantId, channelId: campaign.channel_id });
      res.status(202).json({ sent: 0, failed: 0, queued: launched.queued });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to send campaign" });
    }
  })
);

/** The campaign of a control route; 404 also when it belongs to another workspace. */
async function requireCampaign(req: AuthedRequest): Promise<Campaign> {
  const campaign = isUuid(req.params.id) ? await getCampaign(req.auth!.tenantId, req.params.id) : null;
  if (!campaign) throw httpError(404, "Campaign not found");
  return campaign;
}

/** 409 for an action the campaign's current status does not allow. */
const statusConflict = (message: string) => httpError(409, message, { code: "CAMPAIGN_STATUS_CONFLICT" });

/** Same checks as a launch; a campaign that cannot send answers 400 with the reason. */
async function requireSendable(tenantId: string, campaign: Campaign): Promise<void> {
  await assertCampaignCanSend(tenantId, campaign).catch((err: unknown) => {
    throw httpError(400, err instanceof Error ? err.message : "This campaign cannot be sent");
  });
}

async function auditControl(
  req: AuthedRequest,
  action: "pause" | "resume" | "cancel" | "retry_failed",
  details?: Record<string, number>
): Promise<void> {
  const { tenantId, userId, email } = req.auth!;
  await AuditService.record({
    tenantId,
    userId,
    userEmail: email,
    action: `campaign.${action}`,
    resourceType: "campaign",
    resourceId: req.params.id,
    details,
    ipAddress: req.ip,
  });
}

/** Stops sending after the message in progress. */
campaignsRouter.post(
  "/:id/pause",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const campaign = await requireCampaign(req);
    if (!(await pauseCampaign(req.auth!.tenantId, campaign.id))) {
      throw statusConflict("Only a campaign that is being sent can be paused");
    }
    await auditControl(req, "pause");
    res.json({ status: "paused" });
  })
);

/** Continues a paused campaign with the contacts still waiting. */
campaignsRouter.post(
  "/:id/resume",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { tenantId } = req.auth!;
    const campaign = await requireCampaign(req);
    if (campaign.status !== "paused") throw statusConflict("Only a paused campaign can be resumed");
    await requireSendable(tenantId, campaign);
    if (!(await resumeCampaign(tenantId, campaign.id))) {
      throw statusConflict("Only a paused campaign can be resumed");
    }
    wakeCampaignWorker({ tenantId, channelId: campaign.channel_id });
    await auditControl(req, "resume");
    res.json({ status: "sending" });
  })
);

/** Ends a running or paused campaign for good. */
campaignsRouter.post(
  "/:id/cancel",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const campaign = await requireCampaign(req);
    const cancelled = await cancelCampaign(req.auth!.tenantId, campaign.id);
    if (!cancelled) throw statusConflict("Only a campaign that is being sent or paused can be cancelled");
    await auditControl(req, "cancel", { notSent: cancelled.notSent });
    res.json({ status: "cancelled", notSent: cancelled.notSent });
  })
);

/** Sends again to the failed contacts of a finished campaign, except those who opted out or may have received it. */
campaignsRouter.post(
  "/:id/retry-failed",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { tenantId } = req.auth!;
    const campaign = await requireCampaign(req);
    await requireSendable(tenantId, campaign);
    const result = await retryFailedRecipients(tenantId, campaign.id);
    if (result.status === "not_finished") throw statusConflict("Only a finished campaign can be retried");
    if (result.status === "nothing_to_retry") {
      throw statusConflict("There are no contacts that can safely be tried again");
    }
    wakeCampaignWorker({ tenantId, channelId: campaign.channel_id });
    await auditControl(req, "retry_failed", { retried: result.retried, skipped: result.skipped });
    res.status(202).json({ status: "sending", retried: result.retried, skipped: result.skipped });
  })
);
