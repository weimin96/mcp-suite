-- Additive migration: keep registry, key grants, freeze state and heartbeats unchanged.
CREATE TABLE mcp_default_layer_drafts (
  product TEXT PRIMARY KEY CHECK(product IN ('openlayers','cesium')),
  revision INTEGER NOT NULL CHECK(revision > 0),
  document TEXT NOT NULL CHECK(json_valid(document)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE mcp_default_layer_releases (
  product TEXT NOT NULL CHECK(product IN ('openlayers','cesium')),
  version INTEGER NOT NULL CHECK(version > 0),
  document TEXT NOT NULL CHECK(json_valid(document)),
  published_at TEXT NOT NULL,
  restored_from INTEGER CHECK(restored_from > 0 AND restored_from < version),
  PRIMARY KEY(product, version),
  FOREIGN KEY(product, restored_from) REFERENCES mcp_default_layer_releases(product, version)
) STRICT;
