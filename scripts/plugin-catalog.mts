import {publishCatalog} from '../packages/plugin-sdk/src/cli-catalog.mjs';
const [target,...files]=process.argv.slice(2);
await publishCatalog(target,files);
