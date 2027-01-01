import { readFileSync } from "fs";
import { createServer } from "http";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../src/db/pool";
import type { TemplateMessage } from "../src/modules/campaigns/campaigns.types";
import { applyFieldDefaults, fieldsUsedBy } from "../src/modules/whatsapp-onboarding/template-setup.service";
import {
  createContact,
  createConversation,
  createPublishedFlow,
  createUser,
  createWorkspace,
  listen,
  startApi,
  TestApi,
  tokenFor,
  Workspace,
} from "./support/fixtures";

/** Stands in for Meta: both workspaces use the same WhatsApp account here, so only the workspace can keep them apart. */
const approved = (name: string, ...components: object[]) => ({ id: name, name, language: "en", status: "APPROVED", components });
const body = (text: string) => ({ type: "BODY", text });
const templates = [
  approved("order", body("Hi {{1}} from {{2}}."), {
    type: "BUTTONS",
    buttons: [
      { type: "QUICK_REPLY", text: "Ok" },
      { type: "URL", text: "Track", url: "https://a.test/{{1}}" },
    ],
  }),
  approved("picture", { type: "HEADER", format: "IMAGE" }, body("Look.")),
  approved("plain", body("Hello")),
];
let metaDown = false;
const server = createServer((_req, res) => {
  res.writeHead(metaDown ? 500 : 200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: templates }));
});

let api: TestApi;
let owner: Workspace;
let other: Workspace;
let agentAuth: string;

beforeAll(async () => {
  vi.stubEnv("META_GRAPH_API_BASE_URL", await listen(server));
  api = await startApi();
});
beforeEach(async () => {
  metaDown = false;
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

const call = (method: string, url: string, requestBody?: unknown, auth: string = owner.auth) =>
  api.request(method, url, { auth, body: requestBody });
const setupUrl = (template = "order", workspace = owner, rest = "") =>
  `/api/channels/${workspace.channelId}/templates/${template}/en/setup${rest}`;
const link = (param: string) => ({ index: 1, subType: "url", param });
const setup = { params: { "1": "{{name|there}}", "2": "{{city}}" }, buttonParams: [link("{{order_id|home}}")] };
const addField = (key: string, defaultValue?: string, auth = owner.auth) =>
  call("POST", "/api/contact-fields", { key, defaultValue }, auth);
const setAttributes = (contactId: string, attributes: object) =>
  query("UPDATE contacts SET attributes = $2 WHERE id = $1", [contactId, attributes]);

describe("contact fields", () => {
  it("lists built-in fields, fields found on contacts and created ones, of this workspace only", async () => {
    await setAttributes((await createContact(owner)).id, { city: "Pune", "Order ID": "1", tags: ["a"] });
    await setAttributes((await createContact(other)).id, { secret: "x" });
    const created = await addField("plan_name", "Basic");
    expect(created.status).toBe(201);

    const { body: fields } = await call("GET", "/api/contact-fields", undefined, agentAuth);
    expect(fields.map((field: { key: string }) => field.key)).toEqual(["name", "phone", "email", "city", "plan_name"]);
    expect(fields[3]).toEqual({ id: null, key: "city", label: "city", defaultValue: null, builtIn: false });
    expect(fields[4]).toMatchObject({ id: created.body.id, defaultValue: "Basic" });
  });

  it("needs a default while no contact has the field", async () => {
    expect((await addField("city")).body).toMatchObject({ code: "DEFAULT_REQUIRED" });
    await setAttributes((await createContact(owner)).id, { city: "Pune" });
    const { status, body: field } = await addField("city");
    expect(status).toBe(201);
    expect((await addField("city", "x")).status).toBe(409);

    const url = `/api/contact-fields/${field.id}`;
    expect((await call("PATCH", url, { label: "Town", defaultValue: "your town" })).body).toMatchObject({
      label: "Town",
      defaultValue: "your town",
    });
    expect((await call("PATCH", url, { defaultValue: null })).body).toMatchObject({ label: "Town", defaultValue: null });
    await query("UPDATE contacts SET attributes = '{}' WHERE tenant_id = $1", [owner.tenantId]);
    expect((await call("PATCH", url, { label: "City" })).status).toBe(400);
  });

  it.each([
    ["City", "x"], ["1st", "x"], ["order id", "x"], ["tags", "x"], ["last_message", "x"], [5, "x"],
    ["ok", "a{b}"], ["ok", "two\nlines"], ["ok", "x".repeat(201)], ["ok", 5],
  ])("refuses field %j with default %j", async (key, defaultValue) => {
    expect((await call("POST", "/api/contact-fields", { key, defaultValue })).status).toBe(400);
  });

  it("counts the contacts of one channel that have a value and can be messaged", async () => {
    const [full, blank] = await Promise.all([
      createContact(owner, { name: "Asha" }),
      createContact(owner, { name: " " }),
      createContact(owner, { optIn: "opted_out" }),
      createContact(other),
    ]);
    await setAttributes(full.id, { city: "Pune" });
    await setAttributes(blank.id, { city: "  " });
    const url = `/api/contact-fields/coverage?channelId=${owner.channelId}&keys=name,city,phone,none`;
    expect((await call("GET", url)).body).toEqual({ total: 2, withValue: { name: 1, city: 1, phone: 2, none: 0 } });

    expect((await call("GET", url, undefined, other.auth)).status).toBe(404);
    for (const keys of ["", "a b", "a'--", Array.from({ length: 21 }, (_, i) => `k${i}`).join()]) {
      const bad = `/api/contact-fields/coverage?channelId=${owner.channelId}&keys=${encodeURIComponent(keys)}`;
      expect((await call("GET", bad)).status).toBe(400);
    }
    expect((await call("GET", "/api/contact-fields/coverage?channelId=x&keys=name")).status).toBe(400);
  });

  it("is only changed by owners and admins, and never from another workspace", async () => {
    const { body: field } = await addField("plan_name", "Basic");
    const url = `/api/contact-fields/${field.id}`;
    expect((await addField("x1", "x", agentAuth)).status).toBe(403);
    expect((await call("PATCH", url, { label: "x" }, agentAuth)).status).toBe(403);
    expect((await call("DELETE", url, undefined, agentAuth)).status).toBe(403);
    expect((await api.request("GET", "/api/contact-fields")).status).toBe(401);
    expect((await call("PATCH", url, { label: "x" }, other.auth)).status).toBe(404);
    expect((await call("DELETE", url, undefined, other.auth)).status).toBe(404);
    expect((await call("GET", "/api/contact-fields/usage?key=a%20b")).status).toBe(400);
    expect((await call("DELETE", "/api/contact-fields/x")).status).toBe(404);
    expect((await call("DELETE", url)).status).toBe(204);
    const actions = await query("SELECT action FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at", [owner.tenantId]);
    expect(actions.map((row) => row.action)).toEqual(["contact_field.create", "contact_field.delete"]);
  });
});

describe("values in a setup", () => {
  const message: TemplateMessage = {
    name: "t",
    params: { "1": "Hi {{city}}, {{ contact.city }}", "2": "{{contact.attributes.plan|own}}", "3": "{{other}}" },
    buttonParams: [{ index: 0, subType: "url", param: "{{plan| }}" }],
    carouselCards: [{ headerType: "IMAGE", headerValue: "{{photo}}", bodyParams: ["{{city}}"] }],
  };

  it("finds every field", () =>
    expect([...fieldsUsedBy(message)].sort()).toEqual(["city", "other", "photo", "plan"]));

  it("writes defaults where the setup has no fallback of its own", () => {
    const resolved = applyFieldDefaults(message, new Map([["city", "$& town"], ["plan", "Basic"]]));
    expect(resolved.params).toEqual({
      "1": "Hi {{city|$& town}}, {{contact.city|$& town}}",
      "2": "{{contact.attributes.plan|own}}",
      "3": "{{other}}",
    });
    expect(resolved.buttonParams![0].param).toBe("{{plan|Basic}}");
    expect(resolved.carouselCards![0]).toMatchObject({ headerValue: "{{photo}}", bodyParams: ["{{city|$& town}}"] });
  });
});

describe("template setups", () => {
  const listed = async (name: string, workspace = owner) =>
    (await call("GET", `/api/channels/${workspace.channelId}/templates`, undefined, workspace.auth)).body.find(
      (template: { name: string }) => template.name === name
    );

  it("is saved once and comes back with the template, with current defaults", async () => {
    expect(await listed("order")).toMatchObject({ setup: null, resolvedSetup: null, setupMissing: null });
    const extra = { ...setup, params: { ...setup.params, "3": "too much" }, headerType: "TEXT", headerValue: "x" };
    const saved = await call("PUT", setupUrl(), extra);
    expect(saved.status).toBe(200);
    expect(saved.body.setup).toEqual({ name: "order", language: "en", ...setup });

    const field = await addField("city", "your city");
    expect((await listed("order")).resolvedSetup.params["2"]).toBe("{{city|your city}}");
    await call("PATCH", `/api/contact-fields/${field.body.id}`, { defaultValue: "your area" });
    const now = await listed("order");
    expect(now.resolvedSetup.params).toEqual({ "1": "{{name|there}}", "2": "{{city|your area}}" });
    expect(now.setup.params["2"]).toBe("{{city}}");

    await call("PUT", setupUrl(), { ...setup, params: { "1": "{{name}}", "2": "Pune" } });
    expect((await listed("order")).setup.params["2"]).toBe("Pune");
    expect(await query("SELECT 1 FROM template_setups WHERE tenant_id = $1", [owner.tenantId])).toHaveLength(1);
  });

  it("stays inside the workspace, also on the same WhatsApp account", async () => {
    await call("PUT", setupUrl(), setup);
    expect((await listed("order", other)).setup).toBeNull();
    expect((await call("PUT", setupUrl(), setup, other.auth)).status).toBe(404);
    for (const rest of ["/usage", "/suggestion"]) {
      expect((await call("GET", setupUrl("order", owner, rest), undefined, other.auth)).status).toBe(404);
    }
    expect((await call("PUT", setupUrl(), setup, agentAuth)).status).toBe(403);
    expect((await api.request("PUT", setupUrl(), { body: setup })).status).toBe(401);
  });

  it("refuses an incomplete or invalid setup, and an unknown template", async () => {
    const incomplete = await call("PUT", setupUrl(), { params: setup.params });
    expect(incomplete.status).toBe(400);
    expect(incomplete.body).toMatchObject({ code: "SETUP_INCOMPLETE", error: "The template needs a value for the link of button 2" });
    expect((await call("PUT", setupUrl(), { ...setup, params: "x" })).status).toBe(400);
    expect((await call("PUT", setupUrl("gone"), setup)).status).toBe(404);
    metaDown = true;
    expect((await call("PUT", setupUrl(), setup)).status).toBe(502);
    expect(await query("SELECT 1 FROM template_setups WHERE tenant_id = $1", [owner.tenantId])).toHaveLength(0);
  });

  it("keeps an uploaded header file by its key and signs it when read", async () => {
    const own = `${owner.tenantId}/templates/a.png`;
    const picture = (mediaStorageKey: string) => ({ headerType: "IMAGE", headerValue: "https://old.test/x", mediaStorageKey });
    expect((await call("PUT", setupUrl("picture"), picture(`${other.tenantId}/templates/a.png`))).status).toBe(404);
    const saved = await call("PUT", setupUrl("picture"), picture(own));
    expect(saved.body.setup.headerValue).toContain("sig=");
    const [row] = await query("SELECT setup FROM template_setups WHERE tenant_id = $1", [owner.tenantId]);
    expect(row.setup).toEqual({ name: "picture", language: "en", headerType: "IMAGE", mediaStorageKey: own });
  });

  it("says what is missing after the template changed on Meta", async () => {
    await call("PUT", setupUrl(), setup);
    const original = templates[0].components[0];
    templates[0].components[0] = body("Hi {{1}} from {{2}}, {{3}}.");
    try {
      expect((await listed("order")).setupMissing).toBe("needs a value for {{3}}");
    } finally {
      templates[0].components[0] = original;
    }
  });

  it("goes away with the template, in every language, in this workspace only", async () => {
    await call("PUT", setupUrl(), setup);
    await call("PUT", setupUrl("order", other), setup, other.auth);
    await query(
      "INSERT INTO template_setups (tenant_id, waba_id, name, language, setup) VALUES ($1, 'waba', 'order', 'hi', '{}')",
      [owner.tenantId]
    );
    expect((await call("DELETE", `/api/channels/${owner.channelId}/templates/order`)).status).toBe(204);
    const left = await query("SELECT tenant_id FROM template_setups WHERE tenant_id = ANY($1::uuid[])", [
      [owner.tenantId, other.tenantId],
    ]);
    expect(left).toEqual([{ tenant_id: other.tenantId }]);
  });

  it("fills in the values for the contact of a conversation", async () => {
    const contact = await createContact(owner, { name: "Asha" });
    const url = `/api/conversations/${await createConversation(owner, contact)}/template-values?name=order&language=en`;
    expect((await call("GET", url)).body).toEqual({ values: null });
    await call("PUT", setupUrl(), setup);
    await addField("city", "your city");
    expect((await call("GET", url, undefined, agentAuth)).body.values).toMatchObject({
      params: { "1": "Asha", "2": "your city" },
      buttonParams: [link("home")],
    });
    await setAttributes(contact.id, { city: "Pune" });
    expect((await call("GET", url)).body.values.params["2"]).toBe("Pune");
    expect((await call("GET", url, undefined, other.auth)).status).toBe(404);
    expect((await call("GET", url.split("?")[0])).status).toBe(400);
  });
});

describe("who uses a setup", () => {
  const node = (extra: object) => ({ id: "t", type: "template", templateName: "order", language: "en", ...extra });
  const flow = (workspace: Workspace, extra: object = { useTemplateSetup: true }) =>
    createPublishedFlow(workspace, { entryNodeId: "t", nodes: [node(extra)] } as never);

  it("lists only published flows of this workspace that follow the template", async () => {
    const [following, , , draft, deleted] = await Promise.all([
      flow(owner),
      flow(owner, { templateParams: { "1": "own" } }),
      flow(other),
      flow(owner),
      flow(owner),
      flow(owner, { useTemplateSetup: true, language: "hi" }),
    ]);
    await query("UPDATE flows SET status = 'draft' WHERE id = $1", [draft]);
    await query("UPDATE flows SET deleted_at = now() WHERE id = $1", [deleted]);
    const expected = [{ id: following, name: "Test flow" }];
    expect((await call("GET", setupUrl("order", owner, "/usage"))).body).toEqual({ flows: expected });

    await call("PUT", setupUrl(), setup);
    const { body: field } = await addField("city", "x");
    const url = `/api/contact-fields/${field.id}`;
    const usageUrl = "/api/contact-fields/usage?key=city";
    expect((await call("GET", usageUrl)).body).toEqual({
      templates: [{ name: "order", language: "en" }],
      flows: expected,
    });
    expect((await call("GET", usageUrl, undefined, other.auth)).body).toEqual({ templates: [], flows: [] });
    // order_id has its own fallback in the setup, so its default reaches no flow.
    expect((await call("GET", "/api/contact-fields/usage?key=order_id")).body).toEqual({
      templates: [{ name: "order", language: "en" }],
      flows: [],
    });
    const refused = await call("DELETE", url);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "FIELD_IN_USE", error: "This field is used by: order (en)" });
  });
});

describe("suggestion from the last campaign", () => {
  const suggestion = async (template = "order") =>
    (await call("GET", setupUrl(template, owner, "/suggestion"))).body.suggestion;
  const campaign = (workspace: Workspace, type: string, definition: object, age: number) =>
    query(
      `INSERT INTO campaigns (tenant_id, channel_id, name, type, definition, created_at)
       VALUES ($1, $2, 'c', $3, $4, now() - make_interval(hours => $5))`,
      [workspace.tenantId, workspace.channelId, type, definition, age]
    );
  const broadcast = (first: string, extra: object = {}) => ({
    templateName: "order",
    templateLanguage: "en",
    templateParams: { "1": first, "9": "gone" },
    ...extra,
  });

  it("uses the newest broadcast or drip of this workspace and saves nothing", async () => {
    expect(await suggestion()).toBeNull();
    await campaign(other, "broadcast", broadcast("foreign"), 0);
    await campaign(owner, "broadcast", broadcast("hindi", { templateLanguage: "hi" }), 0);
    expect(await suggestion()).toBeNull();

    await campaign(owner, "broadcast", broadcast("older"), 3);
    expect(await suggestion()).toEqual({ name: "order", language: "en", params: { "1": "older" } });
    const steps = [
      { delayHours: 0, text: "x" },
      { delayHours: 1, template: { name: "order", language: "en", params: { "1": "drip" }, buttonParams: [link("5")] } },
    ];
    await campaign(owner, "drip", { steps }, 2);
    expect(await suggestion()).toMatchObject({ params: { "1": "drip" }, buttonParams: [link("5")] });
    expect(await query("SELECT 1 FROM template_setups WHERE tenant_id = $1", [owner.tenantId])).toHaveLength(0);
  });

  it("is empty when nothing fits, or the file belongs to another workspace", async () => {
    await campaign(owner, "broadcast", { templateName: "plain", templateLanguage: "en", templateParams: { "1": "x" } }, 0);
    expect(await suggestion("plain")).toBeNull();
    const foreign = { headerType: "IMAGE", mediaStorageKey: `${other.tenantId}/a.png` };
    await campaign(owner, "broadcast", { templateName: "picture", templateLanguage: "en", ...foreign }, 0);
    expect(await suggestion("picture")).toBeNull();
  });
});

it("applies migration 035 a second time without losing anything", async () => {
  await addField("city", "x");
  await query(readFileSync(path.resolve(__dirname, "../migrations/035_template_drafts_and_setup.sql"), "utf-8"));
  expect(await query("SELECT key FROM contact_fields WHERE tenant_id = $1", [owner.tenantId])).toEqual([{ key: "city" }]);
});
