import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createPptx, pptxMimeType } from './pptx.js'
import type { Presentation } from './presentation-schema.js'

const ttlMilliseconds = 10 * 60 * 1000
const maxArtifactBytes = 256 * 1024
const maxTotalBytes = 8 * 1024 * 1024
const maxArtifacts = 64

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

interface Artifact {
  bytes: Uint8Array
  keyHash: Buffer
  metadata: ArtifactMetadata
  expiresAt: number
  expiry: NodeJS.Timeout
}

export class ArtifactStore {
  private readonly artifacts = new Map<string, Artifact>()
  private totalBytes = 0

  create(presentation: Presentation): { info: ArtifactMetadata; artifactKey: string } | { error: string } {
    if (this.artifacts.size >= maxArtifacts) return { error: 'Presentation storage is full. Try again after earlier files expire.' }

    const bytes = createPptx(presentation)
    if (bytes.byteLength > maxArtifactBytes) return { error: 'The presentation exceeds the 256 KiB file limit.' }
    if (this.totalBytes + bytes.byteLength > maxTotalBytes) {
      return { error: 'Presentation storage is full. Try again after earlier files expire.' }
    }

    const artifactId = randomUUID()
    const artifactKey = randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + ttlMilliseconds
    const info = artifactMetadata(artifactId, bytes.byteLength, presentation.slides.length, expiresAt)
    const expiry = setTimeout(() => this.remove(artifactId), ttlMilliseconds).unref()
    this.artifacts.set(artifactId, { bytes, keyHash: keyHash(artifactKey), metadata: info, expiresAt, expiry })
    this.totalBytes += bytes.byteLength
    return { info, artifactKey }
  }

  get(artifactId: string, artifactKey: string | undefined) {
    if (artifactKey === undefined || !artifactKeyPattern.test(artifactKey)) return
    const artifact = this.artifacts.get(artifactId)
    if (!artifact) return
    if (artifact.expiresAt <= Date.now()) {
      this.remove(artifactId)
      return
    }
    if (timingSafeEqual(artifact.keyHash, keyHash(artifactKey))) return artifact
  }

  close(): void {
    for (const artifactId of this.artifacts.keys()) this.remove(artifactId)
  }

  private remove(artifactId: string): void {
    const artifact = this.artifacts.get(artifactId)
    if (!artifact) return
    clearTimeout(artifact.expiry)
    this.totalBytes -= artifact.bytes.byteLength
    this.artifacts.delete(artifactId)
  }
}
