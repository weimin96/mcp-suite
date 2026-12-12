export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;
export const MAX_PLUGIN_MANIFEST_BYTES = 16 * 1024;

export type PluginCapability = 'mcp' | 'app';
export const MAX_OFFLINE_IMAGE_BYTES = 2 * 1024 * 1024 * 1024;
export type OfflineImage = {sha256:string;bytes:number;configId:string;platform:'linux/amd64'|'linux/arm64'};
export function isLocalPluginImage(image:string){return /^sha256:[a-f0-9]{64}$/.test(image);}
export function isImmutablePluginImage(image:string){return isLocalPluginImage(image)||/@sha256:[a-f0-9]{64}$/.test(image);}
export type PluginRuntime =
  | {kind: 'remote'; url: string; appUrl?: string; healthUrl?: string}
  | {kind: 'container'; image: string; identity?:'scoped-v2'; offlineImage?:OfflineImage; engine?: 'binary' | 'wasm'; port?: number; mcpPath?: string; appPath?: string; healthPath?: string};
export type PluginConfigValue = string | number | boolean;
export const PLUGIN_UPSTREAM_TOKEN_KEY = 'MCP_UPSTREAM_TOKEN';
export type PluginConfigField = {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'secret';
  required?: boolean;
  label?: string;
  default?: PluginConfigValue;
  min?: number;
  max?: number;
  options?: PluginConfigValue[];
};
export const PLUGIN_RESOURCE_LIMITS = {cpuMillis:{default:1000,max:16000},memoryMiB:{default:512,max:32768}} as const;
export type PluginResources = {
  cpuMillis?: number;
  memoryMiB?: number;
  services?: Array<'postgres' | 'redis'>;
  storage?: {mountPath: string};
};

export type PluginManifest = {
  schemaVersion: typeof PLUGIN_MANIFEST_SCHEMA_VERSION;
  id: string;
  version: string;
  name?: string;
  capabilities: PluginCapability[];
  runtime: PluginRuntime;
  config?: PluginConfigField[];
  resources?: PluginResources;
  permissions?: {calls?: string[]; network?: 'private' | 'outbound'};
  artifacts?: {path:string;keyHeader?:string};
  configMigration?: {fromVersion:string;rename:Record<string,string>};
  dataSchema?: {writeVersion:number;readVersions:number[]};
  readiness?: {
    requiredTools?:string[];
    uiResources?:string[];
    selfTest?:{method:'GET';path:string;readOnly:true};
  };
};
export type PluginDesiredState = 'disabled' | 'enabled';
export type PluginObservedState = 'not_managed' | 'stopped' | 'starting' | 'ready' | 'stopping' | 'error';
export type PluginRegistration = {
  /** Management snapshot, independent of the runtime generation. */
  owner:string;
  configRevision:number;
  manifest: PluginManifest;
  desiredState: PluginDesiredState;
  observedState: PluginObservedState;
  lastError?: string;
  checkedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export class PluginManifestError extends Error {
  constructor(readonly field: string, message: string) {
    super(`${field} ${message}`);
  }
}

function invalid(field: string, message: string): never {
  throw new PluginManifestError(field, message);
}

function object(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) {
    invalid(field, '须为 JSON 对象');
  }
  if (Object.keys(value).some(key => !keys.includes(key))) invalid(field, '包含未声明字段');
  return value as Record<string, unknown>;
}

export function isPluginId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 96 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(value);
}

const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function remoteUrl(value: unknown, field: string): string {
  const message = '须为不含凭据、查询参数或片段的绝对 HTTP(S) 地址';
  if (typeof value !== 'string' || value.length > 2048 || /[\\\s\u0000-\u001f\u007f?#]/.test(value)) {
    invalid(field, message);
  }
  const [, authority] = /^https?:\/\/([^/]+)/i.exec(value) ?? [];
  // URL parsing discards empty userinfo, so reject the delimiter in the original authority.
  if (!authority || /[@%]/.test(authority) || !URL.canParse(value)) invalid(field, message);
  return value;
}

const imageComponent = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const registryLabel = '[a-z0-9]+(?:-+[a-z0-9]+)*';
const imageReference = new RegExp(
  `^(?:(?:${registryLabel})(?:\\.${registryLabel})*(?::\\d{1,5})?/)?${imageComponent}(?:/${imageComponent})*` +
  '(?:[:][\\w][\\w.-]{0,127}(?:@sha256:[a-f0-9]{64})?|@sha256:[a-f0-9]{64})$',
);

function readRuntime(value: unknown): PluginRuntime {
  const runtime = object(value, 'runtime', ['kind', 'url', 'appUrl', 'healthUrl', 'image', 'port', 'mcpPath', 'appPath', 'healthPath', 'engine', 'offlineImage', 'identity']);
  if (runtime.kind === 'remote') {
    const {url, appUrl, healthUrl} = object(value, 'runtime', ['kind', 'url', 'appUrl', 'healthUrl']);
    return {
      kind: 'remote', url: remoteUrl(url, 'runtime.url'),
      ...(appUrl !== undefined && {appUrl: remoteUrl(appUrl, 'runtime.appUrl')}),
      ...(healthUrl !== undefined && {healthUrl: remoteUrl(healthUrl, 'runtime.healthUrl')}),
    };
  }
  if (runtime.kind === 'container') {
    const {image, port, mcpPath, appPath, healthPath, engine, offlineImage, identity} = object(value, 'runtime', ['kind', 'image', 'port', 'mcpPath', 'appPath', 'healthPath', 'engine', 'offlineImage', 'identity']);
    if (typeof image !== 'string' || image.length > 512 || !imageReference.test(image)) {
      invalid('runtime.image', '须为带标签或 SHA-256 摘要的镜像引用');
    }
    if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) {
      invalid('runtime.port', '须为 1–65535 的整数');
    }
    if(engine!==undefined&&engine!=='binary'&&engine!=='wasm')invalid('runtime.engine','须为 binary 或 wasm');
    if(identity!==undefined&&identity!=='scoped-v2')invalid('runtime.identity','不支持的实例身份协议');
    let offline:OfflineImage|undefined;
    if(offlineImage!==undefined){
      const {sha256,bytes,platform,configId}=object(offlineImage,'runtime.offlineImage',['sha256','bytes','platform','configId']);
      if(typeof sha256!=='string'||! /^[a-f0-9]{64}$/.test(sha256)||typeof bytes!=='number'||!Number.isSafeInteger(bytes)||bytes<1024||bytes>MAX_OFFLINE_IMAGE_BYTES||(platform!=='linux/amd64'&&platform!=='linux/arm64')||!isLocalPluginImage(image)||typeof configId!=='string'||!isLocalPluginImage(configId))invalid('runtime.offlineImage','须为固定本地镜像 ID、归档摘要、大小和 Linux 架构');
      offline={sha256,bytes,platform,configId};
    }else if(isLocalPluginImage(image))invalid('runtime.image','本地镜像 ID 需要签名离线归档合同');
    return {
      kind: 'container', image,...(identity!==undefined&&{identity}),...(offline&&{offlineImage:offline}), ...(engine!==undefined&&{engine}), ...(port !== undefined && {port}),
      ...(mcpPath !== undefined && {mcpPath: runtimePath(mcpPath, 'runtime.mcpPath')}),
      ...(appPath !== undefined && {appPath: runtimePath(appPath, 'runtime.appPath')}),
      ...(healthPath !== undefined && {healthPath: runtimePath(healthPath, 'runtime.healthPath')}),
    };
  }
  return invalid('runtime.kind', '须为 remote 或 container');
}

function runtimePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || value.length > 512 ||
      !/^\/?[a-zA-Z0-9._~-]*(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(value) ||
      value.includes('//') || value.split('/').some(part => part === '.' || part === '..')) {
    invalid(field, '须为不含查询、片段或路径回退的站内相对路径');
  }
  return value;
}

export function isPluginConfigValue(field: PluginConfigField, value: unknown): value is PluginConfigValue {
  if (field.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) ||
      (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) return false;
  } else if (field.type === 'boolean') {
    if (typeof value !== 'boolean') return false;
  } else if (typeof value !== 'string' || value.length > 4096 || /[\u0000\r\n\uD800-\uDFFF]/u.test(value) ||
      ((field.required || field.type === 'secret') && !value.trim()) ||
      (field.key === PLUGIN_UPSTREAM_TOKEN_KEY && (!/^[!-~]+$/.test(value) || value.includes(',')))) return false;
  return !field.options || field.options.some(option => option === value);
}

function readConfig(value: unknown): PluginConfigField[] {
  if (!Array.isArray(value) || value.length > 32) invalid('config', '须为至多 32 项的数组');
  const seen = new Set<string>();
  return Array.from(value, (entry, index): PluginConfigField => {
    const field = `config[${index}]`;
    const {key, type, required, label, default: initial, min, max, options} =
      object(entry, field, ['key', 'type', 'required', 'label', 'default', 'min', 'max', 'options']);
    if (typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || key === 'constructor' || key.startsWith('MCP_RESOURCE_') || key.startsWith('MCP_WORKLOAD_') || seen.has(key)) {
      invalid(`${field}.key`, '须为唯一且有效的配置键');
    }
    if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'secret') {
      invalid(`${field}.type`, '须为 string、number、boolean 或 secret');
    }
    if (key === PLUGIN_UPSTREAM_TOKEN_KEY && type !== 'secret') invalid(`${field}.type`, '须为 secret');
    if (required !== undefined && typeof required !== 'boolean') invalid(`${field}.required`, '须为布尔值');
    if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label))) {
      invalid(`${field}.label`, '须为 1–80 位的单行文本');
    }
    if (min !== undefined && (type !== 'number' || typeof min !== 'number' || !Number.isFinite(min))) invalid(`${field}.min`, '须为有限数字');
    if (max !== undefined && (type !== 'number' || typeof max !== 'number' || !Number.isFinite(max))) invalid(`${field}.max`, '须为有限数字');
    if (typeof min === 'number' && typeof max === 'number' && min > max) invalid(`${field}.max`, '须大于或等于 min');
    const result: PluginConfigField = {
      key, type, ...(required !== undefined && {required}), ...(label !== undefined && {label}),
      ...(min !== undefined && {min}), ...(max !== undefined && {max}),
    };
    if (options !== undefined) {
      if (type === 'secret' || !Array.isArray(options) || !options.length || options.length > 32 ||
          [...options].some(option => !isPluginConfigValue(result, option)) || new Set(options).size !== options.length) {
        invalid(`${field}.options`, '须为至多 32 项去重的有效非敏感值');
      }
      result.options = [...options];
    }
    if (initial !== undefined) {
      if (type === 'secret' || !isPluginConfigValue(result, initial)) invalid(`${field}.default`, '须为有效的非敏感值');
      result.default = initial;
    }
    seen.add(key);
    return result;
  });
}

function readResources(value: unknown): PluginResources {
  const input = object(value, 'resources', ['cpuMillis', 'memoryMiB', 'services', 'storage']);
  const result: PluginResources = {};
  for (const key of ['cpuMillis', 'memoryMiB'] as const) {
    if (!Object.hasOwn(input, key)) continue;
    const quantity = input[key];
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity>PLUGIN_RESOURCE_LIMITS[key].max) {
      invalid(`resources.${key}`, '须为 1–'+PLUGIN_RESOURCE_LIMITS[key].max+' 的整数');
    }
    result[key] = quantity;
  }
  if (input.services !== undefined) {
    if (!Array.isArray(input.services) || input.services.length === 0 || input.services.length > 2 ||
        input.services.some(service => service !== 'postgres' && service !== 'redis') ||
        new Set(input.services).size !== input.services.length) invalid('resources.services', '须为去重的 postgres、redis 服务列表');
    result.services = [...input.services] as Array<'postgres' | 'redis'>;
  }
  if (input.storage !== undefined) {
    const storage = object(input.storage, 'resources.storage', ['mountPath']);
    const path = storage.mountPath;
    if (typeof path !== 'string' || !/^\/(?:data|var\/lib\/[A-Za-z0-9_-]+)(?:\/[A-Za-z0-9_.-]+)*$/.test(path) || path.length > 256 ||
        path.split('/').some(part => part === '.' || part === '..') || path.includes('//') || /[\u0000-\u001f]/.test(path)) {
      invalid('resources.storage.mountPath', '须为绝对容器路径且不可包含路径回退');
    }
    result.storage = {mountPath: path};
  }
  if (Object.keys(result).length === 0) invalid('resources', '须至少声明一项资源需求');
  return result;
}

function readReadiness(value:unknown, hasMcp:boolean):NonNullable<PluginManifest['readiness']> {
  const fields = object(value,'readiness',['requiredTools','uiResources','selfTest']);
  const result:NonNullable<PluginManifest['readiness']>={};
  for(const key of ['requiredTools','uiResources'] as const){
    const list=fields[key];
    if(list===undefined)continue;
    const tools=key==='requiredTools';
    if(!hasMcp || !Array.isArray(list) || !list.length || list.length>(tools?128:16) ||
      new Set(list).size!==list.length || !Array.from(list).every(item=>typeof item==='string' &&
        (tools?/^[A-Za-z0-9_.-]{1,128}$/.test(item):item.length<=1024 && /^ui:\/\/[^\s\u0000-\u001f\u007f]+$/.test(item)))) {
      invalid('readiness.'+key,'须为支持 MCP 的插件声明唯一有效的就绪检查项');
    }
    result[key]=[...list];
  }
  if(fields.selfTest!==undefined){
    const {method,path,readOnly}=object(fields.selfTest,'readiness.selfTest',['method','path','readOnly']);
    const absolute=runtimePath(path,'readiness.selfTest.path');
    if(method!=='GET'||readOnly!==true||!absolute.startsWith('/')||absolute==='/') {
      invalid('readiness.selfTest','只支持插件内明确声明只读的 GET 自检路径');
    }
    result.selfTest={method,path:absolute,readOnly};
  }
  if(!Object.keys(result).length)invalid('readiness','须声明至少一项就绪条件');
  return result;
}

export function validatePluginManifest(value: unknown): PluginManifest {
  const input = object(value, 'manifest', ['schemaVersion', 'id', 'version', 'name', 'capabilities', 'runtime', 'config', 'resources', 'permissions','artifacts','configMigration','dataSchema','readiness']);
  const {schemaVersion, id, version, name, capabilities, runtime, config, resources, permissions,artifacts,configMigration,dataSchema} = input;
  if (schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION) invalid('schemaVersion', '当前仅支持 1');
  if (!isPluginId(id)) invalid('id', '须为 1–96 位小写字母和数字，可用点、连字符或下划线分段');
  if (typeof version !== 'string' || version.length > 128 || !semver.test(version)) invalid('version', '须为语义化版本');
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))) {
    invalid('name', '须为 1–80 位、首尾无空白的单行名称');
  }
  if (!Array.isArray(capabilities) || !capabilities.length || capabilities.length > 2 ||
    [...capabilities].some(item => item !== 'mcp' && item !== 'app') || new Set(capabilities).size !== capabilities.length) {
    invalid('capabilities', '须声明 mcp 或 app，且不可重复');
  }
  const parsedRuntime = readRuntime(runtime);
  if(parsedRuntime.kind==='container'&&!parsedRuntime.port)invalid('runtime.port','容器须声明服务端口');
  if(parsedRuntime.kind==='remote'&&capabilities.includes('app')&&!parsedRuntime.appUrl)invalid('runtime.appUrl','Web 应用须声明访问地址');
  const parsedResources = resources === undefined ? undefined : readResources(resources);
  if (parsedRuntime.kind === 'remote' && (parsedResources?.services?.length || parsedResources?.storage)) {
    invalid('resources', '外部资源仅支持由容器运行时绑定');
  }
  let parsedPermissions:PluginManifest['permissions'];
  if(permissions!==undefined){
    const {calls,network}=object(permissions,'permissions',['calls','network']);
    if(calls!==undefined&&(!Array.isArray(calls)||calls.length>16||!calls.every(v=>isPluginId(v)&&v!==id)||new Set(calls).size!==calls.length))invalid('permissions.calls','须为至多 16 个其他插件 ID');
    if(network!==undefined&&network!=='private'&&network!=='outbound')invalid('permissions.network','须为 private 或 outbound');
    if(network!==undefined&&parsedRuntime.kind==='remote')invalid('permissions.network','远程运行时无法由平台实施网络隔离');
    if(network==='private'&&parsedResources?.services?.length)invalid('permissions.network','私有网络暂不支持数据库服务绑定');
    if(network==='private'&&Array.isArray(calls)&&calls.length)invalid('permissions','私有网络模式不支持跨插件出站调用');
    parsedPermissions={...(calls!==undefined&&{calls:[...(calls as string[])]}),...(network!==undefined&&{network})};
  }
  let parsedArtifacts:PluginManifest['artifacts'];
  if(artifacts!==undefined){
    const {path,keyHeader}=object(artifacts,'artifacts',['path','keyHeader']);
    const prefix=runtimePath(path,'artifacts.path');
    if(!capabilities.includes('mcp')||!prefix.startsWith('/')||prefix==='/'||prefix.endsWith('/'))invalid('artifacts.path','须为非根目录的绝对站内路径，且声明 MCP 能力');
    if(keyHeader!==undefined&&(typeof keyHeader!=='string'||!/^x-[a-z0-9-]{1,32}-artifact-key$/.test(keyHeader)))invalid('artifacts.keyHeader','须为 x-*-artifact-key');
    parsedArtifacts={path:prefix,...(keyHeader!==undefined&&{keyHeader})};
  }
  const parsedConfig=config===undefined?undefined:readConfig(config);
  if(parsedRuntime.kind==='container'&&parsedRuntime.identity==='scoped-v2'&&(!capabilities.includes('mcp')||!capabilities.includes('app')||!parsedConfig?.some(f=>f.key===PLUGIN_UPSTREAM_TOKEN_KEY&&f.type==='secret'&&f.required)))invalid('runtime.identity','scoped-v2 需要 MCP、应用及必填上游密钥');
  let parsedMigration:PluginManifest['configMigration'];
  if(configMigration!==undefined){
    const {fromVersion,rename}=object(configMigration,'configMigration',['fromVersion','rename']);
    if(typeof fromVersion!=='string'||fromVersion.length>128||!semver.test(fromVersion)||fromVersion===version)invalid('configMigration.fromVersion','须为不同的来源版本');
    if(!rename||typeof rename!=='object'||Object.getPrototypeOf(rename)!==Object.prototype)invalid('configMigration.rename','须为配置键映射');
    const entries=Object.entries(rename);
    const validKey=(key:unknown):key is string=>typeof key==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)&&key!=='constructor'&&key!==PLUGIN_UPSTREAM_TOKEN_KEY&&!key.startsWith('MCP_RESOURCE_')&&!key.startsWith('MCP_WORKLOAD_');
    if(!entries.length||entries.length>32||entries.some(([from,to])=>!validKey(from)||!validKey(to)||from===to||!parsedConfig?.some(f=>f.key===to))||new Set(entries.map(([,to])=>to)).size!==entries.length)invalid('configMigration.rename','须为一对一的有效配置键映射');
    parsedMigration={fromVersion,rename:Object.fromEntries(entries) as Record<string,string>};
  }
  let parsedDataSchema:PluginManifest['dataSchema'];
  if(dataSchema!==undefined){
    const {writeVersion,readVersions}=object(dataSchema,'dataSchema',['writeVersion','readVersions']);
    const validVersion=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=1&&v<=2147483647;
    if(!validVersion(writeVersion)||!Array.isArray(readVersions)||readVersions.length<1||readVersions.length>16||!readVersions.every(validVersion)||!readVersions.includes(writeVersion)||new Set(readVersions).size!==readVersions.length)invalid('dataSchema','写入版本必须是正整数，读取版本必须包含写入版本且不重复（最多 16 个）');
    parsedDataSchema={writeVersion,readVersions:[...readVersions]};
  }
  return {
    schemaVersion, id, version, ...(name !== undefined && {name}), capabilities: [...capabilities],
    runtime: parsedRuntime,
    ...(input.readiness!==undefined&&{readiness:readReadiness(input.readiness,capabilities.includes('mcp'))}),
    ...(parsedConfig!==undefined&&{config:parsedConfig}),
    ...(parsedMigration!==undefined&&{configMigration:parsedMigration}),
    ...(parsedDataSchema!==undefined&&{dataSchema:parsedDataSchema}),
    ...(parsedResources !== undefined && {resources: parsedResources}),
    ...(parsedPermissions!==undefined&&{permissions:parsedPermissions}),
    ...(parsedArtifacts!==undefined&&{artifacts:parsedArtifacts}),
  };
}

export function readPluginDesiredState(value: unknown): PluginDesiredState {
  const {desiredState} = object(value, 'request', ['desiredState']);
  if (desiredState !== 'enabled' && desiredState !== 'disabled') invalid('desiredState', '须为 enabled 或 disabled');
  return desiredState;
}
