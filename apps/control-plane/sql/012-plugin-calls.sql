-- Explicit administrator-approved service-to-service grants. Instance fences
-- prevent a newly registered plugin with the same ID inheriting old authority.
CREATE TABLE mcp_plugin_call_grants (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  source_owner TEXT NOT NULL,
  target_id TEXT NOT NULL REFERENCES mcp_plugins(id) ON DELETE CASCADE,
  target_owner TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash)=64),
  key_hint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK(source_id<>target_id)
) STRICT;
CREATE UNIQUE INDEX mcp_plugin_call_grants_active ON mcp_plugin_call_grants(source_owner,target_owner) WHERE revoked_at IS NULL;
