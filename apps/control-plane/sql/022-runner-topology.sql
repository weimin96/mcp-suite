-- A single authority and a fixed on-host pool. No assignments, secrets or
-- mutable per-command state: the owner deterministically selects one slot.
CREATE TABLE mcp_runner_topology (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^a-f0-9]*'),
  members INTEGER NOT NULL CHECK(members BETWEEN 2 AND 8),
  daemon TEXT NOT NULL CHECK(length(daemon) BETWEEN 1 AND 128)
) STRICT;
CREATE TRIGGER mcp_runner_topology_fixed_update BEFORE UPDATE ON mcp_runner_topology
  BEGIN SELECT RAISE(ABORT,'runner topology is immutable'); END;
CREATE TRIGGER mcp_runner_topology_fixed_delete BEFORE DELETE ON mcp_runner_topology
  BEGIN SELECT RAISE(ABORT,'runner topology is immutable'); END;
CREATE TRIGGER mcp_runner_topology_enroll BEFORE INSERT ON mcp_runner_topology
  WHEN EXISTS(SELECT 1 FROM mcp_runner_topology) OR EXISTS(SELECT 1 FROM mcp_plugins)
  BEGIN SELECT RAISE(ABORT,'runner topology requires an empty registry'); END;
CREATE VIEW mcp_runner_topology_v1 AS SELECT fingerprint,members,daemon FROM mcp_runner_topology;
