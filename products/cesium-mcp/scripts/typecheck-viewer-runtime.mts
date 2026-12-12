import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import ts from 'typescript'

import { VIEWER_BINDINGS_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-bindings.ts'
import { VIEWER_CONNECTION_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-connection.ts'
import { VIEWER_CORE_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-core.ts'
import { VIEWER_DEFAULT_LAYERS_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-default-layers.ts'
import { VIEWER_LAYERS_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-layers.ts'
import { VIEWER_ATTRIBUTE_TABLE_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-attribute-table.ts'
import { VIEWER_SELECTION_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-selection.ts'
import { VIEWER_IDENTIFY_CLUSTER_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-identify-cluster.ts'
import { VIEWER_DRAWING_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-drawing.ts'
import { VIEWER_DRAWING_EDIT_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-drawing-edit.ts'
import { VIEWER_HISTORY_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-history.ts'
import { VIEWER_TOOLS_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-tools.ts'
import { VIEWER_RESTORATION_SCRIPT } from '../packages/cesium-mcp-runtime/src/viewer-script-restoration.ts'

const executable = [
  VIEWER_CORE_SCRIPT,
  VIEWER_CONNECTION_SCRIPT,
  VIEWER_RESTORATION_SCRIPT,
  VIEWER_TOOLS_SCRIPT,
  VIEWER_SELECTION_SCRIPT,
  VIEWER_IDENTIFY_CLUSTER_SCRIPT,
  VIEWER_DRAWING_SCRIPT,
  VIEWER_DRAWING_EDIT_SCRIPT,
  VIEWER_HISTORY_SCRIPT,
  VIEWER_DEFAULT_LAYERS_SCRIPT,
  VIEWER_LAYERS_SCRIPT,
  VIEWER_ATTRIBUTE_TABLE_SCRIPT,
  VIEWER_BINDINGS_SCRIPT,
].join('\n')

const bootstrap = `
(function () {
  'use strict'
  var TOK = ''
  var TDT_TOKEN = ''
  var LAYER_TYPE_REGISTRY = []
  var UI_TEMPLATES = { layerFileIcon: '', layerAdjust: '', layerAttributes: '' }
  var SESSION = 'typecheck-session'
  var nativeTicket = null
  var NATIVE_PLUGIN = false
  var minimalLongitudeBounds = function (longitudes) {
    return [longitudes[0] || 0, longitudes[longitudes.length - 1] || 0]
  }
${executable}
})()
`

const globals = `
declare const Cesium: any
declare const CesiumMcpBridge: any
declare const window: any
declare const document: any
declare const location: any
declare const navigator: any
declare const URL: any
declare const URLSearchParams: any
declare const TextEncoder: any
declare const WebSocket: any
declare const FormData: any
declare const XMLHttpRequest: any
declare const Blob: any
declare const FileReader: any
declare const Image: any
declare const CSS: any
declare const fetch: any
declare const btoa: any
declare const atob: any
declare const requestAnimationFrame: any
declare const cancelAnimationFrame: any
declare const setTimeout: any
declare const clearTimeout: any
declare const setInterval: any
declare const clearInterval: any
declare const encodeURIComponent: any
declare const decodeURIComponent: any
declare const console: any
`

const directory = mkdtempSync(join(tmpdir(), 'cesium-viewer-typecheck-'))
const sourcePath = join(directory, 'viewer-runtime.js')
const globalsPath = join(directory, 'viewer-globals.d.ts')
writeFileSync(sourcePath, bootstrap, 'utf8')
writeFileSync(globalsPath, globals, 'utf8')

try {
  const program = ts.createProgram([globalsPath, sourcePath], {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: true,
    noEmit: true,
    strict: false,
    noImplicitAny: false,
    skipLibCheck: true,
    types: [],
    lib: ['lib.es2020.d.ts'],
  })
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length > 0) {
    const host: ts.FormatDiagnosticsHost = {
      getCanonicalFileName: fileName => fileName,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => '\n',
    }
    process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, host))
    process.exitCode = 1
  } else {
    console.log('[viewer-typecheck] executable Viewer script passed TypeScript checked-JS validation')
  }
} finally {
  rmSync(directory, { recursive: true, force: true })
}
