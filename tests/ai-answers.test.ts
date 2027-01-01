import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { createContact, createConversation, createPublishedFlow, createUser, createWorkspace, setDefaultFlow, startApi, tokenFor, type TestApi, type Workspace } from "./support/fixtures";
import { sentTo } from "./support/fakes";

interface ProviderCall {
  url: string;
  headers: Record<string, string>;
  body: any;
}

const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
let api: TestApi;
let calls: ProviderCall[];
/** Answers the next calls in order; the last one is repeated. */
let answers: Array<() => Response>;

const claude = (text: string, stop_reason = "end_turn") => () =>
  Response.json({
    content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text }],
    stop_reason,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
const refuse = (status: number, type: string) => () => Response.json({ error: { type } }, { status });

beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());

beforeEach(() => {
  calls = [];
  answers = [claude("We deliver in 3 days.")];
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://")) return realFetch(input, init);
    calls.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return (answers.length > 1 ? answers.shift()! : answers[0])();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function createKnowledgeBase(workspace: Workspace, fields: Record<string, unknown> = {}): Promise<string> {
  const created = await api.request("POST", "/api/knowledge-bases", { auth: workspace.auth, body: { name: "Help", ...fields } });
  expect(created.status).toBe(201);
  const added = await api.request("POST", `/api/knowledge-bases/${created.body.id}/documents`, {
    auth: workspace.auth,
    body: { title: "Delivery", raw_content: "Delivery takes three days in every city.", source_type: "text" },
  });
  expect(added.status).toBe(201);
  return created.body.id;
}

const ask = (workspace: Workspace, knowledgeBaseId: string) =>
  api.request("POST", "/api/ai/rag/query", { auth: workspace.auth, body: { knowledgeBaseId, query: "How long is delivery?" } });

describe("knowledge base answers", () => {
  it("asks Claude Haiku 5.5 with the documents and returns its answer with sources", async () => {
    const workspace = await createWorkspace();
    const answer = await ask(workspace, await createKnowledgeBase(workspace, { provider: "anthropic" }));

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ answer: "We deliver in 3 days.", model: "claude-haiku-5-5", provider: "anthropic", tokensUsed: 15 });
    expect(answer.body.sources[0]).toMatchObject({ documentTitle: "Delivery" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(CLAUDE_URL);
    expect(calls[0].body.model).toBe("claude-haiku-5-5");
    expect(calls[0].body.system).toContain("Delivery takes three days");
    expect(calls[0].body.messages.at(-1)).toEqual({ role: "user", content: "How long is delivery?" });
    for (const refused of ["temperature", "top_p", "top_k"]) expect(calls[0].body).not.toHaveProperty(refused);
  });

  it.each([
    ["claude", "claude-3-5-sonnet"],
    ["auto", "claude-3-haiku-20240307"],
    ["anthropic", "gpt-4o-mini"],
  ])("repairs a saved knowledge base with provider %s and model %s", async (provider, model) => {
    const workspace = await createWorkspace();
    const id = await createKnowledgeBase(workspace);
    await query("UPDATE knowledge_bases SET provider = $2, model = $3 WHERE id = $1", [id, provider, model]);

    expect((await ask(workspace, id)).body.answer).toBe("We deliver in 3 days.");
    expect(calls[0].body.model).toBe("claude-haiku-5-5");
    const shown = await api.request("GET", `/api/knowledge-bases/${id}`, { auth: workspace.auth });
    expect(shown.body).toMatchObject({ provider: provider === "claude" ? "anthropic" : provider, model: "claude-haiku-5-5" });
  });

  it("tries once more after a temporary error", async () => {
    const workspace = await createWorkspace();
    const id = await createKnowledgeBase(workspace);
    answers = [refuse(529, "overloaded_error"), claude("Three days.")];
    expect((await ask(workspace, id)).body.answer).toBe("Three days.");
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["Claude refuses the request", refuse(400, "invalid_request_error"), 1],
    ["Claude stays busy", refuse(529, "overloaded_error"), 2],
    ["Claude declines to answer", claude("", "refusal"), 1],
    ["the answer is cut off", claude("We deliver in", "max_tokens"), 1],
  ])("gives an error, not an invented answer, when %s", async (_case, failure, expectedCalls) => {
    const workspace = await createWorkspace();
    const id = await createKnowledgeBase(workspace);
    answers = [failure];
    const answer = await ask(workspace, id);
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "AI_UNAVAILABLE" });
    expect(answer.body).not.toHaveProperty("answer");
    expect(calls).toHaveLength(expectedCalls);
  });

  it.each([["", "anthropic"], ["sk-ant-your-anthropic-api-key", "auto"], ["test-key", "offline"]])(
    "says AI is not set up with key '%s' and provider %s",
    async (key, provider) => {
      vi.stubEnv("ANTHROPIC_API_KEY", key);
      const workspace = await createWorkspace();
      const answer = await ask(workspace, await createKnowledgeBase(workspace, { provider }));
      expect(answer.status).toBe(503);
      expect(answer.body.code).toBe("AI_NOT_CONFIGURED");
      expect(calls).toHaveLength(0);
    }
  );

  it("refuses an unknown provider or model, and does not serve another workspace", async () => {
    const [workspace, other] = await Promise.all([createWorkspace(), createWorkspace()]);
    for (const body of [{ provider: "gemini" }, { provider: 5 }, { model: "a b" }]) {
      const created = await api.request("POST", "/api/knowledge-bases", { auth: workspace.auth, body: { name: "x", ...body } });
      expect(created.status).toBe(400);
    }
    const id = await createKnowledgeBase(workspace);
    expect((await api.request("PATCH", `/api/knowledge-bases/${id}`, { auth: workspace.auth, body: { provider: "x" } })).status).toBe(400);
    expect((await api.request("PATCH", `/api/knowledge-bases/${id}`, { auth: workspace.auth, body: { provider: "openai" } })).body)
      .toMatchObject({ provider: "openai", model: "gpt-4o-mini" });
    expect((await ask(other, id)).body).not.toHaveProperty("answer");
    expect(calls).toHaveLength(0);
  });
});

describe("OpenAI", () => {
  const openai = (text: string, finish_reason = "stop") => () =>
    Response.json({ choices: [{ message: { content: text }, finish_reason }], usage: { total_tokens: 20 } });
  const answerCalls = () => calls.filter((call) => !call.url.endsWith("/embeddings"));
  let claudeAnswer: () => Response;
  let openaiAnswer: () => Response;

  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
    claudeAnswer = claude("From Claude.");
    openaiAnswer = openai("From OpenAI.");
    answers = [
      () => {
        const { url } = calls[calls.length - 1];
        if (url.endsWith("/embeddings")) return Response.json({ data: [{ embedding: [1, 0, 0] }] });
        return url === CLAUDE_URL ? claudeAnswer() : openaiAnswer();
      },
    ];
  });

  it("answers with GPT-4o mini and searches with OpenAI embeddings", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const workspace = await createWorkspace();
    const answer = await ask(workspace, await createKnowledgeBase(workspace, { provider: "openai" }));

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ answer: "From OpenAI.", model: "gpt-4o-mini", provider: "openai", tokensUsed: 20 });
    expect(answer.body.sources[0]).toMatchObject({ documentTitle: "Delivery", similarityScore: 1 });
    const [call] = answerCalls();
    expect(call.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(call.headers.Authorization).toBe("Bearer openai-test-key");
    expect(call.body.model).toBe("gpt-4o-mini");
    expect(call.body.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("Delivery takes three days") });
    expect(call.body.messages.at(-1)).toEqual({ role: "user", content: "How long is delivery?" });
  });

  it("is the backup for Automatic when Claude fails, also in the Inbox", async () => {
    const workspace = await createWorkspace();
    const id = await createKnowledgeBase(workspace, { provider: "auto" });
    expect((await ask(workspace, id)).body).toMatchObject({ answer: "From Claude.", provider: "anthropic" });

    claudeAnswer = refuse(400, "invalid_request_error");
    expect((await ask(workspace, id)).body).toMatchObject({ answer: "From OpenAI.", provider: "openai", model: "gpt-4o-mini" });

    openaiAnswer = openai(JSON.stringify({ intent: "complaint" }));
    const classified = await api.request("POST", "/api/ai/classify", { auth: workspace.auth, body: { text: "Bad!" } });
    expect(classified.body.intent).toBe("complaint");
    expect(answerCalls().at(-1)?.body.response_format).toEqual({ type: "json_object" });
  });

  it.each([
    ["anthropic", "api.openai.com/v1/chat"],
    ["openai", "api.anthropic.com"],
  ])("a knowledge base on %s never goes to the other provider", async (provider, otherUrl) => {
    claudeAnswer = openaiAnswer = refuse(400, "invalid_request_error");
    const workspace = await createWorkspace();
    expect((await ask(workspace, await createKnowledgeBase(workspace, { provider }))).status).toBe(503);
    expect(calls.some((call) => call.url.includes(otherUrl))).toBe(false);
  });

  it.each([
    ["the key is refused", refuse(401, "invalid_request_error"), 1],
    ["it stays busy", refuse(429, "rate_limit_error"), 2],
    ["the answer is cut off", openai("We deliver in", "length"), 1],
    ["the answer is blocked", openai("", "content_filter"), 1],
  ])("gives an error, not an invented answer, when %s", async (_case, failure, expectedCalls) => {
    openaiAnswer = failure;
    const workspace = await createWorkspace();
    const answer = await ask(workspace, await createKnowledgeBase(workspace, { provider: "openai" }));
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "AI_UNAVAILABLE" });
    expect(answerCalls()).toHaveLength(expectedCalls);
  });
});

describe("AI in a flow", () => {
  async function runFlow(): Promise<string[]> {
    const workspace = await createWorkspace();
    const contact = await createContact(workspace);
    const flowId = await createPublishedFlow(workspace, {
      entryNodeId: "ai",
      nodes: [
        { id: "ai", type: "ai_agent", knowledgeBaseId: await createKnowledgeBase(workspace), onFallback: "human", next: "end" },
        { id: "human", type: "message", text: "A colleague will help you.", next: "end" },
        { id: "end", type: "end" },
      ],
    } as never);
    await setDefaultFlow(workspace, flowId);
    await api.inbound(workspace, contact, { type: "text", text: { body: "How long is delivery?" } });
    await vi.waitFor(() => expect(sentTo(contact.phone)).toHaveLength(1), { timeout: 5000 });
    return sentTo(contact.phone).map((m) => (m as { text?: string }).text ?? "");
  }

  it("sends the customer Claude's answer", async () => {
    expect(await runFlow()).toEqual(["We deliver in 3 days."]);
  });

  it("takes the fallback route when Claude fails, and sends nothing invented", async () => {
    answers = [refuse(401, "authentication_error")];
    expect(await runFlow()).toEqual(["A colleague will help you."]);
  });
});

describe("Inbox helpers", () => {
  const replies = { suggestions: [{ title: "Yes", text: "Yes, it is.", category: "resolution", confidence: 0.9 }], contextSummary: "Asks about stock" };
  const classification = { intent: "order_status", sentiment: "neutral", confidence: 0.9, urgencyScore: 7, entities: {} };

  async function createChat(workspace: Workspace): Promise<string> {
    const contact = await createContact(workspace);
    await api.inbound(workspace, contact, { type: "text", text: { body: "Is it in stock?" } });
    const find = () => queryOne<{ id: string }>("SELECT id FROM conversations WHERE tenant_id = $1", [workspace.tenantId]);
    await vi.waitFor(async () => expect(await find()).toBeTruthy());
    return (await find())!.id;
  }

  it("suggests and classifies, also when the JSON is wrapped in text", async () => {
    const workspace = await createWorkspace();
    const conversationId = await createChat(workspace);
    answers = [claude("```json\n" + JSON.stringify(replies) + "\n```"), claude(JSON.stringify(classification))];
    const suggested = await api.request("POST", "/api/ai/copilot/suggest", { auth: workspace.auth, body: { conversationId } });
    expect(suggested.body).toEqual(replies);
    const classified = await api.request("POST", "/api/ai/classify", { auth: workspace.auth, body: { text: "Where is my order?" } });
    expect(classified.body).toMatchObject({ intent: "order_status", urgencyScore: 1 });
  });

  it("gives an error instead of a made-up result", async () => {
    const workspace = await createWorkspace();
    const conversationId = await createChat(workspace);
    answers = [claude("Sorry, I cannot do that.")];
    for (const [path, body] of [
      ["copilot/suggest", { conversationId }],
      ["copilot/summarize", { conversationId }],
      ["classify", { text: "Hello" }],
    ] as const) {
      expect((await api.request("POST", `/api/ai/${path}`, { auth: workspace.auth, body })).status, path).toBe(503);
    }
    answers = [refuse(400, "invalid_request_error")];
    const rephrased = await api.request("POST", "/api/ai/copilot/rephrase", { auth: workspace.auth, body: { text: "Hi" } });
    expect(rephrased.status).toBe(503);
  });

  it("makes no paid call for a chat without messages", async () => {
    const workspace = await createWorkspace();
    const conversationId = await createConversation(workspace, await createContact(workspace));
    const suggested = await api.request("POST", "/api/ai/copilot/suggest", { auth: workspace.auth, body: { conversationId } });
    expect(suggested.body).toEqual({ suggestions: [] });
    expect((await api.request("POST", "/api/ai/copilot/summarize", { auth: workspace.auth, body: { conversationId } })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("keeps a viewer out of knowledge base changes", async () => {
    const workspace = await createWorkspace();
    const viewer = tokenFor(workspace.tenantId, await createUser(workspace.tenantId, "viewer"), "viewer");
    expect((await api.request("POST", "/api/knowledge-bases", { auth: viewer, body: { name: "x" } })).status).toBe(403);
  });
});
