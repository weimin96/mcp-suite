// The HTTP health probe remains green even when a release cannot initialize MCP.
const {createServer}=require('node:http');
const {connect}=require('node:net');
const {readFileSync,writeFileSync,existsSync}=require('node:fs');
const marker='/data/proof';
let healthy=false;
const server=createServer(async(q,r)=>{
  if(q.url==='/health'){
    try{
      for(const key of ['MCP_RESOURCE_POSTGRES_URL','MCP_RESOURCE_REDIS_URL']){
        const url=new URL(process.env[key]);
        await new Promise((resolve,reject)=>{
          const s=connect({host:url.hostname,port:Number(url.port)});
          s.setTimeout(1500);
          s.once('connect',()=>{s.destroy();resolve();});
          s.once('error',reject);
          s.once('timeout',()=>{s.destroy();reject(Error('timeout'));});
        });
      }
      healthy=true;
      r.end('ok');
    }catch{r.writeHead(503).end('not ready');}
    return;
  }
  if(q.url!=='/mcp'||q.method!=='POST'){r.writeHead(405).end();return;}
  let text='';for await(const chunk of q)text+=chunk;
  const {id,method,params}=JSON.parse(text);
  if(method==='notifications/initialized'){r.writeHead(202).end();return;}
  let result;
  if(method==='initialize'){
    // A 503 proves the candidate really answered its HTTP health probe first.
    if(process.env.BROKEN==='1'){r.writeHead(healthy?503:409).end();return;}
    result={protocolVersion:'2025-11-25',serverInfo:{name:'managed',version:'1'},capabilities:{tools:{}}};
  }else if(method==='tools/list'){
    result={tools:[{name:'proof',inputSchema:{type:'object',properties:{value:{type:'string'}}}}]};
  }else if(method==='tools/call'&&params?.name==='proof'){
    const value=params.arguments?.value;
    if(typeof value==='string'&&/^[a-f0-9]{32}$/.test(value))writeFileSync(marker,value,{flag:'wx'});
    result={content:[{type:'text',text:existsSync(marker)?readFileSync(marker,'utf8'):''}]};
  }else{r.writeHead(400).end();return;}
  r.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
}).listen(8080,'0.0.0.0');
process.once('SIGTERM',()=>{server.closeAllConnections();server.close(()=>process.exit(0));});
