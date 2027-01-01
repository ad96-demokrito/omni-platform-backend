import { randomUUID } from "crypto";
import type { AddressInfo } from "net";
import type { Server } from "http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query } from "../src/db/pool";
import { listContacts } from "../src/modules/contacts/contacts.service";
import { findFirstMessages } from "../src/modules/flows/flow-first-messages";
import type { FlowDefinition } from "../src/modules/flows/flows.types";
import { interpolate } from "../src/utils/interpolate";
import { sentMessages, sentTo } from "./support/fakes";
import {
  createContact,
  createPublishedFlow,
  createUser,
  createWorkspace,
  runCampaignWorker,
  startApi,
  tokenFor,
  TestApi,
  Workspace,
} from "./support/fixtures";

let api: TestApi;
let workspace: Workspace;
let other: Workspace;

/** Stands in for Meta's template list. */
let meta: Server;
let metaTemplates: Record<string, unknown>[] = [];
let metaStatus = 200;
let metaCalls = 0;

const approved = (name: string, body = "Hello", extra: Record<string, unknown> = {}) => ({
  id: name,
  name,
  language: "en",
  status: "APPROVED",
  components: [{ type: "BODY", text: body }],
  ...extra,
});

beforeAll(async () => {
  const app = express();
  app.get("/:waba/message_templates", (req, res): unknown => {
    metaCalls += 1;
    if (metaStatus !== 200) return res.status(metaStatus).json({ error: { message: "nope" } });
    // Two pages, so a template on the second one must be found as well.
    const second = req.query.after === "1";
    const base = `http://127.0.0.1:${(meta.address() as AddressInfo).port}`;
    return res.json({
      data: second ? metaTemplates.slice(1) : metaTemplates.slice(0, 1),
      paging: second ? {} : { next: `${base}/${req.params.waba}/message_templates?after=1` },
    });
  });
  meta = app.listen(0);
  await new Promise<void>((resolve) => meta.once("listening", () => resolve()));
  process.env.META_GRAPH_API_BASE_URL = `http://127.0.0.1:${(meta.address() as AddressInfo).port}`;

  api = await startApi();
  [workspace, other] = await Promise.all([createWorkspace(), createWorkspace()]);
  await query(`UPDATE channels SET credentials = credentials || '{"wabaId": "waba-1"}' WHERE id = $1`, [
    workspace.channelId,
  ]);
});
beforeEach(() => {
  metaStatus = 200;
  metaCalls = 0;
  metaTemplates = [approved("sale"), approved("greeting", "Hi {{1}}")];
});
afterAll(async () => {
  delete process.env.META_GRAPH_API_BASE_URL;
  await Promise.all([api.close(), new Promise((resolve) => meta.close(resolve))]);
});

const create = (body: Record<string, unknown>) =>
  api.request("POST", "/api/campaigns", {
    auth: workspace.auth,
    body: {
      channelId: workspace.channelId,
      name: `Campaign ${randomUUID()}`,
      type: "broadcast",
      definition: { templateName: "sale", templateLanguage: "en" },
      ...body,
    },
  });
const count = (body: unknown, auth = workspace.auth) =>
  api.request("POST", "/api/campaigns/audience", { auth, body });
const send = (id: string) => api.request("POST", `/api/campaigns/${id}/send`, { auth: workspace.auth });

describe("audience (S3)", () => {
  it("reaches all 2,101 contacts, not only the first page", async () => {
    const big = await createWorkspace();
    await query(
      `INSERT INTO contacts (tenant_id, channel_id, external_id, name, attributes)
       SELECT $1, $2, '9188' || lpad(n::text, 8, '0'), 'Bulk', '{}' FROM generate_series(1, 2101) n`,
      [big.tenantId, big.channelId]
    );
    const audience = { mode: "all" };
    const { status, body } = await api.request("POST", "/api/campaigns", {
      auth: big.auth,
      body: { channelId: big.channelId, name: "Big", type: "broadcast", audience, definition: { templateName: "sale" } },
    });
    expect(status).toBe(201);
    expect(body.total_recipients).toBe(2101);
    const [{ n }] = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1",
      [body.id]
    );
    expect(n).toBe(2101);
    expect((await count({ channelId: big.channelId, audience }, big.auth)).body.total).toBe(2101);

    // The contact picker pages through contacts created at the same moment: none twice, none left out.
    const pages = await Promise.all(
      Array.from({ length: 22 }, (_, page) => listContacts(big.tenantId, { limit: 100, offset: page * 100 }))
    );
    expect(new Set(pages.flat().map((contact) => contact.id)).size).toBe(2101);
  });

  it("counts consent for tags and chosen contacts", async () => {
    const tags = [`tag-${randomUUID()}`];
    const [optedIn] = await Promise.all([
      createContact(workspace, { tags }),
      createContact(workspace, { tags, optIn: "unknown" }),
      createContact(workspace, { tags, optIn: "opted_out" }),
      createContact(workspace),
    ]);
    const foreign = await createContact(other, { tags });
    const byTag = await count({ channelId: workspace.channelId, audience: { mode: "tags", tags } });
    expect(byTag.body).toEqual({ total: 3, optedIn: 1, unknown: 1, optedOut: 1 });
    const contactIds = [optedIn.id, foreign.id];
    const manual = await count({ channelId: workspace.channelId, audience: { mode: "manual", contactIds } });
    expect(manual.body.total).toBe(1);
  });

  it.each([
    ["an empty list from an older caller", { contactIds: [] }],
    ["an empty manual audience", { audience: { mode: "manual", contactIds: [] } }],
    ["a tag audience without tags", { audience: { mode: "tags", tags: [] } }],
    ["an unknown mode", { audience: { mode: "everyone" } }],
    ["a null audience", { audience: null }],
    ["a malformed id", { audience: { mode: "manual", contactIds: ["x"] } }],
  ])("answers 400 for %s instead of messaging everyone", async (_label, body) => {
    await createContact(workspace);
    expect((await create(body)).status).toBe(400);
  });

  it("counts only for owners and admins of the channel's own workspace", async () => {
    const body = { channelId: workspace.channelId, audience: { mode: "all" } };
    expect((await api.request("POST", "/api/campaigns/audience", { body })).status).toBe(401);
    const agent = tokenFor(workspace.tenantId, await createUser(workspace.tenantId, "agent"), "agent");
    expect((await count(body, agent)).status).toBe(403);
    expect((await count(body, other.auth)).status).toBe(404);
    expect((await count({ channelId: workspace.channelId })).status).toBe(400);
  });
});

describe("launch checks (S4)", () => {
  const audienceOf = async () => ({ mode: "manual", contactIds: [(await createContact(workspace)).id] });
  const textFlow: FlowDefinition = {
    entryNodeId: "a",
    nodes: [{ id: "a", type: "message", text: "Hi" }],
  };

  it("does not launch a text drip, and warns when it is saved", async () => {
    const created = await create({
      type: "drip",
      audience: await audienceOf(),
      definition: { steps: [{ delayHours: 0, template: { name: "sale", language: "en" } }, { delayHours: 1, text: "Hi" }] },
    });
    expect(created.status).toBe(201);
    expect(created.body.launch_problem).toMatch(/Step 2 is plain text/);
    const sent = await send(created.body.id);
    expect(sent.status).toBe(400);
    expect(sent.body.error).toMatch(/Step 2 is plain text/);
    const [row] = await query<{ status: string }>("SELECT status FROM campaigns WHERE id = $1", [created.body.id]);
    expect(row.status).toBe("draft");
  });

  it("does not launch a flow that opens with text", async () => {
    const flowId = await createPublishedFlow(workspace, textFlow);
    const created = await create({ type: "flow", audience: await audienceOf(), definition: { flowId } });
    expect(created.body.launch_problem).toMatch(/plain text/);
    expect((await send(created.body.id)).status).toBe(400);
  });

  it("launches a drip of approved templates with one lookup, however many contacts", async () => {
    const contacts = await Promise.all([1, 2, 3].map(() => createContact(workspace)));
    const { body } = await create({
      type: "drip",
      audience: { mode: "manual", contactIds: contacts.map((c) => c.id) },
      definition: { steps: [{ delayHours: 0, template: { name: "greeting", language: "en", params: { "1": "{{name}}" } } }] },
    });
    expect((await send(body.id)).status).toBe(200);
    await runCampaignWorker(workspace);
    expect(sentTo(contacts[0].phone)[0]).toMatchObject({ templateName: "greeting", templateParams: { "1": "Priya" } });
    expect(sentMessages).toHaveLength(3);
    expect(metaCalls).toBe(4); // two pages for the check, and two once for the wording kept with the messages
  });

  it("continues a text drip that was already running", async () => {
    const { body } = await create({
      type: "drip",
      audience: await audienceOf(),
      definition: { steps: [{ delayHours: 0, text: "Hi" }] },
    });
    await query("UPDATE campaigns SET status = 'paused' WHERE id = $1", [body.id]);
    const resumed = await api.request("POST", `/api/campaigns/${body.id}/resume`, { auth: workspace.auth });
    expect(resumed.status).toBe(200);
  });

  it.each([
    ["is not approved", { templateName: "sale" }, { paused: true }, /not approved \(status: paused\)/],
    ["does not exist", { templateName: "gone" }, {}, /does not exist/],
    ["exists only in another language", { templateName: "sale", templateLanguage: "hi" }, {}, /does not exist/],
    ["lacks a value", { templateName: "greeting", templateParams: { "1": " " } }, {}, /needs a value for \{\{1\}\}/],
    ["cannot be checked", { templateName: "sale" }, { down: true }, /Could not check the template/],
  ])("does not launch when the template %s", async (_label, definition, situation: { paused?: boolean; down?: boolean }, error) => {
    if (situation.paused) metaTemplates[0].status = "PAUSED";
    if (situation.down) metaStatus = 500;
    const { body } = await create({ audience: await audienceOf(), definition });
    const sent = await send(body.id);
    expect(sent.status).toBe(400);
    expect(sent.body.error).toMatch(error);
  });

  it("rejects drip media that belongs to another workspace", async () => {
    const template = { name: "sale", language: "en", headerType: "IMAGE", mediaStorageKey: `${other.tenantId}/media/a.png` };
    const { status } = await create({
      type: "drip",
      audience: await audienceOf(),
      definition: { steps: [{ delayHours: 0, template }] },
    });
    expect(status).toBe(400);
  });

  it("finds the first message on every path, also in a flow that loops", () => {
    const flow: FlowDefinition = {
      entryNodeId: "wait",
      nodes: [
        { id: "wait", type: "wait", duration: 1, unit: "hours", next: "if" },
        {
          id: "if",
          type: "condition",
          variable: "x",
          branches: [{ operator: "equals", value: "1", next: "tpl" }],
          default: "text",
        },
        { id: "tpl", type: "template", templateName: "sale", next: "text" },
        { id: "text", type: "message", text: "Hi", next: "wait" },
      ] as FlowDefinition["nodes"],
    };
    const found = findFirstMessages(flow);
    expect(found.templates.map((n) => n.id)).toEqual(["tpl"]);
    expect(found.textNodes.map((n) => n.id)).toEqual(["text"]);
  });
});

describe("template values (S8)", () => {
  const params = (value: string) => ({ templateName: "greeting", templateLanguage: "en", templateParams: { "1": value } });

  it("uses the fallback for a blank name, and the name when there is one", async () => {
    const [blank, named] = await Promise.all([
      createContact(workspace, { name: "" }),
      createContact(workspace, { name: "Asha" }),
    ]);
    const { body } = await create({
      audience: { mode: "manual", contactIds: [blank.id, named.id] },
      definition: params("{{name|there}}"),
    });
    expect((await send(body.id)).status).toBe(202);
    await runCampaignWorker(workspace);
    expect(sentTo(blank.phone)[0].templateParams).toEqual({ "1": "there" });
    expect(sentTo(named.phone)[0].templateParams).toEqual({ "1": "Asha" });
  });

  it("does not send to a contact whose value is missing, and says why", async () => {
    const blank = await createContact(workspace, { name: "" });
    const { body } = await create({
      audience: { mode: "manual", contactIds: [blank.id] },
      definition: params("{{name}}"),
    });
    await send(body.id);
    await runCampaignWorker(workspace);
    expect(sentTo(blank.phone)).toHaveLength(0);
    const [row] = await query("SELECT status, error_code, last_error FROM campaign_recipients WHERE campaign_id = $1", [
      body.id,
    ]);
    expect(row).toEqual({
      status: "failed",
      error_code: "MISSING_TEMPLATE_VALUE",
      last_error: "Not sent: the template value {{1}} is empty for this contact",
    });
  });

  it.each([
    ["{{name}}", { name: "Asha" }, "Asha"],
    ["{{ name | there }}", { name: "  " }, "there"],
    ["{{a.b|x}}", { a: { b: 0 } }, "0"],
    ["{{a.b|x}}", { a: null }, "x"],
    ["Hi {{missing}}!", {}, "Hi !"],
    ["{{missing|}}", {}, ""],
  ])("fills %s", (template, vars, expected) => {
    expect(interpolate(template, vars)).toBe(expected);
  });
});
