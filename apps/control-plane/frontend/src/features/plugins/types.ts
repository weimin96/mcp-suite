import type {PluginManifest,PluginRegistration,PluginConfigValue,PluginDesiredState} from '@mcp-suite/control-contracts/plugin-manifest'
import type {PluginCatalogEntry} from '@mcp-suite/control-contracts/plugin-release'
import type {Request} from '@/lib/api'
export type {PluginManifest,PluginRegistration,PluginConfigValue}
export type Snapshot=Pick<PluginRegistration,'owner'|'configRevision'>
export type CatalogEntry=PluginCatalogEntry & {installedVersion:string|null}
export type License={mode:'development'|'licensed'|'invalid';renewable:boolean;customer?:string;installationId?:string;expiresAt?:string;reason?:string}
export type PackageResult={id:string;version:string}
export type Space={id:string;name:string}
export type PluginKey={id:string;name:string;keyHint?:string;spaceId:string;grants:string[];enabled:boolean;revokedAt?:string|null}
export type GrantMode='workload'|'direct'|'lease'
export type CallGrant={id:string;sourceId:string;targetId:string;mode:GrantMode;keyHint?:string;tools?:string[];revokedAt:string|null;expiresAt:string|null;stale?:boolean}
export type ResourceKind='postgres'|'redis'
export type Resource={kind:ResourceKind;mode:'pool'|'managed'|'external';endpoint?:string;namespace?:string}
export type RetainedResource=Resource & {resourceId:string;pluginId:string;owner:string;archiveRef?:string;archiveSha256?:string;archiveVerifiedAt?:string}
export type Config=Snapshot & {values:Record<string,PluginConfigValue>;secrets:string[]}
export type HistoryEvent={seq:number;event:string;detail?:string;occurredAt:string}
export type Trace={traceId:string;startedAt:string;method:string;route:string;durationMs:number;httpStatus:number;status:string;stages:{stage:string;durationMs:number;count:number;failures:number}[];plugins:{pluginId:string;version:string;revision:number;upstreamMs:number;upstreamCalls:number;failures:number;toolDispatches:number;toolFingerprints:string[]}[]}
export type TraceHealth={storage:{mode:string;degraded?:boolean;dropped?:number};exporter:{mode:string;degraded?:boolean;dropped?:number};restored:number;skipped:number;retentionMs:number;capacity:number}
export type Probe={version?:string;tools:number;resources:number;protocol?:string;runtimeRevision?:number;uiResources?:number;checks?:string[]}
export type Proof={before?:Probe;candidate?:Probe;rollback?:Probe;toolDiff?:Record<string,string[]>}
export type Operation={status:string;phase:string;fromVersion?:string;toVersion?:string;error?:string;checkpoint?:unknown;updatedAt?:string;proof?:Proof}
export type Release={version:string;digest:string;signer:string;createdAt:string}
type Change={kind:string;key:string;to?:string}
type Blocker={message?:string;code:string}
export type UpgradePlan=Snapshot & {fromVersion:string;toVersion:string;status:string;from?:number;to?:number;requiresCheckpoint:boolean;configChanges?:Change[];capabilityChanges?:Change[];requiresReauthorization:boolean;automaticAllowed:boolean;manualAllowed:boolean;shadowAllowed:boolean;blockers?:Blocker[];manualBlockers?:Blocker[]}
export type ShadowResult=Snapshot & {version:string;compatible:boolean;proof?:Proof;regression?:{baselineDigest:string;candidateDigest:string;baselineVersion:string;candidateVersion:string;runtimeRevision:number;count:number;passed:number;failures:{index:number;reason:string}[]}}
type Samples={baselineDigest?:string;candidateDigest:string;samples:{tool:string;fields:string[]}[]}
export type PluginAPI={
 config:(signal?:AbortSignal)=>Promise<Config>;configure:(values:Record<string,PluginConfigValue|null>)=>Promise<unknown>;
 changeState:(state:PluginDesiredState)=>Promise<unknown>;restart:()=>Promise<unknown>;unregister:()=>Promise<unknown>;
 preview:(body:unknown)=>Promise<unknown>;application:()=>Promise<{url:string}>;
 overview:(signal?:AbortSignal)=>Promise<Snapshot & {releases:Release[];installedVersion:string;previousVersion:string|null;operation:Operation|null}>;
 operation:(signal?:AbortSignal)=>Promise<Operation|null>;plan:(version:string,signal?:AbortSignal)=>Promise<UpgradePlan>;
 shadow:(version:string,samples?:Samples)=>Promise<ShadowResult>;switchVersion:(version:string,automatic:boolean)=>Promise<unknown>;
 resources:(signal?:AbortSignal)=>Promise<[Resource[],{poolKinds:ResourceKind[];managedKinds:ResourceKind[]}]>;
 bind:(kind:ResourceKind,body:{endpoint:string;credential:string})=>Promise<unknown>;rotate:(kind:ResourceKind)=>Promise<{applyOnNextEnable:boolean}>;
 callGrants:(signal?:AbortSignal)=>Promise<CallGrant[]>;grant:(target:PluginRegistration,body:{mode:GrantMode;ttlSeconds:number;tools?:string[]})=>Promise<{record:CallGrant;key?:string}>;revoke:(id:string)=>Promise<unknown>;
 history:(before?:number,signal?:AbortSignal)=>Promise<{events:HistoryEvent[]}>;
 metrics:()=>Promise<{sampledAt:string;containers:{kind:string;state:string;cpu?:string;memory?:string;memoryPercent?:string;network?:string;blockIO?:string;pids?:string}[]}>;
 volumes:()=>Promise<{sampledAt:string;volumes:{kind:string;name:string;size?:string}[]}>;
 logs:()=>Promise<{available:boolean;text?:string;reason?:string}>;
 traces:(traceId:string,signal?:AbortSignal)=>Promise<Trace[]>;traceStatus:(signal?:AbortSignal)=>Promise<TraceHealth>;
}
export type Client={
 list:(signal?:AbortSignal)=>Promise<PluginRegistration[]>;register:(manifest:unknown)=>Promise<unknown>;
 license:(signal?:AbortSignal)=>Promise<License>;renew:(body:unknown)=>Promise<unknown>;
 catalog:(signal?:AbortSignal)=>Promise<{configured:boolean;entries:CatalogEntry[]}>;install:(body:{id:string;version:string;digest:string})=>Promise<PackageResult>;
 importPackage:(file:File)=>Promise<PackageResult>;spaces:(signal?:AbortSignal)=>Promise<Space[]>;keys:(offset:number,limit:number,signal?:AbortSignal)=>Promise<PluginKey[]>;
 issueKey:(body:{name:string;grants:{id:string;etag:string}[];spaceId?:string})=>Promise<{key:string}>;revokeKey:(id:string)=>Promise<unknown>;
 retained:(cursor:string,signal?:AbortSignal)=>Promise<{resources:RetainedResource[];nextCursor:string|null}>;verifyArchive:(id:string)=>Promise<{verified:boolean}>;
 archive:(id:string,body:{owner:string;archiveRef:string;sha256:string;bytes:number})=>Promise<unknown>;plugin:(record:PluginRegistration,signal:AbortSignal)=>PluginAPI;
}
export type Read={signal:AbortSignal;active:()=>boolean;finish:()=>void}
export type ReadSlots={reads:Map<string,{read?:AbortController}>}
export type Detail=ReadSlots & {id:string;record:PluginRegistration;controller:AbortController;grantTargets:Map<string,PluginRegistration>;api:PluginAPI;stale?:boolean;dirty?:()=>boolean;busy?:(value:boolean)=>void;showConflict?:()=>void;refreshReleases?:()=>void}
export type Controller=ReadSlots & {api:Client;records:PluginRegistration[];detail?:Detail;active:(detail?:Detail)=>boolean;read:(name:string,detail?:Detail)=>Read;cancelRead:(name:string,detail?:Detail)=>void;select:(record:PluginRegistration,fields?:Partial<Detail>)=>Detail;dirty:()=>boolean;canLeave:()=>boolean;clear:()=>void;conflict:(detail:Detail)=>void;transaction:<T>(detail:Detail,task:()=>Promise<T>)=>Promise<T|undefined>;close:()=>void}
export type {Request}
