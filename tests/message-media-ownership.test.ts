import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMongoDb } from "../src/db/mongo";
import { createContact, createConversation, createWorkspace, startApi, TestApi, Workspace } from "./support/fixtures";

let api: TestApi;
let owner: Workspace;
let other: Workspace;
let conversationId: string;

beforeAll(async () => {
  api = await startApi();
  [owner, other] = await Promise.all([createWorkspace(), createWorkspace()]);
  conversationId = await createConversation(owner, await createContact(owner));
});
afterAll(() => api.close());

const linkTo = (key: string, origin = "") => `${origin}/api/media/file?key=${encodeURIComponent(key)}`;
const secretKey = () => `${other.tenantId}/templates/secret.png`;

const send = (path: "messages" | "template", body: Record<string, unknown>) =>
  api.request("POST", `/api/conversations/${conversationId}/${path}`, { auth: owner.auth, body });

async function listed(id: string): Promise<any> {
  const { status, body } = await api.request("GET", `/api/conversations/${conversationId}/messages`, { auth: owner.auth });
  expect(status).toBe(200);
  const messages: Array<{ id: string }> = Array.isArray(body) ? body : body.messages;
  const message = messages.find((m) => m.id === id);
  expect(message).toBeDefined();
  return message;
}

/** A message exactly as it may already be stored, without going through the send checks. */
async function store(type: string, content: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  const db = await getMongoDb();
  await db.collection("messages").insertOne({
    id, tenantId: owner.tenantId, conversationId, direction: "outbound", type, content, sentAt: new Date(),
  });
  return id;
}

describe("message files stay inside the workspace", () => {
  it.each(["", "https://files.example.test"])("never signs a link to another workspace's file (origin '%s')", async (origin) => {
    const link = linkTo(secretKey(), origin);
    const answers = [
      await send("messages", { type: "image", mediaUrl: link }),
      await send("template", { templateName: "promo", headerType: "IMAGE", headerValue: link }),
      await send("template", {
        templateName: "promo",
        carouselCards: [{ headerType: "IMAGE", headerValue: link }],
      }),
    ];
    for (const { status, body } of answers) {
      expect(status).toBe(201);
      expect(JSON.stringify(body)).not.toContain("sig=");
      expect(body.mediaStorageKey).toBeUndefined();
      expect(JSON.stringify(await listed(body.id))).not.toContain("sig=");
    }
  });

  it("does not sign another workspace's key in a message that is already stored", async () => {
    const ids = [
      await store("image", { mediaUrl: linkTo(secretKey()) }),
      await store("image", { mediaStorageKey: secretKey() }),
      await store("template", { templateName: "promo", carouselCards: [{ mediaStorageKey: secretKey() }] }),
    ];
    for (const id of ids) expect(JSON.stringify(await listed(id))).not.toContain("sig=");
  });

  it("still signs the workspace's own files, also in old messages and from website visitors", async () => {
    const own = `${owner.tenantId}/templates/a.png`;
    const visitor = `webchat/${owner.tenantId}/${conversationId}/b.png`;
    for (const content of [{ mediaStorageKey: own }, { mediaUrl: linkTo(own) }, { mediaStorageKey: visitor }]) {
      expect((await listed(await store("image", content))).mediaUrl).toContain("sig=");
    }
    const carousel = await listed(await store("template", { carouselCards: [{ mediaStorageKey: own }] }));
    expect(carousel.content.carouselCards[0].mediaUrl).toContain("sig=");
  });

  it("leaves other links as they are", async () => {
    const link = "https://example.test/photo.jpg";
    expect((await send("messages", { type: "image", mediaUrl: link })).body.mediaUrl).toBe(link);
  });
});
