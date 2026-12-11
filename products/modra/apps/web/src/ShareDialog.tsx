import {useEffect,useState} from 'react';
import {Check,Copy,X} from 'lucide-react';
import {api,type ShareCreateResponse} from './api';

type State={status:'creating'}|{status:'ready';result:ShareCreateResponse}|{status:'error';message:string};

export function ShareDialog({projectId,revision,onClose}:{projectId:string;revision:number;onClose:()=>void}){
  const [state,setState]=useState<State>({status:'creating'});
  const [copied,setCopied]=useState(false);
  useEffect(()=>{
    let active=true;
    void api.createShare(projectId,revision).then(result=>{
      if(active)setState({status:'ready',result});
    }).catch(error=>{
      if(active)setState({status:'error',message:(error as Error).message});
    });
    return()=>{active=false;};
  },[projectId,revision]);
  const copy=async()=>{
    if(state.status!=='ready')return;
    try{
      await navigator.clipboard.writeText(state.result.publicUrl);
      setCopied(true);
    }catch{
      setState({status:'error',message:'无法写入剪贴板，请手动选择并复制链接'});
    }
  };
  return <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
    <div className="modal share-dialog" role="dialog" aria-modal="true" aria-label={`分享 v${revision}`}>
      <div className="modal-header">
        <div><h2>分享 v{revision}</h2></div>
        <button type="button" className="icon-button" aria-label="关闭" onClick={onClose}><X size={18}/></button>
      </div>
      <div className="modal-body">
        {state.status==='creating'&&<p className="share-dialog-state" role="status">正在创建分享链接…</p>}
        {state.status==='error'&&<p className="share-dialog-error" role="alert">{state.message}</p>}
        {state.status==='ready'&&<>
          <span className="field-label">公开链接</span>
          <div className="copy-field">
            <code>{state.result.publicUrl}</code>
            <button type="button" className="icon-button" aria-label="复制分享链接" onClick={()=>void copy()}>
              {copied?<Check size={16}/>:<Copy size={16}/>}
            </button>
          </div>
          <p className="share-dialog-note">链接固定为 v{state.result.revision}，后续编辑不会改变此版本。</p>
        </>}
      </div>
    </div>
  </div>;
}
