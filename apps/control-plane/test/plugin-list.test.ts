import assert from 'node:assert/strict';
import {test} from 'node:test';
import {listWindow} from '../src/list-window.js';
import {measureLists} from './plugin-list-fixture.js';

test('list windows are bounded when requested, and opt-in for existing callers', () => {
  assert.equal(listWindow({}), undefined);
  assert.deepEqual(listWindow({offset: '33'}), {limit: 50, offset: 33});
  assert.deepEqual(listWindow({limit: '200'}), {limit: 200, offset: 0});
  for (const invalid of [null, [], '0x10', '1.0', '9007199254740992', '-1']) {
    assert.throws(() => listWindow({offset: invalid}), /分页/);
  }
});

test('SQLite plugin key list SELECT budget stays constant at 10, 100 and 500 registrations', async () => {
  const results = await measureLists();
  assert.deepEqual(results.map(r => r.keys), [1, 1, 1]);
});
