-- The existing control Space is the canonical data principal. No old Key
-- ownership is inferred. Unbound historical plugin Keys fail closed.
ALTER TABLE mcp_plugin_keys ADD COLUMN space_id TEXT REFERENCES mcp_control_spaces(id) ON DELETE RESTRICT;
CREATE INDEX mcp_plugin_keys_space ON mcp_plugin_keys(space_id);
CREATE TRIGGER plugin_key_space_required BEFORE INSERT ON mcp_plugin_keys
WHEN NEW.space_id IS NULL BEGIN
  SELECT RAISE(ABORT,'plugin key requires a space');
END;
CREATE TRIGGER plugin_key_space_immutable BEFORE UPDATE OF space_id ON mcp_plugin_keys
WHEN NEW.space_id IS NOT OLD.space_id BEGIN
  SELECT RAISE(ABORT,'plugin key space is immutable');
END;
