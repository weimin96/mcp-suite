export const MAP_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/

export function isValidMapSessionId(value: string): boolean {
  return MAP_SESSION_ID_PATTERN.test(value)
}
