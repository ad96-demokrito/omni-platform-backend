-- ─────────────────────────────────────────────────────────────
-- Template drafts, and template values that are set up once (plan 034)
--
--   contact_fields    contact fields with a label and the value to write when a contact has none
--   template_setups   where the values of an approved template come from, one row per WhatsApp account, name and language
--   template_drafts   templates that were not sent for Meta's review yet
--
-- Only adds tables; whatsapp_templates stays owned by the health sync.
--
-- Rollback: after going back to the previous version,
--   DROP TABLE IF EXISTS template_drafts, template_setups, contact_fields;
-- ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contact_fields (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key           TEXT NOT NULL CHECK (key ~ '^[A-Za-z0-9_]{1,100}$'),
  label         TEXT NOT NULL,
  default_value TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);
COMMENT ON COLUMN contact_fields.default_value IS 'Used only when sending; contacts are not changed';

CREATE TABLE IF NOT EXISTS template_setups (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  waba_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  language   TEXT NOT NULL,
  setup      JSONB NOT NULL,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, waba_id, name, language)
);

CREATE TABLE IF NOT EXISTS template_drafts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id   UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT '',
  language     TEXT NOT NULL DEFAULT 'en_US',
  category     TEXT NOT NULL DEFAULT 'MARKETING' CHECK (category IN ('MARKETING', 'UTILITY')),
  components   JSONB NOT NULL DEFAULT '[]',
  setup        JSONB NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitting', 'submitted')),
  version      INTEGER NOT NULL DEFAULT 1,
  last_error   TEXT,
  created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS template_drafts_tenant_status_idx ON template_drafts (tenant_id, status, updated_at DESC);
COMMENT ON COLUMN template_drafts.version IS 'Goes up with every save; saving an older version is refused';
