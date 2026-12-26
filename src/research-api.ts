import { createHash, createHmac } from 'node:crypto';
import { callRestApi, type ApiResult } from './api-client.js';

type ResearchCallOptions = { method: 'GET' | 'POST'; path: string; apiKey: string; apiSecret: string; query?: Record<string, string>; timeoutMs?: number };
export type ResearchApi = (opts: ResearchCallOptions) => Promise<ApiResult>;

export function createResearchApi(resource: string, handoffSecret: string): ResearchApi {
  return async opts => {
    const hash = createHash('sha256').update(opts.apiKey + '.' + opts.apiSecret).digest('hex');
    const timestamp = String(Date.now());
    const query = new URLSearchParams(opts.query ?? {}).toString();
    const target = '/v1' + opts.path + (query ? '?' + query : '');
    const proof = createHmac('sha256', handoffSecret).update(JSON.stringify([resource, opts.method, target, hash, timestamp])).digest('base64url');
    return callRestApi({ ...opts, redirectPolicy: 'error', researchProof: timestamp + '.' + proof });
  };
}
