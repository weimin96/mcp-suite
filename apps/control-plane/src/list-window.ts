import {Fault} from './model.js';

export type ListWindow = Readonly<{limit: number; offset: number}>;

// Existing clients without pagination still receive the full list. Opting
// into either parameter always selects a bounded page, never an implicit dump.
export function listWindow(query: Record<string, unknown>): ListWindow | undefined {
  if (query.limit === undefined && query.offset === undefined) return;
  const limit = query.limit === undefined ? '50' : query.limit;
  const offset = query.offset === undefined ? '0' : query.offset;
  if (typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200 ||
      typeof offset !== 'string' || !/^(?:0|[1-9]\d{0,15})$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
    throw new Fault(400, '分页参数无效：limit 须为 1–200，offset 须为非负安全整数');
  }
  return {limit: Number(limit), offset: Number(offset)};
}

export function pageBindings(page?: ListWindow): [number, number] {
  return [page?.limit ?? -1, page?.offset ?? 0];
}
