import { describe, expect, it, vi } from 'vitest';
import { extractNpmErrorReason, normalizeDistTag, resolveNpmCommand, updateAgentDock } from './update.js';

describe('AgentDock updater', () => {
  it('installs and verifies the selected dist-tag before restarting', async () => {
    const runNpm = vi.fn()
      .mockResolvedValueOnce('"0.1.23-fix.1"\n')
      .mockResolvedValueOnce('installed')
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.1.23-fix.1' } } }))
      .mockResolvedValueOnce('/opt/npm/lib/node_modules\n');
    const restart = vi.fn(async (_entrypoint: string) => {});
    await expect(updateAgentDock('0.1.22-fix.3', { distTag: 'fix' }, { runNpm, restart })).resolves.toEqual({
      action: 'update', packageName: '@agent-dock/cli', distTag: 'fix',
      previousVersion: '0.1.22-fix.3', version: '0.1.23-fix.1', updated: true, restarted: true
    });
    expect(runNpm).toHaveBeenNthCalledWith(1, ['view', '@agent-dock/cli@fix', 'version', '--json']);
    expect(runNpm).toHaveBeenNthCalledWith(2, ['install', '--global', '@agent-dock/cli@fix']);
    expect(runNpm).toHaveBeenNthCalledWith(3, ['list', '--global', '@agent-dock/cli', '--depth=0', '--json']);
    expect(runNpm).toHaveBeenNthCalledWith(4, ['root', '--global']);
    expect(restart).toHaveBeenCalledWith('/opt/npm/lib/node_modules/@agent-dock/cli/dist/cli.js');
  });

  it('defaults to latest and never restarts when installation verification fails', async () => {
    const runNpm = vi.fn()
      .mockResolvedValueOnce('"0.1.23"')
      .mockResolvedValueOnce('installed')
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.1.22' } } }));
    const restart = vi.fn(async (_entrypoint: string) => {});
    await expect(updateAgentDock('0.1.22', {}, { runNpm, restart })).rejects.toThrow('service was not restarted');
    expect(runNpm).toHaveBeenCalledWith(['view', '@agent-dock/cli@latest', 'version', '--json']);
    expect(restart).not.toHaveBeenCalled();
  });

  it('rejects unsafe or version-like dist-tags before invoking npm', async () => {
    expect(normalizeDistTag(' fix ')).toBe('fix');
    expect(() => normalizeDistTag('0.1.23')).toThrow('Invalid npm dist-tag');
    expect(() => normalizeDistTag('fix; reboot')).toThrow('Invalid npm dist-tag');
  });

  it('passes --registry when explicitly configured and supports AGENTDOCK_NPM_COMMAND=bnpm', async () => {
    const runNpm = vi.fn()
      .mockResolvedValueOnce('"0.4.32"\n')
      .mockResolvedValueOnce('installed')
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.4.32' } } }))
      .mockResolvedValueOnce('/opt/bnpm/lib/node_modules\n');
    const restart = vi.fn(async (_entrypoint: string) => {});
    const result = await updateAgentDock('0.4.31', { distTag: 'latest', registry: 'https://bnpm.internal.example.com/' }, { runNpm, restart });
    expect(result.registry).toBe('https://bnpm.internal.example.com');
    expect(runNpm).toHaveBeenNthCalledWith(1, ['view', '@agent-dock/cli@latest', 'version', '--json', '--registry=https://bnpm.internal.example.com']);
    expect(runNpm).toHaveBeenNthCalledWith(2, ['install', '--global', '@agent-dock/cli@latest', '--registry=https://bnpm.internal.example.com']);

    expect(resolveNpmCommand({ AGENTDOCK_NPM_COMMAND: 'bnpm' })).toBe('bnpm');
    expect(() => resolveNpmCommand({ AGENTDOCK_NPM_COMMAND: 'bnpm; rm -rf /' })).toThrow(/Invalid AGENTDOCK_NPM_COMMAND/);
    expect(extractNpmErrorReason({ message: 'Command failed: npm view', stderr: 'warn x\nnpm error E404 Not Found\n' })).toBe('npm error E404 Not Found');
  });

  it('reports sequential phases (resolving -> installing -> verifying -> restarting) and halts before restart on verify failure (#224)', async () => {
    const events: Array<{ phase: string; targetVersion?: string }> = [];
    const runNpm = vi.fn()
      .mockResolvedValueOnce('"0.4.62"\n')
      .mockResolvedValueOnce('added 12 packages')
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.4.62' } } }))
      .mockResolvedValueOnce('/opt/npm/lib/node_modules\n');
    const restart = vi.fn(async (_entrypoint: string) => {});
    await updateAgentDock('0.4.61', { distTag: 'latest' }, {
      runNpm,
      restart,
      onProgress: event => events.push({ ...event })
    });
    expect(events).toEqual([
      { phase: 'resolving' },
      { phase: 'installing', targetVersion: '0.4.62' },
      { phase: 'verifying', targetVersion: '0.4.62' },
      { phase: 'restarting', targetVersion: '0.4.62' }
    ]);

    const failedEvents: Array<{ phase: string; targetVersion?: string }> = [];
    const failNpm = vi.fn()
      .mockResolvedValueOnce('"0.4.62"')
      .mockResolvedValueOnce('installed')
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.4.61' } } }));
    await expect(updateAgentDock('0.4.61', {}, {
      runNpm: failNpm,
      restart,
      onProgress: event => failedEvents.push({ ...event })
    })).rejects.toThrow('service was not restarted');
    expect(failedEvents).toEqual([
      { phase: 'resolving' },
      { phase: 'installing', targetVersion: '0.4.62' },
      { phase: 'verifying', targetVersion: '0.4.62' }
    ]);
  });
});
