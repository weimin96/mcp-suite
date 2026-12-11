# Execute a map batch

`execute_map_batch` is available when `OPENLAYERS_STATE_PATH` enables SQLite. It uses the current authorized map session and works with the Viewer closed. Read `revision` from `get_runtime_status`, supply it as `expectedMapRevision`, and choose a fresh `operationId`.

This example creates a local vector layer, inserts a feature with numeric ID `7`, and tags features intersecting a polygon in the new layer. Use revision `0` for an empty session.

```json
{
  "operationId": "tag-local-sites-1",
  "expectedMapRevision": 0,
  "steps": [
    {"op": "create_layer", "id": "sites", "name": "Sites", "as": "newSites"},
    {
      "op": "insert_feature",
      "layer": {"alias": "newSites"},
      "feature": {
        "type": "Feature",
        "id": 7,
        "geometry": {"type": "Point", "coordinates": [114.06, 22.54]},
        "properties": {"name": "Site A"}
      }
    },
    {
      "op": "select_features",
      "layer": {"alias": "newSites"},
      "intersects": {
        "type": "Polygon",
        "coordinates": [[[114, 22.5], [114.1, 22.5], [114.1, 22.6], [114, 22.6], [114, 22.5]]]
      },
      "as": "inArea"
    },
    {"op": "patch_attributes", "selection": "inArea", "set": {"reviewed": true}}
  ]
}
```

| Step | Behavior |
| --- | --- |
| `create_layer` | Creates an empty local vector layer with a caller-supplied stable `id`, `name`, and optional `as` alias. |
| `update_layer` | Applies `changes` to an existing layer. Supports `name`, `visible`, `opacity`, `fieldStyle`, and bottom-to-top zero-based `index`, subject to the layer type's existing rules. |
| `insert_feature` | Inserts a GeoJSON Feature with a stable numeric or string ID into a local vector layer. Non-null geometry must pass topology checks. |
| `select_features` | Binds a selection to `as` using a WGS84 Polygon or MultiPolygon. Features are selected by intersection, including boundary touches and excluding features wholly inside a hole. Supply the polygon inline or reference a polygon feature with `{"layer":{"id":"districts"},"featureId":"central"}`. Selection reads local vector features, including hidden and off-screen features. |
| `patch_attributes` | Applies literal `set` and/or `unset` changes to the typed IDs captured by an earlier selection. An empty selection is an error for this step. |
| `assert_topology` | Requires the supplied WGS84 GeoJSON geometry to pass the same checks as `validate_feature_topology`. |

A layer reference is either `{"id":"sites"}` or `{"alias":"newSites"}`. Aliases are case-sensitive, unique within the batch, and available to later steps. A selection captures IDs at its step. Features inserted afterward are outside that saved selection.

A batch accepts up to 32 steps and 2 MiB of step JSON. At least one step must be a mutation. Selection inherits the polygon query's regional geometry and scan budgets and rejects matches above 100 features. Unsupported commands and invalid steps fail before the database publishes a new revision. Camera navigation, Viewer selection, remote feature fetching, external writes, and arbitrary MCP calls are outside this tool's command set.

The result is a standard mutation receipt. Its `result` contains the step count and per-step operation summaries, including relevant layer and inserted feature IDs or selection and target counts. The map revision and receipt commit together. A content change occupies one undo step, subject to the existing history limits. A successful batch with identical final content can advance the revision without adding an undo entry.

Retry with the original operation ID, expected revision, and steps, or look up the ID using `get_mutation_receipt`. A retained receipt survives Runtime restart. The recent-commit window is 64 commits in the same session. The committing Runtime sends a fresh snapshot to its connected Viewer, if present. A receipt confirms SQLite state only, and can arrive before a Viewer hydrates or renders.

## Integration test

From the suite root, with workspace dependencies available, run this test on a host that permits temporary loopback listeners.

```sh
npx vitest run products/openlayers-mcp/apps/runtime/src/mutation-receipts.test.ts
```
