import { createHash, createHmac } from 'node:crypto';
import { request } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createResearchApp } from '../src/research-app.js';

const BASE = 'https://research.example.test';
const LOGIN = 'https://login.example.test/research-mcp-authorize';
const HANDOFF = 'synthetic-handoff-secret-with-32-characters';
const API_KEY = 'research_key_aaaaaaaa-0000-4000-8000-000000000003';
const SECRET = 'f'.repeat(64);
const redirect = 'https://client.example.test/callback';
const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');

afterEach(() => vi.unstubAllGlobals());

it('requires PKCE, read-only scope, matching resource/redirect and bearer, rejects other routes', async () => {
  let handoffHash = '';
  let exchanged = false;
  let limited = false;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (limited) return new Response(JSON.stringify({ error: 'Research request rate limited' }), { status: 429, headers: { 'Retry-After': '60' } });
    if (new URL(url).pathname.endsWith('/strategies')) {
      const headers = new Headers(init?.headers);
      const [timestamp, signature] = (headers.get('X-Research-MCP-Proof') ?? '').split('.');
      const hash = createHash('sha256').update(API_KEY + '.' + SECRET).digest('hex');
      const expected = createHmac('sha256', HANDOFF).update(JSON.stringify([BASE + '/mcp', 'GET', '/v1/strategies?limit=2&offset=0', hash, timestamp])).digest('base64url');
      if (signature !== expected) return new Response(JSON.stringify({ error: 'Invalid synthetic query proof' }), { status: 401 });
      return new Response(JSON.stringify({ data: [{ id: 'aaaaaaaa-1111-4000-8000-000000000001', user_id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Alice example', code: 'private-test-sentinel' }], count: 1 }), { status: 200 });
    }
    if (url.endsWith('/consume')) {
      if (exchanged) return new Response(JSON.stringify({ error: 'already exchanged' }), { status: 409 });
      exchanged = true;
      return new Response(JSON.stringify({ consumed: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { id: 'aaaaaaaa-0000-4000-8000-000000000001', scopes: ['research_mcp_read'], audience: BASE + '/mcp', handoff_hash: handoffHash, exchanged } }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const server = createResearchApp(BASE, LOGIN, HANDOFF).listen(0, '127.0.0.1');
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
    const redirectToLogin = await http(authUrl);
    expect(redirectToLogin.headers.location).toContain(LOGIN);
    const ticket = new URL(String(redirectToLogin.headers.location)).searchParams.get('ticket');
    expect(ticket).toBeTruthy();
    handoffHash = createHash('sha256').update(ticket!).digest('hex');
    expect((await http(authUrl.replace(challenge, ''))).status).toBe(400);
    expect((await http('/oauth/authorize', { ...params, scope: 'trade', ticket, api_key: API_KEY, api_secret: SECRET }, { origin: new URL(LOGIN).origin })).status).toBe(400);
    expect((await http('/oauth/authorize', { ...params, redirect_uri: 'https://other.example.test/', ticket, api_key: API_KEY, api_secret: SECRET }, { origin: new URL(LOGIN).origin })).status).toBe(400);
    expect((await http('/oauth/authorize', { ...params, ticket, api_key: 'cpz_key_broad', api_secret: SECRET }, { origin: new URL(LOGIN).origin })).status).toBe(403);
    expect((await http('/oauth/authorize', { ...params, ticket: ticket + 'x', api_key: API_KEY, api_secret: SECRET }, { origin: new URL(LOGIN).origin })).status).toBe(400);
    const consent = await http('/oauth/authorize', { ...params, ticket, api_key: API_KEY, api_secret: SECRET }, { origin: new URL(LOGIN).origin });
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
    const reqHeaders = { authorization: 'Bearer ' + token.body.access_token, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
    const read = await http('/mcp', { ...call, params: { name: 'list_strategies', arguments: { limit: 2, offset: 0 } } }, reqHeaders);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).toContain('Alice example');
    expect(JSON.stringify(read.body)).not.toContain('private-test-sentinel');
    limited = true;
    const refusal = await http('/mcp', call, reqHeaders);
    expect(refusal.status).toBe(429);
    expect(refusal.headers['retry-after']).toBe('60');
    const refresh = await http('/oauth/token', { grant_type: 'refresh_token', client_id: params.client_id, refresh_token: token.body.refresh_token });
    expect(refresh.status).toBe(429);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
