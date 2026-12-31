import { randomUUID } from "crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { redis } from "../src/db/redis";
import { resumeDelayedFlow, runFlowForConversation } from "../src/modules/flows/flow-engine-runner";
import type { FlowDefinition } from "../src/modules/flows/flows.types";
import { delayedJobs, onSend, sentTo } from "./support/fakes";
import {
  createContact,
  createConversation,
  createPublishedFlow,
  createWorkspace,
  setDefaultFlow,
  startApi,
  TestApi,
  TestContact,
  Workspace,
} from "./support/fixtures";

let api: TestApi;
let workspace: Workspace;
let contact: TestContact;
let conversationId: string;

beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());
beforeEach(async () => {
  workspace = await createWorkspace();
  contact = await createContact(workspace);
  conversationId = await createConversation(workspace, contact);
});

/** message -> wait 1 hour -> message, with the ids every starter flow reuses. */
const waitFlow = (name: string): FlowDefinition => ({
  entryNodeId: "node_1",
  nodes: [
    { id: "node_1", type: "message", text: `${name} start`, next: "node_2" },
    { id: "node_2", type: "wait", duration: 1, durationUnit: "hours", next: "node_3" },
    { id: "node_3", type: "message", text: `${name} after wait`, next: "node_4" },
    { id: "node_4", type: "input", prompt: `${name} question`, saveAs: "answer", next: "node_5" },
    { id: "node_5", type: "end" },
  ],
});

const start = (flowId: string, incomingText = "hi") =>
  runFlowForConversation({
    tenantId: workspace.tenantId,
    conversationId,
    defaultFlowId: flowId,
    incomingText,
  });

const texts = () => sentTo(contact.phone).map((m) => m.text);
const say = (body: string) => api.inbound(workspace, contact, { type: "text", text: { body } });
const runs = () =>
  query<{ flow_id: string; status: string }>(
    "SELECT flow_id, status FROM flow_runs WHERE conversation_id = $1 ORDER BY created_at",
    [conversationId]
  );

describe("STOP and flows (S5)", () => {
  it("ends the running flow, so its wait timer sends nothing", async () => {
    await start(await createPublishedFlow(workspace, waitFlow("A")));
    expect(texts()).toEqual(["A start"]);

    expect(await say("STOP")).toBe(200);
    expect((await runs()).map((r) => r.status)).toEqual(["completed"]);
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toEqual(["A start"]);
  });

  it("starts no flow for the STOP message, but answers a customer who writes again", async () => {
    await setDefaultFlow(workspace, await createPublishedFlow(workspace, waitFlow("Bot")));
    await say("STOP");
    // The webhook answers before a flow would finish, so give a wrongly started one time to show up.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await runs()).toHaveLength(0);
    expect(texts()).toEqual([]);

    await say("Where is my order?");
    await vi.waitFor(() => expect(texts()).toEqual(["Bot start"]));
    await vi.waitFor(async () => expect(await runs()).toMatchObject([{ status: "running" }]));
  });

  it("blocks a delayed step even when the opt-out did not end the run", async () => {
    await start(await createPublishedFlow(workspace, waitFlow("A")));
    await query("UPDATE contacts SET opt_in_status = 'opted_out' WHERE id = $1", [contact.id]);
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toEqual(["A start"]);
    expect((await runs())[0].status).toBe("failed");
  });

  it("stops between two messages of the same pass", async () => {
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "node_1",
      nodes: [
        { id: "node_1", type: "message", text: "One", next: "node_2" },
        { id: "node_2", type: "message", text: "Two", next: "node_3" },
        { id: "node_3", type: "end" },
      ],
    });
    onSend(async (message) => {
      if (message.text === "One") await say("STOP");
    });
    await start(flowId);
    expect(texts()).toEqual(["One"]);
  });

  it("still lets a person reply", async () => {
    await say("STOP");
    const { status } = await api.request("POST", `/api/conversations/${conversationId}/messages`, {
      auth: workspace.auth,
      body: { text: "You are unsubscribed." },
    });
    expect(status).toBe(201);
    expect(texts()).toEqual(["You are unsubscribed."]);
  });
});

describe("wait timers belong to one run (S7)", () => {
  it("continues the flow that asked for the timer", async () => {
    await start(await createPublishedFlow(workspace, waitFlow("A")));
    expect(delayedJobs).toHaveLength(1);
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toEqual(["A start", "A after wait", "A question"]);
  });

  it("does nothing once another flow is running", async () => {
    const [a, b] = await Promise.all([
      createPublishedFlow(workspace, waitFlow("A")),
      createPublishedFlow(workspace, waitFlow("B")),
    ]);
    await start(a);
    await query("UPDATE flow_runs SET status = 'completed' WHERE conversation_id = $1", [conversationId]);
    await start(b);

    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toEqual(["A start", "B start"]);
    await resumeDelayedFlow(delayedJobs[1].data);
    expect(texts()).toEqual(["A start", "B start", "B after wait", "B question"]);
  });

  it("does nothing when it fires a second time", async () => {
    await start(await createPublishedFlow(workspace, waitFlow("A")));
    await resumeDelayedFlow(delayedJobs[0].data);
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toHaveLength(3);
  });

  it("keeps the original timer when the customer writes during the wait", async () => {
    const flowId = await createPublishedFlow(workspace, waitFlow("A"));
    await start(flowId);
    await start(flowId, "are you there?");
    expect(delayedJobs).toHaveLength(1);
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toEqual(["A start", "A after wait", "A question"]);
  });

  it("honours a timer queued before the deploy, which has no token", async () => {
    await start(await createPublishedFlow(workspace, waitFlow("A")));
    await query("UPDATE flow_runs SET variables = variables - '_resume_token' WHERE conversation_id = $1", [
      conversationId,
    ]);
    const { resumeToken: _unused, ...oldJob } = delayedJobs[0].data;
    await resumeDelayedFlow(oldJob);
    expect(texts()).toHaveLength(3);
  });

  it("asks to be retried when the conversation is busy, instead of losing the timer", async () => {
    await start(await createPublishedFlow(workspace, waitFlow("A")));
    const lock = `flow-lock:${conversationId}`;
    await redis.set(lock, "someone-else", { PX: 10_000 });
    await expect(resumeDelayedFlow(delayedJobs[0].data)).rejects.toThrow(/busy/);
    await redis.del(lock);
    await resumeDelayedFlow(delayedJobs[0].data);
    expect(texts()).toHaveLength(3);
  });
});

describe("a failing step ends its run (S12)", () => {
  it("when the step itself throws", async () => {
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "node_1",
      nodes: [
        { id: "node_1", type: "template", templateName: "broken", carouselCards: { not: "a list" } } as never,
      ],
    });
    await expect(start(flowId)).rejects.toThrow();
    expect((await runs()).map((r) => r.status)).toEqual(["failed"]);
  });

  it("when a message sent after a delivery receipt is refused", async () => {
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "node_1",
      nodes: [
        { id: "node_1", type: "message", text: "First", waitForDelivery: true, next: "node_2" },
        { id: "node_2", type: "message", text: "Second", next: "node_3" },
        { id: "node_3", type: "end" },
      ],
    });
    const outcome = await start(flowId);
    const wamid = outcome.status === "sent" ? outcome.providerMessageId : undefined;
    onSend(() => {
      throw new Error("Meta refused the message");
    });

    const { handleDeliveryStatusCallback } = await import("../src/modules/flows/flow-engine-runner");
    await expect(
      handleDeliveryStatusCallback({
        tenantId: workspace.tenantId,
        conversationId,
        providerMessageId: wamid ?? randomUUID(),
        status: "delivered",
      })
    ).rejects.toThrow("Meta refused");
    expect((await runs()).map((r) => r.status)).toEqual(["failed"]);
    expect(await queryOne("SELECT 1 FROM flow_runs WHERE conversation_id = $1 AND status = 'running'", [conversationId])).toBeNull();
  });
});
