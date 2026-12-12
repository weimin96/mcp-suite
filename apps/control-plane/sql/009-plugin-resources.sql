-- Resource ownership is tied to a registration instance, not a reusable plugin ID.
-- Retaining rows after unregister prevents accidental reuse of an old account.
CREATE TABLE mcp_plugin_resources (
  plugin_id TEXT NOT NULL,
  runtime_owner TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('postgres','redis')),
  resource_id TEXT NOT NULL UNIQUE,
  endpoint TEXT NOT NULL,
  account_identity TEXT NOT NULL UNIQUE,
  secret TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'external' CHECK (mode IN ('external','managed')),
  daemon TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(runtime_owner,kind),
  CHECK ((mode='external' AND daemon IS NULL) OR (mode='managed' AND daemon IS NOT NULL))
) STRICT;
PRAGMA user_version=9;
