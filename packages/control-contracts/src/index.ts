export const controlProducts=['modra','cesium','openlayers'] as const;
export type ControlProduct=typeof controlProducts[number];
export type MapProduct=Exclude<ControlProduct,'modra'>;
export type RuntimeSummary={
  product:ControlProduct;
  state:'reachable'|'unavailable'|'unconfigured';
  lastApiActivityAt:string|null;
  viewerConnected:number|null;
  viewerReady:number|null;
};

/** null means the adapter does not observe this counter; zero is a real measurement. */
export type RuntimeCounters = {
  mcpSessions: number | null
  viewerConnected: number | null
  viewerReady: number | null
  inFlightRequests: number | null
}
