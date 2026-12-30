-- 029: WhatsApp number and template health (plan/024).
--
-- Until now a number's quality rating, name status and messaging tier lived only inside the AES-256-GCM encrypted
-- `channels.credentials` blob: not queryable, no history, and nothing noticed when a value got worse. Templates were
-- not stored at all. This migration adds plain, indexed health columns, a per-WABA template table, and an append-only
-- history of every change.
--
--   channels.quality_rating            GREEN | YELLOW | RED | NA | UNKNOWN   (Graph `quality_rating`)
--   channels.phone_status              CONNECTED | FLAGGED | RESTRICTED | ... (Graph `status`)
--   channels.name_status               Graph `name_status`
--   channels.code_verification_status  Graph `code_verification_status`
--   channels.messaging_limit_tier      TIER_250 | TIER_1K | ...
--   channels.throughput_level          STANDARD | HIGH | NOT_APPLICABLE
--   channels.display_phone_digits      digits of the display number; matches webhooks that carry no phone number id
--   channels.quality_changed_at        when quality_rating last changed
--   channels.health_synced_at          when health was last confirmed with Meta (webhook or reconcile)
--
--   whatsapp_templates       one row per template of a WABA, keyed (tenant_id, waba_id, name, language)
--   whatsapp_health_events   history: subject_type phone | template | account
--
-- None of these values are secrets (Meta shows them in its own dashboards), so they are stored in the clear.
-- New columns start NULL and are filled by the first reconcile pass or manual sync; nothing is decrypted here.
--
-- Additive and idempotent. Rollback (manual):
--   DROP TABLE IF EXISTS whatsapp_health_events;
--   DROP TABLE IF EXISTS whatsapp_templates;
--   DROP INDEX IF EXISTS channels_tenant_quality_idx;
--   DROP INDEX IF EXISTS channels_waba_digits_idx;
--   ALTER TABLE channels
--     DROP COLUMN IF EXISTS quality_rating, DROP COLUMN IF EXISTS phone_status, DROP COLUMN IF EXISTS name_status,
--     DROP COLUMN IF EXISTS code_verification_status, DROP COLUMN IF EXISTS messaging_limit_tier,
--     DROP COLUMN IF EXISTS throughput_level, DROP COLUMN IF EXISTS display_phone_digits,
--     DROP COLUMN IF EXISTS quality_changed_at, DROP COLUMN IF EXISTS health_synced_at;

ALTER TABLE channels
  ADD COLUMN IF NOT EXISTS quality_rating TEXT,
  ADD COLUMN IF NOT EXISTS phone_status TEXT,
  ADD COLUMN IF NOT EXISTS name_status TEXT,
  ADD COLUMN IF NOT EXISTS code_verification_status TEXT,
  ADD COLUMN IF NOT EXISTS messaging_limit_tier TEXT,
  ADD COLUMN IF NOT EXISTS throughput_level TEXT,
  ADD COLUMN IF NOT EXISTS display_phone_digits TEXT,
  ADD COLUMN IF NOT EXISTS quality_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS health_synced_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS channels_tenant_quality_idx ON channels (tenant_id, quality_rating);
CREATE INDEX IF NOT EXISTS channels_waba_digits_idx
  ON channels (waba_id, display_phone_digits) WHERE type = 'whatsapp';

CREATE TABLE IF NOT EXISTS whatsapp_templates (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  waba_id           TEXT NOT NULL,
  meta_template_id  TEXT,
  name              TEXT NOT NULL,
  language          TEXT NOT NULL,
  category          TEXT,
  previous_category TEXT,
  status            TEXT,
  quality_score     TEXT,
  rejected_reason   TEXT,
  last_event_at     TIMESTAMPTZ,
  synced_at         TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, waba_id, name, language)
);

CREATE INDEX IF NOT EXISTS whatsapp_templates_tenant_status_idx ON whatsapp_templates (tenant_id, status);

CREATE TABLE IF NOT EXISTS whatsapp_health_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id    UUID REFERENCES channels(id) ON DELETE CASCADE,
  waba_id       TEXT,
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('phone', 'template', 'account')),
  subject_name  TEXT,
  field         TEXT NOT NULL,
  old_value     TEXT,
  new_value     TEXT,
  worsened      BOOLEAN NOT NULL DEFAULT FALSE,
  source        TEXT NOT NULL CHECK (source IN ('webhook', 'reconcile', 'manual')),
  reason        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS whatsapp_health_events_channel_idx
  ON whatsapp_health_events (tenant_id, channel_id, created_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_health_events_waba_idx
  ON whatsapp_health_events (tenant_id, waba_id, created_at DESC);
