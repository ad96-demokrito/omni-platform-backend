-- ─────────────────────────────────────────────────────────────
-- Suspend the staff accounts seeded by 012 (plan 030)
--
-- 012 creates four active staff logins, one of them super admin, that share one password. It is known to everyone
-- with access to the code. Any account still using that seeded password hash is suspended and gets an unusable password
-- ('!' matches nothing), so making it active again does not bring the old password back. Accounts whose password was
-- changed are not touched. Safe to run again.
--
-- BEFORE DEPLOYING: make sure another super admin can sign in, or run `npm run create:super-admin:prod` right after.
--
-- Rollback: none on purpose. Restore access with `npm run create:super-admin:prod -- --email <email> --reset`.
-- ─────────────────────────────────────────────────────────────

WITH seeded AS (
  UPDATE platform_users
     SET password_hash = '!',
         status = CASE WHEN status = 'active' THEN 'suspended' ELSE status END,
         updated_at = now()
   WHERE password_hash = '$2b$12$MdfIhiS855wYAJoPX83iGOee1BxfwMm1tcxKOlZLcBrBJOXYnf9KS'
  RETURNING id, email, role
)
INSERT INTO platform_audit_logs
  (platform_user_id, platform_user_email, platform_user_role, action, target_type, target_id, details)
SELECT id, email, role, 'staff.seed_password_revoked', 'platform_user', id::text, '{"source": "migration 033"}'::jsonb
  FROM seeded;
