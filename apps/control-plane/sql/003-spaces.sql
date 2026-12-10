CREATE TABLE mcp_control_spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL
) STRICT;

-- Keep the original IDs, including Spaces referenced only by disabled Keys.
INSERT INTO mcp_control_spaces(id,name,created_at)
SELECT space_id,name,created_at FROM (
  SELECT space_id,name,created_at,
         row_number() OVER (PARTITION BY space_id ORDER BY created_at,id) AS position
  FROM mcp_control_keys
) WHERE position=1;

CREATE TABLE mcp_control_keys_v3 (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash)=64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  key_hint TEXT NOT NULL,
  space_id TEXT NOT NULL REFERENCES mcp_control_spaces(id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  created_at TEXT NOT NULL,
  grants TEXT NOT NULL CHECK(json_valid(grants) AND json_type(grants)='array' AND json_array_length(grants) BETWEEN 1 AND 3)
) STRICT;
INSERT INTO mcp_control_keys_v3(id,name,key_hash,key_hint,space_id,enabled,created_at,grants)
SELECT id,name,key_hash,key_hint,space_id,enabled,created_at,grants FROM mcp_control_keys;
DROP TABLE mcp_control_keys;
ALTER TABLE mcp_control_keys_v3 RENAME TO mcp_control_keys;
CREATE INDEX mcp_control_keys_space ON mcp_control_keys(space_id);
