-- Extending 011's phase CHECK requires a transactional table copy. The 014
-- audit triggers are recreated *after* the copy so upgrades aren't replayed.
CREATE TABLE mcp_plugin_upgrades_v20 (
  plugin_id TEXT PRIMARY KEY REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  runtime_owner TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','rolled_back','failed','interrupted')),
  phase TEXT NOT NULL CHECK(phase IN (
    'stopping','checkpointing','switching','starting','verifying','rolling_back','verifying_rollback','completed'
  )),
  error TEXT,
  updated_at TEXT NOT NULL,
  checkpoint TEXT,
  proof TEXT CHECK(proof IS NULL OR (length(proof)<=1048576 AND json_valid(proof) AND json_type(proof)='object')),
  CHECK((status='running')=(phase<>'completed'))
) STRICT;
INSERT INTO mcp_plugin_upgrades_v20(plugin_id,operation_id,runtime_owner,from_version,to_version,status,phase,error,updated_at,checkpoint)
  SELECT plugin_id,operation_id,runtime_owner,from_version,to_version,status,phase,error,updated_at,checkpoint FROM mcp_plugin_upgrades;
DROP TABLE mcp_plugin_upgrades;
ALTER TABLE mcp_plugin_upgrades_v20 RENAME TO mcp_plugin_upgrades;
CREATE TRIGGER plugin_event_upgrade_start AFTER INSERT ON mcp_plugin_upgrades BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.plugin_id,new.runtime_owner,'upgrade_started',new.to_version);
END;
CREATE TRIGGER plugin_event_upgrade_change AFTER UPDATE ON mcp_plugin_upgrades
WHEN old.phase<>new.phase OR old.status<>new.status OR old.operation_id<>new.operation_id BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail)
  VALUES(new.plugin_id,new.runtime_owner,'upgrade_'||new.phase,new.status||':'||new.to_version);
END;

-- One fence for intent/restart, resource binding, restoration, interrupted
-- upgrades and version switching. The writer chooses when a generation is
-- needed; metadata-only writes and v19's config counter keep their revision.
-- A registration cannot silently change its identity or rewind generations.
CREATE TRIGGER mcp_plugin_runtime_generation
BEFORE UPDATE OF id,runtime_owner,runtime_revision,manifest,desired_state ON mcp_plugins
WHEN NEW.id IS NOT OLD.id OR NEW.runtime_owner IS NOT OLD.runtime_owner
  OR NEW.runtime_revision NOT IN (OLD.runtime_revision, OLD.runtime_revision+1)
  OR NEW.runtime_revision>9007199254740991
  OR ((NEW.manifest IS NOT OLD.manifest OR NEW.desired_state IS NOT OLD.desired_state)
    AND NEW.runtime_revision<>OLD.runtime_revision+1)
BEGIN
  SELECT RAISE(ABORT,'invalid plugin runtime generation');
END;

-- A versioned, read-only projection for the on-host executor. It never needs
-- control keys, user grants, plugin configuration/ciphertexts or package bytes.
CREATE VIEW mcp_runner_registrations_v1 AS
  SELECT id,manifest,desired_state,created_at,updated_at,runtime_owner,runtime_revision,container_daemon,config_revision
  FROM mcp_plugins;
CREATE VIEW mcp_runner_resources_v1 AS
  SELECT runtime_owner,kind,mode,daemon FROM mcp_plugin_resources;
CREATE VIEW mcp_runner_releases_v1 AS
  SELECT plugin_id,version,manifest,digest,signer,signature,public_key FROM mcp_plugin_releases;
CREATE VIEW mcp_runner_upgrades_v1 AS
  SELECT plugin_id,operation_id,runtime_owner,status,phase FROM mcp_plugin_upgrades;
