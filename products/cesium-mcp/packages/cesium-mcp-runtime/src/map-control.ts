import {verifyScopedPluginIdentity,type ScopedPluginIdentity} from '@mcp-suite/control-contracts/plugin-identity'
import type { IncomingMessage } from 'node:http'
import { authorizeControlKey, ControlError, isControlKey, scopedSessionId } from '@mcp-suite/map-connection/server'
import type { ManagedViewerAccess, ViewerGrant } from '@mcp-suite/map-connection/viewer-access'
import { requestCredential, type NetworkPolicy } from './network-policy.js'
import { resolveMapRequestContext, type MapRequestContext } from './map-request-context.js'

// Only the trusted Node ingress may establish this binding, never SDK request headers.
export type ManagedRequestContext = MapRequestContext & {grant:ViewerGrant; access:ManagedViewerAccess;identity?:ScopedPluginIdentity}

export async function bindControlRequest(req: IncomingMessage, policy: NetworkPolicy, relay: boolean, access?: ManagedViewerAccess): Promise<ManagedRequestContext> {
  const key = requestCredential(req)
  if (!key || !isControlKey(key) || !policy.control || !access || relay) throw new ControlError(503, 'Control authorization unavailable on this runtime')
  const header = req.headers['x-cesium-session-id']
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (Array.isArray(header) || url.searchParams.getAll('session').length > 1) throw new ControlError(400, 'Ambiguous session')
  const external = resolveMapRequestContext(url.href, header)
  if (external.error || !external.context) throw new ControlError(400, 'An explicit, consistent browser session is required')
  const grant = await authorizeControlKey(policy.control, 'cesium', key)
  const sessionId = scopedSessionId('cesium', grant.spaceId, external.context.sessionId)
  return { grant, access, sessionId, threadId: sessionId, bound: true, source: 'header' }
}

export function bindNativeRequest(req:IncomingMessage,policy:NetworkPolicy,access?:ManagedViewerAccess):ManagedRequestContext{
  const proof=policy.nativeSecret&&verifyScopedPluginIdentity(policy.nativeSecret,requestCredential(req),'request')
  if(!proof||proof.pluginId!=='cesium.mcp'||!access||req.headers['x-cesium-session-id']!==undefined||new URL(req.url??'/','http://localhost').search||/^ctl-[a-f0-9]{40}$/.test(proof.sessionId))throw new ControlError(401,'Native plugin identity required')
  const sessionId=scopedSessionId('cesium',proof.keyId,proof.sessionId)
  return {grant:{spaceId:proof.keyId},access,identity:proof,sessionId,threadId:sessionId,bound:true,source:'header'}
}
export function nativeViewerGrant(req:IncomingMessage,policy:NetworkPolicy,access:ManagedViewerAccess|undefined,sessionId:string,websocket=false){
  const proof=policy.nativeSecret&&verifyScopedPluginIdentity(policy.nativeSecret,req.headers['x-mcp-suite-viewer-scope'],'viewer-request')
  if(!proof||proof.pluginId!=='cesium.mcp'||proof.sessionId!==sessionId)return
  const grant=access?.grant(sessionId,requestCredential(req,websocket))
  if(grant?.spaceId===proof.keyId)return grant
}
