import { Router } from "express";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/async-handler";
import { getChannelWithCredentials } from "../channels/channels.service";
import { listTemplates, createTemplate, deleteTemplate, type WhatsAppTemplate } from "./templates.service";
import { AuditService } from "../audit/audit.service";
import { collectMediaStorageKeys, hasCarousel } from "./carousel-template";
import { validateTemplate } from "./standard-template";
import { deleteTemplateSetups, flowsFollowing, saveTemplateSetup, suggestSetup, withSetups } from "./template-setup.service";
import { isSafeMediaKey, tenantOwnsKey } from "../media/media.service";
import { Logger } from "../../utils/logger";
import { getGraphApiBaseUrl } from "../../config/meta";
import { httpError, isUuid } from "../../utils/http-error";

const log = new Logger("templates");

// Meta template names: lowercase letters, digits and underscores only.
const TEMPLATE_NAME_REGEX = /^[a-z0-9_]{1,512}$/;

export const templatesRouter = Router();
templatesRouter.use(requireAuth);

async function loadWhatsAppChannelOrRespond(
  req: AuthedRequest,
  res: import("express").Response
): Promise<{ wabaId: string; accessToken: string; apiBaseUrl: string } | null> {
  const channel = await getChannelWithCredentials(req.auth!.tenantId, req.params.channelId);
  if (!channel) {
    res.status(404).json({ error: "Channel not found" });
    return null;
  }
  let credentials = channel.credentials;
  if (typeof credentials === "string") {
    try {
      credentials = JSON.parse(credentials);
    } catch {
      credentials = {};
    }
  }
  if (channel.type !== "whatsapp") {
    res.status(400).json({ error: "Templates are only available for WhatsApp channels" });
    return null;
  }
  if (!credentials?.wabaId) {
    res.status(400).json({ error: "WhatsApp channel is missing WABA ID. Please reconnect via Embedded Signup." });
    return null;
  }
  if (!credentials?.accessToken) {
    res.status(400).json({ error: "WhatsApp channel is missing access token. Please reconnect via Embedded Signup." });
    return null;
  }
  return {
    wabaId: credentials.wabaId,
    accessToken: credentials.accessToken,
    apiBaseUrl: getGraphApiBaseUrl(),
  };
}

templatesRouter.get(
  "/:channelId/templates",
  asyncHandler(async (req: AuthedRequest, res) => {
    const creds = await loadWhatsAppChannelOrRespond(req, res);
    if (!creds) return;
    let templates: WhatsAppTemplate[];
    try {
      templates = await listTemplates(creds.wabaId, creds.accessToken, creds.apiBaseUrl);
    } catch (err: any) {
      log.error(`Failed to list templates for WABA ${creds.wabaId}:`, err);
      return res.status(400).json({ error: err instanceof Error ? err.message : "Failed to list templates from Meta" });
    }
    res.json(await withSetups(req.auth!.tenantId, creds.wabaId, templates));
  })
);

templatesRouter.post(
  "/:channelId/templates",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const creds = await loadWhatsAppChannelOrRespond(req, res);
    if (!creds) return;

    const { name, language, category, components } = req.body || {};
    if (!name || !language || !category || !Array.isArray(components)) {
      return res.status(400).json({ error: "name, language, category, and components are required" });
    }

    // Header sample files are read from object storage by key: they must belong to this tenant.
    const tenantId = req.auth!.tenantId;
    for (const key of collectMediaStorageKeys(components)) {
      if (!isSafeMediaKey(key) || !tenantOwnsKey(tenantId, key)) {
        return res.status(404).json({ error: "Media file not found" });
      }
    }

    const problem = validateTemplate({ name, language, category, components });
    if (problem) {
      const code = hasCarousel(components) ? "INVALID_CAROUSEL_TEMPLATE" : "INVALID_TEMPLATE";
      return res.status(400).json({ error: problem, code });
    }

    try {
      const result = await createTemplate(tenantId, creds.wabaId, creds.accessToken, creds.apiBaseUrl, {
        name,
        language,
        category,
        components,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create template" });
    }
  })
);

templatesRouter.delete(
  "/:channelId/templates/:name",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const templateName = req.params.name;
    if (!TEMPLATE_NAME_REGEX.test(templateName)) {
      return res.status(400).json({ error: "Invalid template name" });
    }
    const creds = await loadWhatsAppChannelOrRespond(req, res);
    if (!creds) return;

    try {
      await deleteTemplate(creds.wabaId, creds.accessToken, creds.apiBaseUrl, templateName);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : "Failed to delete template" });
    }
    await deleteTemplateSetups({ tenantId: req.auth!.tenantId, wabaId: creds.wabaId, name: templateName });
    await AuditService.record({
      tenantId: req.auth!.tenantId,
      userId: req.auth!.userId,
      action: "whatsapp.template_delete",
      resourceType: "channel",
      resourceId: req.params.channelId,
      details: { templateName },
    });
    res.status(204).end();
  })
);

/** Loads the template named in the URL from Meta; 404 when the WhatsApp account does not have it. */
async function loadTemplate(
  creds: { wabaId: string; accessToken: string; apiBaseUrl: string },
  { name, language }: Record<string, string>
): Promise<WhatsAppTemplate> {
  const templates = await listTemplates(creds.wabaId, creds.accessToken, creds.apiBaseUrl).catch((err: unknown) => {
    log.warn(`could not read templates of WABA ${creds.wabaId}`, { error: (err as Error).message });
    throw httpError(502, "Could not check the template with WhatsApp. Please try again in a moment.", { expose: true });
  });
  const template = templates.find((t) => t.name === name && t.language === language);
  if (!template) throw httpError(404, "Template not found");
  return template;
}

const SETUP_PATH = "/:channelId/templates/:name/:language/setup";

/** Sets where the values of a template come from, for every later use. */
templatesRouter.put(
  SETUP_PATH,
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res) => {
    const creds = await loadWhatsAppChannelOrRespond(req, res);
    if (!creds) return;
    const { tenantId, userId } = req.auth!;
    const { name, language } = req.params;
    const template = await loadTemplate(creds, req.params);
    const key = { tenantId, wabaId: creds.wabaId, name, language };
    await saveTemplateSetup(key, req.body, template, isUuid(userId) ? userId : null);
    await AuditService.record({
      tenantId,
      userId,
      action: "whatsapp.template_setup",
      resourceType: "channel",
      resourceId: req.params.channelId,
      details: { templateName: name, language },
    });
    const [saved] = await withSetups(tenantId, creds.wabaId, [template]);
    res.json(saved);
  })
);

/** The values of the last campaign that used the template; `suggestion` is null when there is none. */
templatesRouter.get(
  `${SETUP_PATH}/suggestion`,
  asyncHandler(async (req: AuthedRequest, res) => {
    const creds = await loadWhatsAppChannelOrRespond(req, res);
    if (!creds) return;
    const { name, language } = req.params;
    const template = await loadTemplate(creds, req.params);
    const { channelId } = req.params;
    const key = { tenantId: req.auth!.tenantId, wabaId: creds.wabaId, channelId, name, language };
    res.json({ suggestion: await suggestSetup(key, template) });
  })
);

/** Published flows that a changed setup reaches at once. */
templatesRouter.get(
  `${SETUP_PATH}/usage`,
  asyncHandler(async (req: AuthedRequest, res) => {
    const creds = await loadWhatsAppChannelOrRespond(req, res);
    if (!creds) return;
    const { name, language } = req.params;
    res.json({ flows: await flowsFollowing(req.auth!.tenantId, [{ name, language }]) });
  })
);
