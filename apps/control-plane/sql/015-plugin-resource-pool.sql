-- A slot is a pre-provisioned dedicated service account. Once assigned its
-- ownership remains reserved even if the registration is removed.
CREATE TABLE mcp_plugin_resource_pool (
  slot_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('postgres','redis')),
  endpoint TEXT NOT NULL,
  account_identity TEXT NOT NULL UNIQUE,
  secret TEXT,
  namespace TEXT,
  assigned_owner TEXT,
  created_at TEXT NOT NULL,
  assigned_at TEXT,
  CHECK((assigned_owner IS NULL AND assigned_at IS NULL AND secret IS NOT NULL) OR
        (assigned_owner IS NOT NULL AND assigned_at IS NOT NULL AND secret IS NULL)),
  CHECK((kind='postgres' AND namespace IS NULL) OR (kind='redis' AND namespace IS NOT NULL))
) STRICT;
CREATE INDEX mcp_resource_pool_available ON mcp_plugin_resource_pool(kind,created_at,slot_id) WHERE assigned_owner IS NULL;
-- Prevent manual bindings and pool inventory from reserving the same account.
CREATE TRIGGER pool_account_unique BEFORE INSERT ON mcp_plugin_resource_pool
WHEN EXISTS(SELECT 1 FROM mcp_plugin_resources WHERE account_identity=new.account_identity)
BEGIN SELECT RAISE(ABORT,'resource account already allocated'); END;
CREATE TRIGGER pool_binding_unique BEFORE INSERT ON mcp_plugin_resources
WHEN EXISTS(SELECT 1 FROM mcp_plugin_resource_pool WHERE account_identity=new.account_identity
  AND (slot_id<>new.resource_id OR assigned_owner IS NOT NULL OR kind<>new.kind))
BEGIN SELECT RAISE(ABORT,'resource account reserved by pool'); END;

-- The last completed checkpoint belongs to the upgrade operation, not to the
-- new revision; a subsequent failed upgrade must not overwrite its contents.
ALTER TABLE mcp_plugin_upgrades ADD COLUMN checkpoint TEXT;
