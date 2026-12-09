CREATE TABLE mcp_control_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  writes_frozen INTEGER NOT NULL CHECK (writes_frozen IN (0,1))
) STRICT;
INSERT INTO mcp_control_state VALUES (1,0);
CREATE TABLE mcp_control_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash)=64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  key_hint TEXT NOT NULL,
  space_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  created_at TEXT NOT NULL,
  grants TEXT NOT NULL CHECK(json_valid(grants) AND json_type(grants)='array' AND json_array_length(grants) BETWEEN 1 AND 3)
) STRICT;
CREATE INDEX mcp_control_keys_space ON mcp_control_keys(space_id);
CREATE TABLE mcp_control_heartbeats (
  product TEXT NOT NULL CHECK(product IN ('modra','cesium','openlayers')),
  instance_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  mcp_sessions INTEGER CHECK(mcp_sessions >= 0),
  viewer_connected INTEGER CHECK(viewer_connected >= 0),
  viewer_ready INTEGER CHECK(viewer_ready >= 0 AND viewer_ready <= viewer_connected),
  in_flight_requests INTEGER CHECK(in_flight_requests >= 0),
  PRIMARY KEY(product,instance_id)
) STRICT;
CREATE INDEX mcp_control_heartbeats_time ON mcp_control_heartbeats(received_at);
