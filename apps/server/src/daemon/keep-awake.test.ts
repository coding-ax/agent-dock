import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  buildLinuxDbusKeepAwakeScript,
  buildWindowsKeepAwakeScript,
  KeepAwakeService,
  keepAwakeConfigKey,
  probeKeepAwakeEnvironment
} from './keep-awake.js';

interface FakeChildBehavior {
  spawnError?: Error;
  emitReady?: boolean;
  earlyExitCode?: number;
  earlyStderr?: string;
  neverReady?: boolean;
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  killed = false;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdinWritten = '';

  constructor(behavior: FakeChildBehavior = {}) {
    super();
    this.stdin.on('data', chunk => { this.stdinWritten += String(chunk); });
    queueMicrotask(() => {
      if (behavior.spawnError) {
        this.emit('error', behavior.spawnError);
        return;
      }
      this.emit('spawn');
      if (behavior.neverReady) return;
      if (behavior.earlyExitCode !== undefined) {
        if (behavior.earlyStderr) this.stderr.write(behavior.earlyStderr);
        this.exitCode = behavior.earlyExitCode;
        this.emit('exit', behavior.earlyExitCode, null);
        return;
      }
      if (behavior.emitReady !== false) {
        this.stdout.write('READY\n');
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit('exit', 0, null);
    return true;
  }
}

function memoryConfig() {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: string) => { store.set(key, value); })
  };
}

function decodeEncodedPowerShell(args: string[]): string {
  const idx = args.indexOf('-EncodedCommand');
  expect(idx).toBeGreaterThanOrEqual(0);
  const b64 = args[idx + 1];
  expect(b64).toBeTruthy();
  return Buffer.from(b64!, 'base64').toString('utf16le');
}

const makeService = (
  overrides: Partial<ConstructorParameters<typeof KeepAwakeService>[0]> = {},
  behaviorFactory?: (command: string, args: string[], callIndex: number) => FakeChildBehavior
) => {
  const config = memoryConfig();
  const children: FakeChild[] = [];
  const spawn = vi.fn((command: string, args: string[] = []) => {
    const behavior = behaviorFactory ? behaviorFactory(command, args, children.length) : {};
    const child = new FakeChild(behavior);
    children.push(child);
    return child;
  });
  return {
    config,
    children,
    spawn,
    service: new KeepAwakeService({
      platform: 'darwin',
      env: {},
      config,
      spawn: spawn as unknown as typeof import('node:child_process').spawn,
      daemonPid: 4321,
      exists: () => true,
      ...overrides
    })
  };
};

describe('KeepAwakeService — macOS (darwin)', () => {
  it('is unsupported when caffeinate is missing and never spawns', async () => {
    const noBinary = makeService({ platform: 'darwin', exists: () => false });
    expect(noBinary.service.status()).toMatchObject({
      supported: false,
      enabled: false,
      keepDisplay: false,
      keepDisplayActive: false,
      platform: 'darwin',
      reasonCode: 'missing_macos_helper',
      capabilities: { preventSleep: false, keepDisplay: false }
    });
    expect(noBinary.service.status().reason).not.toMatch(/caffeinate/i);
    await expect(noBinary.service.set({ enabled: true })).rejects.toThrow(/macOS/);
    expect(noBinary.spawn).not.toHaveBeenCalled();
  });

  it('starts caffeinate bound to the daemon pid and persists the preference', async () => {
    const { service: keepAwake, spawn, config, children } = makeService();
    const status = await keepAwake.set({ enabled: true });
    expect(spawn).toHaveBeenCalledWith('/usr/bin/caffeinate', ['-imsu', '-w', '4321'], { stdio: 'ignore' });
    expect(status).toMatchObject({
      supported: true,
      enabled: true,
      keepDisplay: false,
      keepDisplayActive: false,
      platform: 'darwin',
      backend: 'macos-caffeinate',
      capabilities: { preventSleep: true, keepDisplay: true }
    });
    expect(children).toHaveLength(1);
    expect(JSON.parse(config.store.get(keepAwakeConfigKey)!)).toEqual({ enabled: true, keepDisplay: false });
  });

  it('restarts with -d for screen-on and kills the process on disable', async () => {
    const { service: keepAwake, spawn, config, children } = makeService();
    await keepAwake.set({ enabled: true });
    const first = children[0];

    const withDisplay = await keepAwake.set({ keepDisplay: true });
    expect(first?.killed).toBe(true);
    expect(spawn).toHaveBeenLastCalledWith('/usr/bin/caffeinate', ['-imsu', '-d', '-w', '4321'], { stdio: 'ignore' });
    expect(withDisplay).toMatchObject({ enabled: true, keepDisplay: true, keepDisplayActive: true });
    expect(JSON.parse(config.store.get(keepAwakeConfigKey)!)).toEqual({ enabled: true, keepDisplay: true });

    const second = children[1];
    const off = await keepAwake.set({ enabled: false });
    expect(second?.killed).toBe(true);
    expect(off).toMatchObject({ supported: true, enabled: false, keepDisplay: true, keepDisplayActive: false });
    expect(JSON.parse(config.store.get(keepAwakeConfigKey)!)).toEqual({ enabled: false, keepDisplay: true });
  });

  it('restores a persisted selection on start and degrades gracefully when restore fails', async () => {
    const { service: keepAwake, spawn, config } = makeService();
    config.store.set(keepAwakeConfigKey, JSON.stringify({ enabled: true, keepDisplay: true }));
    await keepAwake.restore();
    expect(spawn).toHaveBeenCalledWith('/usr/bin/caffeinate', ['-imsu', '-d', '-w', '4321'], { stdio: 'ignore' });
    expect(keepAwake.status()).toMatchObject({ enabled: true, keepDisplay: true, keepDisplayActive: true });

    const failed = makeService({}, () => ({ spawnError: new Error('spawn EACCES') }));
    failed.config.store.set(keepAwakeConfigKey, JSON.stringify({ enabled: true, keepDisplay: false }));
    await expect(failed.service.restore()).resolves.toBeUndefined();
    expect(failed.spawn).toHaveBeenCalledTimes(1);
    expect(failed.service.status().enabled).toBe(false);
    expect(JSON.parse(failed.config.store.get(keepAwakeConfigKey)!)).toEqual({ enabled: false, keepDisplay: false });
  });

  it('releases the assertion on close, flips off on unexpected exit, and serializes rapid toggles', async () => {
    const { service: keepAwake, config, children } = makeService();
    await keepAwake.set({ enabled: true });
    keepAwake.close();
    expect(children[0]?.killed).toBe(true);
    expect(keepAwake.status().enabled).toBe(false);
    expect(JSON.parse(config.store.get(keepAwakeConfigKey)!)).toEqual({ enabled: true, keepDisplay: false });

    const crashCase = makeService();
    await crashCase.service.set({ enabled: true });
    crashCase.children[0]!.exitCode = 1;
    crashCase.children[0]!.emit('exit', 1, null);
    expect(crashCase.service.status().enabled).toBe(false);
    await Promise.resolve();
    expect(JSON.parse(crashCase.config.store.get(keepAwakeConfigKey)!)).toEqual({ enabled: false, keepDisplay: false });

    const rapid = makeService();
    await Promise.all([rapid.service.set({ enabled: true }), rapid.service.set({ keepDisplay: true })]);
    expect(rapid.service.status()).toMatchObject({ enabled: true, keepDisplay: true, keepDisplayActive: true });
    expect(rapid.children.filter(child => !child.killed)).toHaveLength(1);
  });
});

describe('KeepAwakeService — Windows (win32)', () => {
  const winSystemPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const winPwsh7 = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

  it('reports unsupported when neither powershell.exe nor pwsh.exe is present', async () => {
    const { service: keepAwake, spawn } = makeService({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      exists: () => false
    });
    expect(keepAwake.status()).toMatchObject({
      supported: false,
      platform: 'win32',
      reasonCode: 'missing_windows_helper',
      capabilities: { preventSleep: false, keepDisplay: false }
    });
    await expect(keepAwake.set({ enabled: true })).rejects.toThrow(/Windows/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('spawns hidden PowerShell with SetThreadExecutionState + PowerCreateRequest and switches display mode', async () => {
    const { service: keepAwake, spawn, children } = makeService({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      exists: path => path === winSystemPs,
      daemonPid: 9876
    });

    const sleepOnly = await keepAwake.set({ enabled: true });
    expect(sleepOnly).toMatchObject({
      supported: true,
      enabled: true,
      keepDisplay: false,
      keepDisplayActive: false,
      platform: 'win32',
      backend: 'windows-power-request',
      capabilities: { preventSleep: true, keepDisplay: true }
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd1, args1, opts1] = spawn.mock.calls[0]!;
    expect(cmd1).toBe(winSystemPs);
    expect(args1).toEqual(expect.arrayContaining(['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand']));
    expect(opts1).toMatchObject({ windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const script1 = decodeEncodedPowerShell(args1);
    expect(script1).toContain('SetThreadExecutionState');
    expect(script1).toContain('PowerCreateRequest');
    expect(script1).toContain('PowerRequestExecutionRequired');
    expect(script1).toContain('Process.GetProcessById(parentPid)');
    expect(script1).toContain('Run($false, 9876)');

    const withDisplay = await keepAwake.set({ keepDisplay: true });
    expect(withDisplay).toMatchObject({ enabled: true, keepDisplay: true, keepDisplayActive: true });
    expect(children[0]?.stdinWritten).toContain('EXIT');
    expect(children[0]?.killed).toBe(true);
    const [, args2] = spawn.mock.calls[1]!;
    const script2 = decodeEncodedPowerShell(args2);
    expect(script2).toContain('Run($true, 9876)');

    keepAwake.close();
    expect(children[1]?.stdinWritten).toContain('EXIT');
    expect(children[1]?.killed).toBe(true);
  });

  it('falls back to pwsh.exe when System32 powershell.exe is unavailable', async () => {
    const { service: keepAwake, spawn } = makeService({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      exists: path => path === winPwsh7
    });
    await keepAwake.set({ enabled: true });
    expect(spawn.mock.calls[0]?.[0]).toBe(winPwsh7);
  });

  it('fails cleanly on premature exit or READY timeout without leaving state enabled', async () => {
    const premature = makeService(
      {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows' },
        exists: path => path === winSystemPs
      },
      () => ({ earlyExitCode: 2, earlyStderr: 'SetThreadExecutionState failed\n' })
    );
    await expect(premature.service.set({ enabled: true })).rejects.toThrow(/SetThreadExecutionState failed/);
    expect(premature.service.status().enabled).toBe(false);

    const timedOut = makeService(
      {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows' },
        exists: path => path === winSystemPs,
        readyTimeoutMs: 30
      },
      () => ({ neverReady: true })
    );
    await expect(timedOut.service.set({ enabled: true })).rejects.toThrow(/超时/);
    expect(timedOut.children[0]?.killed).toBe(true);
    expect(timedOut.service.status().enabled).toBe(false);
  });

  it('generates valid C# 5 compatible script without permanently mutating powercfg', () => {
    const script = buildWindowsKeepAwakeScript({ keepDisplay: true, parentPid: 1234 });
    expect(script).not.toMatch(/powercfg/i);
    expect(script).toContain('ES_CONTINUOUS');
    expect(script).toContain('ES_SYSTEM_REQUIRED');
    expect(script).toContain('ES_DISPLAY_REQUIRED');
    expect(script).toContain('finally');
  });
});

describe('KeepAwakeService — Linux (GNOME / KDE / XFCE / Wayland / X11 / Headless)', () => {
  it('supports preventSleep only on headless systemd Linux servers and honestly disables keepDisplay', async () => {
    const { service: keepAwake, spawn, config } = makeService({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      exists: path => path === '/run/systemd/system' || path === '/usr/bin/systemd-inhibit' || path === '/bin/sh'
    });

    expect(keepAwake.status()).toMatchObject({
      supported: true,
      enabled: false,
      keepDisplay: false,
      keepDisplayActive: false,
      platform: 'linux',
      capabilities: {
        preventSleep: true,
        keepDisplay: false,
        keepDisplayReasonCode: 'linux_headless_no_display'
      }
    });

    const on = await keepAwake.set({ enabled: true });
    expect(on).toMatchObject({
      supported: true,
      enabled: true,
      keepDisplayActive: false,
      backend: 'linux-systemd-inhibit'
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[0]).toBe('/usr/bin/systemd-inhibit');
    expect(spawn.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['--what=sleep', '--mode=block', '/bin/sh', '-c']));

    // Explicit keepDisplay=true must be rejected honestly on headless Linux.
    await expect(keepAwake.set({ keepDisplay: true })).rejects.toThrow(/无桌面/);

    // Restore from persisted { enabled: true, keepDisplay: true } degrades gracefully to prevent-sleep only.
    const restored = makeService({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      exists: path => path === '/run/systemd/system' || path === '/usr/bin/systemd-inhibit' || path === '/bin/sh'
    });
    restored.config.store.set(keepAwakeConfigKey, JSON.stringify({ enabled: true, keepDisplay: true }));
    await restored.service.restore();
    expect(restored.service.status()).toMatchObject({
      supported: true,
      enabled: true,
      keepDisplay: true,
      keepDisplayActive: false,
      backend: 'linux-systemd-inhibit'
    });
    expect(restored.spawn.mock.calls[0]?.[1]).toContain('--what=sleep');
    expect(config.set).toHaveBeenCalled();
  });

  it('combines systemd-inhibit and gnome-session-inhibit on GNOME Wayland and cleans up sibling on crash', async () => {
    const { service: keepAwake, spawn, children } = makeService({
      platform: 'linux',
      env: {
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        PATH: '/usr/bin:/bin'
      },
      exists: path => [
        '/run/systemd/system',
        '/usr/bin/systemd-inhibit',
        '/usr/bin/gnome-session-inhibit',
        '/usr/bin/python3',
        '/bin/sh'
      ].includes(path)
    });

    // Sleep-only mode uses systemd-inhibit --what=sleep so screen can still dim.
    await keepAwake.set({ enabled: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[0]).toBe('/usr/bin/systemd-inhibit');
    expect(spawn.mock.calls[0]?.[1]).toContain('--what=sleep');

    // Enabling keepDisplay runs both systemd-inhibit --what=sleep:idle and gnome-session-inhibit --inhibit idle.
    const displayOn = await keepAwake.set({ keepDisplay: true });
    expect(displayOn).toMatchObject({
      enabled: true,
      keepDisplay: true,
      keepDisplayActive: true,
      backend: 'linux-systemd-and-desktop'
    });
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn.mock.calls[1]?.[0]).toBe('/usr/bin/systemd-inhibit');
    expect(spawn.mock.calls[1]?.[1]).toContain('--what=sleep:idle');
    expect(spawn.mock.calls[2]?.[0]).toBe('/usr/bin/gnome-session-inhibit');
    expect(spawn.mock.calls[2]?.[1]).toEqual(expect.arrayContaining(['--app-id', 'AgentDock', '--inhibit', 'idle']));

    // Unexpected crash of gnome-session-inhibit must tear down sibling systemd-inhibit too.
    const systemdChild = children[1]!;
    const gnomeChild = children[2]!;
    gnomeChild.exitCode = 1;
    gnomeChild.emit('exit', 1, null);
    expect(systemdChild.killed).toBe(true);
    expect(keepAwake.status().enabled).toBe(false);
  });

  it('falls back from gnome-session-inhibit failure to Python Session D-Bus inhibitor on GNOME', async () => {
    const { service: keepAwake, spawn } = makeService(
      {
        platform: 'linux',
        env: {
          DISPLAY: ':0',
          XDG_CURRENT_DESKTOP: 'GNOME',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          PATH: '/usr/bin:/bin'
        },
        exists: path => [
          '/run/systemd/system',
          '/usr/bin/systemd-inhibit',
          '/usr/bin/gnome-session-inhibit',
          '/usr/bin/python3',
          '/bin/sh'
        ].includes(path)
      },
      command => command.includes('gnome-session-inhibit')
        ? { earlyExitCode: 1, earlyStderr: 'gnome-session-inhibit failed' }
        : { emitReady: true }
    );

    const status = await keepAwake.set({ enabled: true, keepDisplay: true });
    expect(status).toMatchObject({
      enabled: true,
      keepDisplay: true,
      keepDisplayActive: true,
      backend: 'linux-systemd-and-desktop'
    });
    expect(spawn.mock.calls.map(c => c[0])).toEqual([
      '/usr/bin/systemd-inhibit',
      '/usr/bin/gnome-session-inhibit',
      '/usr/bin/python3'
    ]);
  });

  it('uses kde-inhibit on KDE Plasma and Python D-Bus on XFCE X11', async () => {
    const kde = makeService({
      platform: 'linux',
      env: {
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_CURRENT_DESKTOP: 'KDE',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        PATH: '/usr/bin:/bin'
      },
      exists: path => [
        '/run/systemd/system',
        '/usr/bin/systemd-inhibit',
        '/usr/bin/kde-inhibit',
        '/bin/sh'
      ].includes(path)
    });
    const kdeStatus = await kde.service.set({ enabled: true, keepDisplay: true });
    expect(kdeStatus).toMatchObject({ enabled: true, keepDisplayActive: true, backend: 'linux-systemd-and-desktop' });
    expect(kde.spawn.mock.calls[1]?.[0]).toBe('/usr/bin/kde-inhibit');
    expect(kde.spawn.mock.calls[1]?.[1]).toContain('--screenSaver');

    const xfce = makeService({
      platform: 'linux',
      env: {
        DISPLAY: ':0',
        XDG_CURRENT_DESKTOP: 'XFCE',
        XDG_RUNTIME_DIR: '/run/user/1000',
        PATH: '/usr/bin:/bin'
      },
      exists: path => [
        '/run/systemd/system',
        '/run/user/1000/bus',
        '/usr/bin/systemd-inhibit',
        '/usr/bin/python3',
        '/bin/sh'
      ].includes(path)
    });
    const xfceStatus = await xfce.service.set({ enabled: true, keepDisplay: true });
    expect(xfceStatus).toMatchObject({ enabled: true, keepDisplayActive: true, backend: 'linux-systemd-and-desktop' });
    expect(xfce.spawn.mock.calls[1]?.[0]).toBe('/usr/bin/python3');
    expect(xfce.spawn.mock.calls[1]?.[1]?.[2]).toContain('org.freedesktop.ScreenSaver');
  });

  it('supports non-systemd desktop Linux via desktop inhibitor and degrades cleanly in minimal headless containers', async () => {
    const nonSystemdDesktop = makeService({
      platform: 'linux',
      env: {
        DISPLAY: ':0',
        XDG_CURRENT_DESKTOP: 'XFCE',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        PATH: '/usr/bin:/bin'
      },
      systemdRuntime: false,
      exists: path => path === '/usr/bin/python3' || path === '/bin/sh'
    });
    const on = await nonSystemdDesktop.service.set({ enabled: true, keepDisplay: true });
    expect(on).toMatchObject({
      supported: true,
      enabled: true,
      keepDisplayActive: true,
      backend: 'linux-dbus-screensaver'
    });
    expect(nonSystemdDesktop.spawn.mock.calls[0]?.[1]?.[2]).toContain('PREVENT_SLEEP = True');
    expect(nonSystemdDesktop.spawn.mock.calls[0]?.[1]?.[2]).toContain('KEEP_DISPLAY = True');

    const container = makeService({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      systemdRuntime: false,
      exists: path => path === '/bin/sh'
    });
    expect(container.service.status()).toMatchObject({
      supported: false,
      reasonCode: 'missing_linux_inhibitor',
      capabilities: { preventSleep: false, keepDisplay: false }
    });
    await expect(container.service.set({ enabled: true })).rejects.toThrow(/Linux/);
  });

  it('honestly reports keepDisplay unavailable on GNOME if only systemd-inhibit is present', () => {
    const probe = probeKeepAwakeEnvironment({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'GNOME', PATH: '/usr/bin:/bin' },
      exists: path => path === '/run/systemd/system' || path === '/usr/bin/systemd-inhibit' || path === '/bin/sh'
    });
    expect(probe.supported).toBe(true);
    expect(probe.capabilities).toMatchObject({
      preventSleep: true,
      keepDisplay: false,
      keepDisplayReasonCode: 'linux_display_inhibitor_unavailable'
    });
  });

  it('builds Linux D-Bus script without mutating gsettings or xset', () => {
    const script = buildLinuxDbusKeepAwakeScript({ preventSleep: true, keepDisplay: true });
    expect(script).not.toMatch(/gsettings|xset|xfconf-query/i);
    expect(script).toContain('org.freedesktop.ScreenSaver');
    expect(script).toContain('org.gnome.SessionManager');
    expect(script).toContain('org.freedesktop.portal.Inhibit');
    expect(script).toContain('UnInhibit');
  });

  it('verifies real POSIX sh READY + stdin EOF immediate exit lifecycle', async () => {
    if (process.platform === 'win32') return;
    const child = realSpawn('/bin/sh', ['-c', 'printf "READY\\n"; while IFS= read -r line; do [ "$line" = "EXIT" ] && break; done'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const gotReady = await new Promise<boolean>((resolve, reject) => {
      let buf = '';
      child.once('error', reject);
      child.stdout.on('data', chunk => {
        buf += String(chunk);
        if (buf.includes('READY\n')) resolve(true);
      });
    });
    expect(gotReady).toBe(true);
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    child.stdin.end();
    expect(await exited).toBe(0);
  });
});

describe('KeepAwakeService — Electron Desktop Bridge & Unsupported OS', () => {
  it('delegates to authenticated loopback desktop powerSaveBlocker bridge across platforms', async () => {
    const requests: Array<{ url: string; method?: string; auth?: string; body?: unknown }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        method: init?.method,
        auth: headers.get('authorization') ?? undefined,
        body: init?.body ? JSON.parse(String(init.body)) : undefined
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const { service: keepAwake, spawn } = makeService({
      platform: 'win32',
      env: {
        AGENTDOCK_DESKTOP_KEEP_AWAKE_URL: 'http://127.0.0.1:49999',
        AGENTDOCK_DESKTOP_KEEP_AWAKE_TOKEN: 'secret-token-xyz'
      },
      exists: () => false,
      fetch: fakeFetch as unknown as typeof globalThis.fetch
    });

    const on = await keepAwake.set({ enabled: true });
    expect(spawn).not.toHaveBeenCalled();
    expect(on).toMatchObject({
      supported: true,
      enabled: true,
      keepDisplay: false,
      keepDisplayActive: false,
      backend: 'electron-power-save-blocker',
      capabilities: { preventSleep: true, keepDisplay: true }
    });

    const displayOn = await keepAwake.set({ keepDisplay: true });
    expect(displayOn).toMatchObject({ enabled: true, keepDisplay: true, keepDisplayActive: true });

    await keepAwake.set({ enabled: false });
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:49999/apply', method: 'POST', auth: 'Bearer secret-token-xyz', body: { enabled: true, keepDisplay: false } },
      { url: 'http://127.0.0.1:49999/apply', method: 'POST', auth: 'Bearer secret-token-xyz', body: { enabled: true, keepDisplay: true } },
      { url: 'http://127.0.0.1:49999/release', method: 'POST', auth: 'Bearer secret-token-xyz', body: undefined }
    ]);
  });

  it('ignores non-loopback desktop bridge URLs (SSRF guard) and marks unknown platforms unsupported', async () => {
    const probed = probeKeepAwakeEnvironment({
      platform: 'freebsd',
      env: {
        AGENTDOCK_DESKTOP_KEEP_AWAKE_URL: 'http://192.168.1.9:9999',
        AGENTDOCK_DESKTOP_KEEP_AWAKE_TOKEN: 'token'
      },
      exists: () => true
    });
    expect(probed.desktopBridge).toBeUndefined();
    expect(probed.supported).toBe(false);
    expect(probed.reasonCode).toBe('unsupported_platform');
  });
});
