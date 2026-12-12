CREATE TABLE mcp_plugin_releases (
  plugin_id TEXT NOT NULL REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  manifest TEXT NOT NULL CHECK (json_valid(manifest)),
  digest TEXT NOT NULL CHECK (length(digest)=64),
  signer TEXT NOT NULL,
  package BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(plugin_id,version)
) STRICT;
CREATE TABLE mcp_plugin_release_state (
  plugin_id TEXT PRIMARY KEY REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  current_version TEXT,
  previous_version TEXT,
  updated_at TEXT NOT NULL
) STRICT;
