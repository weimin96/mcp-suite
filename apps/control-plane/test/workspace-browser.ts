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
    const proof=await browser('eval',`(async()=>{
      const root=document.querySelector('#workspace');
      const chosen=${JSON.stringify(f.spaceId)};
      const contains=value=>root.textContent.includes(value);
      const wait=async predicate=>{
        const end=performance.now()+4000;
        while(!predicate()){
          if(performance.now()>end)throw Error('workspace view did not settle');
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }
      };
      let permission=false,prompts=0;
      window.confirm=()=>{prompts++;return permission;};
      const input=()=>root.querySelector('[aria-label="项目说明"]');
      const spaces=root.querySelector('[aria-label="工作空间"]');
      spaces.value=chosen;
      spaces.dispatchEvent(new Event('change'));
      await wait(()=>input()?.value==='测试片区');
      if(root.querySelectorAll('.workspace-member').length!==4)throw Error('unexpected member count');
      const click=label=>Array.from(root.querySelectorAll('button')).find(b=>b.textContent===label).click();
      click('批准此步骤');
      if(!contains('等待审批')||prompts!==1)throw Error('declined approval was not respected');
      permission=true;
      input().value='浏览器验收';
      const role=root.querySelector('[aria-label^="Scoped "][aria-label$=" 的角色"]');
      role.value='viewer';
      click('保存成员与说明');
      await wait(()=>contains('项目已保存'));
      click('批准此步骤');
      await wait(()=>contains('已批准，等待创建人执行'));
      if(prompts!==3)throw Error('missing explicit decisions');
      document.querySelector('#collaboration').open=false;
      await wait(()=>root.childElementCount===0);
      const {workspaceAdmin}=await import('/assets/collaboration/workspace.js');
      const text=(tag,value)=>Object.assign(document.createElement(tag),{textContent:value});
      const panel=workspaceAdmin(root,text);
      let finish;
      const pending=panel.open(()=>new Promise(resolve=>{finish=resolve;}));
      panel.close();
      finish([{id:chosen,name:'late'}]);
      await pending;
      if(root.childElementCount!==0)throw Error('stale data rendered after closing');
      return 'workspace-browser-ok';
    })()`);
    assert.match(proof,/workspace-browser-ok/);
    const project=await f.api(f.path,f.admin);
    assert.equal(project.description,'浏览器验收');
    assert.equal(project.keys.find((key:{keyId:string})=>key.keyId===f.narrow.record.id).role,'viewer');
    assert.equal(project.runs[0].state,'approved');
    assert.deepEqual(f.calls,[]);
  }finally{await browser('close');}
});
