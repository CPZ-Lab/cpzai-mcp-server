/**
 * Scope-aware tool discovery.
 *
 * The REST API enforces scopes on every call, but tools/list used to describe
 * the whole server to every credential. A key scoped to `data` was still shown
 * place_order, so a model would plan a workflow around tools that 403 the
 * moment it reaches them. The MCP spec permits the advertised tool set to vary
 * by the authorization presented on the request, because credentials are
 * per-request input rather than connection state, so the honest catalogue is
 * the one this key can actually call.
 *
 * Filtering is a discovery improvement, never an enforcement boundary: the
 * REST API remains the only thing that decides what a credential may touch.
 */
import { createHash } from 'node:crypto';
import { callRestApi } from './api-client.js';

/**
 * Scopes accepted per tool, mirroring RESOURCE_SCOPES in the REST API
 * (supabase/functions/rest-api/resources.ts). A tool needs ANY of them.
 * A tool absent from this map is never filtered out.
 */
export const TOOL_SCOPES: Record<string, string[]> = {
  list_strategies: ['strategies'],
  get_strategy: ['strategies'],
  create_strategy: ['strategies'],
  update_strategy: ['strategies'],
  // Served by the cpz gateway, which gates overlay/exposure and overlays on
  // the strategies scope too.
  get_overlay_exposure: ['strategies'],
  list_overlays: ['strategies'],
  configure_overlay: ['strategies'],
  get_backtest_results: ['strategies'],
  get_backtest_result: ['strategies'],
  // orders_paper is the restricted trade scope: the REST API accepts it
  // wherever orders is read, and on POST /orders refuses any account that is
  // not paper. It never reaches execute_strategy or the middle office.
  list_orders: ['orders', 'orders_paper'],
  get_order: ['orders', 'orders_paper'],
  list_order_approvals: ['orders', 'orders_paper'],
  get_order_approval: ['orders', 'orders_paper'],
  place_order: ['orders', 'orders_paper'],
  execute_strategy: ['orders'],
  list_accounts: ['trading_credentials'],
  list_positions: ['trading_credentials', 'orders', 'orders_paper'],
  sync_portfolio: ['trading_credentials', 'orders', 'orders_paper'],
  compute_risk: ['trading_credentials', 'orders', 'orders_paper'],
  list_risk_snapshots: ['trading_credentials', 'orders', 'orders_paper'],
  get_risk_snapshot: ['trading_credentials', 'orders', 'orders_paper'],
  list_watchlist: ['data', 'orders', 'orders_paper'],
  add_to_watchlist: ['data', 'orders', 'orders_paper'],
  remove_from_watchlist: ['data', 'orders', 'orders_paper'],
  export_transactions: ['trading_credentials', 'orders', 'orders_paper'],
  cash_summary: ['trading_credentials', 'orders', 'orders_paper'],
  list_deals: ['trading_credentials', 'orders'],
  list_lifecycle_events: ['trading_credentials', 'orders'],
  list_cash_flows: ['trading_credentials', 'orders'],
  list_journal_entries: ['trading_credentials', 'orders'],
  list_fund_periods: ['trading_credentials', 'orders'],
  list_data_files: ['data'],
  get_data_file: ['data'],
  get_market_data: ['data'],
  get_bars: ['data'],
  list_connections: ['data'],
  create_connection: ['data'],
  // Webhooks span every event family, so the REST API accepts any resource
  // scope. Identity-only tokens still hold none of them.
  list_webhooks: ['strategies', 'data', 'orders', 'orders_paper', 'trading_credentials', 'data_connections', 'storage', 'simons'],
  create_webhook: ['strategies', 'data', 'orders', 'orders_paper', 'trading_credentials', 'data_connections', 'storage', 'simons'],
  delete_webhook: ['strategies', 'data', 'orders', 'orders_paper', 'trading_credentials', 'data_connections', 'storage', 'simons'],
  // Not a permission of the key. /me adds this word while the customer lets
  // this connection read their trading brief, a switch on their own page.
  get_trading_brief: ['trading_brief'],
  // get_profile, search_tools and call_tool need no resource scope.
};

export function isAllowed(toolName: string, scopes: ReadonlySet<string>): boolean {
  const accepted = TOOL_SCOPES[toolName];
  if (!accepted) return true;
  return accepted.some(scope => scopes.has(scope));
}

// A discovery call must not wait out the default 20s API budget: a slow REST
// API should cost the caller an unfiltered tool list, not a stalled client.
const LOOKUP_TIMEOUT_MS = 3_000;
const TTL_MS = 60_000;
// A rejected credential is re-checked sooner than a valid one is, so a key
// that an operator re-approves comes back within half a minute.
const REJECTED_TTL_MS = 30_000;
const SWEEP_MS = 300_000;
const MAX_ENTRIES = 1_000;

/**
 * What /me says about a credential.
 *  - valid: the REST API accepted it. scopes is null when /me does not report
 *    them (an older deployment), which is unknown, never "no scopes".
 *  - rejected: the REST API answered 401: the key is unknown, revoked or
 *    expired. Nothing sent with it will succeed, so the client must sign in
 *    again.
 *  - unknown: the lookup failed for any other reason (timeout, 5xx, 402, 403).
 *    That is not evidence the key is bad, so the request carries on and the
 *    REST API decides, as it always has.
 */
export type CredentialCheck =
  | { status: 'valid'; scopes: Set<string> | null }
  | { status: 'rejected'; httpStatus: number }
  | { status: 'unknown' };

type CacheEntry =
  | { status: 'valid'; scopes: Set<string>; expiresAt: number }
  | { status: 'rejected'; httpStatus: number; expiresAt: number };
const cache = new Map<string, CacheEntry>();

/** Periodic sweep, so an idle process does not hold expired entries forever. */
const sweep = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of cache) if (entry.expiresAt <= now) cache.delete(key);
}, SWEEP_MS);
sweep.unref?.();

/** Credentials are never used as a map key; only a digest of them is. */
function cacheKey(apiKey: string, apiSecret: string): string {
  return createHash('sha256').update(`${apiKey}:${apiSecret}`).digest('hex');
}

export function clearScopeCache() {
  cache.clear();
}

/**
 * The scopes this credential holds, or null when they cannot be determined.
 *
 * Null is not "no scopes" and must not be read as one: it means the lookup
 * failed, or the REST API predates the `scopes` field on /me. The caller then
 * advertises the full catalogue, which is the behaviour this server has always
 * had. The failure is logged rather than swallowed.
 */
export async function resolveScopes(
  apiKey: string,
  apiSecret: string,
  requestId?: string,
): Promise<Set<string> | null> {
  const check = await checkCredential(apiKey, apiSecret, requestId);
  return check.status === 'valid' ? check.scopes : null;
}

/**
 * Ask the REST API whether this credential still works, and what it may do.
 * One /me call per credential per minute at most (half a minute once
 * rejected); the cache is keyed by a digest, bounded, and swept.
 */
export async function checkCredential(
  apiKey: string,
  apiSecret: string,
  requestId?: string,
): Promise<CredentialCheck> {
  if (!apiKey || !apiSecret) return { status: 'unknown' };
  const key = cacheKey(apiKey, apiSecret);

  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.status === 'valid'
      ? { status: 'valid', scopes: hit.scopes }
      : { status: 'rejected', httpStatus: hit.httpStatus };
  }
  if (hit) cache.delete(key);

  const result = await callRestApi({
    method: 'GET', path: '/me', apiKey, apiSecret, requestId, timeoutMs: LOOKUP_TIMEOUT_MS,
  });
  if (!result.ok) {
    const rejected = result.status === 401;
    console.error(
      rejected
        ? '[credentials] /me lookup failed: the REST API rejected this credential; the client must sign in again'
        : '[credentials] /me lookup failed; advertising the full tool catalogue',
      { status: result.status, request_id: requestId },
    );
    if (!rejected) return { status: 'unknown' };
    remember(key, { status: 'rejected', httpStatus: result.status, expiresAt: Date.now() + REJECTED_TTL_MS });
    return { status: 'rejected', httpStatus: result.status };
  }

  const raw = (result.data as { data?: { scopes?: unknown } } | null)?.data?.scopes;
  if (!Array.isArray(raw)) {
    // An older REST API deployment has no scopes field. Say so once per
    // lookup rather than silently behaving as though the key holds nothing.
    console.warn('[scopes] /me returned no scopes field; advertising the full tool catalogue', {
      request_id: requestId,
    });
    return { status: 'valid', scopes: null };
  }

  const scopes = new Set(raw.map(scope => String(scope).toLowerCase()));
  remember(key, { status: 'valid', scopes, expiresAt: Date.now() + TTL_MS });
  return { status: 'valid', scopes };
}

function remember(key: string, entry: CacheEntry) {
  // Bound the cache: keys are credential digests, so an attacker spraying
  // credentials could otherwise grow it without limit. Oldest insertion goes
  // first, which is also the entry closest to expiry.
  while (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(key, entry);
}
