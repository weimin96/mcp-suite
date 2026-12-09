import {createRoot} from 'react-dom/client';
import {App} from './App';
import {ApiKeysPage} from './ApiKeysPage';
import {MonitoringPage} from './MonitoringPage';
import './style.css';

const path=window.location.pathname;
const page=path==='/admin/keys'?<ApiKeysPage/>:
  path==='/admin/monitor'?<MonitoringPage/>:<App/>;
createRoot(document.getElementById('root')!).render(page);
