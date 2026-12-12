-- Persist the upgrade intent before stopping or replacing a running plugin.
CREATE TABLE mcp_plugin_upgrades (
  plugin_id TEXT PRIMARY KEY REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  runtime_owner TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','rolled_back','failed','interrupted')),
  phase TEXT NOT NULL CHECK(phase IN ('stopping','switching','starting','rolling_back','completed')),
  error TEXT,
  updated_at TEXT NOT NULL
) STRICT;
