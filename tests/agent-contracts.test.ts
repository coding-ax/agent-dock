import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENTDOCK_GROUP_TOOLS_ENV_KEYS,
  AGENTDOCK_RUNTIME_ENV_KEYS,
  agentConfigSchema,
  type AgentConfig
} from '@agent-dock/agent-dock-shared';
import { discoverAgentModels, resetAgentModelsProbeStateForTests } from '../apps/server/src/agent-models.js';
import { selfRestartBlockReason } from '../apps/server/src/daemon/self-guard.js';
import { sandboxEnv, sandboxPaths } from '../apps/server/src/dev-sandbox.js';
import { runRepoLint } from '../scripts/lint-repo.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  resetAgentModelsProbeStateForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createMinimalValidFixture(overrides: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-lint-fixture-'));
  tempDirs.push(root);
  const defaults: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture', dependencies: {} }),
    'apps/server/package.json': JSON.stringify({
      name: '@agent-dock/cli',
      version: '0.3.44',
      scripts: { prepack: 'pnpm --dir ../.. build:packages && pnpm --dir ../web build && pnpm build' },
      dependencies: {}
    }),
    'apps/server/src/cli.ts': "guardSelfRestart('stop'); guardSelfRestart('restart'); guardSelfRestart('update');",
    'packages/acp-client/src/index.ts': 'nextSessionOptions.model = "x"; nextSessionOptions.env = {};',
    'apps/web/index.html': '<meta name="viewport" content="width=device-width,initial-scale=1.0,viewport-fit=cover,interactive-widget=resizes-content"/>',
    'apps/web/src/index.css': 'html, body { height: 100%; } #root { height: 100dvh; overflow: hidden; } body { overflow: hidden; } .markdown-table-scroll { max-width: 100%; overflow-x: auto; }',
    'apps/web/src/App.tsx': '<div ref={shellRef} className="ui-shell h-full overflow-hidden"></div>',
    'apps/web/src/rich-markdown/RichBlocks.tsx': '<div className="markdown-table-scroll"><table></table></div>',
    'apps/web/src/output-plugins/OutputPluginsCenterPanel.tsx': '<span>packages/shared/src/output-plugins/types.ts</span>',
    'AGENTS.md': '# Minimal guide\n',
    'CLAUDE.md': '@AGENTS.md\n'
  };
  const merged = { ...defaults, ...overrides };
  for (const [rel, content] of Object.entries(merged)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

describe('repository agent contracts (executable replacements for prose rules)', () => {
  it('passes all static repository lint rules with zero violations', () => {
    expect(runRepoLint(process.cwd())).toEqual([]);
  });

  it('catches regressions across every replaced prose rule via negative mutation fixtures', () => {
    // Baseline clean fixture passes
    expect(runRepoLint(createMinimalValidFixture())).toEqual([]);

    // 1. Missing self-guard wiring
    const missingGuard = runRepoLint(createMinimalValidFixture({
      'apps/server/src/cli.ts': "guardSelfRestart('stop'); guardSelfRestart('restart');"
    }));
    expect(missingGuard.some(v => v.rule === 'self-guard-wiring' && v.message.includes('update'))).toBe(true);

    // 2. camelCase persisted session_options key
    const camelKey = runRepoLint(createMinimalValidFixture({
      'packages/acp-client/src/index.ts': 'nextSessionOptions.systemPrompt = "bad";'
    }));
    expect(camelKey.some(v => v.rule === 'acpx-persisted-keys' && v.message.includes('systemPrompt'))).toBe(true);

    // 3. Stale/harmful display: block on .markdown table (iOS WebKit horizontal scroll bug)
    const tableBlock = runRepoLint(createMinimalValidFixture({
      'apps/web/src/index.css': 'html, body { height: 100%; } #root { height: 100dvh; overflow: hidden; } body { overflow: hidden; } .markdown-table-scroll { max-width: 100%; overflow-x: auto; } .markdown table { display: block; overflow-x: auto; }'
    }));
    expect(tableBlock.some(v => v.rule === 'mobile-markdown-table-scroll')).toBe(true);

    // 4. Inline style prop on shellRef (clobbers useVisualViewportShell on iOS)
    const shellStyle = runRepoLint(createMinimalValidFixture({
      'apps/web/src/App.tsx': '<div ref={shellRef} className="h-full overflow-hidden" style={{ height: 500 }}></div>'
    }));
    expect(shellStyle.some(v => v.rule === 'mobile-viewport-layout' && v.message.includes('style'))).toBe(true);

    // 5. prepack omitting build:packages
    const badPrepack = runRepoLint(createMinimalValidFixture({
      'apps/server/package.json': JSON.stringify({
        name: '@agent-dock/cli',
        version: '0.3.44',
        scripts: { prepack: 'pnpm --dir ../web build && pnpm build' }
      })
    }));
    expect(badPrepack.some(v => v.rule === 'release-package-contract' && v.message.includes('build:packages'))).toBe(true);

    // 6. Unauthorized headless browser dependency
    const badBrowser = runRepoLint(createMinimalValidFixture({
      'package.json': JSON.stringify({ name: 'fixture', devDependencies: { playwright: '^1.0.0' } })
    }));
    expect(badBrowser.some(v => v.rule === 'browser-deps-hygiene' && v.message.includes('playwright'))).toBe(true);

    // 7. Diverging CLAUDE.md + dead doc/skill references
    const deadRefs = runRepoLint(createMinimalValidFixture({
      'CLAUDE.md': '# Duplicate rules\n',
      'AGENTS.md': 'See [missing](docs/does-not-exist.md) and `.claude/skills/agent-dock-self-dev/SKILL.md`.\n'
    }));
    expect(deadRefs.some(v => v.rule === 'agent-docs-hygiene' && v.file === 'CLAUDE.md')).toBe(true);
    expect(deadRefs.some(v => v.rule === 'agent-docs-hygiene' && v.message.includes('does-not-exist.md'))).toBe(true);
    expect(deadRefs.some(v => v.rule === 'no-dead-doc-refs' && v.message.includes('SKILL.md'))).toBe(true);
  });

  it('keeps all AgentDock runtime env keys in snake_case and strips live-daemon keys inside dev sandboxes', () => {
    for (const key of Object.values(AGENTDOCK_RUNTIME_ENV_KEYS)) {
      expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
    }
    expect(AGENTDOCK_GROUP_TOOLS_ENV_KEYS).toEqual(['agentdock_group_tools_url', 'agentdock_group_tools_token']);

    const sandbox = sandboxPaths('/repo', 4399);
    const env = sandboxEnv(sandbox, {
      HOME: '/home/tester',
      PATH: '/usr/bin',
      [AGENTDOCK_RUNTIME_ENV_KEYS.sessionId]: 'ses_live',
      [AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsUrl]: 'http://127.0.0.1:4310/api/lark/agent-tools',
      [AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsToken]: 'tok_live',
      [AGENTDOCK_RUNTIME_ENV_KEYS.database]: '/home/tester/.agentdock/agentdock.db'
    });
    expect(env[AGENTDOCK_RUNTIME_ENV_KEYS.database]).toBe(sandbox.database);
    expect(env[AGENTDOCK_RUNTIME_ENV_KEYS.sessionId]).toBeUndefined();
    expect(env[AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsUrl]).toBeUndefined();
    expect(env[AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsToken]).toBeUndefined();
  });

  it('blocks managed sessions from stopping, restarting, or updating their host daemon and guides them to dev sandbox', () => {
    const env = {
      [AGENTDOCK_RUNTIME_ENV_KEYS.sessionId]: 'ses_managed',
      [AGENTDOCK_RUNTIME_ENV_KEYS.database]: '/home/u/.agentdock/agentdock.db'
    };
    for (const action of ['restart', 'stop', 'update'] as const) {
      const reason = selfRestartBlockReason(action, {
        env,
        targetDatabase: '/home/u/.agentdock/agentdock.db',
        ownDatabase: '/home/u/.agentdock/agentdock.db'
      });
      expect(reason).toContain('agent-dock dev up');
      expect(reason).toContain('AGENTDOCK_ALLOW_SELF_RESTART=1');
    }
  });

  it('discovers models dynamically and appends configured extraModels without clobbering discovered display names', async () => {
    const parsed = agentConfigSchema.parse({
      id: 'proxy-codex',
      name: 'Proxy Codex',
      command: '/nonexistent-cli',
      extraModels: ['discovered-m1', 'proxy-only-m2']
    });
    expect(parsed.permissionMode).toBe('full-trust');
    expect(parsed.extraModels).toEqual(['discovered-m1', 'proxy-only-m2']);

    const result = await discoverAgentModels(parsed as AgentConfig, undefined, true, 'acpx', {
      probeAcp: async () => ({
        models: [{ id: 'discovered-m1', name: 'Discovered Display Name' }],
        defaultModel: 'discovered-m1',
        reasoningEfforts: [],
        source: 'acp'
      }),
      probeCli: async () => []
    });

    expect(result.models).toEqual([
      { id: 'discovered-m1', name: 'Discovered Display Name' },
      { id: 'proxy-only-m2', name: 'proxy-only-m2' }
    ]);
  });
});
