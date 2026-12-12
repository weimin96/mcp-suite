import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

test('DBHub 通过真实控制面插件网关读取隔离 SQLite，并验证撤权', {
  skip: !process.env.DBHUB_REPO && '设置 DBHUB_REPO 后运行真实 DBHub 验收',
}, () => {
  const script = fileURLToPath(new URL('../scripts/smoke-plugin-dbhub.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {stdio: 'inherit'});
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `DBHub 验收失败 (${result.signal ?? result.status})`);
});
