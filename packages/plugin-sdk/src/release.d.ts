import type {PluginManifest} from '../dist/plugin-manifest.js';
export function createReleasePackage(input:unknown,privateKey:string|Buffer):{manifest:PluginManifest;digest:string;envelope:{package:string;signature:string;publicKey:string};compressed:Buffer};
