import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  it('writes phase progress to the progress file and keeps startedAt stable', async () => {
    const progressFile = join(mkdtempSync(join(tmpdir(), 'ad-progress-')), 'update-progress.json');
    const runNpm = vi.fn()
      .mockResolvedValueOnce('"0.4.61"')
      // npm install 阶段文件应已切到 installing，并带上目标版本。
      .mockImplementationOnce(async () => {
        const progress = JSON.parse(readFileSync(progressFile, 'utf8'));
        expect(progress.phase).toBe('installing');
        expect(progress.targetVersion).toBe('0.4.61');
        return 'installed';
      })
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.4.61' } } }))
      .mockResolvedValueOnce('/opt/npm/lib/node_modules\n');
    const restart = vi.fn(async (_entrypoint: string) => {});

    await updateAgentDock('0.4.60', { distTag: 'latest', progressFile }, { runNpm, restart });

    const finalProgress = JSON.parse(readFileSync(progressFile, 'utf8'));
    expect(finalProgress.phase).toBe('restarting');
    expect(finalProgress.targetVersion).toBe('0.4.61');
    expect(finalProgress.startedAt).toEqual(expect.any(Number));
    expect(finalProgress.updatedAt).toBeGreaterThanOrEqual(finalProgress.startedAt);
  });

  it('does not require a progress file for manual CLI updates', async () => {
    const runNpm = vi.fn()
      .mockResolvedValueOnce('"0.1.23"')
      .mockResolvedValueOnce('installed')
      .mockResolvedValueOnce(JSON.stringify({ dependencies: { '@agent-dock/cli': { version: '0.1.23' } } }))
      .mockResolvedValueOnce('/opt/npm/lib/node_modules\n');
    const restart = vi.fn(async (_entrypoint: string) => {});
    await expect(updateAgentDock('0.1.22', {}, { runNpm, restart })).resolves.toMatchObject({ restarted: true });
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
});
