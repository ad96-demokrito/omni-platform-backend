import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMongoDb } from "../src/db/mongo";
import { query } from "../src/db/pool";
import {
  createContact,
  createConversation,
  createUser,
  createWorkspace,
  startApi,
  tokenFor,
  type TestApi,
  type Workspace,
} from "./support/fixtures";

let api: TestApi;

beforeAll(async () => {
  api = await startApi();
});

afterAll(() => api.close());

async function authOf(workspace: Workspace, role: "admin" | "agent" | "viewer"): Promise<string> {
  return tokenFor(workspace.tenantId, await createUser(workspace.tenantId, role), role);
}

const ID = randomUUID();

describe("roles", () => {
  it.each([
    ["POST", "/api/contacts"],
    ["POST", "/api/contacts/import"],
    ["POST", "/api/contacts/bulk-delete"],
    ["PATCH", `/api/contacts/${ID}`],
    ["POST", `/api/contacts/${ID}/opt-in`],
    ["DELETE", `/api/contacts/${ID}`],
    ["POST", "/api/products"],
    ["PATCH", `/api/products/${ID}`],
    ["DELETE", `/api/products/${ID}`],
    ["POST", "/api/orders"],
    ["PATCH", `/api/orders/${ID}/status`],
    ["POST", `/api/orders/${ID}/payment-link`],
    ["POST", "/api/payments/manual"],
    ["POST", "/api/payments/razorpay/link"],
    ["POST", "/api/payments/stripe/link"],
  ])("a viewer cannot %s %s, an agent can", async (method, path) => {
    const workspace = await createWorkspace();
    const [viewer, agent] = await Promise.all([authOf(workspace, "viewer"), authOf(workspace, "agent")]);
    expect((await api.request(method, path, { auth: viewer, body: {} })).status).toBe(403);
    expect((await api.request(method, path, { auth: agent, body: {} })).status).not.toBe(403);
  });

  it("a viewer can still read", async () => {
    const viewer = await authOf(await createWorkspace(), "viewer");
    for (const path of ["/api/contacts", "/api/products", "/api/orders", "/api/orders/stats"]) {
      expect((await api.request("GET", path, { auth: viewer })).status, path).toBe(200);
    }
  });

  it("only owners and admins reach webhooks, which hold signing secrets, and change chat widgets", async () => {
    const workspace = await createWorkspace();
    for (const role of ["viewer", "agent"] as const) {
      const auth = await authOf(workspace, role);
      const calls = [
        ["GET", "/api/webhooks/subscriptions"],
        ["POST", "/api/webhooks/subscriptions"],
        ["GET", "/api/webhooks/subscriptions/deliveries"],
        ["POST", "/api/channels/webchat/widgets"],
        ["PUT", `/api/channels/webchat/widgets/${ID}`],
        ["DELETE", `/api/channels/webchat/widgets/${ID}`],
      ] as const;
      for (const [method, path] of calls) {
        const body = method === "GET" ? undefined : {};
        expect((await api.request(method, path, { auth, body })).status, `${role} ${method} ${path}`).toBe(403);
      }
      expect((await api.request("GET", "/api/channels/webchat/widgets", { auth })).status).toBe(200);
    }
    const admin = await authOf(workspace, "admin");
    const list = await api.request("GET", "/api/webhooks/subscriptions", { auth: admin });
    expect(list).toEqual({ status: 200, body: [] });
  });
});

describe("orders", () => {
  const items = [{ name: "Mug", quantity: 2, unitPrice: 250 }];

  it("refuses a contact or conversation that is not this workspace's", async () => {
    const [own, other] = await Promise.all([createWorkspace(), createWorkspace()]);
    const [contact, secondContact, foreign] = await Promise.all([
      createContact(own),
      createContact(own),
      createContact(other),
    ]);
    const create = (body: object) => api.request("POST", "/api/orders", { auth: own.auth, body: { items, ...body } });

    for (const contactId of [foreign.id, ID, "nope"]) {
      const { status, body } = await create({ contactId });
      expect(status).toBe(400);
      expect(body.error).toBe("contactId does not refer to an existing contact");
    }
    const conversationOfAnother = await createConversation(own, secondContact);
    expect((await create({ contactId: contact.id, conversationId: conversationOfAnother })).status).toBe(400);

    const conversationId = await createConversation(own, contact);
    const { status, body } = await create({ contactId: contact.id, conversationId });
    expect(status).toBe(201);
    expect(body.order.totalAmount).toBe(500);
  });

  it("does not show the contact of an old order that points to another workspace", async () => {
    const [own, other] = await Promise.all([createWorkspace(), createWorkspace()]);
    const foreign = await createContact(other);
    await query("INSERT INTO orders (tenant_id, contact_id, order_number, total_amount) VALUES ($1, $2, $3, 10)", [
      own.tenantId,
      foreign.id,
      randomUUID(),
    ]);
    const { body } = await api.request("GET", "/api/orders", { auth: own.auth });
    expect(body.total).toBe(1);
    expect(body.orders[0].contactName).toBeNull();
    expect(body.orders[0].contactExternalId ?? null).toBeNull();
  });

  it("counts a paid and completed order once and keeps currencies apart", async () => {
    const workspace = await createWorkspace();
    const contact = await createContact(workspace);
    const rows = [
      [100, "INR", "completed", "captured"],
      [20, "USD", "paid", "captured"],
      [5, "INR", "pending", "pending"],
      [7, "INR", "cancelled", "pending"],
    ];
    for (const row of rows) {
      await query(
        `INSERT INTO orders (tenant_id, contact_id, order_number, total_amount, currency, status, payment_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [workspace.tenantId, contact.id, randomUUID(), ...row]
      );
    }
    const { body } = await api.request("GET", "/api/orders/stats", { auth: workspace.auth });
    expect(body).toMatchObject({
      totalOrders: 4,
      pendingOrders: 1,
      cancelledOrders: 1,
      paidOrFulfilledOrders: 2,
      revenueByCurrency: [
        { currency: "INR", amount: 100 },
        { currency: "USD", amount: 20 },
      ],
    });
  });
});

describe("products", () => {
  it("stores the stock, filters on availability and confirms a delete", async () => {
    const [own, other] = await Promise.all([createWorkspace(), createWorkspace()]);
    const add = async (sku: string, isAvailable: boolean) =>
      (
        await api.request("POST", "/api/products", {
          auth: own.auth,
          body: { name: sku, sku, price: 10, stockQuantity: 7, isAvailable },
        })
      ).body.product;
    const mug = await add("MUG", true);
    await add("CUP", false);
    expect(mug.stockQuantity).toBe(7);

    const { body } = await api.request("GET", "/api/products?isAvailable=true", { auth: own.auth });
    expect(body.products.map((product: { sku: string }) => product.sku)).toEqual(["MUG"]);

    const path = `/api/products/${mug.id}`;
    expect((await api.request("DELETE", path, { auth: other.auth })).status).toBe(404);
    expect((await api.request("DELETE", path, { auth: own.auth })).status).toBe(200);
    expect((await api.request("DELETE", path, { auth: own.auth })).status).toBe(404);
  });
});

describe("analytics", () => {
  it("counts only customer messages in the heatmap, in the requested time zone", async () => {
    const [own, other] = await Promise.all([createWorkspace(), createWorkspace()]);
    const sentAt = new Date("2026-06-07T20:00:00Z"); // Sunday 20:00 UTC, Monday 01:30 in India
    const message = (tenantId: string, direction: string) => ({ _id: randomUUID() as never, tenantId, direction, sentAt });
    await (await getMongoDb())
      .collection("messages")
      .insertMany([message(own.tenantId, "inbound"), message(own.tenantId, "outbound"), message(other.tenantId, "inbound")]);

    const filled = async (search: string) => {
      const { body } = await api.request("GET", `/api/analytics/traffic-heatmap${search}`, { auth: own.auth });
      return body.filter((cell: { count: number }) => cell.count > 0);
    };
    expect(await filled("")).toEqual([{ dayOfWeek: 0, hourOfDay: 20, count: 1 }]);
    expect(await filled("?timezone=Asia/Kolkata")).toEqual([{ dayOfWeek: 1, hourOfDay: 1, count: 1 }]);

    for (const timezone of ["Mars/Base", "+05:30", "x".repeat(200)]) {
      const path = `/api/analytics/traffic-heatmap?timezone=${encodeURIComponent(timezone)}`;
      expect((await api.request("GET", path, { auth: own.auth })).status, timezone).toBe(400);
    }
  });

  it("says how many chats the response figures are based on", async () => {
    const workspace = await createWorkspace();
    const { body } = await api.request("GET", "/api/analytics/sla-performance", { auth: workspace.auth });
    expect(body.respondedCount).toBe(0);
  });
});
