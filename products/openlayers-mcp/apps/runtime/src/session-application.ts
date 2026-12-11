import { randomUUID } from 'node:crypto'
import {
  isSpatialAnalysisTool, MCP_LAYER_EXPORT_BYTES, needsSavedSession,
  type AnalysisWorkflowTool, type MapBatchInput, type MapToolName,
} from '@openlayers-mcp/contracts'
import { diagnoseTopology, prepareSpatialResult, runSpatialAnalysis } from '@openlayers-mcp/core'
import type { ReviewTool } from '../../../packages/local-review/src/ledger.js'
import type { MutationOperation } from './mutation-operation.js'
import type { SessionStore } from './session-store.js'

export type ViewerEdit = { id: string; baseRevision: number } & (
  | { type: 'session_commit'; snapshot: unknown }
  | { type: 'session_view_commit'; view: unknown }
  | { type: 'session_layer_patch'; patch: unknown }
  | { type: 'session_feature_patch'; patch: unknown }
  | { type: 'session_history'; direction: 'undo' | 'redo' }
)
type CommandOutcome = { handled: true; data: unknown } | { handled: false }

function useStore<T>(store: SessionStore | undefined, call: (store: SessionStore) => T): T {
  if (!store) throw new Error('Session persistence is not enabled')
  try { return call(store) } catch (error) {
    // Preserve actionable domain errors without returning driver messages or paths.
    if (error instanceof Error && 'code' in error &&
      ['INVALID_REVIEW', 'INVALID_SNAPSHOT', 'INVALID_COMMIT', 'INVALID_PATCH', 'INVALID_QUERY', 'REVISION_CONFLICT', 'COMMIT_ID_REUSE', 'NO_HISTORY',
        'NO_SNAPSHOT', 'WORK_NOT_FOUND', 'WORK_CONFLICT', 'WORK_INVALID'].includes(String(error.code))) throw error
    throw new Error('Session storage unavailable')
  }
}

/** Application operations on the committed map. Live viewport work stays in the Viewer. */
export class SessionApplication {
  constructor(
    private readonly store: SessionStore | undefined,
    private readonly projectionChanged: (sessionId: string, via: 'mcp' | 'viewer') => void,
  ) {}

  get durable(): boolean { return this.store !== undefined }

  status(sessionId: string) {
    return this.store ? useStore(this.store, store => store.status(sessionId)) : undefined
  }

  load(sessionId: string) {
    return useStore(this.store, store => store.load(sessionId))
  }

  execute(sessionId: string, action: MapToolName, params: Record<string, unknown>): CommandOutcome {
    const respond = (data: unknown): CommandOutcome => ({ handled: true, data })
    if (action === 'validate_feature_topology') return respond(diagnoseTopology(params.geometry))
    const store = this.store
    if (!store) {
      if (needsSavedSession(action)) throw new Error('This tool requires SQLite session persistence')
      return { handled: false }
    }
    if (action === 'query_saved_features') return respond(useStore(store, s => s.querySavedFeatures(sessionId, params)))
    if (action === 'aggregate_saved_features') return respond(useStore(store, s => s.aggregateSavedFeatures(sessionId, params)))
    if (action === 'save_analysis_layer') {
      const { snapshot, revision } = this.load(sessionId)
      const result = prepareSpatialResult(snapshot, revision, params)
      if (!result.snapshot) return respond(result.outcome)
      const committed = useStore(store, s => s.commit(sessionId, revision, 'analysis-' + randomUUID(), result.snapshot))
      this.projectionChanged(sessionId, 'mcp')
      return respond({ ...result.outcome, revision: committed.revision })
    }

    if (action !== 'list_layers' && action !== 'export_layer_geojson' && !isSpatialAnalysisTool(action)) return { handled: false }
    const layers = this.load(sessionId).snapshot?.layers ?? []
    if (action === 'list_layers') return respond(layers.map(({ id, name, type, visible, data, opacity, sourceId, style }) => ({
      id, name, type, visible, featureCount: type === 'remote-vector' ? null : data.features.length,
      ...(type === 'remote-vector' ? { viewport: { state: 'unavailable', count: null } } : {}),
      ...(opacity === undefined ? {} : { opacity }), ...(sourceId === undefined ? {} : { sourceId }),
      ...(style.fieldStyle === undefined ? {} : { fieldStyle: style.fieldStyle }),
    })))
    if (isSpatialAnalysisTool(action)) return respond(runSpatialAnalysis(action, params, id => {
      const layer = layers.find(row => row.id === id)
      if (layer?.type === 'remote-vector') throw new Error('Remote WFS features are not stored; analysis requires a complete local vector layer')
      if (layer?.type === 'raster') throw new Error('Spatial analysis requires a vector layer')
      return layer?.data
    }))
    const layer = layers.find(row => row.id === params.id)
    if (!layer) throw new Error('Layer not found: ' + params.id)
    if (layer.type === 'remote-vector') throw new Error('Cannot export an entire remote WFS layer: only the current viewport is loaded in the Viewer')
    if (layer.type === 'raster') throw new Error('GeoJSON export requires a vector layer')
    if (Buffer.byteLength(JSON.stringify(layer.data)) > MCP_LAYER_EXPORT_BYTES) throw new Error('Layer export exceeds the 1 MiB MCP limit; use Viewer download')
    return respond(layer.data)
  }

  executeMapBatch(sessionId: string, input: MapBatchInput) {
    const outcome = useStore(this.store, store => store.executeMapBatch(sessionId, input))
    if (!outcome.replayed) this.projectionChanged(sessionId, 'mcp')
    return outcome.receipt
  }

  mutationReceipt(sessionId: string, operationId: string) {
    return useStore(this.store, store => store.mutationReceipt(sessionId, operationId))
  }

  checkOperation(sessionId: string, operation: MutationOperation) {
    return useStore(this.store, store => store.checkOperation(sessionId, operation))
  }

  applyViewerEdit(sessionId: string, edit: ViewerEdit) {
    return useStore(this.store, store => {
      const outcome = edit.type === 'session_commit'
        ? store.commit(sessionId, edit.baseRevision, edit.id, edit.snapshot)
        : edit.type === 'session_view_commit'
          ? store.commitView(sessionId, edit.baseRevision, edit.id, edit.view)
          : edit.type === 'session_layer_patch'
            ? store.commitLayerPatch(sessionId, edit.baseRevision, edit.id, edit.patch)
            : edit.type === 'session_feature_patch'
              ? store.commitFeaturePatch(sessionId, edit.baseRevision, edit.id, edit.patch)
              : store.moveHistory(sessionId, edit.baseRevision, edit.id, edit.direction)
      // An ordinary local commit is already displayed. History and stale replays
      // still need the current projection, after the Viewer receives its receipt.
      const syncRequired = edit.type === 'session_history' || (outcome.replayed && store.status(sessionId).revision !== outcome.revision)
      return { ...outcome, syncRequired }
    })
  }

  applyMutationOperation(sessionId: string, edit: Extract<ViewerEdit, {type:'session_commit'}>, operation: MutationOperation, data: unknown) {
    const outcome = useStore(this.store, store => store.commitOperation(sessionId, edit.baseRevision, edit.snapshot, operation, data))
    // A different Runtime may have committed the operation with different generated IDs.
    // Discard this Viewer’s speculative snapshot even if the revision still matches.
    return { ...outcome, syncRequired: outcome.replayed }
  }

  applyLayerPatchOperation(sessionId: string, edit: Extract<ViewerEdit, {type:'session_layer_patch'}>, operation: MutationOperation, data: unknown) {
    const outcome = useStore(this.store, store => store.commitLayerPatchOperation(sessionId, edit.baseRevision, edit.patch, operation, data))
    return { ...outcome, syncRequired: outcome.replayed }
  }

  applyFeaturePatchOperation(sessionId: string, edit: Extract<ViewerEdit, {type:'session_feature_patch'}>, operation: MutationOperation, data: unknown) {
    const outcome = useStore(this.store, store => store.commitFeaturePatchOperation(sessionId, edit.baseRevision, edit.patch, operation, data))
    return { ...outcome, syncRequired: outcome.replayed }
  }

  moveHistory(sessionId: string, direction: 'undo' | 'redo', expectedRevision?: number, operationId?: string) {
    const result = useStore(this.store, store => store.moveHistory(sessionId, expectedRevision ?? store.status(sessionId).revision,
      operationId ?? randomUUID(), direction))
    if (!result.replayed) this.projectionChanged(sessionId, 'mcp')
    return result
  }

  review(sessionId: string, tool: ReviewTool, params: unknown, via: 'viewer' | 'mcp') {
    const data = useStore(this.store, store => store.review(sessionId, tool, params, via)) as Record<string, unknown>
    if (tool === 'transition_edit_review' && data.replayed !== true && (data.status === 'approved' || data.status === 'reverted')) {
      this.projectionChanged(sessionId, via)
    }
    return data
  }

  analysisWorkflow(sessionId: string, action: AnalysisWorkflowTool, params: unknown) {
    if (!this.store) throw new Error('Analysis workflows require SQLite persistence')
    return this.store.analysisWorkflow(sessionId, action, params)
  }

  workList(spaceId: string) {
    return useStore(this.store, store => store.listWorks(spaceId))
  }

  workGet(spaceId: string, workId: string, revision?: number) {
    return useStore(this.store, store => {
      const detail = store.getWork(workId, spaceId)
      if (!detail) return null
      if (revision === undefined) return detail
      if (!detail.versions.some(version => version.revision === revision)) return null
      return {work: detail.work, versions: detail.versions.filter(version => version.revision === revision)}
    })
  }

  workSave(spaceId: string, sessionId: string, input: {workId?: string; title?: string; source?: 'ai' | 'manual'}) {
    return useStore(this.store, store => store.saveWork({
      spaceId, sessionId, ...(input.workId === undefined ? {} : {workId: input.workId}),
      ...(input.title === undefined ? {} : {title: input.title}), source: input.source ?? 'ai',
    }))
  }

  workOpen(spaceId: string, workId: string, revision?: number, sessionId?: string) {
    return useStore(this.store, store => store.openWork(workId, revision, spaceId, sessionId))
  }
}
