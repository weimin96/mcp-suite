-- Observation is evidence, never authority to route after a process restart.
CREATE TABLE mcp_plugin_runtime_observation (
  plugin_id TEXT PRIMARY KEY REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  runtime_owner TEXT NOT NULL,
  runtime_revision INTEGER NOT NULL CHECK(runtime_revision>=0),
  phase TEXT NOT NULL CHECK(phase IN ('starting','checking','stopping','ready','stopped','error')),
  failure_count INTEGER NOT NULL CHECK(failure_count>=0),
  updated_at TEXT NOT NULL,
  error TEXT
) STRICT;
CREATE TABLE mcp_plugin_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id TEXT NOT NULL,
  runtime_owner TEXT,
  runtime_revision INTEGER,
  event TEXT NOT NULL,
  detail TEXT,
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX mcp_plugin_events_by_plugin ON mcp_plugin_events(plugin_id,seq DESC);
CREATE TRIGGER plugin_event_register AFTER INSERT ON mcp_plugins BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event,detail) VALUES(new.id,new.runtime_owner,new.runtime_revision,'registered',json_extract(new.manifest,'$.version'));
END;
CREATE TRIGGER plugin_event_change AFTER UPDATE ON mcp_plugins
WHEN old.runtime_revision<>new.runtime_revision OR old.desired_state<>new.desired_state
BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event,detail) VALUES(new.id,new.runtime_owner,new.runtime_revision,'intent_changed',new.desired_state);
END;
CREATE TRIGGER plugin_event_delete BEFORE DELETE ON mcp_plugins BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event) VALUES(old.id,old.runtime_owner,old.runtime_revision,'unregistered');
END;
CREATE TRIGGER plugin_event_release AFTER INSERT ON mcp_plugin_releases BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,event,detail) VALUES(new.plugin_id,'release_imported',new.version);
END;
CREATE TRIGGER plugin_event_call_issue AFTER INSERT ON mcp_plugin_call_grants BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.source_id,new.source_owner,'call_granted',new.target_id);
END;
CREATE TRIGGER plugin_event_call_revoke AFTER UPDATE OF revoked_at ON mcp_plugin_call_grants WHEN old.revoked_at IS NULL AND new.revoked_at IS NOT NULL BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.source_id,new.source_owner,'call_revoked',new.target_id);
END;
CREATE TRIGGER plugin_event_retention AFTER INSERT ON mcp_plugin_events BEGIN
  DELETE FROM mcp_plugin_events WHERE seq<=new.seq-20000;
END;

-- Existing grants keep their legacy scope; newly issued grants are time-bound.
ALTER TABLE mcp_plugin_call_grants ADD COLUMN expires_at TEXT;
ALTER TABLE mcp_plugin_call_grants ADD COLUMN tools_json TEXT CHECK(tools_json IS NULL OR (json_valid(tools_json) AND json_type(tools_json)='array'));
CREATE TRIGGER plugin_event_resource_insert AFTER INSERT ON mcp_plugin_resources BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.plugin_id,new.runtime_owner,'resource_bound',new.kind);
END;
CREATE TRIGGER plugin_event_resource_update AFTER UPDATE OF secret,endpoint ON mcp_plugin_resources WHEN old.secret<>new.secret OR old.endpoint<>new.endpoint BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.plugin_id,new.runtime_owner,'resource_updated',new.kind);
END;
CREATE TRIGGER plugin_event_key_grant AFTER INSERT ON mcp_plugin_key_grants BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,event,detail) VALUES(new.plugin_id,'key_granted',new.key_id);
END;
CREATE TRIGGER plugin_event_key_revoke AFTER UPDATE OF revoked_at ON mcp_plugin_keys WHEN old.revoked_at IS NULL AND new.revoked_at IS NOT NULL BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,event,detail) SELECT plugin_id,'key_revoked',new.id FROM mcp_plugin_key_grants WHERE key_id=new.id;
END;
CREATE TRIGGER plugin_event_upgrade_start AFTER INSERT ON mcp_plugin_upgrades BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.plugin_id,new.runtime_owner,'upgrade_started',new.to_version);
END;
CREATE TRIGGER plugin_event_upgrade_change AFTER UPDATE ON mcp_plugin_upgrades WHEN old.phase<>new.phase OR old.status<>new.status OR old.operation_id<>new.operation_id BEGIN
  INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(new.plugin_id,new.runtime_owner,'upgrade_'||new.phase,new.status||':'||new.to_version);
END;
