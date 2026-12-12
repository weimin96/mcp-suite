CREATE TABLE mcp_plugins (
  id TEXT PRIMARY KEY,
  manifest TEXT NOT NULL CHECK (
    json_valid(manifest) AND json_type(manifest) IS 'object'
    AND json_type(manifest,'$.schemaVersion') IS 'integer'
    AND json_extract(manifest,'$.schemaVersion') IS 1
    AND json_extract(manifest,'$.id') IS id
  ),
  desired_state TEXT NOT NULL CHECK (desired_state IN ('disabled','enabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
