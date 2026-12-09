import type { BridgeExecutor } from '../bridge.js'
import type { HighlightParams, MeasureParams, SelectByAreaParams } from '../types.js'

export const interactionExecutors = {
  async screenshot(params, bridge, context = {}) {
    const result = await bridge.screenshot(
      context.signal,
      (params as { full?: boolean }).full ? 0 : undefined,
    )
    return {
      success: true,
      data: result,
      message: 'Screenshot captured',
    }
  },
  highlight(params, bridge) {
    const input = params as unknown as HighlightParams
    bridge.highlight(input)
    return {
      success: true,
      message: input.clear ? 'Highlight cleared' : 'Features highlighted',
    }
  },
  measure(params, bridge) {
    const result = bridge.measure(params as unknown as MeasureParams)
    return {
      success: true,
      data: result,
      message: `Measurement complete: ${result.value} ${result.unit}`,
    }
  },
  selectByArea(params, bridge) {
    const result = bridge.selectByArea(params as unknown as SelectByAreaParams)
    const summary = `Selected ${result.matchedCount} of ${result.scannedCount} features`
    return {
      success: true,
      data: result,
      message: result.truncated ? `${summary} (truncated)` : summary,
    }
  },
} satisfies Readonly<Record<string, BridgeExecutor>>
