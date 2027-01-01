import { getMongoDb } from "../../db/mongo";
import { deleteMediaFolder } from "../../db/object-storage";
import { query } from "../../db/pool";
import { logger } from "../../utils/logger";
import { removeContactsFromIndex, removeConversationMessagesFromIndex } from "../search/search.service";

const log = logger.child({ module: "erasure" });

const STATUS_EVENT_BATCH = 1000;
const QUEUE_BATCH = 50;
const FILE_CONCURRENCY = 5;
/** How long a batch belongs to the process that took it; after a crash another one picks it up. */
const LEASE_MINUTES = 15;
const MAX_RETRY_MINUTES = 60;

type ErasureKind = "conversation" | "contact";

interface ErasureJob {
  kind: ErasureKind;
  entity_id: string;
  tenant_id: string;
}

/** Files that staff, customers and webchat visitors sent in this chat, also uploads that were never sent. */
export async function deleteChatFiles(tenantId: string, conversationId: string): Promise<number> {
  return (
    (await deleteMediaFolder(`${tenantId}/${conversationId}/`)) +
    (await deleteMediaFolder(`webchat/${tenantId}/${conversationId}/`))
  );
}

/** Does nothing where search is not set up: then nothing was indexed. */
export async function removeFromSearch(
  tenantId: string,
  ids: { conversationIds?: string[]; contactIds?: string[] }
): Promise<void> {
  if (!process.env.ELASTICSEARCH_URL) return;
  await removeConversationMessagesFromIndex(tenantId, ids.conversationIds ?? []);
  await removeContactsFromIndex(ids.contactIds ?? []);
}

/**
 * Empties the messages of these chats and returns how many. An empty record with the direction and time stays, because
 * messages are counted for the plan's monthly limit and for statistics: deleting chats must not lower the usage.
 * Delivery records go completely; a WhatsApp message id contains the phone number.
 */
export async function eraseChatMessages(tenantId: string, conversationIds: string[]): Promise<number> {
  if (conversationIds.length === 0) return 0;
  const mongo = await getMongoDb();
  const messages = mongo.collection("messages");
  const ofTheseChats = { tenantId, conversationId: { $in: conversationIds }, erasedAt: { $exists: false } };
  const found = await messages.find(ofTheseChats).project<{ id: string }>({ _id: 0, id: 1 }).toArray();

  let erasedCount = 0;
  for (let start = 0; start < found.length; start += STATUS_EVENT_BATCH) {
    const messageIds = found.slice(start, start + STATUS_EVENT_BATCH).map((message) => message.id);
    await mongo.collection("message_status_events").deleteMany({ tenantId, messageId: { $in: messageIds } });
    // Names what stays, so that a field added later is erased too.
    const { modifiedCount } = await messages.updateMany({ ...ofTheseChats, id: { $in: messageIds } }, [
      { $project: { id: 1, tenantId: 1, conversationId: 1, direction: 1, type: 1, sentAt: 1, latestStatus: 1 } },
      { $set: { erasedAt: "$$NOW" } },
    ]);
    erasedCount += modifiedCount;
  }
  return erasedCount;
}

/** The logs of outgoing webhooks hold whole messages. */
async function deleteWebhookLogs(tenantId: string, conversationIds: string[]): Promise<void> {
  await query(
    "DELETE FROM webhook_delivery_logs WHERE tenant_id = $1 AND payload->>'conversation_id' = ANY($2::text[])",
    [tenantId, conversationIds]
  );
}

/** Takes the next due jobs. Works across tenants: it only runs in the background and every job carries its tenant. */
async function claimJobs(): Promise<ErasureJob[]> {
  return query<ErasureJob>(
    `UPDATE erasure_queue q
        SET attempts = attempts + 1, next_attempt_at = now() + make_interval(mins => $2::int)
      WHERE (q.kind, q.entity_id) IN (
              SELECT kind, entity_id FROM erasure_queue
               WHERE next_attempt_at <= now()
                 AND NOT EXISTS (SELECT 1 FROM conversations c WHERE kind = 'conversation' AND c.id = entity_id)
                 AND NOT EXISTS (SELECT 1 FROM contacts ct WHERE kind = 'contact' AND ct.id = entity_id)
               ORDER BY next_attempt_at
               LIMIT $1
               FOR UPDATE SKIP LOCKED)
      RETURNING kind, entity_id, tenant_id`,
    [QUEUE_BATCH, LEASE_MINUTES]
  );
}

async function finishJobs(tenantId: string, kind: ErasureKind, ids: string[]): Promise<void> {
  await query("DELETE FROM erasure_queue WHERE tenant_id = $1 AND kind = $2 AND entity_id = ANY($3::uuid[])", [tenantId, kind, ids]);
}

/** Waits 1, 2, 4 ... minutes, at most an hour. Never gives up: the data was promised to be gone. */
async function retryLater(tenantId: string, kind: ErasureKind, ids: string[], err: unknown): Promise<void> {
  log.error(`could not clean up after ${ids.length} deleted ${kind}(s), will try again`, { tenantId }, err);
  await query(
    `UPDATE erasure_queue
        SET next_attempt_at = now() + make_interval(mins => LEAST($4::int, power(2, LEAST(attempts, 10) - 1)::int))
      WHERE tenant_id = $1 AND kind = $2 AND entity_id = ANY($3::uuid[])`,
    [tenantId, kind, ids, MAX_RETRY_MINUTES]
  );
}

async function eraseConversations(tenantId: string, conversationIds: string[]): Promise<void> {
  // File by chat, so that one file that cannot be removed does not hold back the other chats.
  const withoutFiles: string[] = [];
  for (let start = 0; start < conversationIds.length; start += FILE_CONCURRENCY) {
    await Promise.all(
      conversationIds.slice(start, start + FILE_CONCURRENCY).map(async (id) => {
        try {
          await deleteChatFiles(tenantId, id);
          withoutFiles.push(id);
        } catch (err) {
          await retryLater(tenantId, "conversation", [id], err);
        }
      })
    );
  }
  if (withoutFiles.length === 0) return;
  try {
    await removeFromSearch(tenantId, { conversationIds: withoutFiles });
    await eraseChatMessages(tenantId, withoutFiles);
    await deleteWebhookLogs(tenantId, withoutFiles);
    await finishJobs(tenantId, "conversation", withoutFiles);
  } catch (err) {
    await retryLater(tenantId, "conversation", withoutFiles, err);
  }
}

async function eraseContacts(tenantId: string, contactIds: string[]): Promise<void> {
  try {
    await removeFromSearch(tenantId, { contactIds });
    await finishJobs(tenantId, "contact", contactIds);
  } catch (err) {
    await retryLater(tenantId, "contact", contactIds, err);
  }
}

/** Removes what deleted contacts and chats left outside Postgres. Every step can be repeated. */
export async function processErasureQueue(): Promise<void> {
  let jobs: ErasureJob[];
  do {
    jobs = await claimJobs();
    for (const tenantId of new Set(jobs.map((job) => job.tenant_id))) {
      const idsOf = (kind: ErasureKind) =>
        jobs.filter((job) => job.tenant_id === tenantId && job.kind === kind).map((job) => job.entity_id);
      const conversationIds = idsOf("conversation");
      const contactIds = idsOf("contact");
      if (conversationIds.length > 0) await eraseConversations(tenantId, conversationIds);
      if (contactIds.length > 0) await eraseContacts(tenantId, contactIds);
    }
  } while (jobs.length === QUEUE_BATCH);
}
