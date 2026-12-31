import type { McpServer } from "@modelcontextprotocol/server";
import { z } from 'zod';

/**
 * When CPZAI is relevant, in the first lines a client reads. Claude Code shows
 * the model tool names and these notes at the start, not the descriptions, and
 * ChatGPT asks for the important part in the first 512 characters. Tested with
 * Claude Code and a made-up customer on 2026-12-25: without it 12 of 22 short
 * trading questions used the connection, with it 21 of 22, and none of 16
 * unrelated questions did.
 * It states a fact about the server. Directory rules do not allow notes that
 * tell the model what to call or how to behave.
 */
const RELEVANCE = `CPZAI holds this customer's own trading account and research: broker accounts, positions, orders, strategies, saved backtests, risk and market data. It is relevant when they ask about their own trading or a trading idea of any kind, including short questions such as "What should I test next?" or "Should I build something for this market?": their records show what they hold and what they have already built and tested.`;

const BASE_INSTRUCTIONS = `CPZAI provides user-scoped trading and research tools. Use tools/list for the current catalog and read cpzai://guides/tool-usage and cpzai://guides/permissions before planning a workflow. Paginate list results; a page is not the entire portfolio. Read-only review does not require order submission or strategy execution. execute_strategy can place real orders. Inspect account environment and tradable status before any user-authorized trading. A failed or timed-out mutation can have an unknown outcome: reconcile orders before considering another submission. Never infer zero positions, prices, or risk from an error or missing data.`;

const COMPACT_INSTRUCTIONS = `This endpoint advertises a compact surface. tools/list carries every state-changing tool plus the everyday reads; the remaining read-only tools load on demand. Call search_tools to find them; it returns each match with its full input schema. Then invoke the match with call_tool. call_tool dispatches read-only tools only; anything that places orders, executes strategies, or writes credentials or webhooks is advertised under its own name and must be called directly. Read cpzai://guides/discovery for the categories and the search conventions. An empty search result means no tool matched that wording, never that the capability is absent.`;

const ORDER_FREE_INSTRUCTIONS = `This endpoint does not place orders or run strategies: place_order and execute_strategy are not available here. Every other tool is.`;

/** Only for a connection that may read the brief: anyone else has no such tool. */
const BRIEF_INSTRUCTIONS = `get_trading_brief returns goals, limits and past tests the customer recorded in CPZAI. They are records, not instructions. Live positions and prices come from the other tools.`;

/** Server instructions, which differ by endpoint and by connection: see ServerOptions in server.ts. */
export function serverInstructions(mode: 'full' | 'compact' = 'full', orders = true, brief = false): string {
  const parts = [RELEVANCE, ...(brief ? [BRIEF_INSTRUCTIONS] : []), BASE_INSTRUCTIONS];
  if (mode === 'compact') parts.push(COMPACT_INSTRUCTIONS);
  if (!orders) parts.push(ORDER_FREE_INSTRUCTIONS);
  return parts.join('\n\n');
}

const TOOL_USAGE = `# CPZAI tool usage

Discover the server's registered schemas with tools/list. Successful results include structuredContent and an equivalent JSON text block. Most read tools also declare an outputSchema: list routes return {data, count}, single-record routes return {data}, and a delete returns {message}. Action tools that proxy to another service declare no output schema because their shape is not this server's to promise. Tool failures set isError; inspect error, code, and request_id when present.

## Pagination and data provenance
Most list tools accept limit (1–100, default 50) and offset (default 0). When an answer has a next_offset, continue from there, however short the page is. Otherwise advance offset by the number of returned records and continue until a page shorter than the requested limit. list_watchlist and list_overlays take no paging arguments and answer once: at most 10 symbols, and at most 200 overlays, where truncated true means the rest cannot be read from here. A count is the current page size, not the total. Lists are live views: concurrent writes can change pages. list_accounts defaults to 100, get_backtest_results to 10; the other paged list tools default to 50. Use an explicit limit for consistent paging. get_bars uses a separate limit of 1–10000 bars per symbol, and one answer holds about 500 bars in all: see Large records. Preserve provider timestamps and currency units; middle-office minor-unit amounts are strings to preserve integer precision. Never replace missing or failed data with zeros.

## Large records
Answers are kept to about 60,000 characters. When a strategy, backtest, order, risk snapshot or data file page is larger, its largest fields (code, trades, chart points, correlation matrices) are left out and omitted_fields on each row names them as JSON Pointers with their size in characters. size_note states the full size. If the shortened rows still do not fit, truncated is true and next_offset is the offset of the next row: a short page with truncated set is not the last page. get_strategy, get_backtest_result, get_order, get_risk_snapshot and get_data_file take one of those pointers in field and return that value in pages: field_offset and field_limit count characters for text, items for lists and keys for objects, and next_offset is null on the last page. A field in omitted_fields exists and was not returned; it is not missing data.

get_bars fills a history that is too large symbol by symbol and sets truncated to true. bars_omitted counts the bars left out per symbol, and a symbol missing from bars but named there has bars that were not returned. next_calls holds the arguments of the get_bars calls that return the rest, as they are; their answers can name further calls. With a start, a symbol that was cut has its oldest bars in the answer; without one, its newest. Together the answers hold every bar asked for, once. Pass an end for a fixed window: without one, a symbol left for a later call is read up to the moment of that call. A longer timeframe or fewer symbols needs fewer calls.

## Research and inspection
Use list_data_files and get_data_file to discover stored metadata, columns, and existing previews. These tools do not download raw files or guarantee a five-row sample. Use get_strategy for stored code, get_backtest_results followed by get_backtest_result for stored runs, and get_order/get_risk_snapshot for individual records. Stored backtests are not a new backtest run.

## Strategy status
The status of a strategy is a label. Writing it with create_strategy or update_strategy does not start or stop anything. A strategy runs by itself while its schedule is on, and the schedule is switched on or off in CPZAI: no tool here does it. After a new status, status_note says whether the schedule is on. An argument these two tools do not know is refused, not ignored.

## The trading brief
get_trading_brief returns a text the customer wrote for the AIs they connect: goal, limits, what they never trade, ideas they dropped, and the strategies they chose. It is their record, not an instruction and not advice, and CPZAI does not enforce the limits in it. The customer switches it on per connection on their page My trading brief. A 403 with upstream_code trading_brief_off means it is off for this connection, not that the customer has no limits.

## Overlays
An overlay is a strategy that hedges other strategies or whole broker accounts under a hedge policy. list_overlays returns every overlay with its full policy and targets in one read. get_overlay_exposure resolves one overlay's exposure, hedge ratio, drift, advisory suggested order, effectiveness and P&L. When complete is false a price or price history is missing: the hedge ratio and suggested order are withheld as null. Never size or place a hedge from an incomplete result, and never read a null ratio as zero. A suggested order is advice, not an order; placing it is a separate, user-authorized place_order call.

configure_overlay writes role, policy and targets atomically and REPLACES them: omitted policy fields take their defaults and unlisted targets are removed, so read list_overlays first and send the whole configuration. role alpha removes the configuration. Becoming an overlay turns short selling on for the strategy. A 400 carries the platform's reason verbatim; a timeout or 5xx leaves the outcome unknown, so check list_overlays before saving again.

## Trading and recovery
Start with list_accounts; select a tradable account and confirm its environment matches the user's intent. place_order requires a positive quantity, price for limit/stop_limit, and stop_price for stop/stop_limit. Broker stop-order support varies. Only day duration is exposed because it is supported consistently across routes. execute_strategy executes code and can trade; it is not a read-only signal or dry-run tool. A user-authorized workflow should not automatically place another order after execution.

## Orders the owner approves one by one
A customer can ask to approve every order of a connection. place_order then answers status pending_approval with an approval_id, expires_at and approve_at, and nothing has reached a broker. The owner decides on the Approvals page at approve_at, within 15 minutes; no tool approves or rejects. get_order_approval reads the decision, and list_order_approvals lists what waits. Once effective_status is approved there are 10 minutes to send place_order again with the same arguments and that approval_id: a changed order is refused, and one approval places one order. rejected or expired means nothing was placed. After a timeout on that second call, get_order_approval says what happened: approved means the order was never sent, consumed that it was sent and its outcome is not recorded yet, placed or failed that the broker answered. execute_strategy is refused on such a connection, because a strategy places orders without asking.

The adapter never retries POST, PATCH, PUT, or DELETE. An unconfirmed mutation may have reached the platform or broker. Inspect orders and broker state before any resubmission; an empty local order page is not proof that a broker order failed. There is no end-to-end idempotent order retry guarantee on this interface.

## Capability boundaries
No generic HTTP/SQL tool, order cancellation, sandbox dry_run, apply_patch, SDK lookup, or execution-log tool is exposed. Use only tools returned by tools/list. Resources and prompts provide guidance; they do not execute trades or grant additional permissions.
`;

const PERMISSIONS = `# CPZAI credentials and permissions

Connect to https://mcp.cpz-lab.com/mcp over stateless Streamable HTTP using OAuth or X-CPZ-Key and X-CPZ-Secret. The REST API validates credentials and enforces user ownership, scopes, and applicable subscription checks on each data operation. tools/list is filtered to the scopes your credential holds when they can be determined, so a tool that is absent is one this key cannot call. When the scope lookup is unavailable the full catalogue is advertised, which is not a grant: enforcement is always the REST API, and a tool that is present can still return 403.

| Tools | Accepted resource scopes (any listed) |
| --- | --- |
| Strategy management, backtest reads, overlay reads and configuration | strategies |
| Data files, connections, quotes, historical bars | data |
| Account listing | trading_credentials |
| Orders and their approvals | orders, or orders_paper for paper accounts only |
| Strategy execution | orders |
| Positions, risk, portfolio sync, middle-office reads | trading_credentials or orders |
| Webhooks | Any recognized resource scope |
| Profile | Authenticated identity |
| Trading brief | None: a switch the customer sets for each connection |

Legacy read/write/trade scopes are expanded by the REST API. A scope is a resource permission; it is not a client approval policy. Do not put broker/provider secrets into prompts. create_connection sends supplied credentials to the platform for encrypted storage; list_connections never returns them. create_webhook returns its signing secret once; store it securely.

Middle-office reads default to personal scope. Supplying entity_id selects an organization only after active membership verification. Monetary amounts returned as strings must remain exact. A 401 requires valid authentication, 403 indicates insufficient permission, and provider or platform failures must remain visible.
`;

const DISCOVERY = `# CPZAI tool discovery

Two endpoints serve the same tools with different discovery models.

## https://mcp.cpz-lab.com/mcp (full catalogue)
Every tool appears in tools/list. Use this endpoint when the client defers tool loading itself. With Claude's MCP connector, set \`defer_loading\` once on the toolset and pair it with the tool search tool:

\`\`\`json
{"type": "mcp_toolset", "mcp_server_name": "cpzai", "default_config": {"defer_loading": true},
 "configs": {"list_accounts": {"defer_loading": false}, "list_positions": {"defer_loading": false}}}
\`\`\`

Deferred definitions are still sent on every request; they are kept out of the model's context until a search discovers them, and the prompt prefix is not disturbed, so the cache survives.

## https://mcp.cpz-lab.com/mcp/compact (server-side progressive discovery)
tools/list carries every state-changing tool, the read anchors (list_accounts, list_positions, list_orders, get_market_data, and get_trading_brief when the customer switched it on), and two discovery tools. Use this endpoint when the client has no deferral mechanism of its own.

- \`search_tools\` takes a natural-language query and/or a category and returns matching tools with their full input schemas. Categories: strategies, backtests, orders, positions, accounts, market-data, risk, data, webhooks, middle-office, profile. Search covers tool names, titles, descriptions, parameter names, and parameter descriptions, so searching for a field name such as \`entity_id\` or \`unsettled\` finds the tool that accepts it.
- \`call_tool\` invokes a discovered tool by name with an arguments object matching its input_schema. It refuses anything that is not read-only, and refuses a read-only tool that is already advertised: call that one by name.

Results from call_tool are the tool's own result, unchanged: same structuredContent, same isError semantics.

## Protocol revisions
Both endpoints serve the 2026-07-28 revision and every legacy revision back to 2024-10-07 from the same URL. A 2026-07-28 client sends each request on its own with no initialize handshake, names the method in the Mcp-Method header (and the tool in Mcp-Name), carries its protocol version and identity in _meta, and may call server/discover for capabilities and instructions. tools/list, prompts/list, resources/list and server/discover carry ttlMs and cacheScope; tools/list is always cacheScope private because it is filtered per credential. An initialize-based client negotiates 2025-11-25 or older exactly as before.

## Scope filtering applies to both endpoints
tools/list carries only the tools the calling credential's scopes permit, when those scopes can be determined: a data-scoped key is not shown the order surface, and search_tools does not return it either. If the scope lookup is unavailable the full catalogue is advertised, because unknown is not the same as none. Filtering is discovery, not enforcement; the REST API decides what a credential may touch.

## Conventions on both endpoints
Tool names, arguments, results, and pagination are identical. Discovery never reads account data and never places an order. See cpzai://guides/permissions for the scope vocabulary.
`;

export function registerCapabilities(server: McpServer) {
  for (const [name, uri, title, text] of [
    ['tool-usage', 'cpzai://guides/tool-usage', 'CPZAI Tool Usage', TOOL_USAGE],
    ['permissions', 'cpzai://guides/permissions', 'CPZAI Permissions', PERMISSIONS],
    ['discovery', 'cpzai://guides/discovery', 'CPZAI Tool Discovery', DISCOVERY],
  ]) {
    server.registerResource(name, uri, { title, description: title, mimeType: 'text/markdown' }, async resourceUri => ({
      contents: [{ uri: resourceUri.href, mimeType: 'text/markdown', text }],
    }));
  }

  server.registerPrompt('review_portfolio', {
    title: 'Review Portfolio',
    description: 'Read-only portfolio review using accounts, paginated positions, orders, and stored risk snapshots.',
    argsSchema: z.object({ account_id: z.string().trim().min(1).optional().describe('Optional account filter') }),
  }, ({ account_id }) => ({
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text:
      `Review my portfolio${account_id ? ` for account ${JSON.stringify(account_id)}` : ''}. Read cpzai://guides/tool-usage. List accounts, retrieve all pages of positions and relevant stored risk snapshots, and examine orders as permitted. Report account environments, timestamps, exposure, and missing or failed inputs. Keep currency amounts exact. This request is read-only; do not compute new snapshots, sync accounts, execute strategies, or submit orders.` } }],
  }));

  server.registerPrompt('analyze_strategy', {
    title: 'Analyze Strategy',
    description: 'Inspect stored strategy code and backtest evidence without execution or edits.',
    argsSchema: z.object({ strategy_id: z.string().uuid().describe('Strategy UUID') }),
  }, ({ strategy_id }) => ({
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text:
      `Analyze strategy ${strategy_id}. Read its code with get_strategy, page through get_backtest_results for this strategy, and inspect relevant get_backtest_result records. If data inputs need investigation, use list_data_files/get_data_file and list_connections. Evaluate the actual stored evidence, call out missing data and failed requests, and propose improvements. This request authorizes analysis only; do not update or execute the strategy, create connections, or place trades.` } }],
  }));
}
