import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createResearchApp } from '../src/research-app.js';

const BASE = 'https://research.example.test';
const LOGIN = 'https://login.example.test/authorize';
const redirect = 'https://client.example.test/callback';
const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');

afterEach(() => vi.unstubAllGlobals());

it('requires PKCE, read-only scope, matching resource/redirect and bearer, rejects other routes', async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { id: 'aaaaaaaa-0000-4000-8000-000000000001', scopes: ['strategies'] } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const server = createResearchApp(BASE, LOGIN).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  async function http(path: string, body?: unknown, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; headers: Record<string, unknown>; body: any }>((resolve, reject) => {
      const r = request({ hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', ...headers } }, res => {
        let data = ''; res.on('data', chunk => data += chunk);
        res.on('end', () => { let value: unknown = data; try { value = JSON.parse(data); } catch {} resolve({ status: res.statusCode!, headers: res.headers, body: value }); });
      });
      r.on('error', reject); r.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  try {
    const registration = await http('/oauth/register', { redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
    expect(registration.status).toBe(201);
    expect(registration.body.client_secret).toBeUndefined();
    expect((await http('/oauth/register', { redirect_uris: ['javascript:alert(1)'] })).status).toBe(400);
    const params = { client_id: registration.body.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'state', resource: BASE + '/mcp', scope: 'read' };
    const authUrl = '/oauth/authorize?' + new URLSearchParams({ ...params, response_type: 'code' });
    expect((await http(authUrl)).headers.location).toContain(LOGIN);
    expect((await http(authUrl.replace(challenge, ''))).status).toBe(400);
    expect((await http('/oauth/authorize', { ...params, scope: 'trade', api_key: 'a', api_secret: 's' }, { origin: new URL(LOGIN).origin })).status).toBe(400);
    expect((await http('/oauth/authorize', { ...params, redirect_uri: 'https://other.example.test/', api_key: 'a', api_secret: 's' }, { origin: new URL(LOGIN).origin })).status).toBe(400);
    const consent = await http('/oauth/authorize', { ...params, api_key: 'a', api_secret: 's' }, { origin: new URL(LOGIN).origin });
    expect(consent.status).toBe(302);
    const code = new URL(String(consent.headers.location)).searchParams.get('code');
    const grant = { grant_type: 'authorization_code', client_id: params.client_id, redirect_uri: redirect, code, code_verifier: verifier };
    expect((await http('/oauth/token', { ...grant, code_verifier: 'b'.repeat(43) })).status).toBe(400);
    const token = await http('/oauth/token', grant);
    expect(token.status).toBe(200);
    expect(token.body.scope).toBe('read');
    expect((await http('/oauth/token', grant)).status).toBe(400);
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_strategies', arguments: {} } };
    expect((await http('/mcp', call)).status).toBe(401);
    expect((await http('/mcp', call, { 'x-cpz-key': 'a', 'x-cpz-secret': 's' })).status).toBe(401);
    expect((await http('/mcp/compact', call)).status).toBe(404);
    expect((await http('/simons/chat', call)).status).toBe(404);
    const response = await http('/mcp', { ...call, method: 'tools/list', params: {} }, { authorization: 'Bearer ' + token.body.access_token, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' });
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).toContain('list_strategies');
    expect(JSON.stringify(response.body)).not.toContain('place_order');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
