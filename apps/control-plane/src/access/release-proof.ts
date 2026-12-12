import type {SQLOutputValue} from 'node:sqlite';
import type {Store} from '../db.js';

export type ProofSource = Pick<Store, 'getPlugin'> & (
  Pick<Store, 'pluginAccessRead'> |
  {readReleaseProof(id: string, version: string): Record<string, SQLOutputValue> | undefined}
);

// The runner has a read-only projection. Only the control-plane repository
// gets a transaction; callers never need to open an arbitrary SQL connection.
export function readReleaseProof(source: ProofSource, id: string, version: string) {
  if ('readReleaseProof' in source) return source.readReleaseProof(id, version);
  return source.pluginAccessRead(db => db.prepare(`
    SELECT manifest,digest,signer,signature,public_key AS publicKey
    FROM mcp_plugin_releases WHERE plugin_id=? AND version=?
  `).get(id, version));
}
