import { randomUUID } from "crypto";
import type { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { queryOne } from "../src/db/pool";
import { redis } from "../src/db/redis";
import { ApiKeysService } from "../src/modules/api-keys/api-keys.service";
import { emitRealtimeEvent, realtimeGateway } from "../src/modules/realtime/websocket.service";
import { redactUrl } from "../src/utils/logger";
import { createContact, createConversation, createWorkspace, startApi, TestApi, Workspace } from "./support/fixtures";

vi.unmock("../src/modules/realtime/websocket.service");

const POLICY_VIOLATION = 1008;

interface Client {
  received: any[];
  socket: WebSocket;
  /** Resolves with the first message that matches. */
  waitFor(matches: (message: any) => boolean): Promise<any>;
  closed: Promise<number>;
}

let api: TestApi;
let workspace: Workspace;
const open: WebSocket[] = [];

beforeAll(async () => {
  api = await startApi();
  await realtimeGateway.init(api.server);
});
afterAll(async () => {
  realtimeGateway.close();
  await api.close();
});
beforeEach(async () => {
  workspace = await createWorkspace();
});
afterEach(() => open.splice(0).forEach((socket) => socket.terminate()));

/** Connects like the web app does: it subscribes the moment the socket opens. */
function connect(query: string, subscribeTo = "*"): Client {
  const { port } = api.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  open.push(socket);
  const received: any[] = [];
  socket.on("message", (raw) => received.push(JSON.parse(raw.toString())));
  socket.on("open", () => socket.send(JSON.stringify({ type: "subscribe", channel: subscribeTo })));
  socket.on("error", () => undefined);
  return {
    received,
    socket,
    waitFor: (matches) =>
      vi.waitFor(() => {
        const message = received.find(matches);
        if (!message) throw new Error(`Not received yet; got ${JSON.stringify(received)}`);
        return message;
      }, 3000),
    closed: new Promise((resolve) => socket.on("close", resolve)),
  };
}

const isType = (type: string) => (message: any) => message.type === type;

async function ticketFor(path: string, auth: string): Promise<string> {
  const { status, body } = await api.request("POST", path, { auth });
  expect(status).toBe(200);
  expect(body).toEqual({ ticket: expect.stringMatching(/^[\w-]{43}$/), expiresInSeconds: 60 });
  return body.ticket;
}
const userTicket = (owner = workspace) => ticketFor("/api/auth/socket-ticket", owner.auth);

const visitorAuth = (tenantId: string, conversationId: string) =>
  `Bearer ${jwt.sign(
    { role: "visitor", isVisitor: true, tenantId, conversationId, contactId: randomUUID() },
    process.env.JWT_SECRET!
  )}`;

async function platformAuth(role: string): Promise<string> {
  const email = `${randomUUID()}@example.test`;
  const staff = await queryOne<{ id: string }>(
    "INSERT INTO platform_users (email, password_hash, name, role) VALUES ($1, 'x', 'Staff', $2) RETURNING id",
    [email, role]
  );
  const claims = { platformUserId: staff!.id, email, name: "Staff", role, permissions: [], isPlatformUser: true };
  return `Bearer ${jwt.sign(claims, process.env.JWT_SECRET!)}`;
}

describe("a workspace user", () => {
  it("connects with a ticket and gets only their own workspace's events", async () => {
    const other = await createWorkspace();
    const [mine, theirs] = [connect(`ticket=${await userTicket()}`), connect(`ticket=${await userTicket(other)}`)];
    const hello = await mine.waitFor(isType("connection_established"));
    expect(hello).toMatchObject({ tenantId: workspace.tenantId, isVisitor: false });
    // Sent the moment the socket opened, while the ticket was still being checked.
    await mine.waitFor(isType("subscribed"));
    await theirs.waitFor(isType("subscribed"));

    await emitRealtimeEvent(workspace.tenantId, "template:status", { templateName: "a" });
    await emitRealtimeEvent(other.tenantId, "template:status", { templateName: "b" });
    await mine.waitFor(isType("event"));
    await theirs.waitFor(isType("event"));
    expect(mine.received.filter(isType("event")).map((e) => e.data.templateName)).toEqual(["a"]);
    expect(theirs.received.filter(isType("event")).map((e) => e.data.templateName)).toEqual(["b"]);
  });

  it("can use a ticket once, even when two connections race for it", async () => {
    const ticket = await userTicket();
    const clients = [connect(`ticket=${ticket}`), connect(`ticket=${ticket}`)];
    const refused = await Promise.race(clients.map((client) => client.closed.then(() => client)));
    const accepted = clients.find((client) => client !== refused)!;
    expect(await refused.closed).toBe(POLICY_VIOLATION);
    expect(refused.received).toEqual([{ type: "error", message: "Invalid or expired token" }]);
    await accepted.waitFor(isType("connection_established"));

    expect(await connect(`ticket=${ticket}`).closed).toBe(POLICY_VIOLATION);
  });

  it("cannot use a ticket after it expired", async () => {
    const ticket = await userTicket();
    const secondsLeft = await redis.ttl(`ws:ticket:${ticket}`);
    expect(secondsLeft).toBeGreaterThan(50);
    expect(secondsLeft).toBeLessThanOrEqual(60);
    await redis.pExpire(`ws:ticket:${ticket}`, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await connect(`ticket=${ticket}`).closed).toBe(POLICY_VIOLATION);
  });

  it("is told to try later when Redis fails", async () => {
    const set = vi.spyOn(redis, "set").mockRejectedValueOnce(new Error("down"));
    const { status, body } = await api.request("POST", "/api/auth/socket-ticket", { auth: workspace.auth });
    set.mockRestore();
    expect(status).toBe(503);
    expect(JSON.stringify(body)).not.toContain("down");
  });
});

describe("a webchat visitor", () => {
  it("gets only their own chat's events", async () => {
    const chats = await Promise.all(
      [1, 2].map(async () => createConversation(workspace, await createContact(workspace)))
    );
    const auth = visitorAuth(workspace.tenantId, chats[0]);
    const client = connect(`ticket=${await ticketFor("/api/webchat/socket-ticket", auth)}`, `conversation:${chats[0]}`);
    expect(await client.waitFor(isType("connection_established"))).toMatchObject({
      isVisitor: true,
      conversationId: chats[0],
    });
    await client.waitFor(isType("subscribed"));

    await emitRealtimeEvent(workspace.tenantId, "message:new", { id: "theirs" }, { conversationId: chats[1] });
    await emitRealtimeEvent(workspace.tenantId, "message:new", { id: "mine" }, { conversationId: chats[0] });
    await client.waitFor(isType("event"));
    expect(client.received.filter(isType("event")).map((e) => e.data.id)).toEqual(["mine"]);
  });

  it("gets no ticket once the chat is gone, and a limited number per minute", async () => {
    const path = "/api/webchat/socket-ticket";
    const gone = await api.request("POST", path, { auth: visitorAuth(workspace.tenantId, randomUUID()) });
    expect(gone).toMatchObject({ status: 401, body: { code: "SESSION_GONE" } });

    const auth = visitorAuth(
      workspace.tenantId,
      await createConversation(workspace, await createContact(workspace))
    );
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await api.request("POST", path, { auth })).status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(30);
    expect(statuses[30]).toBe(429);
  });

  it("cannot get a ticket for a chat in another workspace", async () => {
    const other = await createWorkspace();
    const foreignChat = await createConversation(other, await createContact(other));
    const auth = visitorAuth(workspace.tenantId, foreignChat);
    expect((await api.request("POST", "/api/webchat/socket-ticket", { auth })).status).toBe(401);
  });
});

describe("platform staff", () => {
  it("connect with a platform ticket", async () => {
    const auth = await platformAuth("support_agent");
    const client = connect(`ticket=${await ticketFor("/api/platform/auth/socket-ticket", auth)}`);
    expect(await client.waitFor(isType("connection_established"))).toMatchObject({ isPlatformUser: true });
  });
});

describe("who may ask for a ticket", () => {
  it("refuses missing and wrong logins on every endpoint", async () => {
    const chat = await createConversation(workspace, await createContact(workspace));
    const visitor = visitorAuth(workspace.tenantId, chat);
    const staff = await platformAuth("super_admin");
    const statusOf = async (path: string, auth?: string) =>
      (await api.request("POST", path, { auth })).status;

    expect(await statusOf("/api/auth/socket-ticket")).toBe(401);
    expect(await statusOf("/api/auth/socket-ticket", visitor)).toBe(401);
    expect(await statusOf("/api/auth/socket-ticket", staff)).toBe(401);
    expect(await statusOf("/api/platform/auth/socket-ticket")).toBe(401);
    expect(await statusOf("/api/platform/auth/socket-ticket", workspace.auth)).toBe(401);
    expect(await statusOf("/api/platform/auth/socket-ticket", visitor)).toBe(401);
    expect(await statusOf("/api/platform/auth/socket-ticket", await platformAuth("finance"))).toBe(403);
    expect(await statusOf("/api/webchat/socket-ticket")).toBe(401);
    expect(await statusOf("/api/webchat/socket-ticket", workspace.auth)).toBe(403);
  });

  it("refuses API keys", async () => {
    const { secretKey } = await ApiKeysService.createKey({ tenantId: workspace.tenantId, name: "test" });
    const { status } = await api.request("POST", "/api/auth/socket-ticket", { auth: `Bearer ${secretKey}` });
    expect(status).toBe(403);
  });
});

describe("the connection itself", () => {
  it("still accepts a login token until the old clients are gone", async () => {
    const client = connect(`token=${workspace.auth.replace("Bearer ", "")}`);
    expect(await client.waitFor(isType("connection_established"))).toMatchObject({ tenantId: workspace.tenantId });
  });

  it.each(["", "ticket=nonsense", `ticket=${"a".repeat(43)}`, "token=nonsense"])("refuses '%s'", async (query) => {
    const client = connect(query);
    expect(await client.closed).toBe(POLICY_VIOLATION);
    expect(client.received).toEqual([expect.objectContaining({ type: "error" })]);
  });

  it("keeps tickets out of the logs", () => {
    expect(redactUrl("/ws?ticket=abc123&x=1")).not.toContain("abc123");
  });
});
