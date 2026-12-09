import { describe, expect, it } from 'vitest'

import { attachStructuredContent, isBridgeFailure, markToolResultError } from './tool-result.js'

describe('attachStructuredContent', () => {
  it('mirrors JSON object text into structuredContent', () => {
    const result = attachStructuredContent({
      content: [{ type: 'text', text: '{"success":true,"message":"done"}' }],
    })

    expect(result).toEqual({
      content: [{ type: 'text', text: '{"success":true,"message":"done"}' }],
      structuredContent: { success: true, message: 'done' },
    })
  })

  it('preserves explicitly authored structured content and image blocks', () => {
    const result = attachStructuredContent({
      content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      structuredContent: {
        success: true,
        data: {
          dataUrl: 'data:image/png;base64,abc',
          width: 800,
          height: 600,
        },
      },
    })

    expect(result.structuredContent).toMatchObject({
      success: true,
      data: { width: 800, height: 600 },
    })
    expect(result.content[0]?.type).toBe('image')
  })

  it('does not invent structured content for plain text or array JSON', () => {
    expect(attachStructuredContent({
      content: [{ type: 'text', text: 'done' }],
    })).not.toHaveProperty('structuredContent')
    expect(attachStructuredContent({
      content: [{ type: 'text', text: '[1,2,3]' }],
    })).not.toHaveProperty('structuredContent')
  })

  it('marks Bridge success=false as an MCP error consistently', () => {
    const result = attachStructuredContent({
      content: [{ type: 'text', text: '{"success":false,"error":"render failed"}' }],
    })

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { success: false, error: 'render failed' },
    })
    expect(isBridgeFailure(result.structuredContent)).toBe(true)
  })

  it('marks Runtime-only JSON failures without adding structured content', () => {
    const result = markToolResultError({
      content: [{ type: 'text', text: '{"success":false,"error":"clear failed"}' }],
    })

    expect(result).toMatchObject({ isError: true })
    expect(result).not.toHaveProperty('structuredContent')
  })
})
