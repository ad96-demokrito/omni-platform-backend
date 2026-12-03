import crypto from "crypto";
import { query, queryOne } from "../../db/pool";
import {
  createChannel,
  updateChannel,
  findWhatsAppChannel,
  isWhatsAppConnectedElsewhere,
  setChannelMetaUserId,
  Channel,
} from "../channels/channels.service";
import { Logger } from "../../utils/logger";
import { getGraphApiBaseUrl } from "../../config/meta";
import { applyPhoneHealth } from "../whatsapp-health/health-store";
import { phoneValuesFromMeta } from "../whatsapp-health/health-values";

const log = new Logger("meta-onboarding");

/**
 * Meta's Graph API base URL (see config/meta.ts). Overridable via META_GRAPH_API_BASE_URL so this can be pointed at
 * a local mock for testing.
 */
const GRAPH_API_BASE_URL = getGraphApiBaseUrl();

/** Meta lets a new Tech Provider onboard 10 business customers per rolling 7 days until it is fully approved. */
const DEFAULT_ONBOARDING_LIMIT = 10;

export class EmbeddedSignupError extends Error {
  constructor(
    message: string,
    /** HTTP status the route answers with; 400 unless the cause is a conflict. */
    readonly statusCode: number = 400
  ) {
    super(message);
    this.name = "EmbeddedSignupError";
  }
}

export interface MetaPhoneDetails {
  id: string;
  verified_name?: string;
  display_phone_number?: string;
  quality_rating?: string;
  code_verification_status?: string;
  name_status?: string;
  messaging_limit_tier?: string;
  /** CONNECTED, FLAGGED, RESTRICTED, ... (plan/024). */
  status?: string;
  throughput?: { level?: string };
}

export interface MetaWabaDetails {
  id: string;
  name?: string;
  timezone_id?: string;
  currency?: string;
}

/**
 * Step 1 of Embedded Signup completion: the frontend's Meta JS SDK callback
 * hands you a short-lived authorization code. Exchange it for a token you
 * can actually use to call the Graph API on the tenant's behalf.
 *
 * Uses your platform's OWN app id/secret (META_APP_ID/META_APP_SECRET) —
 * this is Tech-Provider-specific: you are the one Meta app every tenant
 * authorizes, not a per-tenant app.
 */
export async function exchangeCodeForToken(code: string): Promise<string> {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (!appId || !appSecret) {
    throw new EmbeddedSignupError("META_APP_ID / META_APP_SECRET are not configured in backend/.env");
  }

  const url = new URL(`${GRAPH_API_BASE_URL}/oauth/access_token`);
  url.searchParams.set("client_id", appId);
  url.searchParams.set("client_secret", appSecret);
  url.searchParams.set("code", code);

  log.info("Exchanging OAuth code for permanent access token...");
  const response = await fetch(url.toString());
  if (!response.ok) {
    const errText = await response.text();
    log.error(`Token exchange failed (${response.status}):`, new Error(errText));
    throw new EmbeddedSignupError(`Token exchange failed (${response.status}): ${errText}`);
  }
  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) throw new EmbeddedSignupError("Token exchange response missing access_token");
  log.info("Token exchange successful!");
  return data.access_token;
}

/**
 * Inspects the token using Meta debug_token to auto-discover the tenant's
 * WABA ID and associated Phone Number ID if they were not explicitly passed.
 */
export async function inspectTokenForWabaAndPhone(
  accessToken: string
): Promise<{ wabaId?: string; phoneNumberId?: string; verifiedName?: string; displayPhoneNumber?: string }> {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (!appId || !appSecret) return {};

  try {
    const debugUrl = new URL(`${GRAPH_API_BASE_URL}/debug_token`);
    debugUrl.searchParams.set("input_token", accessToken);
    debugUrl.searchParams.set("access_token", `${appId}|${appSecret}`);

    log.info("Inspecting debug_token to discover WABA and Phone Number IDs...");
    const debugRes = await fetch(debugUrl.toString());
    if (!debugRes.ok) {
      log.warn(`debug_token inspect failed (${debugRes.status})`);
      return {};
    }
    const debugData = (await debugRes.json()) as any;
    const granularScopes = debugData?.data?.granular_scopes || [];
    const wabaScope = granularScopes.find(
      (s: any) => s.scope === "whatsapp_business_management" || s.scope === "whatsapp_business_messaging"
    );
    const discoveredWabaId = wabaScope?.target_ids?.[0];

    if (discoveredWabaId) {
      log.info(`Discovered WABA ID from token: ${discoveredWabaId}`);
      // Fetch phone numbers under this discovered WABA
      const phonesUrl = new URL(`${GRAPH_API_BASE_URL}/${discoveredWabaId}/phone_numbers`);
      phonesUrl.searchParams.set("fields", "id,verified_name,display_phone_number,quality_rating");
      const phonesRes = await fetch(phonesUrl.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (phonesRes.ok) {
        const phonesData = (await phonesRes.json()) as any;
        const firstPhone = phonesData?.data?.[0];
        if (firstPhone) {
          log.info(`Discovered Phone Number ID from WABA: ${firstPhone.id}`);
          return {
            wabaId: discoveredWabaId,
            phoneNumberId: firstPhone.id,
            verifiedName: firstPhone.verified_name,
            displayPhoneNumber: firstPhone.display_phone_number,
          };
        }
      }
      return { wabaId: discoveredWabaId };
    }
  } catch (err: any) {
    log.warn("Error discovering WABA/Phone from token:", err?.message || err);
  }
  return {};
}

/**
 * Lists the WhatsApp Business Account ids this token was granted access to (debug_token granular scopes).
 * Returns an empty list when it cannot be determined, so callers must treat "empty" as "unknown", not "none".
 */
export async function fetchTokenWabaIds(accessToken: string): Promise<string[]> {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (!appId || !appSecret) return [];
  try {
    const debugUrl = new URL(`${GRAPH_API_BASE_URL}/debug_token`);
    debugUrl.searchParams.set("input_token", accessToken);
    debugUrl.searchParams.set("access_token", `${appId}|${appSecret}`);
    const response = await fetch(debugUrl.toString(), { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return [];
    const body = (await response.json()) as {
      data?: { granular_scopes?: Array<{ scope?: string; target_ids?: unknown }> };
    };
    const ids = new Set<string>();
    for (const scope of body?.data?.granular_scopes ?? []) {
      if (
        scope.scope !== "whatsapp_business_management" &&
        scope.scope !== "whatsapp_business_messaging"
      ) {
        continue;
      }
      if (!Array.isArray(scope.target_ids)) continue;
      for (const id of scope.target_ids) {
        if (typeof id === "string" && /^[0-9]{1,32}$/.test(id)) ids.add(id);
      }
    }
    return [...ids];
  } catch (err) {
    log.warn("Could not read WABA ids from token", err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * Looks up which Facebook user authorised the token (debug_token `user_id`). It is stored on the channel so that
 * Meta's Deauthorize / Data Deletion callbacks, which only carry that id, can find and revoke the channel.
 * Best-effort: a failure here must not block onboarding, the channel just can't be matched by those callbacks.
 */
export async function fetchMetaUserId(accessToken: string): Promise<string | null> {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (!appId || !appSecret) return null;
  try {
    const debugUrl = new URL(`${GRAPH_API_BASE_URL}/debug_token`);
    debugUrl.searchParams.set("input_token", accessToken);
    debugUrl.searchParams.set("access_token", `${appId}|${appSecret}`);
    const response = await fetch(debugUrl.toString(), { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: { user_id?: unknown } };
    const userId = body?.data?.user_id;
    return typeof userId === "string" && /^[0-9]{1,32}$/.test(userId) ? userId : null;
  } catch (err) {
    log.warn("Could not resolve Meta user id from token", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Fetches verified phone number details from Meta Graph API.
 * Retrieves verified_name and display_phone_number.
 */
export async function getMetaPhoneNumberDetails(
  phoneNumberId: string,
  accessToken: string
): Promise<MetaPhoneDetails | null> {
  log.info(`Fetching phone number details for ${phoneNumberId}...`);
  try {
    const url = new URL(`${GRAPH_API_BASE_URL}/${phoneNumberId}`);
    url.searchParams.set(
      "fields",
      "id,verified_name,display_phone_number,quality_rating,code_verification_status,name_status," +
        "messaging_limit_tier,status,throughput"
    );
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const errText = await response.text();
      log.warn(`Failed to get phone number details (${response.status}): ${errText}`);
      return null;
    }
    const data = (await response.json()) as MetaPhoneDetails;
    log.info(
      `Phone details: verified_name="${data.verified_name || ""}", display_phone_number="${data.display_phone_number || ""}"`
    );
    return data;
  } catch (err: any) {
    log.warn("Error fetching phone number details:", err?.message || err);
    return null;
  }
}

/**
 * Fetches WABA account details from Meta Graph API.
 */
export async function getMetaWabaDetails(
  wabaId: string,
  accessToken: string
): Promise<MetaWabaDetails | null> {
  log.info(`Fetching WABA details for ${wabaId}...`);
  try {
    const url = new URL(`${GRAPH_API_BASE_URL}/${wabaId}`);
    url.searchParams.set("fields", "id,name,timezone_id,currency");
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      const errText = await response.text();
      log.warn(`Failed to get WABA details (${response.status}): ${errText}`);
      return null;
    }
    const data = (await response.json()) as MetaWabaDetails;
    log.info(`WABA details: name="${data.name || ""}"`);
    return data;
  } catch (err: any) {
    log.warn("Error fetching WABA details:", err?.message || err);
    return null;
  }
}

export type RegistrationStatus = "registered" | "already_active" | "failed";

/** Random 6-digit two-step verification PIN for a newly registered number (Meta requires one on /register). */
export function generateTwoStepPin(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * Registers the tenant's phone number for Cloud API use.
 * In Meta's Embedded Signup popup flow the number is usually already registered, so a rejection is not fatal:
 * the outcome is returned and stored on the channel (`registrationStatus`) so the UI can warn when it failed.
 * The PIN is random per channel and kept encrypted with the credentials; re-registering needs the same PIN.
 */
export async function registerPhoneNumber(
  phoneNumberId: string,
  accessToken: string,
  pin: string
): Promise<RegistrationStatus> {
  log.info(`Registering phone number ${phoneNumberId} with Cloud API...`);
  try {
    const response = await fetch(`${GRAPH_API_BASE_URL}/${phoneNumberId}/register`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", pin }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      log.info(`Phone number ${phoneNumberId} registered successfully`);
      return "registered";
    }

    const errText = await response.text();
    let message = "";
    let subcode: number | undefined;
    try {
      const errJson = JSON.parse(errText) as { error?: { message?: string; error_subcode?: number } };
      message = errJson?.error?.message || "";
      subcode = errJson?.error?.error_subcode;
    } catch {
      // Non-JSON error body: treated as a failure below.
    }
    if (message.includes("already registered") || message.includes("already verified") || subcode === 133010) {
      log.warn(`Phone number ${phoneNumberId} was already registered (subcode ${subcode})`);
      return "already_active";
    }
    log.warn(`Phone number registration failed (${response.status}): ${message || "no message"}`);
    return "failed";
  } catch (err) {
    log.warn("Phone number registration request failed:", err instanceof Error ? err.message : err);
    return "failed";
  }
}

/**
 * Subscribes your app to receive webhooks for this tenant's WABA. Without this, Embedded Signup completes and the
 * number is registered, but you never receive their inbound messages, so a failure here stops the onboarding and
 * is shown to the user instead of leaving a channel that looks active but is silent. Meta answers 200 when the
 * app is already subscribed, so a repeat call is safe.
 */
export async function subscribeAppToWaba(wabaId: string, accessToken: string): Promise<void> {
  log.info(`Subscribing app to WABA ${wabaId} webhook events...`);
  let response: Response;
  try {
    response = await fetch(`${GRAPH_API_BASE_URL}/${wabaId}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new EmbeddedSignupError("Could not reach Meta to subscribe to WhatsApp webhooks. Please try again.");
  }
  if (response.ok) {
    log.info(`WABA ${wabaId} webhook subscription completed`);
    return;
  }

  let detail = `status ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    if (body?.error?.message) detail = body.error.message;
  } catch {
    // Keep the status-only detail.
  }
  log.error(`Webhook subscription failed for WABA ${wabaId}: ${detail}`);
  throw new EmbeddedSignupError(
    `Meta refused the webhook subscription for this WhatsApp account (${detail}). ` +
      "Reconnect and make sure you grant access to the WhatsApp Business Account in the Meta popup; " +
      "if it keeps failing, the account must belong to the business that owns this Meta app, or the app must be Live."
  );
}

/**
 * Stops Meta sending this WABA's webhooks to our app (`DELETE /{waba}/subscribed_apps`). Used when a tenant
 * disconnects a channel. Best effort: a Meta failure is logged and never blocks the disconnect.
 */
export async function unsubscribeAppFromWaba(wabaId: string, accessToken: string): Promise<boolean> {
  try {
    const response = await fetch(`${GRAPH_API_BASE_URL}/${wabaId}/subscribed_apps`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) log.warn(`Could not unsubscribe WABA ${wabaId} (${response.status})`);
    return response.ok;
  } catch (err) {
    log.warn(`Could not unsubscribe WABA ${wabaId}:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Runs the full completion sequence and creates or updates the channel row.
 * Automatically fetches the official Meta verified business name and phone
 * number to use as the display name.
 */
export async function completeEmbeddedSignup(params: {
  tenantId: string;
  code: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayName?: string;
}) {
  let { tenantId, code, wabaId, phoneNumberId, displayName } = params;

  // 1. Exchange OAuth code for permanent access token
  const accessToken = await exchangeCodeForToken(code);

  // 2a. The browser-supplied WABA id is only a hint: if the token was not granted access to it (stale value from an
  // earlier attempt, or an id that is not a WABA), Meta rejects every call on it. Trust the token instead.
  if (wabaId) {
    const grantedWabaIds = await fetchTokenWabaIds(accessToken);
    if (grantedWabaIds.length > 0 && !grantedWabaIds.includes(wabaId)) {
      log.warn(
        `WABA id sent by the browser (${wabaId}) is not in the token's granted accounts; using the token's`
      );
      wabaId = undefined;
      phoneNumberId = undefined;
    }
  }

  // 2b. Discover missing wabaId or phoneNumberId if not provided
  if (!wabaId || !phoneNumberId) {
    const discovered = await inspectTokenForWabaAndPhone(accessToken);
    if (!wabaId && discovered.wabaId) wabaId = discovered.wabaId;
    if (!phoneNumberId && discovered.phoneNumberId) phoneNumberId = discovered.phoneNumberId;
  }

  if (!wabaId) {
    throw new EmbeddedSignupError("Could not determine WhatsApp Business Account (WABA) ID from Meta.");
  }
  if (!phoneNumberId) {
    throw new EmbeddedSignupError("Could not determine WhatsApp Phone Number ID from Meta.");
  }

  const metaUserId = await fetchMetaUserId(accessToken);

  // A number (or account) that another workspace already has connected would send its messages to only one of
  // them, so refuse before touching Meta. Disconnected channels do not count.
  if (await isWhatsAppConnectedElsewhere({ tenantId, phoneNumberId, wabaId })) {
    throw new EmbeddedSignupError(
      "This WhatsApp number or Business Account is already connected to another workspace. " +
        "Disconnect it there first, or use a different number.",
      409
    );
  }

  // Re-use the channel and PIN of a number this workspace connected before (including a disconnected one, so its
  // history re-attaches): Meta needs the same PIN to re-register it.
  const existingChannel = await findWhatsAppChannel({ tenantId, phoneNumberId, wabaId }, { includeInactive: true });
  const twoStepPin = (existingChannel?.credentials?.twoStepPin as string | undefined) || generateTwoStepPin();

  // 3. Subscribe to webhooks first (fatal on failure) and only then register the number (outcome recorded, not
  // fatal): registering sets the PIN at Meta, and if the subscription then failed the new PIN would be lost, because
  // no channel is saved, and the next attempt could not re-register the number.
  await subscribeAppToWaba(wabaId, accessToken);
  const registrationStatus = await registerPhoneNumber(phoneNumberId, accessToken, twoStepPin);

  // 4. Fetch official Meta phone number details and WABA details for display name & metadata
  const [metaPhone, metaWaba] = await Promise.all([
    getMetaPhoneNumberDetails(phoneNumberId, accessToken),
    getMetaWabaDetails(wabaId, accessToken),
  ]);

  // Construct official display name from Meta:
  // e.g. "Verified Business (+1 555-123-4567)" or "Verified Business" or "+1 555-123-4567"
  let finalDisplayName = displayName?.trim();
  const verifiedName = metaPhone?.verified_name?.trim();
  const displayPhoneNumber = metaPhone?.display_phone_number?.trim();
  const wabaName = metaWaba?.name?.trim();

  if (verifiedName) {
    finalDisplayName = displayPhoneNumber ? `${verifiedName} (${displayPhoneNumber})` : verifiedName;
  } else if (displayPhoneNumber) {
    finalDisplayName = wabaName ? `${wabaName} (${displayPhoneNumber})` : `WhatsApp (${displayPhoneNumber})`;
  } else if (wabaName) {
    finalDisplayName = `${wabaName} (WhatsApp)`;
  } else if (!finalDisplayName) {
    finalDisplayName = "WhatsApp Business";
  }

  const rawPhone = metaPhone?.display_phone_number?.trim() || "";
  const cleanPhone = rawPhone.replace(/\D/g, "");

  const credentials = {
    wabaId,
    phoneNumberId,
    accessToken,
    onboardedVia: "tech-provider-embedded-signup",
    twoStepPin,
    registrationStatus,
    verifiedName: metaPhone?.verified_name,
    displayPhoneNumber: metaPhone?.display_phone_number,
    businessPhoneNumber: cleanPhone || metaPhone?.display_phone_number,
    qualityRating: metaPhone?.quality_rating,
    messagingLimitTier: metaPhone?.messaging_limit_tier,
    messaging_limit_tier: metaPhone?.messaging_limit_tier,
    wabaName: metaWaba?.name,
  };

  if (existingChannel) {
    log.info(`Updating existing channel ${existingChannel.id} with fresh Meta credentials...`);
    const updated = await updateChannel(tenantId, existingChannel.id, {
      displayName: finalDisplayName,
      credentials,
      status: "active",
    });
    if (metaUserId) await setChannelMetaUserId(tenantId, existingChannel.id, metaUserId);
    await storeSignupHealth(tenantId, existingChannel.id, metaPhone);
    return updated!;
  }

  log.info(`Creating new channel "${finalDisplayName}" for tenant ${tenantId}...`);
  const created = await createChannel({
    tenantId,
    type: "whatsapp",
    displayName: finalDisplayName,
    credentials,
  });
  if (metaUserId) await setChannelMetaUserId(tenantId, created.id, metaUserId);
  await storeSignupHealth(tenantId, created.id, metaPhone);
  return created;
}

/**
 * Saves the number's health (quality, status, name status, tier) into the queryable health columns. Best-effort: a
 * failure here must not undo a successful onboarding, the first reconcile pass fills the columns anyway.
 */
async function storeSignupHealth(
  tenantId: string,
  channelId: string,
  metaPhone: MetaPhoneDetails | null
): Promise<void> {
  if (!metaPhone) return;
  try {
    await applyPhoneHealth({
      tenantId,
      channelId,
      values: phoneValuesFromMeta(metaPhone),
      source: "manual",
    });
  } catch (err) {
    log.warn("Could not store phone number health after signup", err instanceof Error ? err.message : err);
  }
}

/**
 * Meta defaults new Tech Providers to onboarding 10 new business customers
 * per rolling 7-day window (see architecture doc §4a). This is an
 * account-level Meta limit, not per-tenant, so it's counted across every
 * tenant's WhatsApp channels — hence no tenantId filter here.
 */
export async function getOnboardingCapacity(): Promise<{
  used: number;
  limit: number;
  remaining: number;
  windowDays: number;
}> {
  const WINDOW_DAYS = 7;
  const configured = Number(process.env.META_ONBOARDING_LIMIT_PER_WEEK);
  const limit = Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_ONBOARDING_LIMIT;

  // Credentials are encrypted, so "connected through Embedded Signup" is read from meta_user_id, which is set only
  // by that flow (see setChannelMetaUserId).
  const row = await queryOne<{ count: string }>(
    `SELECT COUNT(*) AS count FROM channels
     WHERE type = 'whatsapp'
       AND meta_user_id IS NOT NULL
       AND created_at > now() - ($1::int * interval '1 day')`,
    [WINDOW_DAYS]
  );
  const used = Number(row?.count ?? 0);
  return { used, limit, remaining: Math.max(0, limit - used), windowDays: WINDOW_DAYS };
}
