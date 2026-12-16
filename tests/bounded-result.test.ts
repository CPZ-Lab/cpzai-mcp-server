import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';

const MAX = 60_000;
const uuid = (n: number) => `5a5d40e6-53f9-4be6-9ebc-${String(n).padStart(12, '0')}`;

/** The shape that broke: code twice, every trade, every chart point, and a few metrics. */
const run = (n: number, trades = 2_000) => ({
  id: uuid(n),
  strategy_id: uuid(9_000 + n),
  created_at: '2026-12-15T16:39:06.289819+00:00',
  verified: true,
  code: 'print("x")\n'.repeat(8_000),
  config: { symbols: 'SPLV,USMV', benchmark: 'SPY', backtestCodeSnapshot: 'a = 1\n'.repeat(9_000), strategyCodeSnapshot: 'b = 2\n'.repeat(3_000) },
  result: {
    results: { sharpe: -0.29, max_drawdown: 5.7, total_return: -3.3 },
    trades: Array.from({ length: trades }, (_, i) => ({ i, symbol: 'SPLV', qty: 31.4239, price: 74.09 })),
    chartData: Array.from({ length: 1_000 }, (_, i) => ({ t: i, equity: 100_000 + i })),
  },
});

describe('answers an MCP client can read', () => {
  let client: Client;
  let server: McpServer;
  let fetchMock: ReturnType<typeof vi.fn>;

  const upstream = (body: unknown, status = 200) =>
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { result, body: result.structuredContent as any, text: (result.content as Array<{ text: string }>)[0].text };
  };

  beforeEach(async () => {
    vi.stubEnv('CPZ_API_BASE_URL', 'https://api.example.test/functions/v1/rest-api');
    vi.resetModules();
    const { registerTools } = await import('../src/tools.js');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    server = new McpServer({ name: 'bounded-test', version: '1.0.0' });
    registerTools(server, { headers: { 'x-cpz-key': 'test-key', 'x-cpz-secret': 'test-secret' } } as any);
    client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('keeps every run and its metrics when a page of backtests is far too large', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => run(i));
    upstream({ data: rows, count: 10 });
    const { body, text } = await call('get_backtest_results');
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data.map((row: any) => row.id)).toEqual(rows.map(row => row.id));
    expect(body.count).toBe(10);
    expect(body.truncated).toBeUndefined();
    for (const [i, row] of body.data.entries()) {
      expect(row.result.results).toEqual(rows[i].result.results);
      expect(row.config.symbols).toBe('SPLV,USMV');
      expect(row.result.trades).toBeUndefined();
      expect(row.omitted_fields['/result/trades']).toBe(JSON.stringify(rows[i].result.trades).length);
      expect(row.omitted_fields['/code']).toBe(JSON.stringify(rows[i].code).length);
    }
    expect(body.size_note).toContain(String(JSON.stringify({ data: rows, count: 10 }).length));
  });

  it('keeps the metrics of every run it returns, even on a page where the rest of the result goes', async () => {
    // Many middling fields beside the metrics: no single one stands out, so
    // without protection the whole result would be left out with them.
    const dense = (n: number) => ({
      id: uuid(n),
      result: {
        results: { sharpeRatio: n / 100, maxDrawdown: -14.45, benchmarkSymbol: 'SPY', totalReturn: 57.44, winRate: 0.4848, notes: 'm'.repeat(300) },
        ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`section_${i}`, 's'.repeat(900)])),
      },
    });
    upstream({ data: Array.from({ length: 50 }, (_, i) => dense(i)), count: 50 });
    const { body, text } = await call('get_backtest_results', { limit: 50 });
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data.length).toBeGreaterThan(20);
    for (const [i, row] of body.data.entries()) expect(row.result.results).toEqual(dense(i).result.results);
  });

  it('asks upstream for ten backtests by default and honours an explicit limit', async () => {
    upstream({ data: [] });
    await call('get_backtest_results');
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('limit')).toBe('10');
    upstream({ data: [] });
    await call('get_backtest_results', { limit: 25 });
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get('limit')).toBe('25');
  });

  it('ends a page early with next_offset when the shortened rows still do not fit', async () => {
    // Thirty short fields per row: nothing in them is large enough to leave out.
    const wide = (n: number) => ({ id: uuid(n), ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`metric_${i}`, 'v'.repeat(40)])) });
    upstream({ data: Array.from({ length: 100 }, (_, i) => wide(i)), count: 100 });
    const { body, text } = await call('list_strategies', { limit: 100, offset: 200 });
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.length).toBeLessThan(100);
    expect(body.count).toBe(body.data.length);
    expect(body.truncated).toBe(true);
    expect(body.next_offset).toBe(200 + body.data.length);
  });

  it.each([
    ['list_strategies', {}],
    ['list_orders', {}],
    ['list_risk_snapshots', {}],
    ['list_data_files', {}],
    ['get_strategy', { id: uuid(1) }],
    ['get_risk_snapshot', { id: uuid(1) }],
    ['get_data_file', { id: uuid(1) }],
  ])('%s passes an answer that fits through unchanged', async (name, args) => {
    const record = { id: uuid(1), title: 'Short', nested: { a: null, b: [1, 2] } };
    const payload = name.startsWith('get_') ? { data: record } : { data: [record], count: 1 };
    upstream(payload);
    const { body } = await call(name, args);
    expect(body).toEqual(payload);
  });

  it.each(['list_strategies', 'list_orders', 'list_risk_snapshots', 'list_data_files'])('%s stays within the limit on a full page of heavy rows', async (name) => {
    const heavy = (n: number) => ({ id: uuid(n), status: 'active', payload: { summary: 'ok', blob: 'x'.repeat(20_000) } });
    upstream({ data: Array.from({ length: 50 }, (_, i) => heavy(i)), count: 50 });
    const { body, text } = await call(name);
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data).toHaveLength(50);
    expect(body.data[49]).toEqual({ id: uuid(49), status: 'active', payload: { summary: 'ok' }, omitted_fields: { '/payload/blob': 20_002 } });
  });

  it('leaves out a large matrix as one field, not one line per row', async () => {
    const keys = Array.from({ length: 60 }, (_, i) => uuid(i));
    const correlation_matrix = Object.fromEntries(keys.map(a => [a, Object.fromEntries(keys.map(b => [b, 0.126]))]));
    upstream({ data: { id: uuid(1), sharpe_ratio: -0.72, correlation_matrix } });
    const { body } = await call('get_risk_snapshot', { id: uuid(1) });
    expect(body.data.sharpe_ratio).toBe(-0.72);
    expect(Object.keys(body.data.omitted_fields)).toEqual(['/correlation_matrix']);
  });

  it('reads omitted code back exactly, in pages', async () => {
    const record = { ...run(1), code: 'x = "é😀"\n\\'.repeat(15_000) };
    let offset: number | null = 0;
    let code = '';
    let pages = 0;
    while (offset !== null) {
      upstream({ data: record });
      const { body, text } = await call('get_backtest_result', { id: uuid(1), field: '/code', field_offset: offset });
      expect(text.length).toBeLessThanOrEqual(MAX);
      expect(body.data).toMatchObject({ id: uuid(1), field: '/code', type: 'string', unit: 'characters', total: record.code.length });
      expect(body.data.value.isWellFormed()).toBe(true);
      code += body.data.value;
      offset = body.data.next_offset;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(code).toBe(record.code);
  });

  it('reads omitted trades back exactly, in pages', async () => {
    const record = run(1);
    const trades: unknown[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      upstream({ data: record });
      const { body } = await call('get_backtest_result', { id: uuid(1), field: '/result/trades', field_offset: offset });
      trades.push(...body.data.value);
      offset = body.data.next_offset;
    }
    expect(trades).toEqual(record.result.trades);
  });

  it('honours field_limit and pages an object by key', async () => {
    const record = { id: uuid(1), parameters: { 'a/b': 1, 'c~d': 2, e: 3 } };
    upstream({ data: record });
    const page = await call('get_strategy', { id: uuid(1), field: '/parameters', field_limit: 2 });
    expect(page.body.data).toMatchObject({ type: 'object', unit: 'keys', returned: 2, total: 3, next_offset: 2, value: { 'a/b': 1, 'c~d': 2 } });
    upstream({ data: record });
    const escaped = await call('get_strategy', { id: uuid(1), field: '/parameters/a~1b' });
    expect(escaped.body.data).toMatchObject({ type: 'number', value: 1 });
  });

  it('names an entry too large for one answer so it can be read on its own', async () => {
    const record = { id: uuid(1), result: { runs: ['small', 'y'.repeat(70_000), 'last'] } };
    upstream({ data: record });
    const { body } = await call('get_backtest_result', { id: uuid(1), field: '/result/runs' });
    expect(body.data.value).toEqual(['small', 'last']);
    expect(body.data.omitted_fields).toEqual({ '/result/runs/1': 70_002 });
    expect(body.data.next_offset).toBeNull();
    upstream({ data: record });
    const entry = await call('get_backtest_result', { id: uuid(1), field: '/result/runs/1' });
    expect(entry.body.data).toMatchObject({ type: 'string', offset: 0, total: 70_000 });
  });

  it.each([
    [{ field: '/nope' }, 'no field /nope'],
    [{ field: '/constructor' }, 'no field /constructor'],
    [{ field: '/code', field_offset: 10_000_000 }, 'past the end'],
  ])('refuses %j with a message that says what to change', async (args, message) => {
    upstream({ data: run(1) });
    const { result, text } = await call('get_backtest_result', { id: uuid(1), ...args });
    expect(result.isError).toBe(true);
    expect(text).toContain(message);
  });

  it.each([{ field_offset: 5 }, { field_limit: 5 }])('refuses %j without a field before fetching anything', async (args) => {
    for (const name of ['get_strategy', 'get_backtest_result', 'get_order', 'get_risk_snapshot', 'get_data_file']) {
      const { result, body } = await call(name, { id: uuid(1), ...args });
      expect(result.isError).toBe(true);
      expect(body.code).toBe('invalid_arguments');
      expect(body.error).toContain('pass field as well');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a field page within the limit when a long key comes first', async () => {
    const provenance = { ['k'.repeat(3_000)]: 'v'.repeat(57_000), source: 'sdk' };
    upstream({ data: { id: uuid(1), provenance } });
    const { body, text } = await call('get_order', { id: uuid(1), field: '/provenance' });
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data.value).toEqual({ source: 'sdk' });
    expect(body.data.omitted_fields).toEqual({ [`/provenance/${'k'.repeat(3_000)}`]: 57_002 });
  });

  it('accepts every pointer it reports, however long the key', async () => {
    const order = { id: uuid(1), status: 'filled', provenance: { source: 'sdk', ['k'.repeat(1_500)]: 'v'.repeat(90_000) } };
    upstream({ data: order });
    const summary = await call('get_order', { id: uuid(1) });
    const [pointer] = Object.keys(summary.body.data.omitted_fields);
    expect(pointer.length).toBeGreaterThan(1_500);
    upstream({ data: order });
    const page = await call('get_order', { id: uuid(1), field: pointer });
    expect(page.result.isError).toBeUndefined();
    expect(page.text.length).toBeLessThanOrEqual(MAX);
    expect(page.body.data).toMatchObject({ type: 'string', total: 90_000 });
  });

  it('keeps the message, code and request id of a failure with huge diagnostics', async () => {
    for (const [name, args] of [['list_orders', {}], ['get_order', { id: uuid(1) }]] as const) {
      upstream({ error: 'Order store rejected the filter', code: 'bad_filter', trace: 't'.repeat(200_000) }, 400);
      const { result, body, text } = await call(name, args);
      expect(result.isError).toBe(true);
      expect(text.length).toBeLessThan(2_000);
      expect(body).toMatchObject({ error: 'Order store rejected the filter', upstream_code: 'bad_filter', upstream_status: 400 });
      expect(body.request_id).toEqual(expect.any(String));
      expect(body.size_note).toContain('full error');
    }
  });

  it.each([
    [{ error: { trace: 't'.repeat(90_000), message: 'Rejected by the store' } }, 'Rejected by the store'],
    [{ error: 'bad_request', message: 'The filter is not valid', trace: 't'.repeat(90_000) }, 'bad_request: The filter is not valid'],
  ])('finds the message of a large structured failure', async (failure, message) => {
    upstream(failure, 400);
    const { body, text } = await call('list_orders');
    expect(body.error).toBe(message);
    expect(text.length).toBeLessThan(2_000);
  });

  it('keeps a short explanation beside a huge error, and the code inside an error object', async () => {
    upstream({ error: 'e'.repeat(90_000), message: 'The filter is not valid' }, 400);
    expect((await call('list_orders')).body.error).toMatch(/^e{2000}: The filter is not valid$/);
    upstream({ error: { code: 'bad_filter', message: 'Invalid filter' }, trace: 't'.repeat(90_000) }, 400);
    expect((await call('list_orders')).body).toMatchObject({ error: 'Invalid filter', upstream_code: 'bad_filter' });
  });

  it('keeps both codes of a huge failure when the outer and inner ones differ', async () => {
    upstream({ code: 'gateway_rejected', error: { code: 'bad_filter', message: 'Invalid filter' }, trace: 't'.repeat(90_000) }, 400);
    const { body } = await call('list_orders');
    expect(body).toMatchObject({ error: 'Invalid filter', upstream_code: 'gateway_rejected', error_code: 'bad_filter' });
    upstream({ code: 'bad_filter', error: { code: 'bad_filter', message: 'Invalid filter' }, trace: 't'.repeat(90_000) }, 400);
    const same = await call('list_orders');
    expect(same.body.upstream_code).toBe('bad_filter');
    expect(same.body.error_code).toBeUndefined();
  });

  it('gives a single message all the room a huge failure has', async () => {
    const explanation = `The filter is not valid: ${'x'.repeat(3_000)} use status instead`;
    upstream({ error: explanation, trace: 't'.repeat(90_000) }, 400);
    expect((await call('list_orders')).body.error).toBe(explanation);
    upstream({ error: 'e'.repeat(90_000) }, 400);
    expect((await call('list_orders')).body.error).toBe('e'.repeat(4_000));
  });

  it('says so when an entry can be neither returned nor named', async () => {
    const provenance = { source: 'sdk', ['k'.repeat(8_000)]: 'v'.repeat(90_000), later: 1 };
    upstream({ data: { id: uuid(1), provenance } });
    const { body } = await call('get_order', { id: uuid(1), field: '/provenance' });
    expect(body.data).toMatchObject({ value: { source: 'sdk', later: 1 }, total: 3, next_offset: null });
    expect(body.data.omitted_fields).toBeUndefined();
    expect(body.data.size_note).toContain('1 of the entries');
  });

  it('names only some of the fields of a very wide record when one is unknown', async () => {
    upstream({ data: { id: uuid(1), ...Object.fromEntries(Array.from({ length: 9_000 }, (_, i) => [`field_${i}`, i])) } });
    const { body, text } = await call('get_order', { id: uuid(1), field: '/nope' });
    expect(body.code).toBe('invalid_arguments');
    expect(text.length).toBeLessThan(3_000);
    expect(body.error).toMatch(/and \d+ more$/);
  });

  it('stays within the limit when the protected metrics themselves are huge', async () => {
    const results = { sharpeRatio: 0.3, maxDrawdown: -14.45, notes: 'n'.repeat(300_000) };
    upstream({ data: [{ id: uuid(1), result: { results } }, run(2)], count: 2 });
    const { body, text } = await call('get_backtest_results');
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data).toHaveLength(2);
    expect(body.data[0].result.results).toEqual({ sharpeRatio: 0.3, maxDrawdown: -14.45 });
    expect(body.data[0].omitted_fields).toEqual({ '/result/results/notes': 300_002 });
  });

  it('refuses a record of nothing but small fields that cannot fit, and says what to do', async () => {
    const tiny = { id: uuid(1), ...Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`f${i}`, 'v'.repeat(60)])) };
    for (const [name, args, data] of [['list_strategies', {}, [tiny]], ['get_strategy', { id: uuid(1) }, tiny]] as const) {
      upstream({ data });
      const { result, body, text } = await call(name, args);
      expect(result.isError).toBe(true);
      expect(text.length).toBeLessThan(1_000);
      expect(body.code).toBe('answer_too_large');
      expect(body.error).toContain('field');
    }
  });

  it('reports the size field returns when an object goes after part of it went', async () => {
    const config = { snapshot: 'c'.repeat(80_000), ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`part_${i}`, 'p'.repeat(1_800)])) };
    upstream({ data: { id: uuid(1), title: 'T', config } });
    const { body } = await call('get_strategy', { id: uuid(1) });
    expect(body.data).toEqual({ id: uuid(1), title: 'T', omitted_fields: { '/config': JSON.stringify(config).length } });
  });

  it('reads a large field of one order', async () => {
    const provenance = { source: 'sdk', log: 'l'.repeat(90_000) };
    const order = { id: uuid(1), status: 'filled', filled_quantity: 3, average_fill_price: 74.09, provenance };
    upstream({ data: order });
    const summary = await call('get_order', { id: uuid(1) });
    expect(summary.text.length).toBeLessThanOrEqual(MAX);
    expect(summary.body.data).toMatchObject({ status: 'filled', filled_quantity: 3, average_fill_price: 74.09, provenance: { source: 'sdk' } });
    upstream({ data: order });
    const log = await call('get_order', { id: uuid(1), field: '/provenance/log', field_offset: 80_000 });
    expect(log.body.data).toMatchObject({ returned: 10_000, total: 90_000, next_offset: null });
  });

  it('never splits a character, whatever the limit or offset', async () => {
    const record = { id: uuid(1), note: 'a😀b' };
    upstream({ data: record });
    const one = await call('get_strategy', { id: uuid(1), field: '/note', field_offset: 1, field_limit: 1 });
    expect(one.body.data).toMatchObject({ value: '😀', returned: 2, next_offset: 3 });
    upstream({ data: record });
    const inside = await call('get_strategy', { id: uuid(1), field: '/note', field_offset: 2 });
    expect(inside.result.isError).toBe(true);
    expect(inside.text).toContain('use 1 or 3');
  });

  it('still reports an upstream failure as an error', async () => {
    upstream({ error: 'Strategy not found' }, 404);
    const { result, text } = await call('get_strategy', { id: uuid(1), field: '/python_code' });
    expect(result.isError).toBe(true);
    expect(text).toContain('Strategy not found');
  });

  it('bounds the record a write returns', async () => {
    upstream({ data: { id: uuid(1), title: 'New', python_code: 'z'.repeat(90_000) } }, 201);
    const { result, body, text } = await call('create_strategy', { title: 'New' });
    expect(result.isError).not.toBe(true);
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(body.data).toMatchObject({ id: uuid(1), title: 'New', omitted_fields: { '/python_code': 90_002 } });
  });

  describe('price history', () => {
    const HOUR = 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
    type Bar = { t: string; o: number; h: number; l: number; c: number; v: number; vw: number; n: number };
    /** `lasts` is how long after its start the trading a bar covers ends. */
    interface Series { lasts: number; bars: Bar[] }
    const series = (from: string, count: number, every: number, lasts: number, keep: (ms: number) => boolean = () => true): Series => ({
      lasts,
      bars: Array.from({ length: count }, (_, i) => Date.parse(from) + i * every).filter(keep)
        .map(ms => ({ t: iso(ms), o: 739.05, h: 740.24, l: 733.44, c: 739.05, v: 42192597, vw: 738.105216, n: 581872 })),
    });

    /**
     * The platform's /bars route: with a start, the first `limit` bars from it;
     * without one, the newest `limit`. A bar whose trading runs past the end is
     * left out, so `end` never returns the bar that starts there.
     */
    const platform = (book: Record<string, Series>) => fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const ask = JSON.parse(String(init.body)) as { symbols: string[]; start?: string; end?: string; limit?: number };
      const bars = Object.fromEntries(ask.symbols.map((symbol) => {
        const inside = book[symbol].bars.filter(bar =>
          (!ask.start || Date.parse(bar.t) >= Date.parse(ask.start))
          && (!ask.end || Date.parse(bar.t) + book[symbol].lasts <= Date.parse(ask.end)));
        const limit = ask.limit ?? 1_000;
        return [symbol, ask.start ? inside.slice(0, limit) : inside.slice(-limit)];
      }));
      return new Response(JSON.stringify({ success: true, feed: 'sip', adjustment: 'split', bars, notes: ['Split-adjusted.'] }), { status: 200 });
    });

    /** Follow next_start or next_end, and next_limit, until an answer is whole; the answers in call order. */
    const readOn = async (args: Record<string, unknown>) => {
      const pages: any[] = [];
      let next = args;
      while (pages.length < 100) {
        const { result, body, text } = await call('get_bars', next);
        expect(result.isError).not.toBe(true);
        expect(text.length).toBeLessThanOrEqual(MAX);
        pages.push(body);
        if (!body.truncated) return pages;
        next = { ...next, limit: body.next_limit, ...(args.start ? { start: body.next_start } : { end: body.next_end }) };
      }
      throw new Error('never finished');
    };
    const times = (pages: any[], symbol: string): string[] => pages.flatMap(page => page.bars[symbol].map((bar: Bar) => bar.t));

    it('leaves an answer that fits as the platform sent it', async () => {
      const answer = { success: true, timeframe: '1Day', bars: { SPY: series('2026-12-07T05:00:00Z', 5, 24 * HOUR, 16 * HOUR).bars }, notes: [] };
      upstream(answer);
      expect((await call('get_bars', { symbols: ['SPY'], start: '2026-12-07' })).body).toEqual(answer);
    });

    it('stops a long history early and continues from where it stopped', async () => {
      const spy = series('2022-01-03T05:00:00Z', 900, 24 * HOUR, 16 * HOUR);
      platform({ SPY: spy });
      const pages = await readOn({ symbols: ['SPY'], start: '2022-01-03', end: '2026-12-01' });
      expect(pages.length).toBeGreaterThan(1);
      expect(times(pages, 'SPY')).toEqual(spy.bars.map(bar => bar.t));
      const [first] = pages;
      expect(first.bars.SPY[0].t).toBe('2022-01-03T05:00:00Z');
      expect(first.bars.SPY.length).toBeGreaterThan(350);
      expect(first.bars_omitted).toEqual({ SPY: 900 - first.bars.SPY.length });
      expect(first.next_start).toBe(`${spy.bars[first.bars.SPY.length].t.slice(0, 10)}T00:00:00Z`);
      expect(first.next_end).toBeUndefined();
      expect(first.notes).toEqual(['Split-adjusted.']);
      expect(first.size_note).toContain('next_start');
    });

    it('keeps the newest bars when no start is given, and goes back from there', async () => {
      const spy = series('2022-01-03T05:00:00Z', 900, 24 * HOUR, 16 * HOUR);
      platform({ SPY: spy });
      const pages = await readOn({ symbols: ['SPY'] });
      expect(pages.length).toBeGreaterThan(1);
      expect(pages[0].bars.SPY.at(-1).t).toBe(spy.bars.at(-1)!.t);
      expect(pages[0].next_start).toBeUndefined();
      expect(pages[0].size_note).toContain('next_end');
      expect(times([...pages].reverse(), 'SPY')).toEqual(spy.bars.map(bar => bar.t));
    });

    it.each([
      ['forward', { start: '2024-01-01' }],
      ['backward', {}],
    ])('returns every bar of stocks and crypto once, reading %s', async (_direction, window) => {
      // One day starts at 05:00Z for a stock and at 00:00Z for a crypto pair.
      const book = {
        SPY: series('2024-01-01T05:00:00Z', 500, 24 * HOUR, 16 * HOUR),
        'BTC/USD': series('2024-01-01T00:00:00Z', 500, 24 * HOUR, 24 * HOUR),
      };
      platform(book);
      const pages = await readOn({ symbols: ['SPY', 'BTC/USD'], ...window });
      expect(pages.length).toBeGreaterThan(1);
      for (const [symbol, { bars }] of Object.entries(book)) {
        expect(times(pages, symbol).sort()).toEqual(bars.map(bar => bar.t));
      }
    });

    it.each([
      ['the first 800 from a start', { start: '2010-01-01', limit: 800 }, 0, 800],
      ['the newest 800', { limit: 800 }, 4_200, 5_000],
      ['the platform default of 1,000 from a start', { start: '2010-01-01' }, 0, 1_000],
    ])('stops at the bars asked for when the history is longer: %s', async (_name, args, from, to) => {
      const spy = series('2010-01-01T05:00:00Z', 5_000, 24 * HOUR, 16 * HOUR);
      platform({ SPY: spy });
      const pages = await readOn({ symbols: ['SPY'], ...args });
      expect(times(pages, 'SPY').sort()).toEqual(spy.bars.slice(from, to).map(bar => bar.t));
    });

    it.each([
      ['forward', { start: '2026-11-02T00:00:00Z' }],
      ['backward', {}],
    ])('returns every hour once when two sources start their hours at different minutes, reading %s', async (_direction, window) => {
      // Open 23 hours a day, so a cut on the other grid almost always falls inside one of its bars.
      const session = (ms: number) => new Date(ms).getUTCHours() !== 22;
      const book = {
        'BTC/USD': series('2026-11-02T00:00:00Z', 600, HOUR, HOUR),
        SPXW: series('2026-11-02T00:30:00Z', 600, HOUR, HOUR, session),
      };
      platform(book);
      const pages = await readOn({ symbols: ['BTC/USD', 'SPXW'], timeframe: '1Hour', ...window });
      expect(pages.length).toBeGreaterThan(1);
      for (const [symbol, { bars }] of Object.entries(book)) {
        expect(times(pages, symbol).sort()).toEqual(bars.map(bar => bar.t));
      }
    });

    it.each([
      ['forward', { start: '2026-11-02T14:00:00Z' }],
      ['backward', { end: '2026-11-04T02:00:00Z' }],
    ])('never continues past bars a symbol still owes when limit cut it short, reading %s', async (_direction, window) => {
      // 400 minutes of SPY are less than a day; 400 tens of minutes of XYZ are almost three.
      const book = { SPY: series('2026-11-02T14:00:00Z', 2_160, 60_000, 60_000), XYZ: series('2026-11-02T14:00:00Z', 216, 600_000, 60_000) };
      platform(book);
      const pages = await readOn({ symbols: ['SPY', 'XYZ'], timeframe: '1Min', limit: 400, ...window });
      const seen = times(pages, 'SPY').map(t => Date.parse(t)).sort((a, b) => a - b);
      expect(seen.length).toBeGreaterThanOrEqual(400);
      expect(times(pages, 'XYZ').length).toBe(216);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.at(-1)! - seen[0]).toBe((seen.length - 1) * 60_000);
    });

    it('refuses a large answer it cannot page rather than guess', async () => {
      upstream({ success: true, bars: { SPY: Array.from({ length: 2_000 }, () => ({ time: 'yesterday', close: 739.05, note: 'n'.repeat(30) })) } });
      const { result, body, text } = await call('get_bars', { symbols: ['SPY'], start: '2022-01-03' });
      expect(result.isError).toBe(true);
      expect(text.length).toBeLessThan(1_000);
      expect(body.code).toBe('answer_too_large');
      expect(body.error).toContain('fewer symbols');
    });

    it('bounds a huge failure like every other tool', async () => {
      upstream({ error: 'Data feed refused the request', trace: 't'.repeat(200_000) }, 502);
      const { result, body, text } = await call('get_bars', { symbols: ['SPY'] });
      expect(result.isError).toBe(true);
      expect(text.length).toBeLessThan(2_000);
      expect(body).toMatchObject({ error: 'Data feed refused the request', upstream_status: 502 });
    });
  });
});
