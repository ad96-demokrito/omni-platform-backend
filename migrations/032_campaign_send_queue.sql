-- ─────────────────────────────────────────────────────────────
-- Campaign send queue (plan 029, phase 2)
--
-- Campaigns are now sent by a background worker that claims one recipient at a time, instead of inside the
-- POST /:id/send request (broadcast, flow) or a polling loop (drip).
--
-- campaigns.status now also takes:            paused | cancelled
-- campaign_recipients.status now also takes:  processing
-- (both columns are free TEXT without CHECK constraints, so no constraint change.)
--
-- ONE-TIME DATA CHANGES, made only by the run that adds claimed_at, so running this file again never repeats them:
--   1. Broadcast and flow campaigns on 'sending' become 'paused'. Nothing is sending them any more (the old process
--      is stopped), and the worker must not message their remaining contacts until an admin presses Resume or Cancel.
--      Running drips stay on 'sending' and continue.
--   2. Old failures whose outcome is unknown (timeout, dropped connection, 5xx) get code OUTCOME_UNKNOWN, so
--      "Retry failed" does not send those contacts a second copy.
--
-- DEPLOY: stop every old backend instance first. The old drip poller ignores claims and could send twice.
-- LARGE TABLES: this file runs in a transaction, so create the campaign_recipients indexes by hand first with
-- CREATE INDEX CONCURRENTLY and the same names; they are then skipped here.
--
-- Rollback: pause running campaigns and stop the new version first. The old version ignores the new columns.
--   DROP INDEX IF EXISTS campaign_recipients_pending_idx, campaign_recipients_processing_idx, campaigns_active_idx;
--   ALTER TABLE campaign_recipients DROP COLUMN IF EXISTS attempts, DROP COLUMN IF EXISTS claimed_at;
-- ─────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'campaign_recipients' AND column_name = 'claimed_at'
  ) THEN
    ALTER TABLE campaign_recipients ADD COLUMN claimed_at TIMESTAMPTZ;

    UPDATE campaigns SET status = 'paused' WHERE status = 'sending' AND type IN ('broadcast', 'flow');

    UPDATE campaign_recipients SET error_code = 'OUTCOME_UNKNOWN'
     WHERE status = 'failed' AND error_code IS NULL
       AND (last_error LIKE 'WhatsApp API request timed out%'
         OR last_error LIKE 'WhatsApp API network connection error%'
         OR last_error LIKE 'WhatsApp send failed (5%'
         OR last_error LIKE 'Telegram API request timed out%'
         OR last_error LIKE 'Telegram network connection error%'
         OR last_error LIKE 'Telegram send failed (5%');
  END IF;
END $$;

ALTER TABLE campaign_recipients
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

-- The worker's next recipient of a campaign.
CREATE INDEX IF NOT EXISTS campaign_recipients_pending_idx
  ON campaign_recipients (campaign_id, next_send_at)
  WHERE status = 'pending';

-- Claims left behind by a stopped process. At most one row per sending channel.
CREATE INDEX IF NOT EXISTS campaign_recipients_processing_idx
  ON campaign_recipients (campaign_id, claimed_at)
  WHERE status = 'processing';

-- Campaigns with work left, found by the 30-second sweep.
CREATE INDEX IF NOT EXISTS campaigns_active_idx
  ON campaigns (tenant_id, channel_id)
  WHERE status IN ('sending', 'paused');

COMMENT ON COLUMN campaigns.status IS
  'draft | sending | paused | cancelled | completed | partially_failed | failed';
COMMENT ON COLUMN campaign_recipients.status IS
  'pending | processing | sent | delivered | read | failed | completed';
COMMENT ON COLUMN campaign_recipients.attempts IS 'Send attempts of the current message; reset when a drip moves on';
COMMENT ON COLUMN campaign_recipients.claimed_at IS 'When the worker last claimed this recipient';
