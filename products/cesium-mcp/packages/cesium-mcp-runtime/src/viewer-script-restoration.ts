/**
 * Browser-side ownership boundary for Runtime-restored layers.
 *
 * Only layers we have created/reused for Runtime-owned asset intent are pruned.
 * Unmanaged Viewer layers must survive a Runtime snapshot with fewer layers.
 * Kept as checked-JS within the embedded Viewer until its module migration.
 */
export const VIEWER_RESTORATION_SCRIPT = `  // ---------- Runtime 恢复图层所有权 ----------
  var restoredRuntimeLayers = Object.create(null)
  var restoredRuntimeEntities = Object.create(null)

  function rememberRestoredRuntimeEntity(entityId, intentKey) {
    if (typeof entityId !== 'string' || !entityId) return
    restoredRuntimeEntities[entityId] = intentKey || null
  }

  function forgetRestoredRuntimeEntity(entityId) {
    if (typeof entityId === 'string') delete restoredRuntimeEntities[entityId]
  }

  function clearRestoredRuntimeEntities() {
    restoredRuntimeEntities = Object.create(null)
  }

  function reconcileRestoredRuntimeEntities(intents) {
    if (!Array.isArray(intents)) return Promise.resolve()
    var desired = Object.create(null)
    intents.forEach(function (intent) {
      if (intent && typeof intent.entityId === 'string') desired[intent.entityId] = intent
    })
    var chain = Promise.resolve()
    Object.keys(restoredRuntimeEntities).forEach(function (entityId) {
      if (desired[entityId]) return
      chain = chain.then(function () {
        // Never remove an unowned entity. All tracked IDs were either loaded
        // from a Runtime checkpoint or created by a confirmed Runtime command.
        if (!viewer.entities.getById(entityId)) {
          forgetRestoredRuntimeEntity(entityId)
          return null
        }
        return bridge.execute({ action: 'removeEntity', params: { entityId: entityId } }).then(function (result) {
          if (!result || result.success === false) throw new Error('无法清理旧版本实体 ' + entityId)
          forgetRestoredRuntimeEntity(entityId)
        })
      })
    })
    intents.forEach(function (intent) {
      chain = chain.then(function () {
        if (!intent || !intent.entityId) return null
        var createArgs = Object.assign({}, intent.createParams || {}, { entityId: intent.entityId })
        var desiredSignature = JSON.stringify([intent.action, createArgs, intent.updateParams || {}])
        var trackedSignature = restoredRuntimeEntities[intent.entityId]
        var existing = viewer.entities.getById(intent.entityId)
        if (existing && trackedSignature === desiredSignature) return null
        if (existing && trackedSignature === undefined) {
          // An unknown same-ID entity is not ours to replace.
          throw new Error('实体 ID 与非托管对象冲突：' + intent.entityId)
        }
        var cleanup = existing
          ? bridge.execute({ action: 'removeEntity', params: { entityId: intent.entityId } })
          : Promise.resolve({ success: true })
        return cleanup.then(function (removed) {
          if (!removed || removed.success === false) throw new Error('无法替换旧版实体 ' + intent.entityId)
          return bridge.execute({ action: 'session.restoreEntity',
            params: Object.assign({ action: intent.action }, createArgs) })
        }).then(function (created) {
          if (!created || created.success === false || !created.data || created.data.entityId !== intent.entityId) {
            throw new Error('恢复实体失败：' + intent.entityId)
          }
          rememberRestoredRuntimeEntity(intent.entityId, null)
          var updates = intent.updateParams && Object.keys(intent.updateParams).length
            ? bridge.execute({ action: 'updateEntity', params: Object.assign({ entityId: intent.entityId }, intent.updateParams) })
            : Promise.resolve({ success: true })
          return updates.then(function (result) {
            if (!result || result.success === false) throw new Error('恢复实体属性失败：' + intent.entityId)
            rememberRestoredRuntimeEntity(intent.entityId, desiredSignature)
          })
        })
      })
    })
    return chain
  }


  function restoreLayerOrder(savedIds) {
    if (!Array.isArray(savedIds) || savedIds.length < 2) return Promise.resolve()
    return bridge.execute({ action: 'listOrderedLayers', params: {} }).then(function (result) {
      if (!result || result.success === false || !result.data || !Array.isArray(result.data.layers)) {
        throw new Error('无法读取恢复后的图层顺序')
      }
      var groups = Object.create(null)
      savedIds.forEach(function (id) {
        var layer = result.data.layers.find(function (item) { return item.id === id })
        if (!layer || !layer.orderGroup) return
        if (!groups[layer.orderGroup]) groups[layer.orderGroup] = []
        groups[layer.orderGroup].push(layer.id)
      })
      return Object.keys(groups).reduce(function (chain, group) {
        var ids = groups[group]
        if (ids.length < 2) return chain
        return chain.then(function () {
          return bridge.execute({
            action: 'reorderLayers',
            params: { layerIds: ids.slice().reverse() },
          }).then(function (answer) {
            if (!answer || answer.success === false) {
              throw new Error((answer && answer.message) || '恢复图层顺序失败')
            }
          })
        })
      }, Promise.resolve())
    })
  }

  function rememberRestoredRuntimeLayer(desiredId, actualId, assetId) {
    if (typeof desiredId !== 'string' || !desiredId || typeof actualId !== 'string' || !actualId) return
    restoredRuntimeLayers[desiredId] = {
      id: actualId,
      assetId: typeof assetId === 'string' && assetId ? assetId : null,
    }
  }

  function canReuseRestoredRuntimeLayer(layer, current) {
    if (!layer || !current || !layer.assetId) return false
    if (current.dataRefId) return current.dataRefId === layer.assetId
    // Some Cesium renderers omit the asset ID on listLayers. Only trust
    // the Viewer instance's own exact ownership record in that case.
    var tracked = restoredRuntimeLayers[layer.id]
    return Boolean(tracked && tracked.id === current.id && tracked.assetId === layer.assetId)
  }

  function forgetRestoredRuntimeLayer(id) {
    Object.keys(restoredRuntimeLayers).forEach(function (desiredId) {
      if (desiredId === id || restoredRuntimeLayers[desiredId].id === id) {
        delete restoredRuntimeLayers[desiredId]
      }
    })
  }

  function clearRestoredRuntimeLayers() {
    restoredRuntimeLayers = Object.create(null)
  }

  function pruneObsoleteRestoredRuntimeLayers(desiredLayers) {
    // A missing layers field is not an authoritative empty snapshot.
    if (!Array.isArray(desiredLayers)) return Promise.resolve([])
    var desired = Object.create(null)
    desiredLayers.forEach(function (layer) {
      if (layer && typeof layer.id === 'string') desired[layer.id] = true
    })
    var retainedIds = Object.keys(restoredRuntimeLayers)
      .filter(function (id) { return desired[id] })
      .map(function (id) { return restoredRuntimeLayers[id].id })
    var obsolete = Object.keys(restoredRuntimeLayers).filter(function (id) { return !desired[id] })
    if (!obsolete.length) return Promise.resolve([])

    // A fresh list is needed: uploads and user actions can change the Viewer
    // while a restore is loading resources. Never act on a stale initial list.
    return bridge.execute({ action: 'listLayers', params: {} }).then(function (result) {
      if (!result || result.success === false || !result.data || !Array.isArray(result.data.layers)) {
        throw new Error('无法核对旧图层，拒绝确认地图会话恢复成功')
      }
      var present = result.data.layers
      var removed = []
      var chain = Promise.resolve()
      obsolete.forEach(function (desiredId) {
        chain = chain.then(function () {
          var owned = restoredRuntimeLayers[desiredId]
          if (!owned || desired[desiredId]) return
          // An alias is still referenced by a desired layer: keep the Cesium
          // resource and forget only the obsolete logical descriptor.
          if (retainedIds.indexOf(owned.id) >= 0) {
            delete restoredRuntimeLayers[desiredId]
            return
          }
          var current = present.find(function (layer) { return layer.id === owned.id })
          if (!current || (owned.assetId && current.dataRefId && current.dataRefId !== owned.assetId)) {
            // Missing or reused layer ID: do not delete an unrelated resource.
            delete restoredRuntimeLayers[desiredId]
            return
          }
          return bridge.execute({ action: 'removeLayer', params: { id: owned.id } }).then(function (outcome) {
            if (!outcome || outcome.success === false) {
              throw new Error((outcome && (outcome.error || outcome.message)) || '清理已删除图层失败')
            }
            delete restoredRuntimeLayers[desiredId]
            delete layerUiStyles[owned.id]
            hideMapLegend(owned.id)
            removed.push(owned.id)
            present = present.filter(function (layer) { return layer.id !== owned.id })
          })
        })
      })
      return chain.then(function () { return removed })
    })
  }
`
