import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { MapSessionState } from './map-session.js'
import { SessionWriteQueue } from './session-write-queue.js'

export interface MapSessionPersistence {
  loadAll(): unknown[]
  loadAllAsync?(): Promise<unknown[]>
  save(state: MapSessionState): void
  delete(sessionId: string): void
  flush?(): Promise<void>
}

function fileNameForSession(sessionId: string): string {
  return `${createHash('sha256').update(sessionId).digest('hex')}.json`
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporaryPath, JSON.stringify(value, null, 2), 'utf8')
    await rename(temporaryPath, path)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

export class JsonFileMapSessionPersistence implements MapSessionPersistence {
  private readonly directory: string
  private readonly writes: SessionWriteQueue

  constructor(directory: string, options: { debounceMs?: number; retryMs?: number } = {}) {
    if (!directory.trim()) throw new Error('Map session persistence directory is required')
    this.directory = directory
    mkdirSync(this.directory, { recursive: true })
    this.writes = new SessionWriteQueue(async (id, operation) => {
      await mkdir(this.directory, { recursive: true })
      const path = join(this.directory, fileNameForSession(id))
      if (operation.kind === 'save') await atomicWriteJson(path, operation.state)
      else await rm(path, { force: true })
    }, options)
  }

  loadAll(): unknown[] {
    const states: unknown[] = []
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const path = join(this.directory, entry.name)
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (
          typeof parsed !== 'object'
          || parsed === null
          || Array.isArray(parsed)
          || typeof (parsed as { sessionId?: unknown }).sessionId !== 'string'
        ) continue
        const sessionId = (parsed as { sessionId: string }).sessionId
        if (entry.name !== fileNameForSession(sessionId)) continue
        states.push(parsed)
      } catch {
        // Ignore malformed or partially written snapshots. Atomic writes keep
        // healthy snapshots intact; this only protects startup from manual
        // corruption or interrupted external filesystem operations.
      }
    }
    return states
  }

  save(state: MapSessionState): void { this.writes.save(state) }
  delete(sessionId: string): void { this.writes.delete(sessionId) }
  flush(): Promise<void> { return this.writes.flush() }

  /** Test/debug helper: returns current snapshot file paths. */
  files(): string[] {
    return readdirSync(this.directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => join(this.directory, entry.name))
      .sort()
  }

}
