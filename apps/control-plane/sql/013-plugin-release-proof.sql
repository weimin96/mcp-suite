-- Old imported releases remain readable. Reimport the same signed package to
-- populate its proof; never manufacture proof from legacy digest metadata.
ALTER TABLE mcp_plugin_releases ADD COLUMN signature TEXT;
ALTER TABLE mcp_plugin_releases ADD COLUMN public_key TEXT;
