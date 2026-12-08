# Review guide

For anyone reviewing a change here, human or automated. Commands and invariants are in
ENGINEERING.md.

## What this code does

A public, stateless MCP server. It turns MCP requests into CPZ REST API calls (the cpz gateway
for overlays) made with the caller's own key, and runs the OAuth flow that seals that key
into tokens. Trust boundaries:

- Inbound is the open internet. Credentials arrive as `X-CPZ-Key`/`X-CPZ-Secret` headers or a
  sealed bearer token (`extractCredentials` in `src/tools.ts`, `src/oauth.ts`).
- `/simons/stream` and `/simons/chat` (`src/index.ts`, CORS `*`) unseal the caller's token and
  forward the raw key and secret to `SIMONS_UPSTREAM_URL`, a credential path: never log them,
  and never let request input choose the upstream (default: the gateway's Simons route).
- Tool arguments come from a model and are untrusted; zod validates them before any upstream call.
- The REST API decides every permission. This server only shapes what is advertised.
- The repository is public.

## What matters most, highest first

1. Order and money safety. `place_order`, `execute_strategy` and every other write: no
   automatic retry of a non-GET, and a timeout or 5xx on a write surfaces as
   `operation_outcome: unknown` with reconcile guidance (`src/api-client.ts`).
2. Credentials and tokens, including the Simons proxy. Nothing secret in logs, errors, Sentry
   events or URLs; tokens stay AES-256-GCM sealed; PKCE S256 on both authorize handlers;
   `redirect_uri` checked before a consent page or code; a rejected key gets `invalid_token`
   or `invalid_grant`.
3. Approval visibility. Each write is advertised under its own name with true `readOnlyHint`
   and `destructiveHint`. `call_tool` never dispatches a non-read-only tool, and
   `/mcp/research` never registers `place_order` or `execute_strategy`.
4. Tenant isolation. One fresh server per request from that request's credential, no
   module-level user data, `tools/list` cache scope `private`, scope cache keyed by a digest.
5. Data honesty. An upstream failure is an error, never an empty list or a zero; unknown
   scopes mean the full catalogue, not none; minor-unit amounts stay strings.
6. Public API compatibility. Tool names, arguments and result envelopes are used by connected
   clients and the platform's docs. Renames and removals break them; `tool-catalog.json` and
   the README move with the code.
7. Public repo hygiene. No secrets, internal hostnames, customer or partner names, private
   repository names, local paths or personal emails.

## Settled decisions (do not re-litigate)

- Stateless: no sessions, no `Mcp-Session-Id`; OAuth codes and tokens are sealed, not stored.
  A refresh token cannot be revoked on its own; revoking the API key is the revocation path.
- Proxy to the REST API with the user's key; no direct database access, no service-role key.
- Scope filtering is discovery only; enforcement belongs to the REST API.
- One tool definition, three endpoints: `/mcp`, `/mcp/compact`, `/mcp/research`.
- Only GETs retry, within one budget and never sooner than `Retry-After`.
- `place_order` exposes `time_in_force: "day"` only.

## What not to flag

- Formatting, import order or quote style: no formatter or linter is configured.
- Speculative refactors, new abstractions, or "consider adding" without a concrete failure.
- Generated files: `src/brand-assets.ts` (from `assets/cpzai-mark.svg` via `npm run build:brand`),
  `tool-catalog.json` (`npm run export:catalog`), `package-lock.json`. Review the source instead.
- Red GitHub CI: Actions is billing-locked for the organization and no workflow starts.
- Long explanatory comments: they are the house style.

## Severity

- Critical: can place, duplicate or misreport an order; leaks a credential or token; lets one
  caller see another's data; makes a write callable without its own name; weakens PKCE or
  `redirect_uri` checks.
- High: an upstream failure shown as success or as empty data; a breaking change to a public
  tool, argument or envelope; docs or catalog drift that fails the tests.
- Medium: wrong retry or timeout behaviour on reads, a misleading tool description, a changed
  path with no test.
- Low: naming, comments, wording.

No test imports `src/index.ts`, so its route handlers (authorize, token, the MCP 401 challenge,
`/simons/*`) have no direct tests; a change there needs one.

## Evidence

Do not claim a build, typecheck or test failure unless you ran the command (`npm run check`,
`npm run typecheck`, `npx vitest run <file>`) and quote its output. Cite a file and line for
every finding.
