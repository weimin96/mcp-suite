// Ship the same credential-free browser sandbox as the management UI. This
// runs in the source workspace only; installed SDKs never access a Suite tree.
import {copyFileSync,mkdirSync} from 'node:fs';
const dist=new URL('../dist/devtools/',import.meta.url);
const source=new URL('../../../apps/control-plane/public/',import.meta.url);
mkdirSync(dist,{recursive:true});
for(const file of ['plugin-apps.js','plugin-app-frame.js','plugin-app-frame.html'])
  copyFileSync(new URL(file,source),new URL(file,dist));
