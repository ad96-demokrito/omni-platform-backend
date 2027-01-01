import { AIProviderType } from "./ai.types";
import { modelFor } from "./ai-models";
import { httpError } from "../../utils/http-error";
import { logger } from "../../utils/logger";

const log = logger.child({ module: "ai-provider" });

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 500;
/** For Claude this also covers its thinking, so it leaves room beyond a normal answer. Only used tokens are billed. */
const DEFAULT_MAX_TOKENS = 4096;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionOptions {
  provider?: AIProviderType;
  model?: string;
  /** OpenAI only: current Claude models refuse a request with a temperature. */
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  jsonMode?: boolean;
}

export interface CompletionResponse {
  text: string;
  provider: string;
  model: string;
  tokensUsed: number;
  latencyMs: number;
}

type ProviderAnswer = Pick<CompletionResponse, "text" | "model" | "tokensUsed">;

interface AnthropicResponse {
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

interface OpenAIResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  usage?: { total_tokens?: number };
}

/** An API key, or null when it is missing or still the value from .env.example. */
function apiKey(name: "ANTHROPIC_API_KEY" | "OPENAI_API_KEY"): string | null {
  const key = process.env[name]?.trim();
  return !key || key.includes("placeholder") || key.includes("-your-") ? null : key;
}

const isTemporary = (status: number): boolean => status === 429 || status >= 500;

/** POSTs JSON with a time limit and one retry. Errors name the status and error type, never the prompt. */
async function postJson<T>(url: string, headers: Record<string, string>, payload: unknown): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return (await response.json()) as T;

    const body = (await response.json().catch(() => null)) as { error?: { type?: string } } | null;
    if (!isTemporary(response.status) || attempt === MAX_ATTEMPTS) {
      throw new Error(`HTTP ${response.status} ${body?.error?.type ?? ""}`.trim());
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
}

/**
 * Sends a conversation to Claude or OpenAI. It returns a real answer or throws: callers must never pass on an invented
 * one, because it can go straight to a customer.
 */
export class AIProvider {
  public static async complete(
    messages: ChatMessage[],
    options: CompletionOptions = {}
  ): Promise<CompletionResponse> {
    const startTime = Date.now();
    const wanted = options.provider ?? "auto";
    const candidates = [
      { provider: "anthropic" as const, key: apiKey("ANTHROPIC_API_KEY"), call: this.callAnthropic },
      { provider: "openai" as const, key: apiKey("OPENAI_API_KEY"), call: this.callOpenAI },
    ].filter((candidate) => wanted === "auto" || wanted === candidate.provider);

    let wasCalled = false;
    for (const { provider, key, call } of candidates) {
      if (!key) continue;
      wasCalled = true;
      try {
        const answer = await call(messages, options, key);
        if (!answer.text.trim()) throw new Error("empty answer");
        return { ...answer, provider, latencyMs: Date.now() - startTime };
      } catch (err) {
        log.error("AI call failed", { provider, error: (err as Error).message });
      }
    }

    if (wasCalled) {
      throw httpError(503, "AI is not available right now. Please try again in a moment.", {
        expose: true,
        code: "AI_UNAVAILABLE",
      });
    }
    log.error("No API key for the chosen AI provider", { provider: wanted });
    throw httpError(503, "AI is not set up for this provider. Choose another one or contact support.", {
      expose: true,
      code: "AI_NOT_CONFIGURED",
    });
  }

  private static async callAnthropic(
    messages: ChatMessage[],
    options: CompletionOptions,
    key: string
  ): Promise<ProviderAnswer> {
    const model = modelFor("anthropic", options.model);
    const turns = messages.filter((m) => m.role !== "system").map(({ role, content }) => ({ role, content }));
    // A cut-off history can begin with our own reply; the API wants the customer first.
    while (turns[0]?.role === "assistant") turns.shift();

    const response = await postJson<AnthropicResponse>(
      "https://api.anthropic.com/v1/messages",
      { "x-api-key": key, "anthropic-version": "2023-06-01" },
      {
        model,
        max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        system: options.systemPrompt ?? messages.find((m) => m.role === "system")?.content,
        output_config: { effort: "low" }, // short support answers: fast and cheap
        messages: turns,
      }
    );
    if (response.stop_reason !== "end_turn") throw new Error(`stopped with ${response.stop_reason}`);

    return {
      // Thinking blocks can come before the answer.
      text: (response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join(""),
      model,
      tokensUsed: (response.usage?.input_tokens ?? 0) + (response.usage?.output_tokens ?? 0),
    };
  }

  private static async callOpenAI(
    messages: ChatMessage[],
    options: CompletionOptions,
    key: string
  ): Promise<ProviderAnswer> {
    const model = modelFor("openai", options.model);
    const needsSystem = options.systemPrompt && !messages.some((m) => m.role === "system");

    const response = await postJson<OpenAIResponse>(
      "https://api.openai.com/v1/chat/completions",
      { Authorization: `Bearer ${key}` },
      {
        model,
        messages: needsSystem ? [{ role: "system", content: options.systemPrompt }, ...messages] : messages,
        temperature: options.temperature ?? 0.2,
        max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(options.jsonMode ? { response_format: { type: "json_object" } } : {}),
      }
    );
    const choice = response.choices?.[0];
    if (choice?.finish_reason !== "stop") throw new Error(`stopped with ${choice?.finish_reason}`);

    return {
      text: choice.message?.content ?? "",
      model,
      tokensUsed: response.usage?.total_tokens ?? 0,
    };
  }
}
