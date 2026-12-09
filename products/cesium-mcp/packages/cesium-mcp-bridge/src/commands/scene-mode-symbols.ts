import * as Cesium from 'cesium'

type SymbolKind = 'billboard' | 'point' | 'label'
type HeightReferenceOverride = {
  /** Restore the exact authored property object when leaving 2D. */
  original: Cesium.Property
  replacement: Cesium.ConstantProperty
}
type SymbolOverrides = Partial<Record<SymbolKind, HeightReferenceOverride>>

/**
 * Cesium's clamped billboards/labels can be wrongly positioned or clipped in
 * SCENE2D, even when the same entities are visible in SCENE3D. The map already
 * contains geocentric WGS84 positions, so use those positions directly in 2D
 * (heightReference.NONE), then restore the authored ground-clamping property
 * when returning to 3D.
 *
 * This is strictly a viewer rendering accommodation: no Entity ids, positions,
 * datasource contents, scene checkpoints, GeoJSON, or 3D styles are modified.
 * Subscriptions also cover datasets/entities added while the map is in 2D.
 */
export class SceneModeSymbols {
  private readonly viewer: Cesium.Viewer
  private readonly overrides = new WeakMap<Cesium.Entity, SymbolOverrides>()
  private readonly cleanup: Array<() => void> = []
  private readonly sourceCleanup = new Map<Cesium.DataSource, () => void>()
  private syncing = false
  private disposed = false

  constructor(viewer: Cesium.Viewer) {
    this.viewer = viewer
    this.listen(viewer.scene?.morphComplete, () => this.synchronize())
    this.listen(viewer.entities?.collectionChanged, () => this.synchronize())
    this.listen(viewer.dataSources?.dataSourceAdded, (_collection: unknown, source: Cesium.DataSource) => {
      this.watchSource(source)
      this.synchronize()
    })
    this.listen(viewer.dataSources?.dataSourceRemoved, (_collection: unknown, source: Cesium.DataSource) => {
      this.sourceCleanup.get(source)?.()
      this.sourceCleanup.delete(source)
    })
    const collection = viewer.dataSources
    for (let i = 0; i < (collection?.length ?? 0); i++) {
      this.watchSource(collection.get(i))
    }
    this.synchronize()
  }

  private listen(event: Cesium.Event | undefined, callback: (...args: any[]) => void): void {
    if (typeof event?.addEventListener !== 'function') return
    const unsubscribe = event.addEventListener(callback)
    if (typeof unsubscribe === 'function') this.cleanup.push(unsubscribe)
  }

  private watchSource(source: Cesium.DataSource): void {
    if (this.sourceCleanup.has(source)) return
    const event = source.entities?.collectionChanged
    if (typeof event?.addEventListener !== 'function') return
    const unsubscribe = event.addEventListener(() => this.synchronize())
    this.sourceCleanup.set(source, unsubscribe)
  }

  private entities(): Cesium.Entity[] {
    const result = [...(this.viewer.entities?.values ?? [])]
    const sources = this.viewer.dataSources
    for (let i = 0; i < (sources?.length ?? 0); i++) {
      result.push(...(sources.get(i).entities?.values ?? []))
    }
    return result
  }

  synchronize(): void {
    if (this.disposed || this.syncing) return
    const mode = this.viewer.scene?.mode
    if (mode !== Cesium.SceneMode.SCENE2D && mode !== Cesium.SceneMode.SCENE3D) return
    this.syncing = true
    let changed = false
    try {
      for (const entity of this.entities()) {
        let state = this.overrides.get(entity)
        for (const kind of ['billboard', 'point', 'label'] as const) {
          const graphic = entity[kind]
          if (!graphic) continue
          const previous = state?.[kind]
          const property = graphic.heightReference
          if (mode === Cesium.SceneMode.SCENE3D) {
            if (previous && property === previous.replacement) {
              graphic.heightReference = previous.original
              changed = true
            }
            if (state) delete state[kind]
            continue
          }
          if (previous && property === previous.replacement) continue
          // Respect explicit user edits made while 2D was active.
          if (state) delete state[kind]
          if (property?.getValue(Cesium.JulianDate.now()) !== Cesium.HeightReference.CLAMP_TO_GROUND) continue
          const replacement = new Cesium.ConstantProperty(Cesium.HeightReference.NONE)
          if (!state) {
            state = {}
            this.overrides.set(entity, state)
          }
          state[kind] = { original: property, replacement }
          graphic.heightReference = replacement
          changed = true
        }
      }
    } finally {
      this.syncing = false
    }
    if (changed) this.viewer.scene.requestRender?.()
  }

  dispose(): void {
    if (this.disposed) return
    // Stop observing mutations before restoring authored properties.
    this.cleanup.splice(0).forEach(unsubscribe => unsubscribe())
    for (const unsubscribe of this.sourceCleanup.values()) unsubscribe()
    this.sourceCleanup.clear()
    for (const entity of this.entities()) {
      const state = this.overrides.get(entity)
      if (!state) continue
      for (const kind of ['billboard', 'point', 'label'] as const) {
        const graphic = entity[kind]
        const previous = state[kind]
        if (graphic && previous && graphic.heightReference === previous.replacement) {
          graphic.heightReference = previous.original
        }
        delete state[kind]
      }
    }
    this.disposed = true
  }
}
