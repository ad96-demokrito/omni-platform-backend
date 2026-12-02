import crypto from "crypto";
import { query, queryOne } from "../../db/pool";
import { logger } from "../../utils/logger";
import { AuditService } from "../audit/audit.service";
import { revokeChannelsForMetaUser } from "../channels/channels.service";

const log = logger.child({ module: "meta-callbacks" });

const CONFIRMATION_CODE_PREFIX = "DEL-OMNI-";
const CONFIRMATION_CODE_REGEX = /^DEL-OMNI-[0-9A-F]{16}$/;
const MAX_SIGNED_REQUEST_LENGTH = 4096;

export type MetaCallbackKind = "data_deletion" | "deauthorize";

export interface MetaDeletionStatus {
  confirmationCode: string;
  status: "pending" | "completed" | "failed";
  kind: MetaCallbackKind;
  channelsAffected: number;
  requestedAt: string;
  completedAt: string | null;
}

export class MetaSignedRequestError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "MetaSignedRequestError";
  }
}

function decodeBase64Url(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function hashMetaUserId(metaUserId: string): string {
  return crypto.createHash("sha256").update(metaUserId).digest("hex");
}

/**
 * Verifies Meta's `signed_request` (`<base64url signature>.<base64url payload>`, HMAC-SHA256 over the payload
 * segment keyed with the app secret) and returns the Facebook user id it carries.
 * https://developers.facebook.com/docs/games/gamesonfacebook/login#parsingsr
 */
export function parseMetaSignedRequest(signedRequest: unknown, appSecret: string): string {
  if (typeof signedRequest !== "string" || signedRequest.length > MAX_SIGNED_REQUEST_LENGTH) {
    throw new MetaSignedRequestError("signed_request is missing or too long");
  }
  const parts = signedRequest.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new MetaSignedRequestError("signed_request is malformed");
  }
  const [encodedSignature, encodedPayload] = parts;

  const expected = crypto.createHmac("sha256", appSecret).update(encodedPayload).digest();
  const received = decodeBase64Url(encodedSignature);
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
    throw new MetaSignedRequestError("signed_request signature mismatch");
  }

  let payload: { algorithm?: unknown; user_id?: unknown };
  try {
    payload = JSON.parse(decodeBase64Url(encodedPayload).toString("utf8"));
  } catch (cause) {
    throw new MetaSignedRequestError("signed_request payload is not valid JSON", cause);
  }
  if (typeof payload.algorithm !== "string" || payload.algorithm.toUpperCase() !== "HMAC-SHA256") {
    throw new MetaSignedRequestError("signed_request uses an unsupported algorithm");
  }
  if (typeof payload.user_id !== "string" || !/^[0-9]{1,32}$/.test(payload.user_id)) {
    throw new MetaSignedRequestError("signed_request has no valid user_id");
  }
  return payload.user_id;
}

interface DeletionRow {
  confirmation_code: string;
  status: "pending" | "completed" | "failed";
  kind: MetaCallbackKind;
  channels_affected: number;
  created_at: string;
  completed_at: string | null;
}

function toStatus(row: DeletionRow): MetaDeletionStatus {
  return {
    confirmationCode: row.confirmation_code,
    status: row.status,
    kind: row.kind,
    channelsAffected: row.channels_affected,
    requestedAt: row.created_at,
    completedAt: row.completed_at,
  };
}

/**
 * Handles Meta's Deauthorize and Data Deletion callbacks. Both are idempotent: Meta retries, and a repeat call for
 * the same user returns the original confirmation code instead of creating a second request.
 *
 * What we hold about a Meta user is the access token and ids of the WhatsApp channels they connected. Deauthorize
 * disables those channels and drops the token; data deletion additionally removes the stored Meta user id. Customer
 * conversations belong to the tenant, not to the Meta user, and are erased through the compliance module.
 */
export async function processMetaCallback(
  kind: MetaCallbackKind,
  metaUserId: string
): Promise<MetaDeletionStatus> {
  const userHash = hashMetaUserId(metaUserId);

  const existing = await queryOne<DeletionRow>(
    `SELECT confirmation_code, status, kind, channels_affected, created_at, completed_at
       FROM meta_data_deletion_requests
      WHERE meta_user_hash = $1 AND kind = $2 AND status = 'completed'
      ORDER BY created_at DESC LIMIT 1`,
    [userHash, kind]
  );
  // Replays are only short-circuited while nothing is left to revoke; a user who reconnects later gets a fresh run.
  const stillConnected = await queryOne<{ id: string }>(
    "SELECT id FROM channels WHERE meta_user_id = $1 LIMIT 1",
    [metaUserId]
  );
  if (existing && !stillConnected) return toStatus(existing);

  const confirmationCode = `${CONFIRMATION_CODE_PREFIX}${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
  const revoked = await revokeChannelsForMetaUser(metaUserId, kind === "data_deletion");

  const row = await queryOne<DeletionRow>(
    `INSERT INTO meta_data_deletion_requests
       (confirmation_code, meta_user_hash, kind, status, channels_affected, completed_at)
     VALUES ($1, $2, $3, 'completed', $4, now())
     RETURNING confirmation_code, status, kind, channels_affected, created_at, completed_at`,
    [confirmationCode, userHash, kind, revoked.length]
  );
  if (!row) throw new Error("Failed to record Meta callback request");

  const tenantIds = Array.from(new Set(revoked.map((channel) => channel.tenant_id)));
  await Promise.all(
    tenantIds.map((tenantId) =>
      AuditService.record({
        tenantId,
        action: kind === "data_deletion" ? "meta.data_deletion" : "meta.deauthorize",
        resourceType: "channel",
        details: {
          confirmationCode,
          channelsDisabled: revoked.filter((channel) => channel.tenant_id === tenantId).length,
        },
      })
    )
  );

  log.info("Processed Meta callback", { kind, channelsAffected: revoked.length, confirmationCode });
  return toStatus(row);
}

/** Public status lookup behind the confirmation code Meta shows to the user. */
export async function getMetaDeletionStatus(code: unknown): Promise<MetaDeletionStatus | null> {
  if (typeof code !== "string" || !CONFIRMATION_CODE_REGEX.test(code)) return null;
  const rows = await query<DeletionRow>(
    `SELECT confirmation_code, status, kind, channels_affected, created_at, completed_at
       FROM meta_data_deletion_requests WHERE confirmation_code = $1`,
    [code]
  );
  return rows[0] ? toStatus(rows[0]) : null;
}
