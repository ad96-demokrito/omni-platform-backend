import { readFileSync } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pool, query, queryOne } from "../src/db/pool";
import { claimNextRecipient } from "../src/modules/campaigns/campaign-queue";
import { sendCampaignBatch, sweepCampaigns } from "../src/modules/campaigns/campaign-worker";
import { ChannelSendError } from "../src/modules/channels/send-error";
import type { FlowDefinition } from "../src/modules/flows/flows.types";
import { campaignJobs, onSend, sentMessages, sentTo } from "./support/fakes";
import {
  createContact,
  createPublishedFlow,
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

beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());
beforeEach(async () => {
  workspace = await createWorkspace();
});

const contactsOf = (owner: Workspace, count: number) =>
  Promise.all(Array.from({ length: count }, () => createContact(owner)));

async function createCampaign(
  contacts: TestContact[],
  extra: Record<string, unknown> = {},
  owner = workspace
): Promise<string> {
  const { status, body } = await api.request("POST", "/api/campaigns", {
    auth: owner.auth,
    body: {
      channelId: owner.channelId,
      name: `Campaign ${randomUUID()}`,
      type: "broadcast",
      contactIds: contacts.map((c) => c.id),
      definition: { templateName: "sale", templateLanguage: "en" },
      ...extra,
    },
  });
  expect(status, JSON.stringify(body)).toBe(201);
  return body.id;
}

const act = (id: string, action: string, auth: string | undefined = workspace.auth) =>
  api.request("POST", `/api/campaigns/${id}/${action}`, { auth });

async function launch(contacts: TestContact[], extra: Record<string, unknown> = {}, owner = workspace) {
  const id = await createCampaign(contacts, extra, owner);
  expect((await act(id, "send", owner.auth)).status).toBe(202);
  return id;
}

const statusOf = async (id: string) =>
  (await queryOne<{ status: string }>("SELECT status FROM campaigns WHERE id = $1", [id]))!.status;

interface RecipientRow {
  status: string;
  error_code: string | null;
  attempts: number;
  current_step: number;
  wait_seconds: number;
}
const recipients = (id: string) =>
  query<RecipientRow>(
    `SELECT status, error_code, attempts, current_step,
            EXTRACT(EPOCH FROM next_send_at - now())::int AS wait_seconds
     FROM campaign_recipients WHERE campaign_id = $1 ORDER BY status, id`,
    [id]
  );
const makeDue = (id: string) =>
  query("UPDATE campaign_recipients SET next_send_at = now() WHERE campaign_id = $1 AND status = 'pending'", [id]);

const rateLimited = () =>
  new ChannelSendError("slow down", { outcome: "retryable", providerCode: "130429", affectsChannel: true });
const timedOut = () => new ChannelSendError("timed out", { outcome: "unknown" });

describe("sending from the queue (S2)", () => {
  it("answers 202 before anything is sent, then the worker sends and completes the campaign", async () => {
    const contacts = await contactsOf(workspace, 3);
    const id = await createCampaign(contacts);
    const { status, body } = await act(id, "send");

    expect(status).toBe(202);
    expect(body).toEqual({ sent: 0, failed: 0, queued: 3 });
    expect(sentMessages).toHaveLength(0);
    expect(campaignJobs).toEqual([{ tenantId: workspace.tenantId, channelId: workspace.channelId }]);

    await runCampaignWorker(workspace);
    for (const contact of contacts) expect(sentTo(contact.phone)).toHaveLength(1);
    expect(await statusOf(id)).toBe("completed");
  });

  it("finishes after a crash in the middle, and never repeats the interrupted message", async () => {
    const contacts = await contactsOf(workspace, 3);
    const id = await launch(contacts);

    // The process dies right after claiming: the row stays 'processing' and nobody knows if Meta got the message.
    const interrupted = await claimNextRecipient(workspace.tenantId, workspace.channelId);
    await sweepCampaigns(); // the restarted process, with an empty Redis
    expect(campaignJobs).toContainEqual({ tenantId: workspace.tenantId, channelId: workspace.channelId });
    await runCampaignWorker(workspace);

    expect(sentMessages).toHaveLength(2);
    expect(sentTo(interrupted!.external_id)).toHaveLength(0);
    expect(await statusOf(id)).toBe("sending"); // still waiting for the interrupted one

    await query("UPDATE campaign_recipients SET claimed_at = now() - interval '16 minutes' WHERE id = $1", [
      interrupted!.id,
    ]);
    await sweepCampaigns();
    await runCampaignWorker(workspace);
    expect(sentTo(interrupted!.external_id)).toHaveLength(0);
    expect((await recipients(id)).filter((r) => r.error_code === "OUTCOME_UNKNOWN")).toHaveLength(1);
    expect(await statusOf(id)).toBe("partially_failed");
  });

  it("messages each contact once when two workers run on the same channel", async () => {
    const contacts = await contactsOf(workspace, 4);
    const id = await launch(contacts);
    await Promise.all([sendCampaignBatch(workspace), sendCampaignBatch(workspace)]);
    await runCampaignWorker(workspace);
    expect(sentMessages).toHaveLength(4);
    expect(await statusOf(id)).toBe("completed");
  });

  it("gives two claims at the same moment two different recipients", async () => {
    await launch(await contactsOf(workspace, 2));
    const claim = () => claimNextRecipient(workspace.tenantId, workspace.channelId);
    const claims = await Promise.all([claim(), claim(), claim()]);
    const ids = claims.filter((c) => c !== null).map((c) => c.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("lets two workspaces make progress at the same time", async () => {
    const other = await createWorkspace();
    const mine = await launch(await contactsOf(workspace, 25)); // more than one batch
    const theirs = await launch(await contactsOf(other, 1), {}, other);

    const [moreMine, moreTheirs] = await Promise.all([sendCampaignBatch(workspace), sendCampaignBatch(other)]);
    expect([moreMine, moreTheirs]).toEqual([true, false]);
    expect(await statusOf(theirs)).toBe("completed");
    expect(await statusOf(mine)).toBe("sending");
  }, 30_000);

  it("pauses instead of failing everyone when the channel was disconnected", async () => {
    const id = await launch(await contactsOf(workspace, 2));
    await query("UPDATE channels SET status = 'disconnected' WHERE id = $1", [workspace.channelId]);
    await runCampaignWorker(workspace);
    expect(await statusOf(id)).toBe("paused");
    expect((await recipients(id)).map((r) => r.status)).toEqual(["pending", "pending"]);
    expect((await act(id, "resume")).status).toBe(400);
  });

  it("schedules drip steps through the same worker", async () => {
    const contact = await createContact(workspace);
    await api.inbound(workspace, contact, { type: "text", text: { body: "Hello" } });
    const id = await createCampaign([contact], {
      type: "drip",
      definition: { steps: [{ delayHours: 0, template: { name: "one", language: "en" } }, { delayHours: 2, template: { name: "two", language: "en" } }] },
    });
    expect((await act(id, "send")).body).toMatchObject({ started: true, scheduled: 1 });

    await runCampaignWorker(workspace);
    expect(await recipients(id)).toMatchObject([{ status: "pending", current_step: 1, attempts: 0 }]);
    expect((await recipients(id))[0].wait_seconds).toBeGreaterThan(7100);

    await makeDue(id);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone).map((m) => m.templateName)).toEqual(["one", "two"]);
    expect(await statusOf(id)).toBe("completed");
  });
});

describe("send errors (S11)", () => {
  it("delays a rate-limited recipient, rests the channel, and gives up after five retries", async () => {
    const id = await launch(await contactsOf(workspace, 2));
    onSend(() => {
      throw rateLimited();
    });

    expect(await sendCampaignBatch(workspace)).toBe(false);
    const delayed = (await recipients(id)).find((r) => r.attempts === 1)!;
    expect(delayed).toMatchObject({ status: "pending", error_code: "130429" });
    expect(delayed.wait_seconds).toBeGreaterThan(50);
    expect((await recipients(id)).filter((r) => r.attempts === 0)).toHaveLength(1); // the other one was not tried

    await query(
      "UPDATE campaign_recipients SET attempts = 5, next_send_at = now() WHERE campaign_id = $1",
      [id]
    );
    await sendCampaignBatch(workspace);
    await sendCampaignBatch(workspace);
    expect(await recipients(id)).toMatchObject([
      { status: "failed", error_code: "130429", attempts: 6 },
      { status: "failed", error_code: "130429", attempts: 6 },
    ]);
    expect(await statusOf(id)).toBe("failed");
  });

  it("sends a delayed message once when the limit is over", async () => {
    const contact = await createContact(workspace);
    const id = await launch([contact]);
    let refusals = 1;
    onSend(() => {
      if (refusals-- > 0) throw rateLimited();
    });
    await runCampaignWorker(workspace);
    await makeDue(id);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone)).toHaveLength(1);
    expect(await recipients(id)).toMatchObject([{ status: "sent", error_code: null }]);
  });

  it("never sends again after a timeout, not even with Retry failed", async () => {
    const id = await launch([await createContact(workspace)]);
    let calls = 0;
    onSend(() => {
      calls++;
      throw timedOut();
    });
    await runCampaignWorker(workspace);
    await sweepCampaigns();
    await runCampaignWorker(workspace);
    expect(calls).toBe(1);
    expect(await recipients(id)).toMatchObject([{ status: "failed", error_code: "OUTCOME_UNKNOWN" }]);
    expect((await act(id, "retry-failed")).status).toBe(409);
  });

  const twoMessageFlow: FlowDefinition = {
    entryNodeId: "a",
    nodes: [
      { id: "a", type: "template", templateName: "first", next: "b" },
      { id: "b", type: "message", text: "Second", next: "end" },
      { id: "end", type: "end" },
    ],
  };

  it("retries a flow only when none of its messages went out", async () => {
    const flowId = await createPublishedFlow(workspace, twoMessageFlow);
    const contacts = await contactsOf(workspace, 2);
    for (const contact of contacts) {
      await api.inbound(workspace, contact, { type: "text", text: { body: "Hello" } });
    }
    const [early, late] = contacts;
    const id = await launch(contacts, { type: "flow", definition: { flowId } });
    onSend((message) => {
      const refusedAt = message.toExternalContactId === early.phone ? "first" : "Second";
      if ((message.templateName ?? message.text) === refusedAt) {
        throw new ChannelSendError("wait", { outcome: "retryable", providerCode: "131056" });
      }
    });

    await runCampaignWorker(workspace);
    expect(await recipients(id)).toMatchObject([
      { status: "failed", error_code: "PARTIALLY_SENT" },
      { status: "pending", error_code: "131056" },
    ]);
    expect(sentTo(late.phone).map((m) => m.templateName)).toEqual(["first"]);

    onSend(() => undefined);
    await makeDue(id);
    await runCampaignWorker(workspace);
    expect(sentTo(early.phone).map((m) => m.templateName ?? m.text)).toEqual(["first", "Second"]);
    expect((await act(id, "retry-failed")).status).toBe(409);
  });
});

describe("pause, resume, cancel and retry", () => {
  it("stops with the message in progress and continues where it stopped", async () => {
    const contacts = await contactsOf(workspace, 4);
    const id = await launch(contacts);
    onSend(async () => {
      if (sentMessages.length === 1) expect((await act(id, "pause")).status).toBe(200);
    });
    await runCampaignWorker(workspace);
    expect(sentMessages).toHaveLength(2);
    expect(await statusOf(id)).toBe("paused");
    await sweepCampaigns();
    await runCampaignWorker(workspace);
    expect(sentMessages).toHaveLength(2);

    expect((await act(id, "resume")).status).toBe(200);
    onSend(() => undefined);
    await runCampaignWorker(workspace);
    for (const contact of contacts) expect(sentTo(contact.phone)).toHaveLength(1);
    expect(await statusOf(id)).toBe("completed");
  });

  it("cancels for good, including a recipient that would have been retried", async () => {
    const id = await launch(await contactsOf(workspace, 3));
    onSend(async () => {
      expect((await act(id, "cancel")).body).toEqual({ status: "cancelled", notSent: 2 });
      throw rateLimited();
    });
    await runCampaignWorker(workspace);

    expect((await recipients(id)).map((r) => [r.status, r.error_code])).toEqual(
      Array(3).fill(["failed", "CANCELLED"])
    );
    expect(await statusOf(id)).toBe("cancelled");
    for (const action of ["resume", "pause", "cancel", "retry-failed", "send"]) {
      expect((await act(id, action)).status, action).toBe(409);
    }
    expect(sentMessages).toHaveLength(0);
  });

  it("retries failed contacts, but not those who opted out or may have received it", async () => {
    const contacts = await contactsOf(workspace, 4);
    const [ok, refused, unknown, optedOut] = contacts;
    const id = await launch(contacts);
    onSend((message) => {
      if (message.toExternalContactId === unknown.phone) throw timedOut();
      if (message.toExternalContactId !== ok.phone) {
        throw new ChannelSendError("not on WhatsApp", { outcome: "refused", providerCode: "131026" });
      }
    });
    await runCampaignWorker(workspace);
    expect(await statusOf(id)).toBe("partially_failed");
    await query("UPDATE contacts SET opt_in_status = 'opted_out' WHERE id = $1", [optedOut.id]);

    onSend(() => undefined);
    const { status, body } = await act(id, "retry-failed");
    expect(status).toBe(202);
    expect(body).toEqual({ status: "sending", retried: 1, skipped: 2 });
    await runCampaignWorker(workspace);
    expect(contacts.map((c) => sentTo(c.phone).length)).toEqual([1, 1, 0, 0]);
    expect(sentTo(refused.phone)).toHaveLength(1);
  });

  it("is limited to owners and admins of the same workspace, and records who did it", async () => {
    const other = await createWorkspace();
    const agent = tokenFor(workspace.tenantId, await createUser(workspace.tenantId, "agent"), "agent");
    const id = await launch([await createContact(workspace)]);
    for (const action of ["pause", "resume", "cancel", "retry-failed"]) {
      expect((await api.request("POST", `/api/campaigns/${id}/${action}`)).status, action).toBe(401);
      expect((await act(id, action, agent)).status, action).toBe(403);
      expect((await act(id, action, other.auth)).status, action).toBe(404);
      expect((await act("not-a-uuid", action)).status, action).toBe(404);
    }
    expect(await statusOf(id)).toBe("sending");

    await act(id, "pause");
    const audit = await query<{ action: string }>("SELECT action FROM audit_logs WHERE resource_id = $1", [id]);
    expect(audit.map((row) => row.action)).toEqual(["campaign.pause"]);
  });

  it("counts the message being sent as still in the queue", async () => {
    const id = await launch(await contactsOf(workspace, 2));
    await claimNextRecipient(workspace.tenantId, workspace.channelId);
    const { body } = await api.request("GET", `/api/campaigns/${id}/analytics`, { auth: workspace.auth });
    expect(body.metrics).toMatchObject({ totalRecipients: 2, pendingCount: 2 });
    const list = await api.request("GET", `/api/campaigns/${id}/recipients?status=pending`, { auth: workspace.auth });
    expect(list.body.total).toBe(2);
  });
});

describe("migration 032", () => {
  const sql = readFileSync(path.join(__dirname, "../migrations/032_campaign_send_queue.sql"), "utf-8");

  it("pauses interrupted campaigns once, keeps drips running, and changes nothing when run again", async () => {
    const [stuck, drip] = await Promise.all([
      createCampaign([await createContact(workspace)]),
      createCampaign([await createContact(workspace)], {
        type: "drip",
        definition: { steps: [{ delayHours: 1, text: "One" }] },
      }),
    ]);
    const client = await pool.connect();
    const read = async (id: string) =>
      (await client.query("SELECT status FROM campaigns WHERE id = $1", [id])).rows[0].status;
    try {
      await client.query("BEGIN"); // rolled back, so the schema of the other tests is untouched
      await client.query("ALTER TABLE campaign_recipients DROP COLUMN attempts, DROP COLUMN claimed_at");
      await client.query("UPDATE campaigns SET status = 'sending' WHERE id = ANY($1::uuid[])", [[stuck, drip]]);
      await client.query(
        `UPDATE campaign_recipients SET status = 'failed', last_error = 'WhatsApp API request timed out after 15 seconds.'
         WHERE campaign_id = $1`,
        [stuck]
      );
      await client.query(sql);
      expect([await read(stuck), await read(drip)]).toEqual(["paused", "sending"]);
      const old = await client.query("SELECT error_code FROM campaign_recipients WHERE campaign_id = $1", [stuck]);
      expect(old.rows[0].error_code).toBe("OUTCOME_UNKNOWN");

      await client.query("UPDATE campaigns SET status = 'sending' WHERE id = $1", [stuck]);
      await client.query(sql);
      expect(await read(stuck)).toBe("sending");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
