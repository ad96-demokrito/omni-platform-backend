-- ─────────────────────────────────────────────────────────────
-- Clean up after deleted contacts and chats (BUG-078, plan 043)
--
-- Postgres removes the rows of a deleted contact itself. Its messages (MongoDB), files (S3) and search entries are
-- removed by a background job, which works through erasure_queue and tries again after an outage.
-- Triggers fill the queue, so every way of deleting is covered, also cascades from a deleted channel or workspace.
--
-- AI logs are emptied, not deleted: they are counted for the plan's monthly limit. This must happen before the delete,
-- because the foreign key then clears conversation_id.
--
-- Rollback:
--   DROP TRIGGER IF EXISTS conversations_erasure ON conversations;
--   DROP TRIGGER IF EXISTS contacts_erasure ON contacts;
--   DROP FUNCTION IF EXISTS queue_conversation_erasure(), queue_contact_erasure();
--   DROP TABLE IF EXISTS erasure_queue;   -- loses the work that is still waiting
-- ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS erasure_queue (
  kind            TEXT NOT NULL CHECK (kind IN ('conversation', 'contact')),
  entity_id       UUID NOT NULL,
  tenant_id       UUID NOT NULL, -- no foreign key: the work must outlive a deleted workspace
  attempts        INTEGER NOT NULL DEFAULT 0,
  -- A minute, so that messages and webhooks that were on their way are stored before the clean-up.
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '1 minute',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, entity_id)
);
CREATE INDEX IF NOT EXISTS erasure_queue_due_idx ON erasure_queue (next_attempt_at);
CREATE INDEX IF NOT EXISTS erasure_queue_tenant_idx ON erasure_queue (tenant_id);

CREATE OR REPLACE FUNCTION queue_conversation_erasure() RETURNS trigger AS $$
BEGIN
  UPDATE ai_logs
     SET prompt = NULL, response = NULL, retrieved_chunks = '[]', sentiment = NULL, intent = NULL
   WHERE tenant_id = OLD.tenant_id AND conversation_id = OLD.id;
  INSERT INTO erasure_queue (kind, entity_id, tenant_id) VALUES ('conversation', OLD.id, OLD.tenant_id)
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION queue_contact_erasure() RETURNS trigger AS $$
BEGIN
  INSERT INTO erasure_queue (kind, entity_id, tenant_id) VALUES ('contact', OLD.id, OLD.tenant_id)
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS conversations_erasure ON conversations;
CREATE TRIGGER conversations_erasure BEFORE DELETE ON conversations
  FOR EACH ROW EXECUTE FUNCTION queue_conversation_erasure();

DROP TRIGGER IF EXISTS contacts_erasure ON contacts;
CREATE TRIGGER contacts_erasure BEFORE DELETE ON contacts
  FOR EACH ROW EXECUTE FUNCTION queue_contact_erasure();
