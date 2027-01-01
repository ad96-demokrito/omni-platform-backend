import { Readable } from "stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkspace, startApi, TestApi, Workspace } from "./support/fixtures";

vi.mock("../src/db/object-storage", async (original) => ({
  ...(await original<typeof import("../src/db/object-storage")>()),
  getMediaDownloadUrl: vi.fn(async (key: string) => `https://store.example.test/${key}`),
  getMediaObject: vi.fn(async (key: string) => ({ body: Readable.from([`file ${key}`]), contentType: "image/png" })),
}));

let api: TestApi;
let owner: Workspace;
let other: Workspace;

beforeAll(async () => {
  api = await startApi();
  [owner, other] = await Promise.all([createWorkspace(), createWorkspace()]);
});
afterAll(() => api.close());

const linkFor = (key: string, auth?: string) =>
  api.request("GET", `/api/media/download-url?key=${encodeURIComponent(key)}`, { auth }) as Promise<{
    status: number;
    body: { downloadUrl?: string; fileUrl?: string };
  }>;

describe("a new link to an uploaded file", () => {
  it("opens the file without a login, and only that file", async () => {
    const key = `${owner.tenantId}/templates/offer.png`;
    const { status, body } = await linkFor(key, owner.auth);
    expect(status).toBe(200);
    expect(body.downloadUrl).toBe(`https://store.example.test/${key}`);

    const link = new URL(body.fileUrl!, "http://api.test");
    const path = `${link.pathname}${link.search}`;
    expect(await api.request("GET", path)).toEqual({ status: 200, body: `file ${key}` });
    expect((await api.request("GET", path.replace("offer.png", "other.png"))).status).toBe(403);
  });

  it("is refused for another workspace's file, without a login and without a key", async () => {
    const key = `${other.tenantId}/templates/secret.png`;
    const answer = await linkFor(key, owner.auth);
    expect(answer.status).toBe(404);
    expect(JSON.stringify(answer.body)).not.toContain("sig=");
    expect((await linkFor(key)).status).toBe(401);
    expect((await linkFor("", owner.auth)).status).toBe(400);
  });
});
