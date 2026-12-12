ALTER TABLE mcp_plugins ADD COLUMN runtime_owner TEXT NOT NULL DEFAULT '';
ALTER TABLE mcp_plugins ADD COLUMN runtime_revision INTEGER NOT NULL DEFAULT 0 CHECK (runtime_revision >= 0);
ALTER TABLE mcp_plugins ADD COLUMN container_daemon TEXT;
UPDATE mcp_plugins SET runtime_owner = lower(hex(randomblob(16)));
CREATE UNIQUE INDEX mcp_plugins_runtime_owner ON mcp_plugins(runtime_owner);

CREATE TABLE mcp_plugin_config (
  plugin_id TEXT NOT NULL REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL CHECK (is_secret IN (0, 1)),
  PRIMARY KEY (plugin_id, key)
) STRICT;
