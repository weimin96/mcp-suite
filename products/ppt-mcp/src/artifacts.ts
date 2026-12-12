import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { constants, closeSync, fstatSync, mkdirSync, openSync, lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPptx, pptxMimeType } from './pptx.js'
import type { Presentation } from './presentation-schema.js'

const memoryTtl = 10 * 60 * 1000
const persistentTtl = 7 * 24 * 60 * 60 * 1000
const maxArtifactBytes = 256 * 1024
const maxTotalBytes = 8 * 1024 * 1024
const maxArtifacts = 64
const persistentMaxArtifacts = 1024
const persistentMaxBytes = 128 * 1024 * 1024
const applicationId = 0x50505441

export const artifactIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const artifactKeyPattern = /^[A-Za-z0-9_-]{43}$/
function keyHash(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}
function artifactMetadata(artifactId: string, sizeBytes: number, slideCount: number, expiresAt: number) {
  return {
    artifactId,
    filename: `presentation-${artifactId}.pptx`,
    mimeType: pptxMimeType,
    sizeBytes,
    slideCount,
    expiresAt: new Date(expiresAt).toISOString(),
    downloadPath: `/artifacts/${artifactId}.pptx`,
  }
}
type ArtifactMetadata = ReturnType<typeof artifactMetadata>

function privatePath(directory: string): string {
  if (!isAbsolute(directory)) throw Error('PPT artifact directory must be absolute')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw Error('PPT artifact directory must be private')
  const path = join(directory, 'artifacts.sqlite')
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || (file.mode & 0o077) !== 0) throw Error('PPT artifact database must be private')
  } finally { closeSync(fd) }
  return path
}

/** A transaction owns both content and its download credential; no orphan files or plaintext keys. */
export class ArtifactStore {
  private readonly db: DatabaseSync
  private readonly ttl: number
  private readonly countLimit: number
  private readonly bytesLimit: number
  private readonly sweep: NodeJS.Timeout
  private closed = false

  constructor(directory?: string) {
    this.ttl = directory ? persistentTtl : memoryTtl
    this.countLimit = directory ? persistentMaxArtifacts : maxArtifacts
    this.bytesLimit = directory ? persistentMaxBytes : maxTotalBytes
    const db = new DatabaseSync(directory ? privatePath(directory) : ':memory:')
    this.db = db
    try {
      db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;')
      const app = db.prepare('PRAGMA application_id').get()?.application_id
      const version = db.prepare('PRAGMA user_version').get()?.user_version
      if (app === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE artifacts(id TEXT PRIMARY KEY,key_hash BLOB NOT NULL CHECK(length(key_hash)=32),
            bytes BLOB NOT NULL CHECK(length(bytes)>0 AND length(bytes)<=262144),
            slides INTEGER NOT NULL CHECK(slides BETWEEN 1 AND 24),expires INTEGER NOT NULL) STRICT;
          CREATE INDEX artifacts_expires ON artifacts(expires);
          PRAGMA application_id=${applicationId}; PRAGMA user_version=1; COMMIT;`)
      } else if (app !== applicationId || version !== 1) throw Error('Unsupported PPT artifact database')
      this.purge()
      // DELETE-mode journals and free-page reuse keep the file bounded by peak content,
      // while secure_delete overwrites deleted payload pages.
      this.sweep = setInterval(() => {
        try { this.purge() } catch { console.error('[ppt-mcp] Artifact expiry cleanup failed') }
      }, 60_000).unref()
    } catch (error) { db.close(); throw error }
  }
  get retentionDescription() { return this.ttl === persistentTtl ? '7 days' : '10 minutes' }
  private purge() {
    this.db.prepare('DELETE FROM artifacts WHERE expires<=?').run(Date.now())
  }

  create(presentation: Presentation): { info: ArtifactMetadata; artifactKey: string } | { error: string } {
    const bytes = createPptx(presentation)
    if (bytes.byteLength > maxArtifactBytes) return { error: 'The presentation exceeds the 256 KiB file limit.' }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.purge()
      const usage = this.db.prepare('SELECT count(*) AS count, coalesce(sum(length(bytes)),0) AS bytes FROM artifacts').get()!
      if (Number(usage.count) >= this.countLimit || Number(usage.bytes) + bytes.byteLength > this.bytesLimit) {
        this.db.exec('COMMIT')
        return { error: 'Presentation storage is full. Try again after earlier files expire.' }
      }
      const artifactId = randomUUID(), artifactKey = randomBytes(32).toString('base64url'), expiresAt = Date.now() + this.ttl
      this.db.prepare('INSERT INTO artifacts(id,key_hash,bytes,slides,expires) VALUES(?,?,?,?,?)')
        .run(artifactId, keyHash(artifactKey), bytes, presentation.slides.length, expiresAt)
      this.db.exec('COMMIT')
      return { info: artifactMetadata(artifactId, bytes.byteLength, presentation.slides.length, expiresAt), artifactKey }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  get(artifactId: string, artifactKey: string | undefined) {
    if (!artifactIdPattern.test(artifactId) || artifactKey === undefined || !artifactKeyPattern.test(artifactKey)) return
    const row = this.db.prepare('SELECT key_hash,bytes,slides,expires FROM artifacts WHERE id=? AND expires>?').get(artifactId, Date.now())
    if (!row || !timingSafeEqual(Buffer.from(row.key_hash as Uint8Array), keyHash(artifactKey))) return
    const bytes = row.bytes as Uint8Array
    return { bytes, metadata: artifactMetadata(artifactId, bytes.byteLength, Number(row.slides), Number(row.expires)) }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.sweep)
    this.db.close()
  }
}
