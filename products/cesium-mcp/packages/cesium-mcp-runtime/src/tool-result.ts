import type { CallToolResult } from '@modelcontextprotocol/server'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isBridgeFailure(value: unknown): boolean {
  return isRecord(value) && value.success === false
}

export function markToolResultError(result: CallToolResult): CallToolResult {
  if (result.isError) return result
  if (isBridgeFailure(result.structuredContent)) return { ...result, isError: true }

  const text = result.content.find(item => item.type === 'text')?.text
  if (!text) return result
  try {
    return isBridgeFailure(JSON.parse(text) as unknown)
      ? { ...result, isError: true }
      : result
  } catch {
    return result
  }
}

/**
 * Keep legacy text content while exposing the same JSON object through MCP's
 * structured result channel.
 */
export function attachStructuredContent(result: CallToolResult): CallToolResult {
  const normalized = markToolResultError(result)
  if (normalized.structuredContent !== undefined) return normalized

  const text = normalized.content.find(item => item.type === 'text')?.text
  if (!text) return normalized

  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed)
      ? {
          ...normalized,
          structuredContent: parsed,
        }
      : normalized
  } catch {
    return normalized
  }
}
