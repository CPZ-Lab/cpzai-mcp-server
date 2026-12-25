# Claude Connectors Directory: listing sheet

The copy and facts for a CPZAI listing in Anthropic's Connectors Directory, in the order the submission portal asks for them (`https://claude.ai/directory/manage`, Submit new, MCP connector). Limits are the portal's: name 100 characters, one-liner 200, description 2,000. `tests/directory-listing.test.ts` checks the limits and that every URL below is one this server serves.

## Connection

- Server URL: `https://mcp.cpz-lab.com/mcp/research`, the order-free endpoint: every tool except `place_order` and `execute_strategy`. The directory's compliance step asks for confirmation that the server does not transfer money or financial assets on a user's behalf, and this endpoint makes that true.
- Transport: stateless Streamable HTTP
- One URL for every user. `https://mcp.cpz-lab.com/mcp` keeps the order tools for anyone who adds it as a custom connector.

## Listing

- **Server name:** CPZAI
- **URL slug:** `cpzai` (permanent once published)
- **One-liner:**

  > Work with your systematic trading book from Claude: strategies, saved backtests, broker accounts, positions, orders and fills, market data and risk, under the permissions you approve.

- **Description:**

  > CPZAI is an operating system for systematic trading: research, backtesting, risk and execution in one place. This connector gives Claude scoped access to your own CPZAI account.
  >
  > Claude can list and read your strategies and their code, inspect saved backtest runs, list broker accounts, positions, orders and fills, pull quotes and historical bars, read and compute risk snapshots, review overlay hedges and read middle-office records. With your permission it can also create and update strategies, configure overlays, sync portfolios, and manage your watchlist, data connections and webhooks. This connector does not place orders or run strategies.
  >
  > You sign in with your CPZAI account. No API key is shown or pasted. Each approval of a connection sends a security notice to your account email, and you can revoke a connection at any time under Settings, API Keys.
  >
  > Every tool states whether it only reads or can change something, so Claude can ask before it acts. The connection lists only the tools its permissions allow. Results are your own account data, returned as structured records with the provider's timestamps and currency units, and a failed or missing value is reported as such, never replaced with a zero. If you switch it on for this connection, Claude can also read your trading brief, a short note you write in CPZAI about your goals and limits.

- **Categories:** finance first, then data and analytics, from whatever the portal offers (one to five).
- **Documentation URL:** `https://mcp.cpz-lab.com/docs`
- **Privacy policy URL:** `https://mcp.cpz-lab.com/privacy`
- **Support contact:** `support@cpz-lab.com`
- **Icon:** `https://mcp.cpz-lab.com/icon-512.png` (vector source `assets/cpzai-mark.svg`)

## Use cases

- **Primary use cases:** portfolio and risk review across connected broker accounts; reading strategies and their saved backtests; pulling quotes and historical bars for analysis.
- **What users need first:** a CPZAI account (`https://ai.cpz-lab.com`). Positions and orders need at least one broker connected in CPZAI. Paper accounts work.
- **Reads, writes or both:** both.

Example prompts:

1. Review my portfolio: list my accounts and positions, then show the latest risk snapshot.
2. List my strategies and show the saved backtest runs for the most recent one.
3. Get daily bars for SPY for the last year and summarise the realised volatility.
4. Show my open orders and the fills from the last 30 days as a table.

## Company

- **Company:** CPZ Capital Ltd
- **Website:** `https://cpz-lab.com`
- **Primary contact:** entered at submission, not kept in this repository.

## Authentication

- **Requirement:** required. Every tool reads or changes one user's account.
- **Method:** OAuth 2.0 authorization code with PKCE (S256 only), dynamic client registration ("Register automatically"). Discovery at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`. Unauthenticated calls get a 401 with a `WWW-Authenticate` resource metadata challenge.
- **Tokens:** access tokens last 12 hours; refresh tokens last 30 days and rotate on use.
- **Callback:** `https://claude.ai/api/mcp/auth_callback`, registered by the client at registration time. Loopback redirects are accepted for Claude Code.

## Data handling

- The server calls CPZAI's own first-party REST API and nothing else on the user's behalf.
- One answer holds text the customer typed freely: the trading brief, and only after they switched it on for the connection. We ask customers to leave out health, beliefs and family, and refuse the lines we recognise as such. No tool asks for personal health data.
- No sponsored content. No AI media generation.
- It reads nothing from the conversation beyond the arguments of the tool being called.

## Tools

38 tools on `/mcp/research`, each with a title, a name of at most 64 characters and explicit `readOnlyHint` and `destructiveHint`. 28 only read; 10 can change something. One of the reads, `get_trading_brief`, is listed only for a connection the customer has switched it on for. Reads and writes are separate tools: there is no generic request tool. Tool descriptions state facts and carry no instructions to the model; workflow guidance lives in the server's usage guide resource. The full table is on the documentation page and in `tool-catalog.json`.

Tools that can send an order to a broker: none on `/mcp/research`. `place_order` and `execute_strategy` exist only on `/mcp` and `/mcp/compact`, where both are marked destructive and never read-only.

## Status

Published as a Community connector on 2026-12-16.

## Verified review

There is no application for the Verified label. Anthropic picks listings it finds highly useful to Claude users, then a reviewer runs every tool by hand and emails the primary contact for test access ([how it works](https://claude.com/docs/connectors/verification.md#list-your-own-connector)). What has to be true before that email comes:

- [x] The listing uses `/mcp/research`, which has no order tools (decided 2026-12-01).
- [x] Privacy policy reviewed and corrected (token handling and revocation), live 2026-12-01.
- [ ] Version 1.6.0 or later is live (`/health`): before it, the strategy, backtest and risk lists returned more than Claude can read at their default page size.
- [ ] Every tool exercised once as a connector in Claude, the write tools on the test account.
- [ ] A test account with sample data on a paper broker account: strategies, a saved backtest, positions, orders, a risk snapshot, an overlay, a data file, middle-office records and a made-up trading brief that is switched on for the connection. Its credentials go to the reviewer by email, never into the portal.
- [ ] Health in the portal reads Healthy (request errors at or below 2% of tool calls over 30 days).
