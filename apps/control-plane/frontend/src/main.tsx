import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {KeyRound,Activity,Link2,Blocks,Layers,LogOut,Box} from 'lucide-react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {TooltipProvider} from '@/components/ui/tooltip'
import {ErrorNotice,Panel} from '@/components/common'
import {KeysPage} from '@/features/keys'
import {SharesPage} from '@/features/shares'
import {MonitorPage} from '@/features/monitor'
import {PluginsPage} from '@/features/plugins/page'
import type {LeaveGuard} from '@/hooks/use-leave-guard'
import {CatalogPage} from '@/features/catalog'
import {ApiError,api,errorMessage,type Request,type Session} from '@/lib/api'
import {cn} from '@/lib/utils'
import './index.css'
const routes=[
  {path:'/admin/keys',title:'API Key',icon:KeyRound},
  {path:'/admin/plugins',title:'插件管理',icon:Blocks},
  {path:'/admin/monitor',title:'运行监控',icon:Activity},
  {path:'/admin/shares',title:'分享链接',icon:Link2},
  {path:'/admin/default-layers',title:'默认图层树',icon:Layers},
] as const
type Page=typeof routes[number]['path']
const currentPage=():Page=>routes.find(r=>r.path===location.pathname)?.path??'/admin/keys'
function Login({onLogin,error:externalError}:{onLogin:(s:Session)=>void;error:string}){
  const [credential,setCredential]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const attempt=useRef<AbortController|null>(null)
  useEffect(()=>()=>attempt.current?.abort(),[])
  return <main className="min-h-dvh flex items-center justify-center p-5"><div className="w-full max-w-sm"><div className="flex items-center gap-2 mb-6 justify-center font-semibold text-lg"><Box className="size-6 text-primary"/>MCP Suite</div><Panel title="管理登录"><form id="login" className="space-y-4" onSubmit={async e=>{
    e.preventDefault();if(attempt.current)return
    const controller=new AbortController();attempt.current=controller;setBusy(true);setError('')
    try{const {products}=await api<{products:Session['products']}>(credential,'/api/admin/products','GET',undefined,controller.signal);if(!controller.signal.aborted){setCredential('');onLogin({credential,products})}}
    catch(e){if(!controller.signal.aborted)setError(errorMessage(e))}
    finally{if(!controller.signal.aborted){attempt.current=null;setBusy(false)}}
  }}><label htmlFor="token" className="font-medium">管理密钥</label><Input id="token" required type="password" autoComplete="off" value={credential} onChange={e=>setCredential(e.target.value)} disabled={busy}/><ErrorNotice message={error||externalError}/><Button type="submit" className="w-full" disabled={busy}>{busy?'登录中':'登录'}</Button></form></Panel></div></main>
}
function PageView({page,session,guard,onExpired}:{page:Page;session:Session;guard:LeaveGuard;onExpired:(s:Session)=>void}){
  const scope=useMemo(()=>new AbortController(),[session,page])
  useEffect(()=>()=>scope.abort(),[scope])
  const request:Request=useCallback(async <T,>(path:string,method='GET',payload?:unknown,signal?:AbortSignal,headers?:Record<string,string>)=>{
    const combined=signal?AbortSignal.any([scope.signal,signal]):scope.signal
    combined.throwIfAborted()
    try{const data=await api<T>(session.credential,path,method,payload,combined,headers);combined.throwIfAborted();return data}
    catch(error){if(error instanceof ApiError&&error.status===401&&!combined.aborted)onExpired(session);throw error}
  },[session,scope,onExpired])
  if(page==='/admin/plugins')return <PluginsPage request={request} guard={guard}/>
  if(page==='/admin/default-layers')return <CatalogPage request={request} products={session.products} guard={guard}/>
  if(page==='/admin/monitor')return <MonitorPage request={request} products={session.products}/>
  if(page==='/admin/shares')return <SharesPage request={request}/>
  return <KeysPage request={request} products={session.products}/>
}
function App(){
  const [session,setSession]=useState<Session|null>(null),[page,setPage]=useState<Page>(currentPage),[error,setError]=useState('')
  const guard=useRef<LeaveGuard['current']>(null)
  const sessionRef=useRef<Session|null>(null)
  const pageRef=useRef(page);pageRef.current=page
  const navigate=(next:Page)=>{if(next===page||guard.current?.canLeave?.()===false)return;history.pushState(null,'',next);setPage(next)}
  useEffect(()=>{
    const pop=()=>{if(guard.current?.canLeave?.()===false){history.pushState(null,'',pageRef.current);return}setPage(currentPage())}
    const unload=(e:BeforeUnloadEvent)=>{if(guard.current?.isDirty?.()){e.preventDefault();e.returnValue=''}}
    window.addEventListener('popstate',pop);window.addEventListener('beforeunload',unload)
    return()=>{window.removeEventListener('popstate',pop);window.removeEventListener('beforeunload',unload)}
  },[])
  const expired=useCallback((prior:Session)=>{if(sessionRef.current!==prior)return;sessionRef.current=null;setSession(null);setError('管理凭据无效，请重新登录')},[])
  if(!session)return <Login error={error} onLogin={s=>{sessionRef.current=s;setSession(s);setError('');setPage(currentPage())}}/>
  const visible=routes.filter(r=>r.path!=='/admin/default-layers'||session.products.some(p=>p!=='modra'))
  return <div className="min-h-dvh md:grid md:grid-cols-[13.5rem_minmax(0,1fr)]"><aside className="border-b md:border-b-0 md:border-r bg-card md:sticky md:top-0 md:h-dvh flex flex-col"><div className="flex items-center gap-2 px-4 h-14 border-b font-semibold"><Box className="text-primary size-5"/>MCP Suite</div><nav aria-label="管理导航" className="flex flex-wrap md:flex-col gap-1 p-2 md:p-3">{visible.map(r=><a key={r.path} href={r.path} aria-current={page===r.path?'page':undefined} className={cn('flex gap-2 items-center rounded-md px-3 py-2 font-medium text-muted-foreground hover:bg-accent hover:text-foreground',page===r.path&&'bg-accent text-foreground')} onClick={e=>{if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();navigate(r.path)}}><r.icon className="size-4 shrink-0"/>{r.title}</a>)}</nav><div className="p-3 md:mt-auto"><Button id="signout" variant="ghost" className="w-full justify-start" onClick={()=>{sessionRef.current=null;setSession(null);setError('')}}><LogOut/>退出</Button></div></aside><main className="min-w-0 p-4 md:p-6 lg:p-8"><PageView key={page} page={page} session={session} guard={guard} onExpired={expired}/></main></div>
}
createRoot(document.getElementById('root')!).render(<TooltipProvider delayDuration={350}><App/></TooltipProvider>)
