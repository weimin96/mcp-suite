#!/usr/bin/env node
import {generateKeyPairSync} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {basename,join} from 'node:path';

const args=process.argv.slice(2);
if(args[0]==='keygen'){
  const dir=args[1];if(!dir){console.error('usage: node scripts/plugin-package.mjs keygen <output-directory>');process.exit(2);}
  const pair=generateKeyPairSync('ed25519');writeFileSync(join(dir,'plugin-signing-private.pem'),pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'});const pub=pair.publicKey.export({type:'spki',format:'der'});writeFileSync(join(dir,'plugin-signing-public.b64'),Buffer.from(pub).toString('base64')+'\n',{mode:0o644,flag:'wx'});process.exit(0);
}
const [directory,privateKeyPath,output]=args;
if(args.length!==3||!directory||!privateKeyPath||!output)throw Error('usage: node scripts/plugin-package.mjs <package-directory> <ed25519-private-key.pem> <output.json|.mcpplug> | keygen <output-directory>');
if(basename(directory)!=='package')throw Error('package directory must be named package');
// Keep the old invocation, not its non-deterministic tar implementation.
process.argv.splice(2,3,'sign',join(directory,'plugin-manifest.json'),privateKeyPath,output);
await import('../packages/plugin-sdk/src/cli.mjs');
