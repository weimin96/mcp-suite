import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const json=path=>JSON.parse(readFileSync(path,'utf8'));
const install=(cwd,...args)=>execFileSync('npm',[
  'install','--ignore-scripts','--no-audit','--no-fund','--prefer-offline','--no-package-lock','--workspaces=false',...args,
],{cwd,encoding:'utf8',stdio:['ignore','ignore','inherit'],timeout:120000});

export function verifyPackedSDK(out,entries){
  const temp=mkdtempSync(join(tmpdir(),'suite-public-sdk-'));
  try{
    // The simulated application and generated plugin must be siblings. In particular
    // neither may resolve a missing dependency via the repository's node_modules.
    const consumer=join(temp,'consumer'),project=join(temp,'project');
    mkdirSync(consumer);
    writeFileSync(join(consumer,'package.json'),JSON.stringify({name:'sdk-consumer',private:true,type:'module'}));
    const lock=json(resolve('package-lock.json')).packages;
    const packages=entries.map(({filename,sha256})=>{
      const file=join(out,filename);
      assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),sha256,filename);
      return file;
    });
    install(consumer,...packages,'typescript@'+lock['node_modules/typescript'].version,'@types/node@'+lock['node_modules/@types/node'].version);
    const imports=[];
    for(const {name,version} of entries){
      const path=join(consumer,'node_modules',name);
      assert.equal(realpathSync(path),join(realpathSync(consumer),'node_modules',name),name+' resolved outside clean install');
      const pkg=json(join(path,'package.json'));
      assert.equal(pkg.version,version);
      for(const [key,value] of Object.entries(pkg.exports)){
        assert.equal(typeof value.types,'string',name+' '+key+' is missing a types export');
        imports.push(key==='.'?name:name+key.slice(1));
      }
    }
    const runtime=imports.map((name,i)=>'import * as p'+i+' from '+JSON.stringify(name)+';').join('\n');
    const workspace=imports.includes('@mcp-suite/plugin-sdk/workspace')?
      "import {createWorkspaceProducer} from '@mcp-suite/plugin-sdk/workspace'; if(typeof createWorkspaceProducer!=='function')throw Error('Missing workspace producer');":'';
    const telemetry=`
      import {createScopedPluginTelemetry} from '@mcp-suite/plugin-sdk/telemetry';
      const observer = createScopedPluginTelemetry({pluginId:'fixture.consumer',secret:'a'.repeat(64)});
      if (observer.status().mode !== 'off') throw Error('SDK telemetry must opt in');
      await observer.close();
    `;
    writeFileSync(join(consumer,'exports.mjs'),runtime+'\n'+workspace+'\n'+telemetry);
    execFileSync(process.execPath,['exports.mjs'],{cwd:consumer,stdio:'inherit'});
    const checks=`
      import {readDescriptor, createGuestInvoker, startGuest} from '@mcp-suite/plugin-sdk/runner';
      import {withNativePluginFixture} from '@mcp-suite/plugin-sdk/testing';
      import type {PluginHandle} from '@mcp-suite/plugin-sdk';
      async function contract() {
        const descriptor = readDescriptor('runner.json');
        const result = await createGuestInvoker(descriptor)('echo', {text:'sdk'});
        if (!result.isError) result.structuredContent satisfies Record<string, unknown>;
        const started: PluginHandle = await startGuest('runner.json');
        await started.close();
        await withNativePluginFixture({manifestPath:new URL('file:///fixture.json')}, async fixture => {
          const client = await fixture.connect('synthetic-key');
          await fixture.tool(client, 'echo');
          const wire = await fixture.wire(fixture.base);
          wire.status satisfies number;
        });
        // @ts-expect-error: engine is a closed discriminant.
        createGuestInvoker({...descriptor, engine:'arbitrary'});
      }
    `;
    writeFileSync(join(consumer,'consumer.mts'),runtime+'\n'+workspace+'\n'+telemetry+'\n'+checks);
    execFileSync(process.execPath,['node_modules/typescript/bin/tsc','--strict','--noEmit','--module','NodeNext','--target','ES2023','consumer.mts'],{cwd:consumer,stdio:'inherit',timeout:60000});

    const cli=join(consumer,'node_modules/.bin/mcp-plugin');
    const run=(args,env={})=>execFileSync(cli,args,{cwd:consumer,encoding:'utf8',env:{...process.env,...env},timeout:30000});
    run(['create',project,'fixture.independent']);
    install(project);
    assert.equal(JSON.parse(run(['validate',project])).id,'fixture.independent');
    assert.equal(JSON.parse(run(['inspect',project])).network,'private');
    assert.deepEqual(JSON.parse(run(['build',project,'--check'])),{id:'fixture.independent',checked:true,imageBuilt:false});
    const probe=JSON.parse(run(['test',project]));
    assert.ok(probe.tools.some(t=>t.name==='echo'&&t.inputSchema?.properties?.text?.type==='string'));
    assert.ok(probe.resources.some(r=>r.uri==='ui://example/echo.html'));
    assert.equal(probe.uiResources.length,1);
    assert.equal(probe.uiResources[0].uri,'ui://example/echo.html');
    assert.ok(probe.uiResources[0].bytes>0);
    assert.match(probe.uiResources[0].sha256,/^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(probe).includes('<script>'));

    const baseline=join(temp,'probe.json'),candidate=join(temp,'candidate.json');
    writeFileSync(baseline,JSON.stringify(probe));
    assert.equal(JSON.parse(run(['compare',baseline,baseline,'--check'])).requiresReview,false);
    probe.tools[0].inputSchema.required.push('newField');
    writeFileSync(candidate,JSON.stringify(probe));
    const diff=JSON.parse(run(['compare',baseline,candidate]));
    assert.deepEqual(diff.tools.incompatible,['echo']);
    assert.throws(()=>run(['compare',baseline,candidate,'--check']),error=>error.status===2);
    execFileSync(process.execPath,['scripts/smoke-plugin-sdk-lab.mjs','--http-only',cli,project],{stdio:'inherit',timeout:30000});

    const pair=generateKeyPairSync('ed25519'),signing=join(temp,'private.pem'),signed=join(temp,'release.mcpplug');
    writeFileSync(signing,pair.privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600});
    const remote=join(temp,'remote.json');
    writeFileSync(remote,JSON.stringify({schemaVersion:1,id:'fixture.packed',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:'http://127.0.0.1:8080/mcp'}}));
    const release=JSON.parse(run(['pack',remote,signing,signed]));
    const local=join(temp,'local-catalog');
    run(['publish',signed,local],{MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([pair.publicKey.export({format:'der',type:'spki'}).toString('base64')])});
    assert.equal(json(join(local,'index.json')).entries[0]?.digest,release.digest);
    console.log('Verified '+entries.length+' installed SDK packages, '+imports.length+' public exports (strict TypeScript + runtime), standalone scaffold, MCP discovery, signing and local catalog.');
  }finally{rmSync(temp,{recursive:true,force:true});}
}
