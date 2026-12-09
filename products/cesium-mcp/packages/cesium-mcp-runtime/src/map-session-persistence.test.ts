import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { MapSessionManager } from './map-session.js'
import { JsonFileMapSessionPersistence } from './map-session-persistence.js'

const temporaryDirectories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cesium-map-session-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('JsonFileMapSessionPersistence', () => {
  it('restores map context across manager instances while forcing disconnected state', async () => {
    const directory = tempDir()
    const first = new MapSessionManager({
      now: () => 10_000,
      persistence: new JsonFileMapSessionPersistence(directory),
    })

    first.setConnected('thread-a', true)
    first.applyBrowserEvent('thread-a', {
      eventId: 'selection-1',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-1',
        kind: 'bbox',
        bbox: [113, 22, 114, 23],
      },
    })
    first.applyBrowserEvent('thread-a', {
      eventId: 'note-1',
      type: 'note.submitted',
      payload: { text: '恢复后继续分析这里' },
    })
    first.applyBrowserEvent('thread-a', {
      eventId: 'asset-1',
      type: 'asset.uploaded',
      payload: { assetId: 'asset_1', name: 'roads.zip', format: 'shapefile' },
    })
    first.applyBrowserEvent('thread-a', {
      eventId: 'style-1',
      type: 'layer.styleChanged',
      payload: { layerId: 'roads', style: { layerStyle: { color: '#ff0000' } } },
    })
    first.updateView('thread-a', {
      longitude: 114,
      latitude: 22.5,
      height: 2_000,
      heading: 0,
      pitch: -45,
      roll: 0,
    })
    await first.flushPersistence()

    const second = new MapSessionManager({
      now: () => 20_000,
      persistence: new JsonFileMapSessionPersistence(directory),
    })

    expect(second.get('thread-a')).toMatchObject({
      sessionId: 'thread-a',
      connected: false,
      revision: 4,
      selection: { id: 'selection-1', bbox: [113, 22, 114, 23] },
      notes: [{ text: '恢复后继续分析这里', selectionId: 'selection-1' }],
      assets: [{ assetId: 'asset_1', name: 'roads.zip' }],
      layers: [{ id: 'roads', style: { layerStyle: { color: '#ff0000' } } }],
      lastView: { longitude: 114, latitude: 22.5, height: 2_000 },
    })
  })

  it('rejects a repeated browser event after process restart while accepting a new event', async () => {
    const directory = tempDir()
    const first = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
    })
    first.applyBrowserEvent('thread-a', {
      eventId: 'stable-event',
      type: 'note.submitted',
      payload: { noteId: 'n1', text: 'One' },
    })
    await first.flushPersistence()

    const second = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
    })
    const initial = second.get('thread-a')!
    expect(second.hasAppliedEvent('thread-a', 'stable-event')).toBe(true)
    second.applyBrowserEvent('thread-a', {
      eventId: 'stable-event',
      type: 'note.submitted',
      payload: { noteId: 'n1', text: 'Duplicate' },
    })
    expect(second.get('thread-a')).toEqual(initial)
    second.applyBrowserEvent('thread-a', {
      eventId: 'new-event',
      type: 'note.submitted',
      payload: { noteId: 'n2', text: 'Two' },
    })
    expect(second.get('thread-a')?.revision).toBe(initial.revision + 1)
    expect(second.get('thread-a')?.notes.map(note => note.text)).toEqual(['One', 'Two'])
  })

  it('migrates a legacy snapshot without appliedEventIds using retained event history', async () => {
    const directory = tempDir()
    const first = new MapSessionManager({ persistence: new JsonFileMapSessionPersistence(directory) })
    first.applyBrowserEvent('thread-a', {
      eventId: 'legacy-id',
      type: 'selection.cleared',
      payload: {},
    })
    await first.flushPersistence()
    const file = join(directory, `${createHash('sha256').update('thread-a').digest('hex')}.json`)
    const legacy = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    delete legacy.appliedEventIds
    writeFileSync(file, JSON.stringify(legacy))

    const next = new MapSessionManager({ persistence: new JsonFileMapSessionPersistence(directory) })
    expect(next.hasAppliedEvent('thread-a', 'legacy-id')).toBe(true)
    const before = next.get('thread-a')!
    next.applyBrowserEvent('thread-a', {
      eventId: 'legacy-id',
      type: 'selection.cleared',
      payload: {},
    })
    expect(next.get('thread-a')).toEqual(before)
    next.applyBrowserEvent('thread-a', {
      eventId: 'new-id',
      type: 'selection.cleared',
      payload: {},
    })
    expect(next.get('thread-a')?.appliedEventIds).toEqual(['legacy-id', 'new-id'])
  })

  it('trims legacy persisted asset and layer summaries to current limits on restore', async () => {
    const directory = tempDir()
    const first = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
      assetLimit: 4,
      layerLimit: 4,
    })
    first.applyBrowserEvent('thread-a', {
      eventId: 'asset-1',
      type: 'asset.uploaded',
      payload: { assetId: 'asset-1', name: 'one.zip', format: 'shapefile' },
    })
    first.applyBrowserEvent('thread-a', {
      eventId: 'asset-2',
      type: 'asset.uploaded',
      payload: { assetId: 'asset-2', name: 'two.zip', format: 'shapefile' },
    })
    first.upsertLayer('thread-a', { id: 'layer-1', visible: true })
    first.upsertLayer('thread-a', { id: 'layer-2', visible: false })
    await first.flushPersistence()

    const second = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
      assetLimit: 1,
      layerLimit: 1,
    })
    expect(second.get('thread-a')).toMatchObject({
      assets: [{ assetId: 'asset-2' }],
      layers: [{ id: 'layer-2' }],
    })
    await second.flushPersistence()

    const third = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
      assetLimit: 1,
      layerLimit: 1,
    })
    expect(third.get('thread-a')).toMatchObject({
      assets: [{ assetId: 'asset-2' }],
      layers: [{ id: 'layer-2' }],
    })
  })

  it('restores only the newest persisted sessions when the configured session limit is lower', async () => {
    const directory = tempDir()
    let now = 1_000
    const first = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
      maxSessions: 4,
      now: () => now,
    })
    first.getOrCreate('thread-old')
    now = 2_000
    first.getOrCreate('thread-new')
    await first.flushPersistence()

    const second = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
      maxSessions: 1,
      now: () => 3_000,
    })
    expect(second.get('thread-old')).toBeUndefined()
    expect(second.get('thread-new')?.sessionId).toBe('thread-new')
    expect(second.stats().known).toBe(1)
    await second.flushPersistence()

    const third = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
      maxSessions: 4,
      now: () => 4_000,
    })
    expect(third.get('thread-old')).toBeUndefined()
    expect(third.get('thread-new')?.sessionId).toBe('thread-new')
    expect(third.stats().known).toBe(1)
  })

  it('marks a pending interaction failed after restart instead of leaving a ghost request', async () => {
    const directory = tempDir()
    const first = new MapSessionManager({
      now: () => 1_000,
      persistence: new JsonFileMapSessionPersistence(directory),
    })
    const requested = first.requestInteraction('thread-a', {
      type: 'select-area',
      mode: 'polygon',
    })
    await first.flushPersistence()

    const second = new MapSessionManager({
      now: () => 2_000,
      persistence: new JsonFileMapSessionPersistence(directory),
    })
    expect(second.get('thread-a')).toMatchObject({
      revision: requested.revision + 1,
      interaction: {
        interactionId: requested.interaction?.interactionId,
        status: 'failed',
        error: 'Runtime restarted before interaction completed',
        completedAt: new Date(2_000).toISOString(),
      },
    })
    await second.flushPersistence()
  })

  it('deletes persisted snapshots and invokes lifecycle cleanup for expired sessions', async () => {
    const directory = tempDir()
    let now = 0
    const onSessionDeleted = vi.fn()
    const sessions = new MapSessionManager({
      now: () => now,
      ttlMs: 1_000,
      persistence: new JsonFileMapSessionPersistence(directory),
      onSessionDeleted,
    })
    sessions.getOrCreate('thread-a')
    sessions.setConnected('thread-a', false)
    await sessions.flushPersistence()

    now = 2_000
    expect(sessions.cleanupExpired()).toBe(1)
    expect(onSessionDeleted).toHaveBeenCalledWith('thread-a')
    await sessions.flushPersistence()

    const restored = new MapSessionManager({
      persistence: new JsonFileMapSessionPersistence(directory),
    })
    expect(restored.get('thread-a')).toBeUndefined()
  })

  it('ignores malformed and filename-mismatched snapshots', () => {
    const directory = tempDir()
    writeFileSync(join(directory, 'broken.json'), '{not json')
    writeFileSync(join(directory, 'mismatch.json'), JSON.stringify({
      sessionId: 'thread-a',
      revision: 0,
      connected: false,
      notes: [],
      assets: [],
      layers: [],
      recentEvents: [],
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    }))

    const persistence = new JsonFileMapSessionPersistence(directory)
    expect(persistence.loadAll()).toEqual([])
  })

  it('writes persisted snapshots atomically with connected=false', async () => {
    const directory = tempDir()
    const persistence = new JsonFileMapSessionPersistence(directory)
    const sessions = new MapSessionManager({ persistence, now: () => 123 })
    sessions.setConnected('thread-a', true)
    await sessions.flushPersistence()

    const files = persistence.files()
    expect(files).toHaveLength(1)
    const saved = JSON.parse(readFileSync(files[0]!, 'utf8')) as { connected?: boolean }
    expect(saved.connected).toBe(false)
  })

  it('coalesces rapid saves and persists only the latest state after an explicit flush', async () => {
    const directory = tempDir()
    const persistence = new JsonFileMapSessionPersistence(directory, { debounceMs: 1_000 })
    const sessions = new MapSessionManager({ persistence, now: () => 123 })

    sessions.updateView('thread-a', {
      longitude: 114,
      latitude: 22,
      height: 1_000,
      heading: 0,
      pitch: -45,
      roll: 0,
    })
    sessions.updateView('thread-a', {
      longitude: 121.5,
      latitude: 31.2,
      height: 2_000,
      heading: 10,
      pitch: -50,
      roll: 0,
    })

    expect(persistence.files()).toEqual([])
    await sessions.flushPersistence()
    expect(persistence.files()).toHaveLength(1)
    const saved = JSON.parse(readFileSync(persistence.files()[0]!, 'utf8')) as {
      lastView?: { longitude?: number }
    }
    expect(saved.lastView?.longitude).toBe(121.5)
  })

  it('requeues a failed snapshot batch so a later flush can recover without another state change', async () => {
    const directory = tempDir()
    const persistence = new JsonFileMapSessionPersistence(directory, { debounceMs: 1_000 })
    const sessions = new MapSessionManager({ persistence, now: () => 123 })
    const snapshotPath = join(
      directory,
      `${createHash('sha256').update('thread-a').digest('hex')}.json`,
    )
    mkdirSync(snapshotPath)

    sessions.updateView('thread-a', {
      longitude: 121.5,
      latitude: 31.2,
      height: 2_000,
      heading: 10,
      pitch: -50,
      roll: 0,
    })
    await expect(sessions.flushPersistence()).rejects.toThrow()

    rmSync(snapshotPath, { recursive: true, force: true })
    await sessions.flushPersistence()

    const saved = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      lastView?: { longitude?: number }
    }
    expect(saved.lastView?.longitude).toBe(121.5)
  })

  it('automatically retries a retained failed batch without another save or manual flush', async () => {
    const directory = tempDir()
    const persistence = new JsonFileMapSessionPersistence(directory, {
      debounceMs: 1_000,
      retryMs: 20,
    })
    const sessions = new MapSessionManager({ persistence, now: () => 123 })
    const snapshotPath = join(
      directory,
      `${createHash('sha256').update('thread-a').digest('hex')}.json`,
    )
    mkdirSync(snapshotPath)

    sessions.updateView('thread-a', {
      longitude: 118.5,
      latitude: 32.1,
      height: 3_000,
      heading: 0,
      pitch: -45,
      roll: 0,
    })
    await expect(sessions.flushPersistence()).rejects.toThrow()
    rmSync(snapshotPath, { recursive: true, force: true })

    const deadline = Date.now() + 500
    while (!existsSync(snapshotPath) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const saved = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      lastView?: { longitude?: number }
    }
    expect(saved.lastView?.longitude).toBe(118.5)
  })
})
