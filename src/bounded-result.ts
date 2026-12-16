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

/** The longest pointer the get tools accept, so also the longest one ever reported. */
const MAX_POINTER_CHARS = 8_000;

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
    if (pointer === keep || pointer.length > MAX_POINTER_CHARS) continue;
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
      error: `The request succeeded, but what it returned is too large to send: ${size} characters, and ${MAX_ANSWER_CHARS} is the most one answer can hold. ${advice}`,
      code: 'answer_too_large',
    },
  });
}

const FAILURE_FIELDS = ['code', 'request_id', 'upstream_status', 'upstream_code', 'error_code', 'operation_outcome', 'guidance'];

/** What a failure says, whether its error is text or an object with a message inside. */
function failureMessage(data: JsonObject): string {
  const nested = isObject(data.error) ? data.error.message : data.error;
  const found = [nested, data.message].filter((text): text is string => typeof text === 'string' && text !== '');
  const messages = [...new Set(found.length > 0 ? found : [JSON.stringify(data.error ?? null)])];
  return messages.map(text => textPage(text, 0, 4_000 / messages.length, 8_000 / messages.length)).join(': ');
}

/** A failure keeps its message, codes, request id and outcome, however large the upstream diagnostics are. */
function formatFailure(result: UpstreamResult) {
  const size = sizeOf(result.data);
  if (size <= MAX_ANSWER_CHARS - 100) return formatResult(result);
  const data: JsonObject = isObject(result.data) ? { ...result.data } : { error: result.data };
  if (isObject(data.error)) {
    data.upstream_code ??= data.error.code;
    // The code inside the error can be more exact than the one around it: keep both.
    if (data.error.code !== data.upstream_code) data.error_code = data.error.code;
  }
  return formatResult({
    ...result,
    data: {
      error: failureMessage(data),
      ...Object.fromEntries(FAILURE_FIELDS.filter(key => data[key] !== undefined && sizeOf(data[key]) <= 1_000).map(key => [key, data[key]])),
      size_note: `The full error is ${size} characters. This is the start of its message, with its codes and request id.`,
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
  if (!result.ok) return formatFailure(result);
  if (!isObject(envelope) || !Array.isArray(envelope.data)) {
    return formatWithinLimit(result, isObject(envelope) ? envelope : { data: envelope }, options.readWith);
  }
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

/** The input of a get tool: a record id, and the arguments that read one field of that record. */
export function recordInput(idDescription: string) {
  return z.object({
    id: z.string().uuid().describe(idDescription),
    field: z.string().max(MAX_POINTER_CHARS).regex(/^\//, 'Use a JSON Pointer such as /result/trades').optional()
      .describe('JSON Pointer to one field, as named in omitted_fields (e.g. /result/trades). Returns that field instead of the record.'),
    field_offset: z.number().int().min(0).optional()
      .describe('Where to start in the field: characters for text, items for a list, keys for an object (default 0). next_offset gives the next start.'),
    field_limit: z.number().int().min(1).optional()
      .describe('Most characters, items or keys to return (default: as many as fit in one answer).'),
  });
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
function textPage(text: string, offset: number, limit: number, budget: number): string {
  let length = Math.min(limit, budget, text.length - offset);
  for (;;) {
    let end = offset + length;
    if (splitsCharacter(text, end)) end += end - 1 > offset ? -1 : 1;
    const page = text.slice(offset, end);
    if (sizeOf(page) <= budget || length <= 1) return page;
    length = Math.floor(length * 0.8);
  }
}

function readField(field: string, value: unknown, offset: number, limit: number): JsonObject {
  // Room for the pointer, the record id and the counts around the value.
  const budget = MAX_ANSWER_CHARS - sizeOf(field) - 500;
  if (typeof value === 'string') {
    const page = textPage(value, offset, limit, budget);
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
  let unnamed = 0;
  let used = 0;
  let end = offset;
  for (; end < entries.length && end - offset < limit; end += 1) {
    const [key, entry] = entries[end];
    const size = sizeOf(entry);
    const whole = size + (isList ? 1 : sizeOf(key) + 2);
    // One entry larger than a whole answer is named, so it can be read on its own.
    const tooLarge = whole > budget;
    const pointer = `${field}/${pointerSegment(key)}`;
    if (tooLarge && pointer.length > MAX_POINTER_CHARS) {
      unnamed += 1;
      continue;
    }
    const cost = tooLarge ? sizeOf(pointer) + 12 : whole;
    if (used > 0 && used + cost > budget) break;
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
    ...(unnamed > 0 ? { size_note: `${unnamed} of the entries here cannot be read: each is too large for one answer and its name is too long for field.` } : {}),
  };
}

/** Fetch one record and answer with it, or with one field of it. Nothing is fetched for arguments that cannot work. */
export async function readRecord(args: FieldArguments, readWith: string, read: () => Promise<UpstreamResult>) {
  if (args.field === undefined && (args.field_offset !== undefined || args.field_limit !== undefined)) {
    return invalidArguments('field_offset and field_limit page through one field: pass field as well');
  }
  return formatRecord(await read(), { ...args, readWith });
}

/** The first field names that fit in a short message. */
function nameFields(record: JsonObject): string {
  const names: string[] = [];
  let used = 0;
  for (const key of Object.keys(record)) {
    const name = toPointer([key]);
    used += name.length + 2;
    if (used > 2_000) return `${names.join(', ')} and ${Object.keys(record).length - names.length} more`;
    names.push(name);
  }
  return names.join(', ');
}

/**
 * One record, or one field of it when `field` is given. `readWith` names the
 * tool that reads the fields left out, for writes that return the whole record.
 */
export function formatRecord(result: UpstreamResult, options: { readWith: string } & FieldArguments) {
  const { field, field_offset: offset = 0, field_limit: limit = Number.MAX_SAFE_INTEGER } = options;
  const envelope = result.data;
  if (!result.ok) return formatFailure(result);
  if (!isObject(envelope) || !isObject(envelope.data)) {
    return formatWithinLimit(result, isObject(envelope) ? envelope : { data: envelope }, options.readWith);
  }
  const record = envelope.data;

  if (field !== undefined) {
    const { found, value } = resolvePointer(record, field);
    if (!found) {
      return invalidArguments(`This record has no field ${field}. Its top-level fields are: ${nameFields(record)}`);
    }
    if (typeof value === 'string' && splitsCharacter(value, offset)) {
      return invalidArguments(`field_offset ${offset} is in the middle of a character: use ${offset - 1} or ${offset + 1}`);
    }
    const page = readField(field, value, offset, limit);
    if (typeof page.total === 'number' && offset > 0 && offset >= page.total) {
      return invalidArguments(`field_offset ${offset} is past the end of ${field}, which has ${page.total} ${String(page.unit)}`);
    }
    return formatWithinLimit(result, { data: { id: record.id, ...page } }, 'Pass a smaller field_limit, or the pointer of a field inside this one.');
  }

  const fullSize = sizeOf(envelope);
  if (fullSize <= MAX_ANSWER_CHARS) return formatResult(result);
  const note = `The full record is ${fullSize} characters, so the largest fields are left out. `
    + `omitted_fields names each one with its size in characters. ${options.readWith}`;
  const budget = MAX_ANSWER_CHARS - sizeOf({ ...envelope, data: {} }) - sizeOf(note) - 100;
  return formatWithinLimit(result, { ...envelope, data: shorten(record, budget, budget), size_note: note }, options.readWith);
}

const DAY_MS = 86_400_000;
const INTRADAY_MINUTES: Record<string, number> = {
  '1Min': 1, '5Min': 5, '15Min': 15, '30Min': 30, '1Hour': 60, '2Hour': 120, '4Hour': 240,
};

interface TimedBar {
  /** Where the bar starts: its time for intraday bars, its UTC date for longer ones. */
  at: number;
  bar: unknown;
}

/** Each symbol's bars, oldest first as the platform sends them, or null when they are not what it documents. */
function timeBars(bars: unknown, stepMs: number): Map<string, TimedBar[]> | null {
  if (!isObject(bars)) return null;
  const timed = new Map<string, TimedBar[]>();
  for (const [symbol, list] of Object.entries(bars)) {
    if (!Array.isArray(list)) return null;
    const entries = list.map((bar: unknown) => {
      const ms = isObject(bar) && typeof bar.t === 'string' ? Date.parse(bar.t) : NaN;
      // A day starts at 00:00Z for crypto and 04:00Z or 05:00Z for stocks: one date, one place to cut.
      return { at: stepMs > 0 ? ms : Math.floor(ms / DAY_MS) * DAY_MS, bar };
    });
    if (entries.some(({ at }) => Number.isNaN(at))) return null;
    timed.set(symbol, entries);
  }
  return timed;
}

interface BarsRequest {
  timeframe?: string;
  start?: string;
  limit?: number;
}

/**
 * Price history, cut at one moment for every symbol so that a single follow-up
 * call returns the rest with no bar missing or repeated. With a start the
 * platform returns the first bars from it, so the oldest are kept and
 * `next_start` continues; without one it returns the newest, so those are kept
 * and `next_end` goes back from them. `next_limit`, the most bars any symbol
 * still owes, ends the reading once every symbol has the bars first asked for. A
 * symbol that owed fewer can return some beyond its own: real bars, in order.
 */
export function formatBars(result: UpstreamResult, request: BarsRequest) {
  if (!result.ok) return formatFailure(result);
  const fullSize = sizeOf(result.data);
  if (fullSize <= MAX_ANSWER_CHARS) return formatResult(result);

  const advice = 'Ask for fewer symbols, a shorter window or a smaller limit.';
  const envelope = isObject(result.data) ? result.data : { data: result.data };
  const stepMs = (INTRADAY_MINUTES[request.timeframe ?? '1Day'] ?? 0) * 60_000;
  const timed = timeBars(envelope.bars, stepMs);
  if (!timed) return formatWithinLimit(result, envelope, advice);

  const forward = request.start !== undefined;
  const note = `The full answer is ${fullSize} characters, so this is its ${forward ? 'oldest' : 'newest'} part: for every symbol, the bars `
    + `${forward ? 'before next_start' : 'from next_end on'}. bars_omitted counts the bars left out. `
    + `For those, call get_bars again with the same arguments, ${forward ? 'start set to next_start' : 'end set to next_end'} and limit set to next_limit.`;
  const answerWith = (cut: number, keep: (at: number) => boolean) => {
    const bars: JsonObject = {};
    const omitted: Record<string, number> = {};
    for (const [symbol, list] of timed) {
      const kept = list.filter(({ at }) => keep(at));
      bars[symbol] = kept.map(({ bar }) => bar);
      if (kept.length < list.length) omitted[symbol] = list.length - kept.length;
    }
    const next = new Date(cut).toISOString().replace('.000Z', 'Z');
    return {
      ...envelope,
      bars,
      truncated: true,
      [forward ? 'next_start' : 'next_end']: next,
      // The limit counts from the new window, so repeating it would read past the bars asked for.
      next_limit: Math.max(...Object.values(omitted)),
      bars_omitted: omitted,
      size_note: note,
    };
  };

  // A symbol that filled `limit` has bars beyond the ones it returned. A cut
  // beyond them would skip those, so it stays inside what every such symbol has.
  // Without a limit the platform stops at 1,000 bars, more than one answer holds.
  const { limit = Infinity } = request;
  const full = [...timed.values()].filter(list => list.length >= limit);
  const latestCut = Math.min(...full.map(list => list[list.length - 1].at));
  const earliestCut = Math.max(...full.map(list => list[0].at));

  const available = MAX_ANSWER_CHARS - sizeOf(answerWith(0, () => false));
  const inOrder = [...timed.values()].flat().sort((a, b) => (forward ? a.at - b.at : b.at - a.at));
  let cut: number | undefined;
  let used = 0;
  for (let i = 0; i < inOrder.length - 1; i += 1) {
    used += sizeOf(inOrder[i].bar) + 1;
    if (used > available) break;
    const here = inOrder[i].at;
    const next = inOrder[i + 1].at;
    if (here === next) continue;
    if (forward) {
      if (next <= latestCut) cut = next;
    } else if (here >= earliestCut && next + stepMs <= here) {
      // The platform leaves out a bar that runs past `end`, so none of the rest may.
      cut = here;
    }
  }
  if (cut === undefined) return formatWithinLimit(result, envelope, advice);
  const at = cut;
  return formatWithinLimit(result, answerWith(at, forward ? start => start < at : start => start >= at), advice);
}
