import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { MapAsset, MapAssetSnapshot, MapAssetStore } from './asset-store.js'
import type { MapAssetSummary, MapSessionState } from './map-session.js'

const UUID_PATTERN = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const REVISION_PATTERN = /^[1-9]\d*$/

export class WorkStoreError extends Error {
  readonly status: 400 | 401 | 404 | 409 | 410 | 503

  constructor(status: 400 | 401 | 404 | 409 | 410 | 503, message: string) {
    super(message)
    this.name = 'WorkStoreError'
    this.status = status
  }
}

export interface WorkMetadata {
  formatVersion: 1
  workId: string
  product: 'cesium'
  spaceId: string
  title: string
  headRevision: number
  createdAt: string
  updatedAt: string
}

export interface WorkVersionMetadata {
  formatVersion: 1
  workId: string
  revision: number
  /** Stable product-owned pointer to the immutable copy; never a live session ID. */
  snapshotRef: string
  /** Lowercase SHA-256 of the immutable snapshot manifest bytes. */
  snapshotDigest: string
  createdAt: string
  source: 'ai' | 'manual'
  parentRevision?: number
  /** Internal index used by the Viewer share panel. Not part of the share contract. */
  sourceSessionId: string
  stateRevision: number
}

export interface WorkSnapshotAsset {
  asset: MapAsset
  sourceSha256: string
  geoJsonSha256?: string
  storageBytes: number
}

export interface WorkSnapshotManifest {
  formatVersion: 1
  state: MapSessionState
  assets: WorkSnapshotAsset[]
}

export interface WorkVersionSummary extends WorkVersionMetadata {
  layerCount: number
  noteCount: number
  assetCount: number
}

export interface WorkSummary extends WorkMetadata {
  versions: WorkVersionSummary[]
}

export interface WorkVersionDetail {
  work: WorkMetadata
  version: WorkVersionMetadata
  snapshot: WorkSnapshotManifest
}

export interface SaveWorkInput {
  spaceId: string
  sessionId: string
  state: MapSessionState
  workId?: string
  title?: string
  source: 'ai' | 'manual'
}

export interface SaveWorkResult {
  work: WorkMetadata
  version: WorkVersionMetadata
  created: boolean
}

export interface WorkStoreOptions {
  directory: string
  assetStore: MapAssetStore
  now?: () => number
}

function invalid(message: string, status: 400 | 404 | 409 | 410 | 503 = 400): never {
  throw new WorkStoreError(status, message)
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) invalid(`Invalid ${field}`)
  return value.toLowerCase()
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function atomicWriteBytes(path: string, bytes: Uint8Array): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, bytes)
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

function atomicWriteJson(path: string, value: unknown): void {
  atomicWriteBytes(path, Buffer.from(JSON.stringify(value, null, 2), 'utf8'))
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    invalid(`作品文件不可读：${reason}`, 503)
  }
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`Invalid ${field}`, 503)
  return value as Record<string, unknown>
}

function positiveRevision(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid(`Invalid ${field}`, 503)
  return value
}

function parseMetadata(value: unknown): WorkMetadata {
  const raw = asRecord(value, 'work metadata')
  const workId = requireUuid(raw.workId, 'workId')
  const spaceId = requireUuid(raw.spaceId, 'spaceId')
  if (raw.formatVersion !== 1 || raw.product !== 'cesium') invalid('Invalid work metadata', 503)
  if (typeof raw.title !== 'string' || raw.title.length < 1 || raw.title.length > 120) invalid('Invalid work title', 503)
  const createdAt = typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : Number.NaN
  const updatedAt = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : Number.NaN
  if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt)) invalid('Invalid work timestamps', 503)
  return {
    formatVersion: 1,
    workId,
    product: 'cesium',
    spaceId,
    title: raw.title,
    headRevision: positiveRevision(raw.headRevision, 'headRevision'),
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: new Date(updatedAt).toISOString(),
  }
}

function parseVersion(value: unknown): WorkVersionMetadata {
  const raw = asRecord(value, 'work version')
  const workId = requireUuid(raw.workId, 'workId')
  const revision = positiveRevision(raw.revision, 'revision')
  if (raw.formatVersion !== 1) invalid('Invalid work version', 503)
  if (typeof raw.snapshotRef !== 'string' || typeof raw.snapshotDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(raw.snapshotDigest)) invalid('Invalid work snapshot reference', 503)
  if (raw.source !== 'ai' && raw.source !== 'manual') invalid('Invalid work source', 503)
  if (typeof raw.sourceSessionId !== 'string' || raw.sourceSessionId.length < 1) invalid('Invalid source session', 503)
  const parentRevision = raw.parentRevision === undefined ? undefined : positiveRevision(raw.parentRevision, 'parentRevision')
  const createdAt = Date.parse(String(raw.createdAt))
  if (!Number.isFinite(createdAt)) invalid('Invalid work version timestamp', 503)
  return {
    formatVersion: 1,
    workId,
    revision,
    snapshotRef: raw.snapshotRef,
    snapshotDigest: raw.snapshotDigest,
    createdAt: new Date(createdAt).toISOString(),
    source: raw.source,
    ...(parentRevision === undefined ? {} : {parentRevision}),
    sourceSessionId: raw.sourceSessionId,
    stateRevision: typeof raw.stateRevision === 'number' && Number.isSafeInteger(raw.stateRevision) && raw.stateRevision >= 0
      ? raw.stateRevision
      : 0,
  }
}

function parseSnapshot(value: unknown): WorkSnapshotManifest {
  const raw = asRecord(value, 'work snapshot')
  if (raw.formatVersion !== 1) invalid('Invalid work snapshot', 503)
  const state = raw.state as MapSessionState | undefined
  if (!state || typeof state !== 'object' || Array.isArray(state)) invalid('Invalid work snapshot state', 503)
  if (!Array.isArray(raw.assets)) invalid('Invalid work snapshot assets', 503)
  return raw as unknown as WorkSnapshotManifest
}

function normalizeTitle(value: string | undefined, fallback: string): string {
  const title = value?.trim()
  if (!title) return fallback
  if (title.length > 120) invalid('作品标题不能超过 120 个字符')
  return title
}

/** Strip ephemeral session state and history-owned payloads before a Work version becomes immutable. */
function snapshotState(state: MapSessionState): MapSessionState {
  const copy = structuredClone(state)
  copy.connected = false
  copy.recentEvents = []
  delete copy.appliedEventIds
  delete copy.checkpoints
  delete copy.activeParentCheckpointId
  delete copy.interaction
  return copy
}

function referencedAssetIds(state: MapSessionState): string[] {
  const ids = new Set<string>()
  for (const layer of state.layers) if (layer.dataRefId) ids.add(layer.dataRefId)
  for (const note of state.notes) if (note.assetId) ids.add(note.assetId)
  return [...ids].sort()
}

/** Product-owned immutable Work/Version store.
 *
 * Work data lives under `CESIUM_STATE_DIR/works`, independent of the Runtime's
 * normal session TTLs and of any cleanupExpired() pass. Version directories are
 * written once and never updated. Asset bytes are copied out of the live asset
 * store so deleting the source session cannot damage a saved Work.
 */
export class WorkStore {
  private readonly directory: string
  private readonly assetStore: MapAssetStore
  private readonly now: () => number
  private readonly localSpaceFile: string
  private readonly spacesDirectory: string
  private cachedLocalSpaceId?: string

  constructor(options: WorkStoreOptions) {
    if (!options.directory.trim()) throw new Error('Work store directory is required')
    this.directory = options.directory
    this.assetStore = options.assetStore
    this.now = options.now ?? Date.now
    this.localSpaceFile = join(this.directory, 'local-space.json')
    this.spacesDirectory = join(this.directory, 'spaces')
    mkdirSync(this.spacesDirectory, { recursive: true })
  }

  /** Stable per-state-directory Space for standalone (control-plane-less) installs. */
  get localSpaceId(): string {
    if (this.cachedLocalSpaceId) return this.cachedLocalSpaceId
    mkdirSync(this.directory, { recursive: true })
    if (existsSync(this.localSpaceFile)) {
      const raw = asRecord(readJson(this.localSpaceFile), 'local space')
      this.cachedLocalSpaceId = requireUuid(raw.spaceId, 'spaceId')
      return this.cachedLocalSpaceId
    }
    const spaceId = randomUUID()
    try {
      atomicWriteJson(this.localSpaceFile, { formatVersion: 1, spaceId })
    } catch (error) {
      // Another process may have won the first-write race; both files are valid UUIDs.
      if (!existsSync(this.localSpaceFile)) throw error
    }
    const raw = asRecord(readJson(this.localSpaceFile), 'local space')
    this.cachedLocalSpaceId = requireUuid(raw.spaceId, 'spaceId')
    return this.cachedLocalSpaceId
  }

  list(spaceId: string): WorkSummary[] {
    const normalizedSpace = requireUuid(spaceId, 'spaceId')
    const spaceDirectory = join(this.spacesDirectory, normalizedSpace)
    if (!existsSync(spaceDirectory)) return []
    const works: WorkSummary[] = []
    for (const entry of readdirSync(spaceDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue
      const work = this.readWork(join(spaceDirectory, entry.name))
      if (work) works.push(this.withVersions(work))
    }
    return works.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.workId.localeCompare(right.workId))
  }

  get(workId: string, revision?: number, spaceId?: string): WorkVersionDetail {
    const normalizedWorkId = requireUuid(workId, 'workId')
    const located = this.locateWork(normalizedWorkId, spaceId)
    const version = revision === undefined
      ? this.requireVersion(located.directory, located.work, located.work.headRevision)
      : this.requireVersion(located.directory, located.work, positiveRevision(revision, 'revision'))
    return { work: located.work, version, snapshot: this.readSnapshot(located.directory, version) }
  }

  versions(workId: string, spaceId?: string): WorkSummary {
    const normalizedWorkId = requireUuid(workId, 'workId')
    const located = this.locateWork(normalizedWorkId, spaceId)
    return this.withVersions(located.work)
  }

  /** Works that were ever saved from a given live session. Used only by the Viewer share panel. */
  worksForSession(sessionId: string): WorkSummary[] {
    if (!sessionId) return []
    const works: WorkSummary[] = []
    if (!existsSync(this.spacesDirectory)) return works
    for (const spaceEntry of readdirSync(this.spacesDirectory, { withFileTypes: true })) {
      if (!spaceEntry.isDirectory() || !UUID_PATTERN.test(spaceEntry.name)) continue
      const spaceDirectory = join(this.spacesDirectory, spaceEntry.name)
      for (const workEntry of readdirSync(spaceDirectory, { withFileTypes: true })) {
        if (!workEntry.isDirectory() || !UUID_PATTERN.test(workEntry.name)) continue
        const work = this.readWork(join(spaceDirectory, workEntry.name))
        if (!work) continue
        const versions = this.readVersions(join(spaceDirectory, workEntry.name), work)
          .filter(version => version.sourceSessionId === sessionId)
        if (versions.length > 0) works.push({ ...work, versions })
      }
    }
    return works.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.workId.localeCompare(right.workId))
  }

  hasVersionFromSession(workId: string, sessionId: string): boolean {
    return this.worksForSession(sessionId).some(work => work.workId === workId.toLowerCase())
  }

  save(input: SaveWorkInput): SaveWorkResult {
    const spaceId = requireUuid(input.spaceId, 'spaceId')
    if (!input.sessionId) invalid('Invalid source session')
    const existing = input.workId ? this.locateWork(requireUuid(input.workId, 'workId'), spaceId) : undefined
    const now = new Date(this.now()).toISOString()
    const work: WorkMetadata = existing?.work ?? {
      formatVersion: 1,
      workId: randomUUID(),
      product: 'cesium',
      spaceId,
      title: normalizeTitle(input.title, '未命名作品'),
      headRevision: 0,
      createdAt: now,
      updatedAt: now,
    }
    if (existing && input.title !== undefined) work.title = normalizeTitle(input.title, work.title)

    const state = snapshotState(input.state)
    const referenced = referencedAssetIds(state)
    const knownAssets = new Map(state.assets.map(asset => [asset.assetId, asset]))
    const snapshots: MapAssetSnapshot[] = []
    for (const assetId of referenced) {
      const exported = this.exportAsset(input.sessionId, assetId)
      if (!exported) invalid(`作品保存失败：图层引用的资产 ${assetId} 不存在`, 409)
      snapshots.push(exported)
      if (!knownAssets.has(assetId)) knownAssets.set(assetId, exported.asset as unknown as MapAssetSummary)
    }
    state.assets = referenced.map(assetId => structuredClone(knownAssets.get(assetId)!) as unknown as MapAssetSummary)

    const manifestAssets: WorkSnapshotAsset[] = snapshots.map(snapshot => {
      const sourceSha256 = sha256(snapshot.source)
      const geoJsonSha256 = snapshot.geoJsonBytes ? sha256(snapshot.geoJsonBytes) : undefined
      return {
        asset: structuredClone(snapshot.asset),
        sourceSha256,
        ...(geoJsonSha256 ? { geoJsonSha256 } : {}),
        storageBytes: snapshot.storageBytes,
      }
    })
    const manifest: WorkSnapshotManifest = {
      formatVersion: 1,
      state,
      assets: manifestAssets,
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
    const digest = sha256(manifestBytes)

    const workDirectory = join(this.spacesDirectory, spaceId, work.workId)
    const head = this.readVersion(workDirectory, work.headRevision)
    if (head && head.snapshotDigest === digest) {
      if (existing && input.title !== undefined) {
        work.updatedAt = now
        atomicWriteJson(join(workDirectory, 'work.json'), work)
      }
      return { work, version: head, created: false }
    }

    const revision = work.headRevision + 1
    const version: WorkVersionMetadata = {
      formatVersion: 1,
      workId: work.workId,
      revision,
      snapshotRef: this.snapshotRefFor(spaceId, work.workId, revision),
      snapshotDigest: digest,
      createdAt: now,
      source: input.source,
      ...(work.headRevision > 0 ? {parentRevision: work.headRevision} : {}),
      sourceSessionId: input.sessionId,
      stateRevision: input.state.revision,
    }
    const versionDirectory = join(workDirectory, 'versions', String(revision))
    mkdirSync(join(workDirectory, 'versions'), { recursive: true })
    try {
      mkdirSync(versionDirectory, { recursive: false })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') invalid('作品版本已被并发保存，请重新读取后再保存', 409)
      throw error
    }
    try {
      for (let index = 0; index < snapshots.length; index++) {
        const snapshot = snapshots[index]!
        const manifestAsset = manifestAssets[index]!
        const assetDirectory = join(versionDirectory, 'assets', snapshot.asset.assetId)
        mkdirSync(assetDirectory, { recursive: true })
        atomicWriteBytes(join(assetDirectory, 'source.bin'), snapshot.source)
        if (snapshot.geoJsonBytes) atomicWriteBytes(join(assetDirectory, 'data.geojson'), snapshot.geoJsonBytes)
        atomicWriteJson(join(assetDirectory, 'asset.json'), manifestAsset.asset)
      }
      atomicWriteBytes(join(versionDirectory, 'snapshot.json'), manifestBytes)
      atomicWriteJson(join(versionDirectory, 'version.json'), version)
    } catch (error) {
      rmSync(versionDirectory, { recursive: true, force: true })
      throw error
    }

    work.headRevision = revision
    work.updatedAt = now
    mkdirSync(workDirectory, { recursive: true })
    atomicWriteJson(join(workDirectory, 'work.json'), work)
    return { work, version, created: true }
  }

  /** Resolve a share introspection snapshotRef to the immutable Work version and verify its digest. */
  openSnapshot(snapshotRef: string, expectedDigest?: string | null): WorkVersionDetail {
    const match = /^cesium-work\/([a-f\d-]{36})\/([a-f\d-]{36})\/v([1-9]\d*)$/i.exec(snapshotRef)
    if (!match) invalid('无效的作品快照引用', 409)
    const spaceId = requireUuid(match[1]!, 'spaceId')
    const workId = requireUuid(match[2]!, 'workId')
    const revision = positiveRevision(Number(match[3]), 'revision')
    const located = this.locateWork(workId, spaceId)
    const version = this.requireVersion(located.directory, located.work, revision)
    if (version.snapshotRef !== snapshotRef) invalid('作品快照引用不匹配', 409)
    if (expectedDigest !== undefined && expectedDigest !== null && version.snapshotDigest !== expectedDigest.toLowerCase()) {
      invalid('作品快照摘要不匹配', 409)
    }
    return { work: located.work, version, snapshot: this.readSnapshot(located.directory, version) }
  }

  /** Materialize all assets for a Work version into a target live session.
   * Asset IDs are re-issued per opened session so an immutable Work copy can never
   * collide with (or be owned by) the source session that originally produced it. */
  materializeAssets(detail: WorkVersionDetail, targetSessionId: string): Map<string, string> {
    const assetStore = this.assetStore as MapAssetStore & {
      importSnapshot?: (snapshot: MapAssetSnapshot) => void
    }
    if (typeof assetStore.importSnapshot !== 'function') {
      invalid('当前资产存储不支持导入作品快照', 503)
    }
    const versionDirectory = join(this.spacesDirectory, detail.work.spaceId, detail.work.workId, 'versions', String(detail.version.revision))
    const remapped = new Map<string, string>()
    for (const entry of detail.snapshot.assets) {
      const assetDirectory = join(versionDirectory, 'assets', entry.asset.assetId)
      const source = readFileSync(join(assetDirectory, 'source.bin'))
      if (sha256(source) !== entry.sourceSha256) invalid(`作品资产校验失败：${entry.asset.assetId}`, 409)
      let geoJsonBytes: Uint8Array | undefined
      const geoJsonPath = join(assetDirectory, 'data.geojson')
      if (existsSync(geoJsonPath)) {
        geoJsonBytes = readFileSync(geoJsonPath)
        if (entry.geoJsonSha256 && sha256(geoJsonBytes) !== entry.geoJsonSha256) {
          invalid(`作品资产几何校验失败：${entry.asset.assetId}`, 409)
        }
      }
      const assetId = `asset_${randomUUID()}`
      assetStore.importSnapshot({
        asset: { ...structuredClone(entry.asset), assetId, sessionId: targetSessionId },
        source,
        ...(geoJsonBytes ? { geoJsonBytes } : {}),
        storageBytes: entry.storageBytes,
      })
      remapped.set(entry.asset.assetId, assetId)
    }
    return remapped
  }

  /** Read one immutable asset copy for anonymous sharing without importing it into any session. */
  readAsset(detail: WorkVersionDetail, assetId: string): { asset: MapAsset; geoJsonBytes?: Uint8Array } | undefined {
    const entry = detail.snapshot.assets.find(candidate => candidate.asset.assetId === assetId)
    if (!entry) return undefined
    const versionDirectory = join(this.spacesDirectory, detail.work.spaceId, detail.work.workId, 'versions', String(detail.version.revision))
    const assetDirectory = join(versionDirectory, 'assets', entry.asset.assetId)
    const source = readFileSync(join(assetDirectory, 'source.bin'))
    if (sha256(source) !== entry.sourceSha256) invalid(`作品资产校验失败：${entry.asset.assetId}`, 409)
    const geoJsonPath = join(assetDirectory, 'data.geojson')
    let geoJsonBytes: Uint8Array | undefined
    if (existsSync(geoJsonPath)) {
      geoJsonBytes = readFileSync(geoJsonPath)
      if (entry.geoJsonSha256 && sha256(geoJsonBytes) !== entry.geoJsonSha256) {
        invalid(`作品资产几何校验失败：${entry.asset.assetId}`, 409)
      }
    } else if (entry.asset.format === 'geojson') {
      geoJsonBytes = source
    }
    return { asset: structuredClone(entry.asset), ...(geoJsonBytes ? { geoJsonBytes } : {}) }
  }

  private exportAsset(sessionId: string, assetId: string): MapAssetSnapshot | undefined {
    const snapshotter = this.assetStore as MapAssetStore & {
      exportSnapshot?: (sessionId: string, assetId: string) => MapAssetSnapshot | undefined
    }
    if (typeof snapshotter.exportSnapshot === 'function') {
      return snapshotter.exportSnapshot(sessionId, assetId)
    }
    const asset = this.assetStore.get(sessionId, assetId)
    if (!asset) return undefined
    const source = this.assetStore.getSource(sessionId, assetId)
    if (!source) return undefined
    const geoJsonBytes = this.assetStore.getGeoJsonBytes(sessionId, assetId)
    return {
      asset,
      source,
      ...(geoJsonBytes ? { geoJsonBytes } : {}),
      storageBytes: source.byteLength,
    }
  }

  private snapshotRefFor(spaceId: string, workId: string, revision: number): string {
    return `cesium-work/${spaceId}/${workId}/v${revision}`
  }

  private locateWork(workId: string, spaceId?: string): { work: WorkMetadata; directory: string } {
    const normalizedWorkId = requireUuid(workId, 'workId')
    if (spaceId !== undefined) {
      const normalizedSpace = requireUuid(spaceId, 'spaceId')
      const directory = join(this.spacesDirectory, normalizedSpace, normalizedWorkId)
      const work = this.readWork(directory)
      if (!work) invalid('作品不存在', 404)
      return { work, directory }
    }
    if (!existsSync(this.spacesDirectory)) invalid('作品不存在', 404)
    for (const entry of readdirSync(this.spacesDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue
      const directory = join(this.spacesDirectory, entry.name, normalizedWorkId)
      const work = this.readWork(directory)
      if (work) return { work, directory }
    }
    invalid('作品不存在', 404)
  }

  private readWork(workDirectory: string): WorkMetadata | undefined {
    const path = join(workDirectory, 'work.json')
    if (!existsSync(path)) return undefined
    return parseMetadata(readJson(path))
  }

  private readVersion(workDirectory: string, revision: number): WorkVersionMetadata | undefined {
    const path = join(workDirectory, 'versions', String(revision), 'version.json')
    if (!existsSync(path)) return undefined
    return parseVersion(readJson(path))
  }

  private requireVersion(workDirectory: string, work: WorkMetadata, revision: number): WorkVersionMetadata {
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > work.headRevision) {
      invalid('作品版本不存在', 404)
    }
    const version = this.readVersion(workDirectory, revision)
    if (!version) invalid('作品版本不存在', 404)
    return version
  }

  private readVersions(workDirectory: string, work: WorkMetadata): WorkVersionSummary[] {
    const versionsDirectory = join(workDirectory, 'versions')
    if (!existsSync(versionsDirectory)) return []
    const versions: WorkVersionSummary[] = []
    for (const entry of readdirSync(versionsDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !REVISION_PATTERN.test(entry.name)) continue
      const revision = Number(entry.name)
      if (revision > work.headRevision) continue
      const version = this.readVersion(workDirectory, revision)
      if (!version) continue
      const snapshotPath = join(versionsDirectory, entry.name, 'snapshot.json')
      let layerCount = 0
      let noteCount = 0
      let assetCount = 0
      try {
        const snapshot = parseSnapshot(JSON.parse(readFileSync(snapshotPath, 'utf8')) as unknown)
        layerCount = snapshot.state.layers.length
        noteCount = snapshot.state.notes.length
        assetCount = snapshot.assets.length
      } catch {
        // Metadata remains listable even if a historical snapshot is damaged; opening it fails.
      }
      versions.push({ ...version, layerCount, noteCount, assetCount })
    }
    return versions.sort((left, right) => right.revision - left.revision)
  }

  private withVersions(work: WorkMetadata): WorkSummary {
    const directory = join(this.spacesDirectory, work.spaceId, work.workId)
    return { ...work, versions: this.readVersions(directory, work) }
  }

  private readSnapshot(workDirectory: string, version: WorkVersionMetadata): WorkSnapshotManifest {
    const snapshotPath = join(workDirectory, 'versions', String(version.revision), 'snapshot.json')
    const bytes = readFileSync(snapshotPath)
    if (sha256(bytes) !== version.snapshotDigest) invalid('作品快照校验失败', 409)
    return parseSnapshot(JSON.parse(bytes.toString('utf8')) as unknown)
  }
}
