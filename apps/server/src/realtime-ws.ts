/**
 * 多路复用实时事件 WebSocket 通道（WS /api/events/ws）：
 *
 * 将单标签页内的所有实时订阅收敛到单条 WebSocket 连接：
 * - `topic: 'global'`：全局多路通道（notifications / themes / locale / nodes），完全复用既有权限与会话作用域过滤；
 * - `topic: 'session'`：会话实时事件流（支持 `after` 游标续传、单调去重、#172 排空防丢过程事件、`recovery`、
 *   `output_plugin_interaction` 以及远端节点透明桥接）；
 * - `topic: 'board'`：看板实时事件流（支持 `boardId` 过滤与 `after` 游标补发）。
 *
 * 与现有终端 WS（`/api/sessions/:id/terminal`）及节点联邦 WS（`/api/nodes/tunnel`、`/api/nodes/:id/proxy/*`）
 * 严格按 pathname 隔离互不冲突；所有既有 SSE HTTP 端点继续 100% 保留兼容。
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import {
  LOCAL_NODE_ID,
  NODE_HOP_HEADER,
  type AgentEvent,
  type TaskRecoveryRecord
} from '@agent-dock/agent-dock-shared';
import type { BoardService } from './boards/service.js';
import {
  DEFAULT_GLOBAL_EVENT_CHANNELS,
  parseGlobalEventChannels,
  type GlobalEventChannel
} from './events-stream.js';
import type { LocaleService } from './locale-service.js';
import { firstHeaderValue } from './nodes/security.js';
import type { NodeService } from './nodes/service.js';
import type { NotificationService } from './notifications/service.js';
import type { OutputPluginInteractionListener } from './output-plugins/service.js';
import { redactEventForShare } from './share-view.js';
import { MAX_SSE_BUFFERED_EVENTS, parseStreamAfter } from './sse-stream.js';
import type { ThemeService } from './themes/service.js';
import {
  isLocalOwnerRequest,
  isLoopbackHostHeader,
  issueMasterToken,
  sessionTokenAllows,
  verifyWebToken,
  verifyWebTokenFromCookies,
  type VerifiedWebToken
} from './web-access.js';

export const REALTIME_WS_PATH = '/api/events/ws';
export const REALTIME_WS_PROTOCOL_VERSION = 1;
export const DEFAULT_WS_HEARTBEAT_MS = 20_000;
export const MAX_SUBSCRIPTIONS_PER_WS = 64;
export const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
export const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024;
const REPLAY_PAGE_SIZE = 1_000;
const MAX_SUB_ID_LENGTH = 128;

export type RealtimeWsClientFrame =
  | {
      type: 'subscribe';
      subId: string;
      topic: 'global';
      channels?: string[];
    }
  | {
      type: 'subscribe';
      subId: string;
      topic: 'session';
      sessionId: string;
      nodeId?: string;
      after?: number;
    }
  | {
      type: 'subscribe';
      subId: string;
      topic: 'board';
      boardId?: string;
      after?: number;
    }
  | {
      type: 'unsubscribe';
      subId: string;
    }
  | {
      type: 'ping';
      ts?: number;
    };

export type RealtimeWsServerFrame =
  | {
      type: 'hello';
      protocol: number;
      heartbeatMs: number;
    }
  | {
      type: 'subscribed';
      subId: string;
      topic: 'global';
      channels: GlobalEventChannel[];
    }
  | {
      type: 'subscribed';
      subId: string;
      topic: 'session';
      sessionId: string;
      nodeId?: string;
      after: number;
    }
  | {
      type: 'subscribed';
      subId: string;
      topic: 'board';
      boardId?: string;
      after?: number;
    }
  | {
      type: 'unsubscribed';
      subId: string;
    }
  | {
      type: 'event';
      subId: string;
      topic: 'global';
      channel: GlobalEventChannel;
      event: string;
      id?: string;
      data: unknown;
    }
  | {
      type: 'event';
      subId: string;
      topic: 'session';
      event: string;
      seq?: number;
      data: unknown;
    }
  | {
      type: 'event';
      subId: string;
      topic: 'board';
      event: string;
      id?: string;
      seq?: number;
      data: unknown;
    }
  | {
      type: 'pong';
      ts?: number;
    }
  | {
      type: 'error';
      subId?: string;
      code: string;
      message: string;
    };

export interface RealtimeWsDependencies {
  runtime: AgentDockRuntime;
  notifications?: NotificationService;
  themes?: ThemeService;
  locale?: LocaleService;
  nodes?: NodeService;
  boards?: BoardService;
  taskRecovery?: { onChange(listener: (record: TaskRecoveryRecord) => void): () => void };
  outputPlugins?: { onInteraction(listener: OutputPluginInteractionListener): () => void };
  webAuth?: { enabled?: boolean; secret?: string };
  heartbeatIntervalMs?: number;
  maxSubscriptionsPerClient?: number;
  maxBufferedEvents?: number;
}

export interface RealtimeWsController {
  getOpenCount(): number;
  getSubscriptionCount(): number;
  closeAll(): void;
}

interface ActiveSubscription {
  dispose(): void;
}

interface ActiveWsClient {
  ws: WebSocket;
  isAlive: boolean;
  closed: boolean;
  subs: Map<string, ActiveSubscription>;
  cleanup(): void;
}

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  if (socket.destroyed) return;
  const statusText: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    500: 'Internal Server Error',
    503: 'Service Unavailable'
  };
  const body = JSON.stringify({ error: { code, message } });
  try {
    socket.write(
      `HTTP/1.1 ${status} ${statusText[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
  } catch {
    /* ignore broken socket */
  }
  socket.destroy();
}

/**
 * 校验 WebSocket 握手 Origin / Sec-Fetch-Site（防跨站 WebSocket 劫持 CSWSH）：
 * - 显式跨站（`Sec-Fetch-Site: cross-site`）一律拒绝；
 * - 无 Origin 头的非浏览器客户端放行（仍受 webAuth 门禁约束）；
 * - 浏览器携带 Origin 时要求与 `Host` 或 `X-Forwarded-Host` 同 host，
 *   或两端均为本机回环地址（兼容 Vite dev 代理 `changeOrigin: true`）。
 */
export function isAllowedRealtimeWsOrigin(request: Pick<IncomingMessage, 'headers'>): boolean {
  const fetchSite = firstHeaderValue(request.headers, 'sec-fetch-site')?.toLowerCase();
  if (fetchSite === 'cross-site') return false;

  const originHeader = firstHeaderValue(request.headers, 'origin');
  if (!originHeader) return true;
  if (originHeader === 'null') return false;

  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;

  const originHost = originUrl.host.toLowerCase();
  const hostHeader = firstHeaderValue(request.headers, 'host')?.toLowerCase();
  if (hostHeader && originHost === hostHeader) return true;

  const forwardedHostRaw = firstHeaderValue(request.headers, 'x-forwarded-host');
  const forwardedHost = forwardedHostRaw?.split(',')[0]?.trim().toLowerCase();
  if (forwardedHost && originHost === forwardedHost) return true;

  if (hostHeader && isLoopbackHostHeader(originHost) && isLoopbackHostHeader(hostHeader)) {
    return true;
  }

  return false;
}

export function parseRealtimeWsClientFrame(raw: string): RealtimeWsClientFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;

  if (obj.type === 'ping') {
    const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : undefined;
    return ts !== undefined ? { type: 'ping', ts } : { type: 'ping' };
  }

  const subId = typeof obj.subId === 'string' ? obj.subId.trim() : '';
  if (!subId || subId.length > MAX_SUB_ID_LENGTH) return null;

  if (obj.type === 'unsubscribe') {
    return { type: 'unsubscribe', subId };
  }

  if (obj.type !== 'subscribe') return null;

  if (obj.topic === 'global') {
    const channels = Array.isArray(obj.channels)
      ? obj.channels.filter((item): item is string => typeof item === 'string')
      : undefined;
    return { type: 'subscribe', subId, topic: 'global', ...(channels ? { channels } : {}) };
  }

  if (obj.topic === 'session') {
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
    if (!sessionId) return null;
    const nodeId = typeof obj.nodeId === 'string' && obj.nodeId.trim() ? obj.nodeId.trim() : undefined;
    const after = typeof obj.after === 'number' || typeof obj.after === 'string'
      ? parseStreamAfter(obj.after)
      : undefined;
    return {
      type: 'subscribe',
      subId,
      topic: 'session',
      sessionId,
      ...(nodeId ? { nodeId } : {}),
      ...(after !== undefined ? { after } : {})
    };
  }

  if (obj.topic === 'board') {
    const boardId = typeof obj.boardId === 'string' && obj.boardId.trim() ? obj.boardId.trim() : undefined;
    const hasAfter = obj.after !== undefined && obj.after !== null && obj.after !== '';
    const parsedAfter = hasAfter ? Number(obj.after) : Number.NaN;
    const after = hasAfter && Number.isFinite(parsedAfter) && parsedAfter >= 0
      ? Math.floor(parsedAfter)
      : undefined;
    return {
      type: 'subscribe',
      subId,
      topic: 'board',
      ...(boardId ? { boardId } : {}),
      ...(after !== undefined ? { after } : {})
    };
  }

  return null;
}

async function* pagedSessionEvents(
  runtime: AgentDockRuntime,
  sessionId: string,
  after: number
): AsyncGenerator<AgentEvent> {
  let cursor = after;
  while (true) {
    const page = await runtime.getEventPage(sessionId, cursor, REPLAY_PAGE_SIZE);
    if (!page.length) return;
    for (const event of page) {
      yield event;
    }
    cursor = page.at(-1)!.sequence;
    if (page.length < REPLAY_PAGE_SIZE) return;
  }
}

function waitBriefly(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isRemoteNode(nodeId?: string): nodeId is string {
  return Boolean(nodeId && nodeId !== LOCAL_NODE_ID);
}

/**
 * 解析远端节点 SSE 文本块流，将其转换为实时 WS 事件帧回调。
 */
async function pumpRemoteSessionSseToWs(options: {
  stream: AsyncIterable<Buffer>;
  isDisposed: () => boolean;
  onEvent: (eventName: string, data: unknown, seq?: number) => void;
}): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';

  const flushBlock = (block: string) => {
    let eventName = 'message';
    let idRaw: string | undefined;
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') eventName = value;
      else if (field === 'id') idRaw = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (!dataLines.length) return;
    const joined = dataLines.join('\n');
    let parsed: unknown;
    try {
      parsed = JSON.parse(joined);
    } catch {
      return;
    }
    const seqFromData = typeof (parsed as { sequence?: unknown })?.sequence === 'number'
      ? (parsed as { sequence: number }).sequence
      : undefined;
    const seqFromId = idRaw !== undefined && Number.isFinite(Number(idRaw)) ? Math.trunc(Number(idRaw)) : undefined;
    options.onEvent(eventName, parsed, seqFromData ?? seqFromId);
  };

  for await (const chunk of options.stream) {
    if (options.isDisposed()) break;
    buffer += decoder.decode(chunk, { stream: true });
    let idx = buffer.indexOf('\n\n');
    while (idx >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (options.isDisposed()) return;
      flushBlock(block);
      idx = buffer.indexOf('\n\n');
    }
  }
}

export function registerRealtimeEventsWebSocket(
  server: Server,
  deps: RealtimeWsDependencies
): RealtimeWsController {
  const heartbeatIntervalMs = Math.max(0, deps.heartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_MS);
  const maxSubscriptionsPerClient = Math.max(1, deps.maxSubscriptionsPerClient ?? MAX_SUBSCRIPTIONS_PER_WS);
  const maxBufferedEvents = Math.max(1, deps.maxBufferedEvents ?? MAX_SSE_BUFFERED_EVENTS);

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
  const clients = new Set<ActiveWsClient>();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let shuttingDown = false;

  const stopHeartbeatIfIdle = () => {
    if (clients.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const ensureHeartbeat = () => {
    if (heartbeatTimer || heartbeatIntervalMs <= 0 || shuttingDown) return;
    heartbeatTimer = setInterval(() => {
      for (const client of [...clients]) {
        if (client.closed || client.ws.readyState !== WebSocket.OPEN) {
          client.cleanup();
          continue;
        }
        if (!client.isAlive) {
          client.cleanup();
          try { client.ws.terminate(); } catch { /* ignore */ }
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          client.cleanup();
          try { client.ws.terminate(); } catch { /* ignore */ }
        }
      }
      stopHeartbeatIfIdle();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  };

  const sendFrame = (client: ActiveWsClient, frame: RealtimeWsServerFrame): boolean => {
    if (client.closed || client.ws.readyState !== WebSocket.OPEN) return false;
    try {
      client.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      client.cleanup();
      return false;
    }
  };

  const authenticateUpgrade = (
    request: IncomingMessage,
    url: URL
  ): { ok: true; claim: VerifiedWebToken | null } | { ok: false; status: number; code: string; message: string } => {
    if (!isAllowedRealtimeWsOrigin(request)) {
      return { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', message: '拒绝来自跨站或非法来源的 WebSocket 连接。' };
    }

    if (deps.webAuth?.enabled !== true || !deps.webAuth.secret) {
      return { ok: true, claim: null };
    }

    const secret = deps.webAuth.secret;
    const queryClaim = verifyWebToken(url.searchParams.get('t') ?? undefined, secret);
    const presented = queryClaim ?? verifyWebTokenFromCookies(request.headers.cookie, secret);
    const forwardedFor = request.headers['x-forwarded-for'];
    const hasHopHeader = Boolean(firstHeaderValue(request.headers, NODE_HOP_HEADER));
    const localOwner = !hasHopHeader && isLocalOwnerRequest({
      address: request.socket.remoteAddress,
      host: request.headers.host,
      fetchSite: request.headers['sec-fetch-site'] as string | undefined,
      forwardedFor: Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor
    });
    const claim = !queryClaim && localOwner && presented?.kind !== 'master'
      ? verifyWebToken(issueMasterToken(secret), secret)
      : presented;
    if (!claim) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '访问凭证缺失或已过期。' };
    }
    if (claim.kind === 'session' && !sessionTokenAllows('GET', url.pathname, claim.sessionId!)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', message: '该链接无权访问实时事件通道。' };
    }
    return { ok: true, claim };
  };

  const attachGlobalSubscription = (
    client: ActiveWsClient,
    subId: string,
    requestedRaw: string[] | undefined,
    scopedSessionId: string | undefined
  ): ActiveSubscription => {
    const requestedChannels = requestedRaw && requestedRaw.length > 0
      ? parseGlobalEventChannels(requestedRaw.join(','))
      : [...DEFAULT_GLOBAL_EVENT_CHANNELS];
    const unsubscribes: Array<() => void> = [];
    const activeChannels: GlobalEventChannel[] = [];
    let disposed = false;

    const emitMux = (channel: GlobalEventChannel, event: string, data: unknown, id?: string) => {
      if (disposed || client.closed) return;
      sendFrame(client, {
        type: 'event',
        subId,
        topic: 'global',
        channel,
        event,
        ...(id ? { id } : {}),
        data
      });
    };

    if (requestedChannels.includes('notifications') && deps.notifications) {
      activeChannels.push('notifications');
      unsubscribes.push(
        deps.notifications.subscribe(payload => {
          if (scopedSessionId && payload.sessionId !== scopedSessionId) return;
          emitMux('notifications', 'notification', payload, payload.id);
        })
      );
    }

    if (requestedChannels.includes('themes') && deps.themes) {
      activeChannels.push('themes');
      unsubscribes.push(
        deps.themes.subscribe(event => {
          emitMux('themes', event.type, event, String(event.revision));
        })
      );
    }

    if (requestedChannels.includes('locale') && deps.locale) {
      activeChannels.push('locale');
      unsubscribes.push(
        deps.locale.subscribe(event => {
          emitMux('locale', event.type, event, String(event.revision));
        })
      );
    }

    if (!scopedSessionId && requestedChannels.includes('nodes') && deps.nodes) {
      activeChannels.push('nodes');
      unsubscribes.push(
        deps.nodes.subscribe(event => {
          emitMux('nodes', event.type, event, String(event.revision));
        })
      );
    }

    sendFrame(client, {
      type: 'subscribed',
      subId,
      topic: 'global',
      channels: activeChannels
    });

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const unsub of unsubscribes) {
          try { unsub(); } catch { /* ignore */ }
        }
        unsubscribes.length = 0;
      }
    };
  };

  const attachSessionSubscription = (
    client: ActiveWsClient,
    subId: string,
    sessionId: string,
    nodeId: string | undefined,
    afterRaw: number | undefined,
    claim: VerifiedWebToken | null
  ): ActiveSubscription | null => {
    const scopedSessionId = claim?.kind === 'session' ? claim.sessionId : undefined;
    const share = claim?.kind === 'session';
    const remote = isRemoteNode(nodeId);

    if (scopedSessionId && (remote || sessionId !== scopedSessionId)) {
      sendFrame(client, {
        type: 'error',
        subId,
        code: 'FORBIDDEN',
        message: '该链接仅可订阅对应会话的实时事件流。'
      });
      return null;
    }

    const after = parseStreamAfter(afterRaw);

    if (remote) {
      if (!deps.nodes) {
        sendFrame(client, {
          type: 'error',
          subId,
          code: 'NODES_UNAVAILABLE',
          message: '当前实例未启用节点联邦服务。'
        });
        return null;
      }
      const controller = new AbortController();
      let disposed = false;
      let cancelUpstream: ((reason: string) => void) | undefined;
      let lastSequence = after;

      const dispose = () => {
        if (disposed) return;
        disposed = true;
        controller.abort();
        try { cancelUpstream?.('client_unsubscribed'); } catch { /* ignore */ }
        cancelUpstream = undefined;
      };

      void (async () => {
        try {
          const transport = deps.nodes!.getTransport(nodeId);
          const upstream = await transport.request({
            method: 'GET',
            path: `/api/sessions/${encodeURIComponent(sessionId)}/stream?after=${after}`,
            headers: { accept: 'text/event-stream' },
            signal: controller.signal,
            hop: 0
          });
          cancelUpstream = upstream.cancel;
          if (disposed || client.closed) {
            upstream.cancel('client_closed');
            return;
          }
          if (upstream.status < 200 || upstream.status >= 300) {
            upstream.cancel(`upstream_status_${upstream.status}`);
            sendFrame(client, {
              type: 'error',
              subId,
              code: 'REMOTE_STREAM_ERROR',
              message: `远端节点会话流返回 HTTP ${upstream.status}`
            });
            return;
          }
          sendFrame(client, {
            type: 'subscribed',
            subId,
            topic: 'session',
            sessionId,
            nodeId,
            after
          });
          await pumpRemoteSessionSseToWs({
            stream: upstream.stream,
            isDisposed: () => disposed || client.closed,
            onEvent: (eventName, data, seq) => {
              if (disposed || client.closed) return;
              if (eventName !== 'recovery' && eventName !== 'output_plugin_interaction') {
                if (typeof seq === 'number' && Number.isFinite(seq)) {
                  if (seq <= lastSequence) return;
                  lastSequence = seq;
                }
              }
              sendFrame(client, {
                type: 'event',
                subId,
                topic: 'session',
                event: eventName,
                ...(seq !== undefined ? { seq } : {}),
                data
              });
            }
          });
        } catch (error) {
          if (disposed || client.closed) return;
          sendFrame(client, {
            type: 'error',
            subId,
            code: 'REMOTE_STREAM_ERROR',
            message: error instanceof Error ? error.message : String(error)
          });
        }
      })();

      return { dispose };
    }

    let disposed = false;
    let lastSequence = after;
    let buffering = true;
    let draining = false;
    const buffered: AgentEvent[] = [];

    const isStopped = () => disposed || client.closed || client.ws.readyState !== WebSocket.OPEN;

    const emitSessionEvent = (event: AgentEvent): boolean => {
      if (isStopped()) return false;
      const payload = share ? redactEventForShare(event) : event;
      if (typeof payload.sequence === 'number' && Number.isFinite(payload.sequence)) {
        if (payload.sequence <= lastSequence) return true;
        lastSequence = payload.sequence;
      }
      return sendFrame(client, {
        type: 'event',
        subId,
        topic: 'session',
        event: payload.type,
        seq: payload.sequence,
        data: payload
      });
    };

    const waitForBackpressure = async (): Promise<boolean> => {
      let waits = 0;
      while (!isStopped() && client.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        if (++waits > 50) {
          return false;
        }
        await waitBriefly(20);
      }
      return !isStopped();
    };

    const enqueueBuffered = (event: AgentEvent) => {
      if (typeof event.sequence === 'number' && Number.isFinite(event.sequence) && event.sequence <= lastSequence) {
        return;
      }
      if (buffered.length >= maxBufferedEvents) {
        dispose();
        sendFrame(client, {
          type: 'error',
          subId,
          code: 'STREAM_OVERFLOW',
          message: '实时事件消费过慢，已重置该会话订阅。'
        });
        client.subs.delete(subId);
        return;
      }
      buffered.push(event);
    };

    const drainBuffered = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      try {
        while (!isStopped() && buffered.length > 0) {
          const batch = buffered.splice(0);
          for (const event of batch) {
            if (isStopped()) return;
            if (client.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
              const ok = await waitForBackpressure();
              if (!ok) {
                dispose();
                client.subs.delete(subId);
                return;
              }
            }
            if (!emitSessionEvent(event)) return;
          }
        }
        if (!isStopped()) {
          buffering = false;
        }
      } finally {
        draining = false;
      }
    };

    const unsubRuntime = deps.runtime.subscribe(sessionId, event => {
      if (isStopped()) return;
      if (buffering) {
        enqueueBuffered(event);
        return;
      }
      if (client.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        buffering = true;
        enqueueBuffered(event);
        void drainBuffered();
        return;
      }
      emitSessionEvent(event);
    });

    const unsubRecovery = deps.taskRecovery?.onChange(record => {
      if (isStopped() || record.sessionId !== sessionId) return;
      sendFrame(client, {
        type: 'event',
        subId,
        topic: 'session',
        event: 'recovery',
        data: record
      });
    });

    const unsubOutputPlugin = deps.outputPlugins?.onInteraction(event => {
      if (isStopped() || event.sessionId !== sessionId) return;
      sendFrame(client, {
        type: 'event',
        subId,
        topic: 'session',
        event: 'output_plugin_interaction',
        data: event
      });
    });

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      buffered.length = 0;
      try { unsubRuntime(); } catch { /* ignore */ }
      try { unsubRecovery?.(); } catch { /* ignore */ }
      try { unsubOutputPlugin?.(); } catch { /* ignore */ }
    };

    sendFrame(client, {
      type: 'subscribed',
      subId,
      topic: 'session',
      sessionId,
      after
    });

    // 先订阅再分页回放并排空缓冲，保持与 SSE 端 streamSessionEvents 严格一致的单调防丢语义（#172）。
    void (async () => {
      try {
        for await (const event of pagedSessionEvents(deps.runtime, sessionId, lastSequence)) {
          if (isStopped()) break;
          if (client.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
            const ok = await waitForBackpressure();
            if (!ok) {
              dispose();
              client.subs.delete(subId);
              return;
            }
          }
          if (!emitSessionEvent(event)) break;
        }
        if (!isStopped()) {
          await drainBuffered();
        }
      } catch (error) {
        if (isStopped()) return;
        dispose();
        client.subs.delete(subId);
        sendFrame(client, {
          type: 'error',
          subId,
          code: 'SESSION_REPLAY_ERROR',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    })();

    return { dispose };
  };

  const attachBoardSubscription = (
    client: ActiveWsClient,
    subId: string,
    boardIdRaw: string | undefined,
    afterSeq: number | undefined,
    claim: VerifiedWebToken | null
  ): ActiveSubscription | null => {
    if (claim?.kind === 'session') {
      sendFrame(client, {
        type: 'error',
        subId,
        code: 'FORBIDDEN',
        message: '会话分享链接无权订阅看板实时事件流。'
      });
      return null;
    }
    if (!deps.boards) {
      sendFrame(client, {
        type: 'error',
        subId,
        code: 'BOARDS_UNAVAILABLE',
        message: '当前实例未启用看板服务。'
      });
      return null;
    }

    const filterBoardId = boardIdRaw?.trim() || undefined;
    let disposed = false;
    let lastSeq = afterSeq ?? 0;

    sendFrame(client, {
      type: 'subscribed',
      subId,
      topic: 'board',
      ...(filterBoardId ? { boardId: filterBoardId } : {}),
      ...(afterSeq !== undefined ? { after: afterSeq } : {})
    });

    if (afterSeq !== undefined) {
      const backlog = deps.boards.listEventsSince(afterSeq, filterBoardId, 100);
      for (const evt of backlog) {
        if (disposed || client.closed) break;
        if (evt.seq <= lastSeq) continue;
        lastSeq = evt.seq;
        sendFrame(client, {
          type: 'event',
          subId,
          topic: 'board',
          event: evt.eventType,
          id: String(evt.seq),
          seq: evt.seq,
          data: {
            seq: evt.seq,
            boardId: evt.boardId,
            actor: evt.actor,
            ...(evt.clientMutationId ? { clientMutationId: evt.clientMutationId } : {}),
            ...evt.payload,
            createdAt: evt.createdAt
          }
        });
      }
    }

    const unsubBoard = deps.boards.hub.subscribe(message => {
      if (disposed || client.closed) return;
      if (filterBoardId && message.data.boardId && message.data.boardId !== filterBoardId) return;
      const numericSeq = message.id !== undefined && Number.isFinite(Number(message.id))
        ? Math.trunc(Number(message.id))
        : (typeof message.data.seq === 'number' && Number.isFinite(message.data.seq) ? Math.trunc(message.data.seq) : undefined);
      if (numericSeq !== undefined) {
        if (numericSeq <= lastSeq) return;
        lastSeq = numericSeq;
      }
      sendFrame(client, {
        type: 'event',
        subId,
        topic: 'board',
        event: message.event,
        ...(message.id ? { id: message.id } : {}),
        ...(numericSeq !== undefined ? { seq: numericSeq } : {}),
        data: message.data
      });
    });

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        try { unsubBoard(); } catch { /* ignore */ }
      }
    };
  };

  server.on('upgrade', (request, socket, head) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://agent-dock.local');
    } catch {
      return;
    }
    if (url.pathname !== REALTIME_WS_PATH) return; // 非实时事件 WS 路径：不接管，留给其他 upgrade 处理方

    if (shuttingDown) {
      return rejectUpgrade(socket, 503, 'SERVER_SHUTTING_DOWN', '服务正在关闭');
    }

    const auth = authenticateUpgrade(request, url);
    if (!auth.ok) {
      return rejectUpgrade(socket, auth.status, auth.code, auth.message);
    }

    wss.handleUpgrade(request, socket, head, ws => {
      const subs = new Map<string, ActiveSubscription>();
      const client: ActiveWsClient = {
        ws,
        isAlive: true,
        closed: false,
        subs,
        cleanup() {
          if (client.closed) return;
          client.closed = true;
          for (const sub of [...subs.values()]) {
            try { sub.dispose(); } catch { /* ignore */ }
          }
          subs.clear();
          clients.delete(client);
          stopHeartbeatIfIdle();
        }
      };

      clients.add(client);
      ensureHeartbeat();

      ws.on('pong', () => {
        client.isAlive = true;
      });
      ws.on('close', () => client.cleanup());
      ws.on('error', () => client.cleanup());

      ws.on('message', raw => {
        if (client.closed) return;
        client.isAlive = true;
        const text = typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : Buffer.from(raw).toString('utf8');
        const frame = parseRealtimeWsClientFrame(text);
        if (!frame) {
          sendFrame(client, { type: 'error', code: 'INVALID_FRAME', message: '无法解析实时事件控制帧。' });
          return;
        }

        if (frame.type === 'ping') {
          sendFrame(client, { type: 'pong', ...(frame.ts !== undefined ? { ts: frame.ts } : {}) });
          return;
        }

        if (frame.type === 'unsubscribe') {
          const existing = subs.get(frame.subId);
          if (existing) {
            subs.delete(frame.subId);
            existing.dispose();
          }
          sendFrame(client, { type: 'unsubscribed', subId: frame.subId });
          return;
        }

        // subscribe（同 subId 幂等覆盖）
        const existing = subs.get(frame.subId);
        if (existing) {
          subs.delete(frame.subId);
          existing.dispose();
        }

        if (subs.size >= maxSubscriptionsPerClient) {
          sendFrame(client, {
            type: 'error',
            subId: frame.subId,
            code: 'TOO_MANY_SUBSCRIPTIONS',
            message: `单条连接最多允许 ${maxSubscriptionsPerClient} 个并发订阅。`
          });
          return;
        }

        let created: ActiveSubscription | null = null;
        if (frame.topic === 'global') {
          created = attachGlobalSubscription(
            client,
            frame.subId,
            frame.channels,
            auth.claim?.kind === 'session' ? auth.claim.sessionId : undefined
          );
        } else if (frame.topic === 'session') {
          created = attachSessionSubscription(
            client,
            frame.subId,
            frame.sessionId,
            frame.nodeId,
            frame.after,
            auth.claim
          );
        } else if (frame.topic === 'board') {
          created = attachBoardSubscription(
            client,
            frame.subId,
            frame.boardId,
            frame.after,
            auth.claim
          );
        }

        if (created && !client.closed) {
          subs.set(frame.subId, created);
        } else if (created) {
          created.dispose();
        }
      });

      sendFrame(client, {
        type: 'hello',
        protocol: REALTIME_WS_PROTOCOL_VERSION,
        heartbeatMs: heartbeatIntervalMs
      });
    });
  });

  return {
    getOpenCount: () => clients.size,
    getSubscriptionCount: () => {
      let total = 0;
      for (const client of clients) total += client.subs.size;
      return total;
    },
    closeAll() {
      shuttingDown = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      for (const client of [...clients]) {
        const ws = client.ws;
        client.cleanup();
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1001, 'server_shutdown');
          }
        } catch {
          /* ignore */
        }
        // 保底释放半开连接，确保 Fastify preClose / server.close 永不挂死
        const forceTimer = setTimeout(() => {
          if (ws.readyState !== WebSocket.CLOSED) {
            try { ws.terminate(); } catch { /* ignore */ }
          }
        }, 80);
        forceTimer.unref?.();
      }
      clients.clear();
      try { wss.close(); } catch { /* ignore */ }
    }
  };
}
