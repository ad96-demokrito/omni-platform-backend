import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getMongoDb } from "../src/db/mongo";
import { query } from "../src/db/pool";
import { countMonthlyAiQueries, countMonthlyMessages } from "../src/modules/billing/plan-limits.service";
import { deleteChannel } from "../src/modules/channels/channels.service";
import { processErasureQueue } from "../src/modules/erasure/erasure.service";
import { removeContactsFromIndex, removeConversationMessagesFromIndex } from "../src/modules/search/search.service";
import { queueDeletedChatLeftovers } from "../src/scripts/queue-deleted-chat-leftovers";
import { createCustomer, logWebhook, messageCount, type Customer } from "./support/customer";
import { createUser, createWorkspace, startApi, tokenFor, type TestApi } from "./support/fixtures";
import { files, indexed, putFile, refuseFiles, startStores, stopStores } from "./support/stores";

let api: TestApi;
beforeAll(async () => {
  await startStores();
  api = await startApi();
});
beforeEach(() => {
  refuseFiles(() => false);
  vi.mocked(removeContactsFromIndex).mockClear();
  vi.mocked(removeConversationMessagesFromIndex).mockClear();
});
afterAll(async () => {
  await api.close();
  stopStores();
});

const queued = (tenantId: string) =>
  query<{ kind: string; entity_id: string; attempts: number; minutes: number }>(
    `SELECT kind, entity_id, attempts, round(extract(epoch FROM next_attempt_at - now()) / 60)::int AS minutes
       FROM erasure_queue WHERE tenant_id = $1 ORDER BY kind, entity_id`,
    [tenantId]
  );
/** Runs the clean-up as if the waiting time of this workspace's jobs were over. */
async function cleanUp(tenantId: string): Promise<void> {
  await query("UPDATE erasure_queue SET next_attempt_at = now() WHERE tenant_id = $1", [tenantId]);
  await processErasureQueue();
}
const remove = ({ workspace, contact }: Customer, auth = workspace.auth) =>
  api.request("DELETE", `/api/contacts/${contact.id}`, { auth });
const fileOf = ({ workspace, conversationId }: Customer) => `${workspace.tenantId}/${conversationId}/photo.png`;

async function expectErased(customer: Customer): Promise<void> {
  const { tenantId } = customer.workspace;
  expect(await messageCount(customer.conversationId)).toBe(0);
  expect(files.has(fileOf(customer))).toBe(false);
  expect(await query("SELECT 1 FROM webhook_delivery_logs WHERE payload->>'conversation_id' = $1", [customer.conversationId])).toEqual([]);
  expect(removeConversationMessagesFromIndex).toHaveBeenCalledWith(tenantId, expect.arrayContaining([customer.conversationId]));
  expect(removeContactsFromIndex).toHaveBeenCalledWith(expect.arrayContaining([customer.contact.id]));
}

async function createFullCustomer(workspace?: Customer["workspace"]): Promise<Customer> {
  const customer = await createCustomer(api, workspace);
  await putFile(fileOf(customer));
  await logWebhook(customer.workspace.tenantId, customer.conversationId);
  return customer;
}

describe("deleting a contact", () => {
  it("also removes messages, files, search entries and webhook logs, and nothing of other contacts", async () => {
    const customer = await createFullCustomer();
    const other = await createFullCustomer(customer.workspace);
    const { tenantId } = customer.workspace;

    expect((await remove(customer)).status).toBe(200);
    await processErasureQueue();
    expect(await messageCount(customer.conversationId), "waits for messages on their way").toBe(1);

    await cleanUp(tenantId);
    await expectErased(customer);
    expect(await queued(tenantId)).toEqual([]);
    expect(await messageCount(other.conversationId)).toBe(1);
    expect(files.has(fileOf(other))).toBe(true);
    expect(await query("SELECT prompt FROM ai_logs WHERE conversation_id = $1", [other.conversationId])).toEqual([{ prompt: "My address" }]);
  });

  it("does not lower the usage of the plan, and keeps no text or number", async () => {
    const customer = await createFullCustomer();
    const { tenantId } = customer.workspace;
    await remove(customer);
    await cleanUp(tenantId);

    expect(await countMonthlyMessages(tenantId)).toBe(1);
    expect(await countMonthlyAiQueries(tenantId)).toBe(1);
    const [message] = await (await getMongoDb()).collection("messages").find({ tenantId }).project({ _id: 0 }).toArray();
    expect(Object.keys(message).sort()).toEqual(["conversationId", "direction", "erasedAt", "id", "sentAt", "tenantId", "type"]);
    expect(await query("SELECT prompt, response, retrieved_chunks, tokens_used FROM ai_logs WHERE tenant_id = $1", [tenantId])).toEqual([
      { prompt: null, response: null, retrieved_chunks: [], tokens_used: 7 },
    ]);
  });

  it("covers deleting many contacts at once, over several batches", async () => {
    const first = await createFullCustomer();
    const second = await createFullCustomer(first.workspace);
    const { tenantId, channelId } = first.workspace;
    await query(
      "INSERT INTO contacts (tenant_id, channel_id, external_id) SELECT $1, $2, 'bulk-' || n FROM generate_series(1, 120) n",
      [tenantId, channelId]
    );
    const { body } = await api.request("POST", "/api/contacts/bulk-delete", { auth: first.workspace.auth, body: { filter: { allowAll: true } } });
    expect(body.deletedCount).toBe(122);
    await cleanUp(tenantId);
    await expectErased(first);
    await expectErased(second);
    expect(await queued(tenantId)).toEqual([]);
  });

  it("stays queued while a store is down, and waits longer each time", async () => {
    const broken = await createFullCustomer();
    const healthy = await createFullCustomer(broken.workspace);
    const { tenantId } = broken.workspace;
    await remove(broken);
    await remove(healthy);
    refuseFiles((key) => key.includes(broken.conversationId));
    await cleanUp(tenantId);
    await expectErased(healthy);
    expect(await queued(tenantId)).toMatchObject([{ kind: "conversation", entity_id: broken.conversationId, attempts: 1, minutes: 1 }]);
    await cleanUp(tenantId);
    expect(await queued(tenantId)).toMatchObject([{ attempts: 2, minutes: 2 }]);
    await query("UPDATE erasure_queue SET attempts = 500 WHERE tenant_id = $1", [tenantId]);
    await cleanUp(tenantId);
    expect(await queued(tenantId)).toMatchObject([{ attempts: 501, minutes: 60 }]);

    refuseFiles(() => false);
    await cleanUp(tenantId);
    await expectErased(broken);
    expect(await queued(tenantId)).toEqual([]);
  });

  it("is refused for viewers and other workspaces, and then queues nothing", async () => {
    const customer = await createFullCustomer();
    const { tenantId } = customer.workspace;
    const viewer = tokenFor(tenantId, await createUser(tenantId, "viewer"), "viewer");
    expect((await remove(customer, viewer)).status).toBe(403);
    expect((await remove(customer, (await createWorkspace()).auth)).status).toBe(404);
    expect(await queued(tenantId)).toEqual([]);
  });
});

describe("other ways a chat is deleted", () => {
  it("covers a channel that is removed completely", async () => {
    const customer = await createFullCustomer();
    const { tenantId, channelId } = customer.workspace;
    await query("UPDATE channels SET type = 'webchat' WHERE id = $1", [channelId]);
    expect(await deleteChannel(tenantId, channelId)).toBe(true);
    await cleanUp(tenantId);
    await expectErased(customer);
  });

  it("covers a deleted workspace", async () => {
    const customer = await createFullCustomer();
    const { tenantId } = customer.workspace;
    await query("DELETE FROM contacts WHERE tenant_id = $1", [tenantId]);
    await query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await cleanUp(tenantId);
    expect(await messageCount(customer.conversationId)).toBe(0);
    expect(files.has(fileOf(customer))).toBe(false);
  });

  it("never touches a chat that still exists", async () => {
    const customer = await createFullCustomer();
    const { tenantId } = customer.workspace;
    await query("INSERT INTO erasure_queue (kind, entity_id, tenant_id) VALUES ('conversation', $1, $2)", [customer.conversationId, tenantId]);
    await cleanUp(tenantId);
    expect(await messageCount(customer.conversationId)).toBe(1);
    expect(files.has(fileOf(customer))).toBe(true);
  });
});

describe("what earlier deletions left behind", () => {
  /** A chat that was deleted before the triggers existed. */
  async function deletedLongAgo(workspace?: Customer["workspace"]): Promise<Customer> {
    const customer = await createFullCustomer(workspace);
    const { tenantId } = customer.workspace;
    await query("DELETE FROM contacts WHERE id = $1", [customer.contact.id]);
    await query("DELETE FROM erasure_queue WHERE tenant_id = $1", [tenantId]);
    return customer;
  }

  it("is only counted without --apply, and removed with it", async () => {
    const gone = await deletedLongAgo();
    const kept = await createFullCustomer(gone.workspace);
    const { tenantId } = gone.workspace;
    await putFile(`${tenantId}/templates/header.png`);
    indexed.messages = [gone, kept].map(({ conversationId }) => ({ _id: randomUUID(), _source: { tenantId, conversationId } }));
    indexed.contacts = [gone, kept].map(({ contact }) => ({ _id: contact.id, _source: { tenantId } }));
    for (const { contact } of [gone, kept]) {
      await query(
        "INSERT INTO audit_logs (tenant_id, action, resource_type, resource_id, details) VALUES ($1, 'compliance.delete', 'contact', $2, $3)",
        [tenantId, contact.id, JSON.stringify({ contactIdentifier: contact.phone, deletedMessages: 1 })]
      );
    }
    await query("INSERT INTO ai_logs (tenant_id, feature, prompt) VALUES ($1, 'rag_query', 'Old question')", [tenantId]);

    const expected = {
      chats: 1,
      contacts: 1,
      found: { messages: 1, files: 1, search: 2, webhookLogs: 1 },
      ofUnknownWorkspaces: 0,
      auditEntriesWithNames: 1,
      aiLogsWithoutChat: 1,
    };
    expect(await queueDeletedChatLeftovers({ tenantId })).toEqual(expected);
    expect(await queued(tenantId)).toEqual([]);

    expect(await queueDeletedChatLeftovers({ tenantId, apply: true })).toEqual(expected);
    expect(await queued(tenantId)).toHaveLength(2);
    await cleanUp(tenantId);
    await expectErased(gone);
    expect(await messageCount(kept.conversationId)).toBe(1);
    expect(files.has(fileOf(kept))).toBe(true);
    expect(files.has(`${tenantId}/templates/header.png`)).toBe(true);
    const audit = await query<{ resource_id: string; details: object }>("SELECT resource_id, details FROM audit_logs WHERE tenant_id = $1", [tenantId]);
    expect(audit.find((entry) => entry.resource_id === gone.contact.id)!.details).toEqual({ deletedMessages: 1 });
    expect(audit.find((entry) => entry.resource_id === kept.contact.id)!.details).toHaveProperty("contactIdentifier");
    const aiTexts = () => query("SELECT prompt FROM ai_logs WHERE tenant_id = $1 AND prompt IS NOT NULL ORDER BY prompt", [tenantId]);
    expect(await aiTexts()).toEqual([{ prompt: "My address" }, { prompt: "Old question" }]);

    indexed.messages = [];
    indexed.contacts = [];
    await queueDeletedChatLeftovers({ tenantId, apply: true, clearAiLogs: true });
    expect(await aiTexts()).toEqual([{ prompt: "My address" }]);
    expect(await queueDeletedChatLeftovers({ tenantId })).toMatchObject({ chats: 0, contacts: 0, auditEntriesWithNames: 0, aiLogsWithoutChat: 0 });
  });

  it("counts data of a workspace this database does not know, but never queues it", async () => {
    const tenantId = randomUUID();
    const conversationId = randomUUID();
    await (await getMongoDb()).collection("messages").insertOne({ id: randomUUID(), tenantId, conversationId, content: { text: "x" } });
    expect((await queueDeletedChatLeftovers()).ofUnknownWorkspaces).toBeGreaterThan(0);
    await expect(queueDeletedChatLeftovers({ tenantId, apply: true })).rejects.toThrow("no workspace");
    expect(await queued(tenantId)).toEqual([]);
  });

  it("queues nothing when a store cannot be read", async () => {
    const gone = await deletedLongAgo();
    const { tenantId } = gone.workspace;
    refuseFiles(() => true);
    await expect(queueDeletedChatLeftovers({ tenantId, apply: true })).rejects.toThrow();
    expect(await queued(tenantId)).toEqual([]);
  });
});

it("migration 036 can run twice and keeps the waiting work", async () => {
  const customer = await createFullCustomer();
  await remove(customer);
  await query(readFileSync(join(__dirname, "../migrations/036_erasure_queue.sql"), "utf8"));
  expect(await queued(customer.workspace.tenantId)).toHaveLength(2);
});
