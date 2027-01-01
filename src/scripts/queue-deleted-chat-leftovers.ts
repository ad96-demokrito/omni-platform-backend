// pool is imported first on purpose: it loads .env before the Mongo/Elasticsearch modules read it.
import { pool, query } from "../db/pool";
import { closeMongo, getMongoDb } from "../db/mongo";
import { CONTACTS_INDEX, getElasticsearchClient, MESSAGES_INDEX } from "../db/elasticsearch";
import { listMediaFolders } from "../db/object-storage";
import { isUuid } from "../utils/http-error";

/**
 * One-off: finds what contacts and chats deleted before migration 036 left behind (messages, files, search entries,
 * webhook logs) and queues it for the background clean-up, which the running backend does within minutes.
 *
 * A leftover is data of a chat or contact that is not in Postgres any more. Data of a workspace this database does not
 * know is counted but never touched: it may belong to another installation that shares the store.
 *
 *   npm run repair:deleted-chats                          # dry run, changes nothing
 *   npm run repair:deleted-chats -- --apply               # queue it for deletion, cannot be undone
 *   npm run repair:deleted-chats -- --tenant <tenantId>   # one workspace
 *   npm run repair:deleted-chats -- --apply --ai-logs     # also empty AI logs without a chat, see below
 *
 * In production use the compiled script: node dist/scripts/queue-deleted-chat-leftovers.js
 * Do NOT use --apply after Postgres was restored from an older backup: newer chats would look deleted.
 *
 * AI logs of deleted chats cannot be told apart from playground questions, both have no chat. --ai-logs empties the texts
 * of both; the entries stay, because they are counted for the plan.
 *
 * Output is counts only. If one store cannot be read, nothing is queued.
 */
export interface LeftoverReport {
  /** Deleted chats and contacts that still have data somewhere, and how many of them each store holds. */
  chats: number;
  contacts: number;
  found: { messages: number; files: number; search: number; webhookLogs: number };
  /** Chats and contacts of workspaces that are not in this database. Never touched. */
  ofUnknownWorkspaces: number;
  auditEntriesWithNames: number;
  aiLogsWithoutChat: number;
}

type Kind = "conversation" | "contact";

const LOOKUP_BATCH = 1000;
const TABLE_OF: Record<Kind, string> = { conversation: "conversations", contact: "contacts" };
const NAMES_IN_AUDIT = "ARRAY['contactName', 'externalId', 'contactIdentifier']";
/** Audit entries of contacts that are gone, written by versions that still noted the name or number. */
const AUDIT_FILTER = `a.resource_type = 'contact' AND a.details ?| ${NAMES_IN_AUDIT}
  AND ($1::uuid IS NULL OR a.tenant_id = $1)
  AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id::text = a.resource_id)`;
const AI_LOG_FILTER = `conversation_id IS NULL AND (prompt IS NOT NULL OR response IS NOT NULL)
  AND ($1::uuid IS NULL OR tenant_id = $1)`;

/** Collects ids as they are read and keeps those that Postgres does not know any more. */
class LeftoverFinder {
  readonly missing = { conversation: new Map<string, string>(), contact: new Map<string, string>() };
  readonly unknownWorkspace = new Set<string>();

  constructor(
    private readonly workspaces: Set<string>,
    private readonly onlyTenantId: string | null
  ) {}

  /** Returns how many different ids of this source are leftovers. */
  async check(kind: Kind, source: AsyncIterable<{ tenantId: unknown; id: unknown }>): Promise<number> {
    const leftovers = new Set<string>();
    let waiting = new Map<string, string>();
    const lookUp = async () => {
      const ids = [...waiting.keys()];
      const rows = await query<{ id: string }>(`SELECT id FROM ${TABLE_OF[kind]} WHERE id = ANY($1::uuid[])`, [ids]);
      const existing = new Set(rows.map((row) => row.id));
      for (const [id, tenantId] of waiting) {
        if (existing.has(id)) continue;
        leftovers.add(id);
        this.missing[kind].set(id, tenantId);
      }
      waiting = new Map();
    };
    for await (const { tenantId, id } of source) {
      if (!isUuid(id) || !isUuid(tenantId)) continue;
      if (this.onlyTenantId && tenantId !== this.onlyTenantId) continue;
      if (!this.workspaces.has(tenantId)) {
        this.unknownWorkspace.add(id);
        continue;
      }
      waiting.set(id.toLowerCase(), tenantId);
      if (waiting.size >= LOOKUP_BATCH) await lookUp();
    }
    if (waiting.size > 0) await lookUp();
    return leftovers.size;
  }
}

async function* chatsWithMessages(tenantId: string | null) {
  const mongo = await getMongoDb();
  const cursor = mongo.collection("messages").aggregate<{ _id: { tenantId: string; id: string } }>(
    [
      { $match: { erasedAt: { $exists: false }, ...(tenantId ? { tenantId } : {}) } },
      { $group: { _id: { tenantId: "$tenantId", id: "$conversationId" } } },
    ],
    { allowDiskUse: true }
  );
  for await (const { _id } of cursor) yield _id;
}

async function* chatsWithFiles(workspaces: Iterable<string>) {
  for (const tenantId of workspaces) {
    for (const parent of [`${tenantId}/`, `webchat/${tenantId}/`]) {
      // Other folders, such as "templates", are not chats: their names are not ids.
      for (const id of await listMediaFolders(parent)) yield { tenantId, id };
    }
  }
}

async function* chatsInWebhookLogs(tenantId: string | null) {
  yield* await query<{ tenantId: string; id: string }>(
    `SELECT DISTINCT tenant_id AS "tenantId", payload->>'conversation_id' AS id
       FROM webhook_delivery_logs
      WHERE payload->>'conversation_id' IS NOT NULL AND ($1::uuid IS NULL OR tenant_id = $1)`,
    [tenantId]
  );
}

async function* inSearch(kind: Kind, tenantId: string | null) {
  const es = getElasticsearchClient();
  const index = kind === "contact" ? CONTACTS_INDEX : MESSAGES_INDEX;
  if (!(await es.indices.exists({ index }))) return;
  const pages = es.helpers.scrollSearch<{ tenantId?: string; conversationId?: string }>({
    index,
    size: LOOKUP_BATCH,
    _source: ["tenantId", "conversationId"],
    query: tenantId ? { term: { tenantId } } : { match_all: {} },
  });
  for await (const page of pages) {
    for (const hit of page.body.hits.hits) {
      yield { tenantId: hit._source?.tenantId, id: kind === "contact" ? hit._id : hit._source?.conversationId };
    }
  }
}

const countRows = async (from: string, tenantId: string | null): Promise<number> =>
  Number((await query<{ count: string }>(`SELECT count(*) AS count FROM ${from}`, [tenantId]))[0].count);

export async function queueDeletedChatLeftovers(
  options: { apply?: boolean; tenantId?: string | null; clearAiLogs?: boolean } = {}
): Promise<LeftoverReport> {
  const tenantId = options.tenantId ?? null;
  const workspaces = new Set((await query<{ id: string }>("SELECT id FROM tenants")).map((row) => row.id));
  if (tenantId && !workspaces.has(tenantId)) throw new Error("There is no workspace with this id");

  const finder = new LeftoverFinder(workspaces, tenantId);
  const messages = await finder.check("conversation", chatsWithMessages(tenantId));
  const files = await finder.check("conversation", chatsWithFiles(tenantId ? [tenantId] : workspaces));
  const webhookLogs = await finder.check("conversation", chatsInWebhookLogs(tenantId));
  let search = 0;
  if (process.env.ELASTICSEARCH_URL) {
    search = await finder.check("conversation", inSearch("conversation", tenantId));
    search += await finder.check("contact", inSearch("contact", tenantId));
  }

  const report: LeftoverReport = {
    chats: finder.missing.conversation.size,
    contacts: finder.missing.contact.size,
    found: { messages, files, search, webhookLogs },
    ofUnknownWorkspaces: finder.unknownWorkspace.size,
    auditEntriesWithNames: await countRows(`audit_logs a WHERE ${AUDIT_FILTER}`, tenantId),
    aiLogsWithoutChat: await countRows(`ai_logs WHERE ${AI_LOG_FILTER}`, tenantId),
  };
  if (!options.apply) return report;

  for (const kind of ["conversation", "contact"] as const) {
    const leftovers = [...finder.missing[kind]];
    for (let start = 0; start < leftovers.length; start += LOOKUP_BATCH) {
      const part = leftovers.slice(start, start + LOOKUP_BATCH);
      await query(
        `INSERT INTO erasure_queue (kind, entity_id, tenant_id)
         SELECT $1, * FROM unnest($2::uuid[], $3::uuid[]) ON CONFLICT DO NOTHING`,
        [kind, part.map(([id]) => id), part.map(([, ofTenant]) => ofTenant)]
      );
    }
  }
  await query(`UPDATE audit_logs a SET details = details - ${NAMES_IN_AUDIT} WHERE ${AUDIT_FILTER}`, [tenantId]);
  if (options.clearAiLogs) {
    await query(
      `UPDATE ai_logs SET prompt = NULL, response = NULL, retrieved_chunks = '[]', sentiment = NULL, intent = NULL
        WHERE ${AI_LOG_FILTER}`,
      [tenantId]
    );
  }
  return report;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const clearAiLogs = process.argv.includes("--ai-logs");
  const tenantFlag = process.argv.indexOf("--tenant");
  const tenantId = tenantFlag >= 0 ? process.argv[tenantFlag + 1] : null;
  // Without this, a forgotten id would mean every workspace.
  if (tenantFlag >= 0 && !isUuid(tenantId)) throw new Error("--tenant needs the id of a workspace");

  const report = await queueDeletedChatLeftovers({ apply, tenantId, clearAiLogs });
  console.log(apply ? "QUEUED, the running backend removes it within minutes" : "DRY RUN (nothing was changed; add --apply)");
  console.log(`  deleted chats with data left: ${report.chats}`);
  console.log(`    with messages: ${report.found.messages}, with files: ${report.found.files}, in webhook logs: ${report.found.webhookLogs}`);
  console.log(`  deleted contacts left in search: ${report.contacts}`);
  console.log(`  chats and contacts found in search: ${report.found.search}`);
  console.log(`  audit entries with a name or number of a deleted contact: ${report.auditEntriesWithNames}`);
  console.log(`  AI logs without a chat (only with --ai-logs, includes playground questions): ${report.aiLogsWithoutChat}`);
  console.log(`  of workspaces not in this database, never touched: ${report.ofUnknownWorkspaces}`);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error("Failed (can be repeated):", err);
      process.exitCode = 1;
    })
    .finally(() => Promise.all([pool.end(), closeMongo()]));
}
