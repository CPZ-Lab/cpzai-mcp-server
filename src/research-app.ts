import express from 'express';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createResearchServer } from './research-server.js';
import { createResearchApi } from './research-api.js';
import { createAuthCode, exchangeCode, getOAuthMetadata, getProtectedResourceMetadata, isRedirectUriRegistered, registerClient, resolveAccessToken, refreshAccessToken, refreshCredentials } from './oauth.js';

const verifier = /^[A-Za-z0-9._~-]{43,128}$/;
const challenge = /^[A-Za-z0-9_-]{43}$/;
const validRedirect = (raw: unknown): raw is string => {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  try {
    const url = new URL(raw);
    return !url.username && !url.password && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  } catch { return false; }
};

export function createResearchApp(base: string, login: string, handoffSecret: string) {
  const app = express();
  const resource = base + '/mcp';
  if (handoffSecret.length < 32) throw new Error('Dedicated handoff secret required');
  const researchApi = createResearchApi(resource, handoffSecret);
  const hash = (ticket: string) => createHash('sha256').update(ticket).digest('hex');
  function signHandoff(params: Record<string, unknown>) {
    const payload = Buffer.from(JSON.stringify({ ...params, aud: resource, nonce: randomUUID(), exp: Date.now() + 5 * 60_000 })).toString('base64url');
    return payload + '.' + createHmac('sha256', handoffSecret).update(payload).digest('base64url');
  }
  function checkHandoff(ticket: unknown, params: Record<string, unknown>): ticket is string {
    if (typeof ticket !== 'string' || ticket.length > 8192) return false;
    try {
      const [payload, raw, extra] = ticket.split('.');
      if (!payload || !raw || extra !== undefined) return false;
      const expected = createHmac('sha256', handoffSecret).update(payload).digest();
      const actual = Buffer.from(raw, 'base64url');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return parsed.aud === resource && parsed.exp > Date.now() && Object.entries(params).every(([key, value]) => parsed[key] === value);
    } catch { return false; }
  }
  const metadata = base + '/.well-known/oauth-protected-resource';
  app.use(express.json({ limit: '128kb' }));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer')
      .set('Access-Control-Allow-Origin', '*').set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name')
      .set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS').set('Access-Control-Expose-Headers', 'WWW-Authenticate');
    next();
  });
  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'cpzai-research-risk' }));
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({ ...getOAuthMetadata(), scopes_supported: ['read'], token_endpoint_auth_methods_supported: ['none'] }));
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) =>
    res.json({ ...getProtectedResourceMetadata(), resource, resource_name: 'CPZAI Research & Risk', scopes_supported: ['read'] }));
  app.get('/.well-known/openai-apps-challenge', (_req, res) => {
    const token = process.env.RESEARCH_OPENAI_DOMAIN_CHALLENGE;
    if (!token) { res.sendStatus(404); return; }
    res.type('text/plain').send(token);
  });
  app.options(['/oauth/register', '/oauth/token', '/mcp'], (_req, res) => res.sendStatus(204));
  app.post('/oauth/register', (req, res) => {
    const { redirect_uris, token_endpoint_auth_method } = req.body;
    if (!Array.isArray(redirect_uris) || !redirect_uris.length || redirect_uris.length > 10 ||
        !redirect_uris.every(validRedirect) || (token_endpoint_auth_method && token_endpoint_auth_method !== 'none')) {
      res.status(400).json({ error: 'invalid_client_metadata' }); return;
    }
    const client = registerClient({ ...req.body, token_endpoint_auth_method: 'none' });
    delete client.client_secret;
    res.status(201).json(client);
  });
  // The trusted CPZAI login page must mint an account-bound credential and
  // form-POST it directly to this authorization endpoint. No user-pasted keys.
  // This dedicated login integration must be deployed and verified separately.
  function authParams(data: Record<string, unknown>) {
    const { client_id, redirect_uri, code_challenge, code_challenge_method, state } = data;
    if (typeof client_id !== 'string' || !validRedirect(redirect_uri) ||
        !isRedirectUriRegistered(client_id, redirect_uri) || typeof code_challenge !== 'string' ||
        !challenge.test(code_challenge) || code_challenge_method !== 'S256' ||
        (data.resource !== undefined && data.resource !== resource) ||
        (data.scope !== undefined && data.scope !== 'read') ||
        (state !== undefined && typeof state !== 'string')) return null;
    return { client_id, redirect_uri, code_challenge, code_challenge_method, ...(typeof state === 'string' ? { state } : {}), resource, scope: 'read' };
  }
  app.get('/oauth/authorize', (req, res) => {
    const params = authParams(req.query);
    if (!params || req.query.response_type !== 'code') { res.status(400).json({ error: 'invalid_request' }); return; }
    const dest = new URL(login);
    for (const [key, value] of Object.entries(params)) dest.searchParams.set(key, value);
    dest.searchParams.set('ticket', signHandoff(params));
    res.redirect(302, dest.toString());
  });
  type ResearchAccount = { userId: string; scopes: Set<string>; handoffHash: string; exchanged: boolean };
  async function verifiedAccount(apiKey: string, apiSecret: string): Promise<{ account: ResearchAccount | null; status: number }> {
    if (!/^research_key_[0-9a-f-]{36}$/i.test(apiKey) || !/^[0-9a-f]{64}$/.test(apiSecret)) return { account: null, status: 401 };
    const result = await researchApi({ method: 'GET', path: '/me', apiKey, apiSecret, timeoutMs: 3000 });
    const identity = (result.data as { data?: { id?: unknown; scopes?: unknown; audience?: unknown; handoff_hash?: unknown; exchanged?: unknown } } | null)?.data;
    const raw = identity?.scopes;
    const id = z.string().uuid().safeParse(identity?.id);
    const account = result.ok && id.success && Array.isArray(raw) && raw.length === 1 && raw[0] === 'research_mcp_read' && identity?.audience === resource && typeof identity.exchanged === 'boolean' && typeof identity?.handoff_hash === 'string' && /^[0-9a-f]{64}$/.test(identity.handoff_hash) ? { userId: id.data, scopes: new Set<string>(raw), handoffHash: identity.handoff_hash, exchanged: identity.exchanged } : null;
    return { account, status: account ? 200 : result.ok ? 401 : result.status };
  }
  function rateLimited(res: express.Response) {
    res.set('Retry-After', '60').status(429).json({ error: 'temporarily_unavailable', error_description: 'Research request limit reached. Retry after one minute.' });
  }
  app.post('/oauth/authorize', async (req, res) => {
    const params = authParams(req.body);
    const { api_key, api_secret, ticket } = req.body;
    // The browser's form source must be the configured CPZAI login origin.
    if (!params || !checkHandoff(ticket, params) || req.get('origin') !== new URL(login).origin || typeof api_key !== 'string' || typeof api_secret !== 'string') {
      res.status(400).json({ error: 'invalid_request' }); return;
    }
    const verified = await verifiedAccount(api_key, api_secret);
    if (verified.status === 429) { rateLimited(res); return; }
    const account = verified.account;
    if (!account || account.exchanged || account.handoffHash !== hash(ticket)) { res.status(403).json({ error: 'access_denied' }); return; }
    const url = new URL(params.redirect_uri);
    url.searchParams.set('code', createAuthCode(params.client_id, api_key, api_secret, params.redirect_uri, params.code_challenge, 'S256'));
    if (params.state) url.searchParams.set('state', params.state);
    res.redirect(302, url.toString());
  });
  app.post('/oauth/token', async (req, res) => {
    const b = req.body;
    if (typeof b.client_id !== 'string' || (b.resource !== undefined && b.resource !== resource) ||
        (b.scope !== undefined && b.scope !== 'read')) { res.status(400).json({ error: 'invalid_request' }); return; }
    let token = null;
    if (b.grant_type === 'authorization_code' && typeof b.code === 'string' && validRedirect(b.redirect_uri) &&
        typeof b.code_verifier === 'string' && verifier.test(b.code_verifier)) {
      token = exchangeCode(b.code, b.client_id, b.redirect_uri, b.code_verifier);
    } else if (b.grant_type === 'refresh_token' && typeof b.refresh_token === 'string') {
      const credentials = refreshCredentials(b.refresh_token);
      const verified = credentials && await verifiedAccount(credentials.apiKey, credentials.apiSecret);
      if (verified && verified.status === 429) { rateLimited(res); return; }
      if (verified && verified.account?.exchanged) token = refreshAccessToken(b.refresh_token, b.client_id);
    }
    if (!token) { res.status(400).json({ error: 'invalid_grant' }); return; }
    const credentials = resolveAccessToken(token.access_token);
    const verified = credentials && await verifiedAccount(credentials.apiKey, credentials.apiSecret);
    if (verified && verified.status === 429) { rateLimited(res); return; }
    const account = verified && verified.account;
    if (!credentials || !account) { res.status(400).json({ error: 'invalid_grant' }); return; }
    if (b.grant_type === 'authorization_code') {
      // One atomic exchange across all MCP processes. A code replay on a
      // different process can pass stateless PKCE but cannot consume the grant.
      const consumed = !account.exchanged && await researchApi({ method: 'POST', path: '/consume', ...credentials, timeoutMs: 3000 });
      if (consumed && consumed.status === 429) { rateLimited(res); return; }
      if (!consumed || !consumed.ok || (consumed.data as { consumed?: unknown })?.consumed !== true) {
        res.status(400).json({ error: 'invalid_grant' }); return;
      }
    } else if (!account.exchanged) { res.status(400).json({ error: 'invalid_grant' }); return; }
    res.json({ ...token, scope: 'read' });
  });
  app.post('/mcp', async (req, res, next) => {
    const auth = req.get('authorization');
    const creds = auth?.startsWith('Bearer ') ? resolveAccessToken(auth.slice(7)) : null;
    const messages = Array.isArray(req.body) ? req.body : [req.body];
    const discovery = messages.every(msg => ['initialize', 'notifications/initialized', 'tools/list', 'server/discover', 'ping'].includes(msg?.method));
    if ((!creds && (auth || !discovery)) || req.get('x-cpz-key') || req.get('x-cpz-secret')) {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${metadata}", scope="read"`).status(401).json({ error: 'unauthorized' }); return;
    }
    const verified = creds ? await verifiedAccount(creds.apiKey, creds.apiSecret) : null;
    if (verified?.status === 429) { rateLimited(res); return; }
    const account = verified?.account ?? null;
    if (creds && !account?.exchanged) { res.set('WWW-Authenticate', `Bearer resource_metadata="${metadata}", error="invalid_token"`).status(401).json({ error: 'invalid_token' }); return; }
    const handler = createMcpHandler(() => createResearchServer(creds && account ? { ...creds, userId: account.userId } : null, account?.scopes ?? null, researchApi), { legacy: 'stateless' });
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string' && key !== 'content-length') headers.set(key, value);
      const response = await handler.fetch(new Request(resource, { method: 'POST', headers, body: JSON.stringify(req.body) }));
      res.status(response.status);
      response.headers.forEach((value, key) => res.set(key, value));
      res.send(Buffer.from(await response.arrayBuffer()));
    } catch (error) { next(error); } finally { await handler.close?.(); }
  });
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  return app;
}
