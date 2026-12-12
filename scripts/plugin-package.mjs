#!/usr/bin/env node
import {createPrivateKey,createPublicKey,createHash,sign,generateKeyPairSync} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';

const canonical=value=>Array.isArray(value)?`[${value.map(canonical).join(',')}]`:value&&typeof value==='object'?`{${Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')}}`:JSON.stringify(value);
const args=process.argv.slice(2);
if(args[0]==='keygen'){
  const dir=args[1];if(!dir){console.error('usage: node scripts/plugin-package.mjs keygen <output-directory>');process.exit(2);}
  const pair=generateKeyPairSync('ed25519');writeFileSync(join(dir,'plugin-signing-private.pem'),pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'});const pub=pair.publicKey.export({type:'spki',format:'der'});writeFileSync(join(dir,'plugin-signing-public.b64'),Buffer.from(pub).toString('base64')+'\n',{mode:0o644,flag:'wx'});process.exit(0);
}
const [directory,privateKeyPath,output]=args;
if(!directory||!privateKeyPath||!output){console.error('usage: node scripts/plugin-package.mjs <package-directory> <ed25519-private-key.pem> <output.json> | keygen <output-directory>');process.exit(2);}
const key=createPrivateKey(readFileSync(privateKeyPath));if(key.asymmetricKeyType!=='ed25519')throw new Error('signing key must be Ed25519');
if(basename(directory)!=='package')throw new Error('package directory must be named package');
const manifest=JSON.parse(readFileSync(join(directory,'plugin-manifest.json'),'utf8'));
const tmp=join(tmpdir(),'mcp-plugin-'+randomBytes(8).toString('hex')+'.tgz');
try{
  execFileSync('tar',['--format','ustar','-czf',tmp,'-C',dirname(directory),'package'],{stdio:'ignore'});
  const archive=readFileSync(tmp);const digest=createHash('sha256').update(archive).digest('hex');
  const signature=sign(null,Buffer.from(canonical({manifest,digest})),key).toString('base64');
  const publicKey=createPublicKey(key).export({type:'spki',format:'pem'}).toString();
  const envelope=Buffer.from(JSON.stringify({package:archive.toString('base64'),signature,publicKey})+'\n');
  writeFileSync(output,output.endsWith('.mcpplug')?gzipSync(envelope):envelope,{mode:0o600,flag:'wx'});
}finally{try{execFileSync('rm',['-f',tmp]);}catch{}}
