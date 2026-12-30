-- 031: Flow builder draft / published versions (plan/028).
--
-- Until now a flow had a single `definition` that was both the thing being edited and the thing running live.
-- From this migration on:
--   flows.definition        = the LIVE (published) graph. The engine, campaigns and exports keep reading it unchanged.
--   flows.draft_definition  = unpublished edits (NULL = no pending changes). Saving in the editor writes here only.
--   flow_versions           = one immutable snapshot per publish, so old versions can be viewed and restored.
--
-- Idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING); existing flows keep working with no draft.
-- Versions published before this migration cannot be recovered: only each published flow's current graph is
-- snapshotted (as its current version number).
--
-- Rollback (manual, only if ever needed; drops history and any unpublished drafts):
--   DROP TABLE IF EXISTS flow_versions;
--   ALTER TABLE flows DROP COLUMN IF EXISTS draft_definition, DROP COLUMN IF EXISTS draft_updated_at;

ALTER TABLE flows ADD COLUMN IF NOT EXISTS draft_definition JSONB DEFAULT NULL;
ALTER TABLE flows ADD COLUMN IF NOT EXISTS draft_updated_at TIMESTAMPTZ DEFAULT NULL;

CREATE TABLE IF NOT EXISTS flow_versions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  flow_id             UUID NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  version             INTEGER NOT NULL,
  definition          JSONB NOT NULL,
  note                TEXT,
  published_by        UUID,
  published_by_email  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (flow_id, version)
);

CREATE INDEX IF NOT EXISTS flow_versions_tenant_flow_idx
  ON flow_versions (tenant_id, flow_id, version DESC);

-- One snapshot for every flow that is live right now, so History is never empty for a published flow.
INSERT INTO flow_versions (tenant_id, flow_id, version, definition, note, created_at)
SELECT f.tenant_id, f.id, f.version, f.definition, 'Imported when version history was introduced', f.updated_at
  FROM flows f
 WHERE f.status = 'published'
   AND f.deleted_at IS NULL
ON CONFLICT (flow_id, version) DO NOTHING;
