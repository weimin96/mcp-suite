import { existsSync } from 'node:fs';
import { createCliInvoker, type CadCliInvoker, type CadDocument } from '../src/index.ts';

/** Pinned local artifact used by the real replay tests. Override with
 * MODRA_CAD_KERNEL when validating another build of protocol v1.
 */
export const KERNEL_BINARY =
  process.env.MODRA_CAD_KERNEL ??
  '/tmp/modra-t28-target.w9Nh1q/release/modra-cad-kernel';

export const KERNEL_AVAILABLE = existsSync(KERNEL_BINARY);

export const KERNEL_SKIP = KERNEL_AVAILABLE
  ? false
  : `kernel not found at ${KERNEL_BINARY}; set MODRA_CAD_KERNEL`;

export function realInvoker(): CadCliInvoker {
  return createCliInvoker({
    binaryPath: KERNEL_BINARY,
    timeoutMs: 60_000,
  });
}

export function documentOf(
  features: CadDocument['features'],
  outputs: CadDocument['outputs'],
): CadDocument {
  return { version: 1, units: 'mm', features, outputs };
}

export function assertClose(
  actual: number,
  expected: number,
  tolerance = 1e-6,
  label = 'value',
): void {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(`${label}: ${actual} != ${expected} (tolerance ${tolerance})`);
  }
}
