-- 027: Contact messaging consent (plan/021, blocker B4).
--
-- WhatsApp Business Messaging Policy requires businesses to have opt-in before sending them business-initiated
-- messages and to honour opt-outs. We record the state per contact:
--   opted_in  -> the contact agreed (they messaged first, or an agent/import recorded consent)
--   opted_out -> the contact asked to stop (STOP/UNSUBSCRIBE keyword or an agent); campaigns never send to them
--   unknown   -> no consent recorded (every existing contact starts here, so existing behaviour is unchanged)
--
-- Additive and idempotent. Rollback (manual):
--   DROP INDEX IF EXISTS contacts_tenant_opt_in_idx;
--   ALTER TABLE contacts DROP COLUMN IF EXISTS opt_in_status,
--     DROP COLUMN IF EXISTS opt_in_source, DROP COLUMN IF EXISTS opt_in_changed_at;

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS opt_in_status TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS opt_in_source TEXT,
  ADD COLUMN IF NOT EXISTS opt_in_changed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'contacts_opt_in_status_check'
  ) THEN
    ALTER TABLE contacts
      ADD CONSTRAINT contacts_opt_in_status_check CHECK (opt_in_status IN ('opted_in', 'opted_out', 'unknown'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS contacts_tenant_opt_in_idx ON contacts (tenant_id, opt_in_status);
