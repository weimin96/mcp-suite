// Export only tracked, allowlisted sources into a fresh directory per product.
// No active checkout/node_modules, git remote, deployment target or service database is reused.
import assert from 'node:assert/strict'
import {exportPluginProject} from './export-plugin-project.mjs'
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {chmod,copyFile,lstat,mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../',import.meta.url)),node=process.execPath
const control='packages/control-contracts',client='packages/control-client',map='packages/map-connection',backup='packages/sqlite-file-backup'
const products={
  openlayers:{tree:'products/openlayers-mcp',extra:[control,client,map,backup,'scripts/openlayers-snapshot.mjs','scripts/verify-sqlite-recovery.mjs'],
    tests:[[node,['--import','tsx','scripts/verify-sqlite-recovery.mjs']],
      [node,['products/openlayers-mcp/scripts/smoke-remote-viewport.mjs']]]},
  'control-plane':{tree:'apps/control-plane',tests:[['npm',['run','test:control-plane']]]},
  cesium:{tree:'products/cesium-mcp',extra:[control,client,map],tests:[
    [node,['scripts/scene-history-restart-smoke.mjs'],'products/cesium-mcp']]},
  modra:{tree:'products/modra',extra:[control,client],tests:[[node,['products/modra/scripts/smoke-version-review.mjs']]]},
}
const [target,...extra]=process.argv.slice(2)
if(extra.length||!['all',...Object.keys(products)].includes(target)){
  console.error('Usage: node scripts/verify-independent-products.mjs <openlayers|cesium|modra|control-plane|all>');process.exit(2)
}
const which=target==='all'?Object.keys(products):[target]
const scratch=await mkdtemp(join(tmpdir(),'mcp-independent-build-'))
const env={PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR??tmpdir(),LANG:'C',CI:'1',
  npm_config_offline:'true',npm_config_audit:'false',npm_config_fund:'false',CARGO_NET_OFFLINE:'true',
  // Both smoke runners get disposable browser sessions. Chrome must not open the macOS keychain.
  AGENT_BROWSER_ALLOWED_DOMAINS:'localhost,127.0.0.1',AGENT_BROWSER_ARGS:'--password-store=basic,--use-mock-keychain'}
for(const k of ['NPM_CONFIG_CACHE','CARGO_HOME','RUSTUP_HOME','AGENT_BROWSER_EXECUTABLE_PATH'])if(process.env[k])env[k]=process.env[k]
// Use the actual build-stage COPY inputs, not a parallel allowlist which could silently
// hide a missing Dockerfile COPY. The recipe currently preserves source-relative paths.
async function controlBuildInputs(){
  const recipe=await readFile(join(root,'apps/control-plane/Dockerfile'),'utf8')
  const [build]=recipe.trim().split(/^FROM\s+/im).slice(1)
  const paths=[]
  for(const line of build.split(/\r?\n/).filter(l=>/^COPY\s/.test(l))){
    const [,src,dest,...extra]=line.trim().split(/\s+/)
    assert.ok(!extra.length&&src&&!src.includes('..')&&!src.startsWith('-')&&dest?.startsWith('./'),'Review unsupported build COPY: '+line)
    const target=dest.slice(2)
    if(src.includes('*')){
      assert.ok(target===''&&src==='package*.json','Unsupported Docker glob: '+line);paths.push(':(top,glob)package*.json')
    }else{
      assert.ok((dest.endsWith('/')?target+basename(src):target)===src,'Build COPY changes layout: '+line);paths.push(src)
    }
  }
  assert.ok(paths.length);return paths
}
function run(cmd,args,cwd,extraEnv={}){
  const result=spawnSync(cmd,args,{cwd,env:{...env,...extraEnv},stdio:'inherit',timeout:10*60_000})
  if(result.error)throw result.error
  assert.equal(result.status,0,cmd+' '+args.join(' ')+' failed'+(result.signal?' ('+result.signal+')':''))
}
try{
  for(const name of which){
    const spec=products[name],cwd=join(scratch,name)
    if(name!=='control-plane')await exportPluginProject(name,cwd);
    else{
    const paths=name==='control-plane'?await controlBuildInputs():['package.json','package-lock.json',spec.tree,...spec.extra]
    const tracked=execFileSync('git',['ls-files','-z','--',...paths],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean)
    for(const rel of tracked){
      const base=basename(rel)
      assert.ok(!rel.split('/').some(p=>['..','dist','target','node_modules','.git'].includes(p)) && (base==='.env.example'||!/^\.env($|\.)/.test(base)) && !/\.(sqlite|sqlite3|db)(-wal|-shm)?$/.test(base),'Unexpected config, state or output in tracked source: '+rel)
      const src=join(root,rel),dest=join(cwd,rel),s=await lstat(src)
      assert.ok(s.isFile()&&!s.isSymbolicLink(),'Refusing non-regular build input: '+rel)
      await mkdir(dirname(dest),{recursive:true});await copyFile(src,dest);await chmod(dest,s.mode&0o777)
    }
    }
    for(const [other,p] of Object.entries(products))if(other!==name)assert.ok(!existsSync(join(cwd,p.tree)))
    console.log('BUILD '+name+' with no other product checkout')
    run('npm',['ci','--offline','--no-audit','--no-fund'],cwd)
    run('npm',['run','build:'+name],cwd)
    run('npm',['run','typecheck:'+name],cwd)
    for(const [cmd,args,subdir] of spec.tests)run(cmd,args,join(cwd,subdir??''),name==='modra'?{
      MODRA_KERNEL_BIN:join(cwd,'products/modra/crates/modra-kernel/target/release/modra-kernel')}: {})
    console.log('PASS isolated '+name+' build, typecheck and functional verification')
  }
}finally{await rm(scratch,{recursive:true,force:true})}
