-- Additive migration: Work metadata references and share-link authorization.
-- Immutable Work versions and their snapshot content stay in the owning product. The control
-- plane stores only the metadata needed to address a Work and the authorization record of a
-- public link. Raw tokens are never persisted: token_hash is SHA-256 and token_hint is safe.
CREATE TABLE mcp_work_refs (
  work_id TEXT PRIMARY KEY,
  product TEXT NOT NULL CHECK(product IN ('modra','cesium','openlayers')),
  space_id TEXT NOT NULL REFERENCES mcp_control_spaces(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  head_revision INTEGER NOT NULL CHECK(head_revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX mcp_work_refs_space ON mcp_work_refs(space_id, product);

CREATE TABLE mcp_share_links (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES mcp_work_refs(work_id) ON DELETE RESTRICT,
  product TEXT NOT NULL CHECK(product IN ('modra','cesium','openlayers')),
  space_id TEXT NOT NULL REFERENCES mcp_control_spaces(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash)=64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  token_hint TEXT NOT NULL CHECK(length(token_hint) BETWEEN 1 AND 16),
  capabilities TEXT NOT NULL CHECK(json_valid(capabilities) AND json_type(capabilities)='array' AND json_array_length(capabilities) BETWEEN 1 AND 4),
  status TEXT NOT NULL CHECK(status IN ('active','revoked','expired')),
  created_by TEXT NOT NULL CHECK(length(created_by) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_viewed_at TEXT,
  view_count INTEGER NOT NULL DEFAULT 0 CHECK(view_count >= 0),
  public_url TEXT NOT NULL CHECK(length(public_url) BETWEEN 1 AND 4096),
  snapshot_ref TEXT NOT NULL CHECK(length(snapshot_ref) BETWEEN 1 AND 512),
  snapshot_digest TEXT NOT NULL CHECK(length(snapshot_digest)=64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*')
) STRICT;

CREATE INDEX mcp_share_links_work ON mcp_share_links(work_id, created_at);
CREATE INDEX mcp_share_links_space ON mcp_share_links(space_id, status);
CREATE INDEX mcp_share_links_expiry ON mcp_share_links(status, expires_at);
