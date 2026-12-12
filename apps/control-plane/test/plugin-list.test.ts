import assert from 'node:assert/strict';
import {test} from 'node:test';
import {listWindow} from '../src/list-window.js';
import {measureGateway, measureLists} from './plugin-list-fixture.js';

test('list windows are bounded when requested, and opt-in for existing callers', () => {
  assert.equal(listWindow({}), undefined);
  assert.deepEqual(listWindow({offset: '33'}), {limit: 50, offset: 33});
  assert.deepEqual(listWindow({limit: '200'}), {limit: 200, offset: 0});
  for (const invalid of [null, [], '0x10', '1.0', '9007199254740992', '-1']) {
    assert.throws(() => listWindow({offset: invalid}), /分页/);
  }
});

test('SQLite plugin and key list SELECT budgets stay constant at 10, 100 and 500 registrations', async () => {
  const results = await measureLists();
  assert.deepEqual(results.map(r => r.keys), [1, 1, 1]);
  assert.deepEqual(results.map(r => r.plugins), [1, 1, 1]);
});

test('signed SDK discovery and tool dispatch stay inside per-phase SELECT budgets', async () => {
  for (const n of [1, 4] as const) {
    const sample = await measureGateway(n);
    // Deliberately allow small implementation changes, not a return to the
    // old 100/391 cold, 28/103 cached, 38 call-query pattern.
    assert.ok(sample.first > 0 && sample.first <= 4 + 22 * n, JSON.stringify(sample));
    assert.ok(sample.cached > 0 && sample.cached <= 4 + 9 * n, JSON.stringify(sample));
    assert.ok(sample.call > 0 && sample.call <= 12, JSON.stringify(sample));
    assert.ok(sample.firstProofs > 0 && sample.firstProofs <= 5 * n, JSON.stringify(sample));
  }
});
