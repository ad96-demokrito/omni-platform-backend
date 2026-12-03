-- 028: Plain, indexed Meta identifiers on channels (plan/023).
--
-- Channel credentials are AES-256-GCM encrypted, so the WhatsApp phone number id and WABA id cannot be queried or
-- made unique in SQL. Two consequences today: every incoming webhook decrypts every WhatsApp channel to find its
-- owner, and nothing stops the same number being connected in two workspaces (messages then reach only the newest).
-- These ids are not secrets (they are visible in Meta's own dashboards and webhook payloads), so they are stored
-- in the clear next to the encrypted credentials.
--
--   phone_number_id  WhatsApp Cloud API phone number id
--   waba_id          WhatsApp Business Account id
--
-- New columns start NULL; `npm run backfill:channel-meta-ids` fills them for channels created before this
-- migration. The unique index covers only active WhatsApp channels, so a disconnected or Meta-revoked channel
-- releases its number. It is created while the column is still empty, so it cannot fail on existing data.
--
-- Additive and idempotent. Rollback (manual):
--   DROP INDEX IF EXISTS channels_whatsapp_phone_unique;
--   DROP INDEX IF EXISTS channels_phone_number_id_idx;
--   DROP INDEX IF EXISTS channels_waba_id_idx;
--   ALTER TABLE channels DROP COLUMN IF EXISTS phone_number_id, DROP COLUMN IF EXISTS waba_id;

ALTER TABLE channels
  ADD COLUMN IF NOT EXISTS phone_number_id TEXT,
  ADD COLUMN IF NOT EXISTS waba_id TEXT;

CREATE INDEX IF NOT EXISTS channels_phone_number_id_idx ON channels (phone_number_id) WHERE phone_number_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS channels_waba_id_idx ON channels (waba_id) WHERE waba_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS channels_whatsapp_phone_unique
  ON channels (phone_number_id)
  WHERE type = 'whatsapp' AND phone_number_id IS NOT NULL AND status NOT IN ('disconnected', 'disabled');
