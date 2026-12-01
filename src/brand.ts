import type { Express, Request, Response } from 'express';
import { MARK_PNG_BASE64, MARK_SVG } from './brand-assets.js';
import { registerTools } from './tools.js';
import { captureTools, categoryOf, isReadOnly, TOOL_CATEGORIES, type ToolCategory } from './tool-registry.js';

/**
 * The connector's identity: the name, links and icons a client shows for it.
 *
 * Until this module existed the server answered `Cannot GET /` at its root and
 * 404 for every icon path, so a client that picks a connector's icon from the
 * server's own host had nothing to show but its generic placeholder.
 *
 * Three independent mechanisms are served, because clients differ in which
 * one they read:
 *   1. `icons` on serverInfo (MCP 2025-11-25 and later),
 *   2. /favicon.ico and friends at the host root,
 *   3. <link rel="icon"> on the root page, which is what favicon crawlers read.
 */

export const SERVER_VERSION = '1.5.0';
export const BASE_URL = process.env.MCP_BASE_URL || 'https://mcp.cpz-lab.com';
export const APP_URL = 'https://ai.cpz-lab.com';
export const DOCS_URL = `${BASE_URL}/docs`;
export const PRIVACY_URL = `${BASE_URL}/privacy`;
export const SUPPORT_EMAIL = 'support@cpz-lab.com';
export const SOURCE_URL = 'https://github.com/CPZ-Lab/cpzai-mcp-server';

export const CONNECTOR_NAME = 'CPZAI';
export const CONNECTOR_DESCRIPTION =
  'Systematic trading operating system: strategies, saved backtests, broker accounts, positions, market data, risk and orders.';

/** Prefills the "Add custom connector" dialog in Claude; the user still confirms. */
export const ADD_TO_CLAUDE_URL =
  `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(CONNECTOR_NAME)}` +
  `&connectorUrl=${encodeURIComponent(`${BASE_URL}/mcp`)}`;

/** `icons` for serverInfo. Absolute URLs: a client fetches them out of band. */
export function serverIcons() {
  return [
    { src: `${BASE_URL}/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
    { src: `${BASE_URL}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
    { src: `${BASE_URL}/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
    { src: `${BASE_URL}/favicon-48.png`, mimeType: 'image/png', sizes: ['48x48'] },
  ];
}

/** serverInfo, shared by every McpServer this process builds. */
export function serverIdentity() {
  return {
    name: 'cpzai-mcp-server',
    title: CONNECTOR_NAME,
    version: SERVER_VERSION,
    description: CONNECTOR_DESCRIPTION,
    websiteUrl: APP_URL,
    icons: serverIcons(),
  };
}

function png(size: number): Buffer {
  const encoded = MARK_PNG_BASE64[size];
  if (!encoded) throw new Error(`brand-assets has no ${size}px icon; run npm run build:brand`);
  return Buffer.from(encoded, 'base64');
}

/**
 * A .ico that wraps PNG frames. Every browser and favicon crawler in use
 * reads PNG-in-ICO, and it keeps one source of truth for the artwork.
 */
export function buildIco(sizes: number[] = [16, 32, 48]): Buffer {
  const frames = sizes.map(size => ({ size, data: png(size) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(frames.length, 4);
  let offset = 6 + 16 * frames.length;
  const entries = frames.map(frame => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 0);
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 1);
    entry.writeUInt8(0, 2); // palette size
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(frame.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += frame.data.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...frames.map(frame => frame.data)]);
}

const ICON_CACHE = 'public, max-age=86400';

const PNG_ROUTES: Record<string, number> = {
  '/favicon-16.png': 16,
  '/favicon-32.png': 32,
  '/favicon-48.png': 48,
  '/apple-touch-icon.png': 180,
  '/apple-touch-icon-precomposed.png': 180,
  '/icon-192.png': 192,
  '/icon-512.png': 512,
  '/icon.png': 512,
  '/logo.png': 512,
};

const esc = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const CATEGORY_LABELS: Record<ToolCategory, string> = {
  strategies: 'Strategies',
  backtests: 'Backtests',
  orders: 'Orders',
  positions: 'Positions',
  accounts: 'Accounts',
  'market-data': 'Market data',
  risk: 'Risk',
  data: 'Data',
  webhooks: 'Webhooks',
  'middle-office': 'Middle office',
  profile: 'Profile',
};

interface DocTool { name: string; title: string; description: string; readOnly: boolean }

let toolReference: Map<ToolCategory, DocTool[]> | undefined;

/**
 * The tool reference, read from the same registrations tools/list serves, so
 * the public page cannot describe a tool the server does not have. Captured
 * once: registration needs no credentials and calls nothing upstream.
 */
function loadToolReference(): Map<ToolCategory, DocTool[]> {
  if (toolReference) return toolReference;
  const captured = captureTools(server => registerTools(server, { headers: {} } as Request));
  const grouped = new Map<ToolCategory, DocTool[]>();
  for (const tool of captured) {
    const category = categoryOf(tool.name);
    if (!category) continue;
    const list = grouped.get(category) ?? [];
    list.push({
      name: tool.name,
      title: tool.config.title ?? tool.name,
      description: tool.config.description ?? '',
      readOnly: isReadOnly(tool),
    });
    grouped.set(category, list);
  }
  toolReference = grouped;
  return grouped;
}

function renderToolReference(): string {
  const grouped = loadToolReference();
  return TOOL_CATEGORIES.filter(category => grouped.has(category)).map(category => {
    const rows = grouped.get(category)!.map(tool => `
        <tr>
          <td><code>${esc(tool.name)}</code><span class="title">${esc(tool.title)}</span></td>
          <td><span class="badge ${tool.readOnly ? 'read' : 'write'}">${tool.readOnly ? 'Read' : 'Write'}</span></td>
          <td>${esc(tool.description)}</td>
        </tr>`).join('');
    return `
      <h3>${esc(CATEGORY_LABELS[category])}</h3>
      <table>
        <thead><tr><th>Tool</th><th>Access</th><th>What it does</th></tr></thead>
        <tbody>${rows}
        </tbody>
      </table>`;
  }).join('\n');
}

const EXAMPLE_PROMPTS = [
  'Review my portfolio: list my accounts and positions, then show the latest risk snapshot.',
  'List my strategies and show the saved backtest runs for the most recent one.',
  'Get daily bars for SPY for the last year and summarise the realised volatility.',
  'Show my open orders and the fills from the last 30 days as a table.',
];

export function renderConnectorPage(): string {
  const mcpUrl = `${BASE_URL}/mcp`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark">
  <title>${CONNECTOR_NAME} connector for Claude</title>
  <meta name="description" content="${esc(CONNECTOR_DESCRIPTION)}">
  <link rel="icon" href="/favicon.ico" sizes="48x48">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <meta property="og:title" content="${CONNECTOR_NAME} connector for Claude">
  <meta property="og:description" content="${esc(CONNECTOR_DESCRIPTION)}">
  <meta property="og:image" content="${BASE_URL}/icon-512.png">
  <style>
    :root {
      --bg: #0a0a0a; --brand: #0c99fa; --fg: #f5f5f5;
      --muted: rgba(245, 245, 245, 0.62); --faint: rgba(245, 245, 245, 0.4);
      --line: rgba(255, 255, 255, 0.09); --card: rgba(255, 255, 255, 0.03);
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
      background: var(--bg); color: var(--fg); line-height: 1.6;
      -webkit-font-smoothing: antialiased; padding: 56px 16px 72px;
    }
    main { max-width: 860px; margin: 0 auto; }
    header { display: flex; align-items: center; gap: 16px; margin-bottom: 20px; }
    header svg { width: 52px; height: 52px; flex: none; }
    h1 { font-size: 30px; font-weight: 600; letter-spacing: -0.01em; }
    .lede { color: var(--muted); font-size: 16px; max-width: 640px; margin-bottom: 28px; }
    h2 { font-size: 19px; font-weight: 600; margin: 44px 0 12px; }
    h3 { font-size: 14px; font-weight: 600; margin: 26px 0 8px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
    p, li { font-size: 15px; color: var(--muted); }
    p + p { margin-top: 10px; }
    ol, ul { padding-left: 22px; }
    li { margin-bottom: 6px; }
    strong { color: var(--fg); font-weight: 600; }
    a { color: var(--brand); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: var(--fg); }
    pre {
      background: var(--card); border: 1px solid var(--line); border-radius: 10px;
      padding: 12px 14px; margin: 10px 0; overflow-x: auto;
    }
    .cta {
      display: inline-block; background: var(--brand); color: #04121f; font-weight: 600;
      font-size: 15px; padding: 10px 18px; border-radius: 10px;
    }
    .cta:hover { text-decoration: none; }
    .url { margin-left: 14px; color: var(--faint); font-size: 13px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    th { text-align: left; font-weight: 500; color: var(--faint); padding: 6px 10px 6px 0; border-bottom: 1px solid var(--line); }
    td { vertical-align: top; padding: 9px 10px 9px 0; border-bottom: 1px solid var(--line); color: var(--muted); }
    td:first-child { white-space: nowrap; }
    .title { display: block; color: var(--faint); font-size: 12px; margin-top: 2px; }
    .badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); }
    .badge.read { color: #7dd3a8; }
    .badge.write { color: #f5b65c; }
    footer { margin-top: 56px; padding-top: 20px; border-top: 1px solid var(--line); font-size: 13px; color: var(--faint); }
    footer a { color: var(--muted); margin-right: 18px; }
  </style>
</head>
<body>
<main>
  <header>
    ${MARK_SVG}
    <h1>${CONNECTOR_NAME} connector for Claude</h1>
  </header>
  <p class="lede">Connect Claude to your CPZAI account. Read strategies, saved backtests, broker accounts, positions, market data and risk, and place orders through your connected brokers when you choose to allow it.</p>
  <p><a class="cta" href="${esc(ADD_TO_CLAUDE_URL)}">Add to Claude</a><span class="url">Server URL: <code>${esc(mcpUrl)}</code></span></p>

  <h2 id="connect">Connect</h2>
  <ol>
    <li>You need a CPZAI account. Create one at <a href="${APP_URL}">ai.cpz-lab.com</a>.</li>
    <li>In Claude, open <strong>Settings</strong>, then <strong>Connectors</strong>, then <strong>Add custom connector</strong>. Enter the name <code>${CONNECTOR_NAME}</code> and the URL <code>${esc(mcpUrl)}</code>. The button above fills both in for you.</li>
    <li>Choose <strong>Connect</strong>. Claude sends you to CPZAI to sign in.</li>
    <li>On the CPZAI permissions screen, review what the connection may do and approve it. No API key is shown or pasted.</li>
  </ol>
  <p>In Claude Code, add the same server from a terminal:</p>
  <pre><code>claude mcp add --transport http cpzai ${esc(mcpUrl)}</code></pre>
  <p><strong>Two addresses.</strong> <code>${esc(mcpUrl)}</code> offers every tool below. <code>${esc(mcpUrl)}/research</code> offers all of them except <code>place_order</code> and <code>execute_strategy</code>, so a connection to it never sends an order. The CPZAI listing in Claude's connector directory uses the second.</p>
  <p>Clients that cannot sign in with OAuth can send an API key and secret from <strong>Settings</strong>, <strong>API Keys</strong> as the <code>X-CPZ-Key</code> and <code>X-CPZ-Secret</code> headers.</p>

  <h2 id="orders">Orders and approvals</h2>
  <p>Reading data never places an order. The tools that change state are marked as write tools, so Claude can ask for your confirmation before it calls one. Two further controls sit on the CPZAI permissions screen, and they are enforced by CPZAI, not by the assistant:</p>
  <ul>
    <li><strong>Paper accounts only.</strong> The connection can trade paper accounts and is refused on live ones.</li>
    <li><strong>Ask me to approve every order.</strong> Each order waits on your Approvals page in CPZAI until you approve it, and the connection cannot run strategies.</li>
  </ul>
  <p>Approving a connection sends a security notice to your account email. Each connected app has its own <code>Claude MCP (OAuth)</code> entry under <strong>Settings</strong>, <strong>API Keys</strong> in CPZAI, for example <code>Claude MCP (OAuth): claude.ai</code>. Revoking an entry ends that app's connection immediately and leaves the others connected.</p>

  <h2 id="examples">Things to ask</h2>
  <ul>
    ${EXAMPLE_PROMPTS.map(prompt => `<li>${esc(prompt)}</li>`).join('\n    ')}
  </ul>

  <h2 id="tools">Tools</h2>
  <p>A connection lists only the tools its permissions allow, so your list can be shorter than this one.</p>
  <div class="table-wrap">
  ${renderToolReference()}
  </div>

  <h2 id="troubleshooting">Troubleshooting</h2>
  <ul>
    <li><strong>The sign-in page never returns to Claude.</strong> Disconnect the connector in Claude, revoke its <code>Claude MCP (OAuth)</code> entry in CPZAI, then connect again.</li>
    <li><strong>A tool is missing.</strong> The connection was approved without that permission. Connect again and review the permissions screen.</li>
    <li><strong>A call returns 403 Insufficient scope.</strong> Same cause: the credential behind the connection does not hold that permission.</li>
    <li><strong>An order call timed out.</strong> Do not send it again. Ask Claude to list your orders first: the order may have reached the broker.</li>
  </ul>
  <p>Still stuck? Write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>

  <footer>
    <a href="${APP_URL}">CPZAI</a>
    <a href="/privacy">Privacy policy</a>
    <a href="${SOURCE_URL}">Source and changelog</a>
    <a href="mailto:${SUPPORT_EMAIL}">Support</a>
  </footer>
</main>
</body>
</html>`;
}

/** Root page, documentation alias and every icon path a client may probe. */
export function registerBrandRoutes(app: Express) {
  const page = (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=300').type('html').send(renderConnectorPage());
  };
  app.get('/', page);
  app.get('/docs', page);

  const ico = buildIco();
  app.get('/favicon.ico', (_req, res) => {
    res.set('Cache-Control', ICON_CACHE).type('image/x-icon').send(ico);
  });

  for (const path of ['/icon.svg', '/favicon.svg', '/logo.svg']) {
    app.get(path, (_req, res) => {
      res.set('Cache-Control', ICON_CACHE).type('image/svg+xml').send(MARK_SVG);
    });
  }

  for (const [path, size] of Object.entries(PNG_ROUTES)) {
    const body = png(size);
    app.get(path, (_req, res) => {
      res.set('Cache-Control', ICON_CACHE).type('image/png').send(body);
    });
  }

  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send('User-agent: *\nAllow: /$\nAllow: /docs\nAllow: /privacy\nAllow: /favicon.ico\nAllow: /icon\nDisallow: /oauth/\nDisallow: /mcp\nDisallow: /simons/\n');
  });
}
