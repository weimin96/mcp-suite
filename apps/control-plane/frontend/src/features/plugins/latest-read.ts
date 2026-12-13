/**
 * Start a read that supersedes any read still in flight for this view.
 * The superseded request is aborted; if its response still arrives, active()
 * keeps it from rendering over the newer result or clearing the newer state.
 */
export function latestRead(scope:{read?:AbortController},isVisible=()=>true){
  scope.read?.abort();
  const read=new AbortController();
  scope.read=read;
  return {
    signal:read.signal,
    active:()=>!read.signal.aborted&&isVisible()&&scope.read===read,
    finish:()=>{if(scope.read===read)scope.read=undefined;},
  };
}
