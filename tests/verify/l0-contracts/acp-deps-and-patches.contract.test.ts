import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REQUIRE_ARTIFACTS = process.env.VERIFY_REQUIRE_BUILD_ARTIFACTS === '1';
const acpClientRequire = createRequire(resolve(REPO_ROOT, 'packages/acp-client/package.json'));
const serverRequire = createRequire(resolve(REPO_ROOT, 'apps/server/package.json'));

const CORE_ACP_PACKAGES = [
  'acpx',
  '@agentclientprotocol/sdk',
  '@agentclientprotocol/claude-agent-acp',
  '@agentclientprotocol/codex-acp'
] as const;

interface PackageJson {
  version: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relPath), 'utf8')) as T;
}

function parsePatchedDependencies(workspaceYaml: string): Array<{ spec: string; pkgName: string; version: string; patchRelPath: string }> {
  const lines = workspaceYaml.split(/\r?\n/);
  const result: Array<{ spec: string; pkgName: string; version: string; patchRelPath: string }> = [];
  let inSection = false;
  for (const rawLine of lines) {
    if (/^patchedDependencies:\s*$/.test(rawLine)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^\S/.test(rawLine) && rawLine.trim() !== '') break;
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^["']?([^"':]+)["']?\s*:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
      if (!match) continue;
      const spec = match[1]!;
      const patchRelPath = match[2]!;
      const atIdx = spec.lastIndexOf('@');
      if (atIdx <= 0) continue;
      const pkgName = spec.slice(0, atIdx);
      const version = spec.slice(atIdx + 1);
      result.push({ spec, pkgName, version, patchRelPath });
    }
  }
  return result;
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function readInstalledPackageVersion(requireFn: NodeJS.Require, pkgName: string): string {
  try {
    const pkgJsonPath = requireFn.resolve(`${pkgName}/package.json`);
    return (JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as PackageJson).version;
  } catch {
    let dir = dirname(requireFn.resolve(pkgName));
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as PackageJson & { name?: string };
        if (parsed.name === pkgName && typeof parsed.version === 'string') return parsed.version;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    throw new Error(`Could not locate installed package.json for ${pkgName}`);
  }
}

describe('L0 contract: ACP dependencies synchronization & runtime patch probes', () => {
  it('keeps core ACP package versions strictly synchronized between packages/acp-client and apps/server', () => {
    const acpPkg = readJson<PackageJson>('packages/acp-client/package.json');
    const serverPkg = readJson<PackageJson>('apps/server/package.json');

    for (const pkgName of CORE_ACP_PACKAGES) {
      const acpVer = acpPkg.dependencies?.[pkgName];
      const serverVer = serverPkg.dependencies?.[pkgName] ?? serverPkg.devDependencies?.[pkgName];
      expect(acpVer, `packages/acp-client/package.json missing dependency ${pkgName}`).toBeTruthy();
      expect(serverVer, `apps/server/package.json missing dependency/devDependency ${pkgName}`).toBeTruthy();
      expect(
        serverVer,
        `Version drift for ${pkgName}: packages/acp-client has "${acpVer}", apps/server has "${serverVer}"`
      ).toBe(acpVer);

      // Verify installed version in node_modules matches the declared exact version
      const installedVersion = readInstalledPackageVersion(acpClientRequire, pkgName);
      expect(installedVersion, `Installed version of ${pkgName} drifted from declared ${acpVer}`).toBe(acpVer);
    }
  });

  it('dynamically validates every patchedDependencies entry in pnpm-workspace.yaml against installed packages and patches/', () => {
    const workspaceYaml = readFileSync(resolve(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8');
    const entries = parsePatchedDependencies(workspaceYaml);
    expect(entries.length).toBeGreaterThanOrEqual(2);

    const declaredPatchFiles = new Set<string>();
    for (const entry of entries) {
      const fullPatchPath = resolve(REPO_ROOT, entry.patchRelPath);
      expect(existsSync(fullPatchPath), `Missing patch file declared in pnpm-workspace.yaml: ${entry.patchRelPath}`).toBe(true);
      declaredPatchFiles.add(entry.patchRelPath);

      let resolvedPkgJson: string;
      try {
        resolvedPkgJson = acpClientRequire.resolve(`${entry.pkgName}/package.json`);
      } catch {
        resolvedPkgJson = serverRequire.resolve(`${entry.pkgName}/package.json`);
      }
      const installed = JSON.parse(readFileSync(resolvedPkgJson, 'utf8')) as PackageJson;
      expect(
        installed.version,
        `Patched dependency ${entry.spec} does not match installed version ${installed.version}`
      ).toBe(entry.version);
    }

    // Ensure no orphan stale *.patch files linger in patches/
    const patchesDir = resolve(REPO_ROOT, 'patches');
    const onDiskPatches = readdirSync(patchesDir)
      .filter(name => name.endsWith('.patch'))
      .map(name => `patches/${name}`);
    for (const diskPatch of onDiskPatches) {
      expect(
        declaredPatchFiles.has(diskPatch),
        `Orphan patch file ${diskPatch} is not referenced in pnpm-workspace.yaml`
      ).toBe(true);
    }
  });

  it('proves acpx control-plane 20s timeout cap patch is live at runtime', async () => {
    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l0-ctrl-timeout-'));
    tempDirs.push(cwd);

    const createRt = (timeoutMs?: number) => acpxRuntime.createAcpRuntime({
      cwd,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({ overrides: { mock: [process.execPath] } }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail',
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    });

    const longRt = createRt(600_000);
    const defaultRt = createRt();
    const shortRt = createRt(350);
    try {
      expect((await longRt.getManager()).resolveControlTimeoutMs()).toBe(20_000);
      expect((await defaultRt.getManager()).resolveControlTimeoutMs()).toBe(20_000);
      expect((await shortRt.getManager()).resolveControlTimeoutMs()).toBe(350);
    } finally {
      await Promise.all([longRt.shutdown(), defaultRt.shutdown(), shortRt.shutdown()]);
    }
  });

  it('proves acpx claude-acp.mjs recognition & codex-acp.mjs 4000ms close-grace patches work at runtime', async () => {
    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l0-adapter-patches-'));
    tempDirs.push(cwd);

    // 1. Runtime behavioral probe for claude-acp.mjs recognition (injects _meta.claudeCode.options.settingSources)
    const claudeScript = join(cwd, 'claude-acp.mjs');
    const claudeLog = join(cwd, 'claude-ops.jsonl');
    await writeFile(claudeScript, `import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ method, params }) + '\\n');
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'probe-claude' } });
});`, 'utf8');
    await chmod(claudeScript, 0o755);

    const claudeRt = acpxRuntime.createAcpRuntime({
      cwd,
      timeoutMs: 10_000,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'claude-state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({ overrides: { mock: [process.execPath, claudeScript] } }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail'
    });
    try {
      const handle = await claudeRt.ensureSession({ sessionKey: 'l0-claude-probe', agent: 'mock', mode: 'persistent', cwd });
      await claudeRt.close({ handle, reason: 'probe-done' });
    } finally {
      await claudeRt.shutdown();
    }
    const claudeOps = (await readFile(claudeLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const claudeInit = claudeOps.find((op: { method: string }) => op.method === 'initialize');
    expect(claudeInit, 'expected initialize request in claude-acp probe').toBeDefined();
    expect(Object.hasOwn(claudeInit?.params ?? {}, 'clientInfo')).toBe(false);
    const claudeNew = claudeOps.find((op: { method: string }) => op.method === 'session/new');
    expect(claudeNew?.params?._meta?.claudeCode?.options?.settingSources).toEqual(
      expect.arrayContaining(['project', 'local'])
    );

    // 2. Runtime behavioral probe for codex-acp.mjs 4000ms stdin-end close grace:
    //    Default acpx stdin-end grace is 100ms; a script that waits 450ms after stdin EOF
    //    to flush state only survives cleanly when the 4000ms codex-acp.mjs patch is active.
    const codexScript = join(cwd, 'codex-acp.mjs');
    const flushMarker = join(cwd, 'codex-flushed.txt');
    await writeFile(codexScript, `import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'probe-codex' } });
});
rl.on('close', () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(flushMarker)}, 'flushed-cleanly', 'utf8');
    process.exit(0);
  }, 450);
});`, 'utf8');

    const codexRt = acpxRuntime.createAcpRuntime({
      cwd,
      timeoutMs: 10_000,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'codex-state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({ overrides: { mock: [process.execPath, codexScript] } }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail'
    });
    try {
      const handle = await codexRt.ensureSession({ sessionKey: 'l0-codex-grace-probe', agent: 'mock', mode: 'persistent', cwd });
      await codexRt.close({ handle, reason: 'grace-probe' });
    } finally {
      await codexRt.shutdown();
    }
    expect(existsSync(flushMarker), 'codex-acp.mjs child was killed before completing 450ms stdin-end flush (4000ms close grace patch missing?)').toBe(true);
    expect(await readFile(flushMarker, 'utf8')).toBe('flushed-cleanly');
  });

  it('proves @larksuiteoapi/node-sdk reconnect cap & exponential backoff patch is live in node_modules and vendored CJS', () => {
    const verifyLarkModule = (sdk: any, label: string) => {
      expect(typeof sdk.WSClient, `${label}: missing WSClient`).toBe('function');
      const client = new sdk.WSClient({
        appId: 'cli_l0_probe',
        appSecret: 'sec_l0_probe',
        wsConfig: {
          reconnectMaxAttempts: 3,
          reconnectBaseIntervalMs: 500,
          reconnectMaxIntervalMs: 4000,
          reconnectMultiplier: 2
        }
      });
      expect(typeof client.applyReconnectOverrides, `${label}: missing patched applyReconnectOverrides()`).toBe('function');
      expect(typeof client.reconnectDelayMs, `${label}: missing patched reconnectDelayMs()`).toBe('function');
      expect(client.reconnectDelayMs(1, 500), `${label}: attempt 1 backoff`).toBe(500);
      expect(client.reconnectDelayMs(2, 500), `${label}: attempt 2 backoff`).toBe(1000);
      expect(client.reconnectDelayMs(3, 500), `${label}: attempt 3 backoff`).toBe(2000);
      expect(client.reconnectDelayMs(6, 500), `${label}: capped backoff`).toBe(4000);
      const ws = client.wsConfig.getWS();
      expect(ws.reconnectCount, `${label}: reconnectCount override`).toBe(3);
      expect(ws.reconnectInterval, `${label}: reconnectInterval override`).toBe(500);
    };

    verifyLarkModule(serverRequire('@larksuiteoapi/node-sdk'), 'workspace @larksuiteoapi/node-sdk');

    const vendoredLarkPath = resolve(REPO_ROOT, 'apps/server/dist/vendor/lark-sdk.cjs');
    if (!existsSync(vendoredLarkPath)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing required build artifact: ${vendoredLarkPath}. Run "pnpm build" first.`);
      }
      return;
    }
    verifyLarkModule(serverRequire(vendoredLarkPath), 'dist/vendor/lark-sdk.cjs');
  });

  it('loads dist/vendor/lark-sdk.cjs without NODE_PATH in strict pnpm layout and preserves reconnect patches (#206)', async () => {
    const vendoredLarkPath = resolve(REPO_ROOT, 'apps/server/dist/vendor/lark-sdk.cjs');
    if (!existsSync(vendoredLarkPath)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing required build artifact: ${vendoredLarkPath}. Run "pnpm build" first.`);
      }
      return;
    }

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.NODE_PATH;

    const probeScript = `
      const sdk = require(process.argv[1]);
      for (const name of ['WSClient', 'EventDispatcher', 'LoggerLevel', 'registerApp', 'Client']) {
        if (!(name in sdk)) throw new Error('Missing export: ' + name);
      }
      const httpClient = new sdk.Client({ appId: 'cli_l0_probe', appSecret: 'sec_l0_probe' });
      if (!httpClient || typeof httpClient.httpInstance !== 'function') {
        throw new Error('Client missing axios-backed httpInstance');
      }
      const wsClient = new sdk.WSClient({
        appId: 'cli_l0_probe',
        appSecret: 'sec_l0_probe',
        wsConfig: {
          reconnectMaxAttempts: 3,
          reconnectBaseIntervalMs: 500,
          reconnectMaxIntervalMs: 4000,
          reconnectMultiplier: 2
        }
      });
      if (typeof wsClient.applyReconnectOverrides !== 'function' || typeof wsClient.reconnectDelayMs !== 'function') {
        throw new Error('Missing patched WSClient reconnect methods');
      }
      if (
        wsClient.reconnectDelayMs(1, 500) !== 500
        || wsClient.reconnectDelayMs(2, 500) !== 1000
        || wsClient.reconnectDelayMs(3, 500) !== 2000
        || wsClient.reconnectDelayMs(6, 500) !== 4000
      ) {
        throw new Error('Unexpected patched reconnectDelayMs schedule');
      }
      const ws = wsClient.wsConfig.getWS();
      if (ws.reconnectCount !== 3 || ws.reconnectInterval !== 500) {
        throw new Error('Unexpected wsConfig overrides: ' + JSON.stringify(ws));
      }
      process.stdout.write('LARK_VENDOR_ISOLATED_OK');
    `;

    const runIsolatedProbe = (targetPath: string, extraNodeArgs: string[], label: string) => {
      const res = spawnSync(process.execPath, [...extraNodeArgs, '-e', probeScript, targetPath], {
        cwd: tmpdir(),
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 15_000
      });
      expect(
        res.status,
        `${label} failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`
      ).toBe(0);
      expect(res.stdout, `${label} missing probe marker`).toContain('LARK_VENDOR_ISOLATED_OK');
    };

    // 1. Direct load from workspace build output with NODE_PATH stripped (default & --preserve-symlinks)
    runIsolatedProbe(vendoredLarkPath, [], 'workspace dist/vendor/lark-sdk.cjs (no NODE_PATH)');
    runIsolatedProbe(
      vendoredLarkPath,
      ['--preserve-symlinks'],
      'workspace dist/vendor/lark-sdk.cjs (no NODE_PATH, --preserve-symlinks)'
    );

    // 2. Detached strict-pnpm simulation in tmpdir where ONLY the direct dep symlink
    //    @larksuiteoapi/node-sdk exists (no hoisted axios/qs/lodash/ws/protobufjs).
    const isolatedRoot = await mkdtemp(join(tmpdir(), 'ad-l0-lark-strict-'));
    tempDirs.push(isolatedRoot);
    const isolatedVendorDir = join(isolatedRoot, 'dist', 'vendor');
    const isolatedScopeDir = join(isolatedRoot, 'node_modules', '@larksuiteoapi');
    await mkdir(isolatedVendorDir, { recursive: true });
    await mkdir(isolatedScopeDir, { recursive: true });
    const isolatedVendorPath = join(isolatedVendorDir, 'lark-sdk.cjs');
    await copyFile(vendoredLarkPath, isolatedVendorPath);

    const realLarkPkgDir = dirname(realpathSync(serverRequire.resolve('@larksuiteoapi/node-sdk/package.json')));
    await symlink(
      realLarkPkgDir,
      join(isolatedScopeDir, 'node-sdk'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    runIsolatedProbe(isolatedVendorPath, [], 'detached strict-pnpm dir (no NODE_PATH)');
    runIsolatedProbe(
      isolatedVendorPath,
      ['--preserve-symlinks'],
      'detached strict-pnpm dir (no NODE_PATH, --preserve-symlinks)'
    );
  });
});
