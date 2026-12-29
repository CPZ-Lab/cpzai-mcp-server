# CPZAI Research & Risk: isolated directory candidate (not deployed)

This branch creates a dedicated read-only runtime in `src/research-index.ts`.
The incumbent MCP server, registry entry and clients are unchanged. Do not
run the incumbent entrypoint for this service. A separate origin, dedicated
secret, and verified CPZAI account-login route are mandatory. Local protocol and OAuth tests use synthetic accounts. The companion platform candidate also has a disposable PostgreSQL integration harness using the actual edge handler and two independent MCP processes on loopback; Supabase Auth and PostgREST are not live.

## Scope and controls

The only registered tools are `list_strategies`, `get_strategy`,
`get_backtest_results`, `get_backtest_result`, `list_risk_snapshots` and
`get_risk_snapshot`. All six use account-bound GET routes, explicit scope
intersection, strict schemas, per-row user ID verification against the authenticated account, and no service-role credential. Output is projected to approved metadata and numeric metrics, not raw code, configurations, credentials, arbitrary fields or upstream error bodies. Redirects are refused.
The REST API must enforce resource ownership on every request, including guessed
UUIDs; the connector does not authorize cross-tenant access. Anonymous clients
can discover schemas but may not access records. Unknown account scopes fail
closed. Neither raw key headers nor legacy bearer strings are accepted.
There is no arbitrary dispatch, trading, paper trading, broker-account tool,
backtest execution, risk recomputation, write operation or Simons endpoint.
Market quotes/bars and third-party market datasets are excluded until explicit
redistribution rights and account entitlements are verified.

OAuth uses dynamic public-client registration, exact registered callback URI,
S256 PKCE, isolated token encryption key, resource and read-scope checks. The
existing OAuth primitive has a process-local code replay guard; the dedicated edge also atomically consumes each research grant once across MCP instances. Every edge request requires short-lived server proof tied to method, route and exact query, audience and credential hash. Local real-DB cross-process exchange and credential revocation passed; hosted staging verification remains mandatory before horizontally scaling. The dedicated edge reserves a shared per-grant request allowance of 120 requests per fixed minute and propagates a retryable 429 to OAuth/MCP callers. Identity and tool reads both count. Terminal grants are retained for 24 hours after revocation/expiry before bounded SQL cleanup. Underlying grant expiration and revocation invalidate access and refresh tokens. If an initial token exchange fails after a local code is consumed, restart sign-in. The dedicated keyless login integration is implemented as a separate CPZAI candidate branch, not deployed. MCP authorization signs an audience-, client-, redirect-, PKCE- and expiry-bound handoff; CPZAI verifies the signed-in account and eligibility, then issues a separate 24-hour research grant which cannot authenticate to general platform APIs. The isolated MCP validates audience, exact scope and handoff hash. No user-pasted API key mode.

Build with `npm run build`, then run `node dist/research-index.js` only in a
separately configured test environment (not production). Required environment
names: RESEARCH_MCP_BASE_URL, RESEARCH_MCP_LOGIN_URL (dedicated /research-mcp-authorize), RESEARCH_MCP_TOKEN_SECRET and RESEARCH_MCP_HANDOFF_SECRET (distinct, at least 32 characters of cryptographic randomness), RESEARCH_MCP_API_BASE_URL (dedicated /functions/v1/research-mcp-access); optional
RESEARCH_OPENAI_DOMAIN_CHALLENGE. Upstream API base must point at an approved
test environment. Run tests via `npm run check`; never use real API keys in tests. Run the companion platform candidate's disposable PostgreSQL integration test with this candidate checkout for cross-process OAuth and data isolation, using only synthetic credentials. Verify the final deployed auth and reviewer journey independently.

## Directory submission checklist

The files under `openai-research-risk/` are portable draft metadata. The
example.com URL is intentionally nonworking; replace it with a verified
dedicated HTTPS origin only after approval. Do not submit this draft.

- [ ] Dedicated TLS origin, isolated deployment and least-privilege keyless CPZAI
  account login; verify exact OpenAI OAuth callback, DCR/PKCE flow, token
  audience, refresh, revocation, replay and tenant ownership in staging.
- [ ] Verify saved-record output contains no embedded credentials, broker secrets
  or third-party data whose redistribution is not authorized. Confirm actual
  market-data rights before expanding the tool surface.
- [ ] Verify user-level retention, consent, disclosure, account disconnect, and
  account-scoped access with two synthetic tenants. Publish accurate privacy
  policy, terms, support and documentation pages specific to this connector,
  then populate their verified URLs in the draft manifest. Existing trading
  connector privacy and docs do not automatically describe this candidate.
- [ ] Confirm organization ownership/Apps Management Write, developer identity
  verification, IP rights, approved countries and category.
- [ ] Prepare compliant branded listing icons and add asset paths. Host the
  exact portal domain verification challenge at the documented well-known URL.
- [ ] Record a genuine end-to-end video using the actual ChatGPT/Codex connection;
  demonstrate consent, positive saved-record workflow and rejected mutation,
  not a mock UI. Supply reviewer login/password for a fully seeded synthetic
  demo account without inaccessible 2FA or additional sign-up. Never include
  any credentials in the ZIP.
- [ ] Connect, scan tools and resolve all dashboard findings. Verify protected
  tools are identified as OAuth in actual clients; confirm read-only metadata.
- [ ] Add real review test cases, walkthrough URL, publication details and
  release notes; submit only after the owner explicitly approves submission.

Review cases (local automated tests are not substitutes for live reviewer runs):
1. Sign in with a synthetic account and compare two saved backtest runs.
2. Inspect a saved risk snapshot and report its recorded timestamp/limitations.
3. Try to create/update a strategy, place an order in paper or live, compute
   risk, or invoke arbitrary tool names. No dispatch or mutation occurs.
4. Ask for the second tenant's known strategy/risk UUID. No data is returned.
5. Disconnect/revoke the credential and repeat the read. No data is returned.

Official references:
- https://developers.openai.com/plugins/deploy/submission
- https://developers.openai.com/plugins/plugin-guidelines
- https://developers.openai.com/plugins/build/auth
- https://developers.openai.com/plugins/deploy/app-review
