import * as Sentry from '@sentry/node';
import express from 'express';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { extractCredentials } from './tools.js';
import { createMcpServer } from './server.js';
import { checkCredential } from './scopes.js';
import {
  getOAuthMetadata,
  getProtectedResourceMetadata,
  registerClient,
  createAuthCode,
  exchangeCode,
  refreshAccessToken,
  refreshCredentials,
  isRedirectUriRegistered,
} from './oauth.js';
import { renderConsentPage } from './consent-page.js';
import { renderPrivacyPolicy } from './privacy-page.js';
import { callRestApi } from './api-client.js';
import { registerBrandRoutes, SERVER_VERSION } from './brand.js';

const PORT = parseInt(process.env.PORT || '3001', 10);

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'production',
    release: process.env.SENTRY_RELEASE || `cpzai-mcp-server@${SERVER_VERSION}`,
    tracesSampleRate: 0.2,
    profilesSampleRate: 0.1,
  });
}

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

function cors(_req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CPZ-Key, X-CPZ-Secret, X-Request-Id, MCP-Protocol-Version, MCP-Session-Id, Mcp-Method, Mcp-Name');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Session-Id, X-Request-Id');
  next();
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'cpzai-mcp-server', version: SERVER_VERSION, timestamp: new Date().toISOString() });
});

// The connector's public face: root page, documentation and the icon paths a
// client or favicon crawler probes when it draws this server in its UI.
registerBrandRoutes(app);

// Domain ownership proof for the MCP Registry (registry.modelcontextprotocol.io).
// The registry fetches this file and verifies a signed timestamp against the
// public key, which is what authorises publishing under the com.cpz-lab.mcp
// namespace. Public key only — the private half never leaves our secret store.
const MCP_REGISTRY_AUTH_KEY =
  process.env.MCP_REGISTRY_AUTH_KEY || 'v=MCPv1; k=ed25519; p=TZUiqu6b12nVGzjiRF+10lYCvBikZ5MQSVUW+GOFQZ8=';
app.get('/.well-known/mcp-registry-auth', cors, (_req, res) => {
  res.type('text/plain').send(MCP_REGISTRY_AUTH_KEY);
});

// ── OAuth 2.0 ───────────────────────────────────────────────────

app.get('/.well-known/oauth-authorization-server', cors, (_req, res) => {
  res.json(getOAuthMetadata());
});

// RFC 9728 — MCP clients resolve this (root and /mcp path-suffix variants)
// from the WWW-Authenticate challenge to find the authorization server.
app.get(
  ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
  cors,
  (_req, res) => {
    res.json(getProtectedResourceMetadata());
  },
);
// The order-free endpoint is its own protected resource: its metadata names
// /mcp/research, because a client checks that the metadata names the URL it
// connected to.
app.get('/.well-known/oauth-protected-resource/mcp/research', cors, (_req, res) => {
  res.json(getProtectedResourceMetadata('/mcp/research'));
});

app.options('/oauth/register', cors, (_req, res) => res.sendStatus(204));
app.post('/oauth/register', cors, (req, res) => {
  const client = registerClient(req.body as Record<string, unknown>);
  res.status(201).json(client);
});

app.get('/oauth/authorize', (_req, res) => {
  const q = _req.query as Record<string, string>;
  if (!q.client_id || !q.redirect_uri) {
    res.status(400).send('Missing client_id or redirect_uri');
    return;
  }
  // Never render the consent page (or build a Cancel link) for a redirect_uri
  // that isn't registered to this client — that would let an attacker point the
  // auth code / Cancel navigation at their own origin from a trusted domain.
  if (!isRedirectUriRegistered(q.client_id, q.redirect_uri)) {
    res.status(400).send('Invalid client_id or unregistered redirect_uri.');
    return;
  }
  // PKCE is MANDATORY (OAuth 2.1 / MCP auth spec), and our AS metadata
  // advertises code_challenge_methods_supported: ['S256']. Reject a missing
  // challenge here rather than rendering a consent page whose code can only be
  // redeemed with the DCR-issued client_secret — a public client (every MCP
  // client is one) would otherwise complete a sign-in for a code that carries
  // no interception protection.
  if (!q.code_challenge) {
    res.status(400).send('PKCE required (code_challenge with code_challenge_method=S256).');
    return;
  }
  if (q.code_challenge_method !== 'S256') {
    res.status(400).send('Unsupported code_challenge_method (S256 required).');
    return;
  }
  res.type('html').send(renderConsentPage({
    clientId: q.client_id,
    redirectUri: q.redirect_uri,
    state: q.state,
    codeChallenge: q.code_challenge,
    codeChallengeMethod: q.code_challenge_method,
    resource: q.resource,
  }));
});

app.post('/oauth/authorize', async (req, res) => {
  const { client_id, redirect_uri, state, code_challenge, code_challenge_method, resource, api_key, api_secret } = req.body;

  // Reject an unregistered redirect_uri BEFORE minting a code or redirecting.
  if (client_id && redirect_uri && !isRedirectUriRegistered(client_id, redirect_uri)) {
    res.status(400).send('Invalid client_id or unregistered redirect_uri.');
    return;
  }
  // Same mandatory-PKCE rule as the GET handler: a form POST is the second
  // half of the same flow and must not be a way around it.
  if (!code_challenge) {
    res.status(400).send('PKCE required (code_challenge with code_challenge_method=S256).');
    return;
  }
  if (code_challenge_method !== 'S256') {
    res.status(400).send('Unsupported code_challenge_method (S256 required).');
    return;
  }

  if (!client_id || !redirect_uri || !api_key || !api_secret) {
    res.type('html').send(renderConsentPage({
      clientId: client_id || '',
      redirectUri: redirect_uri || '',
      state,
      codeChallenge: code_challenge,
      codeChallengeMethod: code_challenge_method,
      resource,
      error: 'Please provide both your API key and secret.',
    }));
    return;
  }

  const verify = await callRestApi({ method: 'GET', path: '/me', apiKey: api_key, apiSecret: api_secret });
  if (!verify.ok) {
    res.type('html').send(renderConsentPage({
      clientId: client_id,
      redirectUri: redirect_uri,
      state,
      codeChallenge: code_challenge,
      codeChallengeMethod: code_challenge_method,
      resource,
      // Only 401/403 actually mean "bad key". Reporting every upstream failure
      // as a credential problem sent users hunting for a key that was fine
      // while the real fault (a 404 from a misconfigured API base URL) stayed
      // invisible. Say what actually happened.
      error:
        verify.status === 401 || verify.status === 403
          ? 'Invalid API credentials. Check your key and secret at ai.cpz-lab.com/settings.'
          : `Could not verify your account with the CPZ API (status ${verify.status}). This is a problem on our side, not with your credentials. Please try again, or contact support if it persists.`,
    }));
    if (verify.status !== 401 && verify.status !== 403) {
      console.error('[oauth] credential verification failed upstream', {
        status: verify.status,
        data: verify.data,
      });
    }
    return;
  }

  const code = createAuthCode(client_id, api_key, api_secret, redirect_uri, code_challenge, code_challenge_method);
  const url = new URL(redirect_uri);
  url.searchParams.set('code', code);
  if (state) url.searchParams.set('state', state);
  res.redirect(302, url.toString());
});

app.options('/oauth/token', cors, (_req, res) => res.sendStatus(204));
app.post('/oauth/token', cors, async (req, res) => {
  const { grant_type, code, client_id, redirect_uri, code_verifier, client_secret } = req.body;
  // Support HTTP Basic client auth (client_secret_basic) in addition to _post.
  let basicSecret: string | undefined;
  let basicId: string | undefined;
  const authz = req.headers['authorization'];
  if (typeof authz === 'string' && authz.startsWith('Basic ')) {
    const decoded = Buffer.from(authz.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx > 0) {
      basicId = decoded.slice(0, idx);
      basicSecret = decoded.slice(idx + 1);
    }
  }

  if (grant_type === 'refresh_token') {
    const presentedRefresh = req.body.refresh_token;
    if (typeof presentedRefresh !== 'string' || !presentedRefresh) {
      res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token is required' });
      return;
    }
    const refreshed = refreshAccessToken(
      presentedRefresh,
      client_id || basicId,
      client_secret || basicSecret,
    );
    if (!refreshed) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    // A refresh token outlives the key it carries: the key can be revoked in
    // Settings, or replaced by a later sign-in. Refreshing it anyway hands the
    // client a token that fails on every call while it shows as connected.
    // invalid_grant is what makes a client start a fresh sign-in.
    const sealed = refreshCredentials(presentedRefresh);
    const check = sealed ? await checkCredential(sealed.apiKey, sealed.apiSecret) : { status: 'unknown' as const };
    if (check.status === 'rejected') {
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'The CPZAI key behind this sign-in was revoked or replaced. Sign in again.',
      });
      return;
    }
    res.json(refreshed);
    return;
  }

  if (grant_type !== 'authorization_code') {
    res.status(400).json({ error: 'unsupported_grant_type' });
    return;
  }

  const token = exchangeCode(
    code,
    client_id || basicId,
    redirect_uri,
    code_verifier,
    client_secret || basicSecret,
  );
  if (!token) {
    res.status(400).json({ error: 'invalid_grant' });
    return;
  }

  res.json(token);
});

// ── Privacy Policy ──────────────────────────────────────────────

app.get('/privacy', (_req, res) => {
  res.type('html').send(renderPrivacyPolicy());
});

// ── Simons chat proxy ───────────────────────────────────────────
//
// The Simons gateway authenticates with X-CPZ-Key/X-CPZ-Secret headers and has
// no bearer branch, so a client holding one of our sealed OAuth tokens cannot
// chat at all. That left browser sign-in covering the platform tools but not
// the feature people actually come for.
//
// This server is the only place that can unseal those tokens, and it already
// proxies every tool call with the unsealed credentials. Streaming chat is the
// same shape, so it belongs here too. The alternatives were worse: sharing
// MCP_TOKEN_SECRET with the gateway would widen the blast radius of the one
// key that protects every token, and an introspection endpoint would add a
// round trip to the start of every streamed response.
//
// Credentials are unsealed per request and never logged.

const SIMONS_UPSTREAM =
  process.env.SIMONS_UPSTREAM_URL || 'https://api-ai.cpz-lab.com/cpz/simons';

app.options('/simons/*', cors, (_req, res) => res.sendStatus(204));

app.post(['/simons/stream', '/simons/chat'], cors, async (req, res) => {
  const creds = extractCredentials(req);
  if (!creds.apiKey || !creds.apiSecret) {
    res
      .status(401)
      .set('WWW-Authenticate', `Bearer resource_metadata="${process.env.MCP_BASE_URL || 'https://mcp.cpz-lab.com'}/.well-known/oauth-protected-resource"`)
      .json({ error: 'unauthorized', error_description: 'Sign in first.' });
    return;
  }

  const streaming = req.path.endsWith('/stream');
  const upstream = `${SIMONS_UPSTREAM}/${streaming ? 'stream' : 'chat'}`;

  // Two minutes matches the gateway's own ceiling. Without an explicit abort a
  // hung upstream would hold the connection until the platform kills it.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);

  // Hang-up detection listens on the RESPONSE, not the request.
  //
  // `req` is a readable stream that express.json() has already consumed by the
  // time this handler runs, so it emits 'close' immediately — aborting the
  // fetch before it is even issued. That surfaced as an instant 504
  // "Simons took too long", which reads as an upstream problem and sent me
  // looking at network egress for a bug that was three lines above.
  //
  // `res` emits 'close' only when the client actually goes away, which is the
  // signal we want: stop pulling from upstream rather than streaming into a
  // socket nobody is reading.
  res.on('close', () => controller.abort());

  try {
    const response = await fetch(upstream, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: streaming ? 'text/event-stream' : 'application/json',
        'X-CPZ-Key': creds.apiKey,
        'X-CPZ-Secret': creds.apiSecret,
      },
      body: JSON.stringify(req.body ?? {}),
      signal: controller.signal,
    });

    // Errors must be surfaced with their real status, before any SSE headers
    // are written: once the response is an event stream the status is fixed,
    // and a 402 would reach the client as a stream that simply ends.
    if (!response.ok || !streaming) {
      const text = await response.text();
      clearTimeout(timeout);
      res.status(response.status).type(response.headers.get('Content-Type') || 'application/json').send(text);
      return;
    }

    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const body = response.body;
    if (!body) {
      clearTimeout(timeout);
      res.end();
      return;
    }

    const reader = body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Write through immediately: buffering here would defeat the point of a
      // token stream.
      res.write(decoder.decode(value, { stream: true }));
    }
    res.write(decoder.decode());
    res.end();
  } catch (error) {
    const aborted = (error as Error).name === 'AbortError';
    if (!res.headersSent) {
      res.status(aborted ? 504 : 502).json({
        error: aborted ? 'upstream_timeout' : 'upstream_error',
        error_description: aborted ? 'Simons took too long to respond.' : 'Could not reach Simons.',
      });
    } else {
      res.end();
    }
  } finally {
    clearTimeout(timeout);
  }
});

// ── MCP ─────────────────────────────────────────────────────────

/**
 * Rebuild the web-standard Request the MCP handler expects.
 *
 * The handler reads a web-standard Request, and express.json() has already
 * consumed the raw Node stream by the time this runs, so converting the socket
 * directly would hand it an empty body. Re-serializing the parsed body is the
 * honest fix; content-length is dropped because it described the original bytes.
 */
function toWebRequest(req: express.Request): Request {
  const host = req.get('host') ?? 'localhost';
  const url = new URL(req.originalUrl, `${req.protocol}://${host}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name === 'content-length') continue;
    if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
    else if (typeof value === 'string') headers.set(name, value);
  }
  return new Request(url, { method: req.method, headers, body: JSON.stringify(req.body ?? {}) });
}

/** Stream a web Response back through Express, without buffering the stream. */
async function pipeWebResponse(response: Response, res: express.Response): Promise<void> {
  res.status(response.status);
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  // A client that hangs up mid-stream should stop the pump, not keep writing
  // into a dead socket.
  let closed = false;
  res.on('close', () => { closed = true; void reader.cancel().catch(() => {}); });
  for (;;) {
    const { done, value } = await reader.read();
    if (done || closed) break;
    res.write(Buffer.from(value));
  }
  res.end();
}

/** True when this JSON-RPC body (single or batched) asks for the tool list. */
function requestsToolList(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(message => (message as { method?: unknown } | null)?.method === 'tools/list');
}

/**
 * The three MCP endpoints. /mcp advertises every tool; /mcp/compact hands most
 * reads to search_tools/call_tool; /mcp/research is /mcp without the tools
 * that send orders (ORDER_TOOLS), and is the address the Claude connector
 * directory lists.
 */
const MCP_PATHS = ['/mcp', '/mcp/compact', '/mcp/research'];

function endpointFor(path: string) {
  return {
    mode: path === '/mcp/compact' ? 'compact' as const : 'full' as const,
    orders: path !== '/mcp/research',
    resourceMetadata: path === '/mcp/research'
      ? '/.well-known/oauth-protected-resource/mcp/research'
      : '/.well-known/oauth-protected-resource',
  };
}

app.options(MCP_PATHS, cors, (_req, res) => res.sendStatus(204));

// Two paths, one handler. /mcp/compact advertises a small surface and hands
// the rest to search_tools/call_tool; /mcp advertises everything. The mode is
// the URL rather than a header so that a client's cached tool list can never
// belong to a different surface than the one it is calling.
app.post(MCP_PATHS, cors, async (req, res, next) => {
  const endpoint = endpointFor(req.path);
  // Challenge unauthenticated requests at the HTTP layer (MCP auth spec).
  // Returning 200 with in-band tool errors — the old behavior — meant OAuth-
  // capable clients never learned they should authenticate, so the only way
  // to use the server was pasting API keys into client config.
  const creds = extractCredentials(req);
  if (!creds.apiKey || !creds.apiSecret) {
    res
      .status(401)
      .set(
        'WWW-Authenticate',
        `Bearer realm="CPZAI MCP", resource_metadata="${process.env.MCP_BASE_URL || 'https://mcp.cpz-lab.com'}${endpoint.resourceMetadata}"`,
      )
      .set('Access-Control-Expose-Headers', 'WWW-Authenticate')
      .json({
        error: 'unauthorized',
        error_description:
          'Authenticate via OAuth (authorization server at /.well-known/oauth-authorization-server) or provide X-CPZ-Key/X-CPZ-Secret headers.',
      });
    return;
  }

  // Is the credential still good? A key revoked in Settings, or replaced by a
  // later sign-in, fails every call. Answering those calls with in-band tool
  // errors left clients showing the connection as working; a 401 with
  // error="invalid_token" makes them refresh and then sign in again. The /me
  // lookup is cached per credential (60 s, 30 s once rejected), so a busy
  // client pays at most one round trip a minute. A lookup that merely fails
  // (timeout, 5xx) is not evidence against the key: the request carries on
  // and the REST API decides, as before.
  const requestId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;
  const credential = await checkCredential(creds.apiKey, creds.apiSecret, requestId);
  if (credential.status === 'rejected') {
    const description = 'The CPZAI key behind this sign-in was revoked or replaced. Sign in again.';
    res
      .status(401)
      .set(
        'WWW-Authenticate',
        `Bearer realm="CPZAI MCP", error="invalid_token", error_description="${description}", resource_metadata="${process.env.MCP_BASE_URL || 'https://mcp.cpz-lab.com'}${endpoint.resourceMetadata}"`,
      )
      .set('Access-Control-Expose-Headers', 'WWW-Authenticate')
      .json({ error: 'invalid_token', error_description: description });
    return;
  }

  // Scopes shape discovery only. A tools/call carries its own enforcement
  // downstream, so filtering it here would only turn a clear 403 into a
  // missing tool.
  const held = credential.status === 'valid' ? credential.scopes : null;
  const scopes = requestsToolList(req.body) ? held : null;
  const brief = held?.has('trading_brief') ?? false;

  // `legacy: 'stateless'` is what lets one endpoint answer both eras: a
  // 2026-07-28 client gets the modern path (server/discover, cacheable list
  // results, no handshake), and an initialize-based client on 2025-11-25 or
  // 2025-06-18 is served exactly as before.
  const handler = createMcpHandler(() => createMcpServer(req, { mode: endpoint.mode, scopes, orders: endpoint.orders, brief }), {
    legacy: 'stateless',
    onerror: error => console.error('[mcp] handler error', {
      message: error.message,
      request_id: req.headers['x-request-id'],
      path: req.path,
    }),
  });

  try {
    await pipeWebResponse(await handler.fetch(toWebRequest(req)), res);
  } catch (error) {
    next(error);
  } finally {
    await handler.close?.();
  }
});

app.get(MCP_PATHS, cors, async (_req, res) => {
  res.writeHead(405).end(JSON.stringify({ error: 'Method not allowed. Use POST for Streamable HTTP.' }));
});

app.delete(MCP_PATHS, cors, async (_req, res) => {
  res.writeHead(405).end(JSON.stringify({ error: 'Method not allowed. Sessions are stateless.' }));
});

Sentry.setupExpressErrorHandler(app);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`CPZAI MCP server listening on port ${PORT}`);
});
