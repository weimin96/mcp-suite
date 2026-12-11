import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const modra = fileURLToPath(new URL('../', import.meta.url));
const scenario = 'box-through-hole-v1';
const profiles = ['full', 'compact'];
const profile = process.argv[2] ?? 'both';
const timeoutMs = Number(process.env.MODRA_EVAL_TIMEOUT_MS ?? 180_000);
if (process.argv.length > 3 || !['both', ...profiles].includes(profile)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
  console.error('Usage: node products/modra/eval/run.mjs [both|full|compact]');
  process.exit(2);
}

function launch(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const done = new Promise(resolve => {
    child.once('error', () => resolve({ code: null, signal: null, spawnFailed: true }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, done };
}

function stop({ child }) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function deadline(task, ms, signal) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      task,
      delay(ms, null, { signal: AbortSignal.any([timer.signal, signal]) })
    ]);
  } finally {
    timer.abort();
  }
}

async function json(origin, path, body, headers) {
  const response = await fetch(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error('http_failed');
  return response.json();
}

async function catalog(origin, profileName) {
  const response = await json(origin, '/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}
  }, {
    accept: 'application/json, text/event-stream',
    ...(profileName === 'compact' && { 'x-modra-tool-profile': 'compact' })
  });
  assert.ok(Array.isArray(response.result?.tools));
  return response.result.tools;
}

const tokenFields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
async function model(origin, cwd, profileName, fixture, toolNames, signal) {
  const prompt = [
    'This is a synthetic Modra benchmark. Use only the modra_eval MCP tools.',
    'Do not use shell commands, local files, other tool servers, or the web.',
    `Edit the existing project ${fixture.id}. Its starter box has ID ${fixture.objects[0].id}.`,
    'Keep the starter box dimensions, position and other properties unchanged apart from adding a feature.',
    'Make one vertical through-hole by subtracting a cylinder named Through-hole cutter,',
    'with radius 7 mm, height 60 mm and position [4, 20, 0].',
    'Keep the cutter as the linked tool of the Boolean subtract feature. Save the result in the existing project.'
  ].join('\n');
  const header = profileName === 'compact' ? ', http_headers = { "x-modra-tool-profile" = "compact" }' : '';
  const server = `{ url = "${origin}/mcp", required = true${header} }`;
  const started = performance.now();
  const proc = launch('codex', [
    '-a', 'never', 'exec', '--json', '--ephemeral', '--skip-git-repo-check',
    '--sandbox', 'read-only',
    '-c', `mcp_servers={ modra_eval = ${server} }`,
    '-c', 'web_search="disabled"',
    '-c', 'features.memories=false',
    '-c', 'features.hooks=false',
    '-c', 'shell_environment_policy.inherit="none"',
    prompt
  ], { cwd });
  const calls = new Map();
  const usage = {};
  let completed = false;
  let failed = false;
  let otherToolCalls = 0;
  const stream = createInterface({ input: proc.child.stdout });
  const read = (async () => {
    for await (const line of stream) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'turn.completed') {
        completed = true;
        for (const key of tokenFields) {
          const count = event.usage?.[key];
          if (Number.isSafeInteger(count) && count >= 0) usage[key] = (usage[key] ?? 0) + count;
        }
      }
      if (event.type === 'turn.failed') failed = true;
      const item = event.item;
      if (item?.type === 'mcp_tool_call' && item.server === 'modra_eval' && toolNames.has(item.tool)) {
        calls.set(item.id, {
          tool: item.tool,
          ...(item.error?.message?.includes("requires approval") ? { failureCategory: "approval_required" } : {}),
          outcome: item.status === 'failed' || item.error || (item.result?.isError === true || item.result?.is_error === true)
            ? 'failed' : item.status === 'completed' ? 'completed' : 'incomplete'
        });
      } else if (event.type === 'item.started' && [
        'mcp_tool_call', 'command_execution', 'web_search', 'file_change'
      ].includes(item?.type)) {
        otherToolCalls++;
      }
    }
  })();

  let status;
  try {
    const exit = await deadline(proc.done, timeoutMs, signal);
    await read;
    status = !exit ? 'timeout' : exit.spawnFailed ? 'codex_unavailable'
      : exit.code !== 0 || failed || !completed ? 'model_failed' : 'completed';
  } catch (error) {
    if (!signal.aborted) throw error;
    status = 'interrupted';
  } finally {
    stop(proc);
    await proc.done;
    await read;
  }
  const trace = [...calls.values()];
  const writes = new Set([
    'model_execute', 'model_commit', 'model_add_primitive', 'model_update_object', 'model_boolean'
  ]);
  let failedWritePending = false;
  let repairAttempts = 0;
  let repairSuccesses = 0;
  for (const call of trace) {
    if (!writes.has(call.tool)) continue;
    if (failedWritePending) {
      repairAttempts++;
      if (call.outcome === 'completed') repairSuccesses++;
    }
    if (call.outcome !== 'incomplete') failedWritePending = call.outcome === 'failed';
  }
  return {
    status, elapsedMs: Math.round(performance.now() - started),
    usage: Object.keys(usage).length ? usage : null,
    toolCalls: trace.length, failedToolCalls: trace.filter(call => call.outcome === 'failed').length,
    otherToolCalls, repairAttempts, repairSuccesses, trace
  };
}

function meshVolume(mesh, objectId) {
  const parts = mesh.parts.filter(part => part.id === objectId || part.ownerId === objectId);
  let volume = 0;
  for (const { positions, indices } of parts) {
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [indices[i], indices[i + 1], indices[i + 2]].map(index => 3 * index);
      volume += positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1])
        + positions[a + 1] * (positions[b + 2] * positions[c] - positions[b] * positions[c + 2])
        + positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c]);
    }
  }
  return Math.abs(volume / 6);
}

async function persisted(origin, fixture, baseline) {
  const path = '/api/projects/' + fixture.id;
  const head = await json(origin, path);
  const [snapshot, graph, mesh, primary, history, projects] = await Promise.all([
    json(origin, `${path}/versions/${head.revision}`),
    json(origin, `${path}/feature-graph?revision=${head.revision}`),
    json(origin, `${path}/mesh?revision=${head.revision}`),
    json(origin, `${path}/primary-format`),
    json(origin, `${path}/versions`),
    json(origin, '/api/projects')
  ]);
  const starter = fixture.objects[0];
  const box = snapshot.objects.find(object => object.id === starter.id);
  const cutter = snapshot.objects.find(object => object.name === 'Through-hole cutter');
  const modifier = box?.modifiers?.[0];
  const step = graph.steps?.[0];
  const { modifiers, ...boxProperties } = box ?? {};
  const { modifiers: originalModifiers, ...starterProperties } = starter;
  const equal = (a, b) => {
    try { assert.deepEqual(a, b); return true; } catch { return false; }
  };
  // The 32-segment cutter approximates a circle, and the mesh uses floating-point vertices.
  const expectedCut = Math.PI * 7 ** 2 * starter.params.height;
  const actualCut = meshVolume(baseline, starter.id) - meshVolume(mesh, starter.id);
  return {
    singleProject: projects.length === 1 && projects[0].id === fixture.id,
    savedRevision: head.revision > fixture.revision && equal(snapshot, head)
      && history.some(item => item.revision === head.revision),
    legacyPrimary: primary.format === 'v1',
    originalBox: equal(boxProperties, starterProperties),
    cutter: snapshot.objects.length === 2 && cutter?.kind === 'cylinder'
      && cutter.params.radius === 7 && cutter.params.height === 60
      && equal(cutter.position, [4, 20, 0]),
    subtractFeature: Boolean(modifiers?.length === 1 && cutter && modifier.toolId === cutter.id
      && modifier.operation === 'subtract' && graph.steps?.length === 1
      && step.id === modifier.id && step.targetId === starter.id
      && step.toolId === cutter.id && step.operation === 'subtract' && step.enabled),
    geometry: mesh.triangles > baseline.triangles && equal(mesh.bounds, baseline.bounds)
      && Math.abs(actualCut - expectedCut) <= expectedCut * 0.05
  };
}

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
const results = [];
let stage = 'scratch_setup';
let scratch;
let server;
let failure = null;
try {
  scratch = await mkdtemp(join(tmpdir(), 'modra-eval-'));
  stage = 'server_startup';
  server = launch(process.execPath, [join(modra, 'apps/server/dist/index.js')], {
    cwd: scratch,
    env: {
      HOST: '127.0.0.1', PORT: '0', MODRA_WORKERS: '1',
      MODRA_PROJECT_ROOT: join(scratch, 'projects'),
      MODRA_API_KEYS_FILE: join(scratch, 'keys.json'),
      MODRA_KERNEL_BIN: join(modra, 'crates/modra-kernel/target/release/modra-kernel')
    }
  });
  const listening = new Promise(resolve => {
    createInterface({ input: server.child.stdout }).on('line', line => {
      const match = /^Modra API \+ MCP listening at (http:\/\/127\.0\.0\.1:[1-9][0-9]*)$/.exec(line);
      if (match) resolve(match[1]);
    });
  });
  const origin = await deadline(Promise.race([listening, server.done.then(() => null)]),
    20_000, controller.signal);
  if (!origin) throw new Error('server_startup_failed');
  stage = 'server_health';
  const health = await json(origin, '/api/health');
  assert.equal(health.engine, 'rust-modra-kernel');
  assert.equal(health.management, 'local');

  stage = 'catalog_probe';
  const full = await catalog(origin, 'full');
  const compact = await catalog(origin, 'compact');
  const fullNames = new Set(full.map(tool => tool.name));
  const compactSupported = compact.length > 0 && compact.length < full.length
    && compact.every(tool => fullNames.has(tool.name));

  for (const name of profile === 'both' ? profiles : [profile]) {
    controller.signal.throwIfAborted();
    const tools = name === 'compact' ? compact : full;
    const result = { scenario, profile: name, advertisedTools: tools.length, passed: false };
    results.push(result);
    if (name === 'compact' && !compactSupported) {
      result.status = 'unsupported';
      continue;
    }

    stage = 'fixture_setup';
    const cwd = join(scratch, name);
    await mkdir(cwd);
    const fixture = await json(origin, '/api/projects', { name: `Synthetic ${scenario}` });
    const baseline = await json(origin, `/api/projects/${fixture.id}/mesh?revision=${fixture.revision}`);
    stage = 'model_run';
    Object.assign(result, await model(origin, cwd, name, fixture, new Set(tools.map(tool => tool.name)),
      controller.signal));
    stage = 'persisted_validation';
    try {
      result.assertions = await persisted(origin, fixture, baseline);
    } catch {
      result.assertions = null;
      result.validation = 'read_failed';
    }
    result.passed = result.status === 'completed' && result.toolCalls > 0 && result.otherToolCalls === 0
      && result.assertions !== null && Object.values(result.assertions).every(Boolean);
    stage = 'fixture_cleanup';
    for (const project of await json(origin, '/api/projects')) {
      const response = await fetch(origin + '/api/projects/' + project.id, {
        method: 'DELETE', signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) throw new Error('cleanup_failed');
    }
  }
} catch {
  failure = controller.signal.aborted ? 'interrupted' : stage;
} finally {
  if (server) {
    stop(server);
    await server.done;
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify({ schemaVersion: 1, failure, results }, null, 2));
process.exitCode = failure || results.length === 0 || results.some(result => !result.passed) ? 1 : 0;
