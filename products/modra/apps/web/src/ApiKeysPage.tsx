import {useCallback,useEffect,useState,type FormEvent} from 'react';
import {ArrowLeft,Check,Copy,KeyRound,Plus,RefreshCw,Settings2,ShieldCheck,Trash2} from 'lucide-react';
import {api,type ApiKeyInfo} from './api';
import {controlProducts,type ControlProduct} from '@mcp-suite/control-contracts';
import './control-plane.css';
const labels:Record<ControlProduct,string>={modra:'Modra',cesium:'Cesium',openlayers:'OpenLayers'};
function GrantFields({value,onChange,disabled}:{value:ControlProduct[];onChange:(next:ControlProduct[])=>void;disabled:boolean}){
  return <fieldset disabled={disabled} className="control-grants"><legend>产品授权</legend>
    {controlProducts.map(product=><label key={product}><input type="checkbox"
      checked={value.includes(product)} onChange={e=>onChange(e.target.checked?[...value,product]:value.filter(p=>p!==product))}/>
      {labels[product]}</label>)}</fieldset>;
}


const dateLabel=(value:string)=>new Intl.DateTimeFormat('zh-CN',{
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'
}).format(new Date(value));

export function ApiKeysPage(){
  const [keys,setKeys]=useState<ApiKeyInfo[]>([]);
  const [authorized,setAuthorized]=useState(false);
  const [loading,setLoading]=useState(true);
  const [adminToken,setAdminToken]=useState('');
  const [name,setName]=useState('');
  const [grants,setGrants]=useState<ControlProduct[]>(['modra']);
  const [editing,setEditing]=useState<{id:string;grants:ControlProduct[]}|null>(null);
  const [issuedKey,setIssuedKey]=useState<string|null>(null);
  const [copied,setCopied]=useState(false);
  const [error,setError]=useState('');

  const load=useCallback(async()=>{
    setLoading(true);
    try{
      setKeys(await api.adminKeys.list());
      setAuthorized(true);
      setError('');
    }catch(cause){
      const message=(cause as Error).message;
      if(message==='需要管理密钥'||message==='需要认证'){
        setAuthorized(false);
        setKeys([]);
      }else setError(message);
    }finally{setLoading(false);}
  },[]);

  useEffect(()=>{void load();},[load]);

  const login=async(event:FormEvent)=>{
    event.preventDefault();
    setError('');setLoading(true);
    try{
      await api.login(adminToken);
      const result=await api.adminKeys.list();
      setKeys(result);setAuthorized(true);setAdminToken('');
    }catch(cause){
      setAuthorized(false);
      setError((cause as Error).message);
    }finally{setLoading(false);}
  };

  const create=async(event:FormEvent)=>{
    event.preventDefault();
    if(!name.trim())return;
    setError('');setLoading(true);
    try{
      const result=await api.adminKeys.create(name.trim(),grants);
      setIssuedKey(result.key);setCopied(false);setName('');setGrants(['modra']);
      setKeys(await api.adminKeys.list());
    }catch(cause){setError((cause as Error).message);}
    finally{setLoading(false);}
  };

  const saveGrants=async()=>{
    if(!editing||!editing.grants.length)return;
    setError('');setLoading(true);
    try{
      const updated=await api.adminKeys.setGrants(editing.id,editing.grants);
      setKeys(previous=>previous.map(key=>key.id===updated.id?updated:key));setEditing(null);
    }catch(cause){setError((cause as Error).message);}
    finally{setLoading(false);}
  };

  const rotate=async(key:ApiKeyInfo)=>{
    if(!window.confirm(`轮换「${key.name}」的 API Key？旧密钥会立即失效，项目空间保留。`))return;
    setError('');setLoading(true);
    try{
      const result=await api.adminKeys.rotate(key.id);
      setIssuedKey(result.key);setCopied(false);
      setKeys(await api.adminKeys.list());
    }catch(cause){setError((cause as Error).message);}
    finally{setLoading(false);}
  };

  const disable=async(key:ApiKeyInfo)=>{
    if(!window.confirm(`禁用「${key.name}」？该密钥将无法继续访问，模型数据不会删除。`))return;
    setError('');setLoading(true);
    try{
      await api.adminKeys.disable(key.id);
      setKeys(await api.adminKeys.list());
    }catch(cause){setError((cause as Error).message);}
    finally{setLoading(false);}
  };

  const copyKey=async()=>{
    if(!issuedKey)return;
    try{
      await navigator.clipboard.writeText(issuedKey);
      setCopied(true);setError('');
    }catch{setError('复制失败，请手动复制密钥');}
  };

  return <div className="keys-page">
    <header className="keys-topbar">
      <a className="keys-brand" href="/">
        <span className="brand-symbol"><KeyRound size={18}/></span>
        <span>MCP 管理</span>
      </a>
      <nav className="keys-admin-nav">
        <a href="/admin/monitor">运行监控</a>
        <a className="keys-back" href="/"><ArrowLeft size={15}/>返回工作台</a>
      </nav>
    </header>
    <main className="keys-main">
      <div className="keys-heading">
        <div><h1>API Keys</h1></div>
        {authorized&&<span className="keys-secure"><ShieldCheck size={15}/>管理权限</span>}
      </div>

      {!authorized?<form className="keys-login" onSubmit={login}>
        <h2>管理密钥</h2>
        <label htmlFor="admin-token">管理密钥</label>
        <input id="admin-token" type="password" autoComplete="current-password"
          value={adminToken} onChange={event=>setAdminToken(event.target.value)}
          placeholder="输入 MODRA_ADMIN_TOKEN" required/>
        {error&&<p className="keys-error" role="alert">{error}</p>}
        <button className="keys-primary" type="submit" disabled={loading||!adminToken.trim()}>
          {loading?'验证中':'进入管理'}
        </button>
      </form>:<>
        <form className="keys-create control-key-create" onSubmit={create}>
          <label htmlFor="key-name">平台名称</label>
          <input id="key-name" value={name} maxLength={80}
            onChange={event=>setName(event.target.value)} placeholder="例如：企业知识库"/>
          <GrantFields value={grants} onChange={setGrants} disabled={loading}/>
          <button className="keys-primary" type="submit" disabled={loading||!name.trim()||!grants.length}>
            <Plus size={16}/>创建 API Key
          </button>
        </form>

        {issuedKey&&<section className="keys-issued">
          <div className="keys-issued-title"><Check size={17}/>新密钥已生成</div>
          <div className="keys-secret-value"><code>{issuedKey}</code>
            <button type="button" onClick={()=>void copyKey()} aria-label="复制 API Key">
              {copied?<Check size={17}/>:<Copy size={17}/>}{copied?'已复制':'复制'}
            </button>
          </div>
          <div className="keys-issued-footer">
            <span>完整密钥只显示这一次，请立即复制保存。</span>
            <button type="button" onClick={()=>setIssuedKey(null)}>关闭</button>
          </div>
        </section>}

        {error&&<p className="keys-error" role="alert">{error}</p>}
        <section className="keys-list-section">
          <div className="keys-list-heading"><h2>已创建的密钥</h2><span>{keys.length}</span></div>
          {loading&&!keys.length?<div className="keys-empty">加载中</div>:
          keys.length===0?<div className="keys-empty">尚未创建 API Key</div>:
          <div className="keys-list">
            {keys.map(key=><article className="keys-item" key={key.id}>
              <div className="keys-item-main">
                <KeyRound size={18}/>
                <div className="keys-item-info">
                  <strong>{key.name}</strong>
                  <code>{key.keyHint}</code><span className="control-key-products">{key.grants.map(p=>labels[p]).join(" · ")}</span>
                  <time>{dateLabel(key.createdAt)}</time>
                </div>
              </div>
              <div className="keys-item-actions">
                <span className={`keys-status ${key.enabled?'active':'disabled'}`}>{key.enabled?'启用':'已禁用'}</span>
                {key.enabled&&<>
                  <button type="button" title="编辑产品授权" aria-label={`编辑 ${key.name} 产品授权`} disabled={loading}
                    onClick={()=>setEditing({id:key.id,grants:[...key.grants]})}><Settings2 size={16}/></button>
                  <button type="button" title="轮换密钥" aria-label={`轮换 ${key.name}`}
                    disabled={loading} onClick={()=>void rotate(key)}><RefreshCw size={16}/></button>
                  <button type="button" title="禁用密钥" aria-label={`禁用 ${key.name}`}
                    disabled={loading} onClick={()=>void disable(key)}><Trash2 size={16}/></button>
                </>}
              </div>
              {editing?.id===key.id&&<form className="control-key-edit" onSubmit={event=>{event.preventDefault();void saveGrants();}}>
                <GrantFields value={editing.grants} disabled={loading} onChange={next=>setEditing({...editing,grants:next})}/>
                <button className="keys-primary" disabled={!editing.grants.length||loading}>保存授权</button>
                <button type="button" onClick={()=>setEditing(null)}>取消</button>
              </form>}
            </article>)}
          </div>}
        </section>
      </>}
    </main>
  </div>;
}
