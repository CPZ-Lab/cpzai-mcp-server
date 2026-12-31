import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { Request } from 'express';
import { registerTools } from '../src/tools.js';

let client: Client;
let server: McpServer;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  server = new McpServer({ name: 'recovery-test', version: '1.0.0' });
  registerTools(server, { headers: { 'x-cpz-key': 'test-key', 'x-cpz-secret': 'test-secret' } } as unknown as Request);
  client = new Client({ name: 'test-client', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});
afterEach(async () => { await client.close(); await server.close(); vi.unstubAllGlobals(); });

describe('unknown order outcomes (#3034)', () => {
  it('forwards the caller order identity to the existing REST filter', async () => {
    const reply = await client.callTool({ name: 'list_orders', arguments: { client_order_id: 'retry-42' } });
    expect(reply.isError).not.toBe(true);
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('client_order_id')).toBe('retry-42');
  });
  it('does not promise end-to-end deduplication after a timeout', async () => {
    const { tools } = await client.listTools();
    const order = tools.find(t => t.name === 'place_order')!;
    const description = JSON.stringify(order);
    expect(description).not.toContain('Resending it after a timeout returns the first order');
    expect(description).toContain('not guaranteed');
    expect(description).toContain('may already be at the broker');
  });
});
