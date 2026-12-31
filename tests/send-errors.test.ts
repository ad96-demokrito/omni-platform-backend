import { createServer, IncomingMessage, Server, ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsAppAdapter } from "../src/modules/channels/adapters/whatsapp.adapter";
import { ChannelSendError } from "../src/modules/channels/send-error";

let server: Server | undefined;

beforeEach(() => {
  vi.mocked(WhatsAppAdapter.prototype.send).mockRestore(); // this file tests the real one
});
afterEach(async () => {
  delete process.env.META_GRAPH_API_BASE_URL;
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** A stand-in for Meta on this machine. */
async function metaAnswers(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<void> {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => handler(req, res));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  process.env.META_GRAPH_API_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const metaError = (status: number, code: number) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { code, message: `(#${code}) error` } }));
};

async function sendError(): Promise<ChannelSendError> {
  const err = await new WhatsAppAdapter()
    .send(
      { toExternalContactId: "910000000000", type: "text", text: "hi" },
      { phoneNumberId: "1", accessToken: "test-token" }
    )
    .then(
      () => undefined,
      (e: unknown) => e
    );
  expect(err).toBeInstanceOf(ChannelSendError);
  return err as ChannelSendError;
}

describe("what a failed WhatsApp send means", () => {
  it.each([
    [400, 130429, "retryable", true],
    [400, 80007, "retryable", true],
    [400, 4, "retryable", true],
    [400, 131056, "retryable", false],
    [429, 999, "retryable", true],
    [400, 131047, "refused", false],
    [400, 131048, "refused", false],
    [401, 190, "refused", false],
    [500, 131000, "unknown", false],
    [503, 131016, "unknown", false],
  ])("HTTP %i with code %i is %s", async (status, code, outcome, affectsChannel) => {
    await metaAnswers(metaError(status, code));
    expect(await sendError()).toMatchObject({ outcome, affectsChannel, providerCode: String(code) });
  });

  it("treats a gateway error page as unknown", async () => {
    await metaAnswers((_req, res) => res.writeHead(502).end("<html>Bad gateway</html>"));
    expect(await sendError()).toMatchObject({ outcome: "unknown", providerCode: undefined });
  });

  it("treats a connection dropped after the request as unknown", async () => {
    await metaAnswers((req) => req.socket.destroy());
    expect((await sendError()).outcome).toBe("unknown");
  });

  it("treats an answer cut off halfway as unknown", async () => {
    await metaAnswers((req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write('{"messages":');
      setTimeout(() => req.socket.destroy(), 20);
    });
    expect((await sendError()).outcome).toBe("unknown");
  });

  it("retries when no connection was made", async () => {
    await metaAnswers(() => undefined);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    expect(await sendError()).toMatchObject({ outcome: "retryable", affectsChannel: true });
  });

  it("treats a timeout as unknown", async () => {
    await metaAnswers(() => undefined); // never answers
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = sendError();
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await pending).outcome).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });
});
