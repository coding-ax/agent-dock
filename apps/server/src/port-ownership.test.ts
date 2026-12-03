import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertServerPortOwnership,
  INSTANCE_HEADER,
  PortConflictError,
  probeInstanceHealth,
  probeTcpPortInUse,
  resolveOwnershipProbeTargets,
  resolvePreflightTargets
} from './port-ownership.js';
import { startLocalServer, type LocalServer } from './service.js';

const cleanups: Array<() => Promise<void> | void> = [];

function trackCleanup(fn: () => Promise<void> | void) {
  cleanups.push(fn);
}

function tempDir(prefix = 'agentdock-port-ownership-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  trackCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function closeServer(server: TcpServer | HttpServer): Promise<void> {
  return new Promise(resolve => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

async function allocateFreePort(host = '127.0.0.1'): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port: 0, exclusive: true }, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await closeServer(server);
  if (!port) throw new Error('Failed to allocate a free test port');
  return port;
}

async function startBinaryBlocker(host: string, port = 0): Promise<{ server: TcpServer; port: number }> {
  // 模拟 Windows 上腾讯 QQ NT 占口 127.0.0.1:4310：接受 TCP 连接并回写 168 字节非 HTTP 二进制内容。
  const payload = Buffer.alloc(168, 0xab);
  const sockets = new Set<import('node:net').Socket>();
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.end(payload);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => resolve());
  });
  trackCleanup(async () => {
    for (const s of sockets) s.destroy();
    await closeServer(server);
  });
  const addr = server.address();
  return { server, port: typeof addr === 'object' && addr ? addr.port : port };
}

async function startForeignHttpServer(
  host: string,
  port: number,
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void
): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => resolve());
  });
  trackCleanup(async () => {
    server.closeAllConnections?.();
    await closeServer(server);
  });
  const addr = server.address();
  return { server, port: typeof addr === 'object' && addr ? addr.port : port };
}

function baseServerEnv(dir: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: dir,
    AGENTDOCK_DEFAULT_CWD: dir,
    AGENTDOCK_DATABASE_URL: join(dir, 'agentdock.db'),
    AGENTDOCK_DISABLE_LARK_LISTENER: 'true',
    AGENTDOCK_WEB_AUTH: 'off',
    ...overrides
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best-effort test cleanup */ }
  }
});

describe('port-ownership unit rules', () => {
  it('resolves preflight targets by configured host', () => {
    expect(resolvePreflightTargets('0.0.0.0')).toEqual(['127.0.0.1', '::1']);
    expect(resolvePreflightTargets('::')).toEqual(['127.0.0.1', '::1']);
    expect(resolvePreflightTargets('localhost')).toEqual(['127.0.0.1', '::1']);
    expect(resolvePreflightTargets('127.0.0.1')).toEqual(['127.0.0.1']);
    expect(resolvePreflightTargets('::1')).toEqual(['::1']);
    expect(resolvePreflightTargets('192.168.1.20')).toEqual(['192.168.1.20']);
  });

  it('resolves post-listen ownership probe targets for wildcard, loopback, localhost and explicit IPs', () => {
    expect(resolveOwnershipProbeTargets('0.0.0.0', '::')).toEqual([
      { host: '127.0.0.1', mode: 'required' },
      { host: '::1', mode: 'optional-route' }
    ]);
    expect(resolveOwnershipProbeTargets('0.0.0.0', '0.0.0.0')).toEqual([
      { host: '127.0.0.1', mode: 'required' }
    ]);
    expect(resolveOwnershipProbeTargets('::', '::')).toEqual([
      { host: '127.0.0.1', mode: 'required' },
      { host: '::1', mode: 'optional-route' }
    ]);
    expect(resolveOwnershipProbeTargets('127.0.0.1', '127.0.0.1')).toEqual([
      { host: '127.0.0.1', mode: 'required' }
    ]);
    expect(resolveOwnershipProbeTargets('::1', '::1')).toEqual([
      { host: '::1', mode: 'required' }
    ]);
    expect(resolveOwnershipProbeTargets('localhost', '127.0.0.1')).toEqual([
      { host: '127.0.0.1', mode: 'required' }
    ]);
    expect(resolveOwnershipProbeTargets('localhost', '::1')).toEqual([
      { host: '::1', mode: 'required' },
      { host: '127.0.0.1', mode: 'conflict-only' }
    ]);
    expect(resolveOwnershipProbeTargets('192.168.1.20', '192.168.1.20')).toEqual([
      { host: '192.168.1.20', mode: 'required' }
    ]);
  });

  it('formats actionable PortConflictError with EADDRINUSE code and --port suggestion', () => {
    const err = new PortConflictError({ host: '0.0.0.0', port: 4310, reason: 'occupied' });
    expect(err.code).toBe('EADDRINUSE');
    expect(err.host).toBe('127.0.0.1');
    expect(err.port).toBe(4310);
    expect(err.suggestedPort).toBe(4311);
    expect(err.message).toContain('Port 4310 on 127.0.0.1 is already in use');
    expect(err.message).toContain('agent-dock start --port 4311');

    const edge = new PortConflictError({ host: '127.0.0.1', port: 65535, reason: 'occupied' });
    expect(edge.suggestedPort).toBe(4311);
  });
});

describe('TCP and /health instance ownership probes', () => {
  it('detects active TCP listener and clears once closed', async () => {
    const blocker = await startBinaryBlocker('127.0.0.1', 0);
    expect(await probeTcpPortInUse('127.0.0.1', blocker.port)).toBe(true);
    await closeServer(blocker.server);
    expect(await probeTcpPortInUse('127.0.0.1', blocker.port)).toBe(false);
  });

  it('passes when /health matches expected instanceId even with broken HTTP_PROXY/ALL_PROXY env vars', async () => {
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:1');
    vi.stubEnv('ALL_PROXY', 'http://127.0.0.1:1');
    const expectedId = 'inst-own-1234';
    const srv = await startForeignHttpServer('127.0.0.1', 0, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', [INSTANCE_HEADER]: expectedId });
      res.end(JSON.stringify({ ok: true }));
    });
    const outcome = await probeInstanceHealth('127.0.0.1', srv.port, expectedId, 1000);
    expect(outcome).toEqual({ ok: true });
  });

  it('rejects non-HTTP 168-byte binary listener (QQ.exe simulation)', async () => {
    const blocker = await startBinaryBlocker('127.0.0.1', 0);
    const outcome = await probeInstanceHealth('127.0.0.1', blocker.port, 'inst-expected', 1000);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(['non-http', 'network-error']).toContain(outcome.kind);
  });

  it('rejects HTTP 200 {"ok":true} from a foreign HTTP server or another AgentDock instance', async () => {
    const noHeader = await startForeignHttpServer('127.0.0.1', 0, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const r1 = await probeInstanceHealth('127.0.0.1', noHeader.port, 'inst-expected', 1000);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.kind).toBe('mismatch');

    const otherInstance = await startForeignHttpServer('127.0.0.1', 0, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', [INSTANCE_HEADER]: 'inst-other' });
      res.end(JSON.stringify({ ok: true }));
    });
    const r2 = await probeInstanceHealth('127.0.0.1', otherInstance.port, 'inst-expected', 1000);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.kind).toBe('mismatch');
      expect(r2.reason).toContain('different AgentDock instance');
    }
  });

  it('rejects HTTP 404, abrupt disconnect, and silent hanging TCP sockets', async () => {
    const notFound = await startForeignHttpServer('127.0.0.1', 0, (_req, res) => {
      res.writeHead(404);
      res.end('not found');
    });
    const r404 = await probeInstanceHealth('127.0.0.1', notFound.port, 'inst-expected', 1000);
    expect(r404.ok).toBe(false);

    const rstServer = createTcpServer(socket => socket.destroy());
    await new Promise<void>(resolve => rstServer.listen(0, '127.0.0.1', () => resolve()));
    trackCleanup(() => closeServer(rstServer));
    const rstPort = (rstServer.address() as import('node:net').AddressInfo).port;
    const rRst = await probeInstanceHealth('127.0.0.1', rstPort, 'inst-expected', 1000);
    expect(rRst.ok).toBe(false);

    const sockets = new Set<import('node:net').Socket>();
    const hangServer = createTcpServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => hangServer.listen(0, '127.0.0.1', () => resolve()));
    trackCleanup(async () => {
      for (const s of sockets) s.destroy();
      await closeServer(hangServer);
    });
    const hangPort = (hangServer.address() as import('node:net').AddressInfo).port;
    const rTimeout = await probeInstanceHealth('127.0.0.1', hangPort, 'inst-expected', 200);
    expect(rTimeout.ok).toBe(false);
    if (!rTimeout.ok) expect(rTimeout.kind).toBe('timeout');
  });

  it('assertServerPortOwnership rejects when dual-stack server coexists with a 127.0.0.1 binary blocker', async () => {
    const blocker = await startBinaryBlocker('127.0.0.1', 0);
    const dual = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', [INSTANCE_HEADER]: 'inst-dual' });
      res.end(JSON.stringify({ ok: true }));
    });
    let dualListened = false;
    try {
      await new Promise<void>((resolve, reject) => {
        dual.once('error', reject);
        dual.listen({ host: '::', port: blocker.port, ipv6Only: false, exclusive: true }, () => {
          dualListened = true;
          resolve();
        });
      });
    } catch {
      // On OSes (e.g. Linux) where :: immediately fails with EADDRINUSE, still verify assertion directly against blocker.
    }
    if (dualListened) trackCleanup(() => closeServer(dual));

    await expect(assertServerPortOwnership({
      configuredHost: '0.0.0.0',
      boundAddress: '::',
      port: blocker.port,
      instanceId: 'inst-dual',
      timeoutMs: 1000
    })).rejects.toThrow(new RegExp(`Port ${blocker.port} on 127\\.0\\.0\\.1 is already in use.*--port ${blocker.port + 1}`));
  });
});

describe('startLocalServer port conflict integration', () => {
  it('refuses to start when 127.0.0.1:<port> is occupied by a binary listener (preflight guard)', async () => {
    const dir = tempDir();
    const blocker = await startBinaryBlocker('127.0.0.1', 0);

    await expect(startLocalServer({
      env: baseServerEnv(dir, { AGENTDOCK_HOST: '0.0.0.0', AGENTDOCK_PORT: String(blocker.port) })
    })).rejects.toMatchObject({
      name: 'PortConflictError',
      code: 'EADDRINUSE',
      port: blocker.port,
      message: expect.stringContaining(`agent-dock start --port ${blocker.port + 1}`)
    });
  });

  it('catches dual-stack vs 127.0.0.1 binary blocker in post-listen ownership probe and closes the server cleanly without logging Server listening', async () => {
    const dir = tempDir();
    const blocker = await startBinaryBlocker('127.0.0.1', 0);
    const stdoutChunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await expect(startLocalServer({
        env: baseServerEnv(dir, { AGENTDOCK_HOST: '0.0.0.0', AGENTDOCK_PORT: String(blocker.port) }),
        skipPreflightPortProbe: true
      })).rejects.toMatchObject({
        name: 'PortConflictError',
        code: 'EADDRINUSE',
        port: blocker.port,
        message: expect.stringContaining(`agent-dock start --port ${blocker.port + 1}`)
      });
    } finally {
      writeSpy.mockRestore();
    }

    expect(stdoutChunks.join('')).not.toContain('Server listening');
    // 确保失败后刚 listen 的 :: socket 已被彻底关闭，不会残留监听 ::1。
    expect(await probeTcpPortInUse('::1', blocker.port, 300)).toBe(false);
  });

  it('catches foreign HTTP 200 {"ok":true} listener on 127.0.0.1:<port> in post-listen ownership probe', async () => {
    const dir = tempDir();
    const foreign = await startForeignHttpServer('127.0.0.1', 0, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    await expect(startLocalServer({
      env: baseServerEnv(dir, { AGENTDOCK_HOST: '0.0.0.0', AGENTDOCK_PORT: String(foreign.port) }),
      skipPreflightPortProbe: true
    })).rejects.toMatchObject({
      name: 'PortConflictError',
      code: 'EADDRINUSE',
      port: foreign.port
    });

    expect(await probeTcpPortInUse('::1', foreign.port, 300)).toBe(false);
  });

  it('refuses --local-only (127.0.0.1) when a wildcard dual-stack listener already owns the port', async () => {
    const dir = tempDir();
    const wildcard = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => {
      wildcard.once('error', reject);
      wildcard.listen({ host: '::', port: 0, ipv6Only: false, exclusive: true }, () => resolve());
    });
    trackCleanup(() => closeServer(wildcard));
    const port = (wildcard.address() as import('node:net').AddressInfo).port;

    await expect(startLocalServer({
      env: baseServerEnv(dir, { AGENTDOCK_LOCAL_ONLY: 'true', AGENTDOCK_PORT: String(port) })
    })).rejects.toMatchObject({
      name: 'PortConflictError',
      code: 'EADDRINUSE',
      port
    });
  });

  it('preserves /health {"ok":true} JSON contract and includes X-AgentDock-Instance header', async () => {
    const dir = tempDir();
    const port = await allocateFreePort('127.0.0.1');
    let server: LocalServer | undefined;
    try {
      server = await startLocalServer({
        env: baseServerEnv(dir, {
          AGENTDOCK_HOST: '127.0.0.1',
          AGENTDOCK_PORT: String(port),
          AGENTDOCK_WEB_AUTH: 'on'
        })
      });
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(200);
      expect(response.headers.get(INSTANCE_HEADER)).toBe(server.instanceId);
      expect(await response.json()).toMatchObject({ ok: true });
    } finally {
      await server?.close();
    }
  });

  it('starts cleanly on free ports with default 0.0.0.0, 127.0.0.1, and ::1 hosts', async () => {
    const hosts = ['0.0.0.0', '127.0.0.1', '::1'] as const;
    for (const host of hosts) {
      const dir = tempDir();
      const port = await allocateFreePort(host === '::1' ? '::1' : '127.0.0.1');
      let server: LocalServer | undefined;
      try {
        server = await startLocalServer({
          env: baseServerEnv(dir, { AGENTDOCK_HOST: host, AGENTDOCK_PORT: String(port) })
        });
        expect(server.instanceId).toBeTruthy();
        const probeHost = host === '::1' ? '::1' : '127.0.0.1';
        const res = await probeInstanceHealth(probeHost, port, server.instanceId, 1000);
        expect(res).toEqual({ ok: true });
      } finally {
        await server?.close();
      }
    }
  });
});
