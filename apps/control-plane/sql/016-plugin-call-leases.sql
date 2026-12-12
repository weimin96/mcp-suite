-- Existing direct grants remain compatible. Lease-only grants are enrollment
-- credentials fenced to the source generation and cannot invoke MCP directly.
ALTER TABLE mcp_plugin_call_grants ADD COLUMN source_revision INTEGER CHECK(source_revision IS NULL OR source_revision>=0);
CREATE TABLE mcp_plugin_call_leases (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES mcp_plugin_call_grants(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash)=64),
  source_revision INTEGER NOT NULL CHECK(source_revision>=0),
  target_revision INTEGER NOT NULL CHECK(target_revision>=0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK(expires_at>created_at)
) STRICT;
CREATE INDEX mcp_plugin_call_leases_grant ON mcp_plugin_call_leases(grant_id,expires_at);
CREATE INDEX mcp_plugin_call_leases_expiry ON mcp_plugin_call_leases(expires_at);

-- Non-destructive retention evidence. This records an administrator's external
-- archive receipt; it does not verify the archive contents or release ownership.
CREATE TABLE mcp_plugin_resource_archive_receipts (
  resource_id TEXT PRIMARY KEY REFERENCES mcp_plugin_resources(resource_id),
  runtime_owner TEXT NOT NULL,
  archive_ref TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  bytes INTEGER NOT NULL CHECK(bytes>0),
  recorded_at TEXT NOT NULL
) STRICT;
