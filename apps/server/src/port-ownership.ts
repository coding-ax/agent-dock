import { request as httpRequest } from 'node:http';
import { connect as netConnect, isIP, type AddressInfo } from 'node:net';

/** `/health` 响应头中携带的本次启动实例标识，用于回环归属自检（非敏感凭证）。 */
export const INSTANCE_HEADER = 'x-agentdock-instance';

const DEFAULT_PREFLIGHT_TIMEOUT_MS = 500;
const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 2_000;
const MAX_HEALTH_BODY_BYTES = 64 * 1024;

/** 系统级无路由/协议族不可用错误码：仅在双栈下对可选回环（如无 IPv6 路由时的 ::1）宽容跳过。 */
const ROUTE_UNAVAILABLE_CODES = new Set([
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPROTONOSUPPORT'
]);

export type ProbeMode = 'required' | 'optional-route' | 'conflict-only';

export interface ProbeTarget {
  host: string;
  mode: ProbeMode;
}

export interface PortConflictDetails {
  host: string;
  port: number;
  reason: string;
  cause?: unknown;
}

export function suggestedFallbackPort(port: number): number {
  return Number.isInteger(port) && port > 0 && port < 65535 ? port + 1 : 4311;
}

function formatHostForUrl(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

export function formatDisplayHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host;
}

export class PortConflictError extends Error {
  readonly code = 'EADDRINUSE' as const;
  readonly host: string;
  readonly port: number;
  readonly suggestedPort: number;
  readonly reason: string;

  constructor(details: PortConflictDetails) {
    const displayHost = formatDisplayHost(details.host);
    const suggestedPort = suggestedFallbackPort(details.port);
    const url = `http://${formatHostForUrl(displayHost)}:${details.port}/`;
    const message = [
      `Port ${details.port} on ${displayHost} is already in use by another process (${details.reason}).`,
      `AgentDock refused to start because ${url} would not reach this server.`,
      `Try another port with: agent-dock start --port ${suggestedPort}`
    ].join(' ');
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'PortConflictError';
    this.host = displayHost;
    this.port = details.port;
    this.suggestedPort = suggestedPort;
    this.reason = details.reason;
  }
}

export function isAddrInUseError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'EADDRINUSE');
}

export function portConflictErrorForListen(host: string, port: number, cause?: unknown): PortConflictError {
  return new PortConflictError({ host, port, reason: 'EADDRINUSE', cause });
}

/**
 * 推导启动前 TCP 占口探测目标：
 * - 通配地址 `0.0.0.0` / `::` 会在启动输出里同时宣称 `127.0.0.1` 与 `[::1]`，两者都要查；
 * - `localhost` 可能被客户端解析为 `127.0.0.1` 或 `::1`，两者都要查；
 * - 显式指定具体地址（`--local-only` / `--host 127.0.0.1` / `--host ::1` / `--host 192.168.x.x`）只查对应地址。
 */
export function resolvePreflightTargets(configuredHost: string): string[] {
  const host = configuredHost.trim();
  if (host === '0.0.0.0' || host === '::' || host.toLowerCase() === 'localhost') {
    return ['127.0.0.1', '::1'];
  }
  return host ? [host] : ['127.0.0.1'];
}

/**
 * 推导监听后 `/health` 实例归属自检目标：
 * - 通配双栈 `0.0.0.0` / `::` 必须能通过 `127.0.0.1` 访问到本实例；若实际绑定为双栈 `::`，同时校验 `::1`；
 * - `localhost` 按实际绑定地址强校验；若绑定在 `::1`，额外检测 `127.0.0.1` 防止他进程静默占口；
 * - 显式指定特定 IP（如 `127.0.0.1`、`::1`、`192.168.x.x`）则直接校验该地址。
 */
export function resolveOwnershipProbeTargets(configuredHost: string, boundAddress?: string): ProbeTarget[] {
  const host = configuredHost.trim();
  const lower = host.toLowerCase();
  if (host === '0.0.0.0' || host === '::') {
    if (boundAddress === '0.0.0.0') {
      return [{ host: '127.0.0.1', mode: 'required' }];
    }
    return [
      { host: '127.0.0.1', mode: 'required' },
      { host: '::1', mode: 'optional-route' }
    ];
  }
  if (lower === 'localhost') {
    if (boundAddress === '::1') {
      return [
        { host: '::1', mode: 'required' },
        { host: '127.0.0.1', mode: 'conflict-only' }
      ];
    }
    return [{ host: '127.0.0.1', mode: 'required' }];
  }
  const target = boundAddress && boundAddress !== '0.0.0.0' && boundAddress !== '::' ? boundAddress : host;
  return [{ host: target || '127.0.0.1', mode: 'required' }];
}

function ipFamily(host: string): 4 | 6 | undefined {
  const family = isIP(host);
  return family === 4 || family === 6 ? family : undefined;
}

/**
 * 监听前轻量 TCP 探测：返回 true 表示目标 `host:port` 上已经存在接受连接的监听进程。
 * 无人监听时本机回环会立刻收到 ECONNREFUSED（<2ms）；若超时或路由不可用则返回 false，
 * 交由后续 `listen()` 与 `/health` 归属自检兜底。
 */
export function probeTcpPortInUse(host: string, port: number, timeoutMs = DEFAULT_PREFLIGHT_TIMEOUT_MS): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false);
  return new Promise(resolve => {
    const family = ipFamily(host);
    const socket = netConnect({ host, port, ...(family ? { family } : {}) });
    let settled = false;
    const done = (occupied: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(occupied);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export async function assertPortsFreeBeforeListen(
  config: { host: string; port: number },
  options: { timeoutMs?: number } = {}
): Promise<void> {
  if (!Number.isInteger(config.port) || config.port <= 0) return;
  const targets = resolvePreflightTargets(config.host);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS;
  for (const host of targets) {
    if (await probeTcpPortInUse(host, config.port, timeoutMs)) {
      throw new PortConflictError({
        host,
        port: config.port,
        reason: `another process is already listening on ${formatHostForUrl(host)}:${config.port}`
      });
    }
  }
}

export type HealthProbeOutcome =
  | { ok: true }
  | { ok: false; kind: 'route-unavailable' | 'connection-refused' | 'mismatch' | 'non-http' | 'timeout' | 'network-error'; reason: string; errorCode?: string };

/**
 * 使用 Node 原生 `http.request`（直连不走 `HTTP_PROXY` / `ALL_PROXY`，`agent: false`）
 * 探测 `http://<host>:<port>/health` 并严格校验响应归属于当前实例。
 */
export function probeInstanceHealth(
  host: string,
  port: number,
  expectedInstanceId: string,
  timeoutMs = DEFAULT_HEALTH_PROBE_TIMEOUT_MS
): Promise<HealthProbeOutcome> {
  const url = `http://${formatHostForUrl(host)}:${port}/health`;
  const family = ipFamily(host);
  return new Promise(resolve => {
    let settled = false;
    const finish = (outcome: HealthProbeOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const req = httpRequest({
      host,
      port,
      ...(family ? { family } : {}),
      path: '/health',
      method: 'GET',
      agent: false,
      timeout: timeoutMs,
      headers: {
        host: `${formatHostForUrl(host)}:${port}`,
        connection: 'close',
        'cache-control': 'no-cache'
      }
    }, res => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_HEALTH_BODY_BYTES) {
          req.destroy();
          finish({ ok: false, kind: 'mismatch', reason: `${url} returned an unexpectedly large response from another service` });
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', error => {
        req.destroy();
        const code = (error as NodeJS.ErrnoException).code;
        finish({ ok: false, kind: 'network-error', reason: `response stream error from ${url}${code ? ` (${code})` : ''}`, errorCode: code });
      });
      res.on('aborted', () => {
        req.destroy();
        finish({ ok: false, kind: 'non-http', reason: `${url} closed the connection unexpectedly` });
      });
      res.on('end', () => {
        const headerRaw = res.headers[INSTANCE_HEADER];
        const receivedInstanceId = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
        const bodyText = Buffer.concat(chunks).toString('utf8');
        let parsedOk = false;
        try {
          const parsed = JSON.parse(bodyText) as { ok?: unknown };
          parsedOk = Boolean(parsed && typeof parsed === 'object' && parsed.ok === true);
        } catch {
          parsedOk = false;
        }
        if (res.statusCode === 200 && receivedInstanceId === expectedInstanceId && parsedOk) {
          finish({ ok: true });
          return;
        }
        if (res.statusCode === 200 && receivedInstanceId && receivedInstanceId !== expectedInstanceId) {
          finish({ ok: false, kind: 'mismatch', reason: `${url} responded from a different AgentDock instance` });
          return;
        }
        if (res.statusCode === 200) {
          finish({ ok: false, kind: 'mismatch', reason: `${url} responded from another HTTP server without a matching AgentDock instance header` });
          return;
        }
        finish({ ok: false, kind: 'mismatch', reason: `${url} returned HTTP ${res.statusCode ?? 'unknown'} from another service` });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, kind: 'timeout', reason: `timed out waiting for ${url} (${timeoutMs}ms)` });
    });

    req.on('error', error => {
      req.destroy();
      const errno = error as NodeJS.ErrnoException;
      const code = errno.code;
      if (code && ROUTE_UNAVAILABLE_CODES.has(code)) {
        finish({ ok: false, kind: 'route-unavailable', reason: `${url} route unavailable (${code})`, errorCode: code });
        return;
      }
      if (code === 'ECONNREFUSED') {
        finish({ ok: false, kind: 'connection-refused', reason: `connection refused on ${url}`, errorCode: code });
        return;
      }
      if (code?.startsWith('HPE_') || code === 'ECONNRESET') {
        finish({ ok: false, kind: 'non-http', reason: `received non-HTTP or invalid response from ${url} (${code})`, errorCode: code });
        return;
      }
      finish({ ok: false, kind: 'network-error', reason: `probe to ${url} failed (${code ?? errno.message})`, errorCode: code });
    });

    req.end();
  });
}

export interface AssertServerOwnershipInput {
  configuredHost: string;
  boundAddress?: string;
  port: number;
  instanceId: string;
  timeoutMs?: number;
}

export function extractBoundAddress(address: string | AddressInfo | null): { address?: string; port?: number } {
  if (!address || typeof address === 'string') return {};
  return { address: address.address, port: address.port };
}

/**
 * 监听后实例归属自检（第三道防线）：
 * 在 `listen()` 成功后、对外宣称服务就绪之前，验证目标地址真实路由到本次启动的实例。
 */
export async function assertServerPortOwnership(input: AssertServerOwnershipInput): Promise<void> {
  const targets = resolveOwnershipProbeTargets(input.configuredHost, input.boundAddress);
  const timeoutMs = input.timeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS;
  for (const target of targets) {
    const result = await probeInstanceHealth(target.host, input.port, input.instanceId, timeoutMs);
    if (result.ok) continue;
    if (target.mode === 'optional-route' && result.kind === 'route-unavailable') continue;
    if (target.mode === 'conflict-only' && (result.kind === 'route-unavailable' || result.kind === 'connection-refused')) continue;
    throw new PortConflictError({
      host: target.host,
      port: input.port,
      reason: result.reason
    });
  }
}
