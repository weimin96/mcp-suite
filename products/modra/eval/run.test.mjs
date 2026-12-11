import assert from 'node:assert/strict';
import test from 'node:test';
import {
  scenarios, modelPrompt, expectedCutVolume, failureCategory,
  classifyToolCall, settleModel
} from './support.mjs';

test('approval failures are classified explicitly', () => {
  assert.equal(failureCategory({ message: 'MCP tool call requires approval' }), 'approval_required');
  assert.equal(failureCategory({ message: 'requires approval' }), 'approval_required');
  assert.equal(failureCategory({ message: 'tool execution failed' }), undefined);
  assert.equal(failureCategory({ message: 42 }), undefined);
  assert.equal(failureCategory(undefined), undefined);
});

test('tool call records keep category and outcome separate', () => {
  assert.deepEqual(classifyToolCall({
    tool: 'model_execute',
    status: 'failed',
    error: { message: 'tool call requires approval' }
  }), {
    tool: 'model_execute',
    failureCategory: 'approval_required',
    outcome: 'failed'
  });
  assert.deepEqual(classifyToolCall({ tool: 'model_execute', status: 'completed' }), {
    tool: 'model_execute',
    outcome: 'completed'
  });
  assert.equal(classifyToolCall({ tool: 'model_execute', result: { isError: true } }).outcome, 'failed');
  assert.equal(classifyToolCall({ tool: 'model_execute', result: { is_error: true } }).outcome, 'failed');
  assert.equal(classifyToolCall({ tool: 'model_execute', status: 'running' }).outcome, 'incomplete');
});

test('synthetic scenarios remain distinct and fully specified', () => {
  assert.equal(scenarios.length, 2);
  assert.equal(new Set(scenarios.map(scenario => scenario.id)).size, scenarios.length);
  for (const scenario of scenarios) {
    assert.ok(scenario.cutter.name);
    assert.ok(['cylinder', 'box'].includes(scenario.cutter.kind));
    assert.equal(scenario.cutter.position.length, 3);
  }
});

test('prompt describes the selected cutter without leaking runner state', () => {
  const hole = modelPrompt({ id: 'project-1', objects: [{ id: 'box-1' }] }, scenarios[0]);
  assert.match(hole, /project-1/);
  assert.match(hole, /box-1/);
  assert.match(hole, /Through-hole cutter/);
  assert.match(hole, /radius 7 mm, height 60 mm and position \[4, 20, 0\]/);
  const slot = modelPrompt({ id: 'project-2', objects: [{ id: 'box-2' }] }, scenarios[1]);
  assert.match(slot, /Through-slot cutter/);
  assert.match(slot, /width 8 mm, depth 12 mm, height 60 mm and position \[-6, 20, 4\]/);
});

test('expected removed volume follows the cutter shape', () => {
  assert.ok(Math.abs(expectedCutVolume(scenarios[0], 40) - Math.PI * 49 * 40) < 1e-9);
  assert.equal(expectedCutVolume(scenarios[1], 40), 8 * 12 * 40);
});

test('timeout stops the child before draining and reports timeout', { timeout: 2_000 }, async () => {
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const order = [];
  const status = await settleModel({
    done,
    timeoutMs: 10,
    signal: new AbortController().signal,
    stop: () => {
      order.push('stop');
      resolveDone({ code: null, signal: 'SIGKILL' });
    },
    drain: async () => {
      assert.deepEqual(order, ['stop']);
      order.push('read');
    },
    completed: () => false,
    failed: () => false
  });
  assert.equal(status, 'timeout');
  assert.deepEqual(order, ['stop', 'read']);
});

test('turn events are drained before status is decided', async () => {
  let completed = false;
  const order = [];
  const status = await settleModel({
    done: Promise.resolve({ code: 0, signal: null }),
    timeoutMs: 1_000,
    signal: new AbortController().signal,
    stop: () => order.push('stop'),
    drain: async () => {
      completed = true;
      order.push('read');
    },
    completed: () => completed,
    failed: () => false
  });
  assert.equal(status, 'completed');
  assert.deepEqual(order, ['stop', 'read']);
});

test('interrupted runs still stop and drain before reporting', { timeout: 2_000 }, async () => {
  const controller = new AbortController();
  controller.abort();
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const order = [];
  const status = await settleModel({
    done,
    timeoutMs: 1_000,
    signal: controller.signal,
    stop: () => {
      order.push('stop');
      resolveDone({ code: null, signal: 'SIGTERM' });
    },
    drain: async () => { order.push('read'); },
    completed: () => false,
    failed: () => false
  });
  assert.equal(status, 'interrupted');
  assert.deepEqual(order, ['stop', 'read']);
});

test('spawn failures are classified without waiting for a timeout', async () => {
  const status = await settleModel({
    done: Promise.resolve({ code: null, signal: null, spawnFailed: true }),
    timeoutMs: 1_000,
    signal: new AbortController().signal,
    stop: () => {},
    drain: async () => {},
    completed: () => false,
    failed: () => false
  });
  assert.equal(status, 'codex_unavailable');
});
