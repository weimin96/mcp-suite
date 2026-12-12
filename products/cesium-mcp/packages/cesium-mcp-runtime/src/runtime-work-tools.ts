import type { CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'

import type { WorkService } from './work-service.js'
import { WorkStoreError } from './work-store.js'
import type { RuntimeToolRegistry } from './runtime-tool-registry.js'

export const CESIUM_WORK_TOOL_NAMES = [
  'work_list',
  'work_get',
  'work_save',
  'work_open',
  'work_share',
] as const

export interface RuntimeWorkToolDependencies {
  workService?: WorkService
  resolveSpaceId: () => string
  resolveSessionId: (paramSessionId?: string) => string
  scopeSession?: (externalId:string)=>string
  refreshSession?: (sessionId: string) => Promise<string[]>
}

function textResult(value: unknown): CallToolResult {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  }
}

function failure(error: unknown): CallToolResult {
  const message = error instanceof WorkStoreError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error)
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: message }) }],
    isError: true,
  }
}

export function registerRuntimeWorkToolDefinitions(
  dependencies: RuntimeWorkToolDependencies,
  { localeKey, registerTool }: Pick<RuntimeToolRegistry, 'localeKey' | 'registerTool'>,
): void {
  const zh = localeKey === 'zh-CN'
  const missing = () => {
    throw new WorkStoreError(503, zh
      ? '作品持久化未配置：需要设置 CESIUM_STATE_DIR'
      : 'Work persistence is not configured: CESIUM_STATE_DIR is required')
  }
  const service = () => dependencies.workService ?? missing()

  registerTool(
    'work_list',
    zh
      ? '列出当前 Space 的持久作品及其不可变版本。作品与版本独立保存在 CESIUM_STATE_DIR/works，不受普通地图会话 TTL 清理影响。'
      : 'List persistent Works and their immutable versions in the current Space. Works live under CESIUM_STATE_DIR/works and are not removed by normal map-session TTL cleanup.',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: zh ? '作品列表' : 'Work List' },
    async () => {
      try {
        return textResult({ success: true, works: service().list(dependencies.resolveSpaceId()) })
      } catch (error) {
        return failure(error)
      }
    },
  )

  registerTool(
    'work_get',
    zh
      ? '读取作品元数据和版本列表；指定 revision 时返回该不可变版本的场景摘要。'
      : 'Read Work metadata and its version list; a revision also returns that immutable version summary.',
    {
      workId: z.string().uuid(),
      revision: z.number().int().min(1).optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: zh ? '读取作品' : 'Get Work' },
    async params => {
      try {
        const input = params as { workId: string; revision?: number }
        const work = service().summary(input.workId, dependencies.resolveSpaceId())
        if (input.revision === undefined) {
          return textResult({ success: true, work })
        }
        const detail = service().get(input.workId, input.revision, dependencies.resolveSpaceId())
        return textResult({
          success: true,
          work: {
            ...work,
            versions: work.versions.filter(version => version.revision === input.revision),
          },
          version: detail.version,
          state: {
            revision: detail.snapshot.state.revision,
            layerCount: detail.snapshot.state.layers.length,
            noteCount: detail.snapshot.state.notes.length,
            assetCount: detail.snapshot.assets.length,
          },
        })
      } catch (error) {
        return failure(error)
      }
    },
  )

  registerTool(
    'work_save',
    zh
      ? '把当前地图会话的场景、备注和所有图层引用资产复制为新的不可变作品版本。省略 workId 时创建新作品；重复保存相同内容不会产生新版本。'
      : 'Copy the current map session scene, notes and every layer-referenced asset into a new immutable Work version. Omit workId to create a Work; saving identical content does not create another version.',
    {
      workId: z.string().uuid().optional(),
      title: z.string().trim().min(1).max(120).optional(),
      source: z.enum(['ai', 'manual']).optional(),
      sessionId: z.string().min(1).max(256).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: zh ? '保存作品' : 'Save Work' },
    async params => {
      try {
        const input = params as { workId?: string; title?: string; source?: 'ai' | 'manual'; sessionId?: string }
        const sessionId = dependencies.resolveSessionId(input.sessionId)
        await dependencies.refreshSession?.(sessionId)
        const result = service().save({
          spaceId: dependencies.resolveSpaceId(),
          sessionId,
          ...(input.workId ? { workId: input.workId } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          source: input.source ?? 'ai',
        })
        return textResult({ success: true, ...result, workId: result.work.workId, revision: result.version.revision })
      } catch (error) {
        return failure(error)
      }
    },
  )

  registerTool(
    'work_open',
    zh
      ? '把指定作品的不可变版本恢复到一个新的地图会话，并复制其全部资产。返回新的 sessionId，可继续在该会话上编辑。'
      : 'Restore an immutable Work version into a new map session and copy all of its assets. Returns the new sessionId for continued editing.',
    {
      workId: z.string().uuid(),
      revision: z.number().int().min(1).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: zh ? '打开作品' : 'Open Work' },
    async params => {
      try {
        const input = params as { workId: string; revision?: number }
        const opened = await service().open(input.workId, input.revision, dependencies.resolveSpaceId(),dependencies.scopeSession)
        return textResult({ success: true, ...opened, work: opened.work, revision: opened.revision })
      } catch (error) {
        return failure(error)
      }
    },
  )

  registerTool(
    'work_share',
    zh
      ? '为作品的一个固定版本创建匿名只读分享链接。链接只包含公开页面和分享凭证，不包含实时会话数据。'
      : 'Create an anonymous read-only share link for a fixed Work revision. The link points at the immutable copy, never a live session.',
    {
      workId: z.string().uuid(),
      revision: z.number().int().min(1).optional(),
      title: z.string().trim().min(1).max(120).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: zh ? '分享作品版本' : 'Share Work Revision' },
    async params => {
      try {
        const input = params as { workId: string; revision?: number; title?: string; expiresAt?: string | null }
        const shared = await service().share({
          spaceId: dependencies.resolveSpaceId(),
          workId: input.workId,
          ...(input.revision !== undefined ? { revision: input.revision } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        })
        const { issuedToken, ...visible } = shared
        return textResult({ success: true, ...visible, token: issuedToken })
      } catch (error) {
        return failure(error)
      }
    },
  )
}
