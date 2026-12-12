import assert from 'node:assert/strict'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { strFromU8, unzipSync } from 'fflate'
import { ArtifactStore } from '../src/artifacts.ts'
import { presentationSchema } from '../src/presentation-schema.ts'
import { createPptx, pptxMimeType } from '../src/pptx.ts'
import { createPptMcpHandler, startPptServer } from '../src/server.ts'

const outline = {
  title: '季度进展 & 计划',
  theme: 'dark',
  aspectRatio: '4:3',
  slides: [{ title: '季度进展', body: '工程研发 <业务>' }, { title: '工作计划', bullets: ['优先级评审', '支持多语言'] }],
}

function verifyPresentation(bytes) {
  const archive = unzipSync(bytes)
  const xml = name => strFromU8(archive[name])
  assert.match(xml('[Content_Types].xml'), /presentation\.main\+xml/)
  assert.match(xml('docProps/core.xml'), /<dc:title>季度进展 &amp; 计划<\/dc:title>/)
  assert.equal([...xml('ppt/presentation.xml').matchAll(/<p:sldId /g)].length, 2)
  assert.match(xml('ppt/presentation.xml'), /<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/)
  assert.match(xml('ppt/slides/slide1.xml'), /<a:srgbClr val="132536"/)
  assert.match(xml('ppt/slides/slide1.xml'), /<a:t [^>]*>工程研发 &lt;业务&gt;<\/a:t>/)
  assert.match(xml('ppt/slides/slide2.xml'), /<a:buChar char="•"\/>/)
  assert.match(xml('ppt/slides/slide2.xml'), /<a:t [^>]*>支持多语言<\/a:t>/)
}

test('the default presentation is widescreen and extra input and invalid XML characters are rejected', () => {
  const args = presentationSchema.parse({ title: '报告', slides: [{ title: '简报' }] })
  const archive = unzipSync(createPptx(args))
  assert.match(strFromU8(archive['ppt/presentation.xml']), /<p:sldSz cx="12192000" cy="6858000"/)
  assert.match(strFromU8(archive['ppt/slides/slide1.xml']), /<a:srgbClr val="F7FAFA"/)
  assert.equal(presentationSchema.safeParse({ ...outline, path: '/tmp/report.pptx' }).success, false)
  assert.equal(presentationSchema.safeParse({ ...outline, title: '标题\u0000' }).success, false)
  assert.equal(presentationSchema.safeParse({ ...outline, slides: Array(25).fill(outline.slides[0]) }).success, false)
  assert.equal(presentationSchema.safeParse({ ...outline, theme: 'invalid' }).success, false)
  assert.equal(presentationSchema.safeParse({ ...outline, aspectRatio: '2:1' }).success, false)
})

test('legacy Streamable HTTP MCP SDK creates and retrieves a real PPTX and protects each artifact', async t => {
  const store = new ArtifactStore()
  const handler = createPptMcpHandler(store)
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  })
  const client = new Client({ name: 'ppt-mcp-test', version: '1.0.0' })
  t.after(async () => {
    await client.close()
    await handler.close()
    store.close()
  })
  await client.connect(transport, { versionNegotiation: { mode: 'legacy' } })
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['create_presentation', 'get_presentation'])

  const create = args => client.callTool({ name: 'create_presentation', arguments: args })
  const get = args => client.callTool({ name: 'get_presentation', arguments: args })
  const first = await create(outline)
  assert.equal(first.isError, undefined)
  const { artifactId, artifactKey, sizeBytes, slideCount, mimeType } = first.structuredContent
  assert.equal(slideCount, 2)
  assert.equal(mimeType, pptxMimeType)
  assert.ok(sizeBytes > 0 && sizeBytes <= 256 * 1024)
  const second = await create(outline)
  assert.notEqual(second.structuredContent.artifactId, artifactId)
  assert.notEqual(second.structuredContent.artifactKey, artifactKey)

  const denied = await get({ artifactId, artifactKey: second.structuredContent.artifactKey })
  assert.equal(denied.isError, true)
  assert.ok(denied.content.every(item => item.type !== 'resource'))
  const result = await get({ artifactId, artifactKey })
  assert.equal(result.isError, undefined)
  const [file] = result.content
  assert.equal(file.type, 'resource')
  assert.equal(file.resource.mimeType, pptxMimeType)
  assert.equal(result.structuredContent.artifactKey, undefined)
  const bytes = Buffer.from(file.resource.blob, 'base64')
  assert.equal(bytes.byteLength, sizeBytes)
  verifyPresentation(bytes)

  const invalid = await create({ ...outline, slides: [] })
  assert.equal(invalid.isError, true)
})

test('artifact capacity and lifetime are bounded within one runtime', t => {
  const store = new ArtifactStore()
  const anotherStore = new ArtifactStore()
  t.after(() => {
    store.close()
    anotherStore.close()
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const input = presentationSchema.parse({ title: '项目汇报', slides: [{ title: '进度' }] })
  const { info, artifactKey } = store.create(input)
  assert.ok(store.get(info.artifactId, artifactKey))
  assert.equal(anotherStore.get(info.artifactId, artifactKey), undefined)
  for (let i = 1; i < 64; i++) assert.ok(store.create(input).info)
  assert.match(store.create(input).error, /storage is full/)
  t.mock.timers.tick(10 * 60 * 1000)
  assert.equal(store.get(info.artifactId, artifactKey), undefined)
  assert.ok(store.create(input).info)
})

test('runtime refuses to start without a configured Bearer token', async () => {
  for (const token of ['', 'token with spaces', 'first,second']) {
    await assert.rejects(startPptServer({ host: '127.0.0.1', port: 0, token }), /MCP_UPSTREAM_TOKEN/)
  }
})

test('persistent artifact database survives server restart and expires without retaining plaintext keys', async t => {
  const {mkdtemp,rm,readFile}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const dir=await mkdtemp(join(tmpdir(),'ppt-persistent-'))
  const token='persistent-test-token'
  let runtime
  t.after(async()=>{await runtime?.close();await rm(dir,{recursive:true,force:true})})
  const create=async()=>{
    const client=new Client({name:'ppt-persistent-fixture',version:'1.0.0'})
    try{
      await client.connect(new StreamableHTTPClientTransport(new URL(runtime.origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}),{versionNegotiation:{mode:'legacy'}})
      return (await client.callTool({name:'create_presentation',arguments:outline})).structuredContent
    }finally{await client.close()}
  }
  runtime=await startPptServer({host:'127.0.0.1',port:0,token,artifactDirectory:dir})
  const artifact=await create()
  const download=async(key,auth=token)=>fetch(runtime.origin+artifact.downloadPath,{headers:{Authorization:'Bearer '+auth,'x-ppt-artifact-key':key}})
  const before=Buffer.from(await (await download(artifact.artifactKey)).arrayBuffer())
  verifyPresentation(before)
  await runtime.close();runtime=undefined
  assert.equal((await readFile(join(dir,'artifacts.sqlite'))).includes(Buffer.from(artifact.artifactKey)),false)
  runtime=await startPptServer({host:'127.0.0.1',port:0,token,artifactDirectory:dir})
  assert.equal((await download('A'.repeat(43))).status,404)
  assert.equal((await download(artifact.artifactKey,'wrong-token')).status,401)
  const response=await download(artifact.artifactKey)
  assert.equal(response.status,200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),before)
  await runtime.close();runtime=undefined
  t.mock.timers.enable({apis:['Date'],now:Date.parse(artifact.expiresAt)+1})
  const expired=new ArtifactStore(dir)
  try{assert.equal(expired.get(artifact.artifactId,artifact.artifactKey),undefined)}finally{expired.close()}
})
