# Engineering guide

The single source of engineering rules for this repository, for people and coding agents alike.
This repository is PUBLIC: code, docs, commit messages and PR text are world-readable.

## What this is

The CPZAI MCP server: TypeScript (ESM, `strict`) on Express, the MCP server SDK v2 and zod 4.
It turns MCP requests into calls to the CPZ REST API (the overlay tools use the cpz gateway)
with the caller's own key, and runs the OAuth sign-in that seals that key into tokens. The
`/simons/stream` and `/simons/chat` routes (`src/index.ts`) forward that same key and secret
to `SIMONS_UPSTREAM_URL` (environment only; default: the gateway's Simons route). It holds no
service-role key and stores no user data. One tool definition feeds three endpoints: `/mcp`
(every tool), `/mcp/compact` (writes and a few reads; the rest through `search_tools` and
`call_tool`) and `/mcp/research` (no `place_order` or `execute_strategy`).

- Default branch: `main`. Start from `git fetch` and a new branch off `origin/main`.
- Merging to `main` runs `.github/workflows/ci.yml`: `npm ci`, `tsc --noEmit`, `npm test`,
  then a Docker build. No workflow in this repository deploys.
- GitHub Actions is currently billing-locked for the organization, so every workflow fails
  to start and CI does not run. Local checks (`npm run check`) are the gate.
- The hosted image is defined here (`Dockerfile`, `buildspec.yml`), but its build is started
  and released outside this repository (owner only). Treat a merge to `main` as something that
  can ship, and confirm what is live with a client's `tools/list`, not from the README.

## Setup

CI and the Docker image use Node 20 (there is no `engines` field or `.nvmrc`). The check
commands below were last run on Node 22.22 with npm 10.9.

```bash
npm ci
npm run check
```

Tests need no environment variables and make no external network calls: suites that reach
`fetch` stub it, and `tests/brand.test.ts` uses a loopback server. `npm run check` still points `CPZ_API_BASE_URL` and `CPZ_GATEWAY_BASE_URL`
at `example.test` hosts, so a test that forgets its stub fails instead of reaching the real API.
The `MCP_TOKEN_SECRET not set` warning in test output is expected. To run the server itself,
use the variables in the README's Local development table, and read Dangerous commands first.

## Check

| What | Command |
|---|---|
| Every local gate, before each push | `npm run check` |
| Typecheck | `npm run typecheck` (`tsc --noEmit`) |
| All tests | `npm test` |
| One test file | `npx vitest run tests/oauth.test.ts` |
| One test by name | `npx vitest run tests/oauth.test.ts -t "completes the full code flow"` |
| Refresh the tool catalog | `npm run export:catalog` (rewrites `tool-catalog.json`; also export it to the platform, below) |
| Lint, format | None configured (no ESLint, Prettier or Biome). Follow the surrounding style. |

`npm run check` runs the typecheck, then the vitest suite; it takes under 10 seconds here.
The typecheck covers `src/` only (`tsconfig.json` includes nothing else); vitest and tsx
transpile `tests/` and `scripts/` without type checking.

Docs are tested against the code. `tests/tool-catalog.test.ts` fails when `tool-catalog.json`
differs from `tools/list` (rerun `npm run export:catalog` after changing a tool's name, title,
description or annotations) or when a tool name is missing from the README. Then export it to
the platform, whose docs test checks the public tool table (README, Scope and contributing):
`npm run export:catalog -- --output "${PLATFORM_CHECKOUT:?set it to the platform checkout}/src/lib/mcp-tool-catalog.json"`.
`tests/directory-listing.test.ts` checks the listing sheet in `docs/` against the server.

## Invariants

- Every upstream call carries the caller's own credential, from the `X-CPZ-Key` and
  `X-CPZ-Secret` headers or an unsealed OAuth token. Never add a shared or service-role path.
  The REST API alone decides what a key may touch.
- Never log or echo credentials, tokens, query strings or request payloads. Money-path
  failures log request id, method, resource, statuses, error code and attempt only
  (`src/api-client.ts`).
- OAuth state is sealed with AES-256-GCM under a key derived from `MCP_TOKEN_SECRET`. PKCE
  S256 is mandatory on both authorize handlers, and an unregistered `redirect_uri` is refused
  before any consent page or code. The plaintext `cpz_key_` bearer stays off unless
  `ALLOW_LEGACY_BEARER=true`.
- Writes are never retried. A timeout, 5xx or unreadable reply on a write is reported as
  `operation_outcome: unknown` with reconcile guidance, never as success or a clean failure.
  Only GETs retry, inside one time budget and never sooner than `Retry-After`.
- Every tool states `title`, `readOnlyHint` and `destructiveHint`, and they must be true.
  `call_tool` dispatches read-only tools only, so a write marked read-only becomes callable
  without the user seeing its name. `/mcp/research` never registers `ORDER_TOOLS`.
- Scope filtering is discovery, not enforcement. Unknown scopes (lookup failed, older API)
  advertise the full catalogue; never read unknown as none. The `tools/list` cache hint stays
  `private`, because the list differs per credential.
- One fresh MCP server per request, built from that request's credential. No module-level
  state may hold user data across credentials; the scope cache is keyed by a digest.
- An upstream failure is an error, never an empty page or a zero. Middle-office minor-unit
  amounts stay exact strings; do not convert them to JavaScript numbers.
- Tool names, arguments and result envelopes (`{data, count}`, `{data}`, `{message}`) are a
  public API. Keep schemas, tests, README, `tool-catalog.json` and CPZAI's public agent
  integration docs in sync. Do not advertise internal Simons tools, or capabilities without an
  implemented and tested public route.
- Public repository: no secrets, internal hostnames, customer or partner names, private
  repository names, local paths or personal emails in anything committed.

## Dangerous commands (owner only)

- Pushing a `v*.*.*` tag, or dispatching `publish-mcp-registry.yml`: publishes `server.json`
  to the public MCP Registry. Owner only.
- `npm publish`: `package.json` is not `private`, so it would try to publish `@cpzai/mcp-server`
  to the npm registry. Owner only.
- Building or releasing the hosted image (`Dockerfile`, `buildspec.yml`), or changing hosted
  secrets. Rotating `MCP_TOKEN_SECRET` signs every user out. Owner only.
- Calling tools through a running server (`npm run dev`, `npm start`, `docker run`) with a
  real CPZ key: the default `CPZ_API_BASE_URL` is the production API, `place_order` on a live
  account trades real money, and the other writes change real accounts. Owner only, paper keys.
- Dispatching `sentry-auto-fix.yml` (or the Sentry `repository_dispatch` that triggers it):
  runs a third-party coding agent on a paid key, force-pushes `fix/sentry-<id>` and opens a
  PR. Owner only.

## Where to read next

| Doc | Read it for |
|---|---|
| `README.md` | Tool catalog, endpoints, environment variables, local run, Docker |
| `REVIEW.md` | What a reviewer checks here, and severity |
| `src/api-client.ts` | Timeouts, GET retries, unknown write outcomes |
| `src/server.ts`, `src/tool-registry.ts`, `src/tool-search.ts` | One definition, three endpoints |
| `src/scopes.ts` | Tool to scope map, mirroring the REST API's resource scopes |
| `src/oauth.ts`, `src/index.ts` | Sealed tokens, PKCE, HTTP routes |
| `docs/` | Connector directory listing sheet (tested) |

## Local hooks

Install once per clone: `prek install --allow-missing-config -t pre-commit -t pre-push`.
Pre-commit runs conflict-marker, large-file (2 MB) and private-key checks plus `gitleaks` on
staged changes; pre-push runs the large-file check and `npm run check`. Run them by hand with
`prek run --all-files` and `prek run --all-files --stage pre-push`.

Commit messages follow Conventional Commits, as most of `git log` does (`feat(mcp): ...`,
`fix(oauth): ...`), with no AI attribution or tool co-author trailers. `.kata.toml` binds
this repository to the kata project `cpzai-mcp-server` for local work tracking; per-machine
overrides go in the ignored `.kata.local.toml`.
