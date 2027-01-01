import type { Filter } from "mongodb";
import { randomUUID } from "crypto";
import { getMongoDb } from "../../db/mongo";
import { query, queryOne } from "../../db/pool";
import {
  touchLastMessageAt,
  touchLastInboundAt,
  getConversation,
  claimOnHumanReply,
  pauseBotForConversation,
  reopenOnCustomerMessage,
  computeSessionWindow,
} from "../conversations/conversations.service";
import { assertChannelActive, getChannelWithCredentials } from "../channels/channels.service";
import { getAdapter } from "../channels/channel-registry";
import { ChannelSendError } from "../channels/send-error";
import { resolveHeaderMediaUrl } from "../../db/object-storage";
import type { OutboundCarouselCard } from "../channels/adapters/channel-adapter.interface";
import { CarouselCardInput, findBlankTemplateValue, prepareCarouselForSend } from "../channels/carousel-send";
import { normalizeButtonValues, type TemplateButtonValue } from "../channels/template-button-values";
import {
  isSafeMediaKey,
  keyFromMediaUrl,
  providerMediaUrl,
  signedMediaUrl,
  tenantOwnsKey,
} from "../media/media.service";
import { loadTemplateSnapshot, type TemplateSnapshot } from "../whatsapp-onboarding/template-snapshot";
import { messagePreview, messageText } from "./message-text";
import { httpError, isUuid } from "../../utils/http-error";
import { indexMessage } from "../search/search.service";
import { emitRealtimeEvent } from "../realtime/websocket.service";
import { dispatchWebhookEvent } from "../webhooks/outgoing-webhooks.service";
import { assertWithinLimit, recordUsage } from "../billing/plan-limits.service";
import type { OptInStatus } from "../contacts/opt-in";
import { logger } from "../../utils/logger";

/**
 * Why a message is sent, which decides whether an opt-out blocks it:
 *   agent     - a person (or the tenant's own API client) replying in a conversation
 *   reply     - the bot answering a message the customer just sent
 *   automated - campaigns, drips, and flow steps started by a timer or a delivery receipt; blocked after STOP
 */
export type MessagePurpose = "agent" | "reply" | "automated";

/** What the WhatsApp adapter sends when no language is given. */
const DEFAULT_TEMPLATE_LANGUAGE = "en";

export const OPTED_OUT_CODE = "OPTED_OUT";
export const OPTED_OUT_MESSAGE = "Not sent: contact opted out of messages";

/**
 * Messages live in MongoDB, not Postgres — per architecture doc §3, chat
 * logs are high write volume with semi-structured payloads that vary per
 * channel, which is exactly the shape Mongo is suited for. Everything else
 * (tenants, contacts, conversations) stays relational in Postgres;
 * conversationId/tenantId here are just plain string fields, not enforced
 * foreign keys — Mongo doesn't have those, so referential integrity for
 * messages is the app's responsibility, not the database's.
 */
export interface Message {
  _id?: string;
  id: string;
  tenant_id: string;
  tenantId?: string;
  conversation_id: string;
  conversationId?: string;
  direction: "inbound" | "outbound";
  type: string;
  text?: string;
  /** One line for a conversation list; for a template the text the customer received. */
  preview?: string;
  mediaUrl?: string;
  mediaStorageKey?: string;
  content: Record<string, any>;
  sender_user_id: string | null;
  senderUserId?: string | null;
  senderType?: "customer" | "agent" | "bot" | "system";
  sent_at: string;
  sentAt?: string;
  createdAt?: string;
  created_at?: string;
  provider_message_id?: string;
  providerMessageId?: string;
  status?: "received" | "sent" | "delivered" | "read" | "failed";
  errorCode?: string;
  errorMessage?: string;
  error_code?: string;
  error_message?: string;
}

interface MessageDoc {
  id: string;
  tenantId: string;
  conversationId: string;
  direction: "inbound" | "outbound";
  type: string;
  content: Record<string, any>;
  senderUserId: string | null;
  sentAt: Date;
  providerMessageId?: string;
  latestStatus?: "sent" | "delivered" | "read" | "failed";
  latestStatusAt?: Date;
  errorCode?: string;
  errorMessage?: string;
}

interface MessageStatusEventDoc {
  id: string;
  tenantId: string;
  messageId: string;
  providerMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  errorCode?: string;
  errorMessage?: string;
  timestamp: Date;
}

/**
 * The key if it is one of this tenant's own files. A message can hold any link its sender typed, so a key found in one
 * must never be signed unchecked: that would hand out another tenant's file.
 */
function ownMediaKey(tenantId: string, key: unknown): string | undefined {
  return isSafeMediaKey(key) && tenantOwnsKey(tenantId, key) ? key : undefined;
}

/** Re-links each carousel card's stored file with a fresh signed URL (stored URLs would go stale). */
function withSignedCarouselMedia(tenantId: string, content: Record<string, any>): Record<string, any> {
  const cards: unknown = content?.carouselCards;
  if (!Array.isArray(cards)) return content;
  return {
    ...content,
    carouselCards: cards.map((card: Record<string, any>) => {
      const key = ownMediaKey(tenantId, card?.mediaStorageKey);
      return { ...card, mediaUrl: key ? signedMediaUrl(key) : card?.headerValue };
    }),
  };
}

function toMessage(doc: MessageDoc): Message {
  // Older webchat uploads were saved with type "file"; every consumer understands "document".
  const type = doc.type === "file" ? "document" : doc.type;

  const isoDate = doc.sentAt ? new Date(doc.sentAt).toISOString() : new Date().toISOString();
  const storedUrl = doc.content?.headerValue || doc.content?.mediaUrl || doc.content?.mediaProviderId;
  // Old rows only kept a /api/media/file?key= URL, so recover the key from it.
  const mediaStorageKey = ownMediaKey(doc.tenantId, doc.content?.mediaStorageKey || keyFromMediaUrl(storedUrl));
  // The stored URL may have expired (presigned) or be relative to the wrong origin, so a file we hold
  // is always re-linked with a fresh signed URL.
  const mediaUrl = mediaStorageKey ? signedMediaUrl(mediaStorageKey) : storedUrl;

  return {
    _id: doc.id,
    id: doc.id,
    tenant_id: doc.tenantId,
    tenantId: doc.tenantId,
    conversation_id: doc.conversationId,
    conversationId: doc.conversationId,
    direction: doc.direction,
    type,
    text: messageText(type, doc.content),
    preview: messagePreview(type, doc.content),
    mediaUrl,
    mediaStorageKey,
    content: withSignedCarouselMedia(doc.tenantId, doc.content),
    sender_user_id: doc.senderUserId,
    senderUserId: doc.senderUserId,
    senderType: doc.direction === "inbound" ? "customer" : (doc.senderUserId ? "agent" : "bot"),
    sent_at: isoDate,
    sentAt: isoDate,
    createdAt: isoDate,
    created_at: isoDate,
    provider_message_id: doc.providerMessageId,
    providerMessageId: doc.providerMessageId,
    status: doc.latestStatus || (doc.direction === "inbound" ? "received" : "sent"),
    errorCode: doc.errorCode,
    errorMessage: doc.errorMessage,
    error_code: doc.errorCode,
    error_message: doc.errorMessage,
  };
}

// The indexes are made once per process: re-issuing three createIndex calls on every message read/write (the webchat
// widget reads every few seconds) is three wasted round trips each time. A failed attempt is retried on the next call.
let messageIndexesReady: Promise<void> | null = null;

const MONGO_DUPLICATE_KEY_ERROR = 11000;

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === MONGO_DUPLICATE_KEY_ERROR;
}

// Meta retries webhooks, and two retries can arrive at the same moment, which a find-then-insert check cannot
// catch. These unique indexes make the database the final judge. They are created best-effort: if old data already
// holds duplicates the index fails, we log it and keep serving (the find-then-insert check still applies).
let dedupIndexesReady: Promise<void> | null = null;

function ensureDedupIndexes(): Promise<void> {
  if (!dedupIndexesReady) {
    dedupIndexesReady = (async () => {
      try {
        const db = await getMongoDb();
        await db.collection("messages").createIndex(
          { tenantId: 1, providerMessageId: 1, direction: 1 },
          { unique: true, partialFilterExpression: { providerMessageId: { $type: "string" } } }
        );
        await db.collection("message_status_events").createIndex(
          { tenantId: 1, providerMessageId: 1, status: 1 },
          { unique: true, partialFilterExpression: { providerMessageId: { $type: "string" } } }
        );
      } catch (err) {
        logger.warn("Could not create unique dedup indexes for messages (existing duplicates?)", err);
      }
    })();
  }
  return dedupIndexesReady;
}

async function getMessagesCollection() {
  const db = await getMongoDb();
  const collection = db.collection<MessageDoc>("messages");
  await ensureDedupIndexes();
  if (!messageIndexesReady) {
    // Not waited for: reading a page works without it, and building it can take long on a large collection.
    collection.createIndex({ conversationId: 1, sentAt: 1, _id: 1 }).catch((err) => {
      logger.warn("Could not create the index for message pages", err);
    });
    messageIndexesReady = Promise.all([
      collection.createIndex({ conversationId: 1, sentAt: 1 }),
      collection.createIndex({ tenantId: 1 }),
      collection.createIndex({ providerMessageId: 1 }),
    ])
      .then(() => undefined)
      .catch((err) => {
        messageIndexesReady = null;
        throw err;
      });
  }
  await messageIndexesReady;
  return collection;
}

async function getMessageStatusEventsCollection() {
  const db = await getMongoDb();
  const collection = db.collection<MessageStatusEventDoc>("message_status_events");
  await collection.createIndex({ providerMessageId: 1 });
  await collection.createIndex({ messageId: 1 });
  await collection.createIndex({ tenantId: 1, timestamp: -1 });
  await ensureDedupIndexes();
  return collection;
}

export async function recordInboundMessage(params: {
  tenantId: string;
  conversationId: string;
  type: string;
  content: Record<string, any>;
  sentAt: Date;
  providerMessageId?: string;
  /** Status to store with the message; omitted, an inbound message shows as "received". */
  initialStatus?: "delivered";
}): Promise<{ message: Message; isDuplicate: boolean }> {
  const { tenantId, conversationId, type, content, sentAt, providerMessageId, initialStatus } = params;
  const collection = await getMessagesCollection();

  // Deduplication check: if this provider message was already stored, return the existing message
  if (providerMessageId) {
    const existing = await collection.findOne({ providerMessageId });
    if (existing) {
      return { message: toMessage(existing), isDuplicate: true };
    }
  }

  const doc: MessageDoc = {
    id: randomUUID(),
    tenantId,
    conversationId,
    direction: "inbound",
    type,
    content,
    senderUserId: null,
    sentAt,
    providerMessageId,
    ...(initialStatus ? { latestStatus: initialStatus, latestStatusAt: sentAt } : {}),
  };
  try {
    await collection.insertOne(doc);
  } catch (err) {
    // A concurrent retry of the same webhook won the race: treat it as the duplicate it is.
    if (providerMessageId && isDuplicateKeyError(err)) {
      const existing = await collection.findOne({ providerMessageId });
      if (existing) return { message: toMessage(existing), isDuplicate: true };
    }
    throw err;
  }
  await recordUsage(tenantId, "messages");
  await touchLastInboundAt(conversationId, sentAt);
  // A new (non-duplicate) customer message reopens a closed case; the message is already saved,
  // so a failure here must not lose it.
  await reopenOnCustomerMessage(tenantId, conversationId).catch((err) => {
    console.error("[messages] Could not reopen closed conversation (non-fatal):", err?.message);
  });
  const message = toMessage(doc);
  emitRealtimeEvent(tenantId, "message:new", message, { conversationId }).catch((err) => {
    console.error("[messages] Realtime event emit failed (non-fatal):", err);
  });
  getConversation(tenantId, conversationId)
    .then((updatedConv) => {
      if (updatedConv) {
        emitRealtimeEvent(tenantId, "conversation:update", updatedConv, { conversationId }).catch(() => {});
      }
    })
    .catch(() => {});
  dispatchWebhookEvent(tenantId, "message.received", message).catch((err) => {
    console.error("[messages] Webhook dispatch failed (non-fatal):", err);
  });
  indexMessage(message).catch((err) => {
    // Search indexing is best-effort — a search-index outage should never
    // block message delivery. See src/modules/search/search.service.ts.
    console.error("[messages] Elasticsearch indexing failed (non-fatal):", err);
  });
  return { message, isDuplicate: false };
}

/**
 * Sends a message from an agent (or, later, the flow engine) out through
 * whichever channel the conversation belongs to, then records it.
 */
export async function sendOutboundMessage(params: {
  tenantId: string;
  conversationId: string;
  purpose: MessagePurpose;
  senderUserId?: string;
  text?: string;
  type?: "text" | "template" | "image" | "document" | "audio" | "video" | "sticker";
  mediaUrl?: string;
  mediaStorageKey?: string;
  filename?: string;
  templateName?: string;
  templateLanguage?: string;
  templateParams?: Record<string, string>;
  headerType?: "TEXT" | "IMAGE" | "DOCUMENT" | "VIDEO";
  headerValue?: string;
  /** Website link endings and copy codes (see channels/template-button-values.ts); validated here. */
  buttonParams?: unknown;
  /** Cards of a media-card carousel template (see channels/carousel-send.ts); validated here. */
  carouselCards?: unknown;
}): Promise<Message> {
  const {
    tenantId,
    conversationId,
    purpose,
    senderUserId,
    text,
    type = "text",
    filename,
    templateName,
    templateLanguage,
    templateParams,
    headerType,
    headerValue,
    carouselCards,
  } = params;
  let { mediaUrl, mediaStorageKey } = params;

  // Monthly message limit of the plan (outbound only: customers' own messages are never refused).
  await assertWithinLimit(tenantId, "messages");

  // The key comes from the client; it must point at one of this tenant's own files.
  if (mediaStorageKey && !(isSafeMediaKey(mediaStorageKey) && tenantOwnsKey(tenantId, mediaStorageKey))) {
    throw Object.assign(new Error("Invalid media reference"), { status: 400 });
  }

  const conversation = await queryOne<{
    channel_id: string;
    contact_external_id: string;
    opt_in_status: OptInStatus;
    last_inbound_at: string | null;
  }>(
    `SELECT c.channel_id, c.last_inbound_at, ct.external_id AS contact_external_id, ct.opt_in_status
     FROM conversations c
     JOIN contacts ct ON ct.id = c.contact_id
     WHERE c.id = $1 AND c.tenant_id = $2`,
    [conversationId, tenantId]
  );
  if (!conversation) throw new Error("Conversation not found");

  // Read with the send itself, not when a recipient list or a timer was created: STOP may have arrived since.
  if (purpose === "automated" && conversation.opt_in_status === "opted_out") {
    throw Object.assign(new Error(OPTED_OUT_MESSAGE), { status: 422, code: OPTED_OUT_CODE });
  }

  const channel = await getChannelWithCredentials(tenantId, conversation.channel_id);
  if (!channel) throw new Error("Channel not found");
  assertChannelActive(channel);

  // WhatsApp only allows free-form messages within 24 hours of the customer's last message; after that only an
  // approved template may be sent. Refusing here gives a clear error instead of a Meta rejection (131047).
  if (channel.type === "whatsapp" && type !== "template") {
    const sessionWindow = computeSessionWindow(conversation.last_inbound_at, channel.type);
    if (!sessionWindow.isOpen) {
      // `status` (not `statusCode`) is what the send routes read; `code` lets the client tell this case apart.
      throw Object.assign(
        new Error(
          "The 24-hour customer care window has closed. Send an approved template message to re-engage this customer."
        ),
        { status: 422, code: "WINDOW_CLOSED" }
      );
    }
  }

  const adapter = getAdapter(channel.type);

  let providerMessageId: string | undefined;
  let storedCarouselCards: CarouselCardInput[] | undefined;
  let buttonParams: TemplateButtonValue[] | undefined;
  let templateSnapshot: TemplateSnapshot | undefined;

  if (type === "template") {
    // Send WhatsApp template message
    if (!templateName) throw new Error("templateName is required for template messages");
    buttonParams = normalizeButtonValues(params.buttonParams);
    const blankValue = findBlankTemplateValue(templateParams, carouselCards, buttonParams);
    if (blankValue) {
      throw Object.assign(new Error(`Not sent: the template value ${blankValue} is empty for this contact`), {
        status: 422,
        code: "MISSING_TEMPLATE_VALUE",
      });
    }
    const resolvedHeaderValue = await resolveHeaderMediaUrl(mediaStorageKey, headerValue);
    let outboundCarouselCards: OutboundCarouselCard[] | undefined;
    if (carouselCards !== undefined && carouselCards !== null) {
      const prepared = await prepareCarouselForSend(tenantId, carouselCards);
      storedCarouselCards = prepared.stored;
      outboundCarouselCards = prepared.outbound;
    }
    // Before the send: a delivery receipt can arrive right after it and needs the saved message.
    if (channel.type === "whatsapp") {
      templateSnapshot = await loadTemplateSnapshot(
        tenantId,
        channel.credentials || {},
        templateName,
        templateLanguage || DEFAULT_TEMPLATE_LANGUAGE
      );
    }
    const result = await adapter.send(
      {
        toExternalContactId: conversation.contact_external_id,
        type: "template",
        templateName,
        templateLanguage,
        templateParams,
        headerType,
        headerValue: resolvedHeaderValue,
        filename,
        buttonParams,
        carouselCards: outboundCarouselCards,
      },
      channel.credentials || {}
    );
    providerMessageId = result.providerMessageId;
  } else if (["image", "document", "audio", "video", "sticker"].includes(type)) {
    // Media message sending
    if (!mediaUrl && mediaStorageKey) {
      mediaUrl = await providerMediaUrl(mediaStorageKey);
    }
    if (!mediaUrl) throw new Error(`mediaUrl or mediaStorageKey is required for ${type} messages`);

    const result = await adapter.send(
      {
        toExternalContactId: conversation.contact_external_id,
        type: type as any,
        text,
        mediaUrl,
        filename,
      },
      channel.credentials || {}
    );
    providerMessageId = result.providerMessageId;
  } else {
    // Send plain text message
    if (!text) throw new Error("text is required for text messages");
    const result = await adapter.send(
      { toExternalContactId: conversation.contact_external_id, type: "text", text },
      channel.credentials || {}
    );
    providerMessageId = result.providerMessageId;
  }

  let content: Record<string, any>;
  if (type === "template") {
    content = {
      templateName,
      templateLanguage,
      templateParams,
      headerType,
      // Stored with the message for the inbox preview, so it must not be a URL that expires.
      headerValue: mediaStorageKey ? `/api/media/file?key=${encodeURIComponent(mediaStorageKey)}` : headerValue,
      mediaStorageKey,
      filename,
      ...(templateSnapshot ? { template: templateSnapshot } : {}),
      ...(buttonParams?.length ? { buttonParams } : {}),
      // Cards keep their storage keys, never signed URLs (those expire); toMessage re-signs on read.
      ...(storedCarouselCards ? { carouselCards: storedCarouselCards } : {}),
    };
  } else if (type === "text") {
    content = { text };
  } else {
    // With a storage key the URL is generated on read (toMessage); a stored one would only go stale.
    content = mediaStorageKey ? { text, mediaStorageKey, filename } : { text, mediaUrl, filename };
  }

  const doc: MessageDoc = {
    id: randomUUID(),
    tenantId,
    conversationId,
    direction: "outbound",
    type,
    content,
    senderUserId: senderUserId || null,
    sentAt: new Date(),
    providerMessageId,
    latestStatus: "sent",
    latestStatusAt: new Date(),
  };
  const collection = await getMessagesCollection();
  try {
    await collection.insertOne(doc);
    await touchLastMessageAt(conversationId);
  } catch (err) {
    // The provider already has the message: a caller that retries failed sends must not send it again.
    throw new ChannelSendError("The message was sent but could not be saved", { outcome: "unknown", cause: err });
  }

  if (senderUserId) {
    // When a human agent sends a message from the inbox the bot steps aside, so automated flows
    // don't collide with the agent (also when no flow run is active at this moment).
    await pauseBotForConversation(tenantId, conversationId).catch((err) => {
      console.error("[messages] Could not pause the bot after an agent reply (non-fatal):", err?.message);
    });

    // The agent who replies owns an unassigned case, and a pending case becomes open.
    await claimOnHumanReply(tenantId, conversationId, senderUserId).catch((err) => {
      console.error("[messages] Could not assign conversation to the replying agent (non-fatal):", err?.message);
    });
  }

  // SLA: the first response is the first reply from a person. Bot and flow messages have no sender
  // user, so they no longer count; API-key senders are programmatic and do not count either.
  if (senderUserId && isUuid(senderUserId)) {
    try {
      await query(
        `UPDATE conversations
         SET first_response_at = COALESCE(first_response_at, now()),
             first_response_duration_seconds = COALESCE(first_response_duration_seconds, EXTRACT(EPOCH FROM (now() - created_at))::INTEGER)
         WHERE id = $1 AND tenant_id = $2 AND first_response_at IS NULL`,
        [conversationId, tenantId]
      );
    } catch (err: any) {
      console.error("[messages] Failed to update conversation SLA first response metrics (non-fatal):", err?.message);
    }
  }

  const message = toMessage(doc);
  emitRealtimeEvent(tenantId, "message:new", message, { conversationId }).catch((err) => {
    console.error("[messages] Realtime event emit failed (non-fatal):", err);
  });
  await recordUsage(tenantId, "messages");
  dispatchWebhookEvent(tenantId, "message.sent", message).catch((err) => {
    console.error("[messages] Webhook dispatch failed (non-fatal):", err);
  });
  indexMessage(message).catch((err) => {
    console.error("[messages] Elasticsearch indexing failed (non-fatal):", err);
  });
  return message;
}

/**
 * A cheap "has anything changed?" marker for a conversation: how many messages it has and which one is the newest.
 * Two indexed reads, no history. The webchat widget sends the last one it saw and only gets the history back when
 * the marker differs.
 */
export async function getMessagesFingerprint(tenantId: string, conversationId: string): Promise<string> {
  const collection = await getMessagesCollection();
  const [count, newest, newestStatus] = await Promise.all([
    collection.countDocuments({ tenantId, conversationId }),
    collection
      .find({ tenantId, conversationId })
      .project<{ id?: string; sentAt?: Date | string }>({ id: 1, sentAt: 1, _id: 0 })
      .sort({ sentAt: -1 })
      .limit(1)
      .toArray(),
    // A delivered/read tick changes no message, only its status: without this the widget would keep being told
    // "unchanged" and never redraw the tick.
    collection
      .find({ tenantId, conversationId, latestStatusAt: { $exists: true } })
      .project<{ latestStatusAt?: Date | string }>({ latestStatusAt: 1, _id: 0 })
      .sort({ latestStatusAt: -1 })
      .limit(1)
      .toArray(),
  ]);
  const last = newest[0];
  const lastStatusAt = newestStatus[0]?.latestStatusAt;
  return [
    count,
    last?.id ?? "",
    last?.sentAt ? new Date(last.sentAt).getTime() : 0,
    lastStatusAt ? new Date(lastStatusAt).getTime() : 0,
  ].join(":");
}

type TickStatus = "delivered" | "read";

/** Receipts only move forward: sent -> delivered -> read. "failed" and anything not listed are never overwritten. */
const STATUSES_BELOW: Record<TickStatus, Array<"sent" | "delivered">> = {
  delivered: ["sent"],
  read: ["sent", "delivered"],
};

/** Most messages updated by one receipt, so a long history cannot turn a single request into a flood of events. */
const RECEIPT_BATCH_LIMIT = 200;

/**
 * Marks one side of a webchat conversation as delivered/read ("outbound" = agent and bot messages the visitor has
 * received, "inbound" = visitor messages an agent has opened). Webchat has no provider webhook like WhatsApp, so the
 * widget and the inbox report these themselves. Never moves a status backwards. Returns how many messages changed.
 */
export async function markConversationMessagesStatus(params: {
  tenantId: string;
  conversationId: string;
  direction: "inbound" | "outbound";
  status: TickStatus;
}): Promise<number> {
  const { tenantId, conversationId, direction, status } = params;
  const collection = await getMessagesCollection();

  const pending = await collection
    .find({
      tenantId,
      conversationId,
      direction,
      // A message with no stored status counts as "sent" (outbound) or "received" (inbound).
      $or: [{ latestStatus: { $exists: false } }, { latestStatus: { $in: STATUSES_BELOW[status] } }],
    })
    .project<{ id: string }>({ id: 1, _id: 0 })
    .sort({ sentAt: -1 })
    .limit(RECEIPT_BATCH_LIMIT)
    .toArray();
  if (pending.length === 0) return 0;

  const ids = pending.map((doc) => doc.id);
  const timestamp = new Date();
  await collection.updateMany(
    { tenantId, conversationId, id: { $in: ids } },
    { $set: { latestStatus: status, latestStatusAt: timestamp } }
  );

  for (const id of ids) {
    emitRealtimeEvent(
      tenantId,
      "message:status",
      { id, messageId: id, status, timestamp: timestamp.toISOString() },
      { conversationId }
    ).catch(() => {});
  }
  return ids.length;
}

/** Most messages returned at once, also when the caller names no limit. */
export const MAX_MESSAGES_PER_PAGE = 1000;

/**
 * The newest messages of a conversation, oldest first. With `before` (a message id), the ones just before that message.
 * WhatsApp times have whole seconds, so messages of the same second are told apart by the order they were saved in.
 */
export async function listMessages(
  tenantId: string,
  conversationId: string,
  options: { limit?: number; before?: string } = {}
): Promise<Message[]> {
  const collection = await getMessagesCollection();
  const filter: Filter<MessageDoc> = { tenantId, conversationId };
  if (options.before) {
    const from = await collection.findOne({ tenantId, conversationId, id: options.before });
    if (!from) throw httpError(404, "Message not found");
    filter.$or = [{ sentAt: { $lt: from.sentAt } }, { sentAt: from.sentAt, _id: { $lt: from._id } }];
  }
  const docs = await collection
    .find(filter)
    .sort({ sentAt: -1, _id: -1 })
    .limit(Math.min(options.limit ?? MAX_MESSAGES_PER_PAGE, MAX_MESSAGES_PER_PAGE))
    .toArray();
  return docs.reverse().map(toMessage);
}

export async function findMessageByProviderId(
  providerMessageId: string
): Promise<{ message: Message; tenantId: string; conversationId: string } | null> {
  const collection = await getMessagesCollection();
  const doc = await collection.findOne({ providerMessageId });
  if (!doc) return null;
  return {
    message: toMessage(doc),
    tenantId: doc.tenantId,
    conversationId: doc.conversationId,
  };
}

export async function recordMessageStatusEvent(params: {
  tenantId: string;
  providerMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  errorCode?: string;
  errorMessage?: string;
  timestamp: Date;
}): Promise<{ conversationId?: string; isDuplicate: boolean }> {
  const { tenantId, providerMessageId, status, errorCode, errorMessage, timestamp } = params;

  const messagesCol = await getMessagesCollection();
  const messageDoc = await messagesCol.findOne({ providerMessageId });

  // Record status event in audit collection
  const statusEventsCol = await getMessageStatusEventsCollection();
  let isDuplicate = false;
  try {
    await statusEventsCol.insertOne({
      id: randomUUID(),
      tenantId,
      messageId: messageDoc?.id || "unknown",
      providerMessageId,
      status,
      errorCode,
      errorMessage,
      timestamp,
    });
  } catch (err) {
    // Same provider message and status already recorded: Meta is replaying the webhook.
    if (!isDuplicateKeyError(err)) throw err;
    isDuplicate = true;
  }

  // Update latest status on the message doc
  if (messageDoc) {
    const updateFields: Record<string, any> = {
      latestStatus: status,
      latestStatusAt: timestamp,
    };
    if (errorCode !== undefined) updateFields.errorCode = errorCode;
    if (errorMessage !== undefined) updateFields.errorMessage = errorMessage;

    await messagesCol.updateOne(
      { id: messageDoc.id },
      { $set: updateFields }
    );
    emitRealtimeEvent(
      tenantId,
      "message:status",
      {
        id: messageDoc.id,
        messageId: messageDoc.id,
        providerMessageId,
        status,
        errorCode,
        errorMessage,
        error_code: errorCode,
        error_message: errorMessage,
        timestamp: timestamp.toISOString(),
      },
      { conversationId: messageDoc.conversationId }
    ).catch(() => {});
    return { conversationId: messageDoc.conversationId, isDuplicate };
  }

  return { isDuplicate };
}
