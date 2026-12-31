-- ─────────────────────────────────────────────────────────────
-- Staff two-step sign-in and sign-out after a password change (plan 031)
--
-- mfa_enabled and mfa_secret exist since 012 but were never used.
--
-- Rollback: after going back to the previous version,
--   ALTER TABLE platform_users DROP COLUMN IF EXISTS mfa_last_step, DROP COLUMN IF EXISTS sessions_valid_from;
-- ─────────────────────────────────────────────────────────────

ALTER TABLE platform_users
  ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT,
  ADD COLUMN IF NOT EXISTS sessions_valid_from TIMESTAMPTZ;

-- Without a key nobody can produce a code, so such an account could never sign in.
UPDATE platform_users SET mfa_enabled = false WHERE mfa_enabled AND mfa_secret IS NULL;

COMMENT ON COLUMN platform_users.mfa_secret IS 'Encrypted authenticator key; not confirmed yet while mfa_enabled is false';
COMMENT ON COLUMN platform_users.mfa_last_step IS '30-second step of the last accepted code, so a code works once';
COMMENT ON COLUMN platform_users.sessions_valid_from IS 'Logins issued before this moment are refused';
