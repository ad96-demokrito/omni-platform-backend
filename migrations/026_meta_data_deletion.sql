-- 026: Meta Data Deletion + Deauthorize callbacks (plan/021, blocker B1).
--
-- Meta calls our public callback with a signed_request containing only the Facebook user_id of the person who
-- authorised the app through Embedded Signup. To act on it we must be able to find the channels that user connected,
-- so we store that id next to the (encrypted) channel credentials. The id is not a secret, but it is personal data and
-- is wiped on deletion.
--
-- meta_data_deletion_requests is a platform-level ledger (not tenant-owned): Meta's status URL is public and keyed by
-- an unguessable confirmation code, so it deliberately carries no tenant_id and no personal data beyond the hashed
-- Meta user id.
--
-- Additive and idempotent. Rollback (manual):
--   DROP TABLE IF EXISTS meta_data_deletion_requests;
--   DROP INDEX IF EXISTS channels_meta_user_idx;
--   ALTER TABLE channels DROP COLUMN IF EXISTS meta_user_id;

ALTER TABLE channels ADD COLUMN IF NOT EXISTS meta_user_id TEXT;

CREATE INDEX IF NOT EXISTS channels_meta_user_idx ON channels (meta_user_id) WHERE meta_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS meta_data_deletion_requests (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  confirmation_code  TEXT NOT NULL UNIQUE,
  -- SHA-256 of the Meta user id: lets us make repeat callbacks idempotent without keeping the raw id after deletion.
  meta_user_hash     TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('data_deletion', 'deauthorize')),
  status             TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'failed')),
  channels_affected  INTEGER NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS meta_deletion_user_idx ON meta_data_deletion_requests (meta_user_hash, kind);
