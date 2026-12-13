import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, root), 'utf8'));

test('platform workspace does not contain legacy product projects', () => {
  assert.equal(existsSync(new URL('products', root)), false,
    'MCP product repositories and their generated files belong outside MCP Suite');
  assert.deepEqual(json('package.json').workspaces, ['apps/*', 'packages/*']);
  const packages = json('package-lock.json').packages;
  for (const [path, entry] of Object.entries(packages)) {
    assert.doesNotMatch(path, /^products(?:\/|$)/);
    if (entry && typeof entry === 'object' && 'resolved' in entry && typeof entry.resolved === 'string') {
      assert.doesNotMatch(entry.resolved, /^(?:file:)?(?:\.\/)?products(?:\/|$)/);
    }
  }
});
