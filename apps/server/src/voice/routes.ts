import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { RuntimeError, type Locale } from '@agent-dock/agent-dock-shared';
import type { VoiceConfigInput, VoiceService } from './service.js';

function createRequestAbortController(request: FastifyRequest, reply: FastifyReply): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  // For POST requests, `request.raw` emits `close` as soon as the request body finishes reading,
  // so only abort on `aborted` (premature client disconnect) or `reply.raw` `close` before `writableEnded`.
  const onReplyClose = () => {
    if (!reply.raw.writableEnded) onAbort();
  };
  request.raw.on('aborted', onAbort);
  reply.raw.on('close', onReplyClose);
  return {
    controller,
    cleanup: () => {
      request.raw.off('aborted', onAbort);
      reply.raw.off('close', onReplyClose);
    }
  };
}

function assertMasterAccess(request: FastifyRequest): void {
  const claim = (request as { webClaim?: { kind?: string } | null }).webClaim;
  if (claim?.kind === 'session') {
    throw new RuntimeError('FORBIDDEN', '会话只读令牌无权修改或调用系统语音配置', 403);
  }
}

async function sendAudioStream(
  reply: FastifyReply,
  result: { contentType: string; stream: ReadableStream<Uint8Array> },
  signal: AbortSignal
) {
  reply.header('Content-Type', result.contentType || 'audio/mpeg');
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Accel-Buffering', 'no');
  const nodeStream = Readable.fromWeb(result.stream as Parameters<typeof Readable.fromWeb>[0]);
  const onAbort = () => {
    nodeStream.destroy();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  nodeStream.once('close', () => {
    signal.removeEventListener('abort', onAbort);
  });
  return reply.send(nodeStream);
}

export async function registerVoiceRoutes(
  app: FastifyInstance,
  service?: VoiceService
): Promise<void> {
  if (!service) return;

  app.get('/api/system/voice/config', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return service.getPublicState();
  });

  app.put('/api/system/voice/config', async (request, reply) => {
    assertMasterAccess(request);
    reply.header('Cache-Control', 'no-store');
    return service.saveConfig(request.body);
  });

  app.post<{ Body: { text?: string; locale?: Locale; speed?: number; filter?: boolean } }>(
    '/api/system/voice/tts',
    async (request, reply) => {
      assertMasterAccess(request);
      const { controller, cleanup } = createRequestAbortController(request, reply);
      try {
        const result = await service.synthesizeTts(request.body ?? {}, controller.signal);
        return await sendAudioStream(reply, result, controller.signal);
      } catch (error) {
        cleanup();
        if (controller.signal.aborted) {
          if (!reply.sent) return reply.code(499).send({ error: { code: 'VOICE_TTS_ABORTED', message: 'Cancelled' } });
          return;
        }
        throw error;
      } finally {
        reply.raw.once('finish', cleanup);
        reply.raw.once('close', cleanup);
      }
    }
  );

  app.post<{ Body: { text?: string; locale?: Locale; draft?: VoiceConfigInput } }>(
    '/api/system/voice/test',
    async (request, reply) => {
      assertMasterAccess(request);
      const { controller, cleanup } = createRequestAbortController(request, reply);
      try {
        const result = await service.testTts(request.body ?? {}, controller.signal);
        return await sendAudioStream(reply, result, controller.signal);
      } catch (error) {
        cleanup();
        if (controller.signal.aborted) {
          if (!reply.sent) return reply.code(499).send({ error: { code: 'VOICE_TTS_ABORTED', message: 'Cancelled' } });
          return;
        }
        throw error;
      } finally {
        reply.raw.once('finish', cleanup);
        reply.raw.once('close', cleanup);
      }
    }
  );

  app.post<{ Body: { audioBase64?: string; mimeType?: string; language?: string } }>(
    '/api/system/voice/stt',
    { bodyLimit: 16 * 1024 * 1024 },
    async (request, reply) => {
      assertMasterAccess(request);
      const { controller, cleanup } = createRequestAbortController(request, reply);
      try {
        return await service.transcribeStt(request.body ?? {}, controller.signal);
      } finally {
        cleanup();
      }
    }
  );
}
