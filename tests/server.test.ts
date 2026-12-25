import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Request } from 'express';
import { createMcpServer } from '../src/server.js';

const ID = '123e4567-e89b-42d3-a456-426614174000';

describe('CPZAI MCP protocol', () => {
  let client: Client;
  let server: ReturnType<typeof createMcpServer>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [], count: 0 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    server = createMcpServer({ headers: { 'x-cpz-key': 'test-key', 'x-cpz-secret': 'test-secret', 'x-request-id': 'mcp-test' } } as unknown as Request);
    client = new Client({ name: 'integration-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
  });

  it('negotiates tools, resources, prompts and workflow instructions without an upstream request', async () => {
    expect(client.getServerVersion()?.version).toBe('1.7.0');
    expect(client.getInstructions()).toContain('unknown outcome');
    expect(client.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(40);
    expect(new Set(tools.map(tool => tool.name)).size).toBe(40);
    expect((await client.listResources()).resources.map(resource => resource.uri)).toEqual([
      'cpzai://guides/tool-usage', 'cpzai://guides/permissions', 'cpzai://guides/discovery',
    ]);
    expect((await client.listPrompts()).prompts.map(prompt => prompt.name)).toEqual(['review_portfolio', 'analyze_strategy']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns readable resources and read-only prompts', async () => {
    const resource = await client.readResource({ uri: 'cpzai://guides/tool-usage' });
    expect(resource.contents[0]).toMatchObject({ mimeType: 'text/markdown', text: expect.stringContaining('current page size') });
    const prompt = await client.getPrompt({ name: 'analyze_strategy', arguments: { strategy_id: ID } });
    expect(prompt.messages[0].content).toMatchObject({ type: 'text', text: expect.stringContaining('do not update or execute') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['list_positions', 'list_accounts', 'list_connections', 'list_risk_snapshots', 'list_webhooks'])(
    '%s forwards paging and keeps structured and text results equivalent', async name => {
      const result = await client.callTool({ name, arguments: { limit: 10, offset: 20 } });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(new URL(url).searchParams.get('limit')).toBe('10');
      expect(new URL(url).searchParams.get('offset')).toBe('20');
      expect(new Headers(init.headers).get('x-request-id')).toBe('mcp-test');
      expect(result.structuredContent).toEqual({ data: [], count: 0 });
      expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toEqual(result.structuredContent);
    },
  );

  it('preserves false account and webhook filters', async () => {
    await client.callTool({ name: 'list_accounts', arguments: { tradable: false, environment: 'paper' } });
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('tradable')).toBe('false');
    await client.callTool({ name: 'list_webhooks', arguments: { active: false } });
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('active')).toBe('false');
  });

  it.each([
    ['list_positions', { limit: 0 }],
    ['list_connections', { offset: -1 }],
    ['list_accounts', { limit: 1.5 }],
    ['list_strategies', { limit: 101 }],
    ['get_strategy', { id: '../orders' }],
    ['get_market_data', { symbols: [] }],
    ['get_market_data', { symbols: ['AAPL,MSFT'] }],
    ['get_bars', { symbols: ['AAPL'], start: '2026-02-30' }],
    ['get_bars', { symbols: ['AAPL'], start: '2026-01-02', end: '2026-01-01' }],
    ['get_bars', { symbols: ['AAPL'], limit: 10001 }],
    ['create_webhook', { url: 'http://example.com', events: ['order.filled'] }],
    ['create_webhook', { url: 'https://example.com', events: [] }],
    ['update_strategy', { id: ID }],
    // Dropping what it does not know would answer "saved" while the schedule stays on.
    ['update_strategy', { id: ID, status: 'paused', scheduler: { enabled: false } }],
    ['create_strategy', { title: 'Gap', scheduler: { enabled: true } }],
  ])('rejects invalid %s arguments before any API request', async (name, args) => {
    const result = await client.callTool({ name: name as string, arguments: args as Record<string, unknown> });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const LABEL = 'The status is a label. Writing it did not start or stop the strategy.';
  it.each([
    ['is on', { scheduler: { enabled: true } }, `${LABEL} Its schedule is on and stays on. It is switched off in CPZAI, in the Scheduler tab of the strategy, not from here.`],
    ['is off', { scheduler: { enabled: false } }, `${LABEL} Its schedule is off.`],
    ['was never set', { scheduler: null }, `${LABEL} Its schedule is off.`],
    ['is not in the answer', {}, LABEL],
  ])('says what a new status did not do when the schedule %s', async (_what, row, note) => {
    for (const [name, args, status] of [['update_strategy', { id: ID, status: 'paused' }, 200], ['create_strategy', { title: 'Gap', status: 'paused' }, 201]] as const) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: ID, status: 'paused', ...row } }), { status }));
      const result = await client.callTool({ name, arguments: args });
      expect(result.structuredContent).toEqual({ data: { id: ID, status: 'paused', ...row }, status_note: note });
    }
  });

  it('says nothing about the status when it was not written, or not saved', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: ID, title: 'Gap 2', scheduler: { enabled: true } } }), { status: 200 }));
    const renamed = await client.callTool({ name: 'update_strategy', arguments: { id: ID, title: 'Gap 2' } });
    expect(renamed.structuredContent).not.toHaveProperty('status_note');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Strategy not found' }), { status: 404 }));
    const refused = await client.callTool({ name: 'update_strategy', arguments: { id: ID, status: 'paused' } });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).not.toHaveProperty('status_note');
  });

  const order = { account_id: 'paper-account', broker_credential_id: ID, symbol: 'aapl', side: 'buy', quantity: 1 };

  it.each([
    { order_type: 'limit' },
    { order_type: 'stop' },
    { order_type: 'stop_limit', price: 105 },
    { order_type: 'stop_limit', stop_price: 100 },
    { order_type: 'market', quantity: -1 },
    { order_type: 'limit', price: 0 },
    { order_type: 'market', time_in_force: 'gtc' },
  ])('rejects invalid order terms %j', async terms => {
    const result = await client.callTool({ name: 'place_order', arguments: { ...order, ...terms } });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards both stop-limit prices and a normalized symbol', async () => {
    const result = await client.callTool({ name: 'place_order', arguments: { ...order, order_type: 'stop_limit', price: 105, stop_price: 100, time_in_force: 'day' } });
    expect(result.isError).not.toBe(true);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ symbol: 'AAPL', price: 105, stop_price: 100, time_in_force: 'day' });
  });

  it.each([
    ['/esz6', '/ESZ6'],
    ['AAPL  261016C00200000', 'AAPL  261016C00200000'],
    ['./ESZ6 E1AZ6 261205P3720', './ESZ6 E1AZ6 261205P3720'],
  ])('accepts the tastytrade order symbol %s', async (given, sent) => {
    const result = await client.callTool({ name: 'place_order', arguments: { ...order, symbol: given, order_type: 'market' } });
    expect(result.isError).not.toBe(true);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).symbol).toBe(sent);
  });

  it('forwards an idempotency key and a stated position effect', async () => {
    await client.callTool({ name: 'place_order', arguments: { ...order, order_type: 'limit', price: 2.1, side: 'sell', client_order_id: 'agent-run-42', position_effect: 'open' } });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ client_order_id: 'agent-run-42', position_effect: 'open' });
  });

  it.each([
    { client_order_id: 'x'.repeat(51) },
    { client_order_id: 'has space' },
    { position_effect: 'maybe' },
    { symbol: 'AAPL; DROP' },
  ])('rejects invalid gateway order fields %j before any API request', async extra => {
    const result = await client.callTool({ name: 'place_order', arguments: { ...order, order_type: 'market', ...extra } });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards the broker filter on list_positions', async () => {
    await client.callTool({ name: 'list_positions', arguments: { broker: 'tastytrade' } });
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('broker')).toBe('tastytrade');
  });

  it('surfaces an uncertain order timeout without resubmitting', async () => {
    fetchMock.mockRejectedValue(new DOMException('Timed out', 'TimeoutError'));
    const result = await client.callTool({ name: 'place_order', arguments: { ...order, order_type: 'market' } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ operation_outcome: 'unknown', request_id: 'mcp-test' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
