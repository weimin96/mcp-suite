import { describe, expect, it } from 'vitest'

import { MapSessionManager, MapSessionVersionConflictError, MapSessionCapacityError, MAX_SELECTION_POLYGON_POINTS } from './map-session.js'

describe('MapSessionManager', () => {
  it('persists and checkpoints layer drag order without adding duplicate layers', () => {
    const sessions = new MapSessionManager()
    const sessionId = 'reordered-layer-session'
    for (const id of ['a', 'b', 'c']) {
      sessions.registerVisualizationLayer(sessionId, 'registered-' + id, { assetId: 'asset-' + id },
        { id, name: id.toUpperCase(), dataRefId: 'asset-' + id, visible: true })
    }
    expect(sessions.get(sessionId)!.layers.map(layer => layer.id)).toEqual(['a', 'b', 'c'])
    sessions.applyBrowserEvent(sessionId, {
      eventId: 'drag-event-1', type: 'layer.orderChanged',
      payload: { layerIds: ['c', 'a', 'b'] },
    })
    expect(sessions.get(sessionId)!.layers.map(layer => layer.id)).toEqual(['c', 'a', 'b'])
    const checkpoint = sessions.createSceneCheckpoint(sessionId, { runId: 'layer-reorder-checkpoint' })
    expect(checkpoint.state.layers.map(layer => layer.id)).toEqual(['c', 'a', 'b'])
    expect(() => sessions.applyBrowserEvent(sessionId, {
      eventId: 'invalid-drag', type: 'layer.orderChanged',
      payload: { layerIds: ['a', 'a'] },
    })).toThrow()
    expect(sessions.get(sessionId)!.layers.map(layer => layer.id)).toEqual(['c', 'a', 'b'])
  })

  it('versions replayable point, line and 3D model intents with stable IDs and merged updates', () => {
    const sessions = new MapSessionManager()
    const sid = 'entity-intent-session'
    const marker = { entityId: 'point001', layerId: 'marker_point001', action: 'addMarker' as const,
      createParams: { longitude: 114, latitude: 22, label: 'A' } }
    const model = { entityId: 'glb001', layerId: 'model_glb001', action: 'addModel' as const,
      createParams: { longitude: 114.1, latitude: 22.1, height: 100, url: '/models/test.glb', scale: 2 } }
    sessions.recordSceneEntityCreated(sid, marker)
    sessions.recordSceneEntityCreated(sid, model)
    sessions.recordSceneEntityUpdated(sid, 'glb001', { position: { longitude: 114.2, latitude: 22.3 } })
    const v1 = sessions.createSceneCheckpoint(sid, { runId: 'entities-turn-one' })
    expect(v1.state.entities).toEqual([marker, {
      ...model, updateParams: { position: { longitude: 114.2, latitude: 22.3 } },
    }])
    const revisionBefore = sessions.get(sid)!.revision
    sessions.recordSceneEntityUpdated(sid, 'glb001', { scale: 3, color: '#ff00ff' })
    expect(sessions.get(sid)!.revision).toBe(revisionBefore + 1)
    sessions.recordSceneEntityRemoved(sid, 'point001')
    const v2 = sessions.createSceneCheckpoint(sid, { runId: 'entities-turn-two' })
    expect(v2.state.entities).toHaveLength(1)
    expect(v2.state.entities![0]!.updateParams).toEqual({
      position: { longitude: 114.2, latitude: 22.3 }, scale: 3, color: '#ff00ff',
    })
    expect(sessions.getSceneCheckpoint(sid, v1.id)).toEqual(v1)
    sessions.forkSceneCheckpoint(sid, v1.id, sessions.get(sid)!.revision,
      sessions.sceneFingerprint(sid)!)
    expect(sessions.get(sid)!.entities).toEqual(v1.state.entities)
    expect(sessions.get(sid)!.layers.map(layer => layer.id)).toEqual([
      'marker_point001', 'model_glb001',
    ])
    expect(sessions.getSceneCheckpoint(sid, v2.id)).toEqual(v2)
  })

  it('checkpoints edited vertices once, without changing older versions or other sessions', () => {
    const sessions = new MapSessionManager()
    const intent = { entityId: 'route', layerId: 'polyline_route', action: 'addPolyline' as const,
      createParams: { coordinates: [[1,1],[2,2]], width: 5, label: 'A' } }
    for (const sid of ['map-one', 'map-two']) sessions.recordSceneEntityCreated(sid, intent)
    sessions.recordSceneEntityUpdated('map-one', 'route', { position: { longitude: 0, latitude: 0 }, show: false })
    const old = sessions.createSceneCheckpoint('map-one', { runId: 'before-edit' })
    const coordinates = [[10,10],[11,12],[14,12]]
    sessions.recordSceneEntityUpdated('map-one', 'route', { coordinates })
    const edited = sessions.createSceneCheckpoint('map-one', { runId: 'after-edit' })
    expect(edited.state.entities![0]).toEqual({ ...intent, createParams: { ...intent.createParams, coordinates }, updateParams: { show: false } })
    const customAnchor = { longitude: 14, latitude: 12 }
    sessions.recordSceneEntityUpdated('map-one', 'route', { coordinates, position: customAnchor })
    expect(sessions.get('map-one')!.entities![0]!.updateParams).toEqual({ show: false, position: customAnchor })
    expect(sessions.get('map-two')!.entities![0]).toEqual(intent)
    sessions.forkSceneCheckpoint('map-one', old.id, sessions.get('map-one')!.revision, sessions.sceneFingerprint('map-one')!)
    expect(sessions.get('map-one')!.entities).toEqual(old.state.entities)
    expect(sessions.getSceneCheckpoint('map-one', edited.id)!.state.entities![0]!.createParams.coordinates).toEqual(coordinates)
  })

  it('purges an entity intent when its managed layer is removed or all layers cleared', () => {
    const sid = 'entity-intent-cleanup'
    const sessions = new MapSessionManager()
    sessions.recordSceneEntityCreated(sid, {
      entityId: 'point001', layerId: 'marker_point001', action: 'addMarker',
      createParams: { longitude: 114, latitude: 22 },
    })
    sessions.applyBrowserEvent(sid, {
      eventId: 'entity-layer-removed', type: 'layer.removed', payload: { layerId: 'marker_point001' },
    })
    expect(sessions.get(sid)!.entities).toEqual([])
    sessions.recordSceneEntityCreated(sid, {
      entityId: 'model001', layerId: 'model_model001', action: 'addModel',
      createParams: { longitude: 114, latitude: 22, url: 'https://example.test/house.glb' },
    })
    sessions.applyBrowserEvent(sid, {
      eventId: 'layers-cleared', type: 'layers.cleared', payload: {},
    })
    expect(sessions.get(sid)!.entities).toEqual([])
    expect(sessions.get(sid)!.layers).toEqual([])
  })

  it('captures immutable scene versions, deduplicates completed run IDs and forks without erasing descendants', () => {
    const sessions = new MapSessionManager({ checkpointLimit: 4, now: () => 10000 })
    sessions.registerVisualizationLayer('chat-1', 'initial', { assetId: 'asset-a' }, {
      id: 'drawing-main', name: 'Building A', dataRefId: 'asset-a', visible: true,
    })
    const v1 = sessions.createSceneCheckpoint('chat-1', {
      runId: 'run-1', messageId: 'message-1', label: '建模初稿',
    })
    expect(v1.state.layers[0]?.dataRefId).toBe('asset-a')
    expect(sessions.createSceneCheckpoint('chat-1', { runId: 'run-1', label: 'ignore' })).toEqual(v1)
    expect(sessions.listSceneCheckpoints('chat-1')).toHaveLength(1)

    sessions.registerVisualizationLayer('chat-1', 'next', { assetId: 'asset-b' }, {
      id: 'drawing-main', name: 'Building B', dataRefId: 'asset-b', visible: false,
    })
    const v2 = sessions.createSceneCheckpoint('chat-1', { runId: 'run-2' })
    expect(v2.parentId).toBe(v1.id)
    expect(v1.state.layers[0]?.dataRefId).toBe('asset-a')
    expect(sessions.getSceneCheckpoint('chat-1', v1.id)).toEqual(v1)
    const revision = sessions.get('chat-1')!.revision
    expect(() => sessions.forkSceneCheckpoint('chat-1', v1.id, revision - 1)).toThrow(MapSessionVersionConflictError)
    expect(sessions.get('chat-1')?.layers[0]?.dataRefId).toBe('asset-b')
    const fork = sessions.forkSceneCheckpoint('chat-1', v1.id, revision)
    expect(fork.parentId).toBe(v1.id)
    expect(fork.sourceRevision).toBe(revision + 1)
    expect(sessions.get('chat-1')?.layers[0]).toMatchObject({ name: 'Building A', dataRefId: 'asset-a' })
    expect(sessions.getSceneCheckpoint('chat-1', v2.id)).toEqual(v2)
    expect(sessions.listSceneCheckpoints('chat-1')).toHaveLength(3)
    expect(sessions.isSceneCheckpointAssetReferenced('chat-1', 'asset-b')).toBe(true)
    const v4 = sessions.createSceneCheckpoint('chat-1', { runId: 'run-4' })
    expect(v4.parentId).toBe(fork.id)
    expect(() => sessions.createSceneCheckpoint('chat-1', { runId: 'run-5' })).toThrow(MapSessionCapacityError)
    expect(sessions.listSceneCheckpoints('chat-1')).toHaveLength(4)
  })

  it('detects scene mutations that do not advance MapSession revision', () => {
    const sessions = new MapSessionManager()
    sessions.upsertLayer('chat-scene-hash', { id: 'one', visible: true })
    const checkpoint = sessions.createSceneCheckpoint('chat-scene-hash')
    const before = sessions.get('chat-scene-hash')!
    const fingerprint = sessions.sceneFingerprint('chat-scene-hash')!
    sessions.upsertLayer('chat-scene-hash', { id: 'one', visible: false })
    expect(sessions.get('chat-scene-hash')?.revision).toBe(before.revision)
    expect(sessions.sceneFingerprint('chat-scene-hash')).not.toBe(fingerprint)
    expect(() => sessions.forkSceneCheckpoint('chat-scene-hash', checkpoint.id,
      before.revision, fingerprint)).toThrow(MapSessionVersionConflictError)
  })

  it('retains checkpointed sessions past the default idle TTL, but eventually expires them', () => {
    let now = 1000
    const sessions = new MapSessionManager({ now: () => now, ttlMs: 100, historyTtlMs: 1000 })
    sessions.getOrCreate('transient-session')
    sessions.getOrCreate('versioned-session')
    sessions.createSceneCheckpoint('versioned-session', { runId: 'turn-1' })
    now += 120
    expect(sessions.cleanupExpired()).toBe(1)
    expect(sessions.get('transient-session')).toBeUndefined()
    expect(sessions.listSceneCheckpoints('versioned-session')).toHaveLength(1)
    now += 901
    expect(sessions.cleanupExpired()).toBe(1)
    expect(sessions.get('versioned-session')).toBeUndefined()
  })

  it('keeps version records isolated between sessions', () => {
    const sessions = new MapSessionManager()
    const a = sessions.createSceneCheckpoint('chat-a', { runId: 'shared-run' })
    expect(sessions.getSceneCheckpoint('chat-b', a.id)).toBeUndefined()
    expect(sessions.listSceneCheckpoints('chat-b')).toEqual([])
    const b = sessions.createSceneCheckpoint('chat-b', { runId: 'shared-run' })
    expect(b.id).not.toBe(a.id)
  })

  it('tracks browser connection state without changing the map revision', () => {
    let now = 1_000
    const sessions = new MapSessionManager({ now: () => now })

    sessions.setConnected('thread-a', true)
    expect(sessions.get('thread-a')).toMatchObject({
      sessionId: 'thread-a',
      connected: true,
      revision: 0,
    })

    now = 2_000
    sessions.setConnected('thread-a', false)
    expect(sessions.get('thread-a')).toMatchObject({
      connected: false,
      revision: 0,
      updatedAt: new Date(now).toISOString(),
    })
  })

  it('stores a geometry selection and advances the revision once', () => {
    const sessions = new MapSessionManager({ now: () => 10_000 })

    const result = sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-event-1',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-1',
        kind: 'polygon',
        polygon: [[113, 22], [114, 22], [114, 23]],
      },
    })

    expect(result.revision).toBe(1)
    expect(result.selection).toEqual({
      id: 'selection-1',
      kind: 'polygon',
      polygon: [[113, 22], [114, 22], [114, 23]],
      revision: 1,
      updatedAt: new Date(10_000).toISOString(),
    })
    expect(result.recentEvents).toHaveLength(1)
    expect(result.recentEvents[0]).toMatchObject({
      eventId: 'selection-event-1',
      type: 'selection.changed',
      revision: 1,
    })
  })

  it('rejects an invalid selection event instead of storing ambiguous geometry', () => {
    const sessions = new MapSessionManager()

    expect(() => sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-event-invalid',
      type: 'selection.changed',
      payload: { kind: 'bbox' },
    })).toThrow('Invalid selection.changed event')

    expect(sessions.get('thread-a')?.revision).toBe(0)
    expect(sessions.get('thread-a')?.selection).toBeUndefined()
  })

  it('binds a note to the selection and map revision that existed before the note', () => {
    const sessions = new MapSessionManager({ now: () => 20_000 })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-event-2',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-2',
        kind: 'bbox',
        bbox: [113, 22, 114, 23],
      },
    })

    const result = sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-event-1',
      type: 'note.submitted',
      payload: { text: '重点看看这一块' },
    })

    expect(result.revision).toBe(2)
    expect(result.notes).toEqual([{
      id: 'note-event-1',
      text: '重点看看这一块',
      selectionId: 'selection-2',
      mapRevision: 1,
      createdAt: new Date(20_000).toISOString(),
      source: 'user',
    }])
  })

  it('binds an uploaded-asset note to its asset and loaded layer without requiring a selection', () => {
    const sessions = new MapSessionManager({ now: () => 20_500 })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-uploaded-1',
      type: 'asset.uploaded',
      payload: {
        assetId: 'asset-1',
        name: 'roads.zip',
        format: 'shapefile',
      },
    })

    const result = sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-note-1',
      type: 'note.submitted',
      payload: {
        text: '统计这个 SHP 与库里规划范围的重叠情况',
        assetId: 'asset-1',
        layerId: 'asset-layer:asset-1',
        anchor: [114.05, 22.55],
      },
    })

    expect(result.notes).toContainEqual(expect.objectContaining({
      id: 'asset-note-1',
      text: '统计这个 SHP 与库里规划范围的重叠情况',
      assetId: 'asset-1',
      layerId: 'asset-layer:asset-1',
      anchor: [114.05, 22.55],
    }))
    expect(result.notes[0]).not.toHaveProperty('selectionId')
  })

  it('rejects notes beyond the bounded context size', () => {
    const sessions = new MapSessionManager()
    expect(() => sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-too-large',
      type: 'note.submitted',
      payload: { text: 'x'.repeat(4001) },
    })).toThrow('Invalid note.submitted event')
  })

  it('keeps note references stable after the current selection changes', () => {
    const sessions = new MapSessionManager({ now: () => 21_000 })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-before-note',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-a',
        kind: 'bbox',
        bbox: [113.9, 22.4, 114.2, 22.7],
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-stable-event',
      type: 'note.submitted',
      payload: { noteId: 'note-stable', text: '这里重点看一下' },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-after-note',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-b',
        kind: 'bbox',
        bbox: [114.3, 22.5, 114.5, 22.8],
      },
    })

    expect(sessions.get('thread-a')).toMatchObject({
      revision: 3,
      selection: { id: 'selection-b' },
      notes: [{
        id: 'note-stable',
        text: '这里重点看一下',
        selectionId: 'selection-a',
        mapRevision: 1,
      }],
    })
  })

  it('updates an existing note in place and keeps its original marker order', () => {
    const sessions = new MapSessionManager({ now: () => 22_000 })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-event',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-a',
        kind: 'bbox',
        bbox: [113.9, 22.4, 114.2, 22.7],
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-create',
      type: 'note.submitted',
      payload: {
        noteId: 'note-stable',
        text: '原始备注',
        selectionId: 'selection-a',
        anchor: [114.05, 22.55],
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-edit',
      type: 'note.submitted',
      payload: {
        noteId: 'note-stable',
        text: '修改后的备注',
        selectionId: 'selection-a',
        anchor: [114.05, 22.55],
      },
    })

    expect(sessions.get('thread-a')?.notes).toHaveLength(1)
    expect(sessions.get('thread-a')?.notes[0]).toMatchObject({
      id: 'note-stable',
      text: '修改后的备注',
      selectionId: 'selection-a',
      anchor: [114.05, 22.55],
    })
  })

  it('deletes a persisted note by stable id', () => {
    const sessions = new MapSessionManager({ now: () => 23_000 })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-event',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-a',
        kind: 'bbox',
        bbox: [113.9, 22.4, 114.2, 22.7],
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-create',
      type: 'note.submitted',
      payload: {
        noteId: 'note-delete-me',
        text: '待删除备注',
        selectionId: 'selection-a',
        anchor: [114.05, 22.55],
      },
    })

    const result = sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-delete',
      type: 'note.deleted',
      payload: { noteId: 'note-delete-me' },
    })

    expect(result.notes).toEqual([])
    expect(result.recentEvents.at(-1)?.type).toBe('note.deleted')
  })

  it('keeps only the newest notes once the bounded note window is full', () => {
    const sessions = new MapSessionManager({ noteLimit: 2 })

    for (let index = 0; index < 3; index++) {
      sessions.applyBrowserEvent('thread-a', {
        eventId: `note-${index}`,
        type: 'note.submitted',
        payload: { text: `note ${index}` },
      })
    }

    expect(sessions.get('thread-a')?.notes.map(note => note.text)).toEqual([
      'note 1',
      'note 2',
    ])
  })

  it('rejects polygon selections beyond the contract vertex limit', () => {
    const sessions = new MapSessionManager()
    const polygon = Array.from(
      { length: MAX_SELECTION_POLYGON_POINTS + 1 },
      (_, index) => [index / 1000, index / 1000] as [number, number],
    )

    expect(() => sessions.applyBrowserEvent('thread-a', {
      eventId: 'oversized-polygon',
      type: 'selection.changed',
      payload: { kind: 'polygon', polygon },
    })).toThrow('Invalid selection.changed event')
  })

  it('deduplicates browser events at the authoritative session commit boundary', () => {
    const sessions = new MapSessionManager()
    const event = {
      eventId: 'same-event',
      type: 'note.submitted' as const,
      payload: { noteId: 'note-1', text: 'Original text' },
    }
    const first = sessions.applyBrowserEvent('thread-a', event)
    expect(sessions.hasAppliedEvent('thread-a', 'same-event')).toBe(true)
    const duplicate = sessions.applyBrowserEvent('thread-a', {
      ...event,
      payload: { noteId: 'note-1', text: 'Conflicting retry payload' },
    })
    expect(duplicate).toEqual(first)
    expect(duplicate.recentEvents).toHaveLength(1)
    expect(duplicate.notes[0]?.text).toBe('Original text')
    expect(sessions.hasAppliedEvent('thread-b', 'same-event')).toBe(false)
  })

  it('retains a bounded dedupe window independently of the shortened display event history', () => {
    const sessions = new MapSessionManager({ recentEventLimit: 2 })
    for (let i = 0; i < 258; i++) {
      sessions.applyBrowserEvent('thread-a', {
        eventId: `event-${i}`,
        type: 'selection.cleared',
        payload: {},
      })
    }
    const state = sessions.get('thread-a')!
    expect(state.recentEvents).toHaveLength(2)
    expect(state.appliedEventIds).toHaveLength(256)
    expect(sessions.hasAppliedEvent('thread-a', 'event-1')).toBe(false)
    expect(sessions.hasAppliedEvent('thread-a', 'event-2')).toBe(true)
    const revision = state.revision
    sessions.applyBrowserEvent('thread-a', { eventId: 'event-2', type: 'selection.cleared', payload: {} })
    expect(sessions.get('thread-a')?.revision).toBe(revision)
  })

  it('keeps the recent event queue bounded', () => {
    const sessions = new MapSessionManager({ recentEventLimit: 2 })

    for (const eventId of ['event-1', 'event-2', 'event-3']) {
      sessions.applyBrowserEvent('thread-a', {
        eventId,
        type: 'selection.cleared',
        payload: {},
      })
    }

    expect(sessions.get('thread-a')?.recentEvents.map(event => event.eventId)).toEqual([
      'event-2',
      'event-3',
    ])
  })

  it('bounds recent event history by serialized bytes while retaining the newest event', () => {
    const sessions = new MapSessionManager({
      recentEventLimit: 100,
      recentEventByteLimit: 320,
    })

    for (let index = 0; index < 5; index++) {
      sessions.applyBrowserEvent('thread-a', {
        eventId: `note-${index}`,
        type: 'note.submitted',
        payload: { text: `note-${index}-${'x'.repeat(80)}` },
      })
    }

    const events = sessions.get('thread-a')?.recentEvents ?? []
    expect(events.length).toBeLessThan(5)
    expect(events.at(-1)?.eventId).toBe('note-4')
  })

  it('creates a non-blocking interaction and completes it when the matching selection arrives', () => {
    const sessions = new MapSessionManager({ now: () => 30_000 })
    const requested = sessions.requestInteraction('thread-a', {
      type: 'select-area',
      mode: 'polygon',
      prompt: '请选择项目范围',
    })

    expect(requested.interaction).toMatchObject({
      type: 'select-area',
      mode: 'polygon',
      prompt: '请选择项目范围',
      status: 'pending',
      revision: 1,
    })
    const interactionId = requested.interaction!.interactionId

    const completed = sessions.applyBrowserEvent('thread-a', {
      eventId: 'selection-event-3',
      type: 'selection.changed',
      payload: {
        interactionId,
        kind: 'polygon',
        polygon: [[113, 22], [114, 22], [114, 23]],
      },
    })

    expect(completed.revision).toBe(2)
    expect(completed.interaction).toMatchObject({
      interactionId,
      status: 'completed',
      completedSelectionId: 'selection-event-3',
      revision: 2,
    })
  })

  it('records an explicit failed interaction state when Viewer dispatch fails', () => {
    const sessions = new MapSessionManager({ now: () => 35_000 })
    const requested = sessions.requestInteraction('thread-a', {
      type: 'select-area',
      mode: 'bbox',
    })
    const interactionId = requested.interaction!.interactionId

    const failed = sessions.failInteraction('thread-a', interactionId, 'Viewer disconnected')
    expect(failed.interaction).toMatchObject({
      interactionId,
      status: 'failed',
      error: 'Viewer disconnected',
      revision: 2,
    })
  })

  it('tracks lightweight layer and asset summaries from browser events', () => {
    const sessions = new MapSessionManager()

    sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-event-1',
      type: 'asset.uploaded',
      payload: {
        assetId: 'asset-1',
        name: 'roads.zip',
        format: 'shapefile',
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'layer-event-1',
      type: 'layer.visibilityChanged',
      payload: { layerId: 'roads', visible: false },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'layer-event-2',
      type: 'layer.styleChanged',
      payload: { layerId: 'roads', style: { color: '#ff0000' } },
    })

    expect(sessions.get('thread-a')).toMatchObject({
      assets: [{ assetId: 'asset-1', name: 'roads.zip', format: 'shapefile' }],
      layers: [{ id: 'roads', visible: false, style: { color: '#ff0000' } }],
    })

    sessions.applyBrowserEvent('thread-a', {
      eventId: 'layer-event-3',
      type: 'layer.removed',
      payload: { layerId: 'roads' },
    })
    expect(sessions.get('thread-a')?.layers).toEqual([])

    sessions.removeAsset('thread-a', 'asset-1')
    expect(sessions.get('thread-a')?.assets).toEqual([])
  })

  it('tracks user camera moves and locally loaded asset-backed layers', () => {
    const sessions = new MapSessionManager()
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'view-1',
      type: 'view.changed',
      payload: {
        longitude: 114.1,
        latitude: 22.6,
        height: 1200,
        heading: 10,
        pitch: -35,
        roll: 0,
        sceneMode: '3D',
        bounds: [113.9, 22.4, 114.3, 22.8],
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'layer-added-1',
      type: 'layer.added',
      payload: {
        layerId: 'asset-layer:asset_1',
        name: 'Roads',
        type: 'polygon',
        visible: true,
        color: '#3388ff',
        dataRefId: 'asset_1',
      },
    })

    expect(sessions.get('thread-a')).toMatchObject({
      revision: 2,
      lastView: {
        longitude: 114.1,
        latitude: 22.6,
        height: 1200,
        heading: 10,
        pitch: -35,
        roll: 0,
        sceneMode: '3D',
        bounds: [113.9, 22.4, 114.3, 22.8],
      },
      layers: [{
        id: 'asset-layer:asset_1',
        name: 'Roads',
        dataRefId: 'asset_1',
      }],
    })
  })

  it('tracks exported artifacts as session assets', () => {
    const sessions = new MapSessionManager()
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'export-event-1',
      type: 'export.created',
      payload: {
        assetId: 'asset-export-1',
        name: 'map.png',
        format: 'png',
        mimeType: 'image/png',
        size: 4,
        metadata: { width: 800, height: 600, artifactType: 'view' },
      },
    })

    expect(sessions.get('thread-a')?.assets).toContainEqual(expect.objectContaining({
      assetId: 'asset-export-1',
      format: 'png',
      metadata: expect.objectContaining({ artifactType: 'view' }),
    }))
  })

  it('upserts an asset-backed layer descriptor without replacing other layers', () => {
    const sessions = new MapSessionManager()
    sessions.upsertLayer('thread-a', {
      id: 'existing',
      name: 'Existing',
      visible: true,
    })
    sessions.upsertLayer('thread-a', {
      id: 'asset-layer:asset_1',
      name: 'Roads',
      type: 'polygon',
      visible: true,
      dataRefId: 'asset_1',
    })
    sessions.upsertLayer('thread-a', {
      id: 'asset-layer:asset_1',
      visible: false,
      style: { layerStyle: { color: '#ff0000' } },
    })

    expect(sessions.get('thread-a')?.layers).toEqual([
      { id: 'existing', name: 'Existing', visible: true },
      {
        id: 'asset-layer:asset_1',
        name: 'Roads',
        type: 'polygon',
        visible: false,
        dataRefId: 'asset_1',
        style: { layerStyle: { color: '#ff0000' } },
      },
    ])
  })

  it('atomically registers a recoverable visualization asset and its layer', () => {
    const sessions = new MapSessionManager({ assetLimit: 2, layerLimit: 1, now: () => 1000 })
    const registered = sessions.registerVisualizationLayer('thread-a', 'asset-created', {
      assetId: 'asset-1', name: 'heatmap.geojson', format: 'geojson',
    }, {
      id: 'heatmap', dataRefId: 'asset-1',
      loadOptions: { restoreAction: 'addHeatmap', restoreParams: { id: 'heatmap' } },
    })
    expect(registered).toMatchObject({
      revision: 1,
      assets: [{ assetId: 'asset-1' }],
      layers: [{ id: 'heatmap', dataRefId: 'asset-1' }],
      recentEvents: [{ eventId: 'asset-created', type: 'asset.uploaded', revision: 1 }],
    })

    expect(() => sessions.registerVisualizationLayer('thread-a', 'asset-rejected', {
      assetId: 'asset-2', name: 'another.geojson',
    }, {
      id: 'second-heatmap', dataRefId: 'asset-2',
    })).toThrow('Map layer summary limit exceeded (1)')
    expect(sessions.get('thread-a')).toEqual(registered)
  })

  it('atomically swaps a drawing asset at capacity while retaining concurrent style edits', () => {
    const sessions = new MapSessionManager({ assetLimit: 1, layerLimit: 1, now: () => 2000 })
    sessions.registerVisualizationLayer('thread-a', 'drawing-init', { assetId: 'asset-a' }, {
      id: 'drawing-1', name: 'Line', color: '#112233', dataRefId: 'asset-a',
      loadOptions: { style: { color: '#112233' } },
    })
    sessions.upsertLayer('thread-a', {
      id: 'drawing-1', style: { layerStyle: { color: '#ff0000' } }, visible: false,
    })
    const before = sessions.get('thread-a')!
    const next = sessions.replaceDrawingLayerAsset('thread-a', 'drawing-1', 'asset-a', {
      assetId: 'asset-b', format: 'geojson',
    }, 'replace-id-0001')
    expect(next.revision).toBe(before.revision + 1)
    expect(next.assets).toEqual([{ assetId: 'asset-b', format: 'geojson' }])
    expect(next.layers).toEqual([expect.objectContaining({
      id: 'drawing-1', name: 'Line', color: '#112233', visible: false, dataRefId: 'asset-b',
      style: { layerStyle: { color: '#ff0000' } },
      lastGeometryEdit: { requestId: 'replace-id-0001', fromAssetId: 'asset-a' },
    })])
    expect(() => sessions.replaceDrawingLayerAsset('thread-a', 'drawing-1', 'asset-a', {
      assetId: 'asset-c',
    }, 'replace-id-0002')).toThrow(MapSessionVersionConflictError)
    expect(sessions.get('thread-a')).toEqual(next)
  })

  it('migrates drawing-bound notes and preserves assets pinned by unrelated notes', () => {
    const sessions = new MapSessionManager({ assetLimit: 3 })
    sessions.registerVisualizationLayer('thread-a', 'drawing-created', { assetId: 'asset-a' }, {
      id: 'drawing-1', dataRefId: 'asset-a',
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-linked', type: 'note.submitted',
      payload: { noteId: 'note-linked', text: '随线移动', assetId: 'asset-a', layerId: 'drawing-1' },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'note-archive', type: 'note.submitted',
      payload: { noteId: 'note-archive', text: '旧资源快照', assetId: 'asset-a' },
    })
    const replaced = sessions.replaceDrawingLayerAsset('thread-a', 'drawing-1', 'asset-a', {
      assetId: 'asset-b', format: 'geojson',
    }, 'replace-id-0003')
    expect(replaced.notes.find(note => note.id === 'note-linked')?.assetId).toBe('asset-b')
    expect(replaced.notes.find(note => note.id === 'note-archive')?.assetId).toBe('asset-a')
    expect(replaced.assets.map(asset => asset.assetId)).toEqual(['asset-a', 'asset-b'])
  })

  it('does not discard a source asset still referenced by another layer', () => {
    const sessions = new MapSessionManager({ assetLimit: 3 })
    sessions.registerVisualizationLayer('thread-a', 'drawing-init', { assetId: 'asset-a' }, {
      id: 'drawing-1', dataRefId: 'asset-a',
    })
    sessions.upsertLayer('thread-a', { id: 'drawing-alias', dataRefId: 'asset-a' })
    const result = sessions.replaceDrawingLayerAsset('thread-a', 'drawing-1', 'asset-a', {
      assetId: 'asset-b',
    }, 'replace-id-0001')
    expect(result.assets.map(asset => asset.assetId)).toEqual(['asset-a', 'asset-b'])
    expect(result.layers.find(layer => layer.id === 'drawing-alias')?.dataRefId).toBe('asset-a')
  })

  it('does not register visualization layer when the asset summary capacity is exhausted', () => {
    const sessions = new MapSessionManager({ assetLimit: 1, layerLimit: 2 })
    sessions.registerVisualizationLayer('thread-a', 'asset-created', {
      assetId: 'asset-1',
    }, { id: 'one', dataRefId: 'asset-1' })
    const before = sessions.get('thread-a')
    expect(() => sessions.registerVisualizationLayer('thread-a', 'asset-rejected', {
      assetId: 'asset-2',
    }, { id: 'two', dataRefId: 'asset-2' })).toThrow('Map asset summary limit exceeded (1)')
    expect(sessions.get('thread-a')).toEqual(before)
  })

  it('bounds asset and layer summaries independently from the backing asset store', () => {
    const sessions = new MapSessionManager({ assetLimit: 1, layerLimit: 1 })

    sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-1',
      type: 'asset.uploaded',
      payload: { assetId: 'asset-1', name: 'one.zip', format: 'shapefile' },
    })
    expect(() => sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-2',
      type: 'asset.uploaded',
      payload: { assetId: 'asset-2', name: 'two.zip', format: 'shapefile' },
    })).toThrow('Map asset summary limit exceeded (1)')
    expect(sessions.get('thread-a')?.revision).toBe(1)

    sessions.upsertLayer('thread-a', { id: 'layer-1', visible: true })
    expect(() => sessions.applyBrowserEvent('thread-a', {
      eventId: 'layer-2-event',
      type: 'layer.added',
      payload: { layerId: 'layer-2', visible: true },
    })).toThrow('Map layer summary limit exceeded (1)')
    expect(sessions.get('thread-a')?.revision).toBe(1)
    expect(() => sessions.upsertLayer('thread-a', { id: 'layer-2', visible: true }))
      .toThrow('Map layer summary limit exceeded (1)')
    expect(() => sessions.reconcileObservedLayers('thread-a', [
      { id: 'layer-1' },
      { id: 'layer-2' },
    ], 1)).toThrow('Map layer summary limit exceeded (1)')
  })

  it('preserves server-owned layers when the Viewer reports an empty or older snapshot', () => {
    const sessions = new MapSessionManager()
    sessions.upsertLayer('thread-a', {
      id: 'staged',
      dataRefId: 'asset_1',
      visible: false,
      style: { layerStyle: { color: '#ff0000' } },
    })
    const revision = sessions.get('thread-a')!.revision
    sessions.reconcileObservedLayers('thread-a', [], revision)
    expect(sessions.get('thread-a')?.layers).toEqual([{
      id: 'staged',
      dataRefId: 'asset_1',
      visible: false,
      style: { layerStyle: { color: '#ff0000' } },
    }])
    sessions.reconcileObservedLayers('thread-a', [
      { id: 'staged', name: 'Viewer name', visible: true },
      { id: 'new-browser-layer', visible: true },
    ], revision)
    expect(sessions.get('thread-a')?.layers).toEqual([
      {
        id: 'staged',
        name: 'Viewer name',
        dataRefId: 'asset_1',
        visible: false,
        style: { layerStyle: { color: '#ff0000' } },
      },
      { id: 'new-browser-layer', visible: true },
    ])
  })

  it('rejects stale browser readbacks after a committed event advances the revision', () => {
    const sessions = new MapSessionManager()
    sessions.upsertLayer('thread-a', { id: 'to-delete', visible: true })
    const revision = sessions.get('thread-a')!.revision
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'layer-deleted',
      type: 'layer.removed',
      payload: { layerId: 'to-delete' },
    })
    sessions.reconcileObservedLayers('thread-a', [{ id: 'to-delete', visible: true }], revision)
    expect(sessions.get('thread-a')?.layers).toEqual([])
    expect(sessions.get('thread-a')?.revision).toBe(revision + 1)

    const view = { longitude: 114, latitude: 22, height: 1000, heading: 0, pitch: -45, roll: 0 }
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'new-camera',
      type: 'view.changed',
      payload: view,
    })
    sessions.updateView('thread-a', { ...view, longitude: 0 }, revision)
    expect(sessions.get('thread-a')?.lastView?.longitude).toBe(114)
  })

  it('allows updates to existing bounded asset and layer summaries', () => {
    const sessions = new MapSessionManager({ assetLimit: 1, layerLimit: 1 })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-1',
      type: 'asset.uploaded',
      payload: { assetId: 'asset-1', name: 'one.zip', format: 'shapefile' },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-1-update',
      type: 'export.created',
      payload: { assetId: 'asset-1', name: 'one.geojson', format: 'geojson' },
    })
    sessions.upsertLayer('thread-a', { id: 'layer-1', visible: true })
    sessions.upsertLayer('thread-a', { id: 'layer-1', visible: false })

    expect(sessions.get('thread-a')).toMatchObject({
      assets: [{ assetId: 'asset-1', name: 'one.geojson', format: 'geojson' }],
      layers: [{ id: 'layer-1', visible: false }],
    })
  })

  it('bounds known sessions while allowing an existing session to continue', () => {
    const sessions = new MapSessionManager({ maxSessions: 1 })
    sessions.getOrCreate('thread-a')

    expect(sessions.canAccept('thread-a')).toBe(true)
    expect(sessions.canAccept('thread-b')).toBe(false)
    expect(() => sessions.getOrCreate('thread-b'))
      .toThrow('Map session capacity reached (1)')
    expect(() => sessions.updateView('thread-a', {
      longitude: 114,
      latitude: 22,
      height: 1_000,
      heading: 0,
      pitch: -45,
      roll: 0,
    })).not.toThrow()
  })

  it('reclaims expired sessions before rejecting a new session at capacity', () => {
    let now = 0
    const sessions = new MapSessionManager({
      maxSessions: 1,
      ttlMs: 1_000,
      now: () => now,
    })
    sessions.setConnected('thread-a', false)

    now = 2_000
    expect(sessions.canAccept('thread-b')).toBe(true)
    expect(sessions.get('thread-a')).toBeUndefined()
    expect(sessions.getOrCreate('thread-b').sessionId).toBe('thread-b')
  })

  it('merges partial layer style updates and resolves conflicts by runtime revision order', () => {
    const sessions = new MapSessionManager({ now: () => 1_000 })

    sessions.applyBrowserEvent('thread-a', {
      eventId: 'style-1',
      type: 'layer.styleChanged',
      payload: {
        layerId: 'roads',
        style: { layerStyle: { color: '#ff0000', opacity: 0.7 } },
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'style-2',
      type: 'layer.styleChanged',
      payload: {
        layerId: 'roads',
        style: { layerStyle: { opacity: 0.4 } },
      },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'visibility-1',
      type: 'layer.visibilityChanged',
      payload: { layerId: 'roads', visible: true },
    })
    sessions.applyBrowserEvent('thread-a', {
      eventId: 'visibility-2',
      type: 'layer.visibilityChanged',
      payload: { layerId: 'roads', visible: false },
    })

    expect(sessions.get('thread-a')).toMatchObject({
      revision: 4,
      layers: [{
        id: 'roads',
        visible: false,
        style: {
          layerStyle: {
            color: '#ff0000',
            opacity: 0.4,
          },
        },
      }],
    })
  })

  it('expires only disconnected sessions and supports explicit clearing', () => {
    let now = 0
    const sessions = new MapSessionManager({
      ttlMs: 1_000,
      now: () => now,
    })
    sessions.setConnected('connected', true)
    sessions.setConnected('disconnected', false)

    now = 2_000
    expect(sessions.cleanupExpired()).toBe(1)
    expect(sessions.get('disconnected')).toBeUndefined()
    expect(sessions.get('connected')).toBeDefined()

    expect(sessions.clear('connected')).toBe(true)
    expect(sessions.get('connected')).toBeUndefined()
    expect(sessions.clear('connected')).toBe(false)
  })

  it('keeps a session retryable when lifecycle resource cleanup fails', () => {
    let now = 0
    let shouldFail = true
    const cleaned: string[] = []
    const failures: string[] = []
    const sessions = new MapSessionManager({
      ttlMs: 1_000,
      now: () => now,
      onSessionDeleted(sessionId) {
        if (shouldFail) throw new Error('disk cleanup failed')
        cleaned.push(sessionId)
      },
      onSessionDeleteError(sessionId, error) {
        failures.push(`${sessionId}:${error instanceof Error ? error.message : String(error)}`)
      },
    })
    sessions.setConnected('thread-a', false)

    now = 2_000
    expect(sessions.cleanupExpired()).toBe(0)
    expect(sessions.get('thread-a')).toBeDefined()
    expect(failures).toEqual(['thread-a:disk cleanup failed'])

    shouldFail = false
    expect(sessions.cleanupExpired()).toBe(1)
    expect(cleaned).toEqual(['thread-a'])
    expect(sessions.get('thread-a')).toBeUndefined()
  })

  it('continues cleaning other expired sessions when one resource cleanup fails', () => {
    let now = 0
    const failures: string[] = []
    const sessions = new MapSessionManager({
      ttlMs: 1_000,
      now: () => now,
      onSessionDeleted(sessionId) {
        if (sessionId === 'broken') throw new Error('cannot remove asset directory')
      },
      onSessionDeleteError(sessionId) {
        failures.push(sessionId)
      },
    })
    sessions.setConnected('broken', false)
    sessions.setConnected('healthy', false)

    now = 2_000
    expect(sessions.cleanupExpired()).toBe(1)
    expect(sessions.get('broken')).toBeDefined()
    expect(sessions.get('healthy')).toBeUndefined()
    expect(failures).toEqual(['broken'])
  })

  it('does not clear explicit session state before lifecycle cleanup succeeds', () => {
    let shouldFail = true
    const sessions = new MapSessionManager({
      onSessionDeleted() {
        if (shouldFail) throw new Error('asset cleanup failed')
      },
    })
    sessions.getOrCreate('thread-a')

    expect(() => sessions.clear('thread-a')).toThrow('asset cleanup failed')
    expect(sessions.get('thread-a')).toBeDefined()

    shouldFail = false
    expect(sessions.clear('thread-a')).toBe(true)
    expect(sessions.get('thread-a')).toBeUndefined()
  })
})
