import { randomUUID } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'

import { strFromU8, unzipSync } from 'fflate'
import proj4 from 'proj4'
import shp from 'shpjs'
import { z } from 'zod'
import {
  createMapPreview, createMapPreviewFromFile, MAP_PREVIEW_MAX_BYTES,
} from './asset-geojson-preview.js'

export const DEFAULT_MAX_ASSET_UPLOAD_BYTES = 50 * 1024 * 1024
export const DEFAULT_MAX_ASSET_DECOMPRESSED_BYTES = 200 * 1024 * 1024
export const DEFAULT_MAX_ASSET_ZIP_ENTRIES = 128
export const DEFAULT_MAX_ASSET_FEATURES = 100_000
export const DEFAULT_MAX_ASSETS_PER_SESSION = 128
export const DEFAULT_MAX_ASSET_BYTES_PER_SESSION = 512 * 1024 * 1024
export const DEFAULT_MAX_ASSET_TOTAL_BYTES = 2 * 1024 * 1024 * 1024

export class AssetInputError extends Error {}
export class AssetLimitError extends Error {}

export interface MapAssetField {
  name: string
  type: string
}

export interface MapAssetMetadata {
  bbox?: [number, number, number, number]
  crs?: string
  featureCount?: number
  geometryTypes?: string[]
  fields?: MapAssetField[]
  width?: number
  height?: number
  artifactType?: string
  matchedCount?: number
  truncated?: boolean
}

export type MapAssetFormat = 'shapefile' | 'png' | 'json' | 'geojson'

export interface MapAsset {
  assetId: string
  sessionId: string
  name: string
  format: MapAssetFormat
  mimeType: string
  size: number
  createdAt: string
  metadata: MapAssetMetadata
}

export interface MapAssetSnapshot {
  asset: MapAsset
  source: Uint8Array
  geoJsonBytes?: Uint8Array
  storageBytes: number
}

export interface GeoJsonFeatureCollection {
  type: 'FeatureCollection'
  features: Array<{
    type: 'Feature'
    geometry: Record<string, unknown> | null
    properties: Record<string, unknown> | null
    id?: string | number
  }>
  [key: string]: unknown
}

export interface ParsedShapefileZip {
  geoJson: GeoJsonFeatureCollection
  metadata: MapAssetMetadata
}

export interface ParseShapefileZipOptions {
  maxDecompressedBytes?: number
  maxZipEntries?: number
  maxFeatures?: number
}

export interface CreateShapefileZipInput {
  sessionId: string
  fileName: string
  mimeType?: string
  bytes: Uint8Array
}

export interface CreateArtifactInput {
  sessionId: string
  fileName: string
  format: Exclude<MapAssetFormat, 'shapefile' | 'geojson'>
  mimeType: string
  bytes: Uint8Array
  metadata?: MapAssetMetadata
}

export interface CreateGeoJsonArtifactInput {
  sessionId: string
  fileName: string
  geoJson: GeoJsonFeatureCollection
  metadata?: MapAssetMetadata
}

export interface MemoryAssetStoreOptions extends ParseShapefileZipOptions {
  maxUploadBytes?: number
  maxAssetsPerSession?: number
  maxBytesPerSession?: number
  maxTotalBytes?: number
  now?: () => number
}

export interface FileAssetStoreOptions extends MemoryAssetStoreOptions {
  directory: string
}

export interface MapAssetStore {
  createShapefileZip(input: CreateShapefileZipInput): Promise<MapAsset>
  createArtifact(input: CreateArtifactInput): MapAsset
  createGeoJsonArtifact(input: CreateGeoJsonArtifactInput): MapAsset
  get(sessionId: string, assetId: string): MapAsset | undefined
  list(sessionId: string): MapAsset[]
  getGeoJson(sessionId: string, assetId: string): GeoJsonFeatureCollection | undefined
  getGeoJsonBytes(sessionId: string, assetId: string): Uint8Array | undefined
  /** Viewer-only render preview; never substitute for full-resolution GIS data. */
  openMapPreview(sessionId: string, assetId: string): Promise<{ stream: Readable, simplified: boolean } | undefined>
  getSource(sessionId: string, assetId: string): Uint8Array | undefined
  openGeoJson(sessionId: string, assetId: string): Readable | undefined
  openSource(sessionId: string, assetId: string): Readable | undefined
  delete(sessionId: string, assetId: string): boolean
  deleteSession(sessionId: string): number
  stats(): { count: number; sessions: number; bytes: number }
  hydrate?(): Promise<void>
  flush?(): Promise<void>
}

export interface SnapshotMapAssetStore extends MapAssetStore {
  exportSnapshot(sessionId: string, assetId: string): MapAssetSnapshot | undefined
  importSnapshot(snapshot: MapAssetSnapshot): void
}

interface StoredAsset {
  asset: MapAsset
  source: Uint8Array
  geoJsonBytes?: Uint8Array
  previewGeoJsonBytes?: Uint8Array
  previewChecked?: boolean
  storageBytes: number
}

interface FileStoredAsset {
  asset: MapAsset
  directory: string
  hasGeoJson: boolean
  storageBytes: number
}

interface AssetQuotaLimits {
  maxAssetsPerSession: number
  maxBytesPerSession: number
  maxTotalBytes: number
}

interface AssetPreparationOptions {
  maxUploadBytes: number
  parseOptions: ParseShapefileZipOptions
  now: () => number
}

interface PreparedAsset {
  asset: MapAsset
  source: Uint8Array
  geoJsonBytes?: Uint8Array
  previewGeoJsonBytes?: Uint8Array
  storageBytes: number
}

type ShpParser = (input: {
  shp: Uint8Array
  dbf: Uint8Array
  prj: Uint8Array
  cpg?: Uint8Array
}) => Promise<GeoJsonFeatureCollection | GeoJsonFeatureCollection[]>

const parseShpObject = shp as unknown as ShpParser

function parseGeoJsonBytes(bytes: Uint8Array | undefined): GeoJsonFeatureCollection | undefined {
  if (!bytes) return undefined
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown
    if (
      typeof parsed !== 'object'
      || parsed === null
      || Array.isArray(parsed)
      || (parsed as { type?: unknown }).type !== 'FeatureCollection'
      || !Array.isArray((parsed as { features?: unknown }).features)
    ) return undefined
    return structuredClone(parsed) as GeoJsonFeatureCollection
  } catch {
    return undefined
  }
}

function positiveQuota(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error(`${label} must be a positive safe integer`)
  }
  return resolved
}

function validateAssetQuota(
  assets: Iterable<{ asset: MapAsset; storageBytes: number }>,
  sessionId: string,
  incomingBytes: number,
  limits: AssetQuotaLimits,
  addsAsset = true,
): void {
  let sessionCount = 0
  let sessionBytes = 0
  let totalBytes = 0
  for (const stored of assets) {
    totalBytes += stored.storageBytes
    if (stored.asset.sessionId !== sessionId) continue
    sessionCount++
    sessionBytes += stored.storageBytes
  }
  if (addsAsset && sessionCount >= limits.maxAssetsPerSession) {
    throw new AssetLimitError(`Asset count exceeds session limit (${limits.maxAssetsPerSession})`)
  }
  if (sessionBytes + incomingBytes > limits.maxBytesPerSession) {
    throw new AssetLimitError(`Asset storage exceeds session limit (${limits.maxBytesPerSession} bytes)`)
  }
  if (totalBytes + incomingBytes > limits.maxTotalBytes) {
    throw new AssetLimitError(`Asset storage exceeds Runtime limit (${limits.maxTotalBytes} bytes)`)
  }
}

function createAssetPreparationOptions(
  options: MemoryAssetStoreOptions,
): AssetPreparationOptions {
  return {
    maxUploadBytes: options.maxUploadBytes ?? DEFAULT_MAX_ASSET_UPLOAD_BYTES,
    parseOptions: {
      maxDecompressedBytes: options.maxDecompressedBytes,
      maxZipEntries: options.maxZipEntries,
      maxFeatures: options.maxFeatures,
    },
    now: options.now ?? Date.now,
  }
}

function createAssetRecord(
  input: {
    sessionId: string
    fileName: string
    format: MapAssetFormat
    mimeType: string
    size: number
    metadata: MapAssetMetadata
  },
  now: () => number,
): MapAsset {
  return {
    assetId: `asset_${randomUUID()}`,
    sessionId: input.sessionId,
    name: basename(input.fileName.replace(/\\/g, '/')),
    format: input.format,
    mimeType: input.mimeType,
    size: input.size,
    createdAt: new Date(now()).toISOString(),
    metadata: structuredClone(input.metadata),
  }
}

function validateStoredBytes(
  sessionId: string,
  bytes: Uint8Array,
  label: string,
  options: AssetPreparationOptions,
): void {
  if (!sessionId) throw new Error('sessionId is required')
  if (bytes.byteLength > options.maxUploadBytes) {
    throw new AssetLimitError(`${label} exceeds size limit (${options.maxUploadBytes} bytes)`)
  }
}

async function prepareShapefileZip(
  input: CreateShapefileZipInput,
  options: AssetPreparationOptions,
): Promise<PreparedAsset> {
  if (!input.sessionId) throw new Error('sessionId is required')
  if (!input.fileName.toLowerCase().endsWith('.zip')) {
    throw new AssetInputError('Shapefile upload must be a .zip file')
  }
  validateStoredBytes(input.sessionId, input.bytes, 'Asset upload', options)

  const parsed = await parseShapefileZip(input.bytes, options.parseOptions)
  const geoJsonBytes = new TextEncoder().encode(JSON.stringify(parsed.geoJson))
  const previewGeoJsonBytes = createMapPreview(parsed.geoJson, geoJsonBytes.byteLength, parsed.metadata.bbox)
  const source = Uint8Array.from(input.bytes)
  return {
    asset: createAssetRecord({
      sessionId: input.sessionId,
      fileName: input.fileName,
      format: 'shapefile',
      mimeType: input.mimeType || 'application/zip',
      size: source.byteLength,
      metadata: parsed.metadata,
    }, options.now),
    source,
    geoJsonBytes,
    ...(previewGeoJsonBytes ? { previewGeoJsonBytes } : {}),
    storageBytes: source.byteLength + geoJsonBytes.byteLength + (previewGeoJsonBytes?.byteLength ?? 0),
  }
}

function prepareArtifact(
  input: CreateArtifactInput,
  options: AssetPreparationOptions,
): PreparedAsset {
  validateStoredBytes(input.sessionId, input.bytes, 'Asset', options)
  const source = Uint8Array.from(input.bytes)
  return {
    asset: createAssetRecord({
      sessionId: input.sessionId,
      fileName: input.fileName,
      format: input.format,
      mimeType: input.mimeType,
      size: source.byteLength,
      metadata: input.metadata ?? {},
    }, options.now),
    source,
    storageBytes: source.byteLength,
  }
}

function prepareGeoJsonArtifact(
  input: CreateGeoJsonArtifactInput,
  options: AssetPreparationOptions,
): PreparedAsset {
  if (!input.sessionId) throw new Error('sessionId is required')
  const bytes = new TextEncoder().encode(JSON.stringify(input.geoJson))
  validateStoredBytes(input.sessionId, bytes, 'Asset', options)
  const source = Uint8Array.from(bytes)
  return {
    asset: createAssetRecord({
      sessionId: input.sessionId,
      fileName: input.fileName,
      format: 'geojson',
      mimeType: 'application/geo+json',
      size: source.byteLength,
      metadata: input.metadata ?? {},
    }, options.now),
    source,
    geoJsonBytes: source,
    storageBytes: source.byteLength,
  }
}

const mapAssetMetadataSchema = z.object({
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  crs: z.string().optional(),
  featureCount: z.number().int().nonnegative().optional(),
  geometryTypes: z.array(z.string()).optional(),
  fields: z.array(z.object({
    name: z.string(),
    type: z.string(),
  })).optional(),
  width: z.number().nonnegative().optional(),
  height: z.number().nonnegative().optional(),
  artifactType: z.string().optional(),
  matchedCount: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
}).passthrough()

const mapAssetSchema = z.object({
  assetId: z.string().regex(/^asset_[A-Za-z0-9-]+$/),
  sessionId: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  format: z.enum(['shapefile', 'png', 'json', 'geojson']),
  mimeType: z.string().min(1).max(256),
  size: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  metadata: mapAssetMetadataSchema,
})

function atomicWriteBytes(path: string, bytes: Uint8Array): void {
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporaryPath, bytes)
  renameSync(temporaryPath, path)
}

function atomicWriteJson(path: string, value: unknown): void {
  atomicWriteBytes(path, new TextEncoder().encode(JSON.stringify(value, null, 2)))
}

function normalizedZipPath(name: string): string {
  const normalized = name.replace(/\\/g, '/')
  const segments = normalized.split('/')
  if (
    normalized.startsWith('/')
    || /^[A-Za-z]:\//.test(normalized)
    || normalized.includes('\0')
    || segments.includes('..')
  ) {
    throw new AssetInputError(`Unsafe ZIP entry path: ${name}`)
  }
  return normalized.replace(/^\.\//, '')
}

function isIgnoredShapefileZipEntry(name: string): boolean {
  const normalized = name.replace(/\\/g, '/')
  const segments = normalized.split('/')
  const basename = segments[segments.length - 1] ?? ''
  return segments.includes('__MACOSX')
    || basename === '.DS_Store'
    || basename.startsWith('._')
}

function getRequiredEntry(
  files: Record<string, Uint8Array>,
  namesByLowerCase: Map<string, string>,
  base: string,
  extension: string,
): Uint8Array {
  const key = namesByLowerCase.get(`${base}${extension}`)
  if (!key) throw new AssetInputError(`Missing required ${extension} for shapefile dataset`)
  return files[key]!
}

function shapefileRecordCount(bytes: Uint8Array): number {
  if (bytes.byteLength < 100) throw new AssetInputError('Invalid .shp header')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getInt32(0, false) !== 9994 || view.getInt32(28, true) !== 1000) {
    throw new AssetInputError('Invalid .shp header')
  }
  const declaredBytes = view.getInt32(24, false) * 2
  if (declaredBytes !== bytes.byteLength || declaredBytes < 100) {
    throw new AssetInputError('Invalid .shp file length')
  }
  let offset = 100
  let count = 0
  while (offset < declaredBytes) {
    if (offset + 8 > declaredBytes) throw new AssetInputError('Invalid .shp record header')
    const contentBytes = view.getInt32(offset + 4, false) * 2
    if (contentBytes < 4 || offset + 8 + contentBytes > declaredBytes) {
      throw new AssetInputError('Invalid .shp record length')
    }
    count++
    offset += 8 + contentBytes
  }
  return count
}

function fieldType(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer'
  return typeof value
}

function buildMetadata(
  geoJson: GeoJsonFeatureCollection,
  maxFeatures: number,
): MapAssetMetadata {
  if (geoJson.features.length > maxFeatures) {
    throw new AssetLimitError(`Shapefile feature count exceeds limit (${maxFeatures})`)
  }

  let west = Infinity
  let south = Infinity
  let east = -Infinity
  let north = -Infinity
  const geometryTypes = new Set<string>()
  const fieldTypes = new Map<string, string>()

  const visitCoordinates = (value: unknown): void => {
    if (!Array.isArray(value)) return
    if (
      value.length >= 2
      && typeof value[0] === 'number'
      && typeof value[1] === 'number'
    ) {
      west = Math.min(west, value[0])
      east = Math.max(east, value[0])
      south = Math.min(south, value[1])
      north = Math.max(north, value[1])
      return
    }
    for (const child of value) visitCoordinates(child)
  }

  const visitGeometry = (geometry: Record<string, unknown> | null): void => {
    if (!geometry) return
    if (typeof geometry.type === 'string') geometryTypes.add(geometry.type)
    if (geometry.type === 'GeometryCollection' && Array.isArray(geometry.geometries)) {
      for (const child of geometry.geometries) {
        if (typeof child === 'object' && child !== null && !Array.isArray(child)) {
          visitGeometry(child as Record<string, unknown>)
        }
      }
      return
    }
    visitCoordinates(geometry.coordinates)
  }

  for (const feature of geoJson.features) {
    visitGeometry(feature.geometry)
    for (const [name, value] of Object.entries(feature.properties ?? {})) {
      const nextType = fieldType(value)
      const previousType = fieldTypes.get(name)
      if (!previousType || previousType === 'null') fieldTypes.set(name, nextType)
      else if (nextType !== 'null' && previousType !== nextType) fieldTypes.set(name, 'mixed')
    }
  }

  const hasBounds = [west, south, east, north].every(Number.isFinite)
  return {
    ...(hasBounds ? { bbox: [west, south, east, north] as [number, number, number, number] } : {}),
    crs: 'EPSG:4326',
    featureCount: geoJson.features.length,
    geometryTypes: [...geometryTypes].sort(),
    fields: [...fieldTypes.entries()]
      .map(([name, type]) => ({ name, type }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

export async function parseShapefileZip(
  bytes: Uint8Array,
  options: ParseShapefileZipOptions = {},
): Promise<ParsedShapefileZip> {
  const maxDecompressedBytes = options.maxDecompressedBytes
    ?? DEFAULT_MAX_ASSET_DECOMPRESSED_BYTES
  const maxZipEntries = options.maxZipEntries ?? DEFAULT_MAX_ASSET_ZIP_ENTRIES
  const maxFeatures = options.maxFeatures ?? DEFAULT_MAX_ASSET_FEATURES

  let totalOriginalSize = 0
  let entryCount = 0
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, {
      filter(entry) {
        entryCount++
        if (entryCount > maxZipEntries) {
          throw new AssetLimitError(`ZIP entry count exceeds limit (${maxZipEntries})`)
        }
        normalizedZipPath(entry.name)
        totalOriginalSize += entry.originalSize
        if (totalOriginalSize > maxDecompressedBytes) {
          throw new AssetLimitError(`ZIP decompressed size limit exceeded (${maxDecompressedBytes} bytes)`)
        }
        return !entry.name.endsWith('/')
      },
    })
  } catch (error) {
    if (error instanceof AssetInputError || error instanceof AssetLimitError) throw error
    throw new AssetInputError('Invalid ZIP archive')
  }

  const normalizedFiles: Record<string, Uint8Array> = {}
  const namesByLowerCase = new Map<string, string>()
  for (const [rawName, data] of Object.entries(files)) {
    const name = normalizedZipPath(rawName)
    if (isIgnoredShapefileZipEntry(name)) continue
    const lower = name.toLowerCase()
    if (namesByLowerCase.has(lower)) {
      throw new AssetInputError(`Duplicate ZIP entry path: ${name}`)
    }
    namesByLowerCase.set(lower, name)
    normalizedFiles[name] = data
  }

  const shpNames = [...namesByLowerCase.entries()]
    .filter(([lower]) => lower.endsWith('.shp'))
    .map(([, actual]) => actual)
  if (shpNames.length !== 1) {
    throw new AssetInputError('Shapefile ZIP must contain exactly one .shp dataset')
  }

  const shpName = shpNames[0]!
  const base = shpName.toLowerCase().slice(0, -4)
  const shpBytes = getRequiredEntry(normalizedFiles, namesByLowerCase, base, '.shp')
  const recordCount = shapefileRecordCount(shpBytes)
  if (recordCount > maxFeatures) {
    throw new AssetLimitError(`Shapefile feature count exceeds limit (${maxFeatures})`)
  }
  const dbfBytes = getRequiredEntry(normalizedFiles, namesByLowerCase, base, '.dbf')
  const prjBytes = getRequiredEntry(normalizedFiles, namesByLowerCase, base, '.prj')
  const cpgKey = namesByLowerCase.get(`${base}.cpg`)
  const cpgBytes = cpgKey ? normalizedFiles[cpgKey] : undefined

  const prj = strFromU8(prjBytes).trim()
  if (!prj) throw new AssetInputError('Missing required .prj CRS definition')
  try {
    proj4(prj)
  } catch (error) {
    throw new AssetInputError(`Invalid .prj CRS definition: ${error instanceof Error ? error.message : String(error)}`)
  }

  let parsed: GeoJsonFeatureCollection | GeoJsonFeatureCollection[]
  try {
    parsed = await parseShpObject({
      shp: shpBytes,
      dbf: dbfBytes,
      prj: prjBytes,
      ...(cpgBytes ? { cpg: cpgBytes } : {}),
    })
  } catch (error) {
    if (error instanceof AssetInputError || error instanceof AssetLimitError) throw error
    throw new AssetInputError(`Failed to parse shapefile: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (Array.isArray(parsed) || parsed?.type !== 'FeatureCollection' || !Array.isArray(parsed.features)) {
    throw new AssetInputError('Shapefile parser did not return one FeatureCollection')
  }

  return {
    geoJson: parsed,
    metadata: buildMetadata(parsed, maxFeatures),
  }
}

export class MemoryAssetStore implements SnapshotMapAssetStore {
  private readonly preparationOptions: AssetPreparationOptions
  private readonly quotaLimits: AssetQuotaLimits
  private readonly assets = new Map<string, StoredAsset>()

  constructor(options: MemoryAssetStoreOptions = {}) {
    this.preparationOptions = createAssetPreparationOptions(options)
    this.quotaLimits = {
      maxAssetsPerSession: positiveQuota(
        options.maxAssetsPerSession,
        DEFAULT_MAX_ASSETS_PER_SESSION,
        'maxAssetsPerSession',
      ),
      maxBytesPerSession: positiveQuota(
        options.maxBytesPerSession,
        DEFAULT_MAX_ASSET_BYTES_PER_SESSION,
        'maxBytesPerSession',
      ),
      maxTotalBytes: positiveQuota(
        options.maxTotalBytes,
        DEFAULT_MAX_ASSET_TOTAL_BYTES,
        'maxTotalBytes',
      ),
    }
  }

  async createShapefileZip(input: CreateShapefileZipInput): Promise<MapAsset> {
    const prepared = await prepareShapefileZip(input, this.preparationOptions)
    this.storePrepared(prepared)
    return structuredClone(prepared.asset)
  }

  createArtifact(input: CreateArtifactInput): MapAsset {
    const prepared = prepareArtifact(input, this.preparationOptions)
    this.storePrepared(prepared)
    return structuredClone(prepared.asset)
  }

  createGeoJsonArtifact(input: CreateGeoJsonArtifactInput): MapAsset {
    const prepared = prepareGeoJsonArtifact(input, this.preparationOptions)
    this.storePrepared(prepared)
    return structuredClone(prepared.asset)
  }

  get(sessionId: string, assetId: string): MapAsset | undefined {
    const stored = this.owned(sessionId, assetId)
    return stored ? structuredClone(stored.asset) : undefined
  }

  list(sessionId: string): MapAsset[] {
    return [...this.assets.values()]
      .filter(stored => stored.asset.sessionId === sessionId)
      .map(stored => structuredClone(stored.asset))
  }

  getGeoJson(sessionId: string, assetId: string): GeoJsonFeatureCollection | undefined {
    const stored = this.owned(sessionId, assetId)
    return parseGeoJsonBytes(stored?.geoJsonBytes)
  }

  getGeoJsonBytes(sessionId: string, assetId: string): Uint8Array | undefined {
    const stored = this.owned(sessionId, assetId)
    return stored?.geoJsonBytes ? Uint8Array.from(stored.geoJsonBytes) : undefined
  }

  async openMapPreview(sessionId: string, assetId: string): Promise<{ stream: Readable, simplified: boolean } | undefined> {
    const stored = this.owned(sessionId, assetId)
    if (!stored?.geoJsonBytes) return undefined
    if (!stored.previewChecked) {
      // Legacy assets recovered from snapshots have no precomputed preview.
      // Coordinate count matters even when the raw file is less than 12 MiB.
      const geoJson = parseGeoJsonBytes(stored.geoJsonBytes)
      if (!geoJson) throw new AssetInputError('Invalid stored GeoJSON')
      const preview = createMapPreview(geoJson, stored.geoJsonBytes.byteLength, stored.asset.metadata.bbox)
      if (preview) {
        validateAssetQuota(this.assets.values(), sessionId, preview.byteLength, this.quotaLimits, false)
        stored.previewGeoJsonBytes = preview
        stored.storageBytes += preview.byteLength
      }
      stored.previewChecked = true
    }
    return stored.previewGeoJsonBytes
      ? { stream: Readable.from([stored.previewGeoJsonBytes]), simplified: true }
      : { stream: Readable.from([stored.geoJsonBytes]), simplified: false }
  }

  getSource(sessionId: string, assetId: string): Uint8Array | undefined {
    const stored = this.owned(sessionId, assetId)
    return stored ? Uint8Array.from(stored.source) : undefined
  }

  openGeoJson(sessionId: string, assetId: string): Readable | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored?.geoJsonBytes) return undefined
    return Readable.from([stored.geoJsonBytes])
  }

  openSource(sessionId: string, assetId: string): Readable | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored) return undefined
    return Readable.from([stored.source])
  }

  delete(sessionId: string, assetId: string): boolean {
    if (!this.owned(sessionId, assetId)) return false
    return this.assets.delete(assetId)
  }

  deleteSession(sessionId: string): number {
    let removed = 0
    for (const [assetId, stored] of this.assets) {
      if (stored.asset.sessionId !== sessionId) continue
      this.assets.delete(assetId)
      removed++
    }
    return removed
  }

  stats(): { count: number; sessions: number; bytes: number } {
    const sessions = new Set<string>()
    let bytes = 0
    for (const stored of this.assets.values()) {
      sessions.add(stored.asset.sessionId)
      bytes += stored.storageBytes
    }
    return { count: this.assets.size, sessions: sessions.size, bytes }
  }

  exportSnapshot(sessionId: string, assetId: string): MapAssetSnapshot | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored) return undefined
    return {
      asset: structuredClone(stored.asset),
      source: Uint8Array.from(stored.source),
      ...(stored.geoJsonBytes
        ? { geoJsonBytes: Uint8Array.from(stored.geoJsonBytes) }
        : {}),
      storageBytes: stored.storageBytes,
    }
  }

  importSnapshot(snapshot: MapAssetSnapshot): void {
    const parsed = mapAssetSchema.safeParse(snapshot.asset)
    if (!parsed.success) throw new AssetInputError('Invalid persisted asset metadata')
    if (this.assets.has(parsed.data.assetId)) return
    if (snapshot.source.byteLength !== parsed.data.size) {
      throw new AssetInputError('Persisted asset source size does not match metadata')
    }
    const source = Uint8Array.from(snapshot.source)
    const geoJsonBytes = snapshot.geoJsonBytes
      ? Uint8Array.from(snapshot.geoJsonBytes)
      : parsed.data.format === 'geojson'
        ? Uint8Array.from(source)
        : undefined
    const storageBytes = snapshot.storageBytes
    if (!Number.isSafeInteger(storageBytes) || storageBytes < source.byteLength) {
      throw new AssetInputError('Invalid persisted asset storage size')
    }
    this.storePrepared({
      asset: structuredClone(parsed.data),
      source,
      ...(geoJsonBytes ? { geoJsonBytes } : {}),
      storageBytes,
    })
  }

  private owned(sessionId: string, assetId: string): StoredAsset | undefined {
    const stored = this.assets.get(assetId)
    return stored?.asset.sessionId === sessionId ? stored : undefined
  }

  private storePrepared(prepared: PreparedAsset): void {
    validateAssetQuota(
      this.assets.values(),
      prepared.asset.sessionId,
      prepared.storageBytes,
      this.quotaLimits,
    )
    this.assets.set(prepared.asset.assetId, {
      ...prepared, previewChecked: Boolean(prepared.previewGeoJsonBytes),
    })
  }
}

export class FileAssetStore implements SnapshotMapAssetStore {
  private readonly directory: string
  private readonly preparationOptions: AssetPreparationOptions
  private readonly quotaLimits: AssetQuotaLimits
  private readonly assets = new Map<string, FileStoredAsset>()
  private readonly previewBuilds = new Map<string, Promise<void>>()

  constructor(options: FileAssetStoreOptions) {
    if (!options.directory.trim()) throw new Error('Asset store directory is required')
    this.directory = options.directory
    mkdirSync(this.directory, { recursive: true })
    this.preparationOptions = createAssetPreparationOptions(options)
    this.quotaLimits = {
      maxAssetsPerSession: positiveQuota(
        options.maxAssetsPerSession,
        DEFAULT_MAX_ASSETS_PER_SESSION,
        'maxAssetsPerSession',
      ),
      maxBytesPerSession: positiveQuota(
        options.maxBytesPerSession,
        DEFAULT_MAX_ASSET_BYTES_PER_SESSION,
        'maxBytesPerSession',
      ),
      maxTotalBytes: positiveQuota(
        options.maxTotalBytes,
        DEFAULT_MAX_ASSET_TOTAL_BYTES,
        'maxTotalBytes',
      ),
    }
    this.loadExistingAssets()
  }

  async createShapefileZip(input: CreateShapefileZipInput): Promise<MapAsset> {
    const prepared = await prepareShapefileZip(input, this.preparationOptions)
    this.persist(prepared)
    return structuredClone(prepared.asset)
  }

  createArtifact(input: CreateArtifactInput): MapAsset {
    const prepared = prepareArtifact(input, this.preparationOptions)
    this.persist(prepared)
    return structuredClone(prepared.asset)
  }

  createGeoJsonArtifact(input: CreateGeoJsonArtifactInput): MapAsset {
    const prepared = prepareGeoJsonArtifact(input, this.preparationOptions)
    this.persist(prepared)
    return structuredClone(prepared.asset)
  }

  get(sessionId: string, assetId: string): MapAsset | undefined {
    const stored = this.owned(sessionId, assetId)
    return stored ? structuredClone(stored.asset) : undefined
  }

  list(sessionId: string): MapAsset[] {
    return [...this.assets.values()]
      .filter(stored => stored.asset.sessionId === sessionId)
      .map(stored => structuredClone(stored.asset))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.assetId.localeCompare(b.assetId))
  }

  getGeoJson(sessionId: string, assetId: string): GeoJsonFeatureCollection | undefined {
    return parseGeoJsonBytes(this.getGeoJsonBytes(sessionId, assetId))
  }

  getGeoJsonBytes(sessionId: string, assetId: string): Uint8Array | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored?.hasGeoJson) return undefined
    return this.readBytes(join(
      stored.directory,
      stored.asset.format === 'geojson' ? 'source.bin' : 'data.geojson',
    ))
  }

  getSource(sessionId: string, assetId: string): Uint8Array | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored) return undefined
    return this.readBytes(join(stored.directory, 'source.bin'))
  }

  openGeoJson(sessionId: string, assetId: string): Readable | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored?.hasGeoJson) return undefined
    return this.openReadableFile(join(
      stored.directory,
      stored.asset.format === 'geojson' ? 'source.bin' : 'data.geojson',
    ))
  }

  async openMapPreview(sessionId: string, assetId: string): Promise<{ stream: Readable, simplified: boolean } | undefined> {
    const stored = this.owned(sessionId, assetId)
    if (!stored?.hasGeoJson) return undefined
    const sourcePath = join(stored.directory, stored.asset.format === 'geojson' ? 'source.bin' : 'data.geojson')
    const sourceSize = statSync(sourcePath).size
    const previewPath = join(stored.directory, 'preview.geojson')
    if (sourceSize <= MAP_PREVIEW_MAX_BYTES && !existsSync(previewPath)) {
      // Historic small data is already safe to render at original resolution.
      const source = this.getGeoJson(sessionId, assetId)
      if (!source) throw new AssetInputError('Invalid stored GeoJSON')
      const bytes = createMapPreview(source, sourceSize, stored.asset.metadata.bbox)
      if (!bytes) return { stream: this.openReadableFile(sourcePath)!, simplified: false }
      validateAssetQuota(this.assets.values(), sessionId, bytes.byteLength, this.quotaLimits, false)
      atomicWriteBytes(previewPath, bytes)
      stored.storageBytes += bytes.byteLength
    }
    if (!existsSync(previewPath)) {
      let pending = this.previewBuilds.get(assetId)
      if (!pending) {
        pending = (async () => {
          const preview = await createMapPreviewFromFile(sourcePath, stored.asset.metadata.bbox)
          validateAssetQuota(this.assets.values(), sessionId, preview.byteLength, this.quotaLimits, false)
          atomicWriteBytes(previewPath, preview)
          stored.storageBytes += preview.byteLength
        })()
        this.previewBuilds.set(assetId, pending)
        void pending.finally(() => this.previewBuilds.delete(assetId)).catch(() => {})
      }
      await pending
    }
    const stream = this.openReadableFile(previewPath)
    if (!stream) throw new AssetInputError('Map preview was not generated')
    return { stream, simplified: true }
  }

  openSource(sessionId: string, assetId: string): Readable | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored) return undefined
    return this.openReadableFile(join(stored.directory, 'source.bin'))
  }

  delete(sessionId: string, assetId: string): boolean {
    const stored = this.owned(sessionId, assetId)
    if (!stored) return false
    rmSync(stored.directory, { recursive: true, force: true })
    this.assets.delete(assetId)
    return true
  }

  deleteSession(sessionId: string): number {
    let removed = 0
    for (const [assetId, stored] of [...this.assets.entries()]) {
      if (stored.asset.sessionId !== sessionId) continue
      rmSync(stored.directory, { recursive: true, force: true })
      this.assets.delete(assetId)
      removed++
    }
    return removed
  }

  stats(): { count: number; sessions: number; bytes: number } {
    const sessions = new Set<string>()
    let bytes = 0
    for (const stored of this.assets.values()) {
      sessions.add(stored.asset.sessionId)
      bytes += stored.storageBytes
    }
    return { count: this.assets.size, sessions: sessions.size, bytes }
  }

  exportSnapshot(sessionId: string, assetId: string): MapAssetSnapshot | undefined {
    const stored = this.owned(sessionId, assetId)
    if (!stored) return undefined
    const source = this.readBytes(join(stored.directory, 'source.bin'))
    if (!source) return undefined
    const geoJsonBytes = stored.hasGeoJson
      ? this.readBytes(join(
          stored.directory,
          stored.asset.format === 'geojson' ? 'source.bin' : 'data.geojson',
        ))
      : undefined
    return {
      asset: structuredClone(stored.asset),
      source,
      ...(geoJsonBytes ? { geoJsonBytes } : {}),
      storageBytes: stored.storageBytes,
    }
  }

  importSnapshot(snapshot: MapAssetSnapshot): void {
    const parsed = mapAssetSchema.safeParse(snapshot.asset)
    if (!parsed.success) throw new AssetInputError('Invalid persisted asset metadata')
    if (this.assets.has(parsed.data.assetId)) return
    if (snapshot.source.byteLength !== parsed.data.size) {
      throw new AssetInputError('Persisted asset source size does not match metadata')
    }
    const source = Uint8Array.from(snapshot.source)
    const geoJsonBytes = snapshot.geoJsonBytes
      ? Uint8Array.from(snapshot.geoJsonBytes)
      : parsed.data.format === 'geojson'
        ? Uint8Array.from(source)
        : undefined
    const storageBytes = snapshot.storageBytes
    if (!Number.isSafeInteger(storageBytes) || storageBytes < source.byteLength) {
      throw new AssetInputError('Invalid persisted asset storage size')
    }
    this.persist({
      asset: structuredClone(parsed.data),
      source,
      ...(geoJsonBytes ? { geoJsonBytes } : {}),
      storageBytes,
    })
  }

  private persist(prepared: PreparedAsset): void {
    const { asset, source, geoJsonBytes, previewGeoJsonBytes, storageBytes } = prepared
    validateAssetQuota(this.assets.values(), asset.sessionId, storageBytes, this.quotaLimits)
    const assetDirectory = join(this.directory, asset.assetId)
    if (existsSync(assetDirectory)) {
      throw new Error(`Asset directory already exists: ${asset.assetId}`)
    }
    mkdirSync(assetDirectory, { recursive: true })
    try {
      atomicWriteBytes(join(assetDirectory, 'source.bin'), source)
      if (geoJsonBytes && asset.format !== 'geojson') {
        atomicWriteBytes(join(assetDirectory, 'data.geojson'), geoJsonBytes)
      }
      if (previewGeoJsonBytes) atomicWriteBytes(join(assetDirectory, 'preview.geojson'), previewGeoJsonBytes)
      atomicWriteJson(join(assetDirectory, 'asset.json'), {
        asset,
        hasGeoJson: Boolean(geoJsonBytes),
      })
      this.assets.set(asset.assetId, {
        asset: structuredClone(asset),
        directory: assetDirectory,
        hasGeoJson: Boolean(geoJsonBytes),
        storageBytes,
      })
    } catch (error) {
      rmSync(assetDirectory, { recursive: true, force: true })
      throw error
    }
  }

  private loadExistingAssets(): void {
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^asset_[A-Za-z0-9-]+$/.test(entry.name)) continue
      const assetDirectory = join(this.directory, entry.name)
      try {
        const manifest = JSON.parse(readFileSync(join(assetDirectory, 'asset.json'), 'utf8')) as {
          asset?: unknown
          hasGeoJson?: unknown
        }
        const parsed = mapAssetSchema.safeParse(manifest.asset)
        if (!parsed.success || parsed.data.assetId !== entry.name) continue
        const sourcePath = join(assetDirectory, 'source.bin')
        if (!existsSync(sourcePath)) continue
        const sourceBytes = statSync(sourcePath).size
        if (sourceBytes !== parsed.data.size) continue
        const hasGeoJson = manifest.hasGeoJson === true
        let geoJsonBytes = 0
        if (
          hasGeoJson
          && parsed.data.format !== 'geojson'
        ) {
          const geoJsonPath = join(assetDirectory, 'data.geojson')
          if (!existsSync(geoJsonPath)) continue
          geoJsonBytes = statSync(geoJsonPath).size
        }
        const previewPath = join(assetDirectory, 'preview.geojson')
        const previewBytes = existsSync(previewPath) ? statSync(previewPath).size : 0
        this.assets.set(parsed.data.assetId, {
          asset: parsed.data as MapAsset,
          directory: assetDirectory,
          hasGeoJson,
          storageBytes: sourceBytes + geoJsonBytes + previewBytes,
        })
      } catch {
        // Ignore incomplete/corrupt asset directories and leave them for
        // operator inspection instead of making Runtime startup fail.
      }
    }
  }

  private owned(sessionId: string, assetId: string): FileStoredAsset | undefined {
    const stored = this.assets.get(assetId)
    return stored?.asset.sessionId === sessionId ? stored : undefined
  }

  private readBytes(path: string): Uint8Array | undefined {
    try {
      return Uint8Array.from(readFileSync(path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private openReadableFile(path: string): Readable | undefined {
    try {
      const stats = statSync(path)
      if (!stats.isFile()) return undefined
      return createReadStream(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
}
