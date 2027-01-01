import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query } from "../src/db/pool";
import { getOrderStats } from "../src/modules/commerce/orders.service";
import { createContact, createWorkspace, startApi, type TestApi, type Workspace } from "./support/fixtures";

let api: TestApi;

beforeAll(async () => {
  api = await startApi();
});

afterAll(() => api.close());

type OrderRow = [amount: number, currency: string, status: string, paymentStatus: string];

async function addOrders(workspace: Workspace, orders: OrderRow[]): Promise<void> {
  const contact = await createContact(workspace);
  for (const order of orders) {
    await query(
      `INSERT INTO orders (tenant_id, contact_id, order_number, total_amount, currency, status, payment_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [workspace.tenantId, contact.id, randomUUID(), ...order]
    );
  }
}

const overview = async (workspace: Workspace) =>
  (await api.request("GET", "/api/analytics/overview", { auth: workspace.auth })).body;

describe("commerce revenue", () => {
  it("adds up paid orders in whole units, per currency and only for this workspace", async () => {
    const [own, other] = await Promise.all([createWorkspace(), createWorkspace()]);
    await addOrders(other, [[9999, "INR", "paid", "captured"]]);
    await addOrders(own, [
      [1499.5, "INR", "paid", "captured"],
      [500, "inr", "completed", "pending"], // cash on delivery
      [29, "USD", "paid", "captured"],
      [70, "INR", "pending", "pending"],
      [80, "INR", "cancelled", "failed"],
      [90, "INR", "refunded", "captured"],
      [60, "INR", "completed", "refunded"],
      [40, "EUR", "pending", "pending"],
    ]);

    expect(await overview(own)).toMatchObject({
      revenueByCurrency: [
        { currency: "INR", amount: 1999.5 },
        { currency: "USD", amount: 29 },
      ],
      totalRevenue: 2028.5,
      paidOrders: 3,
      totalOrders: 8,
    });
    // The Orders page must not show another total
    expect((await getOrderStats(own.tenantId)).totalRevenue).toBe(2028.5);

    const { body } = await api.request("GET", "/api/analytics/conversion-funnel", { auth: own.auth });
    expect(body.find((row: { stage: string }) => row.stage === "Paid Orders").count).toBe(3);
  });

  it("is empty without orders", async () => {
    const empty = { revenueByCurrency: [], totalRevenue: 0, paidOrders: 0, totalOrders: 0 };
    expect(await overview(await createWorkspace())).toMatchObject(empty);
  });

  it("needs a login", async () => {
    expect((await api.request("GET", "/api/analytics/overview", { auth: "" })).status).toBe(401);
  });
});
