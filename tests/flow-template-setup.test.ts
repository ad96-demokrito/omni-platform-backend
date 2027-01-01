import { randomUUID } from "crypto";
import { createServer } from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { handleDeliveryStatusCallback, resumeDelayedFlow, runFlowForConversation } from "../src/modules/flows/flow-engine-runner";
import { publishFlow } from "../src/modules/flows/flows.service";
import type { FlowDefinition, FlowNode } from "../src/modules/flows/flows.types";
import { delayedJobs, sentMessages, sentTo } from "./support/fakes";
import {
  createContact,
  createConversation,
  createPublishedFlow,
  createWorkspace,
  listen,
  runCampaignWorker,
  startApi,
  TestApi,
  TestContact,
  Workspace,
} from "./support/fixtures";

const orderTemplate = (body = "Hi {{1}} from {{2}}.") => ({
  id: "order",
  name: "order",
  language: "en",
  status: "APPROVED",
  components: [
    { type: "BODY", text: body },
    { type: "BUTTONS", buttons: [{ type: "URL", text: "Track", url: "https://a.test/{{1}}" }] },
  ],
});
let templates = [orderTemplate()];
const meta = createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: templates }));
});

let api: TestApi;
let workspace: Workspace;
let other: Workspace;
let contact: TestContact;
let conversationId: string;

beforeAll(async () => {
  vi.stubEnv("META_GRAPH_API_BASE_URL", await listen(meta));
  api = await startApi();
});
beforeEach(async () => {
  templates = [orderTemplate()];
  [workspace, other] = await Promise.all([createWorkspace(), createWorkspace()]);
  await query(`UPDATE channels SET credentials = credentials || '{"wabaId":"waba"}'::jsonb WHERE id = ANY($1::uuid[])`, [
    [workspace.channelId, other.channelId],
  ]);
  contact = await createContact(workspace, { name: "Asha" });
  conversationId = await createConversation(workspace, contact);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await api.close();
  meta.closeAllConnections();
  meta.close();
});

const call = (method: string, url: string, body?: unknown, auth = workspace.auth) => api.request(method, url, { auth, body });
const saveSetup = async (city: string, owner = workspace) => {
  const { status } = await call(
    "PUT",
    `/api/channels/${owner.channelId}/templates/order/en/setup`,
    { params: { "1": "{{name|there}}", "2": city }, buttonParams: [{ index: 0, subType: "url", param: "x" }] },
    owner.auth
  );
  expect(status).toBe(200);
};
const setContact = (attributes: object, name = "Asha") =>
  query("UPDATE contacts SET attributes = $2, name = $3 WHERE id = $1", [contact.id, attributes, name]);

const follow = (extra: object = {}): FlowNode => ({
  id: "t",
  type: "template",
  templateName: "order",
  language: "en",
  useTemplateSetup: true,
  ...extra,
});
/** start -> wait -> start again, so a change can be made between two sends. */
const twice = (node: FlowNode): FlowDefinition => ({
  entryNodeId: "a",
  nodes: [
    { ...node, id: "a", next: "w" } as FlowNode,
    { id: "w", type: "wait", duration: 1, durationUnit: "hours", next: "b" },
    { ...node, id: "b", next: "e" } as FlowNode,
    { id: "e", type: "end" },
  ],
});
const run = (flowId: string) =>
  runFlowForConversation({ tenantId: workspace.tenantId, conversationId, defaultFlowId: flowId, incomingText: "hi" });
const sentValues = () => sentTo(contact.phone).map((m) => m.templateParams);
const runStatus = async () =>
  (await queryOne<{ status: string }>("SELECT status FROM flow_runs WHERE conversation_id = $1", [conversationId]))?.status;

describe("a flow node that follows its template", () => {
  it("sends the values as they are at each send", async () => {
    await saveSetup("{{city}}");
    const field = await call("POST", "/api/contact-fields", { key: "city", defaultValue: "your city" });
    await run(await createPublishedFlow(workspace, twice(follow())));
    expect(sentTo(contact.phone)[0]).toMatchObject({
      templateName: "order",
      templateParams: { "1": "Asha", "2": "your city" },
      buttonParams: [{ index: 0, subType: "url", param: "x" }],
    });

    await call("PATCH", `/api/contact-fields/${field.body.id}`, { defaultValue: "your town" });
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(sentValues()[1]).toEqual({ "1": "Asha", "2": "your town" });
  });

  it("uses a changed setup, while a node with its own values does not", async () => {
    await saveSetup("old");
    await run(await createPublishedFlow(workspace, twice(follow())));
    const ownContact = await createContact(workspace);
    const own = follow({ useTemplateSetup: false, templateParams: { "1": "You", "2": "own" }, buttonParams: undefined });
    await runFlowForConversation({
      tenantId: workspace.tenantId,
      conversationId: await createConversation(workspace, ownContact),
      defaultFlowId: await createPublishedFlow(workspace, twice(own)),
    });
    await saveSetup("new");
    for (const job of [...delayedJobs]) await resumeDelayedFlow(job.data);
    expect(sentValues().map((v) => v?.["2"])).toEqual(["old", "new"]);
    expect(sentTo(ownContact.phone).map((m) => m.templateParams?.["2"])).toEqual(["own", "own"]);
  });

  it("is not sent without saved values of this workspace, but the messages before it are", async () => {
    await saveSetup("secret", other);
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "m",
      nodes: [{ id: "m", type: "message", text: "Hello", next: "t" }, follow()],
    });
    await expect(run(flowId)).rejects.toThrow(/"order" \(en\) has no saved values/);
    expect(sentTo(contact.phone).map((m) => m.text)).toEqual(["Hello"]);
    expect(await runStatus()).toBe("failed");
  });

  it("can only be published once the template has values", async () => {
    const flowId = await createPublishedFlow(workspace, { entryNodeId: "t", nodes: [follow()] });
    await query("UPDATE flows SET status = 'draft' WHERE id = $1", [flowId]);
    const publish = () => publishFlow(workspace.tenantId, flowId, { userId: randomUUID() });
    await saveSetup("x", other);
    expect(await publish()).toMatchObject({ ok: false, reason: "invalid", errors: [expect.stringContaining("no saved values")] });
    await saveSetup("x");
    expect(await publish()).toMatchObject({ ok: true });
  });
});

describe("the contact's values in a flow (BUG-026)", () => {
  const text = (id: string, next: string): FlowNode => ({ id, type: "message", text: "{{name}}, {{contact.city}}, {{size}}", next });

  it("are read again after a wait, and the flow's own answers win", async () => {
    await setContact({ city: "Pune", size: "S" });
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "q",
      nodes: [
        { id: "q", type: "input", prompt: "Size?", saveAs: "size", next: "a" },
        text("a", "w"),
        { id: "w", type: "wait", duration: 1, durationUnit: "hours", next: "b" },
        text("b", "e"),
        { id: "e", type: "end" },
      ],
    });
    await run(flowId);
    await runFlowForConversation({ tenantId: workspace.tenantId, conversationId, defaultFlowId: flowId, incomingText: "L" });
    await setContact({ city: "Delhi", size: "M" }, "Asha K");
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(sentTo(contact.phone).map((m) => m.text)).toEqual(["Size?", "Asha, Pune, L", "Asha K, Delhi, L"]);
  });

  it("are read again after a delivery receipt", async () => {
    await saveSetup("{{city|nowhere}}");
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "a",
      nodes: [{ id: "a", type: "message", text: "Hello", waitForDelivery: true, next: "t" }, follow()],
    });
    await run(flowId);
    await setContact({ city: "Delhi" });
    await handleDeliveryStatusCallback({
      tenantId: workspace.tenantId,
      conversationId,
      providerMessageId: "x",
      status: "delivered",
    });
    expect(sentValues()[1]).toEqual({ "1": "Asha", "2": "Delhi" });
  });
});

describe("campaigns", () => {
  const create = async (type: string, definition: object) => {
    const { status, body } = await call("POST", "/api/campaigns", {
      name: "C",
      type,
      channelId: workspace.channelId,
      audience: { mode: "all" },
      definition,
    });
    expect(status).toBe(201);
    return body as { id: string; launch_problem?: string };
  };
  const launch = (id: string) => call("POST", `/api/campaigns/${id}/send`);

  it("can start a following flow only when its template has complete values", async () => {
    const flowId = await createPublishedFlow(workspace, { entryNodeId: "t", nodes: [follow()] });
    const campaign = await create("flow", { flowId });
    expect(campaign.launch_problem).toContain("no saved values");
    const refused = await launch(campaign.id);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error).toContain("no saved values");

    await saveSetup("Pune");
    templates = [orderTemplate("Hi {{1}} from {{2}} and {{3}}.")];
    expect((await launch(campaign.id)).body.error).toContain("needs a value for {{3}}");
    templates = [orderTemplate()];
    expect((await launch(campaign.id)).status).toBeLessThan(300);
    await runCampaignWorker(workspace);
    expect(sentValues()).toEqual([{ "1": "Asha", "2": "Pune" }]);
  });

  it("keep their own values in later steps, but use the contact's latest value", async () => {
    await saveSetup("{{city|old}}");
    const template = {
      name: "order",
      language: "en",
      params: { "1": "{{name|there}}", "2": "{{city|old}}" },
      buttonParams: [{ index: 0, subType: "url", param: "x" }],
    };
    const { id } = await create("drip", { steps: [{ delayHours: 0, template }, { delayHours: 1, template }, { delayHours: 1, template }] });
    expect((await launch(id)).status).toBeLessThan(300);
    const nextStep = async () => {
      await query("UPDATE campaign_recipients SET next_send_at = now() - interval '1 minute' WHERE campaign_id = $1", [id]);
      await runCampaignWorker(workspace);
    };
    await runCampaignWorker(workspace);
    await saveSetup("new");
    await nextStep();
    await setContact({ city: "Delhi" });
    await nextStep();
    expect(sentValues().map((v) => v?.["2"])).toEqual(["old", "old", "Delhi"]);
    expect(sentMessages).toHaveLength(3);
  });
});
