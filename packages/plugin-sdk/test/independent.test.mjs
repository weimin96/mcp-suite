import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {withNativePluginFixture} from '../src/testing.mjs';

const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
test('image CLI validates the independent manifest and rejects a non-directory context',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-plugin-cli-'));
  try{
    const manifestPath=join(dir,'plugin.json');
    await writeFile(manifestPath,JSON.stringify({schemaVersion:1,id:'fixture.image',version:'1.0.0',name:'Fixture',capabilities:['mcp'],runtime:{kind:'container',image:'example/fixture:1.0.0',port:8080}}));
    const run=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
    assert.equal(run('validate',manifestPath).status,0);
    const bad=run('build-image',manifestPath,manifestPath);
    assert.equal(bad.status,1);
    assert.match(bad.stderr,/Build context must be a directory/);
    const missing=run('build-image',manifestPath);
    assert.equal(missing.status,1);
    assert.match(missing.stderr,/Usage/);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('native acceptance requires explicit isolated inputs before any Docker operation',async()=>{
  await assert.rejects(withNativePluginFixture({controlDist:'relative',manifestPath:'/not-used'},()=>{}),/absolute built platform dist/);
  await assert.rejects(withNativePluginFixture({controlDist:'/not-used',manifestPath:'relative'},()=>{}),/absolute plugin manifest path/);
});
