// The only write-capable GeoServer in this suite is one this process creates.
// No host data directory, Docker socket mount, saved password or existing instance.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomBytes,randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'

const exec=promisify(execFile)
export const IMAGE='docker.osgeo.org/geoserver:2.28.2'
export async function provision(directory,viewerOrigin){
  const context=(await exec('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'])).stdout.trim()
  assert.ok(context.startsWith('unix://')&&(!process.env.DOCKER_HOST||process.env.DOCKER_HOST.startsWith('unix://')),'Expected a local Unix Docker socket; refusing to provision a remote daemon')
  const name='ol-gs-'+randomUUID(),user='qa',password=randomBytes(24).toString('hex')
  const stop=()=>exec('docker',['rm','-fv',name],{timeout:30_000})
  // --pull never: an acceptance run never installs a service or silently downloads images.
  await exec('docker',['run','--pull','never','-d','--name',name,'-p','127.0.0.1::8080','--memory','1500m',
    '-e','GEOSERVER_ADMIN_USER','-e','GEOSERVER_ADMIN_PASSWORD','-e','SKIP_DEMO_DATA=true',
    '-e','CORS_ENABLED=true','-e','CORS_ALLOWED_ORIGINS='+viewerOrigin,'-e','CORS_ALLOWED_METHODS=GET,HEAD,OPTIONS',
    IMAGE],{env:{...process.env,GEOSERVER_ADMIN_USER:user,GEOSERVER_ADMIN_PASSWORD:password},timeout:90_000})
  try{
    const port=(await exec('docker',['port',name,'8080/tcp'])).stdout.trim()
    assert.match(port,/^127\.0\.0\.1:\d+$/)
    const base='http://'+port+'/geoserver',auth='Basic '+Buffer.from(user+':'+password).toString('base64')
    const end=Date.now()+120_000
    for(;;){
      try{const r=await fetch(base+'/ows?service=WFS&request=GetCapabilities&version=2.0.0',{signal:AbortSignal.timeout(2500)})
        if(r.ok&&(await r.text()).includes('WFS_Capabilities'))break
      }catch{/* The servlet is starting. A bounded deadline below is authoritative. */}
      if(Date.now()>end)throw new Error('Local GeoServer did not become ready after 120s')
      await sleep(500)
    }
    async function admin(path,method,type,body){
      const r=await fetch(base+'/rest/'+path,{method,body,redirect:'error',signal:AbortSignal.timeout(30_000),
        headers:{authorization:auth,'content-type':type}})
      if(!r.ok)throw new Error('Test fixture setup: '+method+' '+path+' returned '+r.status)
      await r.arrayBuffer()
    }
    await exec('python3',[fileURLToPath(new URL('../test-fixtures/geoserver/shapes.py',import.meta.url)),directory])
    await admin('workspaces','POST','application/json',JSON.stringify({workspace:{name:'olqa'}}))
    for(const id of ['sites','roads','areas']){
      await admin('workspaces/olqa/datastores/'+id+'/file.shp','PUT','application/zip',await readFile(join(directory,id+'.zip')))
    }
    return {url:base+'/ows',stop}
  }catch(e){await stop();throw e}
}
