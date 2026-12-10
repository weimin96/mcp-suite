// The Runtime is the only owner of revision and history. A socket generation
// may never send a delayed command or acknowledge work on its replacement.
import type { FeaturePatch, FieldStyle, LayerMetadataPatch, MapLayerMetadata, MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { applyFeaturePatch, applyLayerMetadataPatch } from '@openlayers-mcp/core'

type Packet = Record<string, unknown>
interface Endpoint {
  send: (packet: Packet) => void
  close: () => void
}
interface Scene {
  snapshot: () => MapSessionSnapshot
  restore: (snapshot: MapSessionSnapshot | null) => void
  view: () => MapSessionSnapshot['view']
  changed: () => void
}
const stale = () => new Error('会话已重新同步，请重试')
export function localId(): string {
  return 'local-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
}
const sameView = (a: MapSessionSnapshot['view'], b: MapSessionSnapshot['view']) =>
  [...a.center,a.zoom,a.rotation].every((v,i) => Math.abs(v - [...b.center,b.zoom,b.rotation][i]!) < 1e-9)
// The map engine reports extra live fields (bounds/projection); only the
// committed WGS84 view contract may cross the session boundary.
const copyView = (view: MapSessionSnapshot['view']): MapSessionSnapshot['view'] => ({
  center: [view.center[0], view.center[1]], zoom: view.zoom, rotation: view.rotation,
})

export class SessionChannel {
  ready = false
  durable = false
  busy = false
  canUndo = false
  canRedo = false
  private revision = 0
  get mapRevision(){return this.revision}
  reviewEnabled=false
  private reviews=new Map<string,{finish:(value:unknown,error?:Error)=>void}>()
  requestReview(tool:string,params:unknown):Promise<unknown>{
    if(!this.reviewEnabled||!this.ready||!this.endpoint) return Promise.reject(new Error('审核需要已连接的 SQLite 会话'))
    if(this.reviews.size>=8)return Promise.reject(new Error('请等待当前审核请求完成'))
    const id=localId(),endpoint=this.endpoint
    return new Promise((resolve,reject)=>{
      const finish=(value:unknown,error?:Error)=>{clearTimeout(timer);this.reviews.delete(id);error?reject(error):resolve(value)}
      const timer=setTimeout(()=>finish(null,new Error('审核结果未确认，请重新读取审核单')),12000)
      this.reviews.set(id,{finish});try{endpoint.send({type:'edit_review',id,tool,params})}catch{finish(null,stale())}
    })
  }
  private generation = 0
  private endpoint: Endpoint | undefined
  private viewCommit = false
  private layerPatch = false
  private featurePatch = false
  private canonical: MapSessionSnapshot | null = null
  private savedView?: MapSessionSnapshot['view']
  private queue: Promise<unknown> = Promise.resolve()
  private pending: {id:string;history:boolean;patch?:LayerMetadataPatch;resolve:()=>void;reject:(err:Error)=>void;timer:ReturnType<typeof setTimeout>} | undefined

  constructor(private readonly scene: Scene) {}

  attach(endpoint: Endpoint) {
    this.disconnect()
    this.endpoint = endpoint
  }

  disconnect() {
    this.reviewEnabled=false
    this.viewCommit=false
    this.layerPatch=false
    this.featurePatch=false
    for(const p of this.reviews.values())p.finish(null,stale())
    const hadOptimisticState = this.durable && this.busy
    this.generation++
    this.ready = this.busy = false
    this.endpoint = undefined
    this.finish(stale())
    if (hadOptimisticState) this.scene.restore(this.canonical)
    this.scene.changed()
  }

  private finish(error?: Error) {
    const p = this.pending
    if (!p) return
    this.pending = undefined
    clearTimeout(p.timer)
    error ? p.reject(error) : p.resolve()
  }

  receive(packet: Packet): boolean {
    if(packet.type==='edit_review_result'){
      this.reviews.get(String(packet.id))?.finish(packet.data,packet.success===true?undefined:new Error(String(packet.error??'审核失败')));return true
    }
    if (packet.type === 'session_sync') {
      for(const p of this.reviews.values())p.finish(null,stale())
      this.reviewEnabled=packet.review===true&&packet.durable===true
      this.generation++
      this.finish(stale())
      this.ready = this.busy = false
      this.durable = packet.durable === true
      this.viewCommit = this.durable && packet.viewCommit === true
      this.layerPatch = this.durable && packet.layerPatch === true
      this.featurePatch = this.durable && packet.featurePatch === true
      if (!Number.isSafeInteger(packet.revision) || (packet.revision as number) < 0)
        throw new Error('会话版本无效')
      this.revision = packet.revision as number
      if (this.durable) {
        const snapshot = packet.snapshot as MapSessionSnapshot | null
        if (snapshot === undefined) throw new Error('会话快照缺失')
        this.scene.restore(snapshot)
        this.canonical = snapshot
        this.savedView = copyView(this.scene.view())
        this.endpoint?.send({type:'session_hydrated',revision:this.revision})
      }
      this.canUndo = packet.canUndo === true
      this.canRedo = packet.canRedo === true
      this.ready = true
      this.scene.changed()
      return true
    }
    if (packet.type !== 'session_commit_result') return false
    if (!this.pending || packet.id !== this.pending.id) return true
    if (packet.success === true && Number.isSafeInteger(packet.revision) && (packet.revision as number) >= this.revision) {
      this.revision = packet.revision as number
      this.canUndo = packet.canUndo === true
      this.canRedo = packet.canRedo === true
      // A metadata patch is confirmed with the authoritative layer summaries. Fall
      // back to the same pure patch function when talking to a Runtime without them.
      if (packet.syncRequired !== true && this.pending.patch)
        this.reconcileLayers(packet.layers, this.pending.patch)
      if (packet.syncRequired === true) {
        this.ready = false
        if (this.pending.history) this.finish()
        else this.finish(new Error('该修改此前已保存，正在同步最新版本'))
      } else this.finish()
    } else {
      // Runtime follows rejection with its authoritative snapshot. Block any
      // queued edits in the interval (even if events arrive on separate ticks).
      this.ready = false
      this.finish(new Error(typeof packet.error === 'string' ? packet.error : '会话保存失败'))
    }
    this.scene.changed()
    return true
  }

  run<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.enqueue(fn)
  }

  mutate<T>(id: string, fn: () => T | Promise<T>, includeCommandResult = false): Promise<T> {
    return this.enqueue(async generation => {
      const data = await fn()
      if (generation !== this.generation) throw stale()
      await this.persist(id, includeCommandResult ? { data } : undefined)
      return data
    })
  }

  /** Optimistic local execution plus a metadata-only commit. Falls back to the
   * full snapshot when the Runtime did not advertise layerPatch. */
  mutateLayerMetadata<T>(id: string, patch: LayerMetadataPatch, fn: () => T | Promise<T>, includeCommandResult = false): Promise<T> {
    return this.enqueue(async generation => {
      const data = await fn()
      if (generation !== this.generation) throw stale()
      await this.persistLayerPatch(id, patch, includeCommandResult ? { data } : undefined)
      return data
    })
  }

  /** Optimistic local execution plus a content-only patch. `featurePatch` derives
   * the same edit from the tool result; `undefined` keeps the full snapshot path
   * for edits a patch cannot express. Falls back to the full snapshot when the
   * Runtime did not advertise featurePatch. */
  mutateFeaturePatch<T>(id: string, fn: () => T | Promise<T>,
    featurePatch: (data: T) => FeaturePatch | undefined | Promise<FeaturePatch | undefined>,
    includeCommandResult = false): Promise<T> {
    return this.enqueue(async generation => {
      const data = await fn()
      if (generation !== this.generation) throw stale()
      let patch: FeaturePatch | undefined
      try { patch = await featurePatch(data) }
      catch (error) { this.rollback(generation); throw error }
      if (patch) await this.persistFeaturePatch(id, patch, includeCommandResult ? { data } : undefined)
      else await this.persist(id, includeCommandResult ? { data } : undefined)
      return data
    })
  }

  private enqueue<T>(fn: (generation: number) => T | Promise<T>): Promise<T> {
    const gen = this.generation
    if (!this.ready) return Promise.reject(stale())
    const next = this.queue.then(async () => {
      if (!this.ready || gen !== this.generation) throw stale()
      this.busy = true
      this.scene.changed()
      try { return await fn(gen) }
      finally { if (gen === this.generation) { this.busy = false; this.scene.changed() } }
    })
    this.queue = next.catch(() => {})
    return next
  }

  private sendAndWait(packet: Packet, patch?: LayerMetadataPatch) {
    if (!this.endpoint || !this.ready || this.pending) throw stale()
    const endpoint = this.endpoint
    return new Promise<void>((resolve, reject) => {
      this.pending = {id:packet.id as string,history:packet.type==='session_history',
        ...(patch ? {patch} : {}),resolve,reject,timer:setTimeout(() => {
        // Ambiguous commit. Do not retry the write; reconnect and read the canonical revision.
        this.ready = false
        this.finish(new Error('未收到保存确认，正在重新同步'))
        endpoint.close()
      }, 12_000)}
      try { endpoint.send(packet) } catch (error) {
        this.ready = false
        this.finish(error instanceof Error ? error : stale())
        endpoint.close()
      }
    })
  }

  // Discard an optimistic edit by restoring the last committed document.
  private rollback(generation: number) {
    if (generation !== this.generation) return
    this.scene.restore(this.canonical)
    this.savedView = copyView(this.scene.view())
  }

  // Local edits and MCP mutations share the same optimistic save and rollback.
  private async persist(id: string, commandResult?: { data?: unknown }) {
    if (!this.durable) return
    const gen = this.generation
    try {
      const snapshot = this.scene.snapshot()
      await this.sendAndWait({type:'session_commit',id,baseRevision:this.revision,snapshot,
        ...(commandResult ? {commandResult} : {})})
      if (gen !== this.generation) throw stale()
      this.canonical = snapshot
      this.savedView = snapshot.view
    } catch (error) {
      this.rollback(gen)
      throw error
    }
  }

  // Camera-only commits omit layers entirely; the Runtime keeps the committed
  // layer document and history untouched and updates only view_json + revision.
  private async persistView(id: string) {
    if (!this.durable) return
    const gen = this.generation
    const view = copyView(this.scene.view())
    try {
      await this.sendAndWait({type:'session_view_commit',id,baseRevision:this.revision,view})
      if (gen !== this.generation) throw stale()
      this.canonical = this.canonical ? {...this.canonical, view} : {version:1, view, layers:[]}
      this.savedView = view
    } catch (error) {
      this.rollback(gen)
      throw error
    }
  }

  // A patch never commits the camera. The Runtime returns only layer metadata,
  // which is merged onto the already-hydrated feature documents.
  private reconcileLayers(summaries: unknown, patch: LayerMetadataPatch) {
    if (!this.canonical) return
    if (Array.isArray(summaries) && summaries.length === this.canonical.layers.length) {
      const byId = new Map(this.canonical.layers.map(layer => [layer.id, layer]))
      const seen = new Set<string>()
      const layers: MapSessionSnapshot['layers'] = []
      for (const value of summaries) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) break
        const row = value as Partial<MapLayerMetadata>
        const doc = typeof row.id === 'string' ? byId.get(row.id) : undefined
        if (!doc || seen.has(doc.id) || typeof row.name !== 'string' || typeof row.visible !== 'boolean') break
        seen.add(doc.id)
        const next: MapSessionSnapshot['layers'][number] = {
          ...doc, name: row.name, visible: row.visible, style: { ...doc.style },
        }
        if (typeof row.opacity === 'number') next.opacity = row.opacity
        else delete next.opacity
        if (row.fieldStyle === null || row.fieldStyle === undefined) delete next.style.fieldStyle
        else next.style.fieldStyle = row.fieldStyle
        layers.push(next)
      }
      if (layers.length === this.canonical.layers.length) {
        this.canonical = { ...this.canonical, layers }
        return
      }
    }
    this.canonical = { ...this.canonical, layers: applyLayerMetadataPatch(this.canonical.layers, patch) }
  }

  private async persistLayerPatch(id: string, patch: LayerMetadataPatch, commandResult?: { data?: unknown }) {
    if (!this.durable) return
    // Older Runtimes never advertise the capability; keep the legacy document.
    if (!this.layerPatch) return this.persist(id, commandResult)
    const gen = this.generation
    try {
      await this.sendAndWait({type:'session_layer_patch',id,baseRevision:this.revision,patch,
        ...(commandResult ? {commandResult} : {})}, patch)
      if (gen !== this.generation) throw stale()
    } catch (error) {
      this.rollback(gen)
      throw error
    }
  }

  // A content patch never commits the camera either. The canonical document
  // receives the same pure patch the Runtime applied, so a later failed commit
  // still rolls back to the last committed content.
  private async persistFeaturePatch(id: string, patch: FeaturePatch, commandResult?: { data?: unknown }) {
    if (!this.durable) return
    // Older Runtimes never advertise the capability; keep the legacy document.
    if (!this.featurePatch) return this.persist(id, commandResult)
    const gen = this.generation
    try {
      await this.sendAndWait({type:'session_feature_patch',id,baseRevision:this.revision,patch,
        ...(commandResult ? {commandResult} : {})})
      if (gen !== this.generation) throw stale()
      this.canonical = this.withFeaturePatch(this.canonical, patch)
    } catch (error) {
      this.rollback(gen)
      throw error
    }
  }

  // The Runtime already accepted this patch, so a local replay failure must not
  // turn a committed edit into a reported failure. The next sync repairs it.
  private withFeaturePatch(snapshot: MapSessionSnapshot | null, patch: FeaturePatch): MapSessionSnapshot | null {
    if (!snapshot) return snapshot
    try { return {...snapshot, layers: applyFeaturePatch(snapshot.layers, patch)} }
    catch { return snapshot }
  }

  async saveGesture() {
    if (!this.ready || !this.durable || !this.savedView || sameView(this.scene.view(),this.savedView)) return
    await this.run(async () => {
      // Recheck after any preceding MCP mutation or edit captured the same view.
      if (!this.savedView || !sameView(this.scene.view(),this.savedView))
        await (this.viewCommit ? this.persistView(localId()) : this.persist(localId()))
    })
  }

  history(direction: 'undo' | 'redo') {
    return this.run(async () => {
      const gen = this.generation
      await this.sendAndWait({type:'session_history',id:localId(),baseRevision:this.revision,direction})
      // Updated geometry comes via session_sync, not via an optimistic local undo.
      if (gen === this.generation) this.ready = false
    })
  }
}
