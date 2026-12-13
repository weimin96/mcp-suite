// Optional browser proof: run node --import tsx --test apps/control-plane/test/workspace-browser.ts
// with agent-browser installed. The fixture never opens a user's existing profile.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {fixture} from './workspace-fixture.js';

const run=promisify(execFile);
test('workspace editor: member changes, explicit approval, no implicit execution, stale reads and close',async t=>{
  const f=await fixture(t);
  await f.publish();
  await f.api(f.run,f.editor.key,'PUT',f.plan);
  const session='workspace-'+randomUUID();
  const browser=async(...args:string[])=>{
    const output=await run('agent-browser',args,{timeout:25_000,env:{...process.env,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain'}});
    return output.stdout.trim();
  };
  try{
    await browser('open',f.origin+'/admin/keys');
    await browser('fill','#token',f.admin);
    await browser('click','#login button');
    await browser('wait','#collaboration summary');
    await browser('click','#collaboration summary');
    await browser('wait','#workspace .workspace-member');
    await browser('select','[aria-label="工作空间"]',f.spaceId);
    await browser('wait','--fn','document.querySelector("[aria-label=项目说明]")?.value==="测试片区"');
    assert.equal(await browser('get','count','.workspace-member'),'4');
    await browser('find','role','button','click','--name','批准此步骤','--exact');
    await browser('wait','--fn',`(()=>{const b=[...document.querySelectorAll('[role=dialog] button')].find(e=>e.textContent==='取消');if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
    await browser('find','role','button','click','--name','取消','--exact');
    await browser('wait','--fn','!document.querySelector("[role=dialog]")');
    assert.match(await browser('get','text','#workspace'),/等待审批/);
    await browser('fill','[aria-label="项目说明"]','浏览器验收');
    await browser('select','[aria-label^="Scoped "][aria-label$=" 的角色"]','viewer');
    await browser('find','role','button','click','--name','保存成员与说明','--exact');
    await browser('wait','--fn',`(()=>{const b=[...document.querySelectorAll('[role=dialog] button')].find(e=>e.textContent==='确认');if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
    await browser('find','role','button','click','--name','确认','--exact');
    await browser('wait','--text','项目已保存');
    await browser('find','role','button','click','--name','批准此步骤','--exact');
    await browser('wait','--fn',`(()=>{const b=[...document.querySelectorAll('[role=dialog] button')].find(e=>e.textContent==='确认');if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
    await browser('find','role','button','click','--name','确认','--exact');
    await browser('wait','--text','已批准，等待创建人执行');
    await browser('click','#collaboration summary');
    await browser('wait','--fn','document.querySelector("#workspace").childElementCount===0');
    // Delay the real spaces response even if fetch has resolved. Closing the
    // React view must abort its request and ignore a delayed successful reply.
    await browser('eval',`(()=>{
      const original=window.fetch;
      window.fetch=async(...args)=>{
        const response=await original(...args);
        if(args[0]==='/api/admin/spaces')return new Promise(resolve=>{window.__releaseWorkspace=()=>resolve(response)});
        return response;
      };
      window.__restoreWorkspace=()=>{window.fetch=original};
    })()`);
    await browser('click','#collaboration summary');
    await browser('wait','--fn','typeof window.__releaseWorkspace==="function"');
    await browser('click','#collaboration summary');
    await browser('wait','--fn','document.querySelector("#workspace").childElementCount===0');
    await browser('eval','window.__releaseWorkspace();window.__restoreWorkspace()');
    assert.equal(await browser('get','count','#workspace *'),'0');
    const project=await f.api(f.path,f.admin);
    assert.equal(project.description,'浏览器验收');
    assert.equal(project.keys.find((key:{keyId:string})=>key.keyId===f.narrow.record.id).role,'viewer');
    assert.equal(project.runs[0].state,'approved');
    assert.deepEqual(f.calls,[]);
  }finally{await browser('close');}
});
