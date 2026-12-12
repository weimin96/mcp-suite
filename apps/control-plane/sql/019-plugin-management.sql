-- Ownership survives ordinary edits, not a new registration under the same ID.
-- This counter versions the management snapshot, not the running container.
ALTER TABLE mcp_plugins ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 1
  CHECK(config_revision BETWEEN 1 AND 9007199254740991);

-- Every lifecycle writer, including upgrade recovery, invalidates stale forms.
-- Observations and daemon bookkeeping deliberately do not change this counter.
CREATE TRIGGER mcp_plugin_management_changed
AFTER UPDATE OF manifest, desired_state, runtime_revision ON mcp_plugins
WHEN OLD.manifest IS NOT NEW.manifest OR OLD.desired_state IS NOT NEW.desired_state
  OR OLD.runtime_revision IS NOT NEW.runtime_revision
BEGIN
  UPDATE mcp_plugins SET config_revision=OLD.config_revision+1 WHERE id=NEW.id;
END;

-- A workload policy is not a bearer credential. Preserve existing, explicitly
-- provisioned grants as such; never promote a legacy key into a workload.
ALTER TABLE mcp_plugin_call_grants ADD COLUMN binding TEXT NOT NULL DEFAULT 'legacy'
  CHECK(binding IN ('legacy','workload') AND
    (binding!='workload' OR (source_revision IS NULL AND tools_json IS NOT NULL AND expires_at IS NOT NULL)));
