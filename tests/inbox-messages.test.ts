import { createServer } from "http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../src/db/pool";
import { WhatsAppAdapter } from "../src/modules/channels/adapters/whatsapp.adapter";
import { messagePreview, messageText } from "../src/modules/messages/message-text";
import { createContact, createConversation, createWorkspace, listen, startApi, TestApi, Workspace } from "./support/fixtures";

const offer = (language: string, text: string) => ({
  name: "offer",
  language,
  category: "MARKETING",
  components: [
    { type: "BODY", text, example: { body_text: [["Sample person"]] } },
    { type: "BUTTONS", buttons: [{ type: "URL", text: "Shop", url: "https://a.test/{{1}}", example: ["sample"] }] },
  ],
});

let templates: object[] = [];
let metaStatus = 200;
let lookups = 0;
const meta = createServer((_req, res) => {
  lookups += 1;
  res.writeHead(metaStatus, { "Content-Type": "application/json" });
  res.end(JSON.stringify(metaStatus === 200 ? { data: templates } : { error: { message: "down" } }));
});

let api: TestApi;
let workspace: Workspace;
let other: Workspace;
let conversationId: string;
let waba = 0;
beforeAll(async () => {
  vi.stubEnv("META_GRAPH_API_BASE_URL", await listen(meta));
  api = await startApi();
  workspace = await createWorkspace();
  other = await createWorkspace();
  conversationId = await createConversation(workspace, await createContact(workspace));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await api.close();
  meta.closeAllConnections();
  meta.close();
});
beforeEach(async () => {
  templates = [{ ...offer("en", "Other"), name: "offer_2" }, offer("hi", "Namaste {{1}}"), offer("en", "Hi {{1}}, 50% off")];
  metaStatus = 200;
  lookups = 0;
  // A new account each time, so nothing is read from the previous test's cache
  waba += 1;
  await query(`UPDATE channels SET credentials = credentials || $2::jsonb WHERE id = $1`, [
    workspace.channelId,
    JSON.stringify({ wabaId: `waba-${Date.now()}-${waba}` }),
  ]);
});

const send = (body: object = {}) =>
  api.request("POST", `/api/conversations/${conversationId}/template`, {
    auth: workspace.auth,
    body: { templateName: "offer", templateLanguage: "en", templateParams: { "1": "Priya" }, ...body },
  });
const messages = async (auth = workspace.auth) =>
  (await api.request("GET", `/api/conversations/${conversationId}/messages`, { auth })).body;

describe("a sent template in the inbox", () => {
  it("keeps its wording after the template is deleted, without the samples", async () => {
    expect((await send()).status).toBe(201);
    templates = [];
    const last = (await messages()).at(-1);
    expect(last.content.template).toEqual({
      category: "MARKETING",
      components: [
        { type: "BODY", text: "Hi {{1}}, 50% off" },
        { type: "BUTTONS", buttons: [{ type: "URL", text: "Shop", url: "https://a.test/{{1}}" }] },
      ],
    });
    expect(last.preview).toBe("Hi Priya, 50% off");
    expect(last.text).toBe("[Template: offer]");
  });

  it("uses the language that was sent", async () => {
    expect((await send({ templateLanguage: "hi" })).body.preview).toBe("Namaste Priya");
  });

  it("asks WhatsApp once for many messages", async () => {
    await send();
    await send();
    await send();
    expect(lookups).toBe(1);
  });

  it("is sent also when the wording cannot be read", async () => {
    metaStatus = 500;
    vi.mocked(WhatsAppAdapter.prototype.send).mockClear();
    const { status, body } = await send();
    expect(status).toBe(201);
    expect(body.content.template).toBeUndefined();
    expect(body.preview).toBe("[Template: offer]");
    expect(WhatsAppAdapter.prototype.send).toHaveBeenCalledTimes(1);
  });

  it("shows its text in the conversation list", async () => {
    await send();
    const { body } = await api.request("GET", "/api/conversations", { auth: workspace.auth });
    const row = body.find((c: { id: string }) => c.id === conversationId);
    expect(row.lastMessageText).toBe("Hi Priya, 50% off");
  });

  it("is not shown to another workspace", async () => {
    await send();
    expect(await messages(other.auth)).toEqual([]);
  });
});

describe("the text of a message without text", () => {
  it.each<[string, object, string]>([
    [
      "a place",
      { location: { latitude: 18.5, longitude: 73.8, name: "Office", address: "MG Road" } },
      "📍 Office, MG Road\nhttps://www.google.com/maps?q=18.5,73.8",
    ],
    ["a place without a point", { location: {} }, "📍 Location"],
    [
      "contact cards",
      { contacts: [{ name: { formatted_name: "Asha" }, phones: [{ phone: "+1 555" }] }, {}] },
      "👤 Asha: +1 555\n👤 Contact",
    ],
    ["a reaction", { reaction: { emoji: "👍" } }, "Reacted with 👍"],
    ["a reaction taken back", { reaction: {} }, "Removed a reaction"],
    ["anything else", { type: "unsupported" }, "This kind of message can't be shown here. Open WhatsApp on the phone to see it."],
  ])("says what %s is", (_label, raw, text) => expect(messageText("unknown", { raw })).toBe(text));

  it("keeps the labels of files and prefers a caption", () => {
    expect(messageText("image", {})).toBe("[Image]");
    expect(messageText("file", { filename: "a.pdf" })).toBe("[Document: a.pdf]");
    expect(messagePreview("image", { text: "Look" })).toBe("Look");
    expect(messagePreview("text", "old plain message")).toBe("old plain message");
  });
});
