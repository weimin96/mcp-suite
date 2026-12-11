# Cesium scene batches

`executeSceneBatch` saves a group of scene edits in one revision of the current
map session. The default `deerflow` profile and the `map-session` toolset both
publish the tool. Call `getMapContext` to initialize the session and obtain
its `revision`, layer IDs, and names. A thread-bound request uses that thread's
session. Other clients use the existing session routing rules.

This example sets the saved camera, hides a layer, and rearranges two asset
layers. Replace the revision and layer identifiers with values from the
current context.

```json
{
  "expectedRevision": 7,
  "aliases": [
    {"alias": "survey", "layer": {"name": "Survey 2025"}}
  ],
  "operations": [
    {"op": "setView", "longitude": 114.06, "latitude": 22.54, "height": 12000, "sceneMode": "3D"},
    {"op": "setLayerVisibility", "layer": {"alias": "survey"}, "visible": false},
    {"op": "reorderLayers", "layers": [{"id": "districts"}, {"alias": "survey"}]}
  ]
}
```

| Operation | Saved effect |
| --- | --- |
| `setView` | Sets longitude and latitude in degrees. Height defaults to 50,000 metres, heading to 0°, pitch to −45°, and roll to 0°. Mode uses the saved mode or defaults to `3D`. Replacing the camera clears the previous 2D bounds. |
| `setLayerVisibility` | Sets visibility for an existing layer with an available session asset or a recorded, replayable entity. |
| `reorderLayers` | Places two to 32 distinct asset-backed layers in the specified snapshot order. Unselected layers keep their slots. The Viewer restores relative order within each supported render group. |

Selectors accept exactly one of `id`, `name`, or `alias`. Names match exactly
and must be unique in the scene. An alias binds an ID or exact name for this
request. A batch accepts one to 32 operations and up to 32 alias definitions.
Operations run in array order. Asset creation and deletion, external service
loads, arbitrary tool calls, and live Viewer commands are outside the batch
schema.

The Runtime validates every operation against a detached scene before saving.
An unsupported operation, invalid selector, or stale revision leaves the live
scene unchanged. Concurrent batches using the same revision allow one commit.
Each accepted batch advances the revision once, including batches whose final
values already match the scene.

A successful response contains the new `revision`, `storage`
(`persistent` after the configured file or Redis flush, or `memory` for an
in-memory Runtime), `viewer: "not_dispatched"`, and an ordered list of compact
operation results. Visibility results include the resolved `layerId`.
Ordering results include `layerCount`. The Viewer reads the saved state
through its normal restore flow. An already open Viewer can continue to display
and submit edits independently.

A `revision_conflict` calls for rereading the current context before planning
another batch. A `persistence_unconfirmed` error reports the revision applied
in memory when the storage flush failed. The Runtime's write queue can still
persist it. Read the current session and recheck storage before retrying.
