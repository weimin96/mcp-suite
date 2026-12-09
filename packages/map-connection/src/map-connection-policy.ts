// Browser-safe connection policy; never import the server/crypto module into a Viewer.
export const VIEWER_REPLACED_CLOSE_CODE = 4001
export function shouldReconnectViewer(code: number): boolean {
  return code !== VIEWER_REPLACED_CLOSE_CODE && code !== 1008
}
