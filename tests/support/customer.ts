import { randomUUID } from "crypto";
import { expect, vi } from "vitest";
import { getMongoDb } from "../../src/db/mongo";
import { query, queryOne } from "../../src/db/pool";
import { createContact, createWorkspace, type TestApi, type TestContact, type Workspace } from "./fixtures";

export interface Customer {
  workspace: Workspace;
  contact: TestContact;
  conversationId: string;
}

/** Messages that still have their content. */
export const messageCount = async (conversationId: string) =>
  (await getMongoDb()).collection("messages").countDocuments({ conversationId, content: { $exists: true } });

/** A contact with one message, one deal, one order and one AI log. */
export async function createCustomer(api: TestApi, workspace?: Workspace): Promise<Customer> {
  const ownWorkspace = workspace ?? (await createWorkspace());
  const { tenantId } = ownWorkspace;
  const contact = await createContact(ownWorkspace);
  await api.inbound(ownWorkspace, contact, { type: "text", text: { body: "My address is Main Street 1" } });
  const find = () => queryOne<{ id: string }>("SELECT id FROM conversations WHERE contact_id = $1", [contact.id]);
  await vi.waitFor(async () => {
    const found = await find();
    expect(found && (await messageCount(found.id))).toBe(1);
  });
  const conversationId = (await find())!.id;
  await query("INSERT INTO deals (tenant_id, contact_id, title, value) VALUES ($1, $2, 'Sofa', 100)", [tenantId, contact.id]);
  await query(
    `INSERT INTO orders (id, tenant_id, contact_id, order_number, status, currency, total_amount, items, payment_status, shipping_address)
     VALUES ($1, $2, $3, $4, 'pending', 'INR', 50, '[]', 'pending', '{"city":"Pune"}')`,
    [randomUUID(), tenantId, contact.id, `T-${randomUUID()}`]
  );
  await query(
    `INSERT INTO ai_logs (tenant_id, conversation_id, feature, prompt, response, retrieved_chunks, tokens_used)
     VALUES ($1, $2, 'rag_query', 'My address', 'Main Street', '["x"]', 7)`,
    [tenantId, conversationId]
  );
  return { workspace: ownWorkspace, contact, conversationId };
}

/** A webhook log entry with a message of this chat. */
export async function logWebhook(tenantId: string, conversationId: string): Promise<void> {
  const [hook] = await query<{ id: string }>(
    "INSERT INTO webhook_subscriptions (tenant_id, name, url, secret, events) VALUES ($1, 'CRM', 'https://example.test', 's', '[]') RETURNING id",
    [tenantId]
  );
  await query(
    "INSERT INTO webhook_delivery_logs (tenant_id, subscription_id, event, payload) VALUES ($1, $2, 'message.received', $3)",
    [tenantId, hook.id, JSON.stringify({ conversation_id: conversationId, text: "My address" })]
  );
}
