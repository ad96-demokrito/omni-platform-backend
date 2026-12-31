import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { onSend, sentMessages, sentTo } from "./support/fakes";
import {
  createContact,
  createUser,
  createWorkspace,
  runCampaignWorker,
  startApi,
  tokenFor,
  TestApi,
  TestContact,
  Workspace,
} from "./support/fixtures";

let api: TestApi;
let workspace: Workspace;
let other: Workspace;

beforeAll(async () => {
  api = await startApi();
  [workspace, other] = await Promise.all([createWorkspace(), createWorkspace()]);
});
afterAll(() => api.close());

const broadcast = (contacts: { id: string }[], extra: Record<string, unknown> = {}) => ({
  channelId: workspace.channelId,
  name: `Broadcast ${randomUUID()}`,
  type: "broadcast",
  contactIds: contacts.map((c) => c.id),
  definition: { templateName: "sale", templateLanguage: "en" },
  ...extra,
});

async function createCampaign(contacts: TestContact[], extra: Record<string, unknown> = {}): Promise<string> {
  const { status, body } = await api.request("POST", "/api/campaigns", {
    auth: workspace.auth,
    body: broadcast(contacts, extra),
  });
  expect(status, JSON.stringify(body)).toBe(201);
  return body.id;
}

const send = (id: string, auth = workspace.auth) => api.request("POST", `/api/campaigns/${id}/send`, { auth });

const recipientOf = (campaignId: string, contactId: string) =>
  queryOne<{ status: string; last_error: string | null }>(
    "SELECT status, last_error FROM campaign_recipients WHERE campaign_id = $1 AND contact_id = $2",
    [campaignId, contactId]
  );

describe("launching a campaign (S1)", () => {
  it("messages each contact once when two sends arrive together", async () => {
    const contacts = await Promise.all([1, 2, 3].map(() => createContact(workspace)));
    const id = await createCampaign(contacts);

    const results = await Promise.all([send(id), send(id)]);

    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    await runCampaignWorker(workspace);
    for (const contact of contacts) expect(sentTo(contact.phone)).toHaveLength(1);
  });

  it("refuses to send a finished campaign again", async () => {
    const contact = await createContact(workspace);
    const id = await createCampaign([contact]);
    expect((await send(id)).status).toBe(202);
    await runCampaignWorker(workspace);
    expect((await send(id)).status).toBe(409);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone)).toHaveLength(1);
  });

  it("leaves a campaign in draft when it cannot start, so it can be sent later", async () => {
    const contact = await createContact(workspace);
    const id = await createCampaign([contact]);
    await query("UPDATE channels SET status = 'disconnected' WHERE id = $1", [workspace.channelId]);
    try {
      expect((await send(id)).status).toBe(400);
    } finally {
      await query("UPDATE channels SET status = 'active' WHERE id = $1", [workspace.channelId]);
    }
    expect((await send(id)).status).toBe(202);
  });

  it("is limited to owners and admins of the same workspace", async () => {
    const id = await createCampaign([await createContact(workspace)]);
    expect((await api.request("POST", `/api/campaigns/${id}/send`)).status).toBe(401);
    const agent = tokenFor(workspace.tenantId, await createUser(workspace.tenantId, "agent"), "agent");
    expect((await send(id, agent)).status).toBe(403);
    expect((await send(id, other.auth)).status).toBe(404);
    expect(sentMessages).toHaveLength(0);
  });
});

describe("campaign recipients stay inside the workspace (S6)", () => {
  const campaignCount = async () =>
    (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM campaigns WHERE tenant_id = $1", [
      workspace.tenantId,
    ]))!.n;

  it.each([
    ["another workspace's contact", async () => (await createContact(other)).id],
    ["an unknown contact", async () => randomUUID()],
    ["a malformed id", async () => "not-a-uuid"],
  ])("rejects %s and creates nothing", async (_label, foreignId) => {
    const own = await createContact(workspace);
    const before = await campaignCount();
    const { status, body } = await api.request("POST", "/api/campaigns", {
      auth: workspace.auth,
      body: broadcast([own, { id: await foreignId() }]),
    });
    expect(status).toBe(400);
    expect(body.error).toMatch(/contacts/i);
    expect(await campaignCount()).toBe(before);
  });

  it("rejects another workspace's channel", async () => {
    const { status } = await api.request("POST", "/api/campaigns", {
      auth: workspace.auth,
      body: broadcast([await createContact(workspace)], { channelId: other.channelId }),
    });
    expect(status).toBe(400);
  });

  it("counts a contact listed twice once", async () => {
    const contact = await createContact(workspace);
    const { status, body } = await api.request("POST", "/api/campaigns", {
      auth: workspace.auth,
      body: broadcast([contact, contact]),
    });
    expect(status).toBe(201);
    expect(body.total_recipients).toBe(1);
  });

  it("still resolves an audience from tags", async () => {
    const tag = `tag-${randomUUID()}`;
    await Promise.all([createContact(workspace, { tags: [tag] }), createContact(workspace, { tags: [tag] })]);
    const { status, body } = await api.request("POST", "/api/campaigns", {
      auth: workspace.auth,
      body: broadcast([], { contactIds: undefined, tags: [tag] }),
    });
    expect(status).toBe(201);
    expect(body.total_recipients).toBe(2);
  });

  it("never shows or messages a foreign contact left over from before the fix", async () => {
    const own = await createContact(workspace);
    const foreign = await createContact(other, { name: "Someone else" });
    const id = await createCampaign([own]);
    await query("INSERT INTO campaign_recipients (campaign_id, contact_id) VALUES ($1, $2)", [id, foreign.id]);

    const list = await api.request("GET", `/api/campaigns/${id}/recipients`, { auth: workspace.auth });
    expect(list.body.total).toBe(1);
    expect(list.body.recipients.map((r: { contact_id: string }) => r.contact_id)).toEqual([own.id]);

    await send(id);
    await runCampaignWorker(workspace);
    expect(sentTo(foreign.phone)).toHaveLength(0);
    expect((await recipientOf(id, foreign.id))?.status).toBe("failed");
  });
});

describe("STOP during a campaign (S5)", () => {
  const stopTyped = { type: "text", text: { body: "STOP" } };
  const stopTapped = { type: "button", button: { text: "Unsubscribe", payload: "Unsubscribe" } };
  const stopInteractive = {
    type: "interactive",
    interactive: { type: "button_reply", button_reply: { id: "x", title: "Stop" } },
  };

  it.each([
    ["typed", stopTyped],
    ["tapped on a template button", stopTapped],
    ["tapped on a reply button", stopInteractive],
  ])("skips a contact whose STOP was %s while the broadcast was running", async (_label, stop) => {
    const contacts = await Promise.all([1, 2].map(() => createContact(workspace)));
    const id = await createCampaign(contacts);

    // As the first message goes out, the contact who is still waiting opts out.
    let stopped: TestContact | undefined;
    onSend(async (message) => {
      if (stopped) return;
      stopped = contacts.find((c) => c.phone !== message.toExternalContactId)!;
      expect(await api.inbound(workspace, stopped, stop)).toBe(200);
    });
    await send(id);
    await runCampaignWorker(workspace);

    expect(sentTo(stopped!.phone)).toHaveLength(0);
    expect(await recipientOf(id, stopped!.id)).toMatchObject({
      status: "failed",
      last_error: "Not sent: contact opted out of messages",
    });
    expect(sentMessages).toHaveLength(1);
  });

  it("sends no further drip step after STOP", async () => {
    const contact = await createContact(workspace);
    await api.inbound(workspace, contact, { type: "text", text: { body: "Hello" } });
    const id = await createCampaign([contact], {
      type: "drip",
      definition: { steps: [{ delayHours: 0, template: { name: "one", language: "en" } }, { delayHours: 1, template: { name: "two", language: "en" } }] },
    });
    await send(id);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone).map((m) => m.templateName)).toEqual(["one"]);

    await api.inbound(workspace, contact, stopTyped);
    await query("UPDATE campaign_recipients SET next_send_at = now() WHERE campaign_id = $1", [id]);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone)).toHaveLength(1);
    expect((await recipientOf(id, contact.id))?.status).toBe("failed");
  });
});
