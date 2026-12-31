import { randomUUID } from "crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query } from "../src/db/pool";
import { createContact, createWorkspace, startApi, TestApi, TestContact, Workspace } from "./support/fixtures";

let api: TestApi;
let workspace: Workspace;

beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());
beforeEach(async () => {
  workspace = await createWorkspace();
});

const createDeal = (owner: Workspace, contact: TestContact, title: string, stage = "Lead") =>
  api.request("POST", "/api/deals", { auth: owner.auth, body: { contactId: contact.id, title, stage, value: 5000 } });

async function dealTitles(owner: Workspace, search = ""): Promise<string[]> {
  const { status, body } = await api.request("GET", `/api/deals${search}`, { auth: owner.auth });
  expect(status).toBe(200);
  return body.map((deal: { title: string }) => deal.title).sort();
}

describe("deals of one contact (C2)", () => {
  it("lists only that contact's deals, and combines with the stage", async () => {
    const [ana, ben] = [await createContact(workspace), await createContact(workspace)];
    await createDeal(workspace, ana, "Ana lead");
    await createDeal(workspace, ana, "Ana won", "Won");
    await createDeal(workspace, ben, "Ben won", "Won");

    expect(await dealTitles(workspace)).toEqual(["Ana lead", "Ana won", "Ben won"]);
    expect(await dealTitles(workspace, `?contactId=${ana.id}`)).toEqual(["Ana lead", "Ana won"]);
    expect(await dealTitles(workspace, "?stage=Won")).toEqual(["Ana won", "Ben won"]);
    expect(await dealTitles(workspace, `?stage=Won&contactId=${ana.id}`)).toEqual(["Ana won"]);
  });

  it("shows nothing of another workspace's contact", async () => {
    const contact = await createContact(workspace);
    await createDeal(workspace, contact, "Private");
    expect(await dealTitles(await createWorkspace(), `?contactId=${contact.id}`)).toEqual([]);
  });

  it("refuses an invalid contact id and a missing login", async () => {
    const { auth } = workspace;
    for (const search of ["?contactId=nope", "?contactId=", `?contactId=${randomUUID()}&contactId=x`]) {
      expect((await api.request("GET", `/api/deals${search}`, { auth })).status).toBe(400);
    }
    expect((await api.request("GET", "/api/deals")).status).toBe(401);
  });
});

describe("the workspace's currency (U2)", () => {
  it.each([
    { country: "IN", stored: "INR", expected: "INR" },
    { country: "US", stored: "USD", expected: "USD" },
    { country: "IN", stored: null, expected: "INR" },
    { country: null, stored: null, expected: "USD" },
  ])("is $expected for country $country and stored currency $stored", async ({ country, stored, expected }) => {
    await query("UPDATE tenants SET billing_country = $2, billing_currency = $3 WHERE id = $1", [
      workspace.tenantId,
      country,
      stored,
    ]);
    const { status, body } = await api.request("GET", "/api/auth/me", { auth: workspace.auth });
    expect(status).toBe(200);
    expect(body.currency).toBe(expected);
  });
});
