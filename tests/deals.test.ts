import { randomUUID } from "crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { createContact, createUser, createWorkspace, startApi, TestApi, tokenFor, Workspace } from "./support/fixtures";

let api: TestApi;
let workspace: Workspace;
let other: Workspace;
let agent: string;
let viewer: string;
let dealId: string;
beforeAll(async () => {
  api = await startApi();
  workspace = await createWorkspace();
  other = await createWorkspace();
  agent = tokenFor(workspace.tenantId, await createUser(workspace.tenantId, "agent"), "agent");
  const viewerId = await createUser(workspace.tenantId, "agent");
  await query("UPDATE users SET role = 'viewer' WHERE id = $1", [viewerId]);
  viewer = tokenFor(workspace.tenantId, viewerId, "viewer");
});
afterAll(() => api.close());
beforeEach(async () => {
  const contact = await createContact(workspace);
  const { body } = await api.request("POST", "/api/deals", {
    auth: workspace.auth,
    body: { contactId: contact.id, title: "Old", stage: "Lead", value: 10000 },
  });
  dealId = body.id;
});

const stored = () => queryOne<{ title: string; stage: string; value: string | null }>(
  "SELECT title, stage, value FROM deals WHERE id = $1",
  [dealId]
);
const unchanged = { title: "Old", stage: "Lead", value: "10000.00" };
const patch = (body?: unknown, auth: string | undefined = workspace.auth, id = dealId) =>
  api.request("PATCH", `/api/deals/${id}`, { auth, body: body as object });
const remove = (auth: string | undefined = workspace.auth, id = dealId) => api.request("DELETE", `/api/deals/${id}`, { auth });

describe("editing a deal", () => {
  it("changes every field", async () => {
    const { status, body } = await patch({ title: " New ", stage: "Won", value: 250.5 }, agent);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: dealId, title: "New", stage: "Won", value: "250.50" });
    expect(await stored()).toEqual({ title: "New", stage: "Won", value: "250.50" });
  });

  it("leaves fields alone that are not sent, and clears a value with null", async () => {
    await patch({ title: "New" });
    expect(await stored()).toEqual({ ...unchanged, title: "New" });
    await patch({ value: 0 });
    expect((await stored())?.value).toBe("0.00");
    await patch({ value: null });
    expect((await stored())?.value).toBeNull();
  });

  it.each<[string, object]>([
    ["nothing", {}],
    ["an empty title", { title: "  " }],
    ["a long title", { title: "a".repeat(501) }],
    ["a stage that is not text", { stage: 5 }],
    ["a negative value", { value: -1 }],
    ["a value that is too large", { value: 1e10 }],
    ["a value that is text", { value: "5" }],
    ["one wrong field among good ones", { title: "New", value: -1 }],
  ])("refuses %s", async (_label, body) => {
    expect((await patch(body)).status).toBe(400);
    expect(await stored()).toEqual(unchanged);
  });
});

describe("deleting a deal", () => {
  it("removes it once and records who did it", async () => {
    expect((await remove(agent)).status).toBe(204);
    expect(await stored()).toBeNull();
    expect((await remove(agent)).status).toBe(404);
    const log = await queryOne("SELECT id FROM audit_logs WHERE tenant_id = $1 AND action = 'deal.delete' AND resource_id = $2", [
      workspace.tenantId,
      dealId,
    ]);
    expect(log).not.toBeNull();
  });
});

describe("creating a deal", () => {
  const create = (contactId: unknown, auth = workspace.auth) =>
    api.request("POST", "/api/deals", { auth, body: { contactId, title: "Fresh" } });
  const countOf = async (contactId: string) =>
    (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM deals WHERE contact_id = $1", [contactId]))?.n;

  it("works for an agent, with the default stage", async () => {
    const contact = await createContact(workspace);
    const { status, body } = await create(contact.id, agent);
    expect(status).toBe(201);
    expect(body).toMatchObject({ tenant_id: workspace.tenantId, contact_id: contact.id, stage: "new", value: null });
  });

  it("refuses a contact of another workspace like one that does not exist", async () => {
    const foreign = await createContact(other);
    const answers = [await create(foreign.id), await create(randomUUID()), await create("x")];
    for (const { status, body } of answers) {
      expect(status).toBe(400);
      expect(body.error).toBe("contactId does not refer to an existing contact");
    }
    expect(await countOf(foreign.id)).toBe(0);
  });

  it("is refused to a viewer, also moving one", async () => {
    const contact = await createContact(workspace);
    expect((await create(contact.id, viewer)).status).toBe(403);
    expect(await countOf(contact.id)).toBe(0);
    const move = (auth: string) => api.request("PATCH", `/api/deals/${dealId}/stage`, { auth, body: { stage: "Won" } });
    expect((await move(viewer)).status).toBe(403);
    expect(await stored()).toEqual(unchanged);
    expect((await move(agent)).status).toBe(200);
  });
});

describe("what a deal shows", () => {
  const list = async (auth = workspace.auth) => (await api.request("GET", "/api/deals", { auth })).body;

  it("names the contact in the list and in every answer", async () => {
    const contact = await createContact(workspace, { name: "Priya" });
    const expected = { contactId: contact.id, contactName: "Priya", contactExternalId: contact.phone, createdAt: expect.any(String) };
    const body = { contactId: contact.id, title: "Named", stage: "Lead" };
    const created = await api.request("POST", "/api/deals", { auth: workspace.auth, body });
    expect(created.body).toMatchObject({ ...expected, contact_id: contact.id });
    const { id } = created.body;
    expect((await list()).find((deal: { id: string }) => deal.id === id)).toMatchObject(expected);
    expect((await patch({ title: "Renamed" }, workspace.auth, id)).body).toMatchObject({ ...expected, title: "Renamed" });
    const moved = await api.request("PATCH", `/api/deals/${id}/stage`, { auth: workspace.auth, body: { stage: "Won" } });
    expect(moved.body).toMatchObject({ ...expected, stage: "Won" });
  });

  it("does not name a contact of another workspace on an old wrong deal", async () => {
    const foreign = await createContact(other, { name: "Secret" });
    await query("INSERT INTO deals (tenant_id, contact_id, title) VALUES ($1, $2, 'Wrong')", [workspace.tenantId, foreign.id]);
    const wrong = (await list()).find((deal: { title: string }) => deal.title === "Wrong");
    expect(wrong).toMatchObject({ contactName: null, contactExternalId: null });
  });
});

describe("the analytics funnel", () => {
  it("counts won deals of this workspace, however the stage is written", async () => {
    const own = await createWorkspace();
    const contact = await createContact(own);
    for (const stage of ["Won", "won", "closed_won", "Lost", "Lead"]) {
      await api.request("POST", "/api/deals", { auth: own.auth, body: { contactId: contact.id, title: stage, stage } });
    }
    const { body } = await api.request("GET", "/api/analytics/conversion-funnel", { auth: own.auth });
    const count = (stage: string) => body.find((row: { stage: string }) => row.stage === stage)?.count;
    expect([count("Deals Created"), count("Deals Won")]).toEqual([5, 3]);
  });
});

describe("access", () => {
  it.each(["another workspace", "a viewer", "nobody"])("is refused to %s", async (who) => {
    const [auth, status] = { "another workspace": [other.auth, 404], "a viewer": [viewer, 403], nobody: ["", 401] }[who] as [string, number];
    expect((await patch({ title: "Taken" }, auth)).status).toBe(status);
    expect((await remove(auth)).status).toBe(status);
    expect(await stored()).toEqual(unchanged);
  });

  it("answers 404 for an unknown or malformed id", async () => {
    for (const id of [randomUUID(), "x"]) {
      expect((await patch({ title: "New" }, workspace.auth, id)).status).toBe(404);
      expect((await remove(workspace.auth, id)).status).toBe(404);
    }
  });
});
