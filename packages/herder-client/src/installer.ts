import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import tls from 'node:tls';
import {
  readEnvBoolean,
  readEnvString,
  type HerdrBinarySource,
  type HerdrInstallPhase,
  type HerdrInstallState
} from '@agent-dock/agent-dock-shared';

export const DEFAULT_HERDR_MANIFEST_URL = 'https://herdr.dev/latest.json';
export const DEFAULT_HERDR_GITHUB_RELEASE_URL = 'https://api.github.com/repos/herdrdev/herdr/releases/latest';

const DEFAULT_STANDARD_UNIX_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_REDIRECTS = 8;

export interface HerdrManagedPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export function resolveEffectiveHomeDir(options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {}): string {
  const env = options.env ?? process.env;
  return options.homeDir?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/**
 * Resolves the AgentDock-managed binary directory (default `~/.agentdock/bin`).
 * Supports explicit overrides via `AGENTDOCK_HERDR_MANAGED_DIR` or `AGENTDOCK_HOME`
 * so dev sandboxes and unit tests never touch the user's real `~/.agentdock`.
 */
export function resolveManagedHerdrBinDir(options: HerdrManagedPathOptions = {}): string {
  const env = options.env ?? process.env;
  const explicitBinDir = readEnvString('AGENTDOCK_HERDR_MANAGED_DIR', env);
  if (explicitBinDir) return resolve(explicitBinDir);
  const explicitHome = readEnvString('AGENTDOCK_HOME', env);
  if (explicitHome) return join(resolve(explicitHome), 'bin');
  return join(resolveEffectiveHomeDir(options), '.agentdock', 'bin');
}

export function resolveManagedHerdrBinaryPath(options: HerdrManagedPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  return join(resolveManagedHerdrBinDir(options), platform === 'win32' ? 'herdr.exe' : 'herdr');
}

export function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function expandTildePath(input: string, home: string): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(home, input.slice(2));
  }
  return input;
}

function isPathLikeCommand(command: string): boolean {
  return command.includes('/') || command.includes('\\') || command === '~' || command.startsWith('~/') || command.startsWith('~\\');
}

function findInPathDirs(commandName: string, dirs: readonly string[]): string | undefined {
  for (const rawDir of dirs) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = join(dir, commandName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export interface ResolveHerdrBinaryOptions {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** Optional override used in tests to mock command discovery without reading host PATH. */
  commandExists?: (command: string) => boolean;
  /** Optional standard system directories override (tests can pass `[]` to isolate from host `/opt/homebrew/bin`). */
  standardSearchDirs?: readonly string[];
}

export interface ResolvedHerdrBinary {
  /** Whether an executable `herdr` binary was found. */
  found: boolean;
  /** Configured value passed in (default `'herdr'`). */
  configuredPath: string;
  /** Resolved path or command ready for `spawn` / `spawnSync`. */
  resolvedPath?: string;
  /** Priority source: `'configured'` -> `'system'` -> `'managed'` -> `'none'`. */
  source: HerdrBinarySource;
  /** Always-populated AgentDock managed destination path (e.g. `~/.agentdock/bin/herdr`). */
  managedBinaryPath: string;
}

/**
 * Resolves the `herdr` executable using strict priority:
 * 1) Explicit user-configured `binaryPath` (when non-default)
 * 2) System `PATH` and standard Unix bin directories (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.cargo/bin`)
 * 3) AgentDock-managed binary path (`~/.agentdock/bin/herdr`)
 */
export function resolveHerdrBinary(options: ResolveHerdrBinaryOptions = {}): ResolvedHerdrBinary {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = resolveEffectiveHomeDir(options);
  const configuredPath = options.binaryPath?.trim() || 'herdr';
  const managedBinaryPath = resolveManagedHerdrBinaryPath({ env, homeDir: home, platform });
  const binName = platform === 'win32' ? 'herdr.exe' : 'herdr';
  const isDefaultName = configuredPath === 'herdr' || configuredPath === 'herdr.exe';
  const pathEnvKey = platform === 'win32'
    ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    : 'PATH';
  const pathDirs = (env[pathEnvKey] ?? '').split(delimiter).filter(Boolean);

  // When tests inject a custom `commandExists`, stay deterministic and never fall through to host filesystem.
  if (options.commandExists) {
    if (!isDefaultName) {
      const expanded = isPathLikeCommand(configuredPath) ? expandTildePath(configuredPath, home) : configuredPath;
      if (options.commandExists(expanded) || (expanded !== configuredPath && options.commandExists(configuredPath))) {
        const isManaged = isPathLikeCommand(expanded) && resolve(expanded) === resolve(managedBinaryPath);
        return {
          found: true,
          configuredPath,
          resolvedPath: expanded,
          source: isManaged ? 'managed' : 'configured',
          managedBinaryPath
        };
      }
      return { found: false, configuredPath, source: 'none', managedBinaryPath };
    }
    if (options.commandExists(configuredPath)) {
      return {
        found: true,
        configuredPath,
        resolvedPath: configuredPath,
        source: 'system',
        managedBinaryPath
      };
    }
    if (options.commandExists(managedBinaryPath)) {
      return {
        found: true,
        configuredPath,
        resolvedPath: managedBinaryPath,
        source: 'managed',
        managedBinaryPath
      };
    }
    return { found: false, configuredPath, source: 'none', managedBinaryPath };
  }

  // 1) Explicit user-configured binaryPath (anything other than default 'herdr')
  if (!isDefaultName) {
    if (isPathLikeCommand(configuredPath)) {
      const expanded = expandTildePath(configuredPath, home);
      if (isExecutableFile(expanded)) {
        const isManaged = resolve(expanded) === resolve(managedBinaryPath);
        return {
          found: true,
          configuredPath,
          resolvedPath: expanded,
          source: isManaged ? 'managed' : 'configured',
          managedBinaryPath
        };
      }
      return { found: false, configuredPath, source: 'none', managedBinaryPath };
    }
    const foundInPath = findInPathDirs(configuredPath, pathDirs);
    if (foundInPath) {
      return {
        found: true,
        configuredPath,
        resolvedPath: foundInPath,
        source: resolve(foundInPath) === resolve(managedBinaryPath) ? 'managed' : 'configured',
        managedBinaryPath
      };
    }
    return { found: false, configuredPath, source: 'none', managedBinaryPath };
  }

  // 2a) System PATH
  const fromPath = findInPathDirs(binName, pathDirs);
  if (fromPath) {
    return {
      found: true,
      configuredPath,
      resolvedPath: fromPath,
      source: resolve(fromPath) === resolve(managedBinaryPath) ? 'managed' : 'system',
      managedBinaryPath
    };
  }

  // 2b) Standard system directories (/opt/homebrew/bin, /usr/local/bin, ~/.local/bin, ~/.cargo/bin)
  const skipStandard = readEnvBoolean('AGENTDOCK_HERDR_SKIP_STANDARD_PATHS', env, { mode: 'truthy', fallback: false }) === true;
  const standardDirs = options.standardSearchDirs ?? (
    skipStandard || platform === 'win32'
      ? []
      : [
          ...DEFAULT_STANDARD_UNIX_DIRS,
          join(home, '.local', 'bin'),
          join(home, '.cargo', 'bin')
        ]
  );
  const fromStandard = findInPathDirs(binName, standardDirs);
  if (fromStandard) {
    return {
      found: true,
      configuredPath,
      resolvedPath: fromStandard,
      source: resolve(fromStandard) === resolve(managedBinaryPath) ? 'managed' : 'system',
      managedBinaryPath
    };
  }

  // 3) AgentDock managed binary path (~/.agentdock/bin/herdr)
  if (isExecutableFile(managedBinaryPath)) {
    return {
      found: true,
      configuredPath,
      resolvedPath: managedBinaryPath,
      source: 'managed',
      managedBinaryPath
    };
  }

  return { found: false, configuredPath, source: 'none', managedBinaryPath };
}

export interface HerdrPlatformTarget {
  /** Official manifest key (e.g. `macos-aarch64`, `linux-x86_64`). */
  manifestKey: 'macos-aarch64' | 'macos-x86_64' | 'linux-x86_64' | 'linux-aarch64';
  /** Accepted target identifiers across official manifest and GitHub release asset naming styles. */
  aliases: readonly string[];
}

export interface HerdrAutoInstallSupport {
  canAutoInstall: boolean;
  target?: HerdrPlatformTarget;
  reason?: string;
}

export function getHerdrAutoInstallSupport(options: {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
} = {}): HerdrAutoInstallSupport {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;

  if (platform === 'linux' && (env.TERMUX_VERSION || env.ANDROID_ROOT)) {
    return {
      canAutoInstall: false,
      reason: 'Android/Termux is not supported by official Herdr release binaries.'
    };
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        canAutoInstall: true,
        target: {
          manifestKey: 'macos-aarch64',
          aliases: ['macos-aarch64', 'macos-arm64', 'darwin-arm64', 'darwin-aarch64']
        }
      };
    }
    if (arch === 'x64') {
      return {
        canAutoInstall: true,
        target: {
          manifestKey: 'macos-x86_64',
          aliases: ['macos-x86_64', 'macos-x64', 'darwin-x86_64', 'darwin-x64']
        }
      };
    }
  }

  if (platform === 'linux') {
    if (arch === 'x64') {
      return {
        canAutoInstall: true,
        target: {
          manifestKey: 'linux-x86_64',
          aliases: ['linux-x86_64', 'linux-x64', 'linux-amd64']
        }
      };
    }
    if (arch === 'arm64') {
      return {
        canAutoInstall: true,
        target: {
          manifestKey: 'linux-aarch64',
          aliases: ['linux-aarch64', 'linux-arm64']
        }
      };
    }
  }

  if (platform === 'win32') {
    return {
      canAutoInstall: false,
      reason: 'One-click Herdr installation currently supports macOS and Linux (x64 / arm64). On Windows, download the official release from https://herdr.dev/docs/install/.'
    };
  }

  return {
    canAutoInstall: false,
    reason: `Automatic Herdr installation is not supported on ${platform}/${arch} (supported: macOS & Linux x64/arm64).`
  };
}

export type HerdrArchiveFormat = 'raw' | 'tar.gz' | 'zip';

export interface ResolvedHerdrRelease {
  version: string;
  target: string;
  assetName: string;
  downloadUrl: string;
  archiveFormat: HerdrArchiveFormat;
  expectedSha256?: string;
}

export function detectArchiveFormat(nameOrUrl: string): HerdrArchiveFormat {
  const clean = nameOrUrl.split('?')[0]!.split('#')[0]!.toLowerCase();
  if (clean.endsWith('.tar.gz') || clean.endsWith('.tgz')) return 'tar.gz';
  if (clean.endsWith('.zip')) return 'zip';
  return 'raw';
}

/**
 * Parses `SHA256SUMS` / `checksums.txt` text and returns the lowercase 64-hex digest
 * matching `assetName` (by exact path or basename), if present.
 */
export function parseSha256Sums(content: string, assetName: string): string | undefined {
  const wantedBase = basename(assetName).toLowerCase();
  const wantedExact = assetName.trim().toLowerCase();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+[*]?(.+)$/);
    if (!match) continue;
    const digest = match[1]!.toLowerCase();
    const rawFile = match[2]!.trim().replace(/^\.\//, '');
    const fileLower = rawFile.toLowerCase();
    if (fileLower === wantedExact || basename(fileLower) === wantedBase) {
      return digest;
    }
  }
  // Single-hash `.sha256` file without filename
  const single = content.trim();
  if (SHA256_HEX_RE.test(single)) return single.toLowerCase();
  return undefined;
}

function shouldBypassProxy(hostname: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env.NO_PROXY ?? env.no_proxy ?? '';
  if (!raw.trim()) return false;
  const host = hostname.toLowerCase();
  for (const rawEntry of raw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const normalized = entry.replace(/:\d+$/, '');
    if (normalized.startsWith('.')) {
      if (host === normalized.slice(1) || host.endsWith(normalized)) return true;
    } else if (host === normalized || host.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

function resolveProxyUrl(targetUrl: URL, env: NodeJS.ProcessEnv): URL | undefined {
  if (shouldBypassProxy(targetUrl.hostname, env)) return undefined;
  const candidate = targetUrl.protocol === 'https:'
    ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy)
    : (env.HTTP_PROXY ?? env.http_proxy);
  if (!candidate?.trim()) return undefined;
  try {
    const parsed = new URL(candidate.includes('://') ? candidate.trim() : `http://${candidate.trim()}`);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed;
  } catch {
    // Ignore malformed proxy env
  }
  return undefined;
}

function openHttpStream(
  urlString: string,
  options: {
    headers?: Record<string, string>;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    redirectsLeft?: number;
  }
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; stream: IncomingMessage; finalUrl: string }> {
  const redirectsLeft = options.redirectsLeft ?? MAX_REDIRECTS;
  const parsed = new URL(urlString);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported download protocol: ${parsed.protocol}`));
  }
  const reqHeaders: Record<string, string> = {
    'User-Agent': 'agent-dock-herdr-installer',
    ...options.headers
  };
  const proxyUrl = resolveProxyUrl(parsed, options.env);

  const performDirect = (): Promise<IncomingMessage> => new Promise((resolveRes, rejectRes) => {
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(parsed, { method: 'GET', headers: reqHeaders }, res => resolveRes(res));
    req.setTimeout(options.timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms: ${urlString}`));
    });
    req.once('error', rejectRes);
    req.end();
  });

  const performViaHttpProxy = (proxy: URL): Promise<IncomingMessage> => new Promise((resolveRes, rejectRes) => {
    const proxyAuth = proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : undefined;

    if (parsed.protocol === 'http:') {
      const req = http.request({
        host: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: 'GET',
        path: parsed.toString(),
        headers: {
          ...reqHeaders,
          Host: parsed.host,
          ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {})
        }
      }, res => resolveRes(res));
      req.setTimeout(options.timeoutMs, () => req.destroy(new Error(`Proxied request timed out: ${urlString}`)));
      req.once('error', rejectRes);
      req.end();
      return;
    }

    // HTTPS over HTTP CONNECT tunnel
    const targetPort = Number(parsed.port) || 443;
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const connectReq = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`,
      headers: {
        Host: `${parsed.hostname}:${targetPort}`,
        ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {})
      }
    });
    connectReq.setTimeout(options.timeoutMs, () => {
      connectReq.destroy(new Error(`Proxy CONNECT timed out: ${proxy.host}`));
    });
    connectReq.once('error', rejectRes);
    connectReq.once('connect', (connectRes, tunnelSocket: net.Socket) => {
      if ((connectRes.statusCode ?? 0) !== 200) {
        tunnelSocket.destroy();
        rejectRes(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode ?? 'unknown'}`));
        return;
      }
      const tlsSocket = tls.connect({ socket: tunnelSocket, servername: parsed.hostname });
      const innerReq = https.request({
        host: parsed.hostname,
        port: targetPort,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: reqHeaders,
        createConnection: () => tlsSocket
      }, res => resolveRes(res));
      innerReq.setTimeout(options.timeoutMs, () => {
        innerReq.destroy(new Error(`Proxied HTTPS request timed out: ${urlString}`));
      });
      innerReq.once('error', rejectRes);
      innerReq.end();
    });
    connectReq.end();
  });

  const promise = proxyUrl ? performViaHttpProxy(proxyUrl) : performDirect();
  return promise.then(res => {
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      res.resume();
      if (redirectsLeft <= 0) {
        throw new Error(`Too many redirects while fetching ${urlString}`);
      }
      const nextUrl = new URL(location, parsed).toString();
      // Drop Authorization header when crossing origins (e.g. GitHub -> Azure Blob release assets)
      const nextParsed = new URL(nextUrl);
      const nextHeaders = { ...options.headers };
      if (nextParsed.origin !== parsed.origin) {
        delete nextHeaders.Authorization;
        delete nextHeaders.authorization;
      }
      return openHttpStream(nextUrl, {
        ...options,
        headers: nextHeaders,
        redirectsLeft: redirectsLeft - 1
      });
    }
    return { statusCode: status, headers: res.headers, stream: res, finalUrl: urlString };
  });
}

async function fetchText(
  url: string,
  options: { headers?: Record<string, string>; timeoutMs: number; env: NodeJS.ProcessEnv }
): Promise<{ statusCode: number; body: string }> {
  const { statusCode, stream } = await openHttpStream(url, options);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return { statusCode, body: Buffer.concat(chunks).toString('utf8') };
}

async function downloadFileWithSha256(
  url: string,
  destinationPath: string,
  options: {
    headers?: Record<string, string>;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    onChunk?(downloadedBytes: number, totalBytes?: number): void;
  }
): Promise<{ sha256: string; downloadedBytes: number; totalBytes?: number }> {
  const { statusCode, headers, stream } = await openHttpStream(url, options);
  if (statusCode < 200 || statusCode >= 300) {
    stream.resume();
    throw new Error(`Failed to download Herdr binary (HTTP ${statusCode}) from ${url}`);
  }
  const rawLen = Number(headers['content-length']);
  const totalBytes = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : undefined;
  const hash = createHash('sha256');
  const out = createWriteStream(destinationPath, { mode: 0o600 });
  let downloadedBytes = 0;

  return new Promise((resolveDone, rejectDone) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      out.destroy();
      rejectDone(err);
    };

    stream.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      downloadedBytes += buf.length;
      hash.update(buf);
      if (!out.write(buf)) {
        stream.pause();
        out.once('drain', () => stream.resume());
      }
      options.onChunk?.(downloadedBytes, totalBytes);
    });
    stream.once('error', fail);
    out.once('error', fail);
    stream.once('end', () => {
      out.end(() => {
        if (settled) return;
        settled = true;
        resolveDone({ sha256: hash.digest('hex'), downloadedBytes, totalBytes });
      });
    });
  });
}

function matchManifestRelease(
  payload: Record<string, unknown>,
  target: HerdrPlatformTarget,
  sourceUrl: string
): ResolvedHerdrRelease | undefined {
  const rawAssets = payload.assets;
  if (!rawAssets || typeof rawAssets !== 'object' || Array.isArray(rawAssets)) return undefined;
  const assetsMap = rawAssets as Record<string, unknown>;
  const shaMap = payload.sha256 && typeof payload.sha256 === 'object' && !Array.isArray(payload.sha256)
    ? payload.sha256 as Record<string, unknown>
    : undefined;

  let matchedKey: string | undefined;
  let matchedUrl: string | undefined;
  for (const alias of target.aliases) {
    const direct = assetsMap[alias];
    if (typeof direct === 'string' && direct.trim()) {
      matchedKey = alias;
      matchedUrl = direct.trim();
      break;
    }
  }
  if (!matchedUrl || !matchedKey) return undefined;

  const downloadUrl = new URL(matchedUrl, sourceUrl).toString();
  const rawSha = shaMap?.[matchedKey] ?? shaMap?.[target.manifestKey];
  let expectedSha256: string | undefined;
  if (typeof rawSha === 'string' && rawSha.trim()) {
    const clean = rawSha.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(clean)) {
      throw new Error(`Release manifest contains an invalid SHA-256 checksum for ${matchedKey}`);
    }
    expectedSha256 = clean;
  }

  const version = typeof payload.version === 'string' && payload.version.trim()
    ? payload.version.trim().replace(/^v/i, '')
    : 'latest';
  const urlPath = new URL(downloadUrl).pathname;
  const assetName = basename(urlPath) || `herdr-${matchedKey}`;
  return {
    version,
    target: matchedKey,
    assetName,
    downloadUrl,
    archiveFormat: detectArchiveFormat(assetName),
    ...(expectedSha256 ? { expectedSha256 } : {})
  };
}

interface GithubReleaseAsset {
  name: string;
  browser_download_url: string;
}

async function matchGithubRelease(
  payload: Record<string, unknown>,
  target: HerdrPlatformTarget,
  sourceUrl: string,
  fetchOptions: { headers?: Record<string, string>; timeoutMs: number; env: NodeJS.ProcessEnv }
): Promise<ResolvedHerdrRelease | undefined> {
  if (!Array.isArray(payload.assets)) return undefined;
  const assets: GithubReleaseAsset[] = [];
  for (const item of payload.assets) {
    if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string' && typeof (item as { browser_download_url?: unknown }).browser_download_url === 'string') {
      assets.push({
        name: (item as { name: string }).name,
        browser_download_url: new URL((item as { browser_download_url: string }).browser_download_url, sourceUrl).toString()
      });
    }
  }
  if (!assets.length) return undefined;

  const isBinaryCandidate = (name: string): boolean => {
    const lower = name.toLowerCase();
    if (/\.(sha256|sha512|sig|asc|txt|json|md|deb|rpm|pkg|dmg|msi)$/.test(lower)) return false;
    return target.aliases.some(alias => lower.includes(alias));
  };

  const candidates = assets.filter(asset => isBinaryCandidate(asset.name));
  // Prefer raw binary or tar.gz over zip on Unix
  candidates.sort((a, b) => {
    const rank = (name: string) => {
      const fmt = detectArchiveFormat(name);
      return fmt === 'raw' ? 0 : fmt === 'tar.gz' ? 1 : 2;
    };
    return rank(a.name) - rank(b.name);
  });

  const chosen = candidates[0];
  if (!chosen) return undefined;

  // Locate optional SHA256SUMS / checksums.txt / <asset>.sha256
  const checksumAsset = assets.find(asset => {
    const lower = asset.name.toLowerCase();
    return lower === `${chosen.name.toLowerCase()}.sha256`
      || lower === 'sha256sums'
      || lower === 'sha256sums.txt'
      || lower === 'checksums.txt'
      || lower === 'checksums.sha256';
  });

  let expectedSha256: string | undefined;
  if (checksumAsset) {
    const sumRes = await fetchText(checksumAsset.browser_download_url, fetchOptions);
    if (sumRes.statusCode >= 200 && sumRes.statusCode < 300) {
      expectedSha256 = parseSha256Sums(sumRes.body, chosen.name);
    }
  }

  const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : typeof payload.name === 'string' ? payload.name.trim() : '';
  const version = tag ? tag.replace(/^v/i, '') : 'latest';
  return {
    version,
    target: target.manifestKey,
    assetName: chosen.name,
    downloadUrl: chosen.browser_download_url,
    archiveFormat: detectArchiveFormat(chosen.name),
    ...(expectedSha256 ? { expectedSha256 } : {})
  };
}

export interface ResolveHerdrReleaseOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  /** Override manifest URL directly (defaults to `https://herdr.dev/latest.json`). */
  manifestUrl?: string;
  /** Optional base URL for mirrors or local mock HTTP release servers in tests. */
  baseUrl?: string;
  timeoutMs?: number;
}

export async function resolveLatestHerdrRelease(options: ResolveHerdrReleaseOptions = {}): Promise<ResolvedHerdrRelease> {
  const env = options.env ?? process.env;
  const support = getHerdrAutoInstallSupport({ platform: options.platform, arch: options.arch, env });
  if (!support.canAutoInstall || !support.target) {
    throw new Error(support.reason ?? 'Automatic Herdr installation is not supported on this platform.');
  }

  const timeoutMs = options.timeoutMs ?? 20_000;
  const ghToken = readEnvString('GITHUB_TOKEN', env) || env.GH_TOKEN?.trim();
  const candidateUrls: string[] = [];

  if (options.manifestUrl?.trim()) {
    candidateUrls.push(options.manifestUrl.trim());
  } else if (options.baseUrl?.trim()) {
    const base = options.baseUrl.trim().replace(/\/+$/, '');
    candidateUrls.push(
      `${base}/latest.json`,
      `${base}/repos/herdrdev/herdr/releases/latest`,
      `${base}/releases/latest`
    );
  } else {
    const envManifest = readEnvString('AGENTDOCK_HERDR_MANIFEST_URL', env);
    candidateUrls.push(envManifest || DEFAULT_HERDR_MANIFEST_URL);
    if (!envManifest) {
      candidateUrls.push(DEFAULT_HERDR_GITHUB_RELEASE_URL);
    }
  }

  const errors: string[] = [];
  for (const url of candidateUrls) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (ghToken && url.includes('api.github.com')) {
      headers.Authorization = `Bearer ${ghToken}`;
    }
    try {
      const res = await fetchText(url, { headers, timeoutMs, env });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        errors.push(`${url} -> HTTP ${res.statusCode}`);
        continue;
      }
      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      const fromManifest = matchManifestRelease(parsed, support.target, url);
      if (fromManifest) return fromManifest;
      const fromGithub = await matchGithubRelease(parsed, support.target, url, { headers, timeoutMs, env });
      if (fromGithub) return fromGithub;
      errors.push(`${url} -> no matching release asset for ${support.target.manifestKey}`);
    } catch (err) {
      errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`Unable to resolve latest Herdr release for ${support.target.manifestKey}: ${errors.join('; ')}`);
}

function findExtractedHerdrBinary(extractDir: string): string | undefined {
  const realRoot = realpathSync(extractDir);
  const queue: string[] = [realRoot];
  while (queue.length) {
    const dir = queue.shift()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const lstat = lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
        // Reject symlinks escaping extraction root
        try {
          const target = realpathSync(fullPath);
          if (target !== realRoot && !target.startsWith(`${realRoot}/`) && !target.startsWith(`${realRoot}\\`)) {
            continue;
          }
        } catch {
          continue;
        }
      }
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile() && (entry.name === 'herdr' || entry.name === 'herdr.exe')) {
        return fullPath;
      }
    }
  }
  return undefined;
}

function defaultVerifyHerdrBinary(binaryPath: string, env: NodeJS.ProcessEnv): string {
  const attempts: string[][] = [['--version'], ['-V']];
  let lastError = 'no output';
  for (const args of attempts) {
    const res = spawnSync(binaryPath, args, {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...env, NO_COLOR: '1' }
    });
    if (res.error) {
      lastError = res.error.message;
      continue;
    }
    const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(Boolean);
    if (res.status === 0 && line) {
      return line.slice(0, 100);
    }
    lastError = `exit code ${res.status ?? 'null'}${line ? `: ${line}` : ''}`;
  }
  throw new Error(`Downloaded herdr binary failed self-check (--version): ${lastError}`);
}

export interface InstallHerdrProgressUpdate {
  phase: HerdrInstallPhase;
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  targetVersion?: string;
}

export interface InstallHerdrOptions {
  /** Destination path; defaults to AgentDock managed `~/.agentdock/bin/herdr`. */
  targetPath?: string;
  /** Re-download and atomically replace even when managed binary already exists. */
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override manifest URL directly (e.g. `https://herdr.dev/latest.json`). */
  manifestUrl?: string;
  /** Optional base URL for mirrors or local mock HTTP release servers in tests. */
  baseUrl?: string;
  /** Download timeout in milliseconds; default 120_000. */
  downloadTimeoutMs?: number;
  /** Manifest fetch timeout in milliseconds; default 20_000. */
  manifestTimeoutMs?: number;
  /** Optional progress observer. */
  onProgress?(update: InstallHerdrProgressUpdate): void;
  /** Optional binary verifier override for cross-platform unit tests. */
  verifyBinary?(binaryPath: string, env: NodeJS.ProcessEnv): string;
}

export interface InstallHerdrResult {
  installedPath: string;
  version: string;
  releaseVersion: string;
  alreadyInstalled: boolean;
  sha256?: string;
  verifiedSha256: boolean;
}

/**
 * Downloads, verifies (SHA-256 + `herdr --version`), and atomically installs the official
 * Herdr CLI binary into AgentDock's managed path (`~/.agentdock/bin/herdr`).
 *
 * Guarantees zero sudo, zero PATH modification, atomic POSIX rename, and full cleanup of
 * temporary staging directories on any error.
 */
export async function installHerdrBinary(options: InstallHerdrOptions = {}): Promise<InstallHerdrResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const support = getHerdrAutoInstallSupport({ platform, arch, env });
  if (!support.canAutoInstall) {
    throw new Error(support.reason ?? 'Automatic Herdr installation is not supported on this platform.');
  }

  const targetPath = options.targetPath?.trim()
    ? resolve(options.targetPath.trim())
    : resolveManagedHerdrBinaryPath({ env, homeDir: options.homeDir, platform });
  const verifyFn = options.verifyBinary ?? defaultVerifyHerdrBinary;

  if (!options.force && isExecutableFile(targetPath)) {
    try {
      const existingVersion = verifyFn(targetPath, env);
      options.onProgress?.({ phase: 'completed', progress: 100, targetVersion: existingVersion });
      return {
        installedPath: targetPath,
        version: existingVersion,
        releaseVersion: existingVersion,
        alreadyInstalled: true,
        verifiedSha256: false
      };
    } catch {
      // Existing binary is broken/unrunnable; fall through and reinstall cleanly
    }
  }

  options.onProgress?.({ phase: 'resolving', progress: 5 });
  const release = await resolveLatestHerdrRelease({
    platform,
    arch,
    env,
    manifestUrl: options.manifestUrl,
    baseUrl: options.baseUrl,
    timeoutMs: options.manifestTimeoutMs ?? 20_000
  });
  options.onProgress?.({ phase: 'resolving', progress: 10, targetVersion: release.version });

  const targetDir = dirname(targetPath);
  mkdirSync(targetDir, { recursive: true });
  const stageDir = mkdtempSync(join(targetDir, '.herdr-install-'));

  try {
    const downloadedPath = join(stageDir, basename(release.assetName) || 'herdr-download');
    let lastProgressAt = 0;
    const emitDownloadProgress = (downloadedBytes: number, totalBytes?: number, forceEmit = false) => {
      const now = Date.now();
      if (!forceEmit && now - lastProgressAt < 80) return;
      lastProgressAt = now;
      const ratio = totalBytes && totalBytes > 0 ? Math.min(1, downloadedBytes / totalBytes) : undefined;
      const progress = ratio !== undefined ? Math.round(10 + ratio * 70) : 45;
      options.onProgress?.({
        phase: 'downloading',
        progress,
        downloadedBytes,
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        targetVersion: release.version
      });
    };

    emitDownloadProgress(0, undefined, true);
    const downloaded = await downloadFileWithSha256(release.downloadUrl, downloadedPath, {
      timeoutMs: options.downloadTimeoutMs ?? 120_000,
      env,
      onChunk: (bytes, total) => emitDownloadProgress(bytes, total, false)
    });
    emitDownloadProgress(downloaded.downloadedBytes, downloaded.totalBytes ?? downloaded.downloadedBytes, true);

    if (release.expectedSha256 && downloaded.sha256.toLowerCase() !== release.expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA-256 checksum mismatch for ${release.assetName}: expected ${release.expectedSha256}, got ${downloaded.sha256}`
      );
    }

    options.onProgress?.({
      phase: 'extracting',
      progress: 85,
      downloadedBytes: downloaded.downloadedBytes,
      totalBytes: downloaded.totalBytes ?? downloaded.downloadedBytes,
      targetVersion: release.version
    });

    const stagedBinaryPath = join(stageDir, 'herdr.staged');
    if (release.archiveFormat === 'raw') {
      renameSync(downloadedPath, stagedBinaryPath);
    } else {
      const extractDir = join(stageDir, 'extracted');
      mkdirSync(extractDir, { recursive: true });
      if (release.archiveFormat === 'tar.gz') {
        const tarRes = spawnSync('tar', ['-xzf', downloadedPath, '-C', extractDir], { encoding: 'utf8', timeout: 30_000 });
        if (tarRes.error || tarRes.status !== 0) {
          throw new Error(`Failed to extract ${release.assetName}: ${tarRes.error?.message || tarRes.stderr?.trim() || `exit ${tarRes.status}`}`);
        }
      } else {
        const unzipRes = spawnSync('unzip', ['-o', '-q', downloadedPath, '-d', extractDir], { encoding: 'utf8', timeout: 30_000 });
        if (unzipRes.error || unzipRes.status !== 0) {
          throw new Error(`Failed to extract ${release.assetName}: ${unzipRes.error?.message || unzipRes.stderr?.trim() || `exit ${unzipRes.status}`}`);
        }
      }
      const extractedBin = findExtractedHerdrBinary(extractDir);
      if (!extractedBin) {
        throw new Error(`Archive ${release.assetName} did not contain a "herdr" binary`);
      }
      copyFileSync(extractedBin, stagedBinaryPath);
    }

    chmodSync(stagedBinaryPath, 0o755);

    options.onProgress?.({
      phase: 'verifying',
      progress: 92,
      downloadedBytes: downloaded.downloadedBytes,
      totalBytes: downloaded.totalBytes ?? downloaded.downloadedBytes,
      targetVersion: release.version
    });

    const verifiedVersion = verifyFn(stagedBinaryPath, env);

    // Atomic placement inside the same directory (~/.agentdock/bin) so readers never observe partial files.
    renameSync(stagedBinaryPath, targetPath);
    chmodSync(targetPath, 0o755);

    options.onProgress?.({
      phase: 'completed',
      progress: 100,
      downloadedBytes: downloaded.downloadedBytes,
      totalBytes: downloaded.totalBytes ?? downloaded.downloadedBytes,
      targetVersion: release.version
    });

    return {
      installedPath: targetPath,
      version: verifiedVersion || release.version,
      releaseVersion: release.version,
      alreadyInstalled: false,
      sha256: downloaded.sha256,
      verifiedSha256: Boolean(release.expectedSha256)
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Single-flight installer coordinator with live phase/progress tracking.
 * Prevents concurrent duplicate downloads across double-clicks or multiple browser tabs.
 */
export class HerdrInstallerManager {
  private state: HerdrInstallState = { phase: 'idle', inProgress: false };
  private activePromise?: Promise<InstallHerdrResult>;

  constructor(private readonly installFn: typeof installHerdrBinary = installHerdrBinary) {}

  getStatus(): HerdrInstallState {
    return { ...this.state };
  }

  install(options: InstallHerdrOptions = {}): Promise<InstallHerdrResult> {
    if (this.activePromise) {
      return this.activePromise;
    }

    const startedAt = new Date().toISOString();
    this.state = {
      phase: 'resolving',
      inProgress: true,
      progress: 5,
      startedAt,
      updatedAt: startedAt
    };

    const run = this.installFn({
      ...options,
      onProgress: update => {
        this.state = {
          ...this.state,
          phase: update.phase,
          inProgress: update.phase !== 'completed' && update.phase !== 'failed',
          ...(update.progress !== undefined ? { progress: update.progress } : {}),
          ...(update.downloadedBytes !== undefined ? { downloadedBytes: update.downloadedBytes } : {}),
          ...(update.totalBytes !== undefined ? { totalBytes: update.totalBytes } : {}),
          ...(update.targetVersion ? { targetVersion: update.targetVersion } : {}),
          updatedAt: new Date().toISOString()
        };
        options.onProgress?.(update);
      }
    }).then(
      result => {
        const finishedAt = new Date().toISOString();
        this.state = {
          ...this.state,
          phase: 'completed',
          inProgress: false,
          progress: 100,
          targetVersion: result.releaseVersion,
          installedPath: result.installedPath,
          installedVersion: result.version,
          updatedAt: finishedAt,
          finishedAt,
          error: undefined
        };
        return result;
      },
      err => {
        const finishedAt = new Date().toISOString();
        const message = err instanceof Error ? err.message : String(err);
        this.state = {
          ...this.state,
          phase: 'failed',
          inProgress: false,
          updatedAt: finishedAt,
          finishedAt,
          error: message
        };
        throw err;
      }
    ).finally(() => {
      this.activePromise = undefined;
    });

    this.activePromise = run;
    return run;
  }
}
