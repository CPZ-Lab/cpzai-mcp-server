import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Request } from 'express';
import { createMcpServer, type ServerOptions } from '../src/server.js';

const APPROVAL = '5f0c7d1e-8a34-4b6e-9f21-0d5a7c3b1e42';
const ORDER = {
  account_id: 'paper-account',
  broker_credential_id: '123e4567-e89b-42d3-a456-426614174000',
  symbol: 'AAPL',
  side: 'buy',
  order_type: 'limit',
  quantity: 10,
  price: 181.25,
} as const;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * POST /orders and GET /order-approvals as the REST API answers a connection
 * whose owner approves every order: an order without an approval_id is held
 * (202), and an approved approval_id places the order it was given for, once.
 */
function heldOrders() {
  let approved = false;
  let used = false;
  const placed: unknown[] = [];
  const handler = async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    if (init.method === 'POST' && path.endsWith('/orders')) {
      const { approval_id, ...order } = JSON.parse(String(init.body));
      if (approval_id === undefined) {
        return json({ status: 'pending_approval', approval_id: APPROVAL, approve_at: 'https://ai.cpz-lab.com/approvals', message: 'No order was placed yet.' }, 202);
      }
      if (approval_id !== APPROVAL || !approved || used) return json({ error: 'No order was placed.', code: 'approval_used' }, 409);
      used = true;
      placed.push(order);
      return json({ data: { id: 'order-1', status: 'accepted' } });
    }
    if (path.endsWith(`/order-approvals/${APPROVAL}`)) {
      return json({ data: { id: APPROVAL, status: approved ? 'approved' : 'pending', effective_status: approved ? 'approved' : 'pending' } });
    }
    if (path.endsWith('/order-approvals')) return json({ data: [{ id: APPROVAL, effective_status: 'pending' }], count: 1 });
    return json({ error: `Unexpected request: ${init.method} ${path}` }, 404);
  };
  return { handler, placed, approve: () => { approved = true; } };
}

describe('orders the owner approves one by one', () => {
  let api: ReturnType<typeof heldOrders>;
  let fetchMock: ReturnType<typeof vi.fn>;
  const open: Array<() => Promise<void>> = [];

  async function connect(options: ServerOptions = {}) {
    const server = createMcpServer({ headers: { 'x-cpz-key': 'test-key', 'x-cpz-secret': 'test-secret' } } as unknown as Request, options);
    const client = new Client({ name: 'approval-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    open.push(async () => { await client.close(); await server.close(); });
    return client;
  }

  beforeEach(() => {
    api = heldOrders();
    fetchMock = vi.fn(api.handler);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    while (open.length > 0) await open.pop()!();
    vi.unstubAllGlobals();
  });

  it('places the order once the owner has approved it', async () => {
    const client = await connect();
    const held = await client.callTool({ name: 'place_order', arguments: { ...ORDER } });
    expect(held.isError).not.toBe(true);
    expect(held.structuredContent).toMatchObject({ status: 'pending_approval', approval_id: APPROVAL });
    expect(api.placed).toEqual([]);

    api.approve();
    const read = await client.callTool({ name: 'get_order_approval', arguments: { id: APPROVAL } });
    expect(read.structuredContent).toMatchObject({ data: { effective_status: 'approved' } });

    const sent = await client.callTool({ name: 'place_order', arguments: { ...ORDER, approval_id: APPROVAL } });
    expect(sent.structuredContent).toEqual({ data: { id: 'order-1', status: 'accepted' } });
    expect(api.placed).toEqual([ORDER]);
  });

  it('shows a refused approval as an error and sends the order once only', async () => {
    const client = await connect();
    api.approve();
    await client.callTool({ name: 'place_order', arguments: { ...ORDER, approval_id: APPROVAL } });
    const again = await client.callTool({ name: 'place_order', arguments: { ...ORDER, approval_id: APPROVAL } });
    expect(again.isError).toBe(true);
    expect(again.structuredContent).toMatchObject({ error: 'No order was placed.', upstream_code: 'approval_used' });
    expect(api.placed).toHaveLength(1);
  });

  it('refuses an approval_id that is not an id before anything is sent', async () => {
    const client = await connect();
    const reply = await client.callTool({ name: 'place_order', arguments: { ...ORDER, approval_id: '../orders' } });
    expect(reply.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists what waits for the owner, filtered and paged', async () => {
    const client = await connect();
    const reply = await client.callTool({ name: 'list_order_approvals', arguments: { status: 'pending', limit: 10, offset: 20 } });
    expect(reply.structuredContent).toEqual({ data: [{ id: APPROVAL, effective_status: 'pending' }], count: 1 });
    const asked = new URL(fetchMock.mock.calls[0][0]);
    expect(asked.pathname.endsWith('/order-approvals')).toBe(true);
    expect(Object.fromEntries(asked.searchParams)).toEqual({ status: 'pending', limit: '10', offset: '20' });
  });

  it('offers both reads to a paper trading key and neither to a data key', async () => {
    const names = async (scopes: string[]) =>
      (await (await connect({ scopes: new Set(scopes) })).listTools()).tools.map(tool => tool.name).filter(name => name.includes('approval')).sort();
    expect(await names(['orders_paper', 'confirm_orders'])).toEqual(['get_order_approval', 'list_order_approvals']);
    expect(await names(['data'])).toEqual([]);
  });

  it('finds the reads through search on the compact endpoint and runs them there', async () => {
    const client = await connect({ mode: 'compact' });
    const found = await client.callTool({ name: 'search_tools', arguments: { query: 'order waiting for approval' } });
    expect((found.structuredContent as { tools: Array<{ name: string }> }).tools.map(tool => tool.name)).toContain('list_order_approvals');
    const read = await client.callTool({ name: 'call_tool', arguments: { name: 'get_order_approval', arguments: { id: APPROVAL } } });
    expect(read.structuredContent).toMatchObject({ data: { id: APPROVAL } });
  });
});
