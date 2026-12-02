/**
 * 全局多路复用 SSE 通道（GET /api/events/stream）：
 *
 * 将原先分散在每个标签页的 3 条常驻全局流（notifications / themes / locale）
 * 收敛到单条 HTTP/1.1 SSE 连接，配合前端跨标签页共享与后台降载，
 * 避免浏览器多标签页耗尽同源 6 连接上限（#25）。
 *
 * 旧独立端点（/api/notifications/stream、/api/themes/stream、/api/system/locale/stream）
 * 保持向后兼容，供 CLI 与外部调用方继续使用。
 */
import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import type { LocaleService } from './locale-service.js';
import type { NotificationService } from './notifications/service.js';
import type { ThemeService } from './themes/service.js';
import type { VerifiedWebToken } from './web-access.js';

export const GLOBAL_EVENT_CHANNELS = ['notifications', 'themes', 'locale'] as const;
export type GlobalEventChannel = (typeof GLOBAL_EVENT_CHANNELS)[number];

export interface GlobalEventsStreamServices {
  notifications?: NotificationService;
  themes?: ThemeService;
  locale?: LocaleService;
}

export interface GlobalEventsMuxFrame {
  channel: GlobalEventChannel;
  event: string;
  id?: string;
  data: unknown;
}

const VALID_CHANNELS = new Set<string>(GLOBAL_EVENT_CHANNELS);

export function parseGlobalEventChannels(raw?: string): GlobalEventChannel[] {
  if (!raw || !raw.trim()) return [...GLOBAL_EVENT_CHANNELS];
  const seen = new Set<GlobalEventChannel>();
  for (const part of raw.split(',')) {
    const channel = part.trim().toLowerCase();
    if (VALID_CHANNELS.has(channel)) seen.add(channel as GlobalEventChannel);
  }
  return [...seen];
}

export function registerGlobalEventsStreamRoute(
  app: FastifyInstance,
  services: GlobalEventsStreamServices,
  streams: Set<ServerResponse>
): void {
  app.get<{ Querystring: { channels?: string } }>('/api/events/stream', async (request, reply) => {
    const requestedChannels = parseGlobalEventChannels(request.query?.channels);
    const claim = (request as unknown as { webClaim?: VerifiedWebToken | null }).webClaim;
    const scopedSessionId = claim?.kind === 'session' ? claim.sessionId : undefined;

    reply.hijack();
    streams.add(reply.raw);
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    reply.raw.write(': connected\n\n');

    const unsubscribes: Array<() => void> = [];
    const activeChannels: GlobalEventChannel[] = [];
    let closed = false;

    const writeMux = (frame: GlobalEventsMuxFrame) => {
      if (closed || request.raw.destroyed || reply.raw.writableEnded) return;
      const eventId = frame.id ? `${frame.channel}:${frame.id}` : undefined;
      const prefix = eventId ? `id: ${eventId}\n` : '';
      reply.raw.write(`${prefix}event: mux\ndata: ${JSON.stringify(frame)}\n\n`);
    };

    if (requestedChannels.includes('notifications') && services.notifications) {
      activeChannels.push('notifications');
      unsubscribes.push(
        services.notifications.subscribe(payload => {
          if (scopedSessionId && payload.sessionId !== scopedSessionId) return;
          writeMux({
            channel: 'notifications',
            event: 'notification',
            id: payload.id,
            data: payload
          });
        })
      );
    }

    if (requestedChannels.includes('themes') && services.themes) {
      activeChannels.push('themes');
      unsubscribes.push(
        services.themes.subscribe(event => {
          writeMux({
            channel: 'themes',
            event: event.type,
            id: String(event.revision),
            data: event
          });
        })
      );
    }

    if (requestedChannels.includes('locale') && services.locale) {
      activeChannels.push('locale');
      unsubscribes.push(
        services.locale.subscribe(event => {
          writeMux({
            channel: 'locale',
            event: event.type,
            id: String(event.revision),
            data: event
          });
        })
      );
    }

    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ channels: activeChannels })}\n\n`);

    const heartbeat = setInterval(() => {
      if (!closed && !request.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(': heartbeat\n\n');
      }
    }, 15_000);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      for (const unsubscribe of unsubscribes) {
        try { unsubscribe(); } catch { /* ignore */ }
      }
      unsubscribes.length = 0;
      streams.delete(reply.raw);
    };

    request.raw.once('close', cleanup);
    reply.raw.once('close', cleanup);
  });
}
