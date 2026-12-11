import type { IncomingMessage, ServerResponse } from 'node:http'

import { ControlError, introspectShareLink, type ControlConfig } from '@mcp-suite/control-client'

import { requestCredential } from './network-policy.js'
import { getShareViewerHtml } from './share-viewer.js'
import { WorkStoreError, type WorkVersionDetail } from './work-store.js'
import type { WorkStore } from './work-store.js'

const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

export interface ShareHttpDependencies {
  workStore?: WorkStore
  control: ControlConfig | null
  tiandituToken?: string
}

export interface ShareHttpResult {
  handled: boolean
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function fail(res: ServerResponse, status: number, message: string): void {
  json(res, status, { error: message })
}

function shareTokenFrom(req: IncomingMessage): string | undefined {
  const candidate = requestCredential(req)
  return candidate && SHARE_TOKEN_PATTERN.test(candidate) ? candidate : undefined
}

function errorStatus(error: unknown): number {
  if (error instanceof WorkStoreError) return error.status
  if (error instanceof ControlError) {
    if (error.status === 404) return 404
    if (error.status === 400) return 400
    return 503
  }
  return 503
}

function errorMessage(error: unknown): string {
  if (error instanceof WorkStoreError || error instanceof ControlError) return error.message
  return '分享服务暂时不可用'
}

export function createShareHttpHandler(dependencies: ShareHttpDependencies) {
  const { workStore, control } = dependencies
  const shareHtml = getShareViewerHtml({ tiandituToken: dependencies.tiandituToken })

  async function introspect(token: string) {
    if (!control) throw new WorkStoreError(503, '分享服务未配置')
    return introspectShareLink(control, 'cesium', token)
  }

  async function resolveActive(token: string): Promise<WorkVersionDetail> {
    if (!workStore) throw new WorkStoreError(503, '作品持久化未配置')
    const result = await introspect(token)
    if (result.share.status !== 'active' || !result.snapshotRef || !result.snapshotDigest) {
      throw new WorkStoreError(410, '分享链接已失效')
    }
    return workStore.openSnapshot(result.snapshotRef, result.snapshotDigest)
  }

  async function handleSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    const token = shareTokenFrom(req)
    if (!token) {
      fail(res, 401, '分享凭证无效')
      return
    }
    try {
      if (!workStore) throw new WorkStoreError(503, '作品持久化未配置')
      const introspection = await introspect(token)
      if (introspection.share.status !== 'active' || !introspection.snapshotRef || !introspection.snapshotDigest) {
        throw new WorkStoreError(410, '分享链接已失效')
      }
      const detail = workStore.openSnapshot(introspection.snapshotRef, introspection.snapshotDigest)
      const assets = new Map(detail.snapshot.assets.map(entry => [entry.asset.assetId, entry.asset]))
      const layers = detail.snapshot.state.layers.map(layer => {
        const asset = layer.dataRefId ? assets.get(layer.dataRefId) : undefined
        return {
          id: layer.id,
          ...(layer.name ? { name: layer.name } : {}),
          ...(layer.type ? { type: layer.type } : {}),
          ...(layer.visible !== undefined ? { visible: layer.visible } : {}),
          ...(layer.color ? { color: layer.color } : {}),
          ...(layer.style ? { style: structuredClone(layer.style) } : {}),
          ...(layer.labelField ? { labelField: layer.labelField } : {}),
          ...(layer.labelStyle ? { labelStyle: structuredClone(layer.labelStyle) } : {}),
          ...(layer.cluster ? { cluster: structuredClone(layer.cluster) } : {}),
          ...(asset
            ? {
                assetId: asset.assetId,
                format: asset.format,
                assetPath: `/api/share/assets/${encodeURIComponent(asset.assetId)}/data.geojson`,
              }
            : { format: 'missing' }),
        }
      })
      json(res, 200, {
        share: {
          title: introspection.share.title,
          revision: introspection.share.revision,
          status: introspection.share.status,
          capabilities: [...introspection.share.capabilities],
          createdAt: introspection.share.createdAt,
        },
        work: {
          workId: detail.work.workId,
          title: detail.work.title,
          headRevision: detail.work.headRevision,
        },
        lastView: detail.snapshot.state.lastView ?? null,
        layers,
        entities: detail.snapshot.state.entities ?? [],
      })
    } catch (error) {
      fail(res, errorStatus(error), errorMessage(error))
    }
  }

  async function handleAsset(req: IncomingMessage, res: ServerResponse, assetId: string): Promise<void> {
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    const token = shareTokenFrom(req)
    if (!token) {
      fail(res, 401, '分享凭证无效')
      return
    }
    try {
      const detail = await resolveActive(token)
      const asset = workStore!.readAsset(detail, assetId)
      if (!asset || !asset.geoJsonBytes) {
        fail(res, 404, '分享资产不存在')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/geo+json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      })
      res.end(Buffer.from(asset.geoJsonBytes))
    } catch (error) {
      fail(res, errorStatus(error), errorMessage(error))
    }
  }

  return async function handleShareHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<ShareHttpResult> {
    if (req.method === 'GET' && pathname === '/share') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      })
      res.end(shareHtml)
      return { handled: true }
    }
    if (pathname === '/api/share/session') {
      await handleSession(req, res)
      return { handled: true }
    }
    const assetMatch = pathname.match(/^\/api\/share\/assets\/([^/]+)\/data\.geojson$/)
    if (assetMatch) {
      let assetId: string
      try {
        assetId = decodeURIComponent(assetMatch[1]!)
      } catch {
        fail(res, 400, '无效的资产路径')
        return { handled: true }
      }
      if (!assetId || assetId.includes('/') || assetId.includes('..')) {
        fail(res, 400, '无效的资产路径')
        return { handled: true }
      }
      await handleAsset(req, res, assetId)
      return { handled: true }
    }
    return { handled: false }
  }
}
