import { query, withTransaction } from "../../db/pool";
import type { Campaign } from "./campaigns.service";

/**
 * State of the campaign send queue. Postgres is the only record of what still has to be sent: BullMQ just wakes the
 * worker (campaign-worker.ts), so losing Redis delays a campaign but never loses or repeats a message.
 *
 * A recipient goes pending -> processing (claimed, just before the provider is called) -> sent / failed, or back to
 * pending for a retry or the next drip step.
 */

/** Why a recipient was not messaged, stored in `error_code` next to the provider's own codes. */
export const OUTCOME_UNKNOWN_CODE = "OUTCOME_UNKNOWN";
export const PARTIALLY_SENT_CODE = "PARTIALLY_SENT";
export const CANCELLED_CODE = "CANCELLED";
const CANCELLED_MESSAGE = "Not sent: the campaign was cancelled";

/**
 * Failures "Retry failed" leaves alone. The first two may already have reached the contact; for the Meta codes
 * (contact stopped marketing messages, contact blocked the business) Meta says not to retry.
 */
const NOT_RETRYABLE_CODES = [OUTCOME_UNKNOWN_CODE, PARTIALLY_SENT_CODE, "131050", "130403"];

/** Longer than any single send can take, so only a claim whose process died is ever this old. */
const STALE_CLAIM_MINUTES = 15;

export interface ClaimedRecipient {
  id: string;
  campaign_id: string;
  contact_id: string;
  current_step: number;
  /** Attempts for this message, the current one included. */
  attempts: number;
  external_id: string;
  name: string | null;
  attributes: Record<string, any> | null;
  /** False for a contact of another workspace, added before recipients were checked: never message it. */
  in_workspace: boolean;
  campaign_type: Campaign["type"];
  definition: Campaign["definition"];
}

/** Takes the channel's next due recipient, or null. Two workers can never claim the same one. */
export async function claimNextRecipient(tenantId: string, channelId: string): Promise<ClaimedRecipient | null> {
  const rows = await query<ClaimedRecipient>(
    `UPDATE campaign_recipients cr
     SET status = 'processing', claimed_at = now(), attempts = cr.attempts + 1, updated_at = now()
     FROM campaigns camp, contacts c
     WHERE cr.id = (
         SELECT r.id
         FROM campaign_recipients r
         JOIN campaigns k ON k.id = r.campaign_id
         WHERE k.tenant_id = $1 AND k.channel_id = $2 AND k.status = 'sending'
           AND r.status = 'pending' AND r.next_send_at <= now()
         ORDER BY r.next_send_at
         LIMIT 1
         FOR UPDATE OF r SKIP LOCKED
       )
       AND camp.id = cr.campaign_id AND c.id = cr.contact_id
     RETURNING cr.id, cr.campaign_id, cr.contact_id, cr.current_step, cr.attempts,
               c.external_id, c.name, c.attributes, (c.tenant_id = camp.tenant_id) AS in_workspace,
               camp.type AS campaign_type, camp.definition`,
    [tenantId, channelId]
  );
  return rows[0] ?? null;
}

/**
 * The provider accepted a broadcast or flow message. The provider message id lets later delivery receipts find this row.
 */
export async function markRecipientSent(recipientId: string, providerMessageId?: string): Promise<void> {
  await query(
    `UPDATE campaign_recipients
     SET status = 'sent', provider_message_id = $2, last_error = NULL, error_code = NULL, updated_at = now()
     WHERE id = $1`,
    [recipientId, providerMessageId ?? null]
  );
}

/** A drip recipient has received its final step. */
export async function completeDripRecipient(recipientId: string): Promise<void> {
  await query(
    `UPDATE campaign_recipients SET status = 'completed', last_error = NULL, error_code = NULL, updated_at = now()
     WHERE id = $1`,
    [recipientId]
  );
}

export async function markRecipientFailed(recipientId: string, error: string, errorCode?: string): Promise<void> {
  await query(
    `UPDATE campaign_recipients
     SET status = 'failed', last_error = $2, error_code = $3, failed_at = now(), updated_at = now()
     WHERE id = $1`,
    [recipientId, error, errorCode ?? null]
  );
}

/**
 * Puts a claimed recipient back in the queue. The campaign row is locked first: if it was cancelled during the send,
 * the recipient is closed instead of waiting forever in a campaign that will not run again.
 */
async function requeueRecipient(params: {
  recipientId: string;
  step: number | null;
  nextSendAt: Date;
  attempts: number | null;
  error: string | null;
  errorCode: string | null;
}): Promise<void> {
  await query(
    `WITH camp AS (
       SELECT k.id, k.status = 'cancelled' AS cancelled
       FROM campaigns k JOIN campaign_recipients r ON r.campaign_id = k.id
       WHERE r.id = $1
       FOR SHARE OF k
     )
     UPDATE campaign_recipients cr
     SET status = CASE WHEN camp.cancelled THEN 'failed' ELSE 'pending' END,
         last_error = CASE WHEN camp.cancelled THEN $7 ELSE $5 END,
         error_code = CASE WHEN camp.cancelled THEN $8 ELSE $6 END,
         current_step = COALESCE($2::int, cr.current_step),
         attempts = COALESCE($4::int, cr.attempts),
         next_send_at = $3, updated_at = now()
     FROM camp
     WHERE cr.id = $1 AND cr.campaign_id = camp.id AND cr.status = 'processing'`,
    [
      params.recipientId,
      params.step,
      params.nextSendAt,
      params.attempts,
      params.error,
      params.errorCode,
      CANCELLED_MESSAGE,
      CANCELLED_CODE,
    ]
  );
}

/** The message was certainly not sent; try the same one again at `retryAt`. */
export const retryRecipientLater = (recipientId: string, retryAt: Date, error: string, errorCode?: string) =>
  requeueRecipient({
    recipientId,
    step: null,
    nextSendAt: retryAt,
    attempts: null,
    error,
    errorCode: errorCode ?? null,
  });

/** A drip recipient just received one step's message; schedule the next one. */
export const advanceDripRecipient = (recipientId: string, nextStep: number, nextSendAt: Date) =>
  requeueRecipient({ recipientId, step: nextStep, nextSendAt, attempts: 0, error: null, errorCode: null });

/**
 * Closes claims whose process died mid-send. Nobody knows whether those messages went out, so they are listed for a
 * person to review and never sent again. Works across tenants: it only runs from the sweep and returns a count.
 */
export async function failStaleClaims(): Promise<number> {
  const rows = await query(
    `UPDATE campaign_recipients
     SET status = 'failed', error_code = $1, failed_at = now(), updated_at = now(),
         last_error = 'Sending was interrupted, so it is not known whether this message was sent'
     WHERE status = 'processing' AND claimed_at < now() - ($2::int * interval '1 minute')
     RETURNING id`,
    [OUTCOME_UNKNOWN_CODE, STALE_CLAIM_MINUTES]
  );
  return rows.length;
}

/**
 * Closes campaigns with nothing left to send: completed, partially_failed, or failed when every recipient failed.
 * Without a channel it covers every workspace (sweep only).
 */
export async function finalizeFinishedCampaigns(channelId?: string): Promise<void> {
  await query(
    `UPDATE campaigns c
     SET status = CASE
       WHEN t.failed = 0 THEN 'completed'
       WHEN t.failed >= t.total THEN 'failed'
       ELSE 'partially_failed'
     END
     FROM (
       SELECT k.id, COUNT(r.id)::int AS total, COUNT(*) FILTER (WHERE r.status = 'failed')::int AS failed
       FROM campaigns k
       LEFT JOIN campaign_recipients r ON r.campaign_id = k.id
       WHERE k.status IN ('sending', 'paused') AND ($1::uuid IS NULL OR k.channel_id = $1)
         AND NOT EXISTS (
           SELECT 1 FROM campaign_recipients w WHERE w.campaign_id = k.id AND w.status IN ('pending', 'processing')
         )
       GROUP BY k.id
     ) t
     WHERE c.id = t.id AND c.status IN ('sending', 'paused')`,
    [channelId ?? null]
  );
}

/** Channels with a message due now: all of them (sweep only), or just the given one. */
export async function findChannelsWithDueWork(
  channelId?: string
): Promise<Array<{ tenantId: string; channelId: string }>> {
  return query(
    `SELECT DISTINCT k.tenant_id AS "tenantId", k.channel_id AS "channelId"
     FROM campaigns k
     WHERE k.status = 'sending' AND ($1::uuid IS NULL OR k.channel_id = $1)
       AND EXISTS (
         SELECT 1 FROM campaign_recipients r
         WHERE r.campaign_id = k.id AND r.status = 'pending' AND r.next_send_at <= now()
       )`,
    [channelId ?? null]
  );
}

/** A disconnected channel cannot send: hold its campaigns instead of failing every contact. Returns how many. */
export async function pauseCampaignsOnChannel(tenantId: string, channelId: string): Promise<number> {
  const rows = await query(
    `UPDATE campaigns SET status = 'paused'
     WHERE tenant_id = $1 AND channel_id = $2 AND status = 'sending' RETURNING id`,
    [tenantId, channelId]
  );
  return rows.length;
}

// ── Controls (owner/admin routes) ───────────────────────────────────────────────────────────────────────────────

/** Stops new messages; one already being sent still finishes. False when the campaign is not being sent. */
export async function pauseCampaign(tenantId: string, campaignId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE campaigns SET status = 'paused' WHERE id = $1 AND tenant_id = $2 AND status = 'sending' RETURNING id`,
    [campaignId, tenantId]
  );
  return rows.length > 0;
}

/** Continues with the contacts still waiting. False when the campaign is not paused. */
export async function resumeCampaign(tenantId: string, campaignId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE campaigns SET status = 'sending' WHERE id = $1 AND tenant_id = $2 AND status = 'paused' RETURNING id`,
    [campaignId, tenantId]
  );
  return rows.length > 0;
}

/** Ends the campaign for good; contacts still waiting are marked not sent. Null when it is not running or paused. */
export async function cancelCampaign(tenantId: string, campaignId: string): Promise<{ notSent: number } | null> {
  return withTransaction(async (client) => {
    const cancelled = await client.query(
      `UPDATE campaigns SET status = 'cancelled'
       WHERE id = $1 AND tenant_id = $2 AND status IN ('sending', 'paused') RETURNING id`,
      [campaignId, tenantId]
    );
    if (cancelled.rows.length === 0) return null;

    const closed = await client.query(
      `UPDATE campaign_recipients
       SET status = 'failed', last_error = $2, error_code = $3, failed_at = now(), updated_at = now()
       WHERE campaign_id = $1 AND status = 'pending'`,
      [campaignId, CANCELLED_MESSAGE, CANCELLED_CODE]
    );
    return { notSent: closed.rowCount ?? 0 };
  });
}

const FINISHED_STATUSES: Array<Campaign["status"]> = ["completed", "partially_failed", "failed"];

export type RetryFailedResult =
  | { status: "queued"; retried: number; skipped: number }
  | { status: "not_finished" }
  | { status: "nothing_to_retry" };

/**
 * Queues the failed recipients of a finished campaign again, from the step they failed on. Leaves out contacts who
 * opted out and messages that may already have arrived (see NOT_RETRYABLE_CODES).
 */
export async function retryFailedRecipients(tenantId: string, campaignId: string): Promise<RetryFailedResult> {
  return withTransaction<RetryFailedResult>(async (client) => {
    const campaign = await client.query(
      `SELECT id FROM campaigns WHERE id = $1 AND tenant_id = $2 AND status = ANY($3::text[]) FOR UPDATE`,
      [campaignId, tenantId, FINISHED_STATUSES]
    );
    if (campaign.rows.length === 0) return { status: "not_finished" };

    const queued = await client.query(
      `UPDATE campaign_recipients cr
       SET status = 'pending', attempts = 0, next_send_at = now(), last_error = NULL, error_code = NULL,
           provider_message_id = NULL, delivered_at = NULL, read_at = NULL, failed_at = NULL, updated_at = now()
       FROM contacts c
       WHERE cr.campaign_id = $1 AND cr.status = 'failed'
         AND (cr.error_code IS NULL OR cr.error_code <> ALL($3::text[]))
         AND c.id = cr.contact_id AND c.tenant_id = $2 AND c.opt_in_status <> 'opted_out'`,
      [campaignId, tenantId, NOT_RETRYABLE_CODES]
    );
    const retried = queued.rowCount ?? 0;
    if (retried === 0) return { status: "nothing_to_retry" };

    await client.query("UPDATE campaigns SET status = 'sending' WHERE id = $1 AND tenant_id = $2", [
      campaignId,
      tenantId,
    ]);
    const left = await client.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM campaign_recipients WHERE campaign_id = $1 AND status = 'failed'",
      [campaignId]
    );
    return { status: "queued", retried, skipped: left.rows[0].count };
  });
}
