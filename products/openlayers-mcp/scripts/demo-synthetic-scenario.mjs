// Interactive, disposable local map; use smoke-synthetic-scenario.mjs for unattended checks.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {startSyntheticWfs} from '../test-fixtures/synthetic-scenario/wfs.mjs'
import {callSyntheticTool, readSyntheticScenario} from './synthetic-tools.mjs'

const here = url => fileURLToPath(new URL(url, import.meta.url))
const host = '127.0.0.1', session = 'synthetic'
const cli = here('../apps/runtime/dist/cli.js'), bundle = here('../apps/viewer/dist/')
const palette = {districts:'#37a384', road:'#ab6523', residents:'#2664b4', services:'#ae3b66'}
const done = new AbortController()
let child, exited, wfs, tmp
const stop = () => done.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

async function selectPort() {
  const probe = createServer().listen(0, host)
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve, reject) => probe.close(e => e ? reject(e) : resolve()))
  return port
}

async function stageViewer(dir, origin) {
  await mkdir(join(dir, 'assets'), {recursive:true})
  // Copy only built viewer code and CSS, never the operator's public catalog or arbitrary files.
  for (const file of await readdir(join(bundle, 'assets'), {withFileTypes:true})) {
    if (file.isFile() && /^[\w-]+-[\w-]{8,32}\.(?:js|css)$/.test(file.name))
      await copyFile(join(bundle,'assets',file.name),join(dir,'assets',file.name))
  }
  const wfsOrigin = new URL(wfs.url).origin
  const csp = ["default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self'", "connect-src 'self' " + origin.replace('http:','ws:') + ' ' + wfsOrigin,
    "object-src 'none'", "base-uri 'none'", "form-action 'none'"].join('; ')
  const html = await readFile(join(bundle, 'index.html'), 'utf8')
  if (!html.includes('<head>')) throw Error('找不到 Viewer 页面头部，不能安全限制网络请求')
  await writeFile(join(dir,'index.html'),html.replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="' + csp + '">'))
  await writeFile(join(dir,'business-layers.json'),JSON.stringify([{id:'residents-live',name:'模拟需求点（只读 WFS）',
    kind:'wfs',url:wfs.url,typeName:wfs.typeNames.residents}]))
}

async function run() {
  if (process.argv.length !== 2) throw Error('用法：node products/openlayers-mcp/scripts/demo-synthetic-scenario.mjs（不接受数据库或服务地址）')
  const {manifest, layers} = await readSyntheticScenario()
  tmp = await mkdtemp(join(tmpdir(), 'ol-synthetic-demo-'))
  wfs = await startSyntheticWfs()
  const port = await selectPort(), origin = 'http://' + host + ':' + port
  const db = join(tmp, 'map.sqlite'), viewer = join(tmp, 'viewer')
  const privateCli = join(tmp, 'app/runtime/dist/cli.mjs')
  await mkdir(join(tmp,'app/runtime/dist'), {recursive:true})
  // The compiled Runtime resolves its product .env relative to itself. Stage it outside
  // the checkout so even an existing developer configuration cannot affect this demo.
  await copyFile(cli, privateCli)
  await symlink(here('../../../node_modules'), join(tmp,'node_modules'), 'dir')
  await stageViewer(viewer, origin)
  if (done.signal.aborted) return
  child = spawn(process.execPath, [privateCli], {cwd:tmp, stdio:['ignore','ignore','pipe'], env:{
    HOME:tmp, NODE_ENV:'production', OPENLAYERS_HOST:host, OPENLAYERS_RUNTIME_PORT:String(port),
    OPENLAYERS_VIEWER_ORIGIN:origin, OPENLAYERS_VIEWER_DIST:viewer, OPENLAYERS_STATE_PATH:db,
  }})
  let listening = false, tail = ''
  const lines = createInterface({input:child.stderr})
  lines.on('line', line => {
    if (line === '[openlayers-mcp] Runtime listening at ' + origin) listening = true
    tail = (tail + '\n' + line).slice(-1600)
  })
  let childError
  child.once('error', e => { childError = e; stop() })
  exited = once(child,'close').then(([code, signal]) => {
    if (!done.signal.aborted) { childError = Error('演示 Runtime 提前退出：' + (signal ?? code) + tail); stop() }
  }, e => { childError = e; stop() })
  const deadline = Date.now() + 15_000
  while (!listening && !done.signal.aborted) {
    if (Date.now() > deadline) throw Error('等待演示 Runtime 监听超时' + tail)
    await sleep(100)
  }
  if (childError) throw childError
  if (done.signal.aborted) return
  console.log('Viewer: ' + origin + '/?sessionId=' + session + '\nMCP: ' + origin + '/mcp?sessionId=' + session +
    '\nSQLite: ' + db + '\n在浏览器打开 Viewer；首次连接会加载样本。按 Ctrl+C 停止并清理本次演示。')
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  console.log('在另一个仓库根目录终端复用本次地址：\nexport MAP_ORIGIN=' + quote(origin) + ' MAP_DB=' + quote(db))
  const call = async (name, args = {}) => {
    const result = await callSyntheticTool(origin,name,args,session)
    if (result.isError) throw Error(name + ': ' + (result.content?.[0]?.text ?? '工具失败'))
    return result.structuredContent
  }
  while (!done.signal.aborted && !(await call('get_runtime_status')).connected) await sleep(500)
  if (!done.signal.aborted) {
    for (const {id, name} of manifest.layers) {
      if (done.signal.aborted) return
      const data = layers.get(id)
      const loaded = await call('add_geojson_layer', {id, name, data, color:palette[id]})
      if (loaded.layerId !== id || loaded.featureCount !== data.features.length) throw Error('导入计数不符：' + id)
    }
    await call('set_view', manifest.view)
    console.log('样本已就绪：四个本地图层已导入。只读 WFS 可在「业务图源」中另外添加。')
  }
  // No reseeding on reconnection, or after the user deliberately edits or removes a layer.
  if (!done.signal.aborted) await once(done.signal,'abort')
  if (childError) throw childError
}

try { await run() }
catch (error) { if (!done.signal.aborted || !['AbortError','TimeoutError'].includes(error.name)) {console.error(error.message);process.exitCode = 1} }
finally {
  stop()
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000).unref()
      try {child.kill('SIGTERM'); await exited} finally {clearTimeout(timer)}
    }
  } finally {
    try {if (wfs) await wfs.close()} finally {if (tmp) await rm(tmp, {recursive:true, force:true})}
  }
}
