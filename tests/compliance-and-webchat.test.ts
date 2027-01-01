import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as mongoModule from "../src/db/mongo";
import { query, queryOne } from "../src/db/pool";
import {
  createContact,
  createUser,
  createWorkspace,
  startApi,
  tokenFor,
  type TestApi,
  type TestContact,
  type Workspace,
} from "./support/fixtures";

let api: TestApi;
beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());

interface Customer {
  workspace: Workspace;
  contact: TestContact;
  conversationId: string;
}

/** A contact with one message, one deal, one order and one AI log. */
async function createCustomer(): Promise<Customer> {
  const workspace = await createWorkspace();
  const contact = await createContact(workspace);
  await api.inbound(workspace, contact, { type: "text", text: { body: "My address is Main Street 1" } });
  const find = () => queryOne<{ id: string }>("SELECT id FROM conversations WHERE contact_id = $1", [contact.id]);
  await vi.waitFor(async () => {
    const found = await find();
    expect(found && (await messageCount(found.id))).toBe(1);
  });
  const conversationId = (await find())!.id;
  await query("INSERT INTO deals (tenant_id, contact_id, title, value) VALUES ($1, $2, 'Sofa', 100)", [workspace.tenantId, contact.id]);
  await query(
    `INSERT INTO orders (id, tenant_id, contact_id, order_number, status, currency, total_amount, items, payment_status, shipping_address)
     VALUES ($1, $2, $3, $4, 'pending', 'INR', 50, '[]', 'pending', '{"city":"Pune"}')`,
    [randomUUID(), workspace.tenantId, contact.id, `T-${randomUUID()}`]
  );
  await query("INSERT INTO ai_logs (tenant_id, conversation_id, feature, prompt) VALUES ($1, $2, 'rag_query', 'My address')", [workspace.tenantId, conversationId]);
  return { workspace, contact, conversationId };
}

const messageCount = async (conversationId: string) =>
  (await mongoModule.getMongoDb()).collection("messages").countDocuments({ conversationId });
const send = (path: "export" | "purge", auth: string, contactId: unknown) =>
  api.request("POST", `/api/compliance/${path}`, { auth, body: { contactId } });

describe("exporting a contact's data", () => {
  it("contains everything we hold about the contact", async () => {
    const { workspace, contact } = await createCustomer();
    const { status, body } = await send("export", workspace.auth, contact.id);
    expect(status).toBe(200);
    expect(body.contact).toMatchObject({ id: contact.id, external_id: contact.phone });
    expect(body.contact).toHaveProperty("opt_in_status");
    expect(body.conversations).toMatchObject([{ channel_type: "whatsapp" }]);
    expect(JSON.stringify(body.messages)).toContain("Main Street 1");
    expect(body.deals).toMatchObject([{ title: "Sofa" }]);
    expect(body.orders).toMatchObject([{ shipping_address: { city: "Pune" } }]);
  });

  it("works for a contact without any chat", async () => {
    const workspace = await createWorkspace();
    const contact = await createContact(workspace);
    expect((await send("export", workspace.auth, contact.id)).body).toMatchObject({ conversations: [], messages: [] });
  });

  it("fails instead of leaving the messages out", async () => {
    const { workspace, contact } = await createCustomer();
    const spy = vi.spyOn(mongoModule, "getMongoDb").mockRejectedValue(new Error("down"));
    const { status } = await send("export", workspace.auth, contact.id);
    spy.mockRestore();
    expect(status).toBe(500);
  });
});

describe("erasing a contact", () => {
  it("removes the messages, deals, orders and AI logs", async () => {
    const { workspace, contact, conversationId } = await createCustomer();
    const { status, body } = await send("purge", workspace.auth, contact.id);
    expect(status).toBe(200);
    expect(body.deletedItemsCount).toEqual({ conversations: 1, messages: 1 });
    expect(await messageCount(conversationId)).toBe(0);
    for (const table of ["contacts", "conversations", "deals", "orders", "ai_logs"]) {
      expect(await query(`SELECT 1 FROM ${table} WHERE tenant_id = $1`, [workspace.tenantId]), table).toHaveLength(0);
    }
  });

  it("removes nothing when the messages cannot be removed, so it can be repeated", async () => {
    const { workspace, contact, conversationId } = await createCustomer();
    const spy = vi.spyOn(mongoModule, "getMongoDb").mockRejectedValue(new Error("down"));
    const { status } = await send("purge", workspace.auth, contact.id);
    spy.mockRestore();
    expect(status).toBe(500);
    expect(await query("SELECT 1 FROM contacts WHERE id = $1", [contact.id])).toHaveLength(1);
    expect((await send("purge", workspace.auth, contact.id)).status).toBe(200);
    expect(await messageCount(conversationId)).toBe(0);
  });
});

describe("who may export and erase", () => {
  it.each(["export", "purge"] as const)("%s: own workspace and the right role only", async (path) => {
    const { workspace, contact } = await createCustomer();
    const other = await createWorkspace();
    const agent = tokenFor(workspace.tenantId, await createUser(workspace.tenantId, "agent"), "agent");
    expect((await send(path, other.auth, contact.id)).status).toBe(404);
    expect((await send(path, agent, contact.id)).status).toBe(403);
    expect((await send(path, workspace.auth, undefined)).status).toBe(400);
    expect((await send(path, workspace.auth, "not-an-id")).status).toBe(400);
    expect((await api.request("POST", `/api/compliance/${path}`, { body: { contactId: contact.id } })).status).toBe(401);
    expect(await query("SELECT 1 FROM contacts WHERE id = $1", [contact.id])).toHaveLength(1);
  });
});

describe("returning webchat visitor", () => {
  it("can give a name and email later, and keeps the other details", async () => {
    const workspace = await createWorkspace();
    const widget = await api.request("POST", "/api/channels/webchat/widgets", { auth: workspace.auth, body: { title: "Help" } });
    expect(widget.status).toBe(201);
    const widgetKey = widget.body.widgetKey ?? widget.body.widget?.widgetKey;
    const visitorSessionId = `guest_${randomUUID()}`;
    const open = (details: Record<string, unknown>) =>
      api.request("POST", "/api/webchat/init", { body: { widgetKey, visitorSessionId, ...details } });

    expect((await open({ metadata: { page: "/shop" } })).status).toBeLessThan(300);
    expect((await open({ contactName: "Mira", contactEmail: "mira@example.test" })).status).toBeLessThan(300);

    const [contact, ...more] = await query<{ name: string; attributes: Record<string, unknown> }>(
      "SELECT name, attributes FROM contacts WHERE tenant_id = $1",
      [workspace.tenantId]
    );
    expect(more).toHaveLength(0);
    expect(contact).toMatchObject({ name: "Mira", attributes: { email: "mira@example.test", page: "/shop" } });
  });
});
