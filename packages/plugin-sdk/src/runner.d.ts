import type {PluginHandle} from './index.js';
import type {PathLike} from 'node:fs';

export interface GuestDescriptor {
  name: string;
  version: string;
  engine: 'binary' | 'wasm';
  entry: string;
  timeoutMs: number;
  tools: { name: string; description: string }[];
}

type GuestText = { type: 'text'; text: string };
export type GuestResult =
  | {isError: true; content: [GuestText]; structuredContent?: never}
  | {isError?: false; content: [GuestText]; structuredContent: Record<string, unknown>};

export function readDescriptor(path: PathLike): GuestDescriptor;
export function createGuestInvoker(descriptor: GuestDescriptor):
  (name: string, args: Record<string, unknown>) => Promise<GuestResult>;
export function startGuest(path: PathLike): Promise<PluginHandle>;
