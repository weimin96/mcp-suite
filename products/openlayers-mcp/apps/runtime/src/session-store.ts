import {installWorkflowTables,useWorkflowTables} from './analysis-workflow-store.js'
import type {AnalysisWorkflowTool} from '@openlayers-mcp/contracts'
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { isValidSessionId, parseSessionSnapshot, MAX_SESSION_SNAPSHOT_BYTES } from '@openlayers-mcp/core'
import { SessionQueryReader } from './session-query.js'
import {runReview,type ReviewTool} from '../../../packages/local-review/src/ledger.js'

export type SessionStoreCode = 'INVALID_SNAPSHOT' | 'INVALID_COMMIT' | 'REVISION_CONFLICT' | 'COMMIT_ID_REUSE' | 'NO_HISTORY'
export class SessionStoreError extends Error {
  constructor(readonly code: SessionStoreCode, message: string, readonly currentRevision?: number) { super(message) }
}
export interface SessionStatus {revision: number; canUndo: boolean; canRedo: boolean}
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
  if (!Number.isSafeInteger(base) || base < 0 || typeof commitId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(commitId))
    throw new SessionStoreError('INVALID_COMMIT','Invalid base revision or commit ID')
}
function canonical(value: unknown): string {
  // JSON object member order is not a new edit; feature and layer array order is.
  return JSON.stringify(value, (_k, v:unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k,(v as Record<string,unknown>)[k]])) : v)
}
function sha(text: string) { return createHash('sha256').update(text).digest('hex') }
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
      // Prepare real statements to detect damaged or half-installed schemas at startup.
      this.db.prepare('SELECT revision,view_json,layers_json,layers_hash,'+flags+' FROM ol_session s LIMIT 0').all()
      this.db.prepare('SELECT id,fingerprint,revision FROM ol_commit LIMIT 0').all()
      this.db.prepare('SELECT placed,direction,layers_json,layers_hash,bytes FROM ol_history LIMIT 0').all()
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
  commit(sid: string, baseRevision: number, commitId: string, input: unknown) {
    checkMutation(sid,baseRevision,commitId)
    let snapshot: MapSessionSnapshot
    try { snapshot=parseSessionSnapshot(input) } catch(e) {
      throw new SessionStoreError('INVALID_SNAPSHOT',e instanceof Error ? e.message : 'Invalid map snapshot')
    }
    const layers=canonical(snapshot.layers), hash=sha(layers), view=canonical(snapshot.view)
    return this.mutate(sid,baseRevision,commitId,sha('commit:'+baseRevision+':'+hash+':'+view), revision => {
      const old = this.db.prepare('SELECT layers_json,layers_hash FROM ol_session WHERE sid=?').get(sid)
      this.db.prepare(`INSERT INTO ol_session(sid,revision,view_json,layers_json,layers_hash) VALUES(?,?,?,?,?)
        ON CONFLICT(sid) DO UPDATE SET revision=excluded.revision,view_json=excluded.view_json,layers_json=excluded.layers_json,layers_hash=excluded.layers_hash`)
        .run(sid,revision,view,layers,hash)
      const previousHash=String(old?.layers_hash ?? sha('[]'))
      if (previousHash !== hash) {
        this.db.prepare("DELETE FROM ol_history WHERE sid=? AND direction='redo'").run(sid)
        this.pushHistory(sid,revision,'undo',String(old?.layers_json ?? '[]'),previousHash)
      }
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
