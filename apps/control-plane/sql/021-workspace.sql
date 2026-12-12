-- Workspace data belongs to a Space, never to a bearer key. Rebinding a member
-- requires an explicit admin CAS; existing key and standard MCP access stay intact.
CREATE UNIQUE INDEX mcp_workspace_key_space ON mcp_plugin_keys(space_id,id);
CREATE TABLE mcp_workspace_projects (
  space_id TEXT PRIMARY KEY REFERENCES mcp_control_spaces(id) ON DELETE RESTRICT,
  description TEXT NOT NULL CHECK(length(description)<=280),
  revision INTEGER NOT NULL CHECK(revision>0)
) STRICT;
CREATE TABLE mcp_workspace_members (
  space_id TEXT NOT NULL REFERENCES mcp_workspace_projects(space_id),
  member_id TEXT NOT NULL UNIQUE,
  key_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK(role IN ('viewer','editor','approver')),
  FOREIGN KEY (space_id,key_id) REFERENCES mcp_plugin_keys(space_id,id),
  PRIMARY KEY(space_id,member_id)
) STRICT;

-- Plugin-owned files are NOT copied here. Neither download credentials nor
-- transfer tokens, prompts, arbitrary parameters or RPC results are persisted.
CREATE TABLE mcp_workspace_artifacts (
  space_id TEXT NOT NULL REFERENCES mcp_workspace_projects(space_id),
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  producer TEXT NOT NULL,
  owner TEXT NOT NULL,
  producer_version TEXT NOT NULL,
  file TEXT NOT NULL CHECK(length(file) BETWEEN 1 AND 160),
  mime TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=71 AND substr(digest,1,7)='sha256:' AND substr(digest,8) NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 67108864),
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  run_id TEXT,
  step INTEGER CHECK(step BETWEEN 0 AND 5),
  CHECK((step IS NULL)=(run_id IS NULL)),
  PRIMARY KEY(space_id,artifact_id,revision),
  UNIQUE(space_id,run_id,step),
  FOREIGN KEY(space_id,run_id) REFERENCES mcp_workspace_runs(space_id,run_id)
) STRICT;
CREATE INDEX mcp_workspace_by_producer ON mcp_workspace_artifacts(space_id,producer,owner,created_at);
CREATE TRIGGER mcp_workspace_immutable BEFORE UPDATE ON mcp_workspace_artifacts
BEGIN SELECT RAISE(ABORT,'artifact revisions are immutable'); END;
CREATE TRIGGER mcp_workspace_lineage BEFORE INSERT ON mcp_workspace_artifacts
WHEN NEW.revision>1 AND NOT EXISTS (
  SELECT 1 FROM mcp_workspace_artifacts WHERE space_id=NEW.space_id AND artifact_id=NEW.artifact_id
    AND revision=NEW.revision-1 AND creator=NEW.creator AND producer=NEW.producer AND owner=NEW.owner
    AND run_id IS NULL AND NEW.run_id IS NULL
)
BEGIN SELECT RAISE(ABORT,'artifact revision lineage mismatch'); END;

CREATE TABLE mcp_workspace_runs (
  space_id TEXT NOT NULL REFERENCES mcp_workspace_projects(space_id),
  run_id TEXT NOT NULL,
  creator TEXT NOT NULL,
  input_id TEXT NOT NULL,
  input_revision INTEGER NOT NULL,
  plan TEXT NOT NULL CHECK(json_valid(plan) AND json_type(plan)='array' AND json_array_length(plan) BETWEEN 1 AND 6),
  step INTEGER NOT NULL CHECK(step>=0 AND step<json_array_length(plan)),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','running','uncertain','completed','cancelled')),
  revision INTEGER NOT NULL CHECK(revision>0),
  approver TEXT,
  approval_revision INTEGER,
  input_read INTEGER NOT NULL DEFAULT 0 CHECK(input_read IN (0,1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(space_id,run_id),
  FOREIGN KEY(space_id,input_id,input_revision) REFERENCES mcp_workspace_artifacts(space_id,artifact_id,revision),
  CHECK(approver IS NULL OR approver<>creator),
  CHECK((approver IS NULL)=(approval_revision IS NULL)),
  CHECK((state IN ('pending','cancelled'))=(approver IS NULL)),
  CHECK(state NOT IN ('pending','approved') OR input_read=0),
  CHECK(state<>'completed' OR (input_read=1 AND step=json_array_length(plan)-1))
) STRICT;
CREATE INDEX mcp_workspace_recent ON mcp_workspace_runs(space_id,updated_at DESC,run_id);
CREATE TABLE mcp_workspace_events (
  space_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  step INTEGER NOT NULL CHECK(step BETWEEN 0 AND 5),
  action TEXT NOT NULL CHECK(action IN ('created','approved','dispatched','uncertain','verified','reconciled','cancelled')),
  actor TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY(space_id,run_id,revision),
  FOREIGN KEY(space_id,run_id) REFERENCES mcp_workspace_runs(space_id,run_id)
) STRICT;
