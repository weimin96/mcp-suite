-- Version 1 schema. Schema creation is serialized in db.ts.
CREATE TABLE IF NOT EXISTS mcp_control_keys (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  key_hint text NOT NULL,
  space_id uuid NOT NULL,
  enabled boolean NOT NULL,
  created_at timestamptz NOT NULL,
  grants text[] NOT NULL CHECK (cardinality(grants)>0 AND grants <@ ARRAY['modra','cesium','openlayers']::text[])
);
CREATE INDEX IF NOT EXISTS mcp_control_keys_space ON mcp_control_keys(space_id);
CREATE TABLE IF NOT EXISTS mcp_control_heartbeats (
  product text NOT NULL CHECK (product IN ('modra','cesium','openlayers')),
  instance_id text NOT NULL,
  received_at timestamptz NOT NULL,
  mcp_sessions integer CHECK(mcp_sessions >= 0),
  viewer_connected integer CHECK(viewer_connected >= 0),
  viewer_ready integer CHECK(viewer_ready >= 0 AND viewer_ready <= viewer_connected),
  in_flight_requests integer CHECK(in_flight_requests >= 0),
  PRIMARY KEY(product,instance_id)
);
