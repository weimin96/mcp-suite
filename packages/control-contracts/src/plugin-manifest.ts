export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;
export const MAX_PLUGIN_MANIFEST_BYTES = 16 * 1024;

export type PluginCapability = 'mcp' | 'app';
export type PluginRuntime = {kind: 'remote'; url: string} | {kind: 'container'; image: string};
export type PluginConfigField = {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'secret';
  required?: boolean;
};
export type PluginResources = {cpuMillis?: number; memoryMiB?: number};

export type PluginManifest = {
  schemaVersion: typeof PLUGIN_MANIFEST_SCHEMA_VERSION;
  id: string;
  version: string;
  name?: string;
  capabilities: PluginCapability[];
  runtime: PluginRuntime;
  config?: PluginConfigField[];
  resources?: PluginResources;
};
export type PluginDesiredState = 'disabled' | 'enabled';
export type PluginRegistration = {
  manifest: PluginManifest;
  desiredState: PluginDesiredState;
  observedState: 'not_managed';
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

function remoteUrl(value: unknown): string {
  const field = 'runtime.url';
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
  const input = object(value, 'runtime', ['kind', 'url', 'image']);
  if (input.kind === 'remote') {
    if (Object.hasOwn(input, 'image')) invalid('runtime', '远程运行描述只能声明 url');
    return {kind: 'remote', url: remoteUrl(input.url)};
  }
  if (input.kind === 'container') {
    if (Object.hasOwn(input, 'url')) invalid('runtime', '容器运行描述只能声明 image');
    if (typeof input.image !== 'string' || input.image.length > 512 || !imageReference.test(input.image)) {
      invalid('runtime.image', '须为带标签或 SHA-256 摘要的镜像引用');
    }
    return {kind: 'container', image: input.image};
  }
  return invalid('runtime.kind', '须为 remote 或 container');
}

function readConfig(value: unknown): PluginConfigField[] {
  if (!Array.isArray(value) || value.length > 32) invalid('config', '须为至多 32 项的数组');
  const seen = new Set<string>();
  return Array.from(value, (entry, index): PluginConfigField => {
    const field = `config[${index}]`;
    const {key, type, required} = object(entry, field, ['key', 'type', 'required']);
    if (typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || key === 'constructor' || seen.has(key)) {
      invalid(`${field}.key`, '须为唯一且有效的配置键');
    }
    if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'secret') {
      invalid(`${field}.type`, '须为 string、number、boolean 或 secret');
    }
    if (required !== undefined && typeof required !== 'boolean') invalid(`${field}.required`, '须为布尔值');
    seen.add(key);
    return {key, type, ...(required !== undefined && {required})};
  });
}

function readResources(value: unknown): PluginResources {
  const input = object(value, 'resources', ['cpuMillis', 'memoryMiB']);
  const result: PluginResources = {};
  for (const key of ['cpuMillis', 'memoryMiB'] as const) {
    if (!Object.hasOwn(input, key)) continue;
    const quantity = input[key];
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1) {
      invalid(`resources.${key}`, '须为正整数');
    }
    result[key] = quantity;
  }
  if (Object.keys(result).length === 0) invalid('resources', '须至少声明一项资源需求');
  return result;
}

export function validatePluginManifest(value: unknown): PluginManifest {
  const input = object(value, 'manifest', ['schemaVersion', 'id', 'version', 'name', 'capabilities', 'runtime', 'config', 'resources']);
  const {schemaVersion, id, version, name, capabilities, runtime, config, resources} = input;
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
  return {
    schemaVersion, id, version, ...(name !== undefined && {name}), capabilities: [...capabilities],
    runtime: readRuntime(runtime),
    ...(config !== undefined && {config: readConfig(config)}),
    ...(resources !== undefined && {resources: readResources(resources)}),
  };
}

export function readPluginDesiredState(value: unknown): PluginDesiredState {
  const {desiredState} = object(value, 'request', ['desiredState']);
  if (desiredState !== 'enabled' && desiredState !== 'disabled') invalid('desiredState', '须为 enabled 或 disabled');
  return desiredState;
}
