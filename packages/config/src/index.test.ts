import { describe, expect, it } from 'vitest';
import { builtinAgents, discoverBuiltinAgents, loadConfig, resetBuiltinAgentsCache } from './index.js';

describe('built-in Agent discovery', () => {
  it('discovers Antigravity through the agy ACP launcher', () => {
    expect(discoverBuiltinAgents(
      [{ id: 'antigravity', argv: ['/opt/homebrew/bin/agy', 'acp'] }],
      { commandExists: command => command === '/opt/homebrew/bin/agy', cliVersion: () => '1.5.10' }
    )).toEqual([{
      id: 'antigravity',
      name: 'Google Antigravity',
      command: '/opt/homebrew/bin/agy',
      args: ['acp'],
      protocol: 'acp',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true,
      version: '1.5.10',
      idleTimeoutMs: 15 * 60_000,
      authErrorPattern: '^\\s*(?:⚠\\s*)?UNAUTHENTICATED\\s*\\(code\\s+401\\)'
    }]);
  });

  it('does not advertise Antigravity when neither agy nor the legacy server exists', () => {
    expect(discoverBuiltinAgents(
      [{ id: 'antigravity', argv: ['agy_acp_server.par'] }],
      { commandExists: () => false }
    )).toEqual([]);
  });

  it('refreshes cached built-in agents when refresh=true (#33)', () => {
    try {
      let agyInstalled = false;
      const deps = {
        commandExists: (command: string) => command === 'codex' || (agyInstalled && (command === 'agy' || command.endsWith('/agy'))),
        cliVersion: () => '1.0.0'
      };
      const first = builtinAgents('/tmp/p1', { refresh: true, dependencies: deps });
      expect(first.some(a => a.id === 'antigravity')).toBe(false);

      // 不带 refresh 且不传 dependencies 时继续命中缓存
      agyInstalled = true;
      const cached = builtinAgents('/tmp/p1');
      expect(cached.some(a => a.id === 'antigravity')).toBe(false);

      // 带 refresh=true 重新探测即可发现新安装的 agy
      const refreshed = builtinAgents('/tmp/p1', { refresh: true, dependencies: deps });
      expect(refreshed.some(a => a.id === 'antigravity')).toBe(true);
      expect(builtinAgents('/tmp/p2').find(a => a.id === 'antigravity')?.cwd).toBe('/tmp/p2');
    } finally {
      resetBuiltinAgentsCache();
    }
  });
});

describe('working directory configuration', () => {
  it('uses the server process cwd when no default is specified', () => {
    const config = loadConfig({});
    expect(config.agents.every(agent => agent.cwd === process.cwd())).toBe(true);
    expect(config.defaultCwd).toBe(process.cwd());
    expect(config.databaseUrl).toBe(`${process.cwd()}/.agentdock/agentdock.db`);
    expect(config.host).toBe('0.0.0.0');
    expect(config.driverIdleTimeoutMs).toBe(21_600_000);
    expect(config.cleanupIntervalMs).toBe(300_000);
    expect(config.agents.some(agent => ['mock-acp', 'jsonl-demo', 'pty-demo'].includes(agent.id))).toBe(false);
    expect(config.agents.every(agent => agent.protocol === 'acp')).toBe(true);
  });

  it('uses the explicit server default cwd for every built-in agent', () => {
    const cwd = '/tmp/agent-dock-project';
    expect(loadConfig({ AGENTDOCK_DEFAULT_CWD: cwd }).agents).toEqual(builtinAgents(cwd));
  });

  it('resolves a relative default cwd so the value handed to agents is always absolute', () => {
    expect(loadConfig({ AGENTDOCK_DEFAULT_CWD: './relative-project' }).defaultCwd).toBe(`${process.cwd()}/relative-project`);
  });

  it('binds only to loopback when local-only startup mode is enabled', () => {
    expect(loadConfig({ AGENTDOCK_LOCAL_ONLY: 'true', AGENTDOCK_HOST: '0.0.0.0' }).host).toBe('127.0.0.1');
  });

  it('applies the server default cwd to custom agents that omit cwd', () => {
    const cwd = '/tmp/agent-buddy-project';
    const custom = { id: 'custom', name: 'Custom', command: process.execPath, args: [], protocol: 'acp' };
    const configured = loadConfig({ AGENTDOCK_DEFAULT_CWD: cwd, AGENTDOCK_AGENTS_JSON: JSON.stringify([custom]) });
    expect(configured.agents.find(agent => agent.id === 'custom')?.cwd).toBe(cwd);
  });

  it('preserves an agent-specific cwd over the server default', () => {
    const custom = { id: 'custom', name: 'Custom', command: process.execPath, args: [], protocol: 'acp', cwd: '/tmp/custom-agent-project' };
    const configured = loadConfig({ AGENTDOCK_DEFAULT_CWD: '/tmp/agent-buddy-project', AGENTDOCK_AGENTS_JSON: JSON.stringify([custom]) });
    expect(configured.agents.find(agent => agent.id === 'custom')?.cwd).toBe('/tmp/custom-agent-project');
  });
});
