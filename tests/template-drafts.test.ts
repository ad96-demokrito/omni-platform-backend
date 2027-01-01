import { createServer } from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../src/db/pool";
import { createUser, createWorkspace, listen, startApi, TestApi, tokenFor, Workspace } from "./support/fixtures";

vi.mock("../src/db/object-storage", async (original) => ({
  ...(await original<typeof import("../src/db/object-storage")>()),
  getMediaObject: vi.fn(async () => ({
    body: { transformToByteArray: async () => new Uint8Array([1]) },
    contentType: "image/png",
  })),
}));

/** Stands in for Meta. */
interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  components: { type: string; text?: string; example?: { header_handle?: string[]; body_text?: string[][] } }[];
}
let onMeta: MetaTemplate[] = [];
let creates = 0;
/** lost: created, but the answer never arrives. dropped: neither. error: created, answers 500. */
let createMode: "ok" | "refuse" | "lost" | "dropped" | "error" = "ok";
/** Answers the next template lists with an error, from the given call on. */
let listFailsFrom = Infinity;
let lists = 0;
const server = createServer((req, res) => {
  const json = (status: number, body: unknown) =>
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    if (req.url!.startsWith("/app/uploads")) return json(200, { id: "session" });
    if (req.url === "/session") return json(200, { h: "4::handle" });
    if (req.method === "GET") return ++lists >= listFailsFrom ? json(500, {}) : json(200, { data: onMeta });
    creates += 1;
    if (createMode === "refuse") return json(400, { error: { message: "Invalid parameter", error_user_msg: "Too short" } });
    if (createMode === "dropped") return req.socket.destroy();
    onMeta.push({ ...JSON.parse(raw), id: "77", status: "PENDING" });
    if (createMode === "lost") return req.socket.destroy();
    return createMode === "error" ? json(500, {}) : json(200, { id: "77", status: "PENDING", category: "UTILITY" });
  });
});

let api: TestApi;
let owner: Workspace;
let other: Workspace;
let agentAuth: string;

beforeAll(async () => {
  vi.stubEnv("META_GRAPH_API_BASE_URL", await listen(server));
  vi.stubEnv("META_APP_ID", "app");
  api = await startApi();
});
beforeEach(async () => {
  onMeta = [];
  [creates, lists, createMode, listFailsFrom] = [0, 0, "ok", Infinity];
  [owner, other] = await Promise.all([createWorkspace(), createWorkspace()]);
  agentAuth = tokenFor(owner.tenantId, await createUser(owner.tenantId, "agent"), "agent");
  await query(`UPDATE channels SET credentials = credentials || '{"wabaId":"waba"}'::jsonb WHERE id = ANY($1::uuid[])`, [
    [owner.channelId, other.channelId],
  ]);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await api.close();
  server.closeAllConnections();
  server.close();
});

const BASE = "/api/template-drafts";
const call = (method: string, path: string, body?: unknown, auth: string = owner.auth) =>
  api.request(method, `${BASE}${path}`, { auth, body });
const body = { type: "BODY", text: "Hi {{1}}, welcome.", example: { body_text: [["Asha"]] } };
const complete = { name: "hello", language: "en", category: "UTILITY", components: [body], setup: { params: { "1": "{{name|there}}" } } };
const create = async (content: object = complete) => {
  const { status, body: draft } = await call("POST", "", { channelId: owner.channelId, ...content });
  expect(status).toBe(201);
  return draft as { id: string; version: number; status: string };
};
const submit = (draft: { id: string; version: number }, auth?: string) =>
  call("POST", `/${draft.id}/submit`, { version: draft.version }, auth);
const load = async (id: string) => (await call("GET", `/${id}`)).body;
const setups = () => query("SELECT name, language, setup FROM template_setups WHERE tenant_id = $1", [owner.tenantId]);
const auditActions = async () =>
  (await query("SELECT action FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at", [owner.tenantId])).map((r) => r.action);

describe("writing a draft", () => {
  it("can be empty, is saved field by field and never reaches Meta", async () => {
    const draft = await create({});
    expect(draft).toMatchObject({ name: "", language: "en_US", category: "MARKETING", components: [], setup: {}, status: "draft", version: 1 });
    const saved = await call("PATCH", `/${draft.id}`, { version: 1, name: "Not Valid Yet" });
    expect(saved.body).toMatchObject({ name: "Not Valid Yet", version: 2, category: "MARKETING" });
    await call("PATCH", `/${draft.id}`, { version: 2, components: [body] });
    expect(await load(draft.id)).toMatchObject({ name: "Not Valid Yet", components: [body], version: 3 });

    const list = (await call("GET", `?channelId=${owner.channelId}`, undefined, agentAuth)).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: draft.id, channelId: owner.channelId, components: [body] });
    expect(list[0]).not.toHaveProperty("setup");
    expect([creates, lists]).toEqual([0, 0]);
  });

  it("does not overwrite a newer version", async () => {
    const { id } = await create();
    const results = await Promise.all(["a", "b"].map((name) => call("PATCH", `/${id}`, { version: 1, name })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body).toMatchObject({ code: "DRAFT_CHANGED", version: 2 });
    expect((await submit({ id, version: 1 })).body.code).toBe("DRAFT_CHANGED");
  });

  it.each([
    [{ name: 5 }], [{ name: "x".repeat(513) }], [{ language: "" }], [{ category: "AUTHENTICATION" }], [{ components: "x" }],
    [{ components: ["x"] }], [{ components: Array(21).fill(body) }], [{ setup: [] }], [{ name: "a\u0000" }],
    [{ version: 0 }], [{ version: "1" }], [{ version: 1.5 }],
  ])("refuses %j", async (change) => {
    const draft = await create();
    expect((await call("PATCH", `/${draft.id}`, { version: 1, ...change })).status).toBe(400);
  });

  it("gives stored files a fresh link and refuses files of another workspace", async () => {
    const files = (tenantId: string) => ({
      components: [
        { type: "HEADER", format: "IMAGE", mediaStorageKey: `${tenantId}/a.png`, example: { header_handle: ["/old"] } },
        { type: "CAROUSEL", cards: [{ components: [{ type: "HEADER", mediaStorageKey: `${tenantId}/b.png` }] }] },
      ],
      setup: { headerType: "IMAGE", mediaStorageKey: `${tenantId}/a.png` },
    });
    const { id } = await create(files(owner.tenantId));
    const draft = await load(id);
    expect(draft.components[0].example.header_handle[0]).toContain("sig=");
    expect(draft.components[1].cards[0].components[0].example.header_handle[0]).toContain("sig=");
    expect(draft.setup.headerValue).toContain("sig=");

    const foreign = files(other.tenantId);
    const link = { type: "HEADER", example: { header_handle: [`/api/media/file?key=${other.tenantId}/a.png`] } };
    for (const change of [{ components: [foreign.components[0]] }, { components: [foreign.components[1]] }, { setup: foreign.setup }, { components: [link] }]) {
      expect((await call("PATCH", `/${id}`, { version: 1, ...change })).status).toBe(404);
    }
  });

  it("is deleted once, with an audit entry", async () => {
    const { id } = await create();
    expect((await call("DELETE", `/${id}`)).status).toBe(204);
    expect((await call("DELETE", `/${id}`)).status).toBe(404);
    expect(await auditActions()).toEqual(["whatsapp.template_draft_delete"]);
  });

  it("stops at 200 drafts", async () => {
    await query(
      "INSERT INTO template_drafts (tenant_id, channel_id) SELECT $1, $2 FROM generate_series(1, 200)",
      [owner.tenantId, owner.channelId]
    );
    expect((await call("POST", "", { channelId: owner.channelId })).body).toMatchObject({ code: "DRAFT_LIMIT" });
  });
});

describe("who may use drafts", () => {
  it("lets agents read only", async () => {
    const draft = await create();
    expect((await call("GET", `/${draft.id}`, undefined, agentAuth)).status).toBe(200);
    expect((await call("POST", "", { channelId: owner.channelId }, agentAuth)).status).toBe(403);
    expect((await call("PATCH", `/${draft.id}`, { version: 1 }, agentAuth)).status).toBe(403);
    expect((await call("DELETE", `/${draft.id}`, undefined, agentAuth)).status).toBe(403);
    expect((await submit(draft, agentAuth)).status).toBe(403);
    expect((await api.request("GET", BASE)).status).toBe(401);
  });

  it("hides drafts and channels from another workspace", async () => {
    const draft = await create();
    const path = `/${draft.id}`;
    expect((await call("GET", "", undefined, other.auth)).body).toEqual([]);
    expect((await call("GET", path, undefined, other.auth)).status).toBe(404);
    expect((await call("PATCH", path, { version: 1, name: "x" }, other.auth)).status).toBe(404);
    expect((await call("DELETE", path, undefined, other.auth)).status).toBe(404);
    expect((await submit(draft, other.auth)).status).toBe(404);
    expect((await call("POST", "", { channelId: owner.channelId }, other.auth)).status).toBe(404);
    expect(await load(draft.id)).toMatchObject({ name: "hello", version: 1, status: "draft" });
    expect((await call("GET", "/x")).status).toBe(404);
    expect((await call("GET", "?channelId=x")).status).toBe(400);
  });
});

describe("sending a draft for review", () => {
  it("creates the template, keeps its values and leaves the draft list", async () => {
    const draft = await create();
    const sent = await submit(draft);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ draft: { status: "submitted", lastError: null }, template: { id: "77", status: "PENDING" } });
    expect(onMeta[0]).toMatchObject({ name: "hello", language: "en", category: "UTILITY", components: [body] });
    expect(await setups()).toEqual([
      { name: "hello", language: "en", setup: { name: "hello", language: "en", params: { "1": "{{name|there}}" } } },
    ]);
    expect((await call("GET", "")).body).toEqual([]);
    expect(await auditActions()).toEqual(["whatsapp.template_submit"]);

    expect((await submit(draft)).body.code).toBe("DRAFT_SUBMITTED");
    expect((await call("PATCH", `/${draft.id}`, { version: 1 })).body.code).toBe("DRAFT_SUBMITTED");
    expect((await call("DELETE", `/${draft.id}`)).body.code).toBe("DRAFT_SUBMITTED");
    expect(creates).toBe(1);
  });

  it("creates one template for a double click", async () => {
    const draft = await create();
    const results = await Promise.all([submit(draft), submit(draft), submit(draft)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(creates).toBe(1);
  });

  it("checks everything first and leaves the draft as it was", async () => {
    const invalid = await submit(await create({ ...complete, name: "Not Valid" }));
    expect([invalid.status, invalid.body.code]).toEqual([400, "INVALID_TEMPLATE"]);
    const incomplete = await create({ ...complete, setup: { params: { "1": " " } } });
    expect((await submit(incomplete)).body).toMatchObject({ code: "SETUP_INCOMPLETE", error: "The template needs a value for {{1}}" });
    expect(await load(incomplete.id)).toMatchObject({ status: "draft", version: 1 });
    expect([creates, lists]).toEqual([0, 0]);
  });

  it("works without values, and drops values left from a deleted template of that name", async () => {
    await query("INSERT INTO template_setups (tenant_id, waba_id, name, language, setup) VALUES ($1, 'waba', 'hello', 'en', '{}')", [owner.tenantId]);
    expect((await submit(await create({ ...complete, setup: {} }))).status).toBe(200);
    expect(await setups()).toEqual([]);
  });

  it("uploads a stored header file", async () => {
    const header = { type: "HEADER", format: "IMAGE", mediaStorageKey: `${owner.tenantId}/a.png` };
    expect((await submit(await create({ ...complete, components: [header, body], setup: {} }))).status).toBe(200);
    expect(onMeta[0].components[0].example!.header_handle).toEqual(["4::handle"]);
  });

  it("becomes a draft again when Meta refuses, with Meta's reason", async () => {
    createMode = "refuse";
    const draft = await create();
    const refused = await submit(draft);
    expect([refused.status, refused.body.code]).toEqual([400, "TEMPLATE_REFUSED"]);
    expect(await load(draft.id)).toMatchObject({ status: "draft", lastError: "Meta: Invalid parameter (Too short)" });
    expect(await setups()).toEqual([]);

    createMode = "ok";
    const changed = (await call("PATCH", `/${draft.id}`, { version: 1, name: "better" })).body;
    expect(changed.lastError).toBeNull();
    expect((await submit(changed)).status).toBe(200);
  });

  it("does not replace a template that already exists", async () => {
    onMeta = [{ id: "1", name: "hello", language: "en", status: "APPROVED", category: "UTILITY", components: [body] }];
    const draft = await create();
    expect((await submit(draft)).body.code).toBe("TEMPLATE_EXISTS");
    expect((await load(draft.id)).status).toBe("draft");
    expect([creates, (await setups()).length]).toEqual([0, 0]);
  });

  it("sends nothing while WhatsApp cannot be reached", async () => {
    listFailsFrom = 1;
    const draft = await create();
    const failed = await submit(draft);
    expect([failed.status, failed.body.code]).toEqual([502, "WHATSAPP_UNREACHABLE"]);
    expect((await load(draft.id)).status).toBe("draft");
    expect(creates).toBe(0);
  });

  it.each(["lost", "error"] as const)("finds the template when the answer is %s", async (mode) => {
    createMode = mode;
    const draft = await create();
    expect((await submit(draft)).body).toMatchObject({ draft: { status: "submitted" }, template: { id: "77" } });
    expect(await setups()).toHaveLength(1);
  });

  it("looks the template up before a second try when the outcome is unknown", async () => {
    createMode = "lost";
    listFailsFrom = 2;
    const draft = await create();
    const unknown = await submit(draft);
    expect([unknown.status, unknown.body.code]).toEqual([502, "SUBMIT_UNKNOWN"]);
    expect((await load(draft.id)).status).toBe("submitting");
    expect((await call("PATCH", `/${draft.id}`, { version: 1, name: "x" })).body.code).toBe("SUBMIT_UNKNOWN");
    expect((await submit(draft)).body.code).toBe("SUBMIT_UNKNOWN");

    listFailsFrom = Infinity;
    expect((await submit(draft)).body).toMatchObject({ draft: { status: "submitted" }, template: { id: "77" } });
    expect(creates).toBe(1);
  });

  it("sends again when the first try never arrived", async () => {
    createMode = "dropped";
    const draft = await create();
    expect((await submit(draft)).body.code).toBe("SUBMIT_UNKNOWN");
    createMode = "ok";
    expect((await submit(draft)).status).toBe(200);
    expect(creates).toBe(2);
  });

  it("recovers a submission that a restart cut off, but not one that is still running", async () => {
    const draft = await create();
    await query("UPDATE template_drafts SET status = 'submitting' WHERE id = $1", [draft.id]);
    expect((await submit(draft)).body.code).toBe("DRAFT_SUBMITTING");
    expect((await call("DELETE", `/${draft.id}`)).body.code).toBe("DRAFT_SUBMITTING");
    await query("UPDATE template_drafts SET updated_at = now() - interval '31 minutes' WHERE id = $1", [draft.id]);
    expect((await submit(draft)).status).toBe(200);
  });
});

it("writes an audit entry when a template is created without a draft (BUG-012)", async () => {
  const { setup: _setup, ...template } = complete;
  const url = `/api/channels/${owner.channelId}/templates`;
  expect((await api.request("POST", url, { auth: owner.auth, body: template })).status).toBe(201);
  expect(await auditActions()).toEqual(["whatsapp.template_create"]);
});
