import {verifyPackedSDK} from './verify-sdk-consumer.mjs';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
const dir=process.argv[2];
if(!dir||process.argv.length!==3)throw Error('usage: npm run sdk:pack -- <new-output-directory>');
const out=resolve(dir);
mkdirSync(out,{mode:0o755});
const packages=['control-contracts','share-contracts','control-client','plugin-sdk','sqlite-file-backup'];
const run=args=>execFileSync('npm',args,{stdio:'inherit'});
// Each workspace prepack builds once in dependency order.
const entries=[];
for(const name of packages){
 const manifest=JSON.parse(readFileSync(join('packages',name,'package.json'),'utf8'));
 run(['pack','-w',manifest.name,'--pack-destination',out]);
 const filename=manifest.name.replace(/^@/,'').replace('/','-')+'-'+manifest.version+'.tgz';
 const sha256=createHash('sha256').update(readFileSync(join(out,filename))).digest('hex');
 entries.push({name:manifest.name,version:manifest.version,filename,sha256});
}
// Only mark an artifact set releasable after a real, isolated installation.
verifyPackedSDK(out,entries);
writeFileSync(join(out,'sdk-release.json'),JSON.stringify({packages:entries},null,2)+'\n',{flag:'wx'});
