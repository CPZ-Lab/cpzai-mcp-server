/**
 * Keep record answers at a size an MCP client can read.
 *
 * A saved backtest carries its code, every trade and every chart point, so one
 * run can be megabytes and a default page of them was 15.6 million characters.
 * Claude accepts about 150,000 characters per tool result in claude.ai and
 * 25,000 tokens in Claude Code; past that the client cuts or refuses the answer.
 *
 * Nothing is dropped silently. A record that has to be shortened loses its
 * largest fields first and lists each one under `omitted_fields`, as a JSON
 * Pointer (RFC 6901) with its size in characters. The get tools take that
 * pointer back in `field` and return the value in pages. An answer that already
 * fits is passed through untouched.
 */
import { z } from 'zod';
import type { ApiResult } from './api-client.js';
import { formatResult, invalidArguments } from './tool-result.js';

/** About 20,000 tokens of JSON, inside both clients' limits. */
export const MAX_ANSWER_CHARS = 60_000;

/** The value of one field page, leaving room for its pointer, id and counts. */
const FIELD_PAGE_CHARS = MAX_ANSWER_CHARS - 2_500;

/** A list row may keep at least this much, even when that means fewer rows. */
const MIN_ROW_CHARS = 1_200;
/** Identifiers, dates, statuses and single metrics are never left out. */
const ALWAYS_KEEP_CHARS = 200;

type JsonObject = Record<string, unknown>;
type UpstreamResult = Pick<ApiResult, 'ok' | 'status' | 'data'>;

interface Measured {
  value: unknown;
  /** What is left of it, in characters of JSON. */
  size: number;
  /** What it was before anything inside it was left out. */
  fullSize: number;
  /** Set for plain objects only. */
  children?: Map<string, Measured>;
}

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sizeOf = (value: unknown): number => JSON.stringify(value)?.length ?? 0;

const pointerSegment = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const toPointer = (path: string[]) => path.map(key => `/${pointerSegment(key)}`).join('');

/** Sizes for every object in the tree in one pass, so shortening never re-serialises. */
function measure(value: unknown): Measured {
  if (!isObject(value)) {
    const size = sizeOf(value);
    return { value, size, fullSize: size };
  }
  const children = new Map<string, Measured>();
  let size = 2;
  for (const [key, child] of Object.entries(value)) {
    const measured = measure(child);
    size += measured.size + sizeOf(key) + (children.size > 0 ? 2 : 1);
    children.set(key, measured);
  }
  return { value, size, fullSize: size, children };
}

interface Candidate {
  path: string[];
  /** The objects the field sits in, outermost first. */
  parents: Measured[];
  node: Measured;
}

/**
 * The next field to leave out: the largest one, or the largest inside it when a
 * single field makes up a quarter of it. So `result.trades` goes and the rest of
 * `result` stays, while a matrix of equal rows goes whole, as one line. `keep`
 * is a pointer to skip; an object holding it is always opened.
 */
function nextToOmit(parent: Measured, keep: string | undefined, path: string[] = [], parents: Measured[] = []): Candidate | null {
  const bySize = [...parent.children!].sort(([, a], [, b]) => b.size - a.size);
  for (const [key, node] of bySize) {
    if (node.size <= ALWAYS_KEEP_CHARS) return null;
    const here = { path: [...path, key], parents: [...parents, parent], node };
    const pointer = toPointer(here.path);
    if (pointer === keep) continue;
    const inner = node.children ? nextToOmit(node, keep, here.path, here.parents) : null;
    if (keep?.startsWith(`${pointer}/`)) {
      if (inner) return inner;
      continue;
    }
    return inner && inner.node.size * 4 >= node.size ? inner : here;
  }
  return null;
}

function rebuild(node: Measured): unknown {
  if (!node.children) return node.value;
  return Object.fromEntries([...node.children].map(([key, child]) => [key, rebuild(child)]));
}

/**
 * Leave out the largest fields until the record fits `budget`, or only small ones
 * are left. `keep` outranks `budget` but not `limit`: past that, its own largest
 * fields go too, so a long note inside the metrics leaves the metrics in place.
 */
function shorten(record: JsonObject, budget: number, limit: number, keep?: string): JsonObject {
  const root = measure(record);
  const omitted = new Map<string, number>();
  let reportSize = 0;
  const entrySize = (pointer: string, size: number) => sizeOf(pointer) + String(size).length + 2;

  while (root.size + reportSize > budget) {
    const target = nextToOmit(root, keep)
      ?? (keep !== undefined && root.size + reportSize > limit ? nextToOmit(root, undefined) : null);
    if (!target) break;
    const { path, parents, node } = target;
    const key = path[path.length - 1];
    parents[parents.length - 1].children!.delete(key);
    for (const parent of parents) parent.size -= node.size + sizeOf(key) + 2;
    const pointer = toPointer(path);
    // A field left out whole replaces the parts of it that went before.
    for (const [earlier, size] of omitted) {
      if (!earlier.startsWith(`${pointer}/`)) continue;
      omitted.delete(earlier);
      reportSize -= entrySize(earlier, size);
    }
    omitted.set(pointer, node.fullSize);
    reportSize += entrySize(pointer, node.fullSize);
  }

  const kept = rebuild(root) as JsonObject;
  return omitted.size > 0 ? { ...kept, omitted_fields: Object.fromEntries(omitted) } : kept;
}

/** The last word on size: an answer still too large is refused with what to do, never sent. */
function formatWithinLimit(result: UpstreamResult, data: JsonObject, advice: string) {
  const size = sizeOf(data);
  if (size <= MAX_ANSWER_CHARS) return formatResult({ ...result, data });
  return formatResult({
    ok: false,
    status: 422,
    data: {
      error: `The request succeeded, but its answer is ${size} characters with the largest fields left out, and ${MAX_ANSWER_CHARS} is the most one answer can hold. ${advice}`,
      code: 'answer_too_large',
    },
  });
}

/**
 * A page of records. `readWith` states how the fields left out can be read, and
 * `keep` is a JSON Pointer to the one field every row should still carry.
 * When even the shortened rows do not fit, the page ends early and says so.
 */
export function formatPage(result: UpstreamResult, options: { offset?: number; readWith: string; keep?: string }) {
  const envelope = result.data;
  if (!result.ok || !isObject(envelope) || !Array.isArray(envelope.data)) return formatResult(result);
  const fullSize = sizeOf(envelope);
  if (fullSize <= MAX_ANSWER_CHARS) return formatResult(result);

  const rows = envelope.data as unknown[];
  const note = `The full page is ${fullSize} characters, so the largest fields are left out. `
    + `omitted_fields on a row names each one with its size in characters. ${options.readWith}`;
  const available = MAX_ANSWER_CHARS - sizeOf({ ...envelope, data: [] }) - sizeOf(note) - 100;
  const rowBudget = Math.max(MIN_ROW_CHARS, Math.floor(available / rows.length) - 1);

  const kept: unknown[] = [];
  let used = 0;
  for (const row of rows) {
    const shortened = isObject(row) ? shorten(row, rowBudget, available, options.keep) : row;
    const size = sizeOf(shortened) + 1;
    if (kept.length > 0 && used + size > available) break;
    kept.push(shortened);
    used += size;
  }

  const endsEarly = kept.length < rows.length;
  return formatWithinLimit(result, {
    ...envelope,
    data: kept,
    count: endsEarly ? kept.length : envelope.count ?? kept.length,
    ...(endsEarly ? { truncated: true, next_offset: (options.offset ?? 0) + kept.length } : {}),
    size_note: note,
  }, options.readWith);
}

/**
 * The input of a get tool: a record id, and the arguments that read one field of
 * that record. Paging without a field is refused here, before anything is fetched.
 */
export function recordInput(idDescription: string) {
  return z.object({
    id: z.string().uuid().describe(idDescription),
    field: z.string().max(1_000).regex(/^\//, 'Use a JSON Pointer such as /result/trades').optional()
      .describe('JSON Pointer to one field, as named in omitted_fields (e.g. /result/trades). Returns that field instead of the record.'),
    field_offset: z.number().int().min(0).optional()
      .describe('Where to start in the field: characters for text, items for a list, keys for an object (default 0). next_offset gives the next start.'),
    field_limit: z.number().int().min(1).optional()
      .describe('Most characters, items or keys to return (default: as many as fit in one answer).'),
  }).refine(
    args => args.field !== undefined || (args.field_offset === undefined && args.field_limit === undefined),
    { message: 'field_offset and field_limit page through one field: pass field as well', path: ['field'] },
  );
}

interface FieldArguments {
  field?: string;
  field_offset?: number;
  field_limit?: number;
}

function resolvePointer(root: unknown, pointer: string): { found: boolean; value?: unknown } {
  let value = root;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(value)) {
      if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) return { found: false };
      value = value[Number(key)];
    } else if (isObject(value) && Object.hasOwn(value, key)) {
      value = value[key];
    } else {
      return { found: false };
    }
  }
  return { found: true, value };
}

/** True when `index` falls between the two halves of one character. */
function splitsCharacter(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** As much text as fits once escaped. A character is never split, so a limit of 1 can return 2 units. */
function textPage(text: string, offset: number, limit: number): string {
  let length = Math.min(limit, FIELD_PAGE_CHARS, text.length - offset);
  for (;;) {
    let end = offset + length;
    if (splitsCharacter(text, end)) end += end - 1 > offset ? -1 : 1;
    const page = text.slice(offset, end);
    if (sizeOf(page) <= FIELD_PAGE_CHARS || length <= 1) return page;
    length = Math.floor(length * 0.8);
  }
}

function readField(field: string, value: unknown, offset: number, limit: number): JsonObject {
  if (typeof value === 'string') {
    const page = textPage(value, offset, limit);
    const end = offset + page.length;
    return {
      field, type: 'string', unit: 'characters', offset, returned: page.length, total: value.length,
      next_offset: end < value.length ? end : null, value: page,
    };
  }
  if (value === null || typeof value !== 'object') {
    return { field, type: value === null ? 'null' : typeof value, value };
  }

  const isList = Array.isArray(value);
  const entries: Array<[string, unknown]> = Object.entries(value);
  const page: Array<[string, unknown]> = [];
  const omitted: Record<string, number> = {};
  let used = 0;
  let end = offset;
  for (; end < entries.length && end - offset < limit; end += 1) {
    const [key, entry] = entries[end];
    const size = sizeOf(entry);
    // One entry larger than a whole answer is named, so it can be read on its own.
    const tooLarge = size > FIELD_PAGE_CHARS;
    const pointer = `${field}/${pointerSegment(key)}`;
    const cost = tooLarge ? sizeOf(pointer) + 12 : size + (isList ? 1 : sizeOf(key) + 2);
    if (end > offset && used + cost > FIELD_PAGE_CHARS) break;
    used += cost;
    if (tooLarge) omitted[pointer] = size;
    else page.push([key, entry]);
  }
  return {
    field,
    type: isList ? 'array' : 'object',
    unit: isList ? 'items' : 'keys',
    offset,
    returned: page.length,
    total: entries.length,
    next_offset: end < entries.length ? end : null,
    value: isList ? page.map(([, entry]) => entry) : Object.fromEntries(page),
    ...(Object.keys(omitted).length > 0 ? { omitted_fields: omitted } : {}),
  };
}

/**
 * One record, or one field of it when `field` is given. `readWith` names the
 * tool that reads the fields left out, for writes that return the whole record.
 */
export function formatRecord(result: UpstreamResult, options: { readWith: string } & FieldArguments) {
  const { field, field_offset: offset = 0, field_limit: limit = Number.MAX_SAFE_INTEGER } = options;
  const envelope = result.data;
  if (!result.ok || !isObject(envelope) || !isObject(envelope.data)) return formatResult(result);
  const record = envelope.data;

  if (field !== undefined) {
    const { found, value } = resolvePointer(record, field);
    if (!found) {
      return invalidArguments(`This record has no field ${field}. Its top-level fields are: ${Object.keys(record).map(key => toPointer([key])).join(', ')}`);
    }
    if (typeof value === 'string' && splitsCharacter(value, offset)) {
      return invalidArguments(`field_offset ${offset} is in the middle of a character: use ${offset - 1} or ${offset + 1}`);
    }
    const page = readField(field, value, offset, limit);
    if (typeof page.total === 'number' && offset > 0 && offset >= page.total) {
      return invalidArguments(`field_offset ${offset} is past the end of ${field}, which has ${page.total} ${String(page.unit)}`);
    }
    return formatResult({ ...result, data: { data: { id: record.id, ...page } } });
  }

  const fullSize = sizeOf(envelope);
  if (fullSize <= MAX_ANSWER_CHARS) return formatResult(result);
  const note = `The full record is ${fullSize} characters, so the largest fields are left out. `
    + `omitted_fields names each one with its size in characters. ${options.readWith}`;
  const budget = MAX_ANSWER_CHARS - sizeOf({ ...envelope, data: {} }) - sizeOf(note) - 100;
  return formatWithinLimit(result, { ...envelope, data: shorten(record, budget, budget), size_note: note }, options.readWith);
}
