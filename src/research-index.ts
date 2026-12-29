import { createHash } from 'node:crypto';

// Dedicated host and secret are mandatory. Domain-separate the legacy OAuth
// primitive so even accidentally reused secret material cannot authenticate to
// the full trading server. Never load src/index.ts in this process.
const secret = process.env.RESEARCH_MCP_TOKEN_SECRET;
const base = process.env.RESEARCH_MCP_BASE_URL;
const login = process.env.RESEARCH_MCP_LOGIN_URL;
const handoff = process.env.RESEARCH_MCP_HANDOFF_SECRET;
const upstream = process.env.RESEARCH_MCP_API_BASE_URL;
if (!secret || secret.length < 32 || !base || !login || !handoff || handoff.length < 32 || handoff === secret || !upstream) throw new Error('Dedicated research OAuth secret, HTTPS base and keyless login URL required');
for (const value of [base, login, upstream]) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Research URLs must use HTTPS');
}
if (new URL(base).origin !== base || new URL(base).hostname === 'mcp.cpz-lab.com') {
  throw new Error('Research MCP requires its own dedicated origin');
}
if (!new URL(upstream).pathname.endsWith('/research-mcp-access') || new URL(upstream).search) throw new Error('Dedicated research-only CPZAI API required');
if (new URL(login).pathname !== '/research-mcp-authorize') throw new Error('Dedicated keyless research consent page required');
process.env.CPZ_API_BASE_URL = upstream;
process.env.MCP_BASE_URL = base;
process.env.MCP_TOKEN_SECRET = createHash('sha256').update('cpzai-research-risk-v1\0' + secret).digest('hex');
const { createResearchApp } = await import('./research-app.js');
createResearchApp(base, login, handoff).listen(Number(process.env.PORT ?? 3002), '0.0.0.0');
