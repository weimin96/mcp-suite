import type {Client} from '@modelcontextprotocol/client';
import type {IncomingHttpHeaders, OutgoingHttpHeaders} from 'node:http';
import type {PluginConfigValue} from '../dist/plugin-manifest.js';

export interface NativeFixtureOptions {
  manifestPath: string | URL;
  image?: string;
  config?: Record<string, PluginConfigValue>;
  /** Absolute path to a built platform dist, or MCP_SUITE_CONTROL_DIST. */
  controlDist?: string;
}

export interface NativePluginFixture {
  id: string;
  random: string;
  secret: string;
  owner: string;
  base: string;
  admin<T = unknown>(path: string, method?: string, body?: unknown, status?: number, expected?: {owner: string; configRevision: number}): Promise<T>;
  connect(key: string, session?: string): Promise<Client>;
  tool<T = unknown>(client: Client, name: string, args?: Record<string, unknown>): Promise<T>;
  wait<T>(label: string, predicate: () => T | Promise<T>, timeout?: number): Promise<Exclude<T, false | null | undefined>>;
  browser(session: string, origin: string, ...args: string[]): string;
  browsers: string[];
  wire(url: string | URL, cookie?: string, options?: {
    method?: string; headers?: OutgoingHttpHeaders; body?: string | Uint8Array;
  }): Promise<{status: number; headers: IncomingHttpHeaders; body: string}>;
  docker(args: string[]): string;
  closeClients(): Promise<void>;
}

export function withNativePluginFixture(
  options: NativeFixtureOptions, scenario: (fixture: NativePluginFixture) => void | Promise<void>
): Promise<void>;
