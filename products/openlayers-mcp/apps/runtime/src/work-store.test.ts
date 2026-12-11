import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { SessionStore } from './session-store.js'

const SPACE = '11111111-1111-4111-8111-111111111111'
const OTHER_SPACE = '22222222-2222-4222-8222-222222222222'

const snapshot = (name = '规划范围'): MapSessionSnapshot => ({
  version: 1,
  view: {center: [114.05, 22.54], zoom: 11, rotation: 0},
  layers: [{
    id: 'plan', name, type: 'geojson', visible: true, style: {color: '#2563eb'},
    data: {type: 'FeatureCollection', features: [{
      type: 'Feature', id: 1, properties: {name}, geometry: {type: 'Point', coordinates: [114.05, 22.54]},
    }]},
  }],
})

describe('durable OpenLayers work versions', () => {
  let dir: string, path: string, store: SessionStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ol-work-store-'))
    path = join(dir, 'private', 'sessions.sqlite')
    store = new SessionStore(path)
  })
  afterEach(() => {
    store.close()
    rmSync(dir, {recursive: true, force: true})
  })

  it('saves immutable versions, keeps the old snapshot byte-identical, and survives restart', () => {
    const first = snapshot('第一版')
    store.commit('session-a', 0, 'seed', first)
    const saved = store.saveWork({spaceId: SPACE, sessionId: 'session-a', title: '厂区规划', source: 'ai'})
    expect(saved.work).toMatchObject({title: '厂区规划', spaceId: SPACE, sourceSessionId: 'session-a', headRevision: 1})
    expect(saved.version).toMatchObject({revision: 1, source: 'ai'})
    expect(saved.version.digest).toMatch(/^[0-9a-f]{64}$/)

    // Caller mutation after save must not rewrite the stored version.
    first.layers[0]!.name = '调用方后来改名'
    expect(store.readWorkVersion(saved.work.workId, 1)?.snapshot).toEqual(snapshot('第一版'))

    const second = snapshot('第二版')
    store.commit('session-a', 1, 'edit', second)
    const saved2 = store.saveWork({spaceId: SPACE, sessionId: 'session-a', workId: saved.work.workId, source: 'manual'})
    expect(saved2.work.headRevision).toBe(2)
    expect(saved2.version).toMatchObject({revision: 2, source: 'manual', parentRevision: 1})

    store.close()
    store = new SessionStore(path)
    const detail = store.getWork(saved.work.workId, SPACE)
    expect(detail?.work).toMatchObject({title: '厂区规划', headRevision: 2})
    expect(detail?.versions.map(version => version.revision)).toEqual([1, 2])
    expect(store.readWorkVersion(saved.work.workId, 1)?.snapshot).toEqual(snapshot('第一版'))
    expect(store.readWorkVersion(saved.work.workId, 2)?.snapshot).toEqual(snapshot('第二版'))
    expect(store.readWorkVersion(saved.work.workId, 2, OTHER_SPACE)).toBeNull()
    expect(store.listWorks(OTHER_SPACE)).toEqual([])
    expect(store.listWorks(SPACE)[0]?.work.workId).toBe(saved.work.workId)

    // The additive tables must not claim a new database version.
    const raw = new DatabaseSync(path, {readOnly: true})
    try {
      expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('ol_work','ol_work_version') ORDER BY name")
        .all().map(row => row.name)
      expect(tables).toEqual(['ol_work', 'ol_work_version'])
    } finally { raw.close() }
  })

  it('opens a fresh durable session from an exact version without mutating it', () => {
    store.commit('source', 0, 'seed', snapshot('可继续版本'))
    const saved = store.saveWork({spaceId: SPACE, sessionId: 'source', title: '继续编辑', source: 'ai'})
    const opened = store.openWork(saved.work.workId, 1, SPACE)
    expect(opened.sessionId).toMatch(/^work-[0-9a-f-]{36}$/)
    expect(opened.sessionRevision).toBe(1)
    expect(store.load(opened.sessionId).snapshot).toEqual(snapshot('可继续版本'))

    const edited = snapshot('继续后的编辑')
    store.commit(opened.sessionId, 1, 'continue', edited)
    expect(store.load(opened.sessionId).snapshot).toEqual(edited)
    expect(store.readWorkVersion(saved.work.workId, 1)?.snapshot).toEqual(snapshot('可继续版本'))
    expect(store.getWork(saved.work.workId, SPACE)?.work.headRevision).toBe(1)

    const openedLatest = store.openWork(saved.work.workId, undefined, SPACE)
    expect(store.load(openedLatest.sessionId).snapshot).toEqual(snapshot('可继续版本'))
  })

  it('forks one version into a new work while leaving the source unchanged', () => {
    store.commit('source', 0, 'seed', snapshot('源版本'))
    const saved = store.saveWork({spaceId: SPACE, sessionId: 'source', title: '源作品', source: 'manual'})
    const fork = store.forkWork({spaceId: SPACE, workId: saved.work.workId, revision: 1, title: '派生作品'})
    expect(fork.work.workId).not.toBe(saved.work.workId)
    expect(fork.work.headRevision).toBe(1)
    expect(store.readWorkVersion(fork.work.workId, 1)?.snapshot).toEqual(snapshot('源版本'))
    expect(store.getWork(saved.work.workId, SPACE)?.versions.map(version => version.revision)).toEqual([1])
  })

  it('rejects empty, mistitled and cross-space saves without writing partial versions', () => {
    expect(() => store.saveWork({spaceId: SPACE, sessionId: 'empty', title: '空会话', source: 'ai'}))
      .toThrow(expect.objectContaining({code: 'NO_SNAPSHOT'}))
    store.commit('session', 0, 'seed', snapshot())
    expect(() => store.saveWork({spaceId: SPACE, sessionId: 'session', source: 'ai'}))
      .toThrow(expect.objectContaining({code: 'WORK_INVALID'}))
    const saved = store.saveWork({spaceId: SPACE, sessionId: 'session', title: '作品', source: 'ai'})
    expect(() => store.saveWork({spaceId: OTHER_SPACE, sessionId: 'session', workId: saved.work.workId, source: 'ai'}))
      .toThrow(expect.objectContaining({code: 'WORK_NOT_FOUND'}))
    expect(store.getWork(saved.work.workId, SPACE)?.versions).toHaveLength(1)
    expect(store.listWorks(OTHER_SPACE)).toEqual([])
  })
})
