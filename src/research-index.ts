import { createHash } from 'node:crypto';

// Dedicated host and secret are mandatory. Domain-separate the legacy OAuth
// primitive so even accidentally reused secret material cannot authenticate to
// the full trading server. Never load src/index.ts in this process.
const secret = process.env.RESEARCH_MCP_TOKEN_SECRET;
const base = process.env.RESEARCH_MCP_BASE_URL;
const login = process.env.RESEARCH_MCP_LOGIN_URL;
if (!secret || secret.length < 32 || !base || !login) throw new Error('Dedicated research OAuth secret, HTTPS base and keyless login URL required');
for (const value of [base, login]) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Research URLs must use HTTPS');
}
if (new URL(base).origin !== base || new URL(base).hostname === 'mcp.cpz-lab.com') {
  throw new Error('Research MCP requires its own dedicated origin');
}
process.env.MCP_BASE_URL = base;
process.env.MCP_TOKEN_SECRET = createHash('sha256').update('cpzai-research-risk-v1\0' + secret).digest('hex');
const { createResearchApp } = await import('./research-app.js');
createResearchApp(base, login).listen(Number(process.env.PORT ?? 3002), '0.0.0.0');
