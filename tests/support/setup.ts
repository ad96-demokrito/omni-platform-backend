import { afterAll, beforeEach, vi } from "vitest";
import { resetFakes } from "./fakes";

// Side effects that are not under test: search index, live updates, tenant webhooks and delayed jobs.
vi.mock("../../src/modules/search/search.service", () => ({
  indexMessage: vi.fn(async () => undefined),
  indexContact: vi.fn(async () => undefined),
  removeContactsFromIndex: vi.fn(async () => undefined),
  removeConversationMessagesFromIndex: vi.fn(async () => undefined),
}));
vi.mock("../../src/modules/realtime/websocket.service", () => ({
  emitRealtimeEvent: vi.fn(async () => undefined),
  realtimeGateway: {},
}));
vi.mock("../../src/modules/webhooks/outgoing-webhooks.service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));
vi.mock("../../src/modules/jobs/queue.service", async () => {
  const { campaignJobs, delayedJobs } = await import("./fakes");
  return {
    scheduleDelayedFlowResume: vi.fn(async (data: unknown, delaySeconds: number) => {
      delayedJobs.push({ data: data as never, delaySeconds });
    }),
    enqueueCampaignSend: vi.fn(async (job: unknown) => {
      campaignJobs.push(job as never);
    }),
    scheduleHandoffTimeout: vi.fn(async () => undefined),
  };
});

// Without a parent module, as here, pdf-parse runs a demo on import and looks for its own sample file.
vi.mock("pdf-parse", () => ({ default: vi.fn(async () => ({ text: "" })) }));

// No test may reach a real provider: only calls to this machine are allowed.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  if (hostname !== "localhost" && hostname !== "127.0.0.1") {
    throw new Error(`Blocked network call to ${hostname} in a test`);
  }
  return realFetch(input, init);
}) as typeof fetch;

beforeEach(() => resetFakes());

afterAll(async () => {
  const [{ pool }, { closeMongo }, { redis }] = await Promise.all([
    import("../../src/db/pool"),
    import("../../src/db/mongo"),
    import("../../src/db/redis"),
  ]);
  await Promise.all([pool.end(), closeMongo(), redis.isOpen ? redis.quit() : undefined]);
});
