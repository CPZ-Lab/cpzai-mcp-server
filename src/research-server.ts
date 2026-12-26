import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ResearchApi } from './research-api.js';
import { formatResult } from './tool-result.js';

// No generic dispatcher or inherited tool registration. Each route below is
// a fixed GET, with an explicit result projection; code, config, arbitrary
// fields, broker details, raw market data, and upstream error payloads never
// cross this boundary.
const specs = {
  list_strategies: ['strategies', false, 'List saved strategy metadata'],
  get_strategy: ['strategies', true, 'Read saved strategy metadata'],
  get_backtest_results: ['backtests', false, 'List saved backtest metrics'],
  get_backtest_result: ['backtests', true, 'Read saved backtest metrics'],
  list_risk_snapshots: ['risk-snapshots', false, 'List saved aggregate risk snapshots'],
  get_risk_snapshot: ['risk-snapshots', true, 'Read saved aggregate risk metrics'],
} as const;
type ToolName = keyof typeof specs;
type Resource = typeof specs[ToolName][0];
export const RESEARCH_TOOLS = Object.keys(specs) as ToolName[];
export type ResearchCredential = { apiKey: string; apiSecret: string; userId: string };

const uuid = z.string().uuid();
const paging = z.strictObject({
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(100000).optional(),
});
const idInput = z.strictObject({ id: uuid });
const backtestPaging = paging.extend({ strategy_id: uuid.optional() });
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numbers = (row: Record<string, unknown>, fields: string[]) =>
  Object.fromEntries(fields.filter(k => number(row[k]) || row[k] === null).map(k => [k, row[k]]));
const identifiers = (row: Record<string, unknown>, fields: string[]) =>
  Object.fromEntries(fields.filter(k => uuid.safeParse(row[k]).success).map(k => [k, row[k]]));
const dates = (row: Record<string, unknown>, fields: string[]) => Object.fromEntries(fields.filter(k =>
  typeof row[k] === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(row[k] as string) && Number.isFinite(Date.parse(row[k] as string))).map(k => [k, row[k]]));
const metricFields = ['totalReturn', 'total_return', 'annualizedReturn', 'annualized_return', 'sharpeRatio', 'sharpe_ratio',
  'sortinoRatio', 'sortino_ratio', 'maxDrawdown', 'max_drawdown', 'winRate', 'win_rate', 'totalTrades', 'total_trades',
  'profitFactor', 'profit_factor', 'volatility', 'cagr', 'alpha', 'beta'];

function project(resource: Resource, row: Record<string, unknown>) {
  const common = { ...identifiers(row, ['id']), ...dates(row, ['created_at', 'updated_at']) };
  switch (resource) {
    case 'strategies': return { ...common, ...Object.fromEntries(['title', 'strategy_type', 'status'].filter(k =>
      typeof row[k] === 'string' && (row[k] as string).length <= 200).map(k => [k, row[k]])) };
    case 'backtests': {
      const result = object(row.result) ? row.result : {};
      const metrics = object(result.metrics) ? result.metrics : {};
      return { ...common, ...identifiers(row, ['strategy_id']), ...dates(row, ['verified_at']), ...(typeof row.verified === 'boolean' ? { verified: row.verified } : {}),
        metrics: { ...numbers(result, metricFields), ...numbers(metrics, metricFields) } };
    }
    case 'risk-snapshots': return { ...common, ...numbers(row, ['alpha', 'beta', 'concentration_hhi', 'correlation_risk',
      'fragility_score', 'long_exposure', 'max_drawdown', 'portfolio_var_95', 'portfolio_var_99', 'risk_score',
      'sharpe_ratio', 'short_exposure', 'sortino_ratio', 'total_exposure', 'volatility']) };
  }
}

export function createResearchServer(credential: ResearchCredential | null, scopes: ReadonlySet<string> | null, researchApi: ResearchApi) {
  const server = new McpServer({ name: 'cpzai-research-risk', title: 'CPZAI Research & Risk', version: '0.1.0' }, {
    instructions: 'Read existing strategy metadata, saved backtest metrics and aggregate risk snapshots. Recorded data may be stale. No trading, changes, arbitrary fields, fresh calculations or investment advice.',
  });
  const error = (status: number, message: string) => formatResult({ ok: false, status, data: { error: message } });
  for (const name of RESEARCH_TOOLS) {
    const [resource, individual, title] = specs[name];
    if (credential && (!scopes || !scopes.has('research_mcp_read') || scopes.size !== 1)) continue;
    const inputSchema = individual ? idInput : resource === 'backtests' ? backtestPaging : paging;
    server.registerTool(name, {
      title,
      description: title + '. Returns only reviewed metadata or numeric metrics; excludes code, raw configurations, broker credentials and arbitrary fields. Recorded results, not new computations.',
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['read'] }] },
    }, async (args: unknown) => {
      if (!credential || !uuid.safeParse(credential.userId).success) return error(401, 'Sign in to CPZAI before requesting account data.');
      const parsed = inputSchema.safeParse(args);
      if (!parsed.success) return error(400, 'Invalid arguments.');
      const query: Record<string, string> = {};
      if (!individual) for (const [key, value] of Object.entries(parsed.data)) if (value !== undefined) query[key] = String(value);
      if (!individual && !query.limit) query.limit = '20';
      const id = individual && 'id' in parsed.data ? parsed.data.id : '';
      const response = await researchApi({ method: 'GET', path: '/' + resource + (individual ? '/' + id : ''), query, ...credential });
      // Do not relay provider error payloads that might include sensitive fields.
      if (!response.ok) return error(response.status, response.status === 429 ? 'Research request limit reached. Retry after one minute.' : 'CPZAI could not return this record.');
      const body = object(response.data) ? response.data.data : undefined;
      const owned = (row: unknown): row is Record<string, unknown> => object(row) && row.user_id === credential.userId;
      if (individual) {
        if (!owned(body) || body.id !== id) return error(403, 'CPZAI record ownership could not be verified.');
        return formatResult({ ok: true, status: 200, data: { data: project(resource, body) } });
      }
      if (!Array.isArray(body) || !body.every(owned)) return error(403, 'CPZAI record ownership could not be verified.');
      return formatResult({ ok: true, status: 200, data: { data: body.map(row => project(resource, row)), count: body.length } });
    });
  }
  return server;
}
