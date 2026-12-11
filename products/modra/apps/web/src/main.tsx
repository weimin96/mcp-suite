import {createRoot} from 'react-dom/client';
import {App} from './App';
import './style.css';

const root=createRoot(document.getElementById('root')!);
const path=window.location.pathname;
if(path==='/share'){
  void import('./ShareViewer').then(({ShareViewer})=>root.render(<ShareViewer/>))
    .catch(()=>root.render(<p role="alert">无法加载分享页面。</p>));
}else if(path==='/admin/keys'||path==='/admin/monitor'){
  // Includes the Vite dev server, which serves the SPA rather than the production HTTP redirect.
  void (async()=>{
    const response=await fetch('/api/health',{cache:'no-store'});
    if(!response.ok)throw new Error('无法读取管理入口');
    const {management}=await response.json();
    if(management==='central'){window.location.replace('/api/management/console/'+path.split('/').pop());return;}
    if(path==='/admin/keys'){
      const {ApiKeysPage}=await import('./ApiKeysPage');root.render(<ApiKeysPage/>);
    }else{
      const {MonitoringPage}=await import('./MonitoringPage');root.render(<MonitoringPage/>);
    }
  })().catch(()=>root.render(<p role="alert">无法连接到 Modra，请稍后重试。</p>));
}else root.render(<App/>);
