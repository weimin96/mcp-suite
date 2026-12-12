CREATE TABLE mcp_plugin_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64),
  key_hint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE TABLE mcp_plugin_key_grants (
  key_id TEXT NOT NULL REFERENCES mcp_plugin_keys(id) ON DELETE CASCADE,
  plugin_id TEXT NOT NULL REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  PRIMARY KEY (key_id, plugin_id)
) STRICT;

CREATE INDEX mcp_plugin_key_grants_by_plugin ON mcp_plugin_key_grants(plugin_id);
