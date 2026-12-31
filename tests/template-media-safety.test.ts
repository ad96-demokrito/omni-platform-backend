import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../src/db/pool";
import { downloadPublicFile, isPublicAddress } from "../src/utils/public-download";
import { createWorkspace, startApi, TestApi, Workspace } from "./support/fixtures";

const { readKeys } = vi.hoisted(() => ({ readKeys: [] as string[] }));
vi.mock("../src/db/object-storage", async (original) => ({
  ...(await original<typeof import("../src/db/object-storage")>()),
  getMediaObject: vi.fn(async (key: string) => {
    readKeys.push(key);
    return { body: { transformToByteArray: async () => new Uint8Array([1]) }, contentType: "image/png" };
  }),
}));

/** Stands in for Meta (`/graph/...`) and for a service or website that serves files (everything else). */
const hits: string[] = [];
const server = http.createServer((req, res) => {
  const url = req.url ?? "";
  hits.push(url);
  req.resume();
  const json = (body: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
  if (url.startsWith("/graph/app/uploads")) return json({ id: "upload-session" });
  if (url === "/graph/upload-session") return json({ h: "4::handle" });
  if (url.startsWith("/graph/")) return json({ id: "1", status: "PENDING", category: "UTILITY" });
  if (url === "/to-other-address") return res.writeHead(302, { Location: "http://127.0.0.2/secret" }).end();
  if (url === "/loop") return res.writeHead(302, { Location: "/loop" }).end();
  if (url === "/redirect") return res.writeHead(302, { Location: "/file.png" }).end();
  if (url === "/slow") return undefined;
  if (url === "/missing") return res.writeHead(404).end();
  if (url === "/streamed") {
    res.write(Buffer.alloc(600));
    return res.end(Buffer.alloc(600));
  }
  return res.setHeader("Content-Type", "image/png; charset=x").end("file");
});

let api: TestApi;
let origin: string;
let owner: Workspace;
let other: Workspace;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("META_GRAPH_API_BASE_URL", `${origin}/graph`);
  vi.stubEnv("META_APP_ID", "app");
  api = await startApi();
  [owner, other] = await Promise.all([createWorkspace(), createWorkspace()]);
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
beforeEach(() => {
  hits.length = 0;
  readKeys.length = 0;
});

const imageHeader = (handle: string, mediaStorageKey?: string) => ({
  type: "HEADER",
  format: "IMAGE",
  mediaStorageKey,
  example: { header_handle: [handle] },
});

const create = (components: unknown[], category = "UTILITY") =>
  api.request("POST", `/api/channels/${owner.channelId}/templates`, {
    auth: owner.auth,
    body: { name: "test", language: "en_US", category, components },
  });

const body = { type: "BODY", text: "Hello" };
const linkTo = (key: string) => `/api/media/file?key=${encodeURIComponent(key)}`;

describe("template header samples: stored files", () => {
  it("uses the workspace's own file, by key or by link", async () => {
    const key = `${owner.tenantId}/templates/a.png`;
    expect((await create([imageHeader("", key), body])).status).toBe(201);
    expect((await create([imageHeader(linkTo(key)), body])).status).toBe(201);
    expect(readKeys).toEqual([key, key]);
  });

  it("answers 404 for another workspace's file and never reads it", async () => {
    const key = `${other.tenantId}/templates/a.png`;
    const card = (handle: string) => ({
      components: [imageHeader(handle), { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Yes" }] }],
    });
    const carousel = { type: "CAROUSEL", cards: [card("4::handle"), card(linkTo(key))] };

    expect((await create([imageHeader("", key), body])).status).toBe(404);
    expect((await create([imageHeader(linkTo(key)), body])).status).toBe(404);
    expect((await create([body, carousel], "MARKETING")).status).toBe(404);
    expect((await create([imageHeader(linkTo(`${owner.tenantId}/../${key}`)), body])).status).toBe(404);
    expect(readKeys).toEqual([]);
    expect(hits).toEqual([]);
  });
});

describe("template header samples: links", () => {
  it.each(["127.0.0.1", "localhost"])("does not open a link to %s", async (host) => {
    const { status, body: answer } = await create([imageHeader(`${origin.replace("127.0.0.1", host)}/secret`), body]);
    expect(status).toBe(400);
    expect(answer.error).toContain("could not be opened");
    expect(hits).toEqual([]);
  });
});

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "255.255.255.255", "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", "fe80::1", "fd00::1", "64:ff9b::7f00:1",
    "2002:7f00:1::", "2001:db8::1", "not-an-address",
  ])("refuses %s", (address) => expect(isPublicAddress(address)).toBe(false));

  it.each(["8.8.8.8", "172.32.0.1", "2606:4700::1111", "2a00:1450::1"])("allows %s", (address) =>
    expect(isPublicAddress(address)).toBe(true)
  );
});

describe("downloadPublicFile", () => {
  const download = (path: string, options: { maxBytes?: number; timeoutMs?: number } = {}) =>
    downloadPublicFile(path.startsWith("/") ? `${origin}${path}` : path, {
      maxBytes: 1000,
      isAllowedAddress: (address) => address === "127.0.0.1",
      ...options,
    });

  it("returns the file, also after a redirect", async () => {
    const file = await download("/redirect");
    expect(file.bytes.toString()).toBe("file");
    expect(file.contentType).toBe("image/png");
    expect(file.url.pathname).toBe("/file.png");
  });

  it.each(["/to-other-address", "/loop", "/missing", "file:///etc/passwd", "ftp://example.test/a", "not a link"])(
    "refuses %s",
    async (path) => {
      await expect(download(path)).rejects.toMatchObject({ statusCode: 400 });
    }
  );

  it("refuses a link with a login in it, and gives up on a server that does not answer", async () => {
    await expect(download(origin.replace("//", "//user:pass@"))).rejects.toMatchObject({ statusCode: 400 });
    await expect(download("/slow", { timeoutMs: 100 })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("stops at the size limit, whether or not the server announces the size", async () => {
    await expect(download("/file.png", { maxBytes: 3 })).rejects.toMatchObject({ statusCode: 413 });
    await expect(download("/streamed")).rejects.toMatchObject({ statusCode: 413 });
  });
});
