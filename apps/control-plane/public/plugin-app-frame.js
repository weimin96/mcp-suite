// This document is itself an opaque-origin sandbox; its child is also sandboxed.
let frame,loaded=false;
const origin=new URL(location.href).origin;
const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'";
function send(message){parent.postMessage(message,origin);}
addEventListener('message',event=>{
 if(event.source===parent&&event.origin===origin){
  if(event.data?.kind==='load'&&!loaded&&typeof event.data.html==='string'&&event.data.html.length<=262144){
   loaded=true;frame=document.createElement('iframe');frame.title='MCP App';frame.sandbox='allow-scripts';frame.referrerPolicy='no-referrer';
   frame.srcdoc='<!doctype html><meta http-equiv="Content-Security-Policy" content="'+policy+'">'+event.data.html;
   document.body.replaceChildren(frame);
  }else if(event.data?.kind==='rpc'&&frame)frame.contentWindow.postMessage(event.data.message,'*');
 }else if(frame&&event.source===frame.contentWindow&&event.origin==='null'){
  const message=event.data;
  if(!message||message.jsonrpc!=='2.0')return;
  let size;try{size=JSON.stringify(message).length;}catch{return;}
  if(size>262144)return;
  send({kind:'rpc',message});
 }
});
send({kind:'ready'});
