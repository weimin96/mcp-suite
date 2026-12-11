import {installWorkflowTables,useWorkflowTables} from './analysis-workflow-store.js'
import type {AnalysisWorkflowTool} from '@openlayers-mcp/contracts'
import { randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import {
  MAP_BATCH_TOOL, summarizeLayerMetadata, type MapBatchInput, type FeaturePatch, type LayerMetadataPatch, type MapLayerMetadata, type MapSessionSnapshot,
} from '@openlayers-mcp/contracts'
import { bindMutationOperation, canonical, operationIdPattern, sha, type MutationOperation } from './mutation-operation.js'
import {
  applyFeaturePatch, applyLayerMetadataPatch, FeaturePatchError, isValidSessionId, LayerPatchError,
  planMapBatch, parseFeaturePatch, parseLayerMetadataPatch, parseSessionSnapshot, parseSessionView, MAX_SESSION_SNAPSHOT_BYTES,
} from '@openlayers-mcp/core'
import { SessionQueryReader } from './session-query.js'
import {runReview,type ReviewTool} from '../../../packages/local-review/src/ledger.js'

export type SessionStoreCode = 'INVALID_SNAPSHOT' | 'INVALID_COMMIT' | 'INVALID_PATCH' | 'REVISION_CONFLICT' | 'COMMIT_ID_REUSE' | 'NO_HISTORY'
  | 'NO_SNAPSHOT' | 'WORK_NOT_FOUND' | 'WORK_CONFLICT' | 'WORK_INVALID'
export class SessionStoreError extends Error {
  constructor(readonly code: SessionStoreCode, message: string, readonly currentRevision?: number) { super(message) }
}
export interface SessionStatus {revision: number; canUndo: boolean; canRedo: boolean}
export type WorkSource = 'ai' | 'manual'
/** A product-owned named lineage of immutable work versions. */
export interface WorkRecord {
  workId: string
  title: string
  spaceId: string
  sourceSessionId: string
  headRevision: number
  createdAt: string
  updatedAt: string
}
/** Metadata of one immutable version. Snapshot bytes stay in SQLite. */
export interface WorkVersionRecord {
  workId: string
  revision: number
  digest: string
  source: WorkSource
  createdAt: string
  parentRevision?: number
}
export interface WorkVersion extends WorkVersionRecord {snapshot: MapSessionSnapshot}
export interface WorkDetail {work: WorkRecord; versions: WorkVersionRecord[]}
export interface WorkSaveResult {work: WorkRecord; version: WorkVersionRecord}
const WORK_TITLE_MAX = 120
const workUuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
function checkWorkId(value: unknown): string {
  if (typeof value !== 'string' || !workUuidPattern.test(value)) throw new SessionStoreError('WORK_INVALID', 'Invalid work ID')
  return value.toLowerCase()
}
function checkSpaceId(value: unknown): string {
  if (typeof value !== 'string' || !workUuidPattern.test(value)) throw new SessionStoreError('WORK_INVALID', 'Invalid work space ID')
  return value.toLowerCase()
}
function checkWorkTitle(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > WORK_TITLE_MAX || value.trim() !== value)
    throw new SessionStoreError('WORK_INVALID', 'Work title must be 1-' + WORK_TITLE_MAX + ' characters without outer whitespace')
  return value
}
function checkWorkSource(value: unknown): WorkSource {
  if (value !== 'ai' && value !== 'manual') throw new SessionStoreError('WORK_INVALID', 'Invalid work version source')
  return value
}
function workOfRow(row: Row): WorkRecord {
  return {
    workId: String(row.work_id), title: String(row.title), spaceId: String(row.space_id),
    sourceSessionId: String(row.source_sid), headRevision: Number(row.head_revision),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  }
}
function versionOfRow(row: Row): WorkVersionRecord {
  return {
    workId: String(row.work_id), revision: Number(row.revision), digest: String(row.digest),
    source: String(row.source) as WorkSource, createdAt: String(row.created_at),
    ...(row.parent_revision === null || row.parent_revision === undefined ? {} : {parentRevision: Number(row.parent_revision)}),
  }
}
const WORK_COLUMNS = 'work_id,title,space_id,source_sid,head_revision,created_at,updated_at'
const WORK_VERSION_COLUMNS = 'work_id,revision,digest,source,created_at,parent_revision'
type Row = Record<string, SQLOutputValue>
const APP_ID = 0x4f4c4d50 // OLMP, distinct from control-plane/auth data.
const HISTORY_ENTRIES = 20
const HISTORY_BYTES = 32 * 1024 * 1024
const RECENT_COMMITS = 64
const flags = `
  EXISTS(SELECT 1 FROM ol_history h WHERE h.sid=s.sid AND h.direction='undo') can_undo,
  EXISTS(SELECT 1 FROM ol_history h WHERE h.sid=s.sid AND h.direction='redo') can_redo`
function statusOf(row: Row | undefined): SessionStatus {
  return {revision:Number(row?.revision ?? 0), canUndo:row?.can_undo === 1, canRedo:row?.can_redo === 1}
}
function checkSession(id: string) {
  if (typeof id !== 'string' || !isValidSessionId(id)) throw new SessionStoreError('INVALID_COMMIT','Invalid map session ID')
}
function checkMutation(id: string, base: number, commitId: string) {
  checkSession(id)
  if (!Number.isSafeInteger(base) || base < 0 || typeof commitId !== 'string' || !operationIdPattern.test(commitId))
    throw new SessionStoreError('INVALID_COMMIT','Invalid base revision or commit ID')
}
// The prefix is outside the legacy commit ID grammar, including history IDs supplied by clients.
const operationCommitId = (id: string) => '@mcp-operation:' + sha(id)
const MAX_RECEIPT_RESULT_BYTES = 1024 * 1024
// A camera-only commit may open the session before any content exists. Its
// empty layer document is the same value a full empty snapshot would persist.
const EMPTY_LAYERS = '[]'
const EMPTY_LAYERS_HASH = sha(EMPTY_LAYERS)

type MutationReceipt = {
  status: 'committed'; operationId: string; action: string; revision: number; expectedMapRevision: number
  result: unknown
}
function receiptOf(operationId: string, row: Row): MutationReceipt {
  const revision = Number(row.revision)
  return { status: 'committed', operationId, action: String(row.action), revision, expectedMapRevision: revision - 1,
    result: JSON.parse(String(row.result_json)) }
}
function configurePath(path: string) {
  if (!isAbsolute(path)) throw new Error('OpenLayers session store requires an absolute local SQLite file path')
  mkdirSync(dirname(path), {recursive:true,mode:0o700})
  const fd = openSync(path, constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      throw new Error('OpenLayers session store requires a private regular file (mode 0600)')
  } finally { closeSync(fd) }
}

/** One local product database. The broker derives sid AFTER auth; never use an untrusted
 * sid from a snapshot or client message. No control-plane keys, tokens or business logs. */
export class SessionStore {
  private readonly db: DatabaseSync
  private queryReader?: SessionQueryReader
  private closed = false
  constructor(path: string) {
    configurePath(path)
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA busy_timeout=1500; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF')
      this.tx(() => {
        const owner = this.db.prepare('PRAGMA application_id').get()?.application_id
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version
        if (owner === APP_ID && version === 1) return
        if (owner !== 0 || version !== 0 || this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
          throw new Error('Not an OpenLayers session database or unsupported format; refusing to modify it')
        this.db.exec(`
          CREATE TABLE ol_session(
            sid TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>=1),
            view_json TEXT NOT NULL, layers_json TEXT NOT NULL, layers_hash TEXT NOT NULL
          ) STRICT;
          CREATE TABLE ol_commit(
            sid TEXT NOT NULL REFERENCES ol_session(sid), id TEXT NOT NULL,
            fingerprint TEXT NOT NULL, revision INTEGER NOT NULL,
            PRIMARY KEY(sid,id), UNIQUE(sid,revision)
          ) STRICT;
          CREATE TABLE ol_history(
            sid TEXT NOT NULL REFERENCES ol_session(sid), placed INTEGER NOT NULL,
            direction TEXT NOT NULL CHECK(direction IN ('undo','redo')),
            layers_json TEXT NOT NULL, layers_hash TEXT NOT NULL, bytes INTEGER NOT NULL,
            PRIMARY KEY(sid,placed)
          ) STRICT;
          PRAGMA application_id=${APP_ID}; PRAGMA user_version=1;
        `)
      })
      // Additive v1 extension. Legacy Runtimes can still open the database and
      // their commit-window eviction cascades to these receipts as well.
      this.tx(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS ol_mutation_receipt(
          sid TEXT NOT NULL, commit_id TEXT NOT NULL, action TEXT NOT NULL, result_json TEXT NOT NULL,
          PRIMARY KEY(sid,commit_id), FOREIGN KEY(sid,commit_id) REFERENCES ol_commit(sid,id) ON DELETE CASCADE
        ) STRICT;
      `))
      // Prepare real statements to detect damaged or half-installed schemas at startup.
      this.db.prepare('SELECT revision,view_json,layers_json,layers_hash,'+flags+' FROM ol_session s LIMIT 0').all()
      this.db.prepare('SELECT id,fingerprint,revision FROM ol_commit LIMIT 0').all()
      this.db.prepare('SELECT sid,commit_id,action,result_json FROM ol_mutation_receipt LIMIT 0').all()
      this.db.prepare('SELECT placed,direction,layers_json,layers_hash,bytes FROM ol_history LIMIT 0').all()
      // Additive Work/Version tables. They do not change user_version, so a
      // Runtime from before this feature can still open the same database.
      this.tx(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS ol_work(
          work_id TEXT PRIMARY KEY, title TEXT NOT NULL, space_id TEXT NOT NULL, source_sid TEXT NOT NULL,
          head_revision INTEGER NOT NULL CHECK(head_revision>=0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS ol_work_version(
          work_id TEXT NOT NULL REFERENCES ol_work(work_id) ON DELETE CASCADE,
          revision INTEGER NOT NULL CHECK(revision>=1), snapshot_json TEXT NOT NULL, digest TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('ai','manual')), created_at TEXT NOT NULL, parent_revision INTEGER,
          PRIMARY KEY(work_id,revision)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ol_work_space_updated ON ol_work(space_id,updated_at);
      `))
      this.db.prepare('SELECT '+WORK_COLUMNS+' FROM ol_work LIMIT 0').all()
      this.db.prepare('SELECT '+WORK_VERSION_COLUMNS+',snapshot_json FROM ol_work_version LIMIT 0').all()
      if (this.db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('OpenLayers sessions require a local SQLite disk with WAL support')
      this.tx(()=>installWorkflowTables(this.db))
    } catch (e) { this.close(); throw e }
  }
  analysisWorkflow(sid:string,action:AnalysisWorkflowTool,params:unknown){
    checkSession(sid)
    const readOnly=['preview_analysis_workflow','list_analysis_workflows','get_analysis_workflow','get_analysis_run'].includes(action)
    try{return this.tx(()=>useWorkflowTables(this.db,sid,action,params,()=>this.load(sid)),readOnly)}
    catch(e){
      if(e instanceof Error && 'code' in e && String(e.code).startsWith('ERR_SQLITE'))throw new Error('Analysis workflow storage unavailable')
      throw e
    }
  }

  /** Create an empty named work lineage. Saving the first version is a separate
   * operation; an empty work is valid metadata but cannot be shared. */
  createWork(input: {title: string; spaceId: string; sourceSessionId: string}): WorkRecord {
    const title = checkWorkTitle(input.title), spaceId = checkSpaceId(input.spaceId)
    checkSession(input.sourceSessionId)
    return this.tx(() => {
      const now = new Date().toISOString(), workId = randomUUID()
      this.db.prepare('INSERT INTO ol_work(' + WORK_COLUMNS + ') VALUES(?,?,?,?,0,?,?)')
        .run(workId, title, spaceId, input.sourceSessionId, now, now)
      return {workId, title, spaceId, sourceSessionId: input.sourceSessionId, headRevision: 0, createdAt: now, updatedAt: now}
    })
  }

  /** One query plus versions per work; works are small and this keeps the
   * transport response complete enough for both MCP and the Viewer panel. */
  listWorks(spaceId?: string): WorkDetail[] {
    const space = spaceId === undefined ? undefined : checkSpaceId(spaceId)
    const rows = (space === undefined
      ? this.db.prepare('SELECT ' + WORK_COLUMNS + ' FROM ol_work ORDER BY updated_at DESC,work_id').all()
      : this.db.prepare('SELECT ' + WORK_COLUMNS + ' FROM ol_work WHERE space_id=? ORDER BY updated_at DESC,work_id').all(space)) as Row[]
    const versions = this.db.prepare('SELECT ' + WORK_VERSION_COLUMNS + ' FROM ol_work_version WHERE work_id=? ORDER BY revision')
    return rows.map(row => ({
      work: workOfRow(row),
      versions: (versions.all(String(row.work_id)) as Row[]).map(versionOfRow),
    }))
  }

  getWork(workId: string, spaceId?: string): WorkDetail | null {
    const id = checkWorkId(workId)
    const work = this.workRecord(id, spaceId === undefined ? undefined : checkSpaceId(spaceId))
    if (!work) return null
    const versions = this.db.prepare('SELECT ' + WORK_VERSION_COLUMNS + ' FROM ol_work_version WHERE work_id=? ORDER BY revision')
      .all(id) as Row[]
    return {work, versions: versions.map(versionOfRow)}
  }

  private workRecord(workId: string, spaceId?: string): WorkRecord | undefined {
    const row = (spaceId === undefined
      ? this.db.prepare('SELECT ' + WORK_COLUMNS + ' FROM ol_work WHERE work_id=?').get(workId)
      : this.db.prepare('SELECT ' + WORK_COLUMNS + ' FROM ol_work WHERE work_id=? AND space_id=?').get(workId, spaceId)) as Row | undefined
    return row ? workOfRow(row) : undefined
  }

  /** Copy the current committed session snapshot into a new immutable revision.
   * The insert and head update share one transaction; old versions are never
   * touched and a failed insert leaves the work head unchanged. */
  saveWork(input: {
    workId?: string; spaceId: string; sessionId: string; title?: string; source: 'ai' | 'manual'
  }): WorkSaveResult {
    const spaceId = checkSpaceId(input.spaceId)
    checkSession(input.sessionId)
    const source = checkWorkSource(input.source)
    const requestedTitle = input.title === undefined ? undefined : checkWorkTitle(input.title)
    const requestedWorkId = input.workId === undefined ? undefined : checkWorkId(input.workId)
    return this.tx(() => {
      const state = this.load(input.sessionId)
      if (!state.snapshot) throw new SessionStoreError('NO_SNAPSHOT', 'Session has no committed snapshot to save')
      const snapshotJson = canonical(state.snapshot), digest = sha(snapshotJson), now = new Date().toISOString()
      let work: WorkRecord
      if (requestedWorkId === undefined) {
        if (requestedTitle === undefined) throw new SessionStoreError('WORK_INVALID', 'A title is required when creating a work')
        work = {workId: randomUUID(), title: requestedTitle, spaceId, sourceSessionId: input.sessionId,
          headRevision: 0, createdAt: now, updatedAt: now}
        this.db.prepare('INSERT INTO ol_work(' + WORK_COLUMNS + ') VALUES(?,?,?,?,0,?,?)')
          .run(work.workId, work.title, spaceId, input.sessionId, now, now)
      } else {
        const found = this.workRecord(requestedWorkId, spaceId)
        if (!found) throw new SessionStoreError('WORK_NOT_FOUND', 'Work not found')
        work = requestedTitle === undefined ? found : {...found, title: requestedTitle}
      }
      const revision = work.headRevision + 1
      const parentRevision = work.headRevision > 0 ? work.headRevision : undefined
      this.db.prepare('INSERT INTO ol_work_version(work_id,revision,snapshot_json,digest,source,created_at,parent_revision) VALUES(?,?,?,?,?,?,?)')
        .run(work.workId, revision, snapshotJson, digest, source, now, parentRevision ?? null)
      this.db.prepare('UPDATE ol_work SET title=?,head_revision=?,updated_at=? WHERE work_id=?')
        .run(work.title, revision, now, work.workId)
      return {
        work: {...work, headRevision: revision, updatedAt: now},
        version: {workId: work.workId, revision, digest, source, createdAt: now,
          ...(parentRevision === undefined ? {} : {parentRevision})},
      }
    })
  }

  /** Read one exact stored version. Missing work/version returns null so callers
   * can distinguish a 404 from invalid input or corrupt storage. */
  readWorkVersion(workId: string, revision?: number, spaceId?: string): (WorkVersion & {work: WorkRecord}) | null {
    const id = checkWorkId(workId)
    const work = this.workRecord(id, spaceId === undefined ? undefined : checkSpaceId(spaceId))
    if (!work) return null
    const wanted = revision === undefined ? work.headRevision : revision
    if (!Number.isSafeInteger(wanted) || wanted < 1) throw new SessionStoreError('WORK_INVALID', 'Invalid work revision')
    const row = this.db.prepare('SELECT ' + WORK_VERSION_COLUMNS + ',snapshot_json FROM ol_work_version WHERE work_id=? AND revision=?')
      .get(id, wanted) as Row | undefined
    if (!row) return null
    let snapshot: MapSessionSnapshot
    try { snapshot = parseSessionSnapshot(JSON.parse(String(row.snapshot_json))) }
    catch { throw new SessionStoreError('WORK_INVALID', 'Stored work snapshot is unavailable') }
    return {work, ...versionOfRow(row), snapshot}
  }

  /** Materialize an exact immutable version into a fresh durable session. The new
   * session is independent: later edits never modify the work version. */
  openWork(workId: string, revision?: number, spaceId?: string, sessionId?: string) {
    const version = this.readWorkVersion(workId, revision, spaceId)
    if (!version) throw new SessionStoreError('WORK_NOT_FOUND', 'Work version not found')
    const durableSessionId = sessionId ?? ('work-' + randomUUID())
    checkSession(durableSessionId)
    this.commit(durableSessionId, 0, 'work-open-' + randomUUID(), version.snapshot)
    return {
      sessionId: durableSessionId, sessionRevision: 1, work: version.work,
      version: {workId: version.workId, revision: version.revision, digest: version.digest,
        source: version.source, createdAt: version.createdAt,
        ...(version.parentRevision === undefined ? {} : {parentRevision: version.parentRevision})},
    }
  }

  /** Copy one immutable version into a new work lineage at revision 1. */
  forkWork(input: {workId: string; revision?: number; spaceId: string; title?: string}): WorkSaveResult {
    const spaceId = checkSpaceId(input.spaceId)
    const source = this.readWorkVersion(input.workId, input.revision, spaceId)
    if (!source) throw new SessionStoreError('WORK_NOT_FOUND', 'Work version not found')
    const title = checkWorkTitle(input.title ?? (source.work.title + ' 副本'))
    const now = new Date().toISOString(), workId = randomUUID()
    const snapshotJson = canonical(source.snapshot)
    return this.tx(() => {
      this.db.prepare('INSERT INTO ol_work(' + WORK_COLUMNS + ') VALUES(?,?,?,?,1,?,?)')
        .run(workId, title, spaceId, source.work.sourceSessionId, now, now)
      this.db.prepare('INSERT INTO ol_work_version(work_id,revision,snapshot_json,digest,source,created_at,parent_revision) VALUES(?,?,?,?,?,?,NULL)')
        .run(workId, 1, snapshotJson, source.digest, source.source, now)
      return {
        work: {workId, title, spaceId, sourceSessionId: source.work.sourceSessionId, headRevision: 1, createdAt: now, updatedAt: now},
        version: {workId, revision: 1, digest: source.digest, source: source.source, createdAt: now},
      }
    })
  }

  close() {
    if (!this.closed) { this.closed=true; this.db.close() }
  }
  private tx<T>(op:()=>T, readOnly=false, joinWrite=false): T {
    // A review transition owns the outer IMMEDIATE transaction; its map commit and audit must be indivisible.
    if(joinWrite&&this.db.isTransaction)return op()
    this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    try { const result=op(); this.db.exec('COMMIT'); return result } catch(e) {
      try { this.db.exec('ROLLBACK') } catch { this.close() }
      throw e
    }
  }
  review(sid:string,tool:ReviewTool,params:unknown,via:'viewer'|'mcp'){
    checkSession(sid)
    return this.tx(()=>runReview(this.db,{load:()=>this.load(sid),commit:(base,id,snapshot)=>this.commit(sid,base,id,snapshot)},sid,tool,params,via))
  }
  status(sid: string): SessionStatus {
    checkSession(sid)
    return statusOf(this.db.prepare('SELECT revision,'+flags+' FROM ol_session s WHERE sid=?').get(sid))
  }
  // A deferred transaction pins both metadata and data to the same WAL read
  // snapshot. The reader's acceleration tables live only in this connection's
  // TEMP schema; committed map/history data are never modified by queries.
  querySavedFeatures(sid:string, params:unknown) {
    checkSession(sid)
    this.queryReader ??= new SessionQueryReader(this.db)
    return this.tx(() => this.queryReader!.query(sid, params), true)
  }
  aggregateSavedFeatures(sid:string, params:unknown) {
    checkSession(sid)
    this.queryReader ??= new SessionQueryReader(this.db)
    return this.tx(() => this.queryReader!.aggregate(sid, params), true)
  }
  load(sid: string): SessionStatus & {snapshot:MapSessionSnapshot|null} {
    checkSession(sid)
    const row = this.db.prepare('SELECT revision,view_json,layers_json,'+flags+' FROM ol_session s WHERE sid=?').get(sid)
    return {...statusOf(row),snapshot:row ? parseSessionSnapshot({
      version:1,view:JSON.parse(String(row.view_json)),layers:JSON.parse(String(row.layers_json)),
    }) : null}
  }
  mutationReceipt(sid: string, operationId: string) {
    checkMutation(sid, 0, operationId)
    const row = this.operationRow(sid, operationId)
    return row ? receiptOf(operationId, row) : { status: 'unknown' as const, operationId }
  }

  checkOperation(sid: string, operation: MutationOperation) {
    checkMutation(sid, operation.expectedMapRevision, operation.operationId)
    return this.tx(() => this.checkOperationAtHead(sid, operation), true)
  }

  private operationRow(sid: string, operationId: string) {
    return this.db.prepare(`SELECT c.revision,c.fingerprint,r.action,r.result_json FROM ol_mutation_receipt r
      JOIN ol_commit c ON c.sid=r.sid AND c.id=r.commit_id WHERE r.sid=? AND r.commit_id=?`)
      .get(sid, operationCommitId(operationId))
  }

  private checkOperationAtHead(sid: string, operation: MutationOperation) {
    const row = this.operationRow(sid, operation.operationId)
    if (row) {
      if (row.fingerprint !== operation.fingerprint)
        throw new SessionStoreError('COMMIT_ID_REUSE', 'Operation ID was already used for a different mutation')
      return receiptOf(operation.operationId, row)
    }
    const { revision } = this.status(sid)
    if (revision !== operation.expectedMapRevision)
      throw new SessionStoreError('REVISION_CONFLICT', 'Stale map revision; reload the authoritative state', revision)
    return undefined
  }

  commitOperation(sid: string, viewerBase: number, input: unknown, operation: MutationOperation, result: unknown) {
    return this.commitSnapshotOperation(sid, viewerBase, operation, () => ({ snapshot: input, result }))
  }

  executeMapBatch(sid: string, { operationId, expectedMapRevision, steps }: MapBatchInput) {
    const params = { steps }
    if (Buffer.byteLength(JSON.stringify(params)) > 2 * 1024 * 1024)
      throw new SessionStoreError('INVALID_COMMIT', 'Map batch input exceeds 2 MiB')
    const operation = bindMutationOperation(operationId, expectedMapRevision, MAP_BATCH_TOOL, params)
    return this.commitSnapshotOperation(sid, expectedMapRevision, operation, () => {
      const { snapshot } = this.load(sid)
      const base: MapSessionSnapshot = snapshot ?? {
        version: 1, view: { center: [114.0579, 22.5431], zoom: 10, rotation: 0 }, layers: [],
      }
      try {
        return planMapBatch(base, steps)
      } catch (error) {
        throw new SessionStoreError('INVALID_PATCH', error instanceof Error ? error.message : 'Invalid map batch')
      }
    })
  }

  private commitSnapshotOperation(sid: string, base: number, operation: MutationOperation,
    prepare: () => { snapshot: unknown; result: unknown }) {
    checkMutation(sid, operation.expectedMapRevision, operation.operationId)
    return this.tx(() => {
      const replay = this.checkOperationAtHead(sid, operation)
      if (replay) return { ...this.status(sid), revision: replay.revision, replayed: true, receipt: replay }
      if (base !== operation.expectedMapRevision)
        throw new SessionStoreError('REVISION_CONFLICT', 'Viewer map revision does not match expectedMapRevision')
      const { snapshot, result } = prepare()
      const resultJson = JSON.stringify(result ?? null)
      if (Buffer.byteLength(resultJson) > MAX_RECEIPT_RESULT_BYTES)
        throw new SessionStoreError('INVALID_COMMIT', 'Map mutation result exceeds the 1 MiB receipt limit')
      const id = operationCommitId(operation.operationId)
      const change = this.snapshotChange(sid, snapshot)
      const outcome = this.mutate(sid, base, id, operation.fingerprint, change.apply)
      this.db.prepare('INSERT INTO ol_mutation_receipt(sid,commit_id,action,result_json) VALUES(?,?,?,?)')
        .run(sid, id, operation.action, resultJson)
      return { ...outcome, receipt: receiptOf(operation.operationId, {
        revision: outcome.revision, action: operation.action, result_json: resultJson,
      }) }
    })
  }

  /** The receipt-bearing variant of a metadata patch. It shares the operation
   * fingerprint, replay detection and receipt transaction with full snapshots. */
  commitLayerPatchOperation(sid: string, viewerBase: number, input: unknown, operation: MutationOperation, result: unknown) {
    checkMutation(sid, operation.expectedMapRevision, operation.operationId)
    const patch = this.parsePatch(input)
    return this.tx(() => {
      const replay = this.checkOperationAtHead(sid, operation)
      if (replay) return { ...this.status(sid), revision: replay.revision, replayed: true, receipt: replay,
        layers: this.layerMetadata(sid) }
      if (viewerBase !== operation.expectedMapRevision)
        throw new SessionStoreError('REVISION_CONFLICT', 'Viewer map revision does not match expectedMapRevision')
      const resultJson = JSON.stringify(result ?? null)
      if (Buffer.byteLength(resultJson) > MAX_RECEIPT_RESULT_BYTES)
        throw new SessionStoreError('INVALID_COMMIT', 'Map mutation result exceeds the 1 MiB receipt limit')
      const id = operationCommitId(operation.operationId)
      let layers: MapLayerMetadata[] = []
      const outcome = this.mutate(sid, viewerBase, id, operation.fingerprint,
        revision => { layers = this.applyLayerPatch(sid, revision, patch) })
      this.db.prepare('INSERT INTO ol_mutation_receipt(sid,commit_id,action,result_json) VALUES(?,?,?,?)')
        .run(sid, id, operation.action, resultJson)
      return { ...outcome, receipt: receiptOf(operation.operationId, {
        revision: outcome.revision, action: operation.action, result_json: resultJson,
      }), layers }
    })
  }

  commit(sid: string, baseRevision: number, commitId: string, input: unknown) {
    checkMutation(sid,baseRevision,commitId)
    const { hash, view, apply } = this.snapshotChange(sid, input)
    return this.mutate(sid,baseRevision,commitId,sha('commit:'+baseRevision+':'+hash+':'+view),apply)
  }

  /** Camera-only commits update the view and revision in one CAS transaction.
   * They never rewrite layers, layers_hash, undo/redo, or the commit window. */
  commitView(sid: string, baseRevision: number, commitId: string, input: unknown) {
    checkMutation(sid,baseRevision,commitId)
    let view: MapSessionSnapshot['view']
    try { view=parseSessionView(input) } catch(e) {
      throw new SessionStoreError('INVALID_SNAPSHOT',e instanceof Error ? e.message : 'Invalid map view')
    }
    const viewJson=canonical(view)
    return this.mutate(sid,baseRevision,commitId,sha('view:'+baseRevision+':'+viewJson),revision => {
      this.db.prepare(`INSERT INTO ol_session(sid,revision,view_json,layers_json,layers_hash) VALUES(?,?,?,?,?)
        ON CONFLICT(sid) DO UPDATE SET revision=excluded.revision,view_json=excluded.view_json`)
        .run(sid,revision,viewJson,EMPTY_LAYERS,EMPTY_LAYERS_HASH)
    })
  }

  private snapshotChange(sid: string, input: unknown) {
    let snapshot: MapSessionSnapshot
    try { snapshot=parseSessionSnapshot(input) } catch(e) {
      throw new SessionStoreError('INVALID_SNAPSHOT',e instanceof Error ? e.message : 'Invalid map snapshot')
    }
    const layers=canonical(snapshot.layers), hash=sha(layers), view=canonical(snapshot.view)
    const apply = (revision: number) => this.writeLayers(sid, revision, view, layers, hash)
    return { hash, view, apply }
  }

  /** Shared persistence and history semantics for full snapshots and metadata patches.
   * A view-only edit leaves layers/hash untouched; every layer edit pushes the previous
   * document onto the undo stack and invalidates a branched redo. */
  private writeLayers(sid: string, revision: number, view: string | undefined, layers: string, hash: string) {
    const old = this.db.prepare('SELECT layers_json,layers_hash FROM ol_session WHERE sid=?').get(sid)
    if (view === undefined) {
      this.db.prepare('UPDATE ol_session SET revision=?,layers_json=?,layers_hash=? WHERE sid=?')
        .run(revision,layers,hash,sid)
    } else {
      this.db.prepare(`INSERT INTO ol_session(sid,revision,view_json,layers_json,layers_hash) VALUES(?,?,?,?,?)
        ON CONFLICT(sid) DO UPDATE SET revision=excluded.revision,view_json=excluded.view_json,layers_json=excluded.layers_json,layers_hash=excluded.layers_hash`)
        .run(sid,revision,view,layers,hash)
    }
    const previousHash=String(old?.layers_hash ?? EMPTY_LAYERS_HASH)
    if (previousHash !== hash) {
      this.db.prepare("DELETE FROM ol_history WHERE sid=? AND direction='redo'").run(sid)
      this.pushHistory(sid,revision,'undo',String(old?.layers_json ?? EMPTY_LAYERS),previousHash)
    }
  }

  private parsePatch(input: unknown): LayerMetadataPatch {
    try { return parseLayerMetadataPatch(input) } catch(e) {
      if (e instanceof LayerPatchError) throw new SessionStoreError('INVALID_PATCH', e.message)
      throw e
    }
  }

  /** Apply a validated patch to the document that the CAS transaction just observed.
   * Only the target layer is replaced; other layers keep their exact persisted bytes. */
  private applyLayerPatch(sid: string, revision: number, patch: LayerMetadataPatch): MapLayerMetadata[] {
    const row = this.db.prepare('SELECT layers_json FROM ol_session WHERE sid=?').get(sid)
    if (!row) throw new SessionStoreError('INVALID_PATCH', 'Session has no committed layers to patch')
    let layers: MapSessionSnapshot['layers']
    try { layers=JSON.parse(String(row.layers_json)) } catch {
      throw new SessionStoreError('INVALID_PATCH', 'Stored layer document is unavailable')
    }
    let next: MapSessionSnapshot['layers']
    try { next=applyLayerMetadataPatch(layers, patch) } catch(e) {
      if (e instanceof LayerPatchError) throw new SessionStoreError('INVALID_PATCH', e.message)
      throw e
    }
    const json=canonical(next)
    this.writeLayers(sid, revision, undefined, json, sha(json))
    return summarizeLayerMetadata(next)
  }

  private layerMetadata(sid: string): MapLayerMetadata[] {
    const row = this.db.prepare('SELECT layers_json FROM ol_session WHERE sid=?').get(sid)
    return row ? summarizeLayerMetadata(JSON.parse(String(row.layers_json))) : []
  }

  /** Metadata-only commits reuse the same CAS, commit window and history machinery as
   * full snapshots. The camera is never part of this operation. */
  commitLayerPatch(sid: string, baseRevision: number, commitId: string, input: unknown) {
    checkMutation(sid,baseRevision,commitId)
    const patch=this.parsePatch(input)
    let layers: MapLayerMetadata[] = []
    const outcome=this.mutate(sid,baseRevision,commitId,
      sha('layer-patch:'+baseRevision+':'+canonical(patch)),
      revision => { layers=this.applyLayerPatch(sid,revision,patch) })
    return {...outcome, layers}
  }
  private featurePatchInput(input: unknown): FeaturePatch {
    try { return parseFeaturePatch(input) } catch(e) {
      if (e instanceof FeaturePatchError) throw new SessionStoreError('INVALID_PATCH', e.message)
      throw e
    }
  }

  /** Apply a validated content patch to the document the CAS transaction just observed.
   * Only the target feature documents change; every other layer keeps its bytes. */
  private applyFeaturePatchToSession(sid: string, revision: number, patch: FeaturePatch) {
    const row = this.db.prepare('SELECT layers_json FROM ol_session WHERE sid=?').get(sid)
    if (!row) throw new SessionStoreError('INVALID_PATCH', 'Session has no committed layers to patch')
    let layers: MapSessionSnapshot['layers']
    try { layers=JSON.parse(String(row.layers_json)) } catch {
      throw new SessionStoreError('INVALID_PATCH', 'Stored layer document is unavailable')
    }
    let next: MapSessionSnapshot['layers']
    try { next=applyFeaturePatch(layers, patch) } catch(e) {
      if (e instanceof FeaturePatchError) throw new SessionStoreError('INVALID_PATCH', e.message)
      throw e
    }
    const json=canonical(next)
    this.writeLayers(sid, revision, undefined, json, sha(json))
  }

  /** Content-only commits are one revision and one undo step, exactly like a full
   * snapshot: they reuse its CAS, commit window and history machinery. */
  commitFeaturePatch(sid: string, baseRevision: number, commitId: string, input: unknown) {
    checkMutation(sid,baseRevision,commitId)
    const patch=this.featurePatchInput(input)
    return this.mutate(sid,baseRevision,commitId,
      sha('feature-patch:'+baseRevision+':'+canonical(patch)),
      revision => this.applyFeaturePatchToSession(sid,revision,patch))
  }

  /** The receipt-bearing variant of a content patch. It shares the operation
   * fingerprint, replay detection and receipt transaction with full snapshots. */
  commitFeaturePatchOperation(sid: string, viewerBase: number, input: unknown, operation: MutationOperation, result: unknown) {
    checkMutation(sid, operation.expectedMapRevision, operation.operationId)
    const patch=this.featurePatchInput(input)
    return this.tx(() => {
      const replay=this.checkOperationAtHead(sid,operation)
      if (replay) return {...this.status(sid),revision:replay.revision,replayed:true,receipt:replay}
      if (viewerBase !== operation.expectedMapRevision)
        throw new SessionStoreError('REVISION_CONFLICT','Viewer map revision does not match expectedMapRevision')
      const resultJson=JSON.stringify(result??null)
      if (Buffer.byteLength(resultJson) > MAX_RECEIPT_RESULT_BYTES)
        throw new SessionStoreError('INVALID_COMMIT','Map mutation result exceeds the 1 MiB receipt limit')
      const id=operationCommitId(operation.operationId)
      const outcome=this.mutate(sid,viewerBase,id,operation.fingerprint,
        revision => this.applyFeaturePatchToSession(sid,revision,patch))
      this.db.prepare('INSERT INTO ol_mutation_receipt(sid,commit_id,action,result_json) VALUES(?,?,?,?)')
        .run(sid, id, operation.action, resultJson)
      return {...outcome, receipt: receiptOf(operation.operationId, {
        revision: outcome.revision, action: operation.action, result_json: resultJson,
      })}
    })
  }

  moveHistory(sid: string, baseRevision: number, commitId: string, direction:'undo'|'redo') {
    checkMutation(sid,baseRevision,commitId)
    if (direction!=='undo' && direction!=='redo') throw new SessionStoreError('INVALID_COMMIT','Unknown history direction')
    return this.mutate(sid,baseRevision,commitId,sha(direction+':'+baseRevision), revision => {
      const next=this.db.prepare('SELECT placed,layers_json,layers_hash FROM ol_history WHERE sid=? AND direction=? ORDER BY placed DESC LIMIT 1').get(sid,direction)
      if (!next) throw new SessionStoreError('NO_HISTORY','Nothing to '+direction,baseRevision)
      const old=this.db.prepare('SELECT view_json,layers_json,layers_hash FROM ol_session WHERE sid=?').get(sid)!
      if (Buffer.byteLength(String(old.view_json)) + Buffer.byteLength(String(next.layers_json)) +
        '{"version":1,"view":,"layers":}'.length > MAX_SESSION_SNAPSHOT_BYTES)
        throw new SessionStoreError('INVALID_SNAPSHOT','Restoring these layers with the current camera exceeds 32 MiB')
      this.db.prepare('DELETE FROM ol_history WHERE sid=? AND placed=?').run(sid,next.placed!)
      this.pushHistory(sid,revision,direction==='undo'?'redo':'undo',String(old.layers_json),String(old.layers_hash))
      // Editing history moves layers only. Keep the current camera, including any
      // view-only commits that occurred since the original edit.
      this.db.prepare('UPDATE ol_session SET revision=?,layers_json=?,layers_hash=? WHERE sid=?').run(revision,next.layers_json!,next.layers_hash!,sid)
    })
  }
  private pushHistory(sid:string, revision:number, direction:'undo'|'redo', layers:string, hash:string) {
    this.db.prepare('INSERT INTO ol_history(sid,placed,direction,layers_json,layers_hash,bytes) VALUES(?,?,?,?,?,?)')
      .run(sid,revision,direction,layers,hash,Buffer.byteLength(layers))
    const all=this.db.prepare('SELECT placed,bytes FROM ol_history WHERE sid=? ORDER BY placed DESC').all(sid)
    let total=0
    for (let i=0;i<all.length;i++) {
      total+=Number(all[i]!.bytes)
      if (i>=HISTORY_ENTRIES || total>HISTORY_BYTES) {
        this.db.prepare('DELETE FROM ol_history WHERE sid=? AND placed<=?').run(sid,all[i]!.placed!)
        break
      }
    }
  }
  private mutate(sid:string,base:number,id:string,request:string,apply:(revision:number)=>void):SessionStatus & {replayed:boolean} {
    return this.tx(() => {
      const recent=this.db.prepare('SELECT fingerprint,revision FROM ol_commit WHERE sid=? AND id=?').get(sid,id)
      if (recent) {
        if (recent.fingerprint !== request) throw new SessionStoreError('COMMIT_ID_REUSE','Commit ID was already used for a different operation')
        return {...this.status(sid),revision:Number(recent.revision),replayed:true}
      }
      const current=Number(this.db.prepare('SELECT revision FROM ol_session WHERE sid=?').get(sid)?.revision ?? 0)
      if (current!==base) throw new SessionStoreError('REVISION_CONFLICT','Stale map revision; reload the authoritative state',current)
      const next=current+1
      if (!Number.isSafeInteger(next)) throw new SessionStoreError('INVALID_COMMIT','Map revision limit exceeded')
      apply(next)
      this.db.prepare('INSERT INTO ol_commit(sid,id,fingerprint,revision) VALUES(?,?,?,?)').run(sid,id,request,next)
      // A retry outside this window cannot overwrite anything: its old base fails CAS.
      this.db.prepare('DELETE FROM ol_commit WHERE sid=? AND revision<=?').run(sid,next-RECENT_COMMITS)
      return {...this.status(sid),replayed:false}
    },false,true)
  }
}
