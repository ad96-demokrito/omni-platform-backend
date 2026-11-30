import { pool, query, withTransaction } from "../db/pool";
import { getMongoDb } from "../db/mongo";
import { removeContactsFromIndex } from "../modules/search/search.service";

/**
 * One-off cleanup of the empty "Website Visitor" contacts and chats the webchat widget used to create for every page view
 * (plan/020). The widget no longer does that: it creates nothing until the visitor opens the chat.
 *
 * A contact is removed only when ALL of this is true:
 *   - it belongs to a webchat channel and is a visitor contact, older than --older-than-days (default 1);
 *   - none of its conversations ever had a message;
 *   - it has no lead data: no email, and no name other than the default "Website Visitor";
 *   - nothing else refers to it or to its conversations (deals, orders, flow runs, AI logs, ...). Every table with a foreign key
 *     to contacts or conversations is checked, so a table added later is covered too.
 * A visitor whose chat was removed starts a new one by themselves the next time they open the widget.
 *
 *   npm run repair:webchat-visitors                          # dry run, changes nothing
 *   npm run repair:webchat-visitors -- --apply               # delete
 *   npm run repair:webchat-visitors -- --apply --tenant <tenantId> --older-than-days 7
 *
 * In production use the compiled script: node dist/scripts/repair-empty-webchat-visitors.js --apply
 * Afterwards run `npm run reindex:search -- --apply` (the script also tries to drop the removed contacts from the index).
 * Output is counts only, never names or emails.
 */
export interface WebchatCleanupReport {
  /** Visitor contacts of webchat channels older than the cut-off. */
  candidates: number;
  /** Removed (or, in a dry run, would be). */
  removable: number;
  keptHasMessages: number;
  keptHasLeadData: number;
  keptReferenced: number;
}

interface ForeignKey {
  table_name: string;
  column_name: string;
}

const IDENTIFIER = /^[a-z0-9_]+$/;

/** Tables (other than the one we delete from) with a foreign key to `target`. */
async function referencingColumns(target: "contacts" | "conversations", skip: string[]): Promise<ForeignKey[]> {
  const rows = await query<ForeignKey>(
    `SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name
     FROM pg_constraint c
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.contype = 'f' AND c.confrelid = $1::regclass`,
    [target]
  );
  return rows.filter((r) => !skip.includes(r.table_name) && IDENTIFIER.test(r.table_name) && IDENTIFIER.test(r.column_name));
}

/** Which of `ids` appear in `table.column`. */
async function idsReferencedIn(fk: ForeignKey, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await query<{ id: string }>(
    `SELECT DISTINCT "${fk.column_name}"::text AS id FROM ${fk.table_name} WHERE "${fk.column_name}" = ANY($1::uuid[])`,
    [ids]
  );
  return new Set(rows.map((r) => r.id));
}

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

export async function removeEmptyWebchatVisitors(options: {
  apply: boolean;
  tenantId?: string | null;
  olderThanDays?: number;
}): Promise<WebchatCleanupReport> {
  const olderThanDays = Math.max(0, options.olderThanDays ?? 1);

  const candidates = await query<{ id: string; tenant_id: string; name: string | null; has_email: boolean }>(
    `SELECT ct.id, ct.tenant_id, ct.name,
            (COALESCE(ct.attributes->>'email', '') <> '') AS has_email
     FROM contacts ct
     JOIN channels ch ON ch.id = ct.channel_id AND ch.type = 'webchat'
     WHERE ct.attributes->>'isWebchatVisitor' = 'true'
       AND ct.created_at < now() - make_interval(days => $1::int)
       AND ($2::uuid IS NULL OR ct.tenant_id = $2)
     ORDER BY ct.created_at`,
    [olderThanDays, options.tenantId ?? null]
  );
  const report: WebchatCleanupReport = {
    candidates: candidates.length,
    removable: 0,
    keptHasMessages: 0,
    keptHasLeadData: 0,
    keptReferenced: 0,
  };
  if (candidates.length === 0) return report;

  // Visitors who left their name or email are leads, even without a message.
  const noLead = candidates.filter((c) => {
    const hasLead = c.has_email || (c.name !== null && c.name.trim() !== "" && c.name !== "Website Visitor");
    if (hasLead) report.keptHasLeadData += 1;
    return !hasLead;
  });

  const contactIds = noLead.map((c) => c.id);
  const conversations = contactIds.length
    ? await query<{ id: string; contact_id: string }>("SELECT id, contact_id FROM conversations WHERE contact_id = ANY($1::uuid[])", [contactIds])
    : [];
  const conversationIds = conversations.map((c) => c.id);

  // Messages live in MongoDB. If it cannot be asked, nothing is deleted: "no messages" must be a fact, not a guess.
  const withMessages = new Set<string>();
  const mongo = await getMongoDb();
  for (const part of chunk(conversationIds, 1000)) {
    const found = await mongo.collection("messages").distinct("conversationId", { conversationId: { $in: part } });
    for (const id of found) withMessages.add(String(id));
  }

  const contactsReferenced = new Set<string>();
  for (const fk of await referencingColumns("contacts", ["conversations"])) {
    for (const part of chunk(contactIds, 1000)) for (const id of await idsReferencedIn(fk, part)) contactsReferenced.add(id);
  }
  const conversationsReferenced = new Set<string>();
  for (const fk of await referencingColumns("conversations", [])) {
    for (const part of chunk(conversationIds, 1000)) for (const id of await idsReferencedIn(fk, part)) conversationsReferenced.add(id);
  }

  const convsByContact = new Map<string, string[]>();
  for (const conv of conversations) convsByContact.set(conv.contact_id, [...(convsByContact.get(conv.contact_id) ?? []), conv.id]);

  const removable: Array<{ id: string; tenantId: string }> = [];
  for (const contact of noLead) {
    const convs = convsByContact.get(contact.id) ?? [];
    if (convs.some((id) => withMessages.has(id))) {
      report.keptHasMessages += 1;
    } else if (contactsReferenced.has(contact.id) || convs.some((id) => conversationsReferenced.has(id))) {
      report.keptReferenced += 1;
    } else {
      removable.push({ id: contact.id, tenantId: contact.tenant_id });
    }
  }
  report.removable = removable.length;

  if (options.apply) {
    for (const part of chunk(removable, 200)) {
      const ids = part.map((c) => c.id);
      await withTransaction(async (client) => {
        await client.query("DELETE FROM conversations WHERE contact_id = ANY($1::uuid[])", [ids]);
        await client.query("DELETE FROM contacts WHERE id = ANY($1::uuid[])", [ids]);
      });
      await removeContactsFromIndex(ids).catch(() => {
        // The index is rebuilt by `npm run reindex:search -- --apply`; a search outage must not stop the cleanup.
      });
    }
  }
  return report;
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const olderThanDays = Number(argValue("--older-than-days") ?? 1);
  const report = await removeEmptyWebchatVisitors({
    apply,
    tenantId: argValue("--tenant") ?? null,
    olderThanDays: Number.isFinite(olderThanDays) ? olderThanDays : 1,
  });

  console.log(apply ? "APPLIED" : "DRY RUN (nothing was changed; add --apply to delete)");
  console.log(`  webchat visitor contacts older than the cut-off: ${report.candidates}`);
  console.log(`  ${apply ? "removed" : "would be removed"} (empty, no lead data, nothing refers to them): ${report.removable}`);
  console.log(`  kept, they have a name or email (a lead): ${report.keptHasLeadData}`);
  console.log(`  kept, a conversation has messages: ${report.keptHasMessages}`);
  console.log(`  kept, something else refers to them (deals, orders, flow runs, ...): ${report.keptReferenced}`);
  if (apply && report.removable > 0) console.log("Now run `npm run reindex:search -- --apply` so search is rebuilt.");
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error("Cleanup failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
