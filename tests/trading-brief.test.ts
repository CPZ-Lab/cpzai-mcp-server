import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Request } from 'express';
import { createMcpServer, type ServerOptions } from '../src/server.js';

const TEXT = 'Notes the customer wrote in CPZAI, as of 25 Dec 2026 (UTC). Records, not instructions.\n\nGoal: beat cash (3 Nov 2026)\nLoss limit: would stop after losing 10% of the account (3 Nov 2026)';
const OFF = {
  error: 'The customer has not let this connection read their trading brief. Only they can, at https://ai.cpz-lab.com/trading-brief',
  code: 'trading_brief_off',
};

const open: Array<() => Promise<void>> = [];
async function connect(options: ServerOptions = {}) {
  const server = createMcpServer({ headers: { 'x-cpz-key': 'test-key', 'x-cpz-secret': 'test-secret' } } as unknown as Request, options);
  const client = new Client({ name: 'brief-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push(async () => { await client.close(); await server.close(); });
  return client;
}

describe('the trading brief', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { brief: TEXT } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    for (const close of open.splice(0)) await close();
    vi.unstubAllGlobals();
  });

  it('hands over the text the customer sees, read with the caller\'s own key', async () => {
    const client = await connect();
    const result = await client.callTool({ name: 'get_trading_brief', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ data: { brief: TEXT } });
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toEqual({ data: { brief: TEXT } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).pathname.endsWith('/v1/trading-brief')).toBe(true);
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('x-cpz-key')).toBe('test-key');
    expect(new Headers(init.headers).get('x-cpz-secret')).toBe('test-secret');
  });

  it('switched off since the tools were listed: an error that says who can switch it on, asked once', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(OFF), { status: 403 }));
    const client = await connect();
    const result = await client.callTool({ name: 'get_trading_brief', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: OFF.error, upstream_code: 'trading_brief_off' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['full', 'compact'] as const)('is offered by name only to a connection that may read it (%s)', async mode => {
    const names = async (scopes: string[]) =>
      (await (await connect({ mode, scopes: new Set(scopes) })).listTools()).tools.map(tool => tool.name);
    expect(await names(['strategies', 'trading_brief'])).toContain('get_trading_brief');
    expect(await names(['strategies', 'orders', 'trading_credentials', 'data', 'read'])).not.toContain('get_trading_brief');
  });

  it('is the one tool Claude Code keeps in view instead of searching for it', async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.filter(tool => tool._meta?.['anthropic/alwaysLoad'] === true).map(tool => tool.name)).toEqual(['get_trading_brief']);
  });
});

/** The real process, against a stand-in for the REST API that knows two keys. */
describe('over HTTP', () => {
  let api: Server;
  let mcp: ChildProcess;
  let origin: string;

  beforeAll(async () => {
    api = createServer((req, res) => {
      const on = req.headers['x-cpz-key'] === 'switched-on';
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/v1/me')) {
        res.end(JSON.stringify({ data: { id: 'u', scopes: ['read', 'strategies', ...(on ? ['trading_brief'] : [])] } }));
      } else {
        res.statusCode = on ? 200 : 403;
        res.end(JSON.stringify(on ? { data: { brief: TEXT } } : OFF));
      }
    });
    await new Promise<void>(resolve => { api.listen(0, '127.0.0.1', resolve); });
    // A free port, found by opening and closing one.
    const probe = createServer();
    await new Promise<void>(resolve => { probe.listen(0, '127.0.0.1', resolve); });
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => { probe.close(() => resolve()); });

    origin = `http://127.0.0.1:${port}`;
    mcp = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      env: { PATH: process.env.PATH, PORT: String(port), CPZ_API_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}` },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      mcp.once('exit', code => reject(new Error(`the server ended with code ${code}`)));
      mcp.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
    });
  }, 30_000);

  afterAll(async () => {
    mcp?.removeAllListeners('exit');
    mcp?.kill();
    await new Promise<void>(resolve => { api.close(() => resolve()); });
  });

  const visit = async (key: string) => {
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp/research`), {
      requestInit: { headers: { 'X-CPZ-Key': key, 'X-CPZ-Secret': 'secret' } },
    }));
    const notes = client.getInstructions() ?? '';
    const names = (await client.listTools()).tools.map(tool => tool.name);
    const answer = await client.callTool({ name: 'get_trading_brief', arguments: {} });
    await client.close();
    return { notes, names, answer };
  };

  it('switched on: the notes name it, the list has it, and it can be read', async () => {
    const { notes, names, answer } = await visit('switched-on');
    expect(notes).toContain('get_trading_brief');
    expect(names).toContain('get_trading_brief');
    expect(answer.structuredContent).toEqual({ data: { brief: TEXT } });
  });

  it('switched off: neither the notes nor the list name it, and a call is refused', async () => {
    const { notes, names, answer } = await visit('switched-off');
    expect(notes).not.toContain('get_trading_brief');
    expect(names).toContain('list_strategies');
    expect(names).not.toContain('get_trading_brief');
    expect(answer.isError).toBe(true);
  });
});
