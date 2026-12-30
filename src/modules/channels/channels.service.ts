import { query, queryOne } from "../../db/pool";
import { encryptObject, decryptObject } from "../../utils/crypto";
import { assertWithinLimit } from "../billing/plan-limits.service";
import {
  getMetaPhoneNumberDetails,
  getMetaWabaDetails,
  unsubscribeAppFromWaba,
} from "../whatsapp-onboarding/embedded-signup.service";
import { applyPhoneHealth } from "../whatsapp-health/health-store";
import { phoneValuesFromMeta } from "../whatsapp-health/health-values";

export interface Channel {
  id: string;
  tenant_id: string;
  type: string;
  display_name: string;
  credentials?: Record<string, any>;
  status: string;
  default_flow_id?: string | null;
  created_at: string;
  // Provider / Meta metadata fields
  verified_name?: string | null;
  display_phone_number?: string | null;
  quality_rating?: string | null;
  name_status?: string | null;
  code_verification_status?: string | null;
  bot_username?: string | null;
  bot_first_name?: string | null;
  phone_number_id?: string | null;
  waba_id?: string | null;
  messaging_limit_tier?: string | null;
  messagingLimitTier?: string | null;
  // Health columns (migration 029, plan/024): plain and queryable, kept current by webhooks and the reconcile job.
  phone_status?: string | null;
  throughput_level?: string | null;
  quality_changed_at?: string | null;
  health_synced_at?: string | null;
}

export interface ChannelSettings {
  id: string;
  tenantId: string;
  type: string;
  displayName: string;
  status: string;
  defaultFlowId: string | null;
  createdAt: string;
  metadata: {
    // WhatsApp Meta fields
    phoneNumberId?: string;
    wabaId?: string;
    verifiedName?: string | null;
    displayPhoneNumber?: string | null;
    businessPhoneNumber?: string | null;
    qualityRating?: string | null;
    nameStatus?: string | null;
    codeVerificationStatus?: string | null;
    messagingLimitTier?: string | null;
    messaging_limit_tier?: string | null;
    phoneStatus?: string | null;
    throughputLevel?: string | null;
    qualityChangedAt?: string | null;
    healthSyncedAt?: string | null;
    wabaName?: string | null;
    timezoneId?: string | null;
    currency?: string | null;
    onboardedVia?: string | null;
    hasAccessToken?: boolean;
    maskedAccessToken?: string;
    // Telegram fields
    botUsername?: string | null;
    botFirstName?: string | null;
    botId?: string | null;
    hasBotToken?: boolean;
    maskedBotToken?: string;
    webhookSecretToken?: string | null;
  };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(id: unknown): id is string {
  return typeof id === "string" && UUID_REGEX.test(id);
}

function maskToken(token?: string | null): string {
  if (!token || typeof token !== "string") return "";
  if (token.length <= 10) return "••••••••";
  return `${token.slice(0, 6)}...••••...${token.slice(-4)}`;
}

/** Meta ids are numeric strings; anything else is not stored in the plain lookup columns. */
function metaIdOrNull(value: unknown): string | null {
  return typeof value === "string" && /^[0-9]{1,32}$/.test(value) ? value : null;
}

export async function createChannel(params: {
  tenantId: string;
  type: string;
  displayName: string;
  credentials: Record<string, any>;
}): Promise<Channel> {
  const { tenantId, type, displayName, credentials } = params;
  await assertWithinLimit(tenantId, "channels");
  const encryptedCredentials = encryptObject(credentials);

  // phone_number_id has a unique index among active WhatsApp channels (migration 028): connecting a number that
  // is already live in another workspace fails with a duplicate-key error (HTTP 409) instead of hijacking it.
  const row = await queryOne<Channel>(
    `INSERT INTO channels (tenant_id, type, display_name, credentials, phone_number_id, waba_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [
      tenantId,
      type,
      displayName,
      encryptedCredentials,
      type === "whatsapp" ? metaIdOrNull(credentials.phoneNumberId) : null,
      type === "whatsapp" ? metaIdOrNull(credentials.wabaId) : null,
    ]
  );
  if (row) {
    row.credentials = decryptObject(row.credentials);
  }
  return row!;
}

export async function listChannels(tenantId: string): Promise<Channel[]> {
  const rows = await query<{
    id: string;
    tenant_id: string;
    type: string;
    display_name: string;
    credentials: any;
    status: string;
    default_flow_id: string | null;
    created_at: string;
    quality_rating: string | null;
    phone_status: string | null;
    name_status: string | null;
    code_verification_status: string | null;
    messaging_limit_tier: string | null;
    throughput_level: string | null;
    quality_changed_at: string | null;
    health_synced_at: string | null;
  }>(
    `SELECT id, tenant_id, type, display_name, credentials, status, default_flow_id, created_at,
            quality_rating, phone_status, name_status, code_verification_status, messaging_limit_tier,
            throughput_level, quality_changed_at, health_synced_at
       FROM channels
      WHERE tenant_id = $1 ORDER BY created_at DESC`,
    [tenantId]
  );

  return rows.map((row) => {
    let creds: Record<string, any> = {};
    try {
      creds = row.credentials ? decryptObject(row.credentials) : {};
    } catch {
      creds = {};
    }

    return {
      id: row.id,
      tenant_id: row.tenant_id,
      type: row.type,
      display_name: row.display_name,
      status: row.status,
      default_flow_id: row.default_flow_id,
      created_at: row.created_at,
      verified_name: creds.verifiedName || null,
      display_phone_number: creds.displayPhoneNumber || creds.businessPhoneNumber || null,
      // Health columns win; the credentials copy is the fallback until the first webhook, sync or reconcile fills them.
      quality_rating: row.quality_rating || creds.qualityRating || null,
      name_status: row.name_status || creds.nameStatus || null,
      code_verification_status: row.code_verification_status || creds.codeVerificationStatus || null,
      bot_username: creds.botUsername || null,
      bot_first_name: creds.botFirstName || null,
      phone_number_id: creds.phoneNumberId || null,
      waba_id: creds.wabaId || null,
      messaging_limit_tier:
        row.messaging_limit_tier || creds.messagingLimitTier || creds.messaging_limit_tier || null,
      messagingLimitTier:
        row.messaging_limit_tier || creds.messagingLimitTier || creds.messaging_limit_tier || null,
      phone_status: row.phone_status,
      throughput_level: row.throughput_level,
      quality_changed_at: row.quality_changed_at,
      health_synced_at: row.health_synced_at,
    };
  });
}

export async function setDefaultFlow(
  tenantId: string,
  channelId: string,
  flowId: string | null
): Promise<void> {
  if (!isValidUuid(channelId) || !isValidUuid(tenantId)) {
    throw Object.assign(new Error("Invalid channel ID or tenant ID"), { statusCode: 400 });
  }
  if (flowId) {
    if (!isValidUuid(flowId)) {
      throw Object.assign(new Error("Invalid flow ID"), { statusCode: 400 });
    }
    const flow = await queryOne<{ id: string; status: string }>(
      "SELECT id, status FROM flows WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL",
      [flowId, tenantId]
    );
    if (!flow) {
      throw Object.assign(new Error("Flow not found or deleted"), { statusCode: 404 });
    }
    if (flow.status !== "published") {
      throw Object.assign(new Error("Only published flows can be assigned to a channel. Please publish the flow first."), { statusCode: 400 });
    }
  }
  const result = await query(
    "UPDATE channels SET default_flow_id = $1 WHERE id = $2 AND tenant_id = $3 RETURNING id",
    [flowId, channelId, tenantId]
  );
  if (result.length === 0) {
    throw Object.assign(new Error("Channel not found"), { statusCode: 404 });
  }
}

export async function getChannelWithCredentials(
  tenantId: string,
  channelId: string
): Promise<Channel | null> {
  if (!isValidUuid(channelId) || !isValidUuid(tenantId)) return null;
  const row = await queryOne<Channel>(
    "SELECT * FROM channels WHERE tenant_id = $1 AND id = $2",
    [tenantId, channelId]
  );
  if (row) {
    row.credentials = decryptObject(row.credentials);
  }
  return row;
}

export async function getChannelSettings(
  tenantId: string,
  channelId: string
): Promise<ChannelSettings | null> {
  const channel = await getChannelWithCredentials(tenantId, channelId);
  if (!channel) return null;

  const creds = channel.credentials || {};

  return {
    id: channel.id,
    tenantId: channel.tenant_id,
    type: channel.type,
    displayName: channel.display_name,
    status: channel.status,
    defaultFlowId: channel.default_flow_id || null,
    createdAt: channel.created_at,
    metadata: {
      phoneNumberId: creds.phoneNumberId,
      wabaId: creds.wabaId,
      verifiedName: creds.verifiedName || null,
      displayPhoneNumber: creds.displayPhoneNumber || creds.businessPhoneNumber || null,
      businessPhoneNumber: creds.businessPhoneNumber || null,
      qualityRating: channel.quality_rating || creds.qualityRating || null,
      nameStatus: channel.name_status || creds.nameStatus || null,
      codeVerificationStatus: channel.code_verification_status || creds.codeVerificationStatus || null,
      messagingLimitTier:
        channel.messaging_limit_tier || creds.messagingLimitTier || creds.messaging_limit_tier || null,
      messaging_limit_tier:
        channel.messaging_limit_tier || creds.messagingLimitTier || creds.messaging_limit_tier || null,
      phoneStatus: channel.phone_status || null,
      throughputLevel: channel.throughput_level || null,
      qualityChangedAt: channel.quality_changed_at || null,
      healthSyncedAt: channel.health_synced_at || null,
      wabaName: creds.wabaName || null,
      timezoneId: creds.timezoneId || null,
      currency: creds.currency || null,
      onboardedVia: creds.onboardedVia || null,
      hasAccessToken: Boolean(creds.accessToken),
      maskedAccessToken: maskToken(creds.accessToken),
      botUsername: creds.botUsername || null,
      botFirstName: creds.botFirstName || null,
      botId: creds.botId || null,
      hasBotToken: Boolean(creds.botToken),
      maskedBotToken: maskToken(creds.botToken),
      webhookSecretToken: creds.webhookSecretToken ? maskToken(creds.webhookSecretToken) : null,
    },
  };
}

export async function syncChannelMetadata(
  tenantId: string,
  channelId: string
): Promise<ChannelSettings | null> {
  const channel = await getChannelWithCredentials(tenantId, channelId);
  if (!channel) return null;

  const creds = { ...(channel.credentials || {}) };
  let updated = false;

  if (channel.type === "whatsapp") {
    const accessToken = creds.accessToken;
    if (accessToken) {
      if (creds.phoneNumberId) {
        const phoneDetails = await getMetaPhoneNumberDetails(creds.phoneNumberId, accessToken);
        if (phoneDetails) {
          if (phoneDetails.verified_name) creds.verifiedName = phoneDetails.verified_name;
          if (phoneDetails.display_phone_number) creds.displayPhoneNumber = phoneDetails.display_phone_number;
          if (phoneDetails.quality_rating) creds.qualityRating = phoneDetails.quality_rating;
          if (phoneDetails.name_status) creds.nameStatus = phoneDetails.name_status;
          if (phoneDetails.code_verification_status) creds.codeVerificationStatus = phoneDetails.code_verification_status;
          if (phoneDetails.messaging_limit_tier) {
            creds.messagingLimitTier = phoneDetails.messaging_limit_tier;
            creds.messaging_limit_tier = phoneDetails.messaging_limit_tier;
          }
          updated = true;
          // Same values into the queryable health columns (with history and alerts).
          await applyPhoneHealth({
            tenantId,
            channelId,
            values: phoneValuesFromMeta(phoneDetails),
            source: "manual",
          });
        }
      }

      if (creds.wabaId) {
        const wabaDetails = await getMetaWabaDetails(creds.wabaId, accessToken);
        if (wabaDetails) {
          if (wabaDetails.name) creds.wabaName = wabaDetails.name;
          if (wabaDetails.timezone_id) creds.timezoneId = wabaDetails.timezone_id;
          if (wabaDetails.currency) creds.currency = wabaDetails.currency;
          updated = true;
        }
      }
    }
  } else if (channel.type === "telegram") {
    const botToken = creds.botToken;
    if (botToken) {
      const baseUrl = creds.apiBaseUrl || "https://api.telegram.org";
      try {
        const res = await fetch(`${baseUrl}/bot${botToken}/getMe`);
        if (res.ok) {
          const data = (await res.json()) as { ok?: boolean; result?: { username?: string; first_name?: string; id?: number } };
          if (data?.ok && data?.result) {
            creds.botUsername = data.result.username || creds.botUsername;
            creds.botFirstName = data.result.first_name || creds.botFirstName;
            if (data.result.id) creds.botId = String(data.result.id);
            updated = true;
          }
        }
      } catch (err) {
        // Non-fatal sync error
      }
    }
  }

  if (updated) {
    await updateChannel(tenantId, channelId, { credentials: creds });
  }

  return getChannelSettings(tenantId, channelId);
}

/** Status of a channel the tenant disconnected: kept for its history, no longer connected to the provider. */
export const CHANNEL_STATUS_DISCONNECTED = "disconnected";

/** Messaging channels keep their contacts and conversations when disconnected; others are still deleted. */
const SOFT_DISCONNECT_CHANNEL_TYPES = new Set(["whatsapp", "telegram"]);

/** Provider secrets removed on disconnect so a disconnected channel can neither send nor be impersonated. */
const DISCONNECT_REMOVED_CREDENTIAL_KEYS = ["accessToken", "botToken", "webhookSecretToken"];

/**
 * Disconnects a channel. WhatsApp and Telegram channels are kept with status "disconnected" (the provider token is
 * removed and the default flow unlinked) so contacts, conversations and campaigns stay readable: deleting the row
 * would cascade to all of them (migrations 001 and 003). Reconnecting the same WhatsApp number revives the row.
 * Other channel types are deleted as before.
 */
export async function deleteChannel(
  tenantId: string,
  channelId: string
): Promise<boolean> {
  if (!isValidUuid(channelId) || !isValidUuid(tenantId)) {
    throw Object.assign(new Error("Invalid channel ID or tenant ID"), { statusCode: 400 });
  }

  const channel = await getChannelWithCredentials(tenantId, channelId);
  if (!channel) return false;

  if (!SOFT_DISCONNECT_CHANNEL_TYPES.has(channel.type)) {
    const result = await query(
      "DELETE FROM channels WHERE id = $1 AND tenant_id = $2 RETURNING id",
      [channelId, tenantId]
    );
    return result.length > 0;
  }

  // Already disconnected: nothing left to undo.
  if (channel.status === CHANNEL_STATUS_DISCONNECTED) return true;

  const credentials = { ...(channel.credentials || {}) };

  // Stop Meta's webhooks for this WhatsApp account, unless another live channel of the tenant uses the same WABA.
  const wabaId = channel.type === "whatsapp" ? (credentials.wabaId as string | undefined) : undefined;
  const accessToken = credentials.accessToken as string | undefined;
  if (wabaId && accessToken) {
    const others = (await listChannels(tenantId)).filter(
      (c) => c.id !== channelId && c.waba_id === wabaId && c.status === "active"
    );
    if (others.length === 0) await unsubscribeAppFromWaba(wabaId, accessToken);
  }

  for (const key of DISCONNECT_REMOVED_CREDENTIAL_KEYS) delete credentials[key];
  credentials.disconnectedAt = new Date().toISOString();

  const result = await query(
    `UPDATE channels
        SET status = $3, credentials = $4, default_flow_id = NULL
      WHERE id = $1 AND tenant_id = $2
      RETURNING id`,
    [channelId, tenantId, CHANNEL_STATUS_DISCONNECTED, encryptObject(credentials)]
  );
  return result.length > 0;
}

/** Refuses to send through a channel that is not connected, with an error the UI can show as is. */
export function assertChannelActive(channel: Pick<Channel, "status">): void {
  if (channel.status === "active") return;
  throw Object.assign(
    new Error("This channel is disconnected. Reconnect it in Channels to send messages."),
    { status: 409, code: "CHANNEL_DISCONNECTED" }
  );
}

/**
 * Whether another workspace already has this WhatsApp number or account connected (disconnected and
 * Meta-revoked channels do not count). Tenant-agnostic by design: the point is to see across tenants. Reads only
 * Meta ids; nothing about the other tenant is returned.
 */
export async function isWhatsAppConnectedElsewhere(identifiers: {
  tenantId: string;
  phoneNumberId: string;
  wabaId: string;
}): Promise<boolean> {
  const { tenantId, phoneNumberId, wabaId } = identifiers;
  if (!isValidUuid(tenantId)) return false;

  const indexed = await queryOne<{ id: string }>(
    `SELECT id FROM channels
      WHERE type = 'whatsapp' AND tenant_id <> $1 AND status NOT IN ('disconnected', 'disabled')
        AND (phone_number_id = $2 OR waba_id = $3)
      LIMIT 1`,
    [tenantId, phoneNumberId, wabaId]
  );
  if (indexed) return true;

  // Channels created before migration 028 have no indexed ids until the backfill has run.
  const unindexed = await query<Channel>(
    `SELECT * FROM channels
      WHERE type = 'whatsapp' AND tenant_id <> $1 AND status NOT IN ('disconnected', 'disabled')
        AND phone_number_id IS NULL AND waba_id IS NULL`,
    [tenantId]
  );
  return unindexed.some((row) => {
    const creds = safeDecrypt(row.credentials);
    return creds.phoneNumberId === phoneNumberId || creds.wabaId === wabaId;
  });
}

function safeDecrypt(credentials: unknown): Record<string, any> {
  try {
    return credentials ? decryptObject(credentials) : {};
  } catch {
    return {};
  }
}

/**
 * Searches WhatsApp channels by decrypted credentials (phone number ID or WABA ID).
 * Since channel credentials are encrypted with AES-256-GCM at rest, SQL JSON operators
 * cannot query fields inside the ciphertext payload. This helper decrypts credentials
 * in-memory to accurately match incoming webhooks and embedded signup callbacks.
 */
export async function findWhatsAppChannel(
  identifiers: {
    phoneNumberId?: string;
    wabaId?: string;
    tenantId?: string;
  },
  options: { includeInactive?: boolean } = {}
): Promise<Channel | null> {
  const { phoneNumberId, wabaId, tenantId } = identifiers;
  if (!phoneNumberId && !wabaId) return null;
  if (tenantId && !isValidUuid(tenantId)) return null;

  // A phone number id identifies exactly one channel. The WABA id is only the key when no phone number is known
  // (e.g. template status webhooks): a WABA can own several numbers, so it must not capture another number's traffic.
  const column = phoneNumberId ? "phone_number_id" : "waba_id";
  const value = (phoneNumberId ?? wabaId) as string;

  // Disconnected and Meta-revoked channels no longer receive anything, but a tenant reconnecting a number
  // (includeInactive) must find its old channel so the history re-attaches.
  const filters = ["type = 'whatsapp'"];
  const params: unknown[] = [];
  if (tenantId) {
    params.push(tenantId);
    filters.push(`tenant_id = $${params.length}`);
  }
  if (!options.includeInactive) filters.push("status = 'active'");
  const where = filters.join(" AND ");

  const indexed = await queryOne<Channel>(
    `SELECT * FROM channels WHERE ${where} AND ${column} = $${params.length + 1}
      ORDER BY created_at DESC LIMIT 1`,
    [...params, value]
  );
  if (indexed) {
    indexed.credentials = safeDecrypt(indexed.credentials);
    return indexed;
  }

  // Channels created before migration 028 have no indexed ids until the backfill has run: decrypt those.
  const unindexed = await query<Channel>(
    `SELECT * FROM channels WHERE ${where} AND ${column} IS NULL ORDER BY created_at DESC`,
    params
  );
  for (const row of unindexed) {
    const creds = safeDecrypt(row.credentials);
    const matches = phoneNumberId
      ? creds.phoneNumberId === phoneNumberId ||
        creds.businessPhoneNumber === phoneNumberId ||
        creds.displayPhoneNumber === phoneNumberId
      : creds.wabaId === wabaId;
    if (matches) {
      row.credentials = creds;
      return row;
    }
  }

  return null;
}

/**
 * Searches Telegram channels by decrypted credentials (bot ID or username).
 */
export async function findTelegramChannel(identifiers: {
  botUsername?: string;
  botId?: string;
  tenantId?: string;
}): Promise<Channel | null> {
  const { botUsername, botId, tenantId } = identifiers;
  if (!botUsername && !botId) return null;

  // Disconnected channels have no bot token and must not receive updates.
  let sql = "SELECT * FROM channels WHERE type = 'telegram' AND status = 'active'";
  const params: any[] = [];
  if (tenantId) {
    if (!isValidUuid(tenantId)) return null;
    params.push(tenantId);
    sql += ` AND tenant_id = $${params.length}`;
  }
  sql += " ORDER BY created_at DESC";

  const rows = await query<Channel>(sql, params);
  for (const row of rows) {
    let creds: Record<string, any> = {};
    try {
      creds = row.credentials ? decryptObject(row.credentials) : {};
    } catch {
      creds = {};
    }

    if (botId && (creds.botId === botId || creds.bot_id === botId)) {
      row.credentials = creds;
      return row;
    }
    if (botUsername && (creds.botUsername === botUsername || creds.bot_username === botUsername)) {
      row.credentials = creds;
      return row;
    }
  }

  return null;
}

/** Same tenant-agnostic-caller exception as getCampaignByIdUnscoped — see that function's comment. */
export async function getChannelByIdUnscoped(channelId: string): Promise<Channel | null> {
  if (!isValidUuid(channelId)) return null;
  const row = await queryOne<Channel>("SELECT * FROM channels WHERE id = $1", [channelId]);
  if (row) {
    row.credentials = decryptObject(row.credentials);
  }
  return row;
}

export async function updateChannel(
  tenantId: string,
  channelId: string,
  updates: { displayName?: string; credentials?: Record<string, any>; status?: string }
): Promise<Channel | null> {
  if (!isValidUuid(channelId) || !isValidUuid(tenantId)) return null;
  const encryptedCredentials = updates.credentials ? encryptObject(updates.credentials) : null;

  const row = await queryOne<Channel>(
    `UPDATE channels SET
       display_name    = COALESCE($1, display_name),
       credentials     = COALESCE($2, credentials),
       status          = COALESCE($3, status),
       phone_number_id = CASE WHEN type = 'whatsapp' THEN COALESCE($6, phone_number_id) ELSE phone_number_id END,
       waba_id         = CASE WHEN type = 'whatsapp' THEN COALESCE($7, waba_id) ELSE waba_id END
     WHERE id = $4 AND tenant_id = $5
     RETURNING *`,
    [
      updates.displayName ?? null,
      encryptedCredentials ?? null,
      updates.status ?? null,
      channelId,
      tenantId,
      metaIdOrNull(updates.credentials?.phoneNumberId),
      metaIdOrNull(updates.credentials?.wabaId),
    ]
  );
  if (row) {
    row.credentials = decryptObject(row.credentials);
  }
  return row;
}

/** Records which Meta (Facebook) user authorised a WhatsApp channel, so Meta's deauthorize/deletion callbacks can find it. */
export async function setChannelMetaUserId(
  tenantId: string,
  channelId: string,
  metaUserId: string
): Promise<void> {
  if (!isValidUuid(channelId) || !isValidUuid(tenantId)) return;
  await query("UPDATE channels SET meta_user_id = $1 WHERE id = $2 AND tenant_id = $3", [
    metaUserId,
    channelId,
    tenantId,
  ]);
}

export interface MetaRevokedChannel {
  id: string;
  tenant_id: string;
}

/**
 * Disables every channel connected by a Meta user and drops the stored Meta access token.
 * With `wipe` the credentials and the Meta user id are removed entirely (data deletion).
 *
 * Tenant-agnostic by necessity: Meta's callback only carries the Facebook user id, so the tenants are discovered
 * from the stored id rather than from a request. The conversation history stays with the tenant (it belongs to the
 * business, not to the Meta user) and can be erased with the compliance module.
 */
export async function revokeChannelsForMetaUser(
  metaUserId: string,
  wipe: boolean
): Promise<MetaRevokedChannel[]> {
  const emptyCredentials = encryptObject({ revokedByMeta: true });
  return query<MetaRevokedChannel>(
    `UPDATE channels
        SET status = 'disabled',
            credentials = $2,
            meta_user_id = CASE WHEN $3 THEN NULL ELSE meta_user_id END
      WHERE meta_user_id = $1
      RETURNING id, tenant_id`,
    [metaUserId, emptyCredentials, wipe]
  );
}
