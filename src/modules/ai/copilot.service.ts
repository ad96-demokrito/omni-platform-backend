import { query } from "../../db/pool";
import { listMessages } from "../messages/messages.service";
import {
  CopilotSuggestResult,
  CopilotSummarizeResult,
  CopilotRephraseResult,
  CopilotTone,
  IntentClassificationResult,
} from "./ai.types";
import { AIProvider, ChatMessage } from "./ai.provider";
import { httpError } from "../../utils/http-error";
import { logger } from "../../utils/logger";
import { assertAiAllowed } from "../billing/plan-limits.service";

const log = logger.child({ module: "copilot-service" });

const INTENTS = ["sales_inquiry", "support_issue", "order_status", "complaint", "general_faq"] as const;
const SENTIMENTS = ["positive", "neutral", "negative", "urgent"] as const;

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isIntent = (value: unknown): value is (typeof INTENTS)[number] => oneOf(INTENTS, value) !== undefined;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const optionalText = (value: unknown): string | undefined => (isText(value) ? value : undefined);
const toScore = (value: unknown): number => (typeof value === "number" ? Math.min(1, Math.max(0, value)) : 0);

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return allowed.find((item) => item === value);
}

const unusableAnswer = (): Error =>
  httpError(503, "AI gave an answer that cannot be used. Please try again.", { expose: true, code: "AI_UNAVAILABLE" });

/** Reads the JSON object in an answer, also when the model wrote text or a code fence around it. */
function parseJsonAnswer(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "");
    if (isRecord(parsed)) return parsed;
  } catch {
    // Reported below, like an answer without JSON.
  }
  throw unusableAnswer();
}

/** A field the answer is useless without: never replaced by an invented value. */
function requireField<T>(answer: Record<string, unknown>, key: string, isValid: (value: unknown) => value is T): T {
  const value = answer[key];
  if (!isValid(value)) throw unusableAnswer();
  return value;
}

export class CopilotService {
  /**
   * Generates 3 contextual smart-reply suggestions for live agents in the Unified Inbox.
   */
  public static async suggestReplies(
    tenantId: string,
    conversationId: string,
    customContext?: string
  ): Promise<CopilotSuggestResult> {
    // 1. Fetch recent messages
    const recentMessages = await listMessages(tenantId, conversationId, { limit: 6 });
    if (recentMessages.length === 0) return { suggestions: [] };

    await assertAiAllowed(tenantId);
    const startTime = Date.now();
    const formattedHistory = recentMessages
      .map((m) => {
        const sender = m.direction === "inbound" ? "Customer" : "Agent";
        const content = m.text || (m.content ? JSON.stringify(m.content) : "[Media]");
        return `${sender}: ${content}`;
      })
      .join("\n");

    const systemPrompt = `You are an AI Support Copilot assisting live agents.
Based on the conversation history and context, generate 3 smart, distinct, and helpful reply suggestions for the agent to send.
- Suggestion 1: Direct Answer / Solution / Confirmation
- Suggestion 2: Clarification / Further Assistance
- Suggestion 3: Polite Follow-up or Action Step

Output MUST be a JSON object with this exact structure:
{
  "suggestions": [
    {
      "title": "Short 2-4 word summary",
      "text": "Full proposed message text ready to be sent to the customer",
      "category": "resolution" | "greeting" | "clarification" | "closing" | "commerce",
      "confidence": 0.95
    }
  ],
  "contextSummary": "One sentence summary of the current issue"
}`;

    const userPrompt = `Conversation History:\n${formattedHistory}\n\n${
      customContext ? `Additional Context: ${customContext}` : ""
    }\n\nGenerate 3 smart reply suggestions.`;

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    const completion = await AIProvider.complete(messages, {
      temperature: 0.3,
      jsonMode: true,
      systemPrompt,
    });

    const parsed = parseJsonAnswer(completion.text);
    const result: CopilotSuggestResult = {
      suggestions: requireField(parsed, "suggestions", Array.isArray),
      contextSummary: optionalText(parsed.contextSummary),
    };

    // Telemetry log
    await query(
      `INSERT INTO ai_logs (tenant_id, conversation_id, feature, prompt, response, latency_ms, tokens_used, model)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        tenantId,
        conversationId,
        "copilot_suggest",
        userPrompt,
        JSON.stringify(result),
        Date.now() - startTime,
        completion.tokensUsed,
        completion.model,
      ]
    ).catch((err) => log.warn("Failed to record AI log", { error: err.message }));

    return result;
  }

  /**
   * Summarizes a conversation thread for quick agent handoff, CRM logs, and supervisor reviews.
   */
  public static async summarizeConversation(
    tenantId: string,
    conversationId: string
  ): Promise<CopilotSummarizeResult> {
    // 1. Fetch conversation history
    const recentMessages = await listMessages(tenantId, conversationId, { limit: 20 });
    if (recentMessages.length === 0) throw httpError(400, "This conversation has no messages yet");

    await assertAiAllowed(tenantId);
    const startTime = Date.now();

    const formattedHistory = recentMessages
      .map((m) => {
        const sender = m.direction === "inbound" ? "Customer" : "Agent";
        const content = m.text || (m.content ? JSON.stringify(m.content) : "[Media]");
        return `${sender}: ${content}`;
      })
      .join("\n");

    const systemPrompt = `You are an AI Support Analyst. Summarize the following customer conversation for internal agent handoff.
Output MUST be a JSON object with this exact structure:
{
  "summary": "Concise 2-3 sentence overview of the conversation and current status",
  "keyPoints": ["Bullet 1", "Bullet 2", "Bullet 3"],
  "sentiment": "positive" | "neutral" | "negative" | "urgent",
  "intent": "sales_inquiry" | "support_issue" | "order_status" | "complaint" | "general_faq",
  "suggestedAction": "Recommended next action for the agent",
  "language": "English"
}`;

    const userPrompt = `Conversation:\n${formattedHistory}\n\nGenerate structured summary.`;

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    const completion = await AIProvider.complete(messages, {
      temperature: 0.2,
      jsonMode: true,
      systemPrompt,
    });

    const parsed = parseJsonAnswer(completion.text);
    const result: CopilotSummarizeResult = {
      summary: requireField(parsed, "summary", isText),
      keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.filter(isText) : [],
      sentiment: oneOf(SENTIMENTS, parsed.sentiment) ?? "neutral",
      intent: requireField(parsed, "intent", isIntent),
      suggestedAction: optionalText(parsed.suggestedAction) ?? "",
      language: optionalText(parsed.language) ?? "",
    };

    // Telemetry log
    await query(
      `INSERT INTO ai_logs (tenant_id, conversation_id, feature, prompt, response, latency_ms, tokens_used, model, sentiment, intent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        tenantId,
        conversationId,
        "copilot_summarize",
        userPrompt,
        JSON.stringify(result),
        Date.now() - startTime,
        completion.tokensUsed,
        completion.model,
        result.sentiment,
        result.intent,
      ]
    ).catch((err) => log.warn("Failed to record AI log", { error: err.message }));

    return result;
  }

  /**
   * Rephrases or translates a draft message into a specific tone or language.
   */
  public static async rephraseMessage(
    tenantId: string,
    text: string,
    tone: CopilotTone = "professional",
    targetLanguage?: string
  ): Promise<CopilotRephraseResult> {
    await assertAiAllowed(tenantId);
    const startTime = Date.now();

    let instruction = "";
    switch (tone) {
      case "professional":
        instruction = "Rewrite this message in a polite, highly professional, corporate customer support tone.";
        break;
      case "friendly":
        instruction = "Rewrite this message in a warm, welcoming, empathetic, and friendly conversational tone.";
        break;
      case "concise":
        instruction = "Make this message as concise, direct, and clear as possible without losing any vital information.";
        break;
      case "bullet_points":
        instruction = "Format this message clearly into clean, well-structured bullet points.";
        break;
      case "translate":
        instruction = `Translate this message accurately and naturally into ${targetLanguage || "Spanish"}, maintaining a professional support tone.`;
        break;
      default:
        instruction = "Improve the clarity and politeness of this customer message.";
    }

    const systemPrompt = `You are an AI Text Editor for customer service agents. ${instruction}\nReturn ONLY the rephrased message text without quotes, conversational preambles, or markdown commentary.`;

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: text },
    ];

    const completion = await AIProvider.complete(messages, {
      temperature: 0.3,
      systemPrompt,
    });

    const cleanRephrased = completion.text.trim().replace(/^["']|["']$/g, "");

    // Telemetry log
    await query(
      `INSERT INTO ai_logs (tenant_id, feature, prompt, response, latency_ms, tokens_used, model)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        tenantId,
        "copilot_rephrase",
        `[Tone: ${tone}] ${text}`,
        cleanRephrased,
        Date.now() - startTime,
        completion.tokensUsed,
        completion.model,
      ]
    ).catch((err) => log.warn("Failed to record AI log", { error: err.message }));

    return {
      original: text,
      rephrased: cleanRephrased,
      tone,
      targetLanguage,
    };
  }

  /**
   * Classifies message intent, sentiment, urgency, and extracts key entities.
   */
  public static async classifyIntentAndSentiment(
    tenantId: string,
    text: string
  ): Promise<IntentClassificationResult> {
    await assertAiAllowed(tenantId);
    const startTime = Date.now();

    const systemPrompt = `You are an AI Intent Classifier for customer conversations.
Classify the following customer message into one of these intents:
- 'sales_inquiry' (pricing, quotes, product features, buying)
- 'support_issue' (bugs, troubleshooting, broken features, how-to)
- 'order_status' (tracking, shipping, delivery updates, invoice)
- 'complaint' (refund requests, angry feedback, cancellations)
- 'general_faq' (hours, location, general info)

Determine:
- sentiment: 'positive' | 'neutral' | 'negative' | 'urgent'
- urgencyScore: number between 0.0 and 1.0
- confidence: number between 0.0 and 1.0
- entities: extracted key-value pairs (e.g. orderId, productName, email, phone)

Output MUST be a JSON object with this exact structure:
{
  "intent": "sales_inquiry" | "support_issue" | "order_status" | "complaint" | "general_faq",
  "confidence": 0.95,
  "sentiment": "positive" | "neutral" | "negative" | "urgent",
  "urgencyScore": 0.3,
  "entities": {}
}`;

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: text },
    ];

    const completion = await AIProvider.complete(messages, {
      temperature: 0.1,
      jsonMode: true,
      systemPrompt,
    });

    const parsed = parseJsonAnswer(completion.text);
    const result: IntentClassificationResult = {
      intent: requireField(parsed, "intent", isIntent),
      confidence: toScore(parsed.confidence),
      sentiment: oneOf(SENTIMENTS, parsed.sentiment) ?? "neutral",
      urgencyScore: toScore(parsed.urgencyScore),
      entities: isRecord(parsed.entities) ? parsed.entities : {},
    };

    // Telemetry log
    await query(
      `INSERT INTO ai_logs (tenant_id, feature, prompt, response, latency_ms, tokens_used, model, sentiment, intent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        tenantId,
        "intent_classification",
        text,
        JSON.stringify(result),
        Date.now() - startTime,
        completion.tokensUsed,
        completion.model,
        result.sentiment,
        result.intent,
      ]
    ).catch((err) => log.warn("Failed to record AI log", { error: err.message }));

    return result;
  }
}
