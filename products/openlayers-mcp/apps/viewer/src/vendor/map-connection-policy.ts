// GENERATED from @local/mcp-map-connection; edit the canonical source, not this snapshot. sha256=f76738a622c16edc612692f89ef9a820edab31c47099c445359ef94f9561cfd3
// Browser-safe connection policy; never import the server/crypto module into a Viewer.
export const VIEWER_REPLACED_CLOSE_CODE = 4001
export function shouldReconnectViewer(code: number): boolean {
  return code !== VIEWER_REPLACED_CLOSE_CODE && code !== 1008
}
