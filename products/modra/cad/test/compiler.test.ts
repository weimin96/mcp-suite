import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CadError,
  MAX_FEATURES,
  MAX_OUTPUTS,
  applyParameterPatch,
  compileDocument,
  createCadSnapshot,
  createCliInvoker,
  patchAndCompile,
  replayDocument,
  replaySnapshot,
  type CadCliInvoker,
  type CadDocument,
  type CadEdgeReference,
  type CadFeature,
  type CadParameterPatch,
  type CadSnapshot,
  type Vec3,
} from '../src/index.ts';
import { documentOf } from './helpers.ts';

function isCode(code: CadError['code']) {
  return (error: unknown): boolean =>
    error instanceof CadError && error.code === code;
}

function box(
  id: string,
  size: Vec3 = [10, 10, 10],
  origin: Vec3 = [0, 0, 0],
): CadFeature {
  return { id, kind: 'box', size, origin };
}

function edge(
  edgeId: string,
  length = 4,
  center: Vec3 = [0, 0, 2],
): CadEdgeReference {
  return { edgeId, signature: { length, center, curveKind: 'line' } };
}

test('DAG order is deterministic and exact protocol commands are emitted', () => {
  const document = documentOf(
    [
      {
        id: 'cut',
        kind: 'boolean',
        operation: 'subtract',
        target: 'plate',
        tools: ['hole'],
      },
      {
        id: 'hole',
        kind: 'cylinder',
        radius: 2,
        height: 6,
        origin: [10, 10, -1],
      },
      { id: 'plate', kind: 'box', size: [20, 20, 4], origin: [0, 0, 0] },
      { id: 'moved', kind: 'translate', source: 'cut', offset: [1, 0, 0] },
    ],
    [{ id: 'result', featureId: 'moved' }],
  );

  const first = compileDocument(document);
  const second = compileDocument(structuredClone(document));

  assert.deepEqual(first.featureOrder, ['hole', 'plate', 'cut', 'moved']);
  assert.equal(
    JSON.stringify(first.build.request),
    JSON.stringify(second.build.request),
  );
  assert.deepEqual(
    first.build.request.commands.map((command) => command.op),
    ['cylinder', 'box', 'boolean', 'translate', 'inspect'],
  );
  const boolean = first.build.request.commands[2];
  assert.equal(boolean?.op, 'boolean');
  if (boolean?.op === 'boolean') {
    assert.deepEqual(boolean.tools, ['hole']);
    assert.equal(boolean.target, 'plate');
  }
  assert.equal(first.outputs[0]?.inspectCommandIndex, 4);
  assert.equal(first.build.step, null);
  assert.equal(first.probe, null);
  assert.deepEqual(first.shapeByFeature, {
    hole: 'hole',
    plate: 'plate',
    cut: 'cut',
    moved: 'moved',
  });
});

test('all supported feature kinds map one-to-one to protocol v1 commands', () => {
  const document = documentOf(
    [
      box('base', [10, 10, 10]),
      { id: 'cyl', kind: 'cylinder', radius: 2, height: 6, origin: [5, 5, 0] },
      {
        id: 'cone',
        kind: 'cone',
        baseRadius: 3,
        topRadius: 0,
        height: 4,
        origin: [0, 0, 0],
      },
      { id: 'sphere', kind: 'sphere', radius: 2, center: [10, 0, 0] },
      {
        id: 'torus',
        kind: 'torus',
        majorRadius: 3,
        minorRadius: 1,
        center: [20, 0, 0],
      },
      {
        id: 'merged',
        kind: 'boolean',
        operation: 'union',
        target: 'base',
        tools: ['cyl'],
      },
      { id: 'moved', kind: 'translate', source: 'merged', offset: [0, 0, 1] },
      {
        id: 'rotated',
        kind: 'rotate',
        source: 'sphere',
        origin: [0, 0, 0],
        axis: [0, 0, 1],
        angleRadians: 0.5,
      },
      {
        id: 'scaled',
        kind: 'scale',
        source: 'torus',
        center: [0, 0, 0],
        factor: 2,
      },
      {
        id: 'rounded',
        kind: 'fillet',
        source: 'cone',
        radius: 0.5,
        edges: [edge('cone/edge/0')],
      },
      {
        id: 'bevelled',
        kind: 'chamfer',
        source: 'cyl',
        distance: 0.5,
        edges: [edge('cyl/edge/0')],
      },
    ],
    [
      { id: 'o0', featureId: 'base' },
      { id: 'o1', featureId: 'cyl' },
      { id: 'o2', featureId: 'cone' },
      { id: 'o3', featureId: 'sphere' },
      { id: 'o4', featureId: 'torus' },
      { id: 'o5', featureId: 'merged' },
      { id: 'o6', featureId: 'moved' },
      { id: 'o7', featureId: 'rotated' },
      { id: 'o8', featureId: 'scaled' },
      { id: 'o9', featureId: 'rounded' },
      { id: 'o10', featureId: 'bevelled' },
    ],
  );

  const plan = compileDocument(document);
  assert.deepEqual(
    plan.featureCommands.map((command) => command.op),
    [
      'box',
      'cylinder',
      'cone',
      'sphere',
      'torus',
      'boolean',
      'translate',
      'rotate',
      'scale',
      'fillet',
      'chamfer',
    ],
  );
  const cone = plan.featureCommands[2];
  assert.equal(cone?.op, 'cone');
  if (cone?.op === 'cone') {
    assert.equal(cone.base_radius, 3);
    assert.equal(cone.top_radius, 0);
  }
  const rotate = plan.featureCommands[7];
  assert.equal(rotate?.op, 'rotate');
  if (rotate?.op === 'rotate') {
    assert.equal(rotate.angle_radians, 0.5);
  }
  const fillet = plan.featureCommands[9];
  assert.equal(fillet?.op, 'fillet');
  if (fillet?.op === 'fillet') {
    assert.deepEqual(fillet.edges, ['cone/edge/0']);
  }
  const chamfer = plan.featureCommands[10];
  assert.equal(chamfer?.op, 'chamfer');
  if (chamfer?.op === 'chamfer') {
    assert.equal(chamfer.distance, 0.5);
  }

  assert.notEqual(plan.probe, null);
  assert.deepEqual(
    plan.probe?.request.commands.map((command) => command.op),
    ['cylinder', 'cone', 'topology', 'topology'],
  );
  assert.deepEqual(
    plan.probe?.edgeChecks.map((check) => check.blendFeatureId),
    ['rounded', 'bevelled'],
  );
  assert.equal(plan.build.commandCount, 22);
  assert.equal(plan.limits.probeCommands, 4);
});

test('invalid, unsupported and over-limit documents are rejected', () => {
  const base = documentOf([box('base')], [{ id: 'out', featureId: 'base' }]);

  assert.throws(
    () =>
      compileDocument({
        ...base,
        version: 2,
      } as unknown as CadDocument),
    isCode('unsupported_version'),
  );
  assert.throws(
    () =>
      compileDocument({
        ...base,
        units: 'cm',
      } as unknown as CadDocument),
    isCode('unsupported_version'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [{ id: 'mesh', kind: 'mesh' } as unknown as CadFeature],
          [{ id: 'out', featureId: 'mesh' }],
        ),
      ),
    isCode('invalid_document'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [{ ...box('base'), extra: true } as unknown as CadFeature],
          [{ id: 'out', featureId: 'base' }],
        ),
      ),
    isCode('invalid_document'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf([box('same'), box('same')], [{ id: 'out', featureId: 'same' }]),
      ),
    isCode('duplicate_id'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [{ id: 'moved', kind: 'translate', source: 'missing', offset: [0, 0, 0] }],
          [{ id: 'out', featureId: 'moved' }],
        ),
      ),
    isCode('dangling_dependency'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [
            { id: 'a', kind: 'translate', source: 'b', offset: [0, 0, 0] },
            { id: 'b', kind: 'translate', source: 'a', offset: [0, 0, 0] },
          ],
          [{ id: 'out', featureId: 'a' }],
        ),
      ),
    isCode('dependency_cycle'),
  );
  assert.throws(
    () => compileDocument(documentOf([box('base')], [{ id: 'out', featureId: 'gone' }])),
    isCode('dangling_dependency'),
  );
  assert.throws(
    () => compileDocument(documentOf([box('base')], [])),
    isCode('limit_exceeded'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [box('base')],
          [
            { id: 'a', featureId: 'base' },
            { id: 'b', featureId: 'base' },
          ],
        ),
      ),
    isCode('invalid_output'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [box('base')],
          [
            { id: 'same', featureId: 'base' },
            { id: 'same', featureId: 'base' },
          ],
        ),
      ),
    isCode('duplicate_id'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          Array.from({ length: MAX_FEATURES + 1 }, (_, index) => box(`b${index}`)),
          [{ id: 'out', featureId: 'b0' }],
        ),
      ),
    isCode('limit_exceeded'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [
            box('base'),
            {
              id: 'cut',
              kind: 'boolean',
              operation: 'subtract',
              target: 'base',
              tools: Array.from({ length: 33 }, (_, index) => `t${index}`),
            },
          ],
          [{ id: 'out', featureId: 'cut' }],
        ),
      ),
    isCode('limit_exceeded'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [
            box('base'),
            {
              id: 'rounded',
              kind: 'fillet',
              source: 'base',
              radius: 0.5,
              edges: Array.from({ length: 33 }, (_, index) =>
                edge(`base/edge/${index}`),
              ),
            },
          ],
          [{ id: 'out', featureId: 'rounded' }],
        ),
      ),
    isCode('limit_exceeded'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [
            {
              id: 'tool',
              kind: 'boolean',
              operation: 'union',
              target: 'base',
              tools: ['base', 'base'],
            },
            box('base'),
          ],
          [{ id: 'out', featureId: 'base' }],
        ),
      ),
    isCode('duplicate_id'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf([box('bad', [0, 10, 10])], [{ id: 'out', featureId: 'bad' }]),
      ),
    isCode('invalid_parameter'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [
            {
              id: 'cone',
              kind: 'cone',
              baseRadius: 2,
              topRadius: 2,
              height: 4,
              origin: [0, 0, 0],
            },
          ],
          [{ id: 'out', featureId: 'cone' }],
        ),
      ),
    isCode('invalid_parameter'),
  );
  assert.throws(
    () =>
      compileDocument(
        documentOf(
          [
            {
              id: 'rot',
              kind: 'rotate',
              source: 'base',
              origin: [0, 0, 0],
              axis: [0, 0, 0],
              angleRadians: 1,
            },
            box('base'),
          ],
          [{ id: 'out', featureId: 'base' }],
        ),
      ),
    isCode('invalid_parameter'),
  );
});

test('compile options and batch bounds are enforced', () => {
  const base = documentOf([box('base')], [{ id: 'out', featureId: 'base' }]);
  assert.throws(
    () => compileDocument(base, { future: true } as never),
    isCode('invalid_option'),
  );
  assert.throws(
    () => compileDocument(base, { stepOutput: 'missing' }),
    isCode('invalid_option'),
  );
  assert.throws(
    () => compileDocument(base, { distances: null as never }),
    isCode('invalid_option'),
  );
  assert.throws(
    () => compileDocument(base, null as never),
    isCode('invalid_option'),
  );
  assert.throws(
    () =>
      compileDocument(base, {
        distances: [{ id: 'd', a: 'out', b: 'missing' }],
      }),
    isCode('invalid_option'),
  );
  assert.throws(
    () =>
      compileDocument(base, {
        distances: [
          { id: 'd', a: 'out', b: 'out' },
          { id: 'd', a: 'out', b: 'out' },
        ],
      }),
    isCode('duplicate_id'),
  );

  const features = Array.from({ length: MAX_FEATURES }, (_, index) =>
    box(`b${index}`),
  );
  const outputs = Array.from({ length: MAX_OUTPUTS }, (_, index) => ({
    id: `out${index}`,
    featureId: `b${index}`,
  }));
  const distances = Array.from({ length: 8 }, (_, index) => ({
    id: `d${index}`,
    a: `out${index}`,
    b: `out${index + 1}`,
  }));
  assert.throws(
    () =>
      compileDocument(documentOf(features, outputs), {
        distances,
        stepOutput: 'out0',
      }),
    isCode('limit_exceeded'),
  );

  // A 33-deep blend chain needs 34 build features plus 33 topology probes.
  const probeHeavy: CadFeature[] = [box('b0')];
  for (let index = 0; index < 33; index += 1) {
    probeHeavy.push({
      id: `f${index}`,
      kind: 'fillet',
      source: index === 0 ? 'b0' : `f${index - 1}`,
      radius: 0.5,
      edges: [edge(index === 0 ? 'b0/edge/0' : `f${index - 1}/edge/0`)],
    });
  }
  assert.throws(
    () =>
      compileDocument(
        documentOf(probeHeavy, [{ id: 'out', featureId: 'f32' }]),
      ),
    isCode('limit_exceeded'),
  );
});

test('typed parameter patches are immutable and recompile atomically', () => {
  const original = documentOf(
    [box('base', [10, 10, 10]), { id: 'moved', kind: 'translate', source: 'base', offset: [1, 0, 0] }],
    [{ id: 'out', featureId: 'moved' }],
  );
  const patched = applyParameterPatch(original, {
    kind: 'box',
    featureId: 'base',
    params: { size: [20, 10, 10] },
  });

  const originalBox = original.features[0];
  const patchedBox = patched.features[0];
  assert.equal(originalBox?.kind, 'box');
  assert.equal(patchedBox?.kind, 'box');
  if (originalBox?.kind === 'box' && patchedBox?.kind === 'box') {
    assert.deepEqual(originalBox.size, [10, 10, 10]);
    assert.deepEqual(patchedBox.size, [20, 10, 10]);
  }
  const plan = compileDocument(patched);
  const command = plan.featureCommands[0];
  assert.equal(command?.op, 'box');
  if (command?.op === 'box') {
    assert.deepEqual(command.size, [20, 10, 10]);
  }
  assert.equal(
    JSON.stringify(original.features),
    JSON.stringify([
      box('base', [10, 10, 10]),
      { id: 'moved', kind: 'translate', source: 'base', offset: [1, 0, 0] },
    ]),
  );

  const combined = patchAndCompile(original, {
    kind: 'box',
    featureId: 'base',
    params: { origin: [5, 0, 0] },
  });
  assert.deepEqual(combined.document.features[0], box('base', [10, 10, 10], [5, 0, 0]));
  assert.equal(combined.plan.featureOrder.length, 2);

  assert.throws(
    () =>
      applyParameterPatch(original, {
        kind: 'cylinder',
        featureId: 'base',
        params: { radius: 2 },
      }),
    isCode('invalid_parameter'),
  );
  assert.throws(
    () =>
      applyParameterPatch(original, {
        kind: 'box',
        featureId: 'base',
        params: { width: 20 } as never,
      }),
    isCode('invalid_parameter'),
  );
  assert.throws(
    () =>
      applyParameterPatch(original, {
        kind: 'box',
        featureId: 'base',
        params: {},
      }),
    isCode('invalid_parameter'),
  );
  assert.throws(
    () =>
      applyParameterPatch(original, {
        kind: 'box',
        featureId: 'missing',
        params: { size: [1, 1, 1] },
      }),
    isCode('feature_not_found'),
  );
  assert.throws(
    () =>
      applyParameterPatch(original, {
        kind: 'translate',
        featureId: 'moved',
        params: { source: 'missing' },
      }),
    isCode('dangling_dependency'),
  );

  const chain = documentOf(
    [
      box('base'),
      { id: 'a', kind: 'translate', source: 'base', offset: [0, 0, 0] },
      { id: 'b', kind: 'translate', source: 'a', offset: [0, 0, 0] },
    ],
    [{ id: 'out', featureId: 'b' }],
  );
  assert.throws(
    () =>
      applyParameterPatch(chain, {
        kind: 'translate',
        featureId: 'a',
        params: { source: 'b' },
      }),
    isCode('dependency_cycle'),
  );

  const booleanChain = documentOf(
    [
      box('base'),
      box('tool'),
      {
        id: 'cut',
        kind: 'boolean',
        operation: 'subtract',
        target: 'base',
        tools: ['tool'],
      },
    ],
    [{ id: 'out', featureId: 'cut' }],
  );
  assert.throws(
    () =>
      applyParameterPatch(booleanChain, {
        kind: 'boolean',
        featureId: 'cut',
        params: { target: 'gone' },
      }),
    isCode('dangling_dependency'),
  );
  const patch: CadParameterPatch = {
    kind: 'boolean',
    featureId: 'cut',
    params: { tools: ['base'] },
  };
  assert.throws(
    () => applyParameterPatch(booleanChain, patch),
    isCode('invalid_parameter'),
  );
});

test('snapshots are immutable and revision conflicts stop before replay', async () => {
  const document = documentOf([box('base')], [{ id: 'out', featureId: 'base' }]);
  const snapshot = createCadSnapshot(document, 'rev-1');
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.document), true);
  assert.equal(Object.isFrozen(snapshot.document.features), true);
  const first = snapshot.document.features[0];
  assert.notEqual(first, undefined);
  if (first !== undefined) {
    assert.throws(() => {
      (first as unknown as { size: number[] }).size[0] = 99;
    }, TypeError);
  }
  assert.deepEqual(snapshot.document.features[0], box('base'));

  let calls = 0;
  const never: CadCliInvoker = async () => {
    calls += 1;
    throw new Error('invoker must not run');
  };
  await assert.rejects(
    replaySnapshot(never, snapshot, { expectedRevision: 'rev-2' }),
    isCode('revision_conflict'),
  );
  assert.equal(calls, 0);

  const unfrozen = {
    schema: 'modra.cad.snapshot/1',
    revision: 'rev-1',
    document: structuredClone(document),
  } as CadSnapshot;
  await assert.rejects(
    replaySnapshot(never, unfrozen),
    isCode('invalid_snapshot'),
  );
  assert.equal(calls, 0);

  assert.throws(
    () => createCadSnapshot(document, 'not a revision'),
    isCode('invalid_option'),
  );
});

test('missing kernel binary is reported as executor_unavailable', async () => {
  const invoker = createCliInvoker({
    binaryPath: '/definitely/not/a/modra-cad-kernel',
    timeoutMs: 1_000,
  });
  const document = documentOf([box('base')], [{ id: 'out', featureId: 'base' }]);
  await assert.rejects(
    replayDocument(invoker, document),
    isCode('executor_unavailable'),
  );
});

test('CLI transport rejects oversized or unsupported requests before spawn', async () => {
  const invoker = createCliInvoker({ binaryPath: '/definitely/not/a/kernel' });
  await assert.rejects(
    invoker({
      version: 1,
      commands: [{ op: 'inspect', id: 'x'.repeat(300 * 1024) }],
    }),
    isCode('limit_exceeded'),
  );
  await assert.rejects(
    invoker({
      version: 1,
      commands: Array.from({ length: 65 }, (_, index) => ({
        op: 'inspect' as const,
        id: `s${index}`,
      })),
    }),
    isCode('limit_exceeded'),
  );
  await assert.rejects(
    invoker({
      version: 2,
      commands: [{ op: 'inspect', id: 'x' }],
    } as never),
    isCode('invalid_option'),
  );
});
