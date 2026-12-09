import type { BridgeExecutor } from '../bridge.js'
import type {
  AddBarChartLayerParams,
  AddFlowLineLayerParams,
  AddExtrudedPolygonLayerParams,
  AddProportionalSymbolLayerParams,
  AddPulsePointLayerParams,
} from '../types.js'

export const thematicExecutors = {
  async addFlowLineLayer(params, bridge, context = {}) {
    const info = await bridge.addFlowLineLayer(
      params as unknown as AddFlowLineLayerParams,
      context.signal,
    )
    return {
      success: true,
      data: info,
      message: `Flow line layer '${info.name}' added`,
    }
  },
  async addBarChartLayer(params, bridge, context = {}) {
    const info = await bridge.addBarChartLayer(
      params as unknown as AddBarChartLayerParams,
      context.signal,
    )
    return {
      success: true,
      data: info,
      message: `3D bar layer '${info.name}' added`,
    }
  },
  async addPulsePointLayer(params, bridge, context = {}) {
    const info = await bridge.addPulsePointLayer(
      params as unknown as AddPulsePointLayerParams,
      context.signal,
    )
    return {
      success: true,
      data: info,
      message: `Pulse point layer '${info.name}' added`,
    }
  },
  async addProportionalSymbolLayer(params, bridge, context = {}) {
    const info = await bridge.addProportionalSymbolLayer(
      params as unknown as AddProportionalSymbolLayerParams,
      context.signal,
    )
    return {
      success: true,
      data: info,
      message: `Proportional symbol layer '${info.name}' added`,
    }
  },
  async addExtrudedPolygonLayer(params, bridge, context = {}) {
    const info = await bridge.addExtrudedPolygonLayer(
      params as unknown as AddExtrudedPolygonLayerParams,
      context.signal,
    )
    return {
      success: true,
      data: info,
      message: `Extruded polygon layer '${info.name}' added`,
    }
  },
} satisfies Readonly<Record<string, BridgeExecutor>>
