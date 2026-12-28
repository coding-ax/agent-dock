'use strict';

/**
 * Electron 桌面壳原生防休眠桥接（powerSaveBlocker）。
 *
 * 设计要点：
 * - 不直接 require('electron')，通过注入 `powerSaveBlocker` 与 `platform`，可直接由 Vitest 单测覆盖；
 * - 在 127.0.0.1 随机端口暴露仅限本进程认证（Bearer 随机令牌 + timingSafeEqual）的微接口，
 *   让内嵌 server 子进程通过 `/api/system/keep-awake` 统一驱动 macOS / Windows / Linux 桌面原生防休眠与防息屏；
 * - 切换模式采用「先启新锁、再释旧锁」避免空窗；进程退出、崩溃或子服务重启时均自动释放，绝不污染系统电源配置。
 */

const crypto = require('node:crypto');
const http = require('node:http');

const MAX_BODY_BYTES = 4_096;

function normalizePlatform(platform) {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') return platform;
  return 'other';
}

function timingSafeBearerEqual(headerValue, expectedToken) {
  if (typeof headerValue !== 'string' || !expectedToken) return false;
  const prefix = 'Bearer ';
  if (!headerValue.startsWith(prefix)) return false;
  const provided = Buffer.from(headerValue.slice(prefix.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    request.setEncoding('utf8');
    request.on('data', chunk => {
      size += Buffer.byteLength(chunk, 'utf8');
      if (size > MAX_BODY_BYTES) {
        reject(new Error('payload too large'));
        request.destroy();
        return;
      }
      raw += chunk;
    });
    request.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new Error('invalid json'));
      }
    });
    request.on('error', reject);
  });
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body, 'utf8')
  });
  response.end(body);
}

function createDesktopKeepAwakeController({
  powerSaveBlocker,
  platform = process.platform,
  log = () => {}
} = {}) {
  const normalizedPlatform = normalizePlatform(platform);
  const supported = Boolean(
    powerSaveBlocker
    && typeof powerSaveBlocker.start === 'function'
    && typeof powerSaveBlocker.stop === 'function'
  );

  let activeId = null;
  let activeMode = null;

  const isActive = () => {
    if (activeId === null || !supported) return false;
    if (typeof powerSaveBlocker.isStarted === 'function') {
      try {
        return Boolean(powerSaveBlocker.isStarted(activeId));
      } catch {
        return false;
      }
    }
    return true;
  };

  const status = () => {
    const running = isActive();
    if (!running) {
      activeId = null;
      activeMode = null;
    }
    return {
      supported,
      enabled: running,
      keepDisplayActive: running && activeMode === 'prevent-display-sleep',
      mode: running ? activeMode : null,
      platform: normalizedPlatform,
      backend: supported ? 'electron-power-save-blocker' : 'none',
      capabilities: {
        preventSleep: supported,
        keepDisplay: supported
      }
    };
  };

  const release = () => {
    const prevId = activeId;
    activeId = null;
    activeMode = null;
    if (prevId !== null && supported) {
      try {
        if (typeof powerSaveBlocker.isStarted !== 'function' || powerSaveBlocker.isStarted(prevId)) {
          powerSaveBlocker.stop(prevId);
        }
      } catch (error) {
        log(`[keep-awake] 释放桌面电源抑制失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return status();
  };

  const apply = ({ enabled = false, keepDisplay = false } = {}) => {
    if (!supported) {
      throw new Error('桌面电源保持组件不可用');
    }
    if (!enabled) {
      return release();
    }
    const targetMode = keepDisplay ? 'prevent-display-sleep' : 'prevent-app-suspension';
    if (isActive() && activeMode === targetMode) {
      return status();
    }
    const prevId = activeId;
    // 先持有新锁，再释放旧锁，切换期间不留空窗。
    const nextId = powerSaveBlocker.start(targetMode);
    activeId = nextId;
    activeMode = targetMode;
    if (prevId !== null && prevId !== nextId) {
      try {
        if (typeof powerSaveBlocker.isStarted !== 'function' || powerSaveBlocker.isStarted(prevId)) {
          powerSaveBlocker.stop(prevId);
        }
      } catch (error) {
        log(`[keep-awake] 清理旧桌面电源抑制失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return status();
  };

  return {
    supported,
    status,
    apply,
    release
  };
}

async function createDesktopKeepAwakeBridge({
  powerSaveBlocker,
  platform = process.platform,
  log = () => {},
  token = crypto.randomBytes(24).toString('hex')
} = {}) {
  const controller = createDesktopKeepAwakeController({ powerSaveBlocker, platform, log });
  if (!controller.supported) {
    return {
      supported: false,
      connectionInfo: () => null,
      status: () => controller.status(),
      release: () => controller.release(),
      close: async () => { controller.release(); }
    };
  }

  const server = http.createServer(async (request, response) => {
    if (!timingSafeBearerEqual(request.headers.authorization, token)) {
      sendJson(response, 401, { error: 'unauthorized' });
      return;
    }
    const urlPath = (request.url || '/').split('?')[0];
    try {
      if (request.method === 'GET' && urlPath === '/status') {
        sendJson(response, 200, controller.status());
        return;
      }
      if (request.method === 'POST' && urlPath === '/apply') {
        const body = await readJsonBody(request);
        if (typeof body.enabled !== 'boolean' || (body.keepDisplay !== undefined && typeof body.keepDisplay !== 'boolean')) {
          sendJson(response, 400, { error: 'enabled must be boolean and keepDisplay must be boolean when provided' });
          return;
        }
        sendJson(response, 200, controller.apply({
          enabled: body.enabled,
          keepDisplay: body.keepDisplay === true
        }));
        return;
      }
      if (request.method === 'POST' && urlPath === '/release') {
        sendJson(response, 200, controller.release());
        return;
      }
      sendJson(response, 404, { error: 'not found' });
    } catch (error) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  server.unref();

  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;
  let closed = false;

  return {
    supported: true,
    url,
    token,
    connectionInfo: () => (closed ? null : { url, token }),
    status: () => controller.status(),
    release: () => controller.release(),
    close: async () => {
      controller.release();
      if (closed) return;
      closed = true;
      await new Promise(resolve => server.close(() => resolve()));
    }
  };
}

module.exports = {
  createDesktopKeepAwakeController,
  createDesktopKeepAwakeBridge
};
