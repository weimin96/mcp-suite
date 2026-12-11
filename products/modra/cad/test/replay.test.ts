import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CadError,
  applyParameterPatch,
  createCadSnapshot,
  patchAndCompile,
  replayDocument,
  replaySnapshot,
  type CadCliInvoker,
  type CadCurveKind,
  type CadEdgeReference,
  type Vec3,
} from '../src/index.ts';
import {
  KERNEL_SKIP,
  assertClose,
  documentOf,
  realInvoker,
} from './helpers.ts';

interface RawTopologyEdge {
  id: string;
  index: number;
  length: number;
  center: Vec3;
  curve_kind: CadCurveKind;
}

interface RawTopology {
  edges: RawTopologyEdge[];
}

function isCode(code: CadError['code']) {
  return (error: unknown): boolean =>
    error instanceof CadError && error.code === code;
}

async function boxEdgeReference(
  invoker: CadCliInvoker,
  id: string,
  size: Vec3,
  edgeIndex = 0,
  origin: Vec3 = [0, 0, 0],
): Promise<CadEdgeReference> {
  const response = await invoker({
    version: 1,
    commands: [
      { op: 'box', id, size, origin },
      { op: 'topology', id },
    ],
  });
  const topology = response.results[1] as RawTopology | undefined;
  const edge = topology?.edges.find(
    (candidate) => candidate.id === `${id}/edge/${edgeIndex}`,
  );
  assert.notEqual(edge, undefined);
  return {
    edgeId: edge!.id,
    signature: {
      length: edge!.length,
      center: edge!.center,
      curveKind: edge!.curve_kind,
    },
  };
}

function vectorClose(actual: Vec3, expected: Vec3, tolerance = 1e-6): void {
  for (let index = 0; index < 3; index += 1) {
    assertClose(
      actual[index] ?? Number.NaN,
      expected[index] ?? Number.NaN,
      tolerance,
      `vector[${index}]`,
    );
  }
}

test(
  'real replay returns exact Boolean volume, bounds and distance after a parameter edit',
  { skip: KERNEL_SKIP },
  async () => {
    const invoker = realInvoker();
    const booleanDocument = documentOf(
      [
        { id: 'plate', kind: 'box', size: [20, 20, 4], origin: [0, 0, 0] },
        {
          id: 'drill',
          kind: 'cylinder',
          radius: 2,
          height: 6,
          origin: [10, 10, -1],
        },
        {
          id: 'drilled',
          kind: 'boolean',
          operation: 'subtract',
          target: 'plate',
          tools: ['drill'],
        },
      ],
      [
        { id: 'plate-out', featureId: 'plate' },
        { id: 'drilled-out', featureId: 'drilled' },
      ],
    );
    const booleanResult = await replayDocument(invoker, booleanDocument);
    const plate = booleanResult.outputs.find(
      (output) => output.outputId === 'plate-out',
    );
    const drilled = booleanResult.outputs.find(
      (output) => output.outputId === 'drilled-out',
    );
    assert.notEqual(plate, undefined);
    assert.notEqual(drilled, undefined);
    assertClose(
      plate!.inspection.volume,
      1600,
      1e-6,
      'plate volume',
    );
    assertClose(
      drilled!.inspection.volume,
      1600 - 16 * Math.PI,
      1e-6,
      'drilled volume',
    );
    vectorClose(drilled!.inspection.bounds.min, [0, 0, 0]);
    vectorClose(drilled!.inspection.bounds.max, [20, 20, 4]);
    assert.equal(booleanResult.commandCounts.probe, 0);

    const distanceDocument = documentOf(
      [
        { id: 'a', kind: 'box', size: [10, 10, 10], origin: [0, 0, 0] },
        { id: 'b', kind: 'box', size: [10, 10, 10], origin: [15, 0, 0] },
      ],
      [
        { id: 'a-out', featureId: 'a' },
        { id: 'b-out', featureId: 'b' },
      ],
    );
    const distances: readonly {
      id: string;
      a: string;
      b: string;
    }[] = [{ id: 'gap', a: 'a-out', b: 'b-out' }];
    const before = await replayDocument(invoker, distanceDocument, {
      distances,
    });
    assert.notEqual(before.distances[0], undefined);
    assertClose(
      before.distances[0]!.distance.distance,
      5,
      1e-6,
      'distance before edit',
    );

    const patch = {
      kind: 'box' as const,
      featureId: 'b',
      params: { origin: [20, 0, 0] as Vec3 },
    };
    const recompiled = patchAndCompile(distanceDocument, patch, { distances });
    const after = await replayDocument(invoker, recompiled.document, {
      distances,
    });
    assert.notEqual(after.distances[0], undefined);
    assertClose(
      after.distances[0]!.distance.distance,
      10,
      1e-6,
      'distance after edit',
    );
    const moved = after.outputs.find((output) => output.outputId === 'b-out');
    assert.notEqual(moved, undefined);
    vectorClose(moved!.inspection.bounds.min, [20, 0, 0]);
    vectorClose(moved!.inspection.bounds.max, [30, 10, 10]);
    assertClose(moved!.inspection.volume, 1000, 1e-6, 'moved volume');
    const originalB = distanceDocument.features.find(
      (feature) => feature.id === 'b',
    );
    assert.equal(originalB?.kind, 'box');
    if (originalB?.kind === 'box') {
      assert.deepEqual(originalB.origin, [15, 0, 0]);
    }
  },
);

test(
  'fillet replay validates live edge signatures and fails stale topology before build',
  { skip: KERNEL_SKIP },
  async () => {
    const invoker = realInvoker();
    const reference = await boxEdgeReference(invoker, 'plate', [20, 20, 4]);
    const document = documentOf(
      [
        { id: 'plate', kind: 'box', size: [20, 20, 4], origin: [0, 0, 0] },
        {
          id: 'rounded',
          kind: 'fillet',
          source: 'plate',
          radius: 0.5,
          edges: [reference],
        },
      ],
      [{ id: 'out', featureId: 'rounded' }],
    );
    const removedVolume = 1 - Math.PI / 4;
    const initial = await replaySnapshot(
      invoker,
      createCadSnapshot(document, 'rev-1'),
    );
    assert.equal(initial.revision, 'rev-1');
    assert.notEqual(initial.outputs[0], undefined);
    assertClose(
      initial.outputs[0]!.inspection.volume,
      1600 - removedVolume,
      1e-6,
      'fillet volume',
    );
    assert.equal(initial.commandCounts.probe, 2);

    let calls = 0;
    const counted: CadCliInvoker = async (request, invocation) => {
      calls += 1;
      return invoker(request, invocation);
    };

    // A parameter edit that leaves the referenced edge unchanged stays valid.
    const xPatched = applyParameterPatch(document, {
      kind: 'box',
      featureId: 'plate',
      params: { size: [24, 20, 4] },
    });
    const xResult = await replaySnapshot(
      counted,
      createCadSnapshot(xPatched, 'rev-2'),
    );
    assert.notEqual(xResult.outputs[0], undefined);
    assertClose(
      xResult.outputs[0]!.inspection.volume,
      1920 - removedVolume,
      1e-6,
      'resized fillet volume',
    );
    vectorClose(xResult.outputs[0]!.inspection.bounds.max, [24, 20, 4]);
    assert.equal(calls, 2);

    // The same edge ID now denotes a different vertical edge: reject.
    const zPatched = applyParameterPatch(document, {
      kind: 'box',
      featureId: 'plate',
      params: { size: [20, 20, 6] },
    });
    calls = 0;
    try {
      await replaySnapshot(counted, createCadSnapshot(zPatched, 'rev-3'));
      assert.fail('stale topology must be rejected');
    } catch (error) {
      assert.equal(error instanceof CadError, true);
      if (error instanceof CadError) {
        assert.equal(error.code, 'stale_topology');
        const failures = error.details.failures as
          | readonly { reason?: string }[]
          | undefined;
        assert.equal(failures?.[0]?.reason, 'signature_mismatch');
      }
    }
    assert.equal(calls, 1, 'the final build batch must not run');

    const missingEdge = applyParameterPatch(document, {
      kind: 'fillet',
      featureId: 'rounded',
      params: {
        edges: [
          { edgeId: 'plate/edge/999', signature: reference.signature },
        ],
      },
    });
    calls = 0;
    try {
      await replaySnapshot(counted, createCadSnapshot(missingEdge, 'rev-4'));
      assert.fail('missing edge must be rejected');
    } catch (error) {
      assert.equal(error instanceof CadError, true);
      if (error instanceof CadError) {
        assert.equal(error.code, 'stale_topology');
        const failures = error.details.failures as
          | readonly { reason?: string }[]
          | undefined;
        assert.equal(failures?.[0]?.reason, 'missing');
      }
    }
    assert.equal(calls, 1, 'the final build batch must not run');
  },
);

test(
  'real replay covers every primitive, all transforms and exact chamfer volume',
  { skip: KERNEL_SKIP },
  async () => {
    const invoker = realInvoker();
    const reference = await boxEdgeReference(invoker, 'base', [10, 10, 10]);
    const document = documentOf(
      [
        { id: 'base', kind: 'box', size: [10, 10, 10], origin: [0, 0, 0] },
        { id: 'moved', kind: 'translate', source: 'base', offset: [5, 0, 0] },
        {
          id: 'rotated',
          kind: 'rotate',
          source: 'base',
          origin: [0, 0, 0],
          axis: [0, 0, 1],
          angleRadians: Math.PI / 2,
        },
        {
          id: 'scaled',
          kind: 'scale',
          source: 'base',
          center: [0, 0, 0],
          factor: 2,
        },
        { id: 'cyl', kind: 'cylinder', radius: 2, height: 5, origin: [0, 0, 0] },
        {
          id: 'cone',
          kind: 'cone',
          baseRadius: 3,
          topRadius: 0,
          height: 4,
          origin: [0, 0, 0],
        },
        { id: 'sphere', kind: 'sphere', radius: 2, center: [20, 0, 0] },
        {
          id: 'torus',
          kind: 'torus',
          majorRadius: 3,
          minorRadius: 1,
          center: [40, 0, 0],
        },
        {
          id: 'bevelled',
          kind: 'chamfer',
          source: 'base',
          distance: 0.5,
          edges: [reference],
        },
      ],
      [
        { id: 'base-out', featureId: 'base' },
        { id: 'moved-out', featureId: 'moved' },
        { id: 'rotated-out', featureId: 'rotated' },
        { id: 'scaled-out', featureId: 'scaled' },
        { id: 'cyl-out', featureId: 'cyl' },
        { id: 'cone-out', featureId: 'cone' },
        { id: 'sphere-out', featureId: 'sphere' },
        { id: 'torus-out', featureId: 'torus' },
        { id: 'bevelled-out', featureId: 'bevelled' },
      ],
    );
    const result = await replayDocument(invoker, document);
    const byId = new Map(
      result.outputs.map((output) => [output.outputId, output.inspection]),
    );
    const volume = (id: string): number => {
      const inspection = byId.get(id);
      assert.notEqual(inspection, undefined);
      return inspection!.volume;
    };
    assertClose(volume('base-out'), 1000, 1e-6, 'box');
    assertClose(volume('moved-out'), 1000, 1e-6, 'translated box');
    assertClose(volume('rotated-out'), 1000, 1e-6, 'rotated box');
    assertClose(volume('scaled-out'), 8000, 1e-6, 'scaled box');
    assertClose(volume('cyl-out'), 20 * Math.PI, 1e-6, 'cylinder');
    assertClose(volume('cone-out'), 12 * Math.PI, 1e-6, 'cone');
    assertClose(volume('sphere-out'), (32 * Math.PI) / 3, 1e-6, 'sphere');
    assertClose(volume('torus-out'), 6 * Math.PI * Math.PI, 1e-6, 'torus');
    assertClose(volume('bevelled-out'), 998.75, 1e-6, 'chamfer');
    const moved = byId.get('moved-out');
    const rotated = byId.get('rotated-out');
    const scaled = byId.get('scaled-out');
    assert.notEqual(moved, undefined);
    assert.notEqual(rotated, undefined);
    assert.notEqual(scaled, undefined);
    vectorClose(moved!.bounds.min, [5, 0, 0]);
    vectorClose(moved!.bounds.max, [15, 10, 10]);
    vectorClose(rotated!.bounds.min, [-10, 0, 0]);
    vectorClose(rotated!.bounds.max, [0, 10, 10]);
    vectorClose(scaled!.bounds.min, [0, 0, 0]);
    vectorClose(scaled!.bounds.max, [20, 20, 20]);
    assert.equal(result.commandCounts.probe, 2);
  },
);

test(
  'revision conflict is rejected before compilation or process start',
  { skip: KERNEL_SKIP },
  async () => {
    const invoker = realInvoker();
    const document = documentOf(
      [{ id: 'base', kind: 'box', size: [10, 10, 10], origin: [0, 0, 0] }],
      [{ id: 'out', featureId: 'base' }],
    );
    const snapshot = createCadSnapshot(document, 'rev-1');
    let calls = 0;
    const counted: CadCliInvoker = async (request, invocation) => {
      calls += 1;
      return invoker(request, invocation);
    };
    await assert.rejects(
      replaySnapshot(counted, snapshot, { expectedRevision: 'rev-2' }),
      isCode('revision_conflict'),
    );
    assert.equal(calls, 0);
    const result = await replaySnapshot(counted, snapshot, {
      expectedRevision: 'rev-1',
    });
    assert.equal(result.revision, 'rev-1');
    assert.equal(calls, 1);
    assert.notEqual(result.outputs[0], undefined);
    assertClose(result.outputs[0]!.inspection.volume, 1000, 1e-6);
  },
);

test(
  'STEP export is an exclusive caller-owned path and only runs as the final command',
  { skip: KERNEL_SKIP },
  async () => {
    const invoker = realInvoker();
    const directory = mkdtempSync(join(tmpdir(), 'modra-cad-replay-'));
    try {
      const stepPath = join(directory, 'plate.step');
      const document = documentOf(
        [{ id: 'base', kind: 'box', size: [10, 20, 30], origin: [0, 0, 0] }],
        [{ id: 'out', featureId: 'base' }],
      );
      const snapshot = createCadSnapshot(document, 'rev-1');
      const result = await replaySnapshot(invoker, snapshot, {
        stepOutput: 'out',
        stepOutPath: stepPath,
      });
      assert.notEqual(result.step, null);
      const bytes = readFileSync(stepPath);
      assert.equal(result.step?.byteLength, bytes.length);
      assert.equal(bytes.subarray(0, 12).toString('ascii'), 'ISO-10303-21');

      await assert.rejects(
        replaySnapshot(invoker, snapshot, {
          stepOutput: 'out',
          stepOutPath: stepPath,
        }),
        (error: unknown) =>
          error instanceof CadError &&
          error.code === 'kernel_error' &&
          error.details.cliCode === 'io_error',
      );
      await assert.rejects(
        replaySnapshot(invoker, snapshot, { stepOutput: 'out' }),
        isCode('invalid_option'),
      );
      await assert.rejects(
        replaySnapshot(invoker, snapshot, {
          stepOutput: 'out',
          stepOutPath: 'relative.step',
        }),
        isCode('invalid_option'),
      );
      await assert.rejects(
        replaySnapshot(invoker, snapshot, { stepOutPath: stepPath }),
        isCode('invalid_option'),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'real CLI rejects unsupported commands as typed kernel errors',
  { skip: KERNEL_SKIP },
  async () => {
    await assert.rejects(
      realInvoker()({
        version: 1,
        commands: [{ op: 'mesh' } as never],
      }),
      (error: unknown) =>
        error instanceof CadError &&
        error.code === 'kernel_error' &&
        error.details.cliCode === 'invalid_request',
    );
  },
);

test(
  'real CLI reports the pinned OCCT kernel',
  { skip: KERNEL_SKIP },
  async () => {
    const response = await realInvoker()({
      version: 1,
      commands: [{ op: 'kernel_info' }],
    });
    const info = response.results[0] as
      | { engine?: string; version?: string }
      | undefined;
    assert.equal(info?.engine, 'OCCT');
    assert.equal(info?.version, '8.0.2');
  },
);
