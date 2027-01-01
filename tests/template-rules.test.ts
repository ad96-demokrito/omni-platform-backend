import { createServer } from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../src/db/pool";
import { WhatsAppAdapter } from "../src/modules/channels/adapters/whatsapp.adapter";
import { encodeLinkValue } from "../src/modules/channels/template-button-values";
import type { FlowDefinition } from "../src/modules/flows/flows.types";
import { validateTemplate } from "../src/modules/whatsapp-onboarding/standard-template";
import { sentTo } from "./support/fakes";
import {
  createContact,
  createConversation,
  createPublishedFlow,
  createWorkspace,
  listen,
  runCampaignWorker,
  startApi,
  TestApi,
  Workspace,
} from "./support/fixtures";

const BODY = { type: "BODY", text: "Hello" };
const reply = { type: "QUICK_REPLY", text: "Yes" };
const link = (extra: object = {}) => ({ type: "URL", text: "Track", url: "https://a.test/{{1}}", example: ["42"], ...extra });
const code = (value = "SAVE20") => ({ type: "COPY_CODE", example: value });
const buttons = (...list: object[]) => ({ type: "BUTTONS", buttons: list });

describe("Meta's rules for a new template", () => {
  const check = (components: unknown, extra: object = {}) =>
    validateTemplate({ name: "order_1", language: "en_US", category: "UTILITY", components, ...extra });

  it.each<[string, unknown[]]>([
    ["only a body", [BODY]],
    [
      "every part",
      [
        { type: "HEADER", format: "TEXT", text: "Order {{1}}", example: { header_text: ["42"] } },
        { type: "BODY", text: "Hi {{1}}, {{2}} is on its way.", example: { body_text: [["Sam", "Order 42"]] } },
        { type: "FOOTER", text: "Reply STOP to unsubscribe" },
        buttons(reply, { ...reply, text: "No" }, link(), code()),
      ],
    ],
    ["a variable used twice", [{ type: "BODY", text: "Hi {{1}}, bye {{1}}!", example: { body_text: [["Sam"]] } }]],
  ])("accepts %s", (_label, components) => expect(check(components)).toBeNull());

  const body = (text: string, ...samples: string[]) => [{ type: "BODY", text, example: { body_text: [samples] } }];
  it.each<[string, unknown, object, RegExp]>([
    ["Authentication", [BODY], { category: "AUTHENTICATION" }, /WhatsApp Manager/],
    ["an unknown category", [BODY], { category: "OTHER" }, /MARKETING or UTILITY/],
    ["a name with spaces", [BODY], { name: "My order" }, /lowercase/],
    ["a name that is not text", [BODY], { name: 5 }, /lowercase/],
    ["an invalid language", [BODY], { language: "english" }, /language/],
    ["no content", "x", {}, /no content/],
    ["no body", [], {}, /Body text is required/],
    ["a long body", body("a".repeat(1025)), {}, /1024/],
    ["a body that starts with a variable", body("{{1}}, hi", "Sam"), {}, /start or end/],
    ["a body that ends with a variable", body("Hi {{1}}", "Sam"), {}, /start or end/],
    ["gaps between variables", body("Hi {{2}}.", "Sam"), {}, /without gaps/],
    ["named variables", body("Hi {{name}}.", "Sam"), {}, /numbers/],
    ["a missing sample", body("Hi {{1}}, {{2}}.", "Sam"), {}, /sample value/],
    ["a blank sample", body("Hi {{1}}.", " "), {}, /sample value/],
    ["two header variables", [BODY, { type: "HEADER", format: "TEXT", text: "{{1}} {{2}}" }], {}, /one variable/],
    ["a header variable without sample", [BODY, { type: "HEADER", format: "TEXT", text: "Hi {{1}}" }], {}, /sample value/],
    ["a media header without sample", [BODY, { type: "HEADER", format: "IMAGE" }], {}, /Upload a sample image/],
    ["a variable in the footer", [BODY, { type: "FOOTER", text: "Hi {{1}}" }], {}, /cannot contain variables/],
    ["scattered quick replies", [BODY, buttons(reply, link(), reply)], {}, /next to each other/],
    ["a long copy code", [BODY, buttons(code("A".repeat(21)))], {}, /20 characters/],
    ["two copy codes", [BODY, buttons(code(), code())], {}, /at most 1 copy code/],
    ["three links", [BODY, buttons(link(), link(), link())], {}, /at most 2 url/],
    ["a link variable in the middle", [BODY, buttons(link({ url: "https://a.test/{{1}}/x" }))], {}, /at the end/],
    ["a repeated part", [BODY, BODY], {}, /repeated/],
    ["an unknown part", [BODY, { type: "LIMITED_TIME_OFFER" }], {}, /unknown/],
    ["something that is not a part", [BODY, null], {}, /unknown/],
  ])("refuses %s", (_label, components, extra, error) => expect(check(components, extra)).toMatch(error));
});

/** Stands in for Meta: template list, template creation, sample download and message sending. */
let posted: Record<string, any> | undefined;
let sampleType = "image/webp";
const metaTemplates = [
  {
    id: "1",
    name: "order",
    language: "en",
    status: "APPROVED",
    components: [BODY, buttons(reply, link(), code())],
  },
];
const server = createServer((req, res) => {
  const json = (body: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
  if (req.url?.startsWith("/app/uploads")) return json({ id: "session" });
  if (req.method !== "POST") return json({ data: metaTemplates });
  let text = "";
  req.on("data", (chunk) => (text += chunk));
  req.on("end", () => {
    posted = JSON.parse(text);
    json({ id: "9", status: "PENDING", category: "UTILITY", messages: [{ id: "wamid.1" }] });
  });
});

vi.mock("../src/db/object-storage", async (original) => ({
  ...(await original<typeof import("../src/db/object-storage")>()),
  getMediaObject: vi.fn(async () => ({
    body: { transformToByteArray: async () => new Uint8Array([1]) },
    contentType: sampleType,
  })),
}));

let api: TestApi;
let workspace: Workspace;
beforeAll(async () => {
  const origin = await listen(server);
  vi.stubEnv("META_GRAPH_API_BASE_URL", origin);
  vi.stubEnv("META_APP_ID", "app");
  api = await startApi();
  workspace = await createWorkspace();
  await query(`UPDATE channels SET credentials = credentials || '{"wabaId":"waba"}'::jsonb WHERE id = $1`, [
    workspace.channelId,
  ]);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await api.close();
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  posted = undefined;
});

describe("creating a template", () => {
  const create = (components: unknown[], extra: object = {}) =>
    api.request("POST", `/api/channels/${workspace.channelId}/templates`, {
      auth: workspace.auth,
      body: { name: "order_1", language: "en_US", category: "UTILITY", components, ...extra },
    });

  it("does not send a template that breaks a rule to Meta", async () => {
    const { status, body } = await create([BODY], { category: "AUTHENTICATION" });
    expect(status).toBe(400);
    expect(body.code).toBe("INVALID_TEMPLATE");
    expect(posted).toBeUndefined();
  });

  it.each([["42"], ["https://a.test/42"]])("sends only the value as the link sample, given %s", async (sample) => {
    expect((await create([BODY, buttons(link({ example: [sample] }))])).status).toBe(201);
    expect(posted?.components[1].buttons[0].example).toEqual(["42"]);
  });

  it("refuses a sample file of a type Meta does not accept", async () => {
    const header = { type: "HEADER", format: "IMAGE", mediaStorageKey: `${workspace.tenantId}/templates/a.webp` };
    const { status, body } = await create([header, BODY]);
    expect(status).toBe(400);
    expect(body.error).toContain("JPG or PNG");
    expect(posted).toBeUndefined();
  });
});

describe("values of website and copy code buttons", () => {
  const values = (suffix: string, coupon = "SAVE20") => [
    { index: 1, subType: "url", param: suffix },
    { index: 2, subType: "copy_code", param: coupon },
  ];
  const definition = (buttonParams?: unknown) => ({ templateName: "order", templateLanguage: "en", buttonParams });
  const campaign = async (contactId: string, body: object) =>
    api.request("POST", "/api/campaigns", {
      auth: workspace.auth,
      body: {
        channelId: workspace.channelId,
        name: "Buttons",
        type: "broadcast",
        audience: { mode: "manual", contactIds: [contactId] },
        ...body,
      },
    });
  const launch = (id: string) => api.request("POST", `/api/campaigns/${id}/send`, { auth: workspace.auth });

  it("sends them to WhatsApp in Meta's shape", async () => {
    vi.mocked(WhatsAppAdapter.prototype.send).mockRestore();
    await new WhatsAppAdapter().send(
      {
        toExternalContactId: "910000000000",
        type: "template",
        templateName: "order",
        buttonParams: [
          { index: 1, subType: "url", param: "42" },
          { index: 2, subType: "copy_code", param: "SAVE20" },
        ],
      },
      { phoneNumberId: "1", accessToken: "test-token" }
    );
    expect(posted?.template.components).toEqual([
      { type: "button", sub_type: "url", index: "1", parameters: [{ type: "text", text: "42" }] },
      { type: "button", sub_type: "copy_code", index: "2", parameters: [{ type: "coupon_code", coupon_code: "SAVE20" }] },
    ]);
  });

  it.each([
    ["42", "42"],
    [" New York ", "New%20York"],
    ["Gonçalves|a:b", "Gon%C3%A7alves%7Ca%3Ab"],
    ["orders/12?ref=wa&x=1#top", "orders/12?ref=wa&x=1#top"],
    ["New%20York", "New%20York"],
    ["100%", "100%25"],
    ["a\uD83D", "a"],
  ])("encodes the end of a link: %s", (value, sent) => {
    expect(encodeLinkValue(value)).toBe(sent);
  });

  it("encodes links but not copy codes, also in carousel cards", async () => {
    vi.mocked(WhatsAppAdapter.prototype.send).mockRestore();
    await new WhatsAppAdapter().send(
      {
        toExternalContactId: "910000000000",
        type: "template",
        templateName: "order",
        buttonParams: [
          { index: 0, subType: "url", param: "New York" },
          { index: 1, subType: "copy_code", param: "SAVE 20" },
        ],
        carouselCards: [
          { headerType: "IMAGE", headerValue: "https://a.test/1.png", buttons: [{ index: 0, subType: "url", param: "red shoes" }] },
        ],
      },
      { phoneNumberId: "1", accessToken: "test-token" }
    );
    const sent = JSON.stringify(posted);
    expect(sent).toContain('"New%20York"');
    expect(sent).toContain('"SAVE 20"');
    expect(sent).toContain('"red%20shoes"');
  });

  it("fills them in per contact in a broadcast and in a drip", async () => {
    const contact = await createContact(workspace, { name: "Asha" });
    const broadcast = await campaign(contact.id, { definition: definition(values("{{name}}")) });
    const drip = await campaign(contact.id, {
      type: "drip",
      definition: {
        steps: [{ delayHours: 0, template: { name: "order", language: "en", buttonParams: values("{{name}}") } }],
      },
    });
    for (const { body } of [broadcast, drip]) expect((await launch(body.id)).status).toBeLessThan(300);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone).map((message) => message.buttonParams)).toEqual([values("Asha"), values("Asha")]);
  });

  it("does not launch without them, and does not send a blank one", async () => {
    const contact = await createContact(workspace, { name: "" });
    const without = await campaign(contact.id, { definition: definition([values("x")[0]]) });
    expect((await launch(without.body.id)).body.error).toContain("the code of button 3");
    expect((await launch((await campaign(contact.id, { definition: definition() })).body.id)).body.error).toContain(
      "the link of button 2"
    );

    const blank = await campaign(contact.id, { definition: definition(values("{{name}}")) });
    expect((await launch(blank.body.id)).status).toBe(202);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone)).toHaveLength(0);
    const [row] = await query("SELECT error_code FROM campaign_recipients WHERE campaign_id = $1", [blank.body.id]);
    expect(row).toEqual({ error_code: "MISSING_TEMPLATE_VALUE" });
  });

  it.each([
    ["not a list", "x"],
    ["a wrong position", [{ index: 10, subType: "url", param: "x" }]],
    ["a repeated position", [values("x")[0], values("y")[0]]],
    ["a wrong type", [{ index: 0, subType: "phone", param: "x" }]],
    ["a value that is not text", [{ index: 0, subType: "url", param: 5 }]],
  ])("refuses %s", async (_label, buttonParams) => {
    const contact = await createContact(workspace);
    expect((await campaign(contact.id, { definition: definition(buttonParams) })).status).toBe(400);
    const conversationId = await createConversation(workspace, contact);
    const sent = await api.request("POST", `/api/conversations/${conversationId}/template`, {
      auth: workspace.auth,
      body: definition(buttonParams),
    });
    expect(sent.status).toBe(400);
    expect(sentTo(contact.phone)).toHaveLength(0);
  });

  it("sends them from the inbox and keeps them with the message", async () => {
    const contact = await createContact(workspace);
    const conversationId = await createConversation(workspace, contact);
    const { status, body } = await api.request("POST", `/api/conversations/${conversationId}/template`, {
      auth: workspace.auth,
      body: definition(values("42")),
    });
    expect(status).toBe(201);
    expect(body.content.buttonParams).toEqual(values("42"));
    expect(sentTo(contact.phone)[0].buttonParams).toEqual(values("42"));
  });

  it("sends them from a flow", async () => {
    const contact = await createContact(workspace, { name: "Asha" });
    const flow = {
      entryNodeId: "t",
      nodes: [{ id: "t", type: "template", templateName: "order", language: "en", buttonParams: values("{{name}}") }],
    } as unknown as FlowDefinition;
    const flowId = await createPublishedFlow(workspace, flow);
    const { body } = await campaign(contact.id, { type: "flow", definition: { flowId } });
    expect((await launch(body.id)).status).toBe(202);
    await runCampaignWorker(workspace);
    expect(sentTo(contact.phone)[0].buttonParams).toEqual(values("Asha"));
  });
});
