/** Both the online Store and offline snapshot reader accept the same range. */
export const CONTROL_SCHEMA_VERSION = 19;
export const CONTROL_APPLICATION_ID = 0x4d435053; // MCPS
export function supportedControlSchema(version:unknown):version is number {
  return typeof version==='number' && Number.isSafeInteger(version) && version>=1 && version<=CONTROL_SCHEMA_VERSION;
}
