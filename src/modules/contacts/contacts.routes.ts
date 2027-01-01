import { Router, Response } from "express";
import multer from "multer";
import { AuthedRequest, requireAuth, requireRole } from "../../middleware/auth";
import { hitRateLimit } from "../../middleware/rate-limit";
import { httpError, isUuid } from "../../utils/http-error";
import { asyncHandler } from "../../middleware/async-handler";
import {
  listContacts,
  listTenantTags,
  listTenantAttributeKeys,
  countContactsByFilter,
  createContact,
  updateContact,
  deleteContact,
  deleteContactsBulk,
  importContactsFromRows,
  parseContactsFile,
  getSpreadsheetPreview,
  ColumnMapping,
  normalizeTags,
} from "./contacts.service";
import { listChannels } from "../channels/channels.service";
import { setContactOptIn } from "./opt-in";
import {
  attributeKeysForExport,
  buildColumns,
  countContactsForExport,
  exportMaxRows,
  exportPerHour,
  recordContactExport,
  streamContactsCsv,
} from "./contacts-export.service";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
});

export const contactsRouter = Router();
contactsRouter.use(requireAuth);

const canWorkContacts = requireRole("owner", "admin", "agent"); // viewers are read-only

/**
 * GET /api/contacts/export?channelId=&tag=&search=
 * All contacts (or the filtered list) as a CSV with the columns the importer reads, so it can be imported back
 * unchanged. Workspace owner/admin only, by login (an API key is refused), rate limited, capped, audited.
 */
contactsRouter.get(
  "/export",
  requireRole("owner", "admin"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const auth = req.auth!;
    if (auth.apiKeyId) throw httpError(403, "Contacts cannot be exported with an API key.");

    const channelId = typeof req.query.channelId === "string" && req.query.channelId ? req.query.channelId : undefined;
    if (channelId && !isUuid(channelId)) throw httpError(400, "channelId must be a channel id");
    const tag = typeof req.query.tag === "string" ? req.query.tag.trim().slice(0, 64) : undefined;
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : undefined;
    const filter = { channelId, tag: tag || undefined, search: search || undefined };

    const allowed = await hitRateLimit(`ratelimit:contacts-export:${auth.tenantId}:${auth.userId}`, exportPerHour(), 60 * 60);
    if (!allowed) {
      throw httpError(429, `You can export contacts ${exportPerHour()} times per hour. Please try again later.`, { code: "EXPORT_RATE_LIMITED" });
    }

    const total = await countContactsForExport(auth.tenantId, filter);
    const max = exportMaxRows();
    if (total > max) {
      throw httpError(
        400,
        `This export has ${total.toLocaleString("en-US")} contacts, more than the limit of ${max.toLocaleString("en-US")}. Filter by channel or tag and export in parts.`,
        { code: "EXPORT_TOO_LARGE", details: { count: total, max } }
      );
    }

    const columns = buildColumns(await attributeKeysForExport(auth.tenantId, filter));
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="contacts-${day}.csv"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const write = (chunk: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (res.destroyed) return reject(new Error("The client closed the connection"));
        if (res.write(chunk)) return resolve();
        res.once("drain", resolve);
        res.once("close", resolve);
      });

    let written: number;
    try {
      written = await streamContactsCsv(auth.tenantId, filter, columns, write);
    } catch (err) {
      // Headers are already sent: end the connection abruptly so a half-written file never looks complete.
      res.destroy(err as Error);
      throw err;
    }
    res.end();

    await recordContactExport({
      tenantId: auth.tenantId,
      actor: { userId: auth.userId, email: auth.email, role: auth.role },
      count: written,
      filter,
      columns: columns.header.length,
      ipAddress: req.ip,
    });
  })
);

/** List contacts with optional filters */
contactsRouter.get(
  "/",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const limit = Number(req.query.limit) || 50;
    const offset = Number(req.query.offset) || 0;
    const channelId = req.query.channelId as string | undefined;
    const tag = req.query.tag as string | undefined;
    const search = req.query.search as string | undefined;

    const contacts = await listContacts(req.auth!.tenantId, {
      limit,
      offset,
      channelId,
      tag,
      search,
    });
    res.json(contacts);
  })
);

/** List all distinct tags for the current tenant */
contactsRouter.get(
  "/tags",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const tags = await listTenantTags(req.auth!.tenantId);
    res.json(tags);
  })
);

/** List all distinct custom attribute keys (company, product, price, etc.) for the current tenant */
contactsRouter.get(
  "/attribute-keys",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const keys = await listTenantAttributeKeys(req.auth!.tenantId);
    res.json(keys);
  })
);

/** Get real-time count of contacts matching audience criteria */
contactsRouter.get(
  "/count",
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const channelId = req.query.channelId as string | undefined;
    const tagsParam = req.query.tags as string | undefined;
    const search = req.query.search as string | undefined;

    let tags: string[] | undefined;
    if (tagsParam) {
      tags = normalizeTags(tagsParam);
    }

    const count = await countContactsByFilter(req.auth!.tenantId, {
      channelId,
      tags,
      search,
    });
    res.json({ count });
  })
);

/** Create a single contact */
contactsRouter.post(
  "/",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    let { channelId, externalId, name, email, tags, attributes, countryCode, defaultCountryCode, optIn } =
      req.body || {};

    if (!externalId) {
      return res.status(400).json({ error: "externalId / phone number is required" });
    }

    // If channelId not provided, fallback to the first active channel
    if (!channelId) {
      const channels = await listChannels(req.auth!.tenantId);
      if (channels.length === 0) {
        return res.status(400).json({ error: "No channels found for this tenant. Please connect a channel first." });
      }
      channelId = channels[0].id;
    }

    const contact = await createContact({
      tenantId: req.auth!.tenantId,
      channelId,
      externalId,
      name,
      email,
      tags,
      attributes,
      countryCode: countryCode || defaultCountryCode || "91",
      optIn: optIn === true,
    });

    res.status(201).json(contact);
  })
);

/** Update an existing contact */
contactsRouter.patch(
  "/:id",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { name, email, tags, attributes } = req.body || {};
    const updated = await updateContact(req.auth!.tenantId, req.params.id, {
      name,
      email,
      tags,
      attributes,
    });

    if (!updated) {
      return res.status(404).json({ error: "Contact not found" });
    }

    res.json(updated);
  })
);

/** Records or withdraws a contact's messaging consent (the agent confirmed it with the customer). */
contactsRouter.post(
  "/:id/opt-in",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const status = req.body?.status;
    if (status !== "opted_in" && status !== "opted_out") {
      throw httpError(400, "status must be 'opted_in' or 'opted_out'");
    }
    if (!isUuid(req.params.id)) throw httpError(404, "Contact not found");
    const updated = await setContactOptIn(req.auth!.tenantId, req.params.id, status, "agent");
    if (!updated) throw httpError(404, "Contact not found");
    res.json({ id: req.params.id, optInStatus: status });
  })
);

/** Bulk delete contacts by explicit IDs or filter */
contactsRouter.post(
  "/bulk-delete",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { contactIds, filter } = req.body || {};
    const result = await deleteContactsBulk(req.auth!.tenantId, {
      contactIds,
      filter,
    });
    res.json(result);
  })
);

/** Delete contacts in bulk via DELETE method */
contactsRouter.delete(
  "/bulk",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { contactIds, filter } = req.body || {};
    const result = await deleteContactsBulk(req.auth!.tenantId, {
      contactIds,
      filter,
    });
    res.json(result);
  })
);

/** Delete a contact */
contactsRouter.delete(
  "/:id",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const deleted = await deleteContact(req.auth!.tenantId, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Contact not found" });
    }
    res.json({ success: true });
  })
);

/**
 * Upload CSV or Excel file to preview columns and suggested mappings
 */
contactsRouter.post(
  "/preview",
  canWorkContacts,
  upload.single("file"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: "Please upload a valid CSV or Excel file" });
    }

    try {
      const preview = getSpreadsheetPreview(req.file.buffer);
      return res.json(preview);
    } catch (parseErr: any) {
      return res.status(400).json({ error: `Failed to parse spreadsheet: ${parseErr.message}` });
    }
  })
);

/**
 * Upload CSV or Excel file to import contacts with tags and custom column mappings
 */
contactsRouter.post(
  "/import",
  canWorkContacts,
  upload.single("file"),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: "Please upload a valid CSV or Excel file" });
    }

    let channelId = req.body.channelId as string | undefined;
    const defaultTagsParam = req.body.tags || req.body.defaultTags;
    const defaultTags = defaultTagsParam ? normalizeTags(defaultTagsParam) : [];
    const defaultCountryCode = String(req.body.countryCode || req.body.defaultCountryCode || "91").replace(/[^\d]/g, "");

    let mapping: ColumnMapping | undefined;
    if (req.body.mapping) {
      try {
        mapping = typeof req.body.mapping === "string" ? JSON.parse(req.body.mapping) : req.body.mapping;
      } catch {
        mapping = undefined;
      }
    }

    if (!channelId) {
      const channels = await listChannels(req.auth!.tenantId);
      if (channels.length === 0) {
        return res.status(400).json({ error: "No channels found. Connect a channel before importing contacts." });
      }
      channelId = channels[0].id;
    }

    let rows;
    try {
      rows = parseContactsFile(req.file.buffer, mapping, defaultCountryCode);
    } catch (parseErr: any) {
      return res.status(400).json({ error: `Failed to parse spreadsheet: ${parseErr.message}` });
    }

    if (rows.length === 0) {
      return res.status(400).json({
        error: "No contact rows found. Ensure the mapped column contains valid contact numbers / IDs.",
      });
    }

    // Multipart form fields arrive as strings.
    const optIn = String(req.body.optIn) === "true";
    const result = await importContactsFromRows(
      req.auth!.tenantId,
      channelId,
      rows,
      defaultTags,
      defaultCountryCode,
      optIn
    );

    res.json({
      success: true,
      channelId,
      ...result,
    });
  })
);

/** Bulk JSON import */
contactsRouter.post(
  "/bulk",
  canWorkContacts,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    let { channelId, contacts, tags: defaultTagsParam, countryCode, defaultCountryCode } = req.body || {};

    if (!Array.isArray(contacts) || contacts.length === 0) {
      return res.status(400).json({ error: "contacts must be a non-empty array" });
    }

    if (!channelId) {
      const channels = await listChannels(req.auth!.tenantId);
      if (channels.length === 0) {
        return res.status(400).json({ error: "No channels found. Connect a channel first." });
      }
      channelId = channels[0].id;
    }

    const cleanDefaultCode = String(countryCode || defaultCountryCode || "91").replace(/[^\d]/g, "");
    const defaultTags = defaultTagsParam ? normalizeTags(defaultTagsParam) : [];
    const result = await importContactsFromRows(req.auth!.tenantId, channelId, contacts, defaultTags, cleanDefaultCode);

    res.json({
      success: true,
      channelId,
      ...result,
    });
  })
);
