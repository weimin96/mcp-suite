import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCesiumCatalogReader } from './default-layer-catalog.js'
import { createNetworkPolicy } from './network-policy.js'
import { createRuntimeHttpServer } from './index.js'

const tree = {schemaVersion:1,product:'cesium',nodes:[{kind:'layer',id:'streets',name:'Streets',visible:true,opacity:0.5,source:{kind:'xyz',url:'/tiles/{z}/{x}/{y}.png'}}]}
let dir: string
beforeAll(async () => {dir = await mkdtemp(join(tmpdir(),'cesium-default-catalog-'))})
afterAll(async () => {await rm(dir,{recursive:true,force:true})})
describe('Cesium catalog authority selection', () => {
  it('runs fully independently, uses a stable content revision, and rejects unauthorized/local cross-product data', async () => {
    const file = join(dir,'standalone.json')
    await writeFile(file,JSON.stringify(tree))
    const server = createRuntimeHttpServer(createNetworkPolicy({CESIUM_AUTH_TOKEN:'local-only',CESIUM_DEFAULT_LAYER_TREE_FILE:file}))
    await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok))
    try {
      const port = (server.address() as {port:number}).port
      const read = (token?:string) => fetch('http://127.0.0.1:'+port+'/api/default-layers?session=local',token ? {headers:{authorization:'Bearer '+token}} : {})
      expect((await read()).status).toBe(401)
      const valid=await read('local-only');expect(valid.status).toBe(200)
      const a=await valid.json();expect(a.tree).toEqual(tree)
      expect((await (await read('local-only')).json()).revision).toBe(a.revision)
      await writeFile(file,JSON.stringify({...tree,nodes:[]}))
      const b=await (await read('local-only')).json();expect(b.tree.nodes).toEqual([]);expect(b.revision).not.toBe(a.revision)
      await writeFile(file,JSON.stringify({...tree,product:'openlayers'}))
      expect((await read('local-only')).status).toBe(503)
    } finally {await new Promise<void>(ok=>server.close(()=>ok()))}
  })
  it('never consults a valid local file if the control plane has not published anything or rejects the adapter',async()=>{
    const file = join(dir,'must-not-read.json');await writeFile(file,JSON.stringify(tree))
    let status = 204
    const server=createServer((req,res)=>res.writeHead(req.url==='/api/control/v1/default-layers/cesium' ? status : 404).end())
    await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok))
    try {
      const port=(server.address() as {port:number}).port
      const catalog=createCesiumCatalogReader({url:'http://127.0.0.1:'+port,adapterToken:'fixture-adapter'},file)
      expect(await catalog()).toBeNull()
      status=503;await expect(catalog()).rejects.toThrow()
      status=403;await expect(catalog()).rejects.toMatchObject({status:403})
    } finally {await new Promise<void>(ok=>server.close(()=>ok()))}
  })
})
