import { query, queryOne } from "../../db/pool";
import { logger } from "../../utils/logger";
import { CSV_BOM, csvText } from "../../utils/csv";
import { AuditService } from "../audit/audit.service";
import { emailService } from "../email/email.service";
import { buildContactFilter, ContactFilter } from "./contacts.service";

/**
 * Contact export (plan/019). Writes the same columns the importer reads, in the same order as the in-app sample
 * (`Name, Phone, Email, <custom fields>, Tags`), so the file can be imported back unchanged.
 *
 * Rows are read in batches with keyset pagination and written to the response as they come, so a large workspace
 * never sits in memory. Personal data leaves the system here: the route (contacts.routes.ts) limits who may call it,
 * how often, and how many rows, and the audit entry written afterwards holds counts only, never names or numbers.
 */
const log = logger.child({ module: "contacts-export" });

const DEFAULT_MAX_ROWS = 200_000;
const DEFAULT_PER_HOUR = 5;
export const EXPORT_BATCH_SIZE = 1000;

/** CONTACT_EXPORT_MAX_ROWS: the most contacts one export may contain (default 200,000). */
export function exportMaxRows(): number {
  const value = Number(process.env.CONTACT_EXPORT_MAX_ROWS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_ROWS;
}

/** CONTACT_EXPORT_PER_HOUR: exports one user may start per hour (default 5). */
export function exportPerHour(): number {
  const value = Number(process.env.CONTACT_EXPORT_PER_HOUR);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_PER_HOUR;
}

/**
 * Headers the importer would read as a STANDARD column (name, phone, email, tags). A custom field whose key is one of
 * these would be mistaken for it on re-import, so it is exported as `attr_<key>`.
 */
const RESERVED_HEADERS = new Set([
  "name", "fullname", "contactname", "customername", "user",
  "phone", "phonenumber", "mobile", "mobilenumber", "externalid", "number", "whatsapp", "whatsappnumber", "contactnumber", "tel", "id",
  "email", "emailaddress", "emailid", "mail",
  "tag", "tags", "category", "categories", "label", "labels", "group", "groups", "segment",
]);

const importerKey = (header: string): string => header.toLowerCase().trim().replace(/[\s_-]+/g, "");

export interface ExportColumns {
  /** Attribute keys, in column order, with the header each is written under. */
  custom: Array<{ key: string; header: string }>;
  header: string[];
}

export function buildColumns(attributeKeys: string[]): ExportColumns {
  const custom = attributeKeys.map((key) => ({
    key,
    header: RESERVED_HEADERS.has(importerKey(key)) ? `attr_${key}` : key,
  }));
  return { custom, header: ["Name", "Phone", "Email", ...custom.map((c) => c.header), "Tags"] };
}

/** A phone as the importer likes it: E.164 with a "+". Stored non-phone ids (Telegram handles, webchat ids) stay as stored. */
export function phoneCell(externalId: string): string {
  return /^\d{6,20}$/.test(externalId) ? `+${externalId}` : csvText(externalId);
}

function attributeText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

interface ContactExportRow {
  id: string;
  cursor_ts: string;
  external_id: string;
  name: string | null;
  attributes: Record<string, unknown> | null;
}

/** One CSV line for a contact. */
export function contactLine(row: ContactExportRow, columns: ExportColumns): string {
  const attributes = row.attributes && typeof row.attributes === "object" ? row.attributes : {};
  const tags = Array.isArray(attributes.tags) ? attributes.tags.map((t) => String(t)).join(", ") : "";
  const cells = [
    csvText(row.name ?? ""),
    phoneCell(row.external_id),
    csvText(attributeText(attributes.email)),
    ...columns.custom.map((c) => csvText(attributeText(attributes[c.key]))),
    csvText(tags),
  ];
  return cells.join(",");
}

export async function countContactsForExport(tenantId: string, filter: ContactFilter): Promise<number> {
  const { where, params } = buildContactFilter(tenantId, filter);
  const row = await queryOne<{ count: string }>(`SELECT count(*) AS count FROM contacts WHERE ${where}`, params);
  return parseInt(row?.count ?? "0", 10);
}

/** Custom field keys used by the contacts being exported (not the structural `email` / `tags`). */
export async function attributeKeysForExport(tenantId: string, filter: ContactFilter): Promise<string[]> {
  const { where, params } = buildContactFilter(tenantId, filter);
  const rows = await query<{ attr_key: string }>(
    `SELECT DISTINCT jsonb_object_keys(attributes) AS attr_key
     FROM contacts
     WHERE ${where} AND attributes IS NOT NULL AND jsonb_typeof(attributes) = 'object'
     ORDER BY attr_key ASC`,
    params
  );
  const structural = new Set(["tags", "email"]);
  return rows.map((r) => r.attr_key).filter((key) => Boolean(key) && !structural.has(key));
}

/**
 * Streams the CSV: the header first, then one chunk per batch. `write` returns when the chunk was accepted (the caller
 * waits for the socket to drain). Keyset pagination on (created_at, id) is stable while contacts are added, and the
 * timestamp travels as text so microseconds are not lost between batches.
 */
export async function streamContactsCsv(
  tenantId: string,
  filter: ContactFilter,
  columns: ExportColumns,
  write: (chunk: string) => Promise<void>,
  batchSize: number = EXPORT_BATCH_SIZE
): Promise<number> {
  await write(`${CSV_BOM}${columns.header.map(csvText).join(",")}\r\n`);

  const base = buildContactFilter(tenantId, filter);
  let cursorTs: string | null = null;
  let cursorId: string | null = null;
  let written = 0;

  for (;;) {
    const params: unknown[] = [...base.params];
    let after = "";
    if (cursorTs !== null && cursorId !== null) {
      params.push(cursorTs, cursorId);
      after = `AND (created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    params.push(batchSize);
    const rows: ContactExportRow[] = await query<ContactExportRow>(
      `SELECT id, created_at::text AS cursor_ts, external_id, name, attributes
       FROM contacts
       WHERE ${base.where} ${after}
       ORDER BY created_at, id
       LIMIT $${params.length}`,
      params
    );
    if (rows.length === 0) break;

    await write(rows.map((row) => `${contactLine(row, columns)}\r\n`).join(""));
    written += rows.length;
    const last = rows[rows.length - 1];
    cursorTs = last.cursor_ts;
    cursorId = last.id;
    if (rows.length < batchSize) break;
  }
  return written;
}

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * After a successful export: an audit entry (counts and filter kinds only, no names, numbers or search text) and,
 * when the exporter is not the workspace owner, an email to the owner. Neither can fail the export.
 */
export async function recordContactExport(params: {
  tenantId: string;
  actor: { userId: string; email?: string; role: string };
  count: number;
  filter: ContactFilter;
  columns: number;
  ipAddress?: string;
}): Promise<void> {
  const { tenantId, actor, count, filter } = params;
  await AuditService.record({
    tenantId,
    userId: actor.userId,
    userEmail: actor.email,
    action: "contacts.export",
    resourceType: "contacts",
    details: {
      count,
      columns: params.columns,
      channelId: filter.channelId ?? null,
      tag: filter.tag?.trim().toLowerCase() || null,
      searchUsed: Boolean(filter.search?.trim()),
      format: "csv",
    },
    ipAddress: params.ipAddress,
  }).catch((err) => log.error("could not write the audit entry for a contact export", { reason: (err as Error)?.message }));

  if (actor.role === "owner") return;
  try {
    const owner = await queryOne<{ email: string }>(
      "SELECT email FROM users WHERE tenant_id = $1 AND role = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1",
      [tenantId]
    );
    if (!owner?.email) return;
    const who = escapeHtml(actor.email ?? "A workspace admin");
    const rows = count.toLocaleString("en-US");
    await emailService.sendEmail({
      to: owner.email,
      subject: "Contacts were exported from your workspace",
      html: `
        <div style="font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #334155;">
          <h2 style="margin: 0 0 12px; color: #0f172a;">Contacts were exported</h2>
          <p style="line-height: 1.6;"><strong>${who}</strong> (admin) downloaded <strong>${rows}</strong> contacts from your workspace as a CSV file.</p>
          <p style="line-height: 1.6;">If you did not expect this, review your team members in Settings and the audit trail.</p>
        </div>`,
    });
  } catch (err) {
    log.error("could not notify the workspace owner of a contact export", { reason: (err as Error)?.message });
  }
}
