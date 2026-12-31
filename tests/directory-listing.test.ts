import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { readToolCatalog } from '../scripts/export-tool-catalog.js';
import { ORDER_TOOLS } from '../src/tool-registry.js';

/**
 * The listing sheet is pasted into a portal that enforces length limits and
 * links to this server, so its numbers and URLs are checked against the code
 * rather than trusted.
 */
const sheet = await readFile(new URL('../docs/claude-directory-listing.md', import.meta.url), 'utf8');

/** The quoted block that follows a bold field label, as one paragraph-joined string. */
function quoted(label: string): string {
  const start = sheet.indexOf(`**${label}:**`);
  expect(start, `${label} is missing from the listing sheet`).toBeGreaterThan(-1);
  const lines = sheet.slice(start).split('\n').slice(1);
  const block: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) block.push(trimmed.replace(/^>\s?/, ''));
    else if (block.length > 0 && trimmed !== '') break;
  }
  return block.join('\n').trim();
}

describe('directory listing sheet', () => {
  it('keeps the one-liner and description inside the portal limits', () => {
    const oneLiner = quoted('One-liner');
    const description = quoted('Description');
    expect(oneLiner.length).toBeGreaterThan(40);
    expect(oneLiner.length).toBeLessThanOrEqual(200);
    expect(description.length).toBeGreaterThan(400);
    expect(description.length).toBeLessThanOrEqual(2000);
  });

  it('links only to pages and icons this server serves', () => {
    const served = new Set([
      '/mcp', '/mcp/research', '/docs', '/privacy', '/icon-512.png', '/favicon.ico',
      '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server',
    ]);
    const paths = [...sheet.matchAll(/https:\/\/mcp\.cpz-lab\.com(\/[A-Za-z0-9._\/-]*)?/g)].map(match => match[1] ?? '/');
    expect(paths.length).toBeGreaterThan(4);
    expect(paths.filter(path => !served.has(path))).toEqual([]);
  });

  it('states the tool counts the listed endpoint actually advertises', async () => {
    const listed = (await readToolCatalog()).filter(tool => !ORDER_TOOLS.has(tool.name));
    const readOnly = listed.filter(tool => tool.annotations?.readOnlyHint === true).length;
    expect(sheet).toContain(`${listed.length} tools on \`/mcp/research\``);
    expect(sheet).toContain(`${readOnly} only read; ${listed.length - readOnly} can change something`);
  });

  it('never promises order placement in the listing copy', () => {
    const copy = `${quoted('One-liner')}\n${quoted('Description')}`.toLowerCase();
    expect(copy).not.toMatch(/place (an )?orders? through|execute trades|places orders/);
    expect(copy).toContain('does not place orders');
  });

  it('has no em dash and never calls the product a platform', () => {
    expect(sheet).not.toContain('—');
    expect(sheet.toLowerCase()).not.toContain('platform');
  });
});
