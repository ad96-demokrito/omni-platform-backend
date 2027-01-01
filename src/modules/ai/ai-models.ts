import { AIProviderType } from "./ai.types";

/** The default model of each provider; chosen for their price. */
export const CLAUDE_MODEL = "claude-haiku-5-5";
export const OPENAI_MODEL = "gpt-6-luna";

const PROVIDERS: readonly string[] = ["auto", "anthropic", "openai", "offline"];
/** Names older versions of the web app saved. */
const OLD_PROVIDER_NAMES: Record<string, AIProviderType> = { claude: "anthropic", fallback: "offline" };

/** The provider as the server knows it, or null when the value is not one. */
export function parseProvider(value: unknown): AIProviderType | null {
  if (typeof value !== "string") return null;
  if (Object.prototype.hasOwnProperty.call(OLD_PROVIDER_NAMES, value)) return OLD_PROVIDER_NAMES[value];
  return PROVIDERS.includes(value) ? (value as AIProviderType) : null;
}

/** The model to call: the saved one when this provider still has it, otherwise our default. */
export function modelFor(provider: "anthropic" | "openai", saved?: string | null): string {
  if (provider === "openai") {
    // OpenAI shuts down the GPT-4 models on 2027-01-14.
    return saved?.startsWith("gpt-") && !saved.startsWith("gpt-4") ? saved : OPENAI_MODEL;
  }
  // All Claude 3 models are retired.
  return saved?.startsWith("claude-") && !saved.startsWith("claude-3") ? saved : CLAUDE_MODEL;
}

/** Replaces old names in a saved knowledge base, so every reader sees what is really used. */
export function withCurrentModel<T extends { provider: AIProviderType; model: string }>(row: T): T {
  const provider = parseProvider(row.provider) ?? "auto";
  return { ...row, provider, model: modelFor(provider === "openai" ? "openai" : "anthropic", row.model) };
}
