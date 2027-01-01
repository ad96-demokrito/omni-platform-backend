import { Router } from "express";
import { asyncHandler } from "../../middleware/async-handler";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { httpError, isUuid } from "../../utils/http-error";
import { AuditService } from "../audit/audit.service";
import { usageOfField } from "../whatsapp-onboarding/template-setup.service";
import {
  createContactField,
  deleteContactField,
  getContactField,
  getFieldCoverage,
  listContactFields,
  parseCoverageKeys,
  parseFieldKey,
  updateContactField,
} from "./contact-fields.service";

/** Contact fields for template values: what exists, and what to write when a contact has no value. */
export const contactFieldsRouter = Router();
contactFieldsRouter.use(requireAuth);

const canManage = requireRole("owner", "admin");

function fieldIdOf(req: AuthedRequest): string {
  if (!isUuid(req.params.id)) throw httpError(404, "Field not found");
  return req.params.id;
}

const audit = (req: AuthedRequest, action: string, resourceId: string | null, details: Record<string, unknown>) =>
  AuditService.record({
    tenantId: req.auth!.tenantId,
    userId: req.auth!.userId,
    action: `contact_field.${action}`,
    resourceType: "contact_field",
    resourceId,
    details,
  });

contactFieldsRouter.get(
  "/",
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json(await listContactFields(req.auth!.tenantId));
  })
);

/** How many contacts of a channel have a value for each of `keys` (comma separated). */
contactFieldsRouter.get(
  "/coverage",
  asyncHandler(async (req: AuthedRequest, res) => {
    const { channelId } = req.query;
    if (!isUuid(channelId)) throw httpError(400, "channelId must be a channel id");
    res.json(await getFieldCoverage(req.auth!.tenantId, channelId, parseCoverageKeys(req.query.keys)));
  })
);

/** What a changed default of `key` reaches. Works for fields without a stored row, which have no id yet. */
contactFieldsRouter.get(
  "/usage",
  asyncHandler(async (req: AuthedRequest, res) => {
    res.json(await usageOfField(req.auth!.tenantId, parseFieldKey(req.query.key)));
  })
);

contactFieldsRouter.post(
  "/",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const field = await createContactField(req.auth!.tenantId, req.body ?? {});
    await audit(req, "create", field.id, { key: field.key });
    res.status(201).json(field);
  })
);

contactFieldsRouter.patch(
  "/:id",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const field = await updateContactField(req.auth!.tenantId, fieldIdOf(req), req.body ?? {});
    await audit(req, "update", field.id, { key: field.key });
    res.json(field);
  })
);

contactFieldsRouter.delete(
  "/:id",
  canManage,
  asyncHandler(async (req: AuthedRequest, res) => {
    const { tenantId } = req.auth!;
    const field = await getContactField(tenantId, fieldIdOf(req));
    const { templates } = await usageOfField(tenantId, field.key);
    if (templates.length > 0) {
      throw httpError(409, `This field is used by: ${templates.map((t) => `${t.name} (${t.language})`).join(", ")}`, {
        code: "FIELD_IN_USE",
        details: { templates },
      });
    }
    await deleteContactField(tenantId, field.id!);
    await audit(req, "delete", field.id, { key: field.key });
    res.status(204).end();
  })
);
