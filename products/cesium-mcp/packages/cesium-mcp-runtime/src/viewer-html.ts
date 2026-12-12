import { viewerButton } from './viewer-ui.js'
import { renderViewerShell } from './viewer-shell.js'
import { VIEWER_CSS } from './viewer-style.js'
import { VIEWER_CORE_SCRIPT } from './viewer-script-core.js'
import { VIEWER_CONNECTION_SCRIPT } from './viewer-script-connection.js'
import { VIEWER_TOOLS_SCRIPT } from './viewer-script-tools.js'
import { VIEWER_RESTORATION_SCRIPT } from './viewer-script-restoration.js'
import { VIEWER_SELECTION_SCRIPT } from './viewer-script-selection.js'
import { VIEWER_IDENTIFY_CLUSTER_SCRIPT } from './viewer-script-identify-cluster.js'
import { VIEWER_DRAWING_SCRIPT } from './viewer-script-drawing.js'
import { VIEWER_DRAWING_EDIT_SCRIPT } from './viewer-script-drawing-edit.js'
import { VIEWER_HISTORY_SCRIPT } from './viewer-script-history.js'
import { VIEWER_DEFAULT_LAYERS_SCRIPT } from './viewer-script-default-layers.js'
import { VIEWER_LAYERS_SCRIPT } from './viewer-script-layers.js'
import { VIEWER_ATTRIBUTE_TABLE_SCRIPT } from './viewer-script-attribute-table.js'
import { VIEWER_BINDINGS_SCRIPT } from './viewer-script-bindings.js'
import { VIEWER_SHARE_SCRIPT } from './viewer-script-share.js'
import { serializeCesiumLayerCapabilities } from 'cesium-mcp-contracts'

/**
 * 内置 Viewer 页面（runtime 在 `GET /` 上服务的那一页）。
 *
 * 这一页是**自包含**的：不经过任何打包流程，直接以字符串形式吐给浏览器。
 * 因此它必须满足两个硬约束：
 *
 * 1. **不能用反引号或 `${}` 字面量** —— 整页活在一个 TS 模板字符串里，任何裸反引号
 *    都会截断模板，任何意外的 `${` 都会被 TS 当成插值。页面内需要拼字符串时一律
 *    用 `+` 拼接。
 * 2. **不能用 Cesium 实体画交互预览** —— `queryEntities` 会遍历
 *    `viewer.entities.values` 以及**所有** `dataSource`（见
 *    `cesium-mcp-bridge/src/commands/entity.ts`）。选区预览若画成实体，就会变成
 *    其他工具的查询结果。所以选框走 HTML/SVG 覆盖层，一个实体都不建。
 *
 * 数值上的取舍：`token` 会被 JSON 序列化后交给页面，`<` 统一转义为 `\u003c`,
 * 避免 token 里的 `</script>` 提前闭合脚本块。
 */

/**
 * Return the shortest longitude interval containing every input longitude.
 * A dateline-crossing interval is represented as west > east.
 */
export function minimalLongitudeBounds(longitudes: number[]): [number, number] {
  if (longitudes.length === 0) throw new Error('至少需要一个经度值')

  const normalized: number[] = []
  for (let index = 0; index < longitudes.length; index++) {
    const longitude = longitudes[index]!
    const wrapped = ((longitude + 180) % 360 + 360) % 360 - 180
    normalized.push(Object.is(wrapped, -0) ? 0 : wrapped)
  }
  if (normalized.length === 1) return [normalized[0]!, normalized[0]!]

  const circular: number[] = []
  for (let index = 0; index < normalized.length; index++) {
    const longitude = normalized[index]!
    circular.push(longitude < 0 ? longitude + 360 : longitude)
  }
  for (let index = 1; index < circular.length; index++) {
    const value = circular[index]!
    let cursor = index - 1
    while (cursor >= 0 && circular[cursor]! > value) {
      circular[cursor + 1] = circular[cursor]!
      cursor--
    }
    circular[cursor + 1] = value
  }

  let largestGap = -1
  let largestGapStart = 0
  for (let index = 0; index < circular.length; index++) {
    const current = circular[index]!
    const next = index === circular.length - 1
      ? circular[0]! + 360
      : circular[index + 1]!
    const gap = next - current
    if (gap > largestGap) {
      largestGap = gap
      largestGapStart = index
    }
  }

  const westValue = circular[(largestGapStart + 1) % circular.length]!
  const eastValue = circular[largestGapStart]!
  const westWrapped = ((westValue + 180) % 360 + 360) % 360 - 180
  const eastWrapped = ((eastValue + 180) % 360 + 360) % 360 - 180
  return [
    Object.is(westWrapped, -0) ? 0 : westWrapped,
    Object.is(eastWrapped, -0) ? 0 : eastWrapped,
  ]
}

/** 页面加载的三条失败路径都写在这里，方便对照浏览器控制台排查。 */


/**
 * 生成内置 Viewer 的整页 HTML。
 *
 * @param token `CESIUM_ION_TOKEN`，为空时不设置 Ion token 且不加载世界地形。
 * @param requiresAuth runtime 配了访问 token 时为 true，页面会先要求输入连接口令。
 * @param tiandituToken `CESIUM_TIANDITU_TOKEN`，配置后默认使用天地图矢量底图与中文注记。
 */
export function getViewerHtml(token: string, requiresAuth: boolean, tiandituToken = '',native=false): string {
  const authMarkup = requiresAuth
    ? '<form id="auth"><label>连接密钥<input id="auth-token" type="password" autocomplete="off" required></label>' +
      viewerButton({ type: 'submit', label: '连接', className: 'ui-btn-primary', title: '连接 Viewer' }) +
      '</form>'
    : ''

  const minimalLongitudeBoundsSource = minimalLongitudeBounds.toString()
  const layerTypeRegistry = serializeCesiumLayerCapabilities()
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Cesium MCP 地图查看器</title>
<script src="${native?'/cesium-static/Cesium.js':'https://cesium.com/downloads/cesiumjs/releases/1.145/Build/Cesium/Cesium.js'}"></script>
<link href="${native?'/cesium-static/Widgets/widgets.css':'https://cesium.com/downloads/cesiumjs/releases/1.145/Build/Cesium/Widgets/widgets.css'}" rel="stylesheet">
<script src="/bridge.js"></script>
<style>${VIEWER_CSS}</style>
</head>
<body>
${renderViewerShell(authMarkup)}
<script>
(function () {
  'use strict'

  var TOK = ${JSON.stringify(token).replace(/</g, '\\u003c')}
  var TDT_TOKEN = ${JSON.stringify(tiandituToken).replace(/</g, '\\u003c')}
  var LAYER_TYPE_REGISTRY = ${layerTypeRegistry}
  var UI_TEMPLATES = {
    layerAttributes: ${JSON.stringify(viewerButton({
      label: '属性表',
      className: 'ui-btn-ghost layer-attributes',
      title: '属性表 __LAYER_NAME__',
      ariaControls: 'attributeTable',
      data: { act: 'attributes', id: '__LAYER_ID__' },
    }))},
    layerAdjust: ${JSON.stringify(viewerButton({
      icon: 'settings',
      className: 'ui-btn-ghost layer-adjust',
      title: '调整图层样式',
      iconOnly: true,
      data: { act: 'adjust', id: '__LAYER_ID__' },
    }))},
  }
  var NATIVE_PLUGIN = ${JSON.stringify(native)}
  var nativeTicket = NATIVE_PLUGIN?new URLSearchParams(location.hash.slice(1)).get('nativeTicket'):null
  if(nativeTicket) history.replaceState(null,'',location.pathname+location.search)
  var SESSION = new URLSearchParams(location.search).get('${native?'sessionId':'session'}') || 'default'
  var minimalLongitudeBounds = (${minimalLongitudeBoundsSource})
${VIEWER_CORE_SCRIPT}${VIEWER_CONNECTION_SCRIPT}${VIEWER_RESTORATION_SCRIPT}${VIEWER_TOOLS_SCRIPT}${VIEWER_SELECTION_SCRIPT}${VIEWER_IDENTIFY_CLUSTER_SCRIPT}${VIEWER_DRAWING_SCRIPT}${VIEWER_DRAWING_EDIT_SCRIPT}${VIEWER_DEFAULT_LAYERS_SCRIPT}${VIEWER_LAYERS_SCRIPT}${VIEWER_ATTRIBUTE_TABLE_SCRIPT}${VIEWER_HISTORY_SCRIPT}${VIEWER_BINDINGS_SCRIPT}${native?'':VIEWER_SHARE_SCRIPT}
  ${native?"document.getElementById('shareControl')?.remove()":''}
})()
</script>
</body></html>`
}
