import { createRuntimeApp, type RuntimeHttpServerOptions } from './runtime-app.js'
import { createNetworkPolicy } from './network-policy.js'
import { TOOLSETS } from './runtime-tool-registry.js'
import type { BuildMcpServerOptions } from './runtime-mcp-builder.js'

export { createRuntimeApp, isViewerRequest, type RuntimeHttpServerOptions } from './runtime-app.js'
export { main } from './runtime-cli.js'
export type { BuildMcpServerOptions } from './runtime-mcp-builder.js'

/** Compatibility entrypoints. The listener or handler is the owner of one Runtime. */
export function createRuntimeHttpServer(policy = createNetworkPolicy({}), options: RuntimeHttpServerOptions = {}) {
  const app = createRuntimeApp({ policy })
  try {
    return app.createHttpServer(options, true)
  } catch (error) {
    void app.stop().catch(shutdownError =>
      console.error('[cesium-mcp-runtime] Listener setup cleanup failed:', shutdownError))
    throw error
  }
}

export function createCesiumMcpHttpHandler() {
  return createRuntimeApp({ policy: createNetworkPolicy({}) }).createCesiumMcpHttpHandler()
}

export function buildMcpServer(options: BuildMcpServerOptions = {}) {
  return createRuntimeApp({ policy: createNetworkPolicy({}) }).buildMcpServer(options)
}

/** Tool/resource metadata only. Importing the Runtime does not open a store or listener. */
export function createSandboxServer() {
  return createRuntimeApp({ env: {}, policy: createNetworkPolicy({}) })
    .buildMcpServer({ toolsets: Object.keys(TOOLSETS) })
}

export { WorkStore, WorkStoreError } from './work-store.js'
export type { WorkMetadata, WorkVersionMetadata, WorkSummary, WorkVersionDetail } from './work-store.js'
export { WorkService } from './work-service.js'
