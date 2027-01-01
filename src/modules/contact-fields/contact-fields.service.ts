import { query, queryOne } from "../../db/pool";
import { httpError } from "../../utils/http-error";
import { listTenantAttributeKeys } from "../contacts/contacts.service";

/** Fields every contact has; they are not stored in `attributes` under that key (except email). */
const BUILT_IN_FIELDS = ["name", "phone", "email"];
/** Names that mean something else in a text, or are filled in by a running flow. */
const RESERVED_KEYS = new Set([
  "phone", "tags", "id", "external_id", "contact", "attributes", "deal",
  "last_message", "ai_response", "detected_intent", "detected_sentiment",
]);
/** What `{{...}}` can read (utils/interpolate.ts). */
const USABLE_KEY = /^\w{1,100}$/;
const NEW_KEY = /^[a-z][a-z0-9_]{0,49}$/;
const LABEL_MAX = 100;
const DEFAULT_MAX = 200;
const MAX_FIELDS = 200;
export const COVERAGE_MAX_KEYS = 20;

export interface ContactField {
  /** Null while nobody gave the field a label or default. */
  id: string | null;
  key: string;
  label: string;
  defaultValue: string | null;
  builtIn: boolean;
}

interface ContactFieldRow {
  id: string;
  key: string;
  label: string;
  default_value: string | null;
}

const toField = (row: ContactFieldRow): ContactField => ({
  id: row.id,
  key: row.key,
  label: row.label,
  defaultValue: row.default_value,
  builtIn: BUILT_IN_FIELDS.includes(row.key),
});

/** Every field a template value can use: built-in, found on contacts, or created here. */
export async function listContactFields(tenantId: string): Promise<ContactField[]> {
  const [rows, keys] = await Promise.all([
    query<ContactFieldRow>("SELECT id, key, label, default_value FROM contact_fields WHERE tenant_id = $1", [tenantId]),
    listTenantAttributeKeys(tenantId),
  ]);
  const saved = new Map(rows.map((row) => [row.key, toField(row)]));
  const found = [...keys.filter((key) => USABLE_KEY.test(key)), ...saved.keys()].sort();
  return [...new Set([...BUILT_IN_FIELDS, ...found])].map(
    (key) => saved.get(key) ?? { id: null, key, label: key, defaultValue: null, builtIn: BUILT_IN_FIELDS.includes(key) }
  );
}

/** The default of every field that has one, by key. */
export async function getFieldDefaults(tenantId: string): Promise<Map<string, string>> {
  const rows = await query<{ key: string; default_value: string }>(
    "SELECT key, default_value FROM contact_fields WHERE tenant_id = $1 AND default_value IS NOT NULL",
    [tenantId]
  );
  return new Map(rows.map((row) => [row.key, row.default_value]));
}

function parseLabel(value: unknown): string {
  const label = typeof value === "string" ? value.trim() : "";
  if (!label || label.length > LABEL_MAX) throw httpError(400, `The name must have 1 to ${LABEL_MAX} characters`);
  return label;
}

/** Null or blank means no default. */
function parseDefault(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  // Line breaks and braces: WhatsApp refuses the first in a template value, and the second would end the {{...}}.
  if (typeof value !== "string" || value.length > DEFAULT_MAX || /[{}\r\n\t]/.test(value)) {
    throw httpError(400, `The default must be one line of at most ${DEFAULT_MAX} characters, without { or }`);
  }
  return value.trim() || null;
}

async function isUsedByContacts(tenantId: string, key: string): Promise<boolean> {
  if (BUILT_IN_FIELDS.includes(key)) return true;
  const row = await queryOne("SELECT 1 FROM contacts WHERE tenant_id = $1 AND attributes ? $2 LIMIT 1", [tenantId, key]);
  return row !== null;
}

const defaultRequired = () =>
  httpError(400, "No contact has this field yet, so it needs a default value", { code: "DEFAULT_REQUIRED" });

export async function createContactField(
  tenantId: string,
  input: { key: unknown; label?: unknown; defaultValue?: unknown }
): Promise<ContactField> {
  const { key } = input;
  if (typeof key !== "string" || !USABLE_KEY.test(key)) {
    throw httpError(400, "Use only small letters, numbers and _ for the field, starting with a letter");
  }
  if (RESERVED_KEYS.has(key)) throw httpError(400, `"${key}" is a reserved name. Choose another one.`);
  const label = parseLabel(input.label ?? key);
  const defaultValue = parseDefault(input.defaultValue);
  if (!(await isUsedByContacts(tenantId, key))) {
    if (!NEW_KEY.test(key)) {
      throw httpError(400, "Use only small letters, numbers and _ for the field, starting with a letter");
    }
    if (!defaultValue) throw defaultRequired();
  }

  const [{ count }] = await query<{ count: number }>(
    "SELECT COUNT(*)::int AS count FROM contact_fields WHERE tenant_id = $1",
    [tenantId]
  );
  if (count >= MAX_FIELDS) throw httpError(409, `A workspace can have at most ${MAX_FIELDS} fields`);

  const row = await queryOne<ContactFieldRow>(
    `INSERT INTO contact_fields (tenant_id, key, label, default_value) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, key) DO NOTHING RETURNING id, key, label, default_value`,
    [tenantId, key, label, defaultValue]
  );
  if (!row) throw httpError(409, `The field "${key}" already exists`, { code: "FIELD_EXISTS" });
  return toField(row);
}

export async function getContactField(tenantId: string, id: string): Promise<ContactField> {
  const row = await queryOne<ContactFieldRow>(
    "SELECT id, key, label, default_value FROM contact_fields WHERE id = $1 AND tenant_id = $2",
    [id, tenantId]
  );
  if (!row) throw httpError(404, "Field not found");
  return toField(row);
}

/** Changes the label, the default or both; `defaultValue: null` removes the default. */
export async function updateContactField(
  tenantId: string,
  id: string,
  input: { label?: unknown; defaultValue?: unknown }
): Promise<ContactField> {
  const current = await getContactField(tenantId, id);
  const label = input.label === undefined ? current.label : parseLabel(input.label);
  const defaultValue = input.defaultValue === undefined ? current.defaultValue : parseDefault(input.defaultValue);
  if (!defaultValue && !(await isUsedByContacts(tenantId, current.key))) throw defaultRequired();

  const row = await queryOne<ContactFieldRow>(
    `UPDATE contact_fields SET label = $3, default_value = $4, updated_at = now()
     WHERE id = $1 AND tenant_id = $2 RETURNING id, key, label, default_value`,
    [id, tenantId, label, defaultValue]
  );
  if (!row) throw httpError(404, "Field not found");
  return toField(row);
}

/** Removes the label and default. Values on contacts stay. */
export async function deleteContactField(tenantId: string, id: string): Promise<void> {
  const row = await queryOne("DELETE FROM contact_fields WHERE id = $1 AND tenant_id = $2 RETURNING id", [id, tenantId]);
  if (!row) throw httpError(404, "Field not found");
}

export interface FieldCoverage {
  /** Contacts of the channel that can be messaged (not opted out). */
  total: number;
  /** How many of them have a value, by field key. */
  withValue: Record<string, number>;
}

const FIELD_COLUMNS: Record<string, string> = { name: "name", phone: "external_id" };

export function parseCoverageKeys(value: unknown): string[] {
  const keys = typeof value === "string" ? [...new Set(value.split(",").map((key) => key.trim()).filter(Boolean))] : [];
  if (keys.length === 0 || keys.length > COVERAGE_MAX_KEYS || !keys.every((key) => USABLE_KEY.test(key))) {
    throw httpError(400, `keys must list 1 to ${COVERAGE_MAX_KEYS} fields, separated by commas`);
  }
  return keys;
}

export function parseFieldKey(value: unknown): string {
  if (typeof value !== "string" || !USABLE_KEY.test(value)) throw httpError(400, "key must be the name of a field");
  return value;
}

export async function getFieldCoverage(tenantId: string, channelId: string, keys: string[]): Promise<FieldCoverage> {
  const channel = await queryOne("SELECT 1 FROM channels WHERE id = $1 AND tenant_id = $2", [channelId, tenantId]);
  if (!channel) throw httpError(404, "Channel not found");

  const params: unknown[] = [tenantId, channelId];
  const counts = keys.map((key, i) => {
    const value = FIELD_COLUMNS[key] ?? `attributes->>$${params.push(key)}`;
    return `COUNT(*) FILTER (WHERE btrim(COALESCE(${value}, '')) <> '')::int AS "f${i}"`;
  });
  const [row] = await query<Record<string, number>>(
    `SELECT COUNT(*)::int AS total, ${counts.join(", ")} FROM contacts
     WHERE tenant_id = $1 AND channel_id = $2 AND opt_in_status <> 'opted_out'`,
    params
  );
  return { total: row.total, withValue: Object.fromEntries(keys.map((key, i) => [key, row[`f${i}`]])) };
}
