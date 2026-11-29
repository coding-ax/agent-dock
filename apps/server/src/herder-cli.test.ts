import { describe, expect, it, vi } from 'vitest';
import { runHerderInstall, runHerderStatus } from './herder-cli.js';

describe('Herdr CLI commands (herder install / status)', () => {
  it('installs managed herdr, optionally starts daemon, and prints human-readable & JSON output', async () => {
    const progressLines: string[] = [];
    const installHerdr = vi.fn(async opts => {
      opts?.onProgress?.({ phase: 'resolving', progress: 5 });
      opts?.onProgress?.({ phase: 'downloading', progress: 50, targetVersion: '0.9.5' });
      opts?.onProgress?.({ phase: 'verifying', progress: 92, targetVersion: '0.9.5' });
      return {
        installedPath: '/tmp/ad-home/bin/herdr',
        version: 'herdr 0.9.5',
        releaseVersion: '0.9.5',
        alreadyInstalled: false,
        sha256: 'a'.repeat(64),
        verifiedSha256: true
      };
    });
    const ensureServer = vi.fn(async () => ({} as any));
    const probeHerdr = vi.fn(async () => ({
      checkedAt: '2026-11-29T08:00:00.000Z',
      binaryPath: 'herdr',
      resolvedBinaryPath: '/tmp/ad-home/bin/herdr',
      binarySource: 'managed' as const,
      managedBinaryPath: '/tmp/ad-home/bin/herdr',
      canAutoInstall: true,
      binaryFound: true,
      binaryVersion: 'herdr 0.9.5',
      socketPath: '/tmp/herdr.sock',
      isolationMode: 'shared' as const,
      socketExists: true,
      reachable: true,
      serverVersion: '0.9.5'
    }));

    const text = await runHerderInstall({ start: true, force: true }, {
      installHerdr,
      ensureServer,
      probeHerdr,
      onProgressLine: line => progressLines.push(line)
    });
    expect(installHerdr).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(ensureServer).toHaveBeenCalledWith(expect.objectContaining({ binaryPath: '/tmp/ad-home/bin/herdr', autoStartServer: true }));
    expect(progressLines.length).toBeGreaterThanOrEqual(3);
    expect(text).toContain('Herdr 已自动安装完成');
    expect(text).toContain('/tmp/ad-home/bin/herdr');
    expect(text).toContain('herdr 0.9.5');
    expect(text).toContain('SHA-256 校验通过');

    const jsonOut = JSON.parse(await runHerderInstall({ json: true }, { installHerdr, probeHerdr }));
    expect(jsonOut).toMatchObject({
      ok: true,
      installedPath: '/tmp/ad-home/bin/herdr',
      version: 'herdr 0.9.5',
      probe: { binarySource: 'managed', reachable: true }
    });
  });

  it('prints herder status cleanly in text and JSON modes', async () => {
    const probeHerdr = vi.fn(async () => ({
      checkedAt: '2026-11-29T08:00:00.000Z',
      binaryPath: 'herdr',
      binarySource: 'none' as const,
      managedBinaryPath: '/Users/dev/.agentdock/bin/herdr',
      canAutoInstall: true,
      binaryFound: false,
      socketPath: '/Users/dev/.config/herdr/herdr.sock',
      isolationMode: 'shared' as const,
      socketExists: false,
      reachable: false
    }));

    const text = await runHerderStatus({}, { probeHerdr });
    expect(text).toContain('未安装');
    expect(text).toContain('/Users/dev/.agentdock/bin/herdr');
    expect(text).toContain('agent-dock herder install');

    const jsonOut = JSON.parse(await runHerderStatus({ json: true }, { probeHerdr }));
    expect(jsonOut).toMatchObject({
      ok: true,
      probe: { binaryFound: false, binarySource: 'none', canAutoInstall: true }
    });
  });
});
