// Keep both browser and Runtime on the versioned control-plane document contract.
// This module has no dependency on a service process, another map engine or its adapter.
export { validateDefaultLayerTree } from '@mcp-suite/control-contracts'
export type { DefaultLayerTree, DefaultLayerNode } from '@mcp-suite/control-contracts'
import type { DefaultLayerTree } from '@mcp-suite/control-contracts'

export type DefaultLayerMode = 'standalone' | 'managed' | 'none'
export type DefaultLayerManifest = {
  mode: DefaultLayerMode
  revision: string | null
  tree: DefaultLayerTree | null
}
