import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeHerdrHealth } from './catalog.js';
import {
  getHerdrAutoInstallSupport,
  HerdrInstallerManager,
  installHerdrBinary,
  parseSha256Sums,
  resolveHerdrBinary,
  resolveLatestHerdrRelease,
  resolveManagedHerdrBinaryPath
} from './installer.js';

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeHerdrScript(version: string, exitCode = 0): Buffer {
  const script = exitCode === 0
    ? `#!/bin/sh\necho "herdr ${version}"\nexit 0\n`
    : `#!/bin/sh\necho "broken binary" >&2\nexit ${exitCode}\n`;
  return Buffer.from(script, 'utf8');
}

interface StartedServer {
  baseUrl: string;
  close(): Promise<void>;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<StartedServer> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock HTTP server');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
  };
}

describe('Herdr managed binary discovery & auto-installer', () => {
  const cleanupDirs: string[] = [];
  const servers: StartedServer[] = [];

  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()!.close().catch(() => undefined);
    }
    while (cleanupDirs.length) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('resolves binary priority: configured -> system PATH / standard dirs -> AgentDock managed path -> none', () => {
    const root = makeTempDir('herdr-resolve-');
    const homeDir = join(root, 'home');
    const sysDir = join(root, 'sysbin');
    const stdDir = join(root, 'stdbin');
    const customBin = join(root, 'custom', 'my-herdr');
    const managedBin = resolveManagedHerdrBinaryPath({ homeDir, env: {} });

    mkdirSync(sysDir, { recursive: true });
    mkdirSync(stdDir, { recursive: true });
    mkdirSync(join(root, 'custom'), { recursive: true });
    mkdirSync(join(homeDir, '.agentdock', 'bin'), { recursive: true });

    const writeExec = (p: string) => {
      writeFileSync(p, makeFakeHerdrScript('0.9.5'));
      chmodSync(p, 0o755);
    };

    // 1. None installed
    const none = resolveHerdrBinary({
      env: { PATH: sysDir, HOME: homeDir },
      homeDir,
      standardSearchDirs: [stdDir]
    });
    expect(none.found).toBe(false);
    expect(none.source).toBe('none');
    expect(none.managedBinaryPath).toBe(managedBin);

    // 2. Managed binary discovered automatically when PATH/standard dirs are empty
    writeExec(managedBin);
    const managed = resolveHerdrBinary({
      env: { PATH: sysDir, HOME: homeDir },
      homeDir,
      standardSearchDirs: [stdDir]
    });
    expect(managed).toMatchObject({
      found: true,
      source: 'managed',
      resolvedPath: managedBin,
      managedBinaryPath: managedBin
    });

    // 3. Standard dir beats managed
    const stdBin = join(stdDir, 'herdr');
    writeExec(stdBin);
    const fromStd = resolveHerdrBinary({
      env: { PATH: sysDir, HOME: homeDir },
      homeDir,
      standardSearchDirs: [stdDir]
    });
    expect(fromStd).toMatchObject({ found: true, source: 'system', resolvedPath: stdBin });

    // 4. System PATH beats standard & managed
    const sysBin = join(sysDir, 'herdr');
    writeExec(sysBin);
    const fromPath = resolveHerdrBinary({
      env: { PATH: sysDir, HOME: homeDir },
      homeDir,
      standardSearchDirs: [stdDir]
    });
    expect(fromPath).toMatchObject({ found: true, source: 'system', resolvedPath: sysBin });

    // 5. Explicit configured binaryPath beats system PATH & managed
    writeExec(customBin);
    const fromConfigured = resolveHerdrBinary({
      binaryPath: customBin,
      env: { PATH: sysDir, HOME: homeDir },
      homeDir,
      standardSearchDirs: [stdDir]
    });
    expect(fromConfigured).toMatchObject({ found: true, source: 'configured', resolvedPath: customBin });

    // 6. AGENTDOCK_HOME redirects managed path cleanly without touching ~/.agentdock
    const isolatedHome = join(root, 'isolated-agentdock-home');
    expect(resolveManagedHerdrBinaryPath({ env: { AGENTDOCK_HOME: isolatedHome } })).toBe(join(isolatedHome, 'bin', 'herdr'));
  });

  it('matches official release assets for darwin arm64/x64 & linux x64/arm64 and rejects unsupported platforms', async () => {
    const manifest = {
      version: '0.9.5',
      assets: {
        'macos-aarch64': '/dl/herdr-macos-aarch64',
        'macos-x86_64': '/dl/herdr-macos-x86_64',
        'linux-x86_64': '/dl/herdr-linux-x86_64',
        'linux-aarch64': '/dl/herdr-linux-aarch64'
      },
      sha256: {
        'macos-aarch64': 'a'.repeat(64),
        'macos-x86_64': 'b'.repeat(64),
        'linux-x86_64': 'c'.repeat(64),
        'linux-aarch64': 'd'.repeat(64)
      }
    };
    const srv = await startMockServer((req, res) => {
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(manifest));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    const cases: Array<{ platform: NodeJS.Platform; arch: string; expectedFile: string; expectedSha: string }> = [
      { platform: 'darwin', arch: 'arm64', expectedFile: 'herdr-macos-aarch64', expectedSha: 'a'.repeat(64) },
      { platform: 'darwin', arch: 'x64', expectedFile: 'herdr-macos-x86_64', expectedSha: 'b'.repeat(64) },
      { platform: 'linux', arch: 'x64', expectedFile: 'herdr-linux-x86_64', expectedSha: 'c'.repeat(64) },
      { platform: 'linux', arch: 'arm64', expectedFile: 'herdr-linux-aarch64', expectedSha: 'd'.repeat(64) }
    ];
    for (const c of cases) {
      const resolved = await resolveLatestHerdrRelease({ platform: c.platform, arch: c.arch, baseUrl: srv.baseUrl });
      expect(resolved.version).toBe('0.9.5');
      expect(resolved.assetName).toBe(c.expectedFile);
      expect(resolved.expectedSha256).toBe(c.expectedSha);
      expect(resolved.archiveFormat).toBe('raw');
    }

    // Unsupported platforms (Windows, ia32, Termux/Android)
    expect(getHerdrAutoInstallSupport({ platform: 'win32', arch: 'x64' })).toMatchObject({
      canAutoInstall: false,
      reason: expect.stringContaining('Windows')
    });
    expect(getHerdrAutoInstallSupport({ platform: 'darwin', arch: 'ia32' })).toMatchObject({
      canAutoInstall: false
    });
    expect(getHerdrAutoInstallSupport({ platform: 'linux', arch: 'arm64', env: { TERMUX_VERSION: '0.118' } })).toMatchObject({
      canAutoInstall: false,
      reason: expect.stringContaining('Android')
    });
    await expect(installHerdrBinary({ platform: 'win32', arch: 'x64', baseUrl: srv.baseUrl })).rejects.toThrow(/Windows/i);
  });

  it('installs raw binary from manifest with SHA-256 verification, --version check, atomic upgrade, and zero temp residue', async () => {
    const root = makeTempDir('herdr-install-manifest-');
    const agentDockHome = join(root, 'ad-home');
    let currentVersion = '0.9.4';
    let currentPayload = makeFakeHerdrScript(currentVersion);
    let downloadHits = 0;

    const srv = await startMockServer((req, res) => {
      if (req.url === '/latest.json') {
        const digest = sha256Hex(currentPayload);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: currentVersion,
          assets: {
            'macos-aarch64': '/bin/herdr',
            'macos-x86_64': '/bin/herdr',
            'linux-x86_64': '/bin/herdr',
            'linux-aarch64': '/bin/herdr'
          },
          sha256: {
            'macos-aarch64': digest,
            'macos-x86_64': digest,
            'linux-x86_64': digest,
            'linux-aarch64': digest
          }
        }));
        return;
      }
      if (req.url === '/bin/herdr') {
        downloadHits += 1;
        res.writeHead(200, { 'content-length': String(currentPayload.length) });
        res.end(currentPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    const phases: string[] = [];
    const env = { AGENTDOCK_HOME: agentDockHome, PATH: '/usr/bin:/bin' };
    const first = await installHerdrBinary({
      env,
      baseUrl: srv.baseUrl,
      onProgress: update => phases.push(update.phase)
    });

    const targetPath = join(agentDockHome, 'bin', 'herdr');
    expect(first.installedPath).toBe(targetPath);
    expect(first.version).toBe('herdr 0.9.4');
    expect(first.verifiedSha256).toBe(true);
    expect(first.alreadyInstalled).toBe(false);
    expect(downloadHits).toBe(1);
    expect(phases).toEqual(expect.arrayContaining(['resolving', 'downloading', 'extracting', 'verifying', 'completed']));
    // Zero leftover staging directories
    expect(readdirSync(join(agentDockHome, 'bin'))).toEqual(['herdr']);

    // probeHerdrHealth auto-discovers managed binary cleanly!
    const probe = await probeHerdrHealth({
      env: { ...env, HOME: root },
      standardSearchDirs: []
    });
    expect(probe.binaryFound).toBe(true);
    expect(probe.binarySource).toBe('managed');
    expect(probe.resolvedBinaryPath).toBe(targetPath);
    expect(probe.binaryVersion).toBe('herdr 0.9.4');
    expect(probe.canAutoInstall).toBe(true);

    // Calling again without force returns fast without network download
    const skipped = await installHerdrBinary({ env, baseUrl: srv.baseUrl, force: false });
    expect(skipped.alreadyInstalled).toBe(true);
    expect(downloadHits).toBe(1);

    // Upgrading with force=true atomically replaces with v0.9.5
    currentVersion = '0.9.5';
    currentPayload = makeFakeHerdrScript('0.9.5');
    const upgraded = await installHerdrBinary({ env, baseUrl: srv.baseUrl, force: true });
    expect(upgraded.alreadyInstalled).toBe(false);
    expect(upgraded.version).toBe('herdr 0.9.5');
    expect(downloadHits).toBe(2);
    expect(readdirSync(join(agentDockHome, 'bin'))).toEqual(['herdr']);
  });

  it('supports GitHub Releases API fallback with .tar.gz archive extraction and SHA256SUMS verification', async () => {
    const root = makeTempDir('herdr-install-tar-');
    const agentDockHome = join(root, 'ad-home');
    const pkgDir = join(root, 'pkg', 'herdr-v0.9.5');
    mkdirSync(pkgDir, { recursive: true });
    const rawBin = join(pkgDir, 'herdr');
    writeFileSync(rawBin, makeFakeHerdrScript('0.9.5-tar'));
    chmodSync(rawBin, 0o755);

    const archivePath = join(root, 'herdr-darwin-arm64.tar.gz');
    const tarCreate = spawnSync('tar', ['-czf', archivePath, '-C', join(root, 'pkg'), 'herdr-v0.9.5']);
    expect(tarCreate.status).toBe(0);
    const archiveBuf = readFileSync(archivePath);
    const archiveSha = sha256Hex(archiveBuf);

    const targetAssetName = process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'herdr-darwin-arm64.tar.gz' : 'herdr-darwin-x64.tar.gz')
      : (process.arch === 'arm64' ? 'herdr-linux-arm64.tar.gz' : 'herdr-linux-x64.tar.gz');

    const srv = await startMockServer((req, res) => {
      if (req.url === '/repos/herdrdev/herdr/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v0.9.5',
          assets: [
            { name: targetAssetName, browser_download_url: `/assets/${targetAssetName}` },
            { name: 'SHA256SUMS', browser_download_url: '/assets/SHA256SUMS' }
          ]
        }));
        return;
      }
      if (req.url === `/assets/${targetAssetName}`) {
        res.writeHead(200, { 'content-length': String(archiveBuf.length) });
        res.end(archiveBuf);
        return;
      }
      if (req.url === '/assets/SHA256SUMS') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`${archiveSha}  ./${targetAssetName}\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    const res = await installHerdrBinary({
      env: { AGENTDOCK_HOME: agentDockHome },
      baseUrl: srv.baseUrl
    });
    expect(res.version).toBe('herdr 0.9.5-tar');
    expect(res.verifiedSha256).toBe(true);
    expect(existsSync(res.installedPath)).toBe(true);
    expect(readdirSync(join(agentDockHome, 'bin'))).toEqual(['herdr']);
    expect(parseSha256Sums(`${archiveSha} *${targetAssetName}\n`, targetAssetName)).toBe(archiveSha);
  });

  it('rejects tampered SHA-256 checksums and failing --version binaries without corrupting existing install or leaving temp files', async () => {
    const root = makeTempDir('herdr-install-fail-');
    const agentDockHome = join(root, 'ad-home');
    const binDir = join(agentDockHome, 'bin');
    mkdirSync(binDir, { recursive: true });
    const existingBin = join(binDir, 'herdr');
    const originalContent = makeFakeHerdrScript('0.9.3-good');
    writeFileSync(existingBin, originalContent);
    chmodSync(existingBin, 0o755);

    let mode: 'bad-sha' | 'bad-exec' = 'bad-sha';
    const badExecBuf = makeFakeHerdrScript('0.9.5-bad', 1);

    const srv = await startMockServer((req, res) => {
      if (req.url === '/latest.json') {
        const digest = mode === 'bad-sha' ? '0'.repeat(64) : sha256Hex(badExecBuf);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '0.9.5',
          assets: {
            'macos-aarch64': '/bin/herdr',
            'macos-x86_64': '/bin/herdr',
            'linux-x86_64': '/bin/herdr',
            'linux-aarch64': '/bin/herdr'
          },
          sha256: {
            'macos-aarch64': digest,
            'macos-x86_64': digest,
            'linux-x86_64': digest,
            'linux-aarch64': digest
          }
        }));
        return;
      }
      if (req.url === '/bin/herdr') {
        res.writeHead(200, { 'content-length': String(badExecBuf.length) });
        res.end(badExecBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    // 1. Tampered SHA-256 rejected
    await expect(installHerdrBinary({
      env: { AGENTDOCK_HOME: agentDockHome },
      baseUrl: srv.baseUrl,
      force: true
    })).rejects.toThrow(/SHA-256 checksum mismatch/i);
    expect(readFileSync(existingBin)).toEqual(originalContent);
    expect(readdirSync(binDir)).toEqual(['herdr']);

    // 2. Valid SHA-256 but broken --version rejected
    mode = 'bad-exec';
    await expect(installHerdrBinary({
      env: { AGENTDOCK_HOME: agentDockHome },
      baseUrl: srv.baseUrl,
      force: true
    })).rejects.toThrow(/failed self-check/i);
    expect(readFileSync(existingBin)).toEqual(originalContent);
    expect(readdirSync(binDir)).toEqual(['herdr']);
  });

  it('enforces single-flight concurrency lock and reports live progress via HerdrInstallerManager', async () => {
    const root = makeTempDir('herdr-singleflight-');
    const agentDockHome = join(root, 'ad-home');
    const payload = makeFakeHerdrScript('0.9.5-lock');
    const digest = sha256Hex(payload);
    let downloadCalls = 0;

    const srv = await startMockServer((req, res) => {
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '0.9.5',
          assets: {
            'macos-aarch64': '/bin/herdr',
            'macos-x86_64': '/bin/herdr',
            'linux-x86_64': '/bin/herdr',
            'linux-aarch64': '/bin/herdr'
          },
          sha256: {
            'macos-aarch64': digest,
            'macos-x86_64': digest,
            'linux-x86_64': digest,
            'linux-aarch64': digest
          }
        }));
        return;
      }
      if (req.url === '/bin/herdr') {
        downloadCalls += 1;
        res.writeHead(200, { 'content-length': String(payload.length) });
        setTimeout(() => res.end(payload), 60);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    const manager = new HerdrInstallerManager();
    expect(manager.getStatus()).toEqual({ phase: 'idle', inProgress: false });

    const env = { AGENTDOCK_HOME: agentDockHome };
    const p1 = manager.install({ env, baseUrl: srv.baseUrl });
    const p2 = manager.install({ env, baseUrl: srv.baseUrl });
    const p3 = manager.install({ env, baseUrl: srv.baseUrl });

    expect(manager.getStatus().inProgress).toBe(true);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(downloadCalls).toBe(1);
    expect(r1.installedPath).toBe(r2.installedPath);
    expect(r2.installedPath).toBe(r3.installedPath);
    expect(manager.getStatus()).toMatchObject({
      phase: 'completed',
      inProgress: false,
      progress: 100,
      installedVersion: 'herdr 0.9.5-lock'
    });
  });
});
