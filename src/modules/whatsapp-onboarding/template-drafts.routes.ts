import { Router } from "express";
import { asyncHandler } from "../../middleware/async-handler";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { httpError, isUuid } from "../../utils/http-error";
import { AuditService } from "../audit/audit.service";
import {
  createTemplateDraft,
  deleteTemplateDraft,
  getTemplateDraft,
  listTemplateDrafts,
  parseVersion,
  submitTemplateDraft,
  updateTemplateDraft,
} from "./template-drafts.service";

/** WhatsApp templates that are still being written, and sending them for Meta's review. */
export const templateDraftsRouter = Router();
templateDraftsRouter.use(requireAuth);

const canManage = requireRole("owner", "admin");

function draftIdOf(req: AuthedRequest): string {
  if (!isUuid(req.params.id)) throw httpError(404, "Draft not found");
  return req.params.id;
}

const userIdOf = (req: AuthedRequest): string | null => (isUuid(req.auth!.userId) ? req.auth!.userId : null);

const audit = (req: AuthedRequest, action: string, details: Record<string, unknown>) =>
  AuditService.record({
    tenantId: req.auth!.tenantId,
    userId: req.auth!.userId,
    action: `whatsapp.${action}`,
    resourceType: "template_draft",
    resourceId: req.params.id,
    details,
  });

templateDraftsRouter.get(
  "/",
  asyncHandler(async (req: AuthedRequest, res) => {
    const { channelId } = req.query;
    if (channelId !== undefined && !isUuid(channelId)) throw httpError(400, "channelId must be a channel id");
    res.json(await listTemplateDrafts(req.auth!.tenantId, channelId));
  })
);

templateDraftsRouter.post(
  "/",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const { channelId, ...content } = (req.body ?? {}) as Record<string, unknown>;
    if (!isUuid(channelId)) throw httpError(400, "channelId must be a channel id");
    res.status(201).json(await createTemplateDraft(req.auth!.tenantId, userIdOf(req), channelId, content));
  })
);

templateDraftsRouter.get(
  "/:id",
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json(await getTemplateDraft(req.auth!.tenantId, draftIdOf(req)));
  })
);

/** Saves the given fields. `version` is the one that was loaded: a newer one answers 409 DRAFT_CHANGED. */
templateDraftsRouter.patch(
  "/:id",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const { version, ...content } = (req.body ?? {}) as Record<string, unknown>;
    const id = draftIdOf(req);
    res.json(await updateTemplateDraft(req.auth!.tenantId, userIdOf(req), id, parseVersion(version), content));
  })
);

templateDraftsRouter.delete(
  "/:id",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const draft = await deleteTemplateDraft(req.auth!.tenantId, draftIdOf(req));
    await audit(req, "template_draft_delete", {
      templateName: draft.name,
      language: draft.language,
      channelId: draft.channel_id,
    });
    res.status(204).end();
  })
);

templateDraftsRouter.post(
  "/:id/submit",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const version = parseVersion((req.body as Record<string, unknown> | undefined)?.version);
    const result = await submitTemplateDraft(req.auth!.tenantId, userIdOf(req), draftIdOf(req), version);
    await audit(req, "template_submit", {
      templateName: result.draft.name,
      language: result.draft.language,
      channelId: result.draft.channelId,
    });
    res.json(result);
  })
);
