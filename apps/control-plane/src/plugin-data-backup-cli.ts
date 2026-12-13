import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {runPluginDataBackupCli} from './plugin-data-backup.js';
export {pluginDataBackup} from './plugin-data-backup.js';

// The service is shared with the Runner. Keep the process entry point out of
// that chunk, including when invoked through a symlink. Early Node 24 builds
// predate import.meta.main.
if(import.meta.main??(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url))){
  await runPluginDataBackupCli(process.argv.slice(2));
}
