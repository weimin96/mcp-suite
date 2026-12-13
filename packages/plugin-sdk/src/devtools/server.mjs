import {randomBytes,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {withLocalProject} from '../cli-local.mjs';
import {inspectManifest} from '../cli-contract.mjs';

const shellPolicy="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self' about:; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const studioPolicy="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
function assets(){
  const routes=new Map();
  for(const [path,file,type] of [
    ['/','./studio.html','text/html'],
    ['/studio.css','./studio.css','text/css'],
    ['/studio.js','./studio.js','text/javascript'],
    ['/assets/plugin-apps.js','../../dist/devtools/plugin-apps.js','text/javascript'],
    ['/assets/plugin-app-frame.js','../../dist/devtools/plugin-app-frame.js','text/javascript'],
    ['/plugin-app-frame','../../dist/devtools/plugin-app-frame.html','text/html'],
  ])routes.set(path,{type,content:readFileSync(new URL(file,import.meta.url))});
  return routes;
}

const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const same=(raw,token)=>{
  const input=Buffer.from(raw??'');
  return input.length===token.length&&timingSafeEqual(input,token);
};

// No URL/path forwarding, environmental credentials, arbitrary RPC or retries.
// The browser only has a process-local capability; the authenticated upstream
// transport and original runtime token stay exclusively in the Node process.
export async function serveStudio(session,ready){
  const {snapshot,signal}=session;
  const files=assets();
  const ticket=randomBytes(32).toString('base64url');
  const authorization=Buffer.from('Bearer '+ticket);
  const tools=new Map(snapshot.tools.map(item=>[item.name,item]));
  const views=snapshot.tools.filter(item=>item.uiResource).map(({name})=>({name,title:name}));
  const inspection=inspectManifest(snapshot.contract.manifest);
  let host,inflight=false;
  const server=createServer({headersTimeout:5000,requestTimeout:10000},async(req,res)=>{
    const send=(status,data)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    const error=(status,message)=>send(status,{error:message});
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',req.url==='/plugin-app-frame'?shellPolicy:studioPolicy);
    if(!host||req.headers.host!==host||signal.aborted)return error(403,'调试会话无效');
    const asset=files.get(req.url);
    if(asset&&req.method==='GET'){
      res.writeHead(200,{'Content-Type':asset.type+'; charset=utf-8'});
      res.end(asset.content);
      return;
    }
    if(req.url!=='/session'||req.method!=='POST')return error(404,'未找到调试操作');
    if(req.headers.origin!=='http://'+host||!same(req.headers.authorization,authorization))
      return error(403,'请重新打开终端中的调试链接');
    if(req.headers['content-type']!=='application/json')return error(415,'仅支持 JSON 请求');
    let input;
    try{
      const chunks=[];
      let size=0;
      for await(const chunk of req){
        size+=chunk.length;
        if(size>68*1024)return error(413,'请求内容过长');
        chunks.push(chunk);
      }
      input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }catch{return error(400,'请求格式错误');}
    if(!object(input)||Object.keys(input).some(k=>!['action','tool','arguments'].includes(k)))return error(400,'请求格式错误');
    const {action,tool,arguments:args}=input;
    if(action==='summary')return send(200,{manifest:inspection,server:snapshot.server,health:snapshot.health,tools:snapshot.tools,uiResources:snapshot.uiResources});
    if(action==='discover')return send(200,{tools:views});
    const found=tools.get(tool);
    if(!found||((action==='read'||action==='call')&&!found.uiResource))return error(404,'工具或界面未登记');
    if(action==='read'){
      try{return send(200,{tool,html:session.preview(tool)});}
      catch{return error(422,'界面资源无效或超过 256 KiB');}
    }
    if(!['invoke','call'].includes(action)||!object(args)||Buffer.byteLength(JSON.stringify(args))>64*1024)
      return error(400,'需要有效的工具名称和 JSON 对象参数（不超过 64 KiB）');
    if(inflight)return error(409,'上一次工具调用仍在执行');
    inflight=true;
    const start=performance.now();
    try{
      const result=await session.call(tool,args);
      send(200,{result,elapsedMs:Math.round(performance.now()-start)});
    }catch{error(502,'工具调用未得到有效响应，未自动重试');}
    finally{inflight=false;}
  });
  server.listen(0,'127.0.0.1');
  try{
    await once(server,'listening');
    host='127.0.0.1:'+server.address().port;
    signal.throwIfAborted();
    ready('http://'+host+'/#'+ticket);
    if(!signal.aborted)await once(signal,'abort');
  }finally{
    const closed=new Promise(resolve=>server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}
export function launchStudio(dir,manifest){
  return withLocalProject(dir,manifest,session=>serveStudio(session,url=>console.log('MCP Studio: '+url)));
}
