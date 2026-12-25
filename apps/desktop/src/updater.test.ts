import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const {
  createUpdaterController,
  buildReleaseUrl,
  resolveMacAppBundlePath,
  parseCodesignOutput,
  inspectMacSigning,
  classifyUpdateError
} = requireCjs('./updater.cjs') as {
  createUpdaterController: (options: any) => {
    snapshot(): any;
    check(): Promise<any>;
    download(): Promise<any>;
    install(): Promise<any>;
    start(): void;
    stop(): void;
  };
  buildReleaseUrl: (version?: string, baseUrl?: string) => string;
  resolveMacAppBundlePath: (execPath?: string) => string | undefined;
  parseCodesignOutput: (result: { status?: number; stdout?: string; stderr?: string }) => { mode: string; authority?: string };
  inspectMacSigning: (options?: any) => { mode: string; authority?: string; bundlePath?: string; manualInstallOnly: boolean; manualInstallReason?: string };
  classifyUpdateError: (error: unknown, fallbackCode?: string) => string;
};

class FakeUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  checkForUpdates = vi.fn(async () => {
    this.emit('update-available', { version: '0.2.0', releaseNotes: 'release notes' });
    return { updateInfo: { version: '0.2.0' } };
  });
  downloadUpdate = vi.fn(async () => {
    this.emit('download-progress', { percent: 42, transferred: 4_200_000, total: 10_000_000, bytesPerSecond: 1_500_000 });
    this.emit('update-downloaded', { version: '0.2.0' });
    return [];
  });
  quitAndInstall = vi.fn();
}

const app = { getVersion: () => '0.1.3' };

describe('desktop updater controller', () => {
  it('walks check → available → downloading → downloaded → install', async () => {
    const updater = new FakeUpdater();
    const beforeInstall = vi.fn(async () => {});
    const controller = createUpdaterController({ app, updater, beforeInstall });
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);

    const checked = await controller.check();
    expect(checked).toMatchObject({ phase: 'available', latestVersion: '0.2.0', currentVersion: '0.1.3', releaseNotes: 'release notes' });

    const downloaded = await controller.download();
    expect(downloaded.phase).toBe('downloaded');
    expect(downloaded.percent).toBe(100);

    const installed = await controller.install();
    expect(installed.phase).toBe('installing');
    expect(beforeInstall).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    expect(beforeInstall.mock.invocationCallOrder[0]).toBeLessThan(updater.quitAndInstall.mock.invocationCallOrder[0]!);
  });

  it('reports download progress to subscribers', async () => {
    const updater = new FakeUpdater();
    const states: any[] = [];
    const controller = createUpdaterController({ app, updater, emit: state => states.push(state) });
    await controller.check();
    updater.emit('download-progress', { percent: 42, transferred: 4_200_000, total: 10_000_000, bytesPerSecond: 1_500_000 });
    expect(states.at(-1)).toMatchObject({ phase: 'downloading', percent: 42, transferred: 4_200_000, total: 10_000_000, bytesPerSecond: 1_500_000 });
  });

  it('settles idle after a check with no update', async () => {
    const updater = new FakeUpdater();
    updater.checkForUpdates = vi.fn(async () => {
      updater.emit('update-not-available', { version: '0.1.3' });
      return { updateInfo: { version: '0.1.3' } };
    });
    const controller = createUpdaterController({ app, updater });
    expect(await controller.check()).toMatchObject({ phase: 'idle', latestVersion: undefined });
  });

  it('surfaces check failures without throwing', async () => {
    const updater = new FakeUpdater();
    updater.checkForUpdates = vi.fn(async () => { throw new Error('registry unreachable'); });
    const controller = createUpdaterController({ app, updater });
    expect(await controller.check()).toMatchObject({ phase: 'error', error: 'registry unreachable' });
  });

  it('refuses to download before a check found an update', async () => {
    const updater = new FakeUpdater();
    const controller = createUpdaterController({ app, updater });
    expect(await controller.download()).toMatchObject({ phase: 'idle' });
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('runs unsupported when the shell has no updater', async () => {
    const controller = createUpdaterController({ app, updater: null });
    expect(controller.snapshot()).toMatchObject({ phase: 'unsupported', currentVersion: '0.1.3' });
    expect(await controller.check()).toMatchObject({ phase: 'unsupported' });
    await expect(controller.install()).rejects.toThrow('不支持');
  });

  it('resets installing state when install fails', async () => {
    const updater = new FakeUpdater();
    updater.quitAndInstall = vi.fn(() => { throw new Error('installer missing'); });
    const onInstallError = vi.fn();
    const controller = createUpdaterController({ app, updater, onInstallError });
    await controller.check();
    await controller.download();
    await expect(controller.install()).rejects.toThrow('installer missing');
    expect(onInstallError).toHaveBeenCalledTimes(1);
    expect(controller.snapshot()).toMatchObject({ phase: 'error', error: 'installer missing', errorCode: 'install_failed' });
  });

  it('skips in-app download and install on macOS ad-hoc builds while keeping release URLs available', async () => {
    const updater = new FakeUpdater();
    const beforeInstall = vi.fn(async () => {});
    const controller = createUpdaterController({
      app,
      updater,
      platform: 'darwin',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature',
      autoDownloadOnAvailable: true,
      beforeInstall
    });

    const checked = await controller.check();
    expect(checked).toMatchObject({
      phase: 'available',
      latestVersion: '0.2.0',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature',
      releaseUrl: 'https://github.com/coding-ax/agent-dock/releases/tag/v0.2.0'
    });
    expect(updater.downloadUpdate).not.toHaveBeenCalled();

    const downloaded = await controller.download();
    expect(downloaded.phase).toBe('available');
    expect(updater.downloadUpdate).not.toHaveBeenCalled();

    const installed = await controller.install();
    expect(installed.phase).toBe('available');
    expect(beforeInstall).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('recovers cleanly on async Squirrel.Mac signature validation failure and avoids second-click error', async () => {
    const updater = new FakeUpdater();
    const beforeInstall = vi.fn(async () => {});
    const onInstallError = vi.fn();
    const controller = createUpdaterController({
      app,
      updater,
      platform: 'darwin',
      beforeInstall,
      onInstallError
    });

    await controller.check();
    await controller.download();
    const installing = await controller.install();
    expect(installing.phase).toBe('installing');
    expect(beforeInstall).toHaveBeenCalledTimes(1);

    // Simulate Squirrel.Mac failing asynchronously after quitAndInstall returned.
    updater.emit(
      'error',
      new Error('Code signature at URL file:///Users/me/Library/Caches/com.agentdock.desktop.ShipIt/update.123456/AgentDock.app/ did not pass validation: 代码未能满足指定的代码要求')
    );

    expect(onInstallError).toHaveBeenCalledTimes(1);
    expect(controller.snapshot()).toMatchObject({
      phase: 'error',
      errorCode: 'signature_validation',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature',
      latestVersion: '0.2.0',
      releaseUrl: 'https://github.com/coding-ax/agent-dock/releases/tag/v0.2.0'
    });

    // A racing second install() call must return the converged error snapshot instead of throwing.
    const secondClick = await controller.install();
    expect(secondClick).toMatchObject({
      phase: 'error',
      errorCode: 'signature_validation',
      manualInstallOnly: true
    });
    expect(beforeInstall).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent install() calls while beforeInstall is still running', async () => {
    const updater = new FakeUpdater();
    let releaseBeforeInstall!: () => void;
    const beforeInstall = vi.fn(() => new Promise<void>(resolve => { releaseBeforeInstall = resolve; }));
    const controller = createUpdaterController({ app, updater, beforeInstall });

    await controller.check();
    await controller.download();

    const first = controller.install();
    const second = controller.install();
    releaseBeforeInstall();

    const [firstSnap, secondSnap] = await Promise.all([first, second]);
    expect(firstSnap.phase).toBe('installing');
    expect(secondSnap.phase).toBe('installing');
    expect(beforeInstall).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('macOS signing inspection & update helpers', () => {
  it('builds GitHub release URLs cleanly with or without v-prefix', () => {
    expect(buildReleaseUrl('0.4.48')).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');
    expect(buildReleaseUrl('v0.4.48')).toBe('https://github.com/coding-ax/agent-dock/releases/tag/v0.4.48');
    expect(buildReleaseUrl(undefined)).toBe('https://github.com/coding-ax/agent-dock/releases/latest');
  });

  it('resolves enclosing .app bundle path from execPath', () => {
    expect(resolveMacAppBundlePath('/Applications/AgentDock.app/Contents/MacOS/AgentDock')).toBe('/Applications/AgentDock.app');
    expect(resolveMacAppBundlePath('/usr/local/bin/node')).toBe('/usr/local/bin/node');
  });

  it('parses ad-hoc, unsigned, and certificate-backed codesign outputs', () => {
    expect(parseCodesignOutput({
      status: 0,
      stderr: 'CodeDirectory v=20400 size=308 flags=0x2(adhoc)\nSignature=adhoc\nTeamIdentifier=not set\n'
    })).toEqual({ mode: 'ad-hoc' });

    expect(parseCodesignOutput({
      status: 1,
      stderr: '/Applications/AgentDock.app: code object is not signed at all\n'
    })).toEqual({ mode: 'unsigned' });

    expect(parseCodesignOutput({
      status: 0,
      stderr: 'Executable=/Applications/AgentDock.app/Contents/MacOS/AgentDock\nAuthority=AgentDock Code Signing\n'
    })).toEqual({ mode: 'certificate', authority: 'AgentDock Code Signing' });

    expect(parseCodesignOutput({
      status: 0,
      stderr: 'Authority=Developer ID Application: AgentDock Inc (TEAM123)\n'
    })).toEqual({ mode: 'certificate', authority: 'Developer ID Application: AgentDock Inc (TEAM123)' });
  });

  it('detects macOS packaged ad-hoc builds while leaving certificate, dev, and Windows builds on in-app updates', () => {
    const adHocResult = inspectMacSigning({
      platform: 'darwin',
      isPackaged: true,
      execPath: '/Applications/AgentDock.app/Contents/MacOS/AgentDock',
      env: {},
      spawnSyncImpl: vi.fn(() => ({ status: 0, stdout: '', stderr: 'Signature=adhoc\n' }))
    });
    expect(adHocResult).toMatchObject({
      mode: 'ad-hoc',
      bundlePath: '/Applications/AgentDock.app',
      manualInstallOnly: true,
      manualInstallReason: 'macos-adhoc-signature'
    });

    const selfSignedCertResult = inspectMacSigning({
      platform: 'darwin',
      isPackaged: true,
      execPath: '/Applications/AgentDock.app/Contents/MacOS/AgentDock',
      env: {},
      spawnSyncImpl: vi.fn(() => ({ status: 0, stdout: '', stderr: 'Authority=AgentDock Code Signing\n' }))
    });
    expect(selfSignedCertResult).toMatchObject({
      mode: 'certificate',
      authority: 'AgentDock Code Signing',
      manualInstallOnly: false
    });

    const devBuild = inspectMacSigning({
      platform: 'darwin',
      isPackaged: false,
      execPath: '/tmp/Electron.app/Contents/MacOS/Electron',
      env: {},
      spawnSyncImpl: vi.fn()
    });
    expect(devBuild).toEqual({ mode: 'not-applicable', manualInstallOnly: false });

    const winBuild = inspectMacSigning({
      platform: 'win32',
      isPackaged: true,
      execPath: 'C:\\AgentDock\\AgentDock.exe',
      env: {},
      spawnSyncImpl: vi.fn()
    });
    expect(winBuild).toEqual({ mode: 'not-applicable', manualInstallOnly: false });

    expect(inspectMacSigning({
      platform: 'darwin',
      isPackaged: false,
      env: { AGENTDOCK_DESKTOP_UPDATE_SIGNING_MODE: 'ad-hoc' }
    })).toMatchObject({ mode: 'ad-hoc', manualInstallOnly: true, manualInstallReason: 'macos-adhoc-signature' });
  });

  it('classifies Squirrel signature errors, IPC errors, and network failures', () => {
    expect(classifyUpdateError(new Error('Code signature at URL file:///Users/u/Library/Caches/com.agentdock.desktop.ShipIt/update.1/AgentDock.app/ did not pass validation: 代码未能满足指定的代码要求'))).toBe('signature_validation');
    expect(classifyUpdateError(new Error('code failed to satisfy specified code requirement(s)'))).toBe('signature_validation');
    expect(classifyUpdateError(new Error("Error invoking remote method 'agentdock:desktop-update:install': Error: 更新包尚未下载完成"))).toBe('not_downloaded');
    expect(classifyUpdateError(new Error('net::ERR_CONNECTION_TIMED_OUT'))).toBe('network');
  });
});
