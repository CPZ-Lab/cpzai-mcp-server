import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  ADD_TO_CLAUDE_URL,
  buildIco,
  registerBrandRoutes,
  renderConnectorPage,
  SERVER_VERSION,
  serverIdentity,
} from '../src/brand.js';
import { createMcpServer, type ToolMode } from '../src/server.js';
import { getOAuthMetadata, getProtectedResourceMetadata } from '../src/oauth.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height from a PNG's IHDR chunk. */
function pngSize(body: Buffer): [number, number] {
  expect(body.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  return [body.readUInt32BE(16), body.readUInt32BE(20)];
}

async function connect(mode: ToolMode = 'full') {
  const server = createMcpServer({ headers: {} } as Request, mode);
  const client = new Client({ name: 'brand-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

describe('connector identity over HTTP', () => {
  let http: Server;
  let origin: string;

  beforeAll(async () => {
    const app = express();
    registerBrandRoutes(app);
    await new Promise<void>(resolve => { http = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => { http.close(() => resolve()); });
  });

  const get = async (path: string) => {
    const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(5_000) });
    return { response, body: Buffer.from(await response.arrayBuffer()) };
  };

  it.each(['/', '/docs'])('%s serves the connector page, not an Express 404', async path => {
    const { response, body } = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    const html = body.toString('utf8');
    expect(html).toContain('<link rel="icon" href="/favicon.ico"');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('https://mcp.cpz-lab.com/mcp');
  });

  it('serves a real multi-size icon at /favicon.ico', async () => {
    const { response, body } = await get('/favicon.ico');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/x-icon');
    expect(response.headers.get('cache-control')).toContain('max-age=86400');
    expect(body.readUInt16LE(0)).toBe(0);
    expect(body.readUInt16LE(2)).toBe(1);
    const count = body.readUInt16LE(4);
    expect(count).toBe(3);
    const sizes: number[] = [];
    for (let index = 0; index < count; index++) {
      const entry = 6 + 16 * index;
      const length = body.readUInt32LE(entry + 8);
      const offset = body.readUInt32LE(entry + 12);
      const [width, height] = pngSize(body.subarray(offset, offset + length));
      expect(width).toBe(body.readUInt8(entry));
      expect(height).toBe(width);
      sizes.push(width);
    }
    expect(sizes).toEqual([16, 32, 48]);
    // The last frame ends exactly where the file does: no truncated entry.
    const last = 6 + 16 * (count - 1);
    expect(body.readUInt32LE(last + 12) + body.readUInt32LE(last + 8)).toBe(body.length);
  });

  it.each([
    ['/favicon-32.png', 32],
    ['/favicon-48.png', 48],
    ['/apple-touch-icon.png', 180],
    ['/icon-192.png', 192],
    ['/icon-512.png', 512],
    ['/icon.png', 512],
    ['/logo.png', 512],
  ] as const)('%s is a square %ipx PNG', async (path, size) => {
    const { response, body } = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/png');
    expect(pngSize(body)).toEqual([size, size]);
  });

  it.each(['/icon.svg', '/favicon.svg'])('%s is the vector mark', async path => {
    const { response, body } = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/svg+xml');
    expect(body.toString('utf8')).toMatch(/^<svg[^>]+viewBox="0 0 512 512"/);
  });
});

describe('connector identity over MCP', () => {
  it('names itself CPZAI and points at icons this server actually serves', async () => {
    const { client, close } = await connect();
    try {
      const info = client.getServerVersion() as ReturnType<typeof serverIdentity>;
      expect(info).toMatchObject({
        name: 'cpzai-mcp-server',
        title: 'CPZAI',
        version: SERVER_VERSION,
        websiteUrl: 'https://ai.cpz-lab.com',
      });
      expect(info.icons.length).toBeGreaterThan(0);
      const served = new Set(['/icon.svg', '/icon-512.png', '/icon-192.png', '/favicon-48.png']);
      for (const icon of info.icons) {
        const url = new URL(icon.src);
        expect(url.protocol).toBe('https:');
        expect(url.host).toBe('mcp.cpz-lab.com');
        expect(served.has(url.pathname)).toBe(true);
        expect(icon.mimeType).toMatch(/^image\/(png|svg\+xml)$/);
      }
    } finally {
      await close();
    }
  });

  it('links documentation and the privacy policy from both OAuth metadata documents', () => {
    expect(getProtectedResourceMetadata()).toMatchObject({
      resource: 'https://mcp.cpz-lab.com/mcp',
      resource_name: 'CPZAI',
      resource_documentation: 'https://mcp.cpz-lab.com/docs',
      resource_policy_uri: 'https://mcp.cpz-lab.com/privacy',
    });
    expect(getOAuthMetadata()).toMatchObject({
      service_documentation: 'https://mcp.cpz-lab.com/docs',
      op_policy_uri: 'https://mcp.cpz-lab.com/privacy',
    });
  });
});

describe('connector page', () => {
  it('documents every advertised tool by its exact name', async () => {
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      const html = renderConnectorPage();
      expect(tools.filter(tool => !html.includes(`<code>${tool.name}</code>`)).map(tool => tool.name)).toEqual([]);
    } finally {
      await close();
    }
  });

  it('carries the prefilled add-to-Claude link and no em dash', () => {
    const html = renderConnectorPage();
    expect(ADD_TO_CLAUDE_URL).toBe(
      'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=CPZAI&connectorUrl=https%3A%2F%2Fmcp.cpz-lab.com%2Fmcp',
    );
    expect(html).toContain(ADD_TO_CLAUDE_URL.replace(/&/g, '&amp;'));
    expect(html).not.toContain('—');
  });

  it('builds an icon whose directory matches its frames for any size set', () => {
    const ico = buildIco([32, 192]);
    expect(ico.readUInt16LE(4)).toBe(2);
    expect(ico.readUInt8(6)).toBe(32);
    expect(ico.readUInt8(6 + 16)).toBe(192);
  });
});

/**
 * What a connector directory checks on every tool before it lists a server:
 * a title, a name of at most 64 characters, and an explicit read-only or
 * destructive hint. Both endpoints are checked because a client is handed
 * whichever one it connected to.
 */
describe.each(['full', 'compact'] as const)('directory tool requirements (%s)', mode => {
  it('gives every tool a title, a short name and explicit hints', async () => {
    const { client, close } = await connect(mode);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      const problems: string[] = [];
      for (const tool of tools) {
        if (!tool.title?.trim()) problems.push(`${tool.name}: no title`);
        if (tool.name.length > 64) problems.push(`${tool.name}: name longer than 64 characters`);
        if (!/^[A-Za-z0-9_-]+$/.test(tool.name)) problems.push(`${tool.name}: name has unsupported characters`);
        const hints = tool.annotations ?? {};
        if (typeof hints.readOnlyHint !== 'boolean') problems.push(`${tool.name}: readOnlyHint not stated`);
        if (typeof hints.destructiveHint !== 'boolean') problems.push(`${tool.name}: destructiveHint not stated`);
        if (hints.readOnlyHint === true && hints.destructiveHint === true) problems.push(`${tool.name}: read-only and destructive at once`);
      }
      expect(problems).toEqual([]);
    } finally {
      await close();
    }
  });

  it('marks every tool that can move money as destructive, never read-only', async () => {
    const { client, close } = await connect(mode);
    try {
      const { tools } = await client.listTools();
      for (const name of ['place_order', 'execute_strategy']) {
        const tool = tools.find(candidate => candidate.name === name);
        expect(tool, `${name} must be advertised under its own name`).toBeDefined();
        expect(tool!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      }
    } finally {
      await close();
    }
  });
});
