import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as mongoModule from "../src/db/mongo";
import { deleteMediaFolder } from "../src/db/object-storage";
import { query, queryOne } from "../src/db/pool";
import * as searchModule from "../src/modules/search/search.service";
import {
  createContact,
  createUser,
  createWorkspace,
  startApi,
  tokenFor,
  type TestApi,
} from "./support/fixtures";
import { createCustomer, logWebhook, messageCount } from "./support/customer";
import { files, putFile, refuseFiles, searchCalls, startStores, stopStores } from "./support/stores";

let api: TestApi;
beforeAll(async () => {
  await startStores();
  api = await startApi();
});
afterAll(async () => {
  await api.close();
  stopStores();
});

const send = (path: "export" | "purge", auth: string, contactId: unknown) =>
  api.request("POST", `/api/compliance/${path}`, { auth, body: { contactId } });

describe("exporting a contact's data", () => {
  it("contains everything we hold about the contact", async () => {
    const { workspace, contact } = await createCustomer(api);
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
    const { workspace, contact } = await createCustomer(api);
    const spy = vi.spyOn(mongoModule, "getMongoDb").mockRejectedValue(new Error("down"));
    const { status } = await send("export", workspace.auth, contact.id);
    spy.mockRestore();
    expect(status).toBe(500);
  });
});

describe("erasing a contact", () => {
  it("removes the messages, deals and orders", async () => {
    const { workspace, contact, conversationId } = await createCustomer(api);
    const { status, body } = await send("purge", workspace.auth, contact.id);
    expect(status).toBe(200);
    expect(body.deletedItemsCount).toEqual({ conversations: 1, messages: 1, files: 0 });
    expect(await messageCount(conversationId)).toBe(0);
    for (const table of ["contacts", "conversations", "deals", "orders"]) {
      expect(await query(`SELECT 1 FROM ${table} WHERE tenant_id = $1`, [workspace.tenantId]), table).toHaveLength(0);
    }
  });

  it("removes nothing when the messages cannot be removed, so it can be repeated", async () => {
    const { workspace, contact, conversationId } = await createCustomer(api);
    const spy = vi.spyOn(mongoModule, "getMongoDb").mockRejectedValue(new Error("down"));
    const { status } = await send("purge", workspace.auth, contact.id);
    spy.mockRestore();
    expect(status).toBe(503);
    expect(await query("SELECT 1 FROM contacts WHERE id = $1", [contact.id])).toHaveLength(1);
    expect((await send("purge", workspace.auth, contact.id)).status).toBe(200);
    expect(await messageCount(conversationId)).toBe(0);
  });
});

describe("copies of an erased contact's data", () => {
  it("removes the files of its chats, and no others", async () => {
    const { workspace, conversationId } = await createCustomer(api);
    const contact = (await queryOne<{ contact_id: string }>("SELECT contact_id FROM conversations WHERE id = $1", [conversationId]))!;
    const { tenantId } = workspace;
    const own = ["1.jpg", "2.pdf", "3.ogg", "4 x+y.png", "5.png"].map((name) => `${tenantId}/${conversationId}/${name}`);
    own.push(`webchat/${tenantId}/${conversationId}/6.png`);
    const others = [
      `${tenantId}/${conversationId}0/other-chat.png`,
      `${tenantId}/templates/header.png`,
      `webchat/${tenantId}/${randomUUID()}/other-visitor.png`,
      `${randomUUID()}/${conversationId}/other-workspace.png`,
    ];
    for (const key of [...own, ...others]) await putFile(key);

    const { body } = await send("purge", workspace.auth, contact.contact_id);
    expect(body.deletedItemsCount.files).toBe(own.length);
    expect(own.filter((key) => files.has(key))).toEqual([]);
    expect(others.filter((key) => !files.has(key))).toEqual([]);
  });

  it.each(["", "/", "abc", "/abc/", "abc//"])("never deletes by the unsafe folder %j", async (folder) => {
    await expect(deleteMediaFolder(folder)).rejects.toThrow("must be a path");
  });

  it("removes delivery records, webhook logs and the name in old audit entries, and no others", async () => {
    const { workspace, contact, conversationId } = await createCustomer(api);
    const { tenantId } = workspace;
    const db = await mongoModule.getMongoDb();
    const message = await db.collection("messages").findOne({ conversationId });
    const event = (messageId: string) => ({ id: randomUUID(), tenantId, messageId, providerMessageId: `wamid.${randomUUID()}`, status: "read" });
    await db.collection("message_status_events").insertMany([event(message!.id), event("another-message")]);
    const otherChat = randomUUID();
    for (const id of [conversationId, otherChat]) await logWebhook(tenantId, id);
    await query(
      `INSERT INTO audit_logs (tenant_id, action, resource_type, resource_id, details)
       VALUES ($1, 'compliance.export', 'contact', $2, $3)`,
      [tenantId, contact.id, JSON.stringify({ contactName: "Mira", externalId: contact.phone, messagesCount: 1 })]
    );

    expect((await send("purge", workspace.auth, contact.id)).status).toBe(200);
    const events = await db.collection("message_status_events").find({ tenantId }).toArray();
    expect(events.map((entry) => entry.messageId)).toEqual(["another-message"]);
    const logs = await query<{ id: string }>("SELECT payload->>'conversation_id' AS id FROM webhook_delivery_logs WHERE tenant_id = $1", [tenantId]);
    expect(logs).toEqual([{ id: otherChat }]);
    const audit = await query("SELECT action, details FROM audit_logs WHERE tenant_id = $1 AND resource_id = $2 ORDER BY created_at", [tenantId, contact.id]);
    expect(audit).toMatchObject([{ action: "compliance.export", details: { messagesCount: 1 } }, { action: "compliance.delete" }]);
    expect(JSON.stringify(audit)).not.toContain(contact.phone);
    expect(JSON.stringify(audit)).not.toContain("Mira");
  });

  it("keeps the contact when its files or search entries cannot be removed, and can be repeated", async () => {
    const { workspace, contact, conversationId } = await createCustomer(api);
    refuseFiles(() => true);
    const withoutStore = await send("purge", workspace.auth, contact.id);
    refuseFiles(() => false);
    vi.mocked(searchModule.removeConversationMessagesFromIndex).mockRejectedValueOnce(new Error("down"));
    const withoutSearch = await send("purge", workspace.auth, contact.id);
    for (const { status, body } of [withoutStore, withoutSearch]) {
      expect(status).toBe(503);
      expect(body.error).toContain("the contact was kept");
    }
    expect(await messageCount(conversationId)).toBe(1);
    expect((await send("purge", workspace.auth, contact.id)).status).toBe(200);
    expect(searchModule.removeConversationMessagesFromIndex).toHaveBeenLastCalledWith(workspace.tenantId, [conversationId]);
  });

  it("asks the search server for this workspace and these chats only", async () => {
    const actual = await vi.importActual<typeof searchModule>("../src/modules/search/search.service");
    await actual.removeConversationMessagesFromIndex("tenant-1", ["chat-1"]);
    await actual.removeConversationMessagesFromIndex("tenant-1", []);
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0].path).toMatch(/^\/messages\/_delete_by_query/);
    expect(JSON.parse(searchCalls[0].body).query).toEqual({
      bool: { filter: [{ term: { tenantId: "tenant-1" } }, { terms: { conversationId: ["chat-1"] } }] },
    });
  });
});

describe("who may export and erase", () => {
  it.each(["export", "purge"] as const)("%s: own workspace and the right role only", async (path) => {
    const { workspace, contact } = await createCustomer(api);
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
