import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createResearchApi } from '../src/research-api.js';
import { createResearchServer, RESEARCH_TOOLS } from '../src/research-server.js';

const credential = { apiKey: 'tenant-a', apiSecret: 'synthetic-secret', userId: 'aaaaaaaa-0000-4000-8000-000000000001' };
const id = '123e4567-e89b-42d3-a456-426614174000';

async function use(scopes: Set<string> | null, authed = true) {
  const server = createResearchServer(authed ? credential : null, scopes, createResearchApi('https://research.example.test/mcp', 'synthetic-test-handoff-secret-32-characters'));
  const client = new Client({ name: 'research-test', version: '1' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

afterEach(() => vi.unstubAllGlobals());

describe('isolated research surface', () => {
  it('exposes only the reviewed names and read annotations', async () => {
    const { client, close } = await use(new Set(['research_mcp_read']));
    try {
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual([...RESEARCH_TOOLS].sort());
      for (const tool of tools) expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    } finally { await close(); }
  });

  it('uses only account-bound GETs for each approved tool, and propagates upstream denial', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [], count: 0 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { client, close } = await use(new Set(['research_mcp_read']));
    try {
      for (const name of RESEARCH_TOOLS) await client.callTool({ name, arguments: name.startsWith('get_') && name !== 'get_backtest_results' ? { id } : {} });
      expect(fetchMock).toHaveBeenCalledTimes(RESEARCH_TOOLS.length);
      for (const [url, request] of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
        expect(request.method).toBe('GET');
        expect(new Headers(request.headers).get('x-research-mcp-proof')).toMatch(/^\d{13}\.[A-Za-z0-9_-]+$/);
        expect(new Headers(request.headers).get('x-cpz-key')).toBe('tenant-a');
        expect(new URL(url).pathname).toMatch(/\/v1\/(strategies|backtests|risk-snapshots)(\/[^/]+)?$/);
      }
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }));
      expect(await client.callTool({ name: 'get_risk_snapshot', arguments: { id } })).toMatchObject({ isError: true });
    } finally { await close(); }
  });

  it('projects approved data and refuses a foreign record even if the upstream returned it', async () => {
    const row = { id, user_id: credential.userId, title: 'Research', python_code: 'secret', api_key: 'secret', result: { metrics: { sharpeRatio: 2, api_secret: 'secret' } } };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: row }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { client, close } = await use(new Set(['research_mcp_read']));
    try {
      const result = await client.callTool({ name: 'get_strategy', arguments: { id } });
      expect(result.structuredContent).toEqual({ data: { id, title: 'Research' } });
      expect(JSON.stringify(result)).not.toContain('secret');
      const run = await client.callTool({ name: 'get_backtest_result', arguments: { id } });
      expect(run.structuredContent).toEqual({ data: { id, metrics: { sharpeRatio: 2 } } });
      expect(JSON.stringify(run)).not.toContain('secret');
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: { ...row, user_id: 'bbbbbbbb-0000-4000-8000-000000000002' } }), { status: 200 }));
      const forbidden = await client.callTool({ name: 'get_strategy', arguments: { id } });
      expect(forbidden).toMatchObject({ isError: true });
      expect(JSON.stringify(forbidden)).not.toContain('Research');
      const before = fetchMock.mock.calls.length;
      const arbitrary = await client.callTool({ name: 'get_strategy', arguments: { id, field: '/python_code' } }).catch(() => ({ isError: true }));
      expect(arbitrary).toMatchObject({ isError: true });
      expect(fetchMock.mock.calls).toHaveLength(before);
    } finally { await close(); }
  });

  it('never dispatches forbidden names or arbitrary nested calls', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const { client, close } = await use(new Set(['research_mcp_read']));
    try {
      for (const name of ['place_order', 'execute_strategy', 'create_strategy', 'update_strategy', 'sync_portfolio', 'compute_risk',
        'create_connection', 'create_webhook', 'delete_webhook', 'list_accounts', 'list_orders', 'get_order', 'configure_overlay',
        'add_to_watchlist', 'remove_from_watchlist', 'get_market_data', 'get_bars', 'call_tool', 'search_tools']) {
        const outcome = await client.callTool({ name, arguments: { environment: 'paper', name: 'place_order' } }).catch(() => ({ isError: true }));
        expect(outcome).toMatchObject({ isError: true });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { await close(); }
  });
  it('fails closed for unknown scopes and unauthenticated calls', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    for (const [scopes, authed] of [[null, true], [new Set(['data']), true], [new Set(['strategies','orders','trading_credentials']), true], [new Set(['research_mcp_read','orders']), true], [null, false]] as const) {
      const { client, close } = await use(scopes, authed);
      try {
        const result = await client.callTool({ name: 'list_strategies', arguments: {} }).catch(() => ({ isError: true }));
        expect(result).toMatchObject({ isError: true });
      } finally { await close(); }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
