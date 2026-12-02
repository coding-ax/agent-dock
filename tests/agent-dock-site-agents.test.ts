import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENTS, AGENT_ROWS } from '../agent-dock-site/src/lib/agents';
import { content, LINKS } from '../agent-dock-site/src/content';

const siteRoot = join(process.cwd(), 'agent-dock-site');

describe('agent-dock-site Agents official links', () => {
  it('assigns a unique, valid https official URL to every agent in AGENTS and AGENT_ROWS', () => {
    const allIds = Object.keys(AGENTS);
    const rowIds = AGENT_ROWS.flat();

    expect(allIds.length).toBe(24);
    expect(rowIds.length).toBe(allIds.length);
    expect(new Set(rowIds)).toEqual(new Set(allIds));

    const seenUrls = new Set<string>();
    for (const id of allIds) {
      const agent = AGENTS[id];
      expect(agent.url, `missing url for ${id}`).toBeTypeOf('string');
      const parsed = new URL(agent.url);
      expect(parsed.protocol, `non-https url for ${id}`).toBe('https:');
      expect(parsed.hostname, `empty host for ${id}`).toMatch(/\./);
      expect(seenUrls.has(agent.url), `duplicate url ${agent.url}`).toBe(false);
      seenUrls.add(agent.url);
    }

    expect(new URL(LINKS.acp).protocol).toBe('https:');
  });

  it('provides localized Chinese and English accessibility labels for agent and ACP links', () => {
    expect(content.zh.agents.visitOfficial('Claude Code')).toContain('Claude Code');
    expect(content.zh.agents.visitOfficial('Claude Code')).toMatch(/官网/);
    expect(content.zh.agents.acpLinkLabel).toMatch(/ACP/);

    expect(content.en.agents.visitOfficial('Claude Code')).toContain('Claude Code');
    expect(content.en.agents.visitOfficial('Claude Code')).toMatch(/official/i);
    expect(content.en.agents.acpLinkLabel).toMatch(/ACP/);
  });

  it('renders secure external links with accessible clone handling and theme-safe tokens', () => {
    const agentsTsx = readFileSync(join(siteRoot, 'src/components/Agents.tsx'), 'utf8');
    const indexCss = readFileSync(join(siteRoot, 'src/index.css'), 'utf8');

    expect(agentsTsx).toContain('href={agent.url}');
    expect(agentsTsx).toContain('href={LINKS.acp}');
    expect(agentsTsx.match(/target="_blank"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(agentsTsx.match(/rel="noopener noreferrer"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(agentsTsx).toContain('aria-hidden={isClone || undefined}');
    expect(agentsTsx).toContain('tabIndex={isClone ? -1 : undefined}');

    // Theme safety: rely on semantic CSS-variable tokens instead of hardcoded light backgrounds
    expect(agentsTsx).not.toMatch(/\bbg-white\b|#ffffff\b/i);
    expect(agentsTsx).toContain('bg-card');
    expect(agentsTsx).toContain('border-line');

    // Marquee pauses on both hover and keyboard focus-within
    expect(indexCss).toContain('.marquee:focus-within .marquee-left');
    expect(indexCss).toContain('.marquee:focus-within .marquee-right');
  });
});
