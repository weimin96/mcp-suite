// Exercise the public CLI from a clean, offline SDK install. The non-browser
// mode is also invoked by the release gate against its own packed scaffold.
import assert from 'node:assert/strict';
import {execFile,execFileSync,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';

const run=promisify(execFile);
const serverTimeout=20_000;
async function browserFlow(url){
  const session='sdk-lab-'+randomBytes(6).toString('hex');
  const browser=async(...args)=>{
    try{
      const {stdout}=await run('agent-browser',args,{timeout:serverTimeout,env:{...process.env,
        AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain',AGENT_BROWSER_DEFAULT_TIMEOUT:'6500'}});
      return stdout.trim();
    }catch(e){throw Error('Chromium failed: '+args[0]+(args[0]==='open'?'':': '+(e.stderr||e.code)));}
  };
  const click=name=>browser('find','role','button','click','--name',name,'--exact');
  const wait=code=>browser('wait','--fn',code);
  const evaluate=async code=>JSON.parse(await browser('eval',code));
  try{
    await browser('open',url.href);
    await browser('wait','#invoke');
    assert.equal(await evaluate('location.hash.length'),0);
    assert.equal(await browser('get','count','input[type=password]'),'0');
    for(const width of [390,760,1260]){
      await browser('set','viewport',String(width),'880');
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1 && document.querySelector("#invoke").offsetWidth>0'),true);
    }
    await browser('fill','#args','{');
    await click('调用工具');
    await browser('wait','--text','请输入有效的 JSON 参数');
    await browser('fill','#args','{"text":"session-proof"}');
    await click('调用工具');
    await wait('document.querySelector("#result").textContent.includes("session-proof")');
    await browser('click','#preview summary');
    await click('发现界面');
    await browser('wait','#preview select:not([hidden])');
    await click('打开界面');
    await browser('wait','--text','界面已就绪');
    assert.equal(await browser('get','attr','.plugin-app-preview','sandbox'),'allow-scripts');
    // Drive the opaque-origin nested frame with real keyboard events. There
    // is no same-origin access to the App or its DOM from the test page.
    for(const approve of [false,true]){
      const text=approve?'approve-once':'deny-once';
      await browser('focus','#preview button:nth-of-type(2)');
      await browser('press','Tab');
      await browser('press','ControlOrMeta+a');
      await browser('keyboard','inserttext',text);
      await browser('press','Tab');
      await browser('press','Enter');
      await browser('wait','.plugin-app-approval:not([hidden])');
      assert.match(await browser('get','text','.plugin-app-approval pre'),new RegExp(text));
      await click(approve?'执行工具':'拒绝');
      await browser('wait','--text',approve?'工具调用完成':'已拒绝工具调用');
    }
    await browser('click','#preview summary');
    await wait('!document.querySelector(".plugin-app-preview")');
    console.log('PASS Chromium direct debug, malformed JSON, local App iframe, reject/approve, cleanup and responsive layout.');
  }finally{await browser('close');}
}

async function exercise(cli,dir,withBrowser){
  const child=spawn(process.execPath,[cli,'dev',dir,'--studio'],{
    cwd:dir,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH},
  });
  const done=once(child,'exit');
  let message='';
  child.stderr.on('data',chunk=>{message+=chunk;});
  let url;
  try{
    const startup=await Promise.race([
      once(child.stdout,'data',{signal:AbortSignal.timeout(serverTimeout)}).then(([chunk])=>String(chunk)),
      done.then(()=>{throw Error('Studio exited before readiness: '+message);}),
    ]);
    const address=/^MCP Studio: (http:\/\/127\.0\.0\.1:\d+\/#[-_a-zA-Z0-9]{43})/.exec(startup);
    assert.ok(address,'Studio did not report a bounded loopback URL');
    url=new URL(address[1]);
    const post=(body,headers={})=>fetch(url.origin+'/session',{method:'POST',
      signal:AbortSignal.timeout(5000),redirect:'error',
      headers:{origin:url.origin,authorization:'Bearer '+url.hash.slice(1),'content-type':'application/json',...headers},
      body:JSON.stringify(body)});
    const summary={action:'summary'};
    assert.equal((await post(summary,{authorization:''})).status,403);
    assert.equal((await post(summary,{origin:'https://unrelated.example'})).status,403);
    const data=await (await post(summary)).json();
    assert.equal(data.tools[0].name,'echo');
    assert.ok(!JSON.stringify(data).includes(url.hash.slice(1)));
    const frame=await fetch(url.origin+'/plugin-app-frame');
    assert.match(frame.headers.get('content-security-policy'),/sandbox allow-scripts/);
    assert.equal((await post({action:'call',tool:'not-registered',arguments:{}})).status,404);
    assert.equal((await post({action:'invoke',tool:'echo',arguments:[]})).status,400);
    const preview=await (await post({action:'read',tool:'echo'})).json();
    assert.ok(preview.html.includes('ui/initialize')&&!preview.html.includes(url.hash.slice(1)));
    const reply=await (await post({action:'invoke',tool:'echo',arguments:{text:'http-proof'}})).json();
    assert.equal(reply.result.structuredContent.text,'http-proof');
    assert.ok(Number.isFinite(reply.elapsedMs));
    console.log('PASS installed SDK studio: loopback, session isolation, MCP tool call, preview, rejected write paths.');
    if(withBrowser)await browserFlow(url);
  }finally{
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    const stopped=await Promise.race([done,sleep(5000,null,{ref:false})]);
    if(!stopped){child.kill('SIGKILL');await done;throw Error('Studio did not stop');}
    assert.equal(stopped[0],0,'Studio cleanup: '+message);
  }
  await assert.rejects(fetch(url.origin,{signal:AbortSignal.timeout(1000)}));
}

const [first,...rest]=process.argv.slice(2);
if(first==='--http-only'&&rest.length===2)await exercise(rest[0],rest[1],false);
else if(first&&!rest.length){
  const root=mkdtempSync(join(tmpdir(),'suite-sdk-studio-'));
  try{
    const app=join(root,'demo'),consumer=join(root,'consumer');
    mkdirSync(consumer);
    const npm=['install','--ignore-scripts','--no-audit','--no-fund','--prefer-offline','--workspaces=false'];
    writeFileSync(join(consumer,'package.json'),JSON.stringify({name:'studio-verification',private:true}));
    execFileSync('npm',[...npm,resolve(first)],{cwd:consumer,timeout:120000});
    const cli=join(consumer,'node_modules/.bin/mcp-plugin');
    execFileSync(process.execPath,[cli,'create',app,'fixture.studio'],{cwd:consumer,timeout:30000});
    execFileSync('npm',npm,{cwd:app,timeout:120000});
    await exercise(cli,app,true);
  }finally{rmSync(root,{recursive:true,force:true});}
}else throw Error('Usage: node scripts/smoke-plugin-sdk-lab.mjs /path/to/plugin-sdk.tgz');
