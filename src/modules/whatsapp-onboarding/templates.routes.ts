import { Router } from "express";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/async-handler";
import { getChannelWithCredentials } from "../channels/channels.service";
import { listTemplates, createTemplate, deleteTemplate } from "./templates.service";
import { AuditService } from "../audit/audit.service";
import { collectMediaStorageKeys, hasCarousel } from "./carousel-template";
import { validateTemplate } from "./standard-template";
import { isSafeMediaKey, tenantOwnsKey } from "../media/media.service";
import { Logger } from "../../utils/logger";
import { getGraphApiBaseUrl } from "../../config/meta";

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
    try {
      const templates = await listTemplates(creds.wabaId, creds.accessToken, creds.apiBaseUrl);
      res.json(templates);
    } catch (err: any) {
      log.error(`Failed to list templates for WABA ${creds.wabaId}:`, err);
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to list templates from Meta" });
    }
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
