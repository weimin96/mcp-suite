-- Additive migration: a catalog generation for authoritative resets after a full-database restore.
-- A restored database carries the generation of the snapshot, so the operator must rotate it
-- once before running Runtimes accept the restored revisions again.
CREATE TABLE mcp_catalog_epoch (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  epoch TEXT NOT NULL CHECK(length(epoch)=32 AND epoch NOT GLOB '*[^0-9a-f]*'),
  previous_epoch TEXT CHECK(previous_epoch IS NULL OR (length(previous_epoch)=32 AND previous_epoch NOT GLOB '*[^0-9a-f]*')),
  rotated_at TEXT NOT NULL
) STRICT;

INSERT INTO mcp_catalog_epoch(singleton,epoch,previous_epoch,rotated_at)
VALUES (1,lower(hex(randomblob(16))),NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
