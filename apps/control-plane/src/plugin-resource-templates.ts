import {digest} from './model.js';

export type ResourceTemplateBinding={pluginId:string;identity:string;source:string;prefix:string;variables:string[]};
// Deliberately support only RFC6570 simple variable expansion. Reserved,
// exploded and prefix expressions need a complete reversible URI codec.
export function bindResourceTemplate(pluginId:string,identity:string,source:unknown){
  if(typeof source!=='string'||source.length>2048||/[\s\x00-\x1f\x7f]/.test(source))return;
  const authority=/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(source)?.[1];
  if(authority&&/[{}]/.test(authority))return;
  const variables=[...source.matchAll(/\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g)].map(m=>m[1]!);
  if(!variables.length||variables.length>8||new Set(variables).size!==variables.length)return;
  const literal=source.replace(/\{[A-Za-z_][A-Za-z0-9_]{0,63}\}/g,'mcpvar');
  if(/[{}]/.test(literal)||!URL.canParse(literal)||!/^([a-z][a-z0-9+.-]*):/i.test(source))return;
  const prefix='mcp-suite://template/'+pluginId+'/'+digest(source)+'/';
  return {binding:{pluginId,identity,source,prefix,variables},uriTemplate:prefix+variables.map(v=>'{'+v+'}').join('/')};
}
export function resolveResourceTemplate(bindings:Iterable<ResourceTemplateBinding>,uri:string){
  if(uri.length>8192)return;
  for(const binding of bindings){
    if(!uri.startsWith(binding.prefix))continue;
    const segments=uri.slice(binding.prefix.length).split('/');
    if(segments.length!==binding.variables.length)return;
    const values=new Map<string,string>();
    for(let i=0;i<segments.length;i++){
      const part=segments[i]!;
      // Canonical simple expansion. Reject separators, dot-segments, controls,
      // and double encoding to prevent routing/path ambiguity.
      if(!part||part.length>1024||!/^(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+$/.test(part))return;
      let decoded:string;try{decoded=decodeURIComponent(part);}catch{return;}
      if(decoded==='.'||decoded==='..'||/[\/\\%\x00-\x1f\x7f]/.test(decoded))return;
      const encoded=encodeURIComponent(decoded).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
      values.set(binding.variables[i]!,encoded);
    }
    const source=binding.source.replace(/\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g,(_m,v)=>values.get(v)!);
    if(source.length>4096||!URL.canParse(source))return;
    return {...binding,uri:source};
  }
}
