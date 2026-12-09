import * as Cesium from 'cesium'
import { validateCesiumToolInput } from 'cesium-mcp-contracts'

import type { BridgeExecutor } from '../bridge.js'

export const internalBridgeExecutors = {
  /** Deliberately not advertised as an MCP command: a user-facing ID override
   * could collide with an unrelated entity. Viewer checkpoint recovery alone
   * can call this after verifying its Runtime-owned entity ID. */
  'session.restoreEntity'(params, bridge) {
    const action = params.action
    const allowed = ['addMarker', 'addPolyline', 'addPolygon', 'addModel']
    if (typeof action !== 'string' || !allowed.includes(action)) {
      return { success: false, error: 'Unsupported scene entity restore action' }
    }
    const entityId = params.entityId
    if (typeof entityId !== 'string' || !entityId || entityId.length > 256) {
      return { success: false, error: 'Invalid stable entity ID' }
    }
    const { action: _action, entityId: _entityId, ...createParams } = params
    const validation = validateCesiumToolInput(action, createParams)
    if (!validation.valid) {
      return { success: false,
        error: 'Invalid restore input: ' + validation.issues.map(issue => issue.path + ' ' + issue.message).join('; ') }
    }
    const typedParams = { ...createParams, entityId }
    const entity = action === 'addMarker' ? bridge.addMarker(typedParams as never)
      : action === 'addPolyline' ? bridge.addPolyline(typedParams as never)
      : action === 'addPolygon' ? bridge.addPolygon(typedParams as never)
      : bridge.addModel(typedParams as never)
    return { success: true, data: { entityId: entity.id } }
  },
  setIonToken(params) {
    Cesium.Ion.defaultAccessToken = params.token as string
    return { success: true, message: 'Cesium Ion access token updated' }
  },
} satisfies Readonly<Record<string, BridgeExecutor>>
