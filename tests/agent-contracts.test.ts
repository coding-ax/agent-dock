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

afterEach(() => {
  resetAgentModelsProbeStateForTests();
});

describe('repository agent contracts (executable replacements for prose rules)', () => {
  it('passes all static repository lint rules with zero violations', () => {
    expect(runRepoLint(process.cwd())).toEqual([]);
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
