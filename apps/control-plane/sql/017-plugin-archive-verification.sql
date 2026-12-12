-- Point-in-time checksum verification, not authorization to release ownership.
ALTER TABLE mcp_plugin_resource_archive_receipts ADD COLUMN verified_at TEXT;
