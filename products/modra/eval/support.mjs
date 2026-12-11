import { setTimeout as delay } from 'node:timers/promises';

export const scenarios = [
  {
    id: 'box-through-hole-v1',
    cutter: {
      name: 'Through-hole cutter',
      kind: 'cylinder',
      params: { radius: 7, height: 60 },
      position: [4, 20, 0]
    }
  },
  {
    id: 'box-through-slot-v1',
    cutter: {
      name: 'Through-slot cutter',
      kind: 'box',
      params: { width: 8, depth: 12, height: 60 },
      position: [-6, 20, 4]
    }
  }
];

export async function deadline(task, ms, signal) {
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

export function failureCategory(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return /\brequires approval\b/i.test(message) ? 'approval_required' : undefined;
}

export function toolCallOutcome(item) {
  if (item?.status === 'failed' || item?.error
      || item?.result?.isError === true || item?.result?.is_error === true) return 'failed';
  return item?.status === 'completed' ? 'completed' : 'incomplete';
}

export function classifyToolCall(item) {
  const category = failureCategory(item?.error);
  return {
    tool: item.tool,
    ...(category ? { failureCategory: category } : {}),
    outcome: toolCallOutcome(item)
  };
}

// A timed-out or interrupted child may still hold its stdout open, so the child
// must be stopped before the reader is awaited. Status is only decided after the
// reader drains, because turn events can still be buffered when the process exits.
export async function settleModel({ done, timeoutMs, signal, stop, drain, completed, failed }) {
  let exit;
  let interrupted = false;
  try {
    exit = await deadline(done, timeoutMs, signal);
  } catch (error) {
    if (!signal?.aborted) {
      stop();
      await done;
      await drain();
      throw error;
    }
    interrupted = true;
  }
  stop();
  await done;
  await drain();
  if (interrupted) return 'interrupted';
  return !exit ? 'timeout' : exit.spawnFailed ? 'codex_unavailable'
    : exit.code !== 0 || failed() || !completed() ? 'model_failed' : 'completed';
}

export function modelPrompt(fixture, scenario) {
  const cutter = scenario.cutter;
  const position = `position [${cutter.position.join(', ')}]`;
  const shape = cutter.kind === 'cylinder'
    ? `a cylinder named ${cutter.name}, with radius ${cutter.params.radius} mm, height ${cutter.params.height} mm and ${position}`
    : `a box named ${cutter.name}, with width ${cutter.params.width} mm, depth ${cutter.params.depth} mm, height ${cutter.params.height} mm and ${position}`;
  return [
    'This is a synthetic Modra benchmark. Use only the modra_eval MCP tools.',
    'Do not use shell commands, local files, other tool servers, or the web.',
    `Edit the existing project ${fixture.id}. Its starter box has ID ${fixture.objects[0].id}.`,
    'Keep the starter box dimensions, position and other properties unchanged apart from adding a feature.',
    `Make one vertical through-cut by subtracting ${shape}.`,
    `Keep ${cutter.name} as the linked tool of the Boolean subtract feature. Save the result in the existing project.`
  ].join('\n');
}

export function expectedCutVolume(scenario, boxHeight) {
  const cutter = scenario.cutter;
  const area = cutter.kind === 'cylinder'
    ? Math.PI * cutter.params.radius ** 2
    : cutter.params.width * cutter.params.depth;
  return area * boxHeight;
}
