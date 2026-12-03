import { EventEmitter } from 'node:events';
import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAllSseStreams, openSseStream } from './sse-stream.js';

class FakeRawRequest extends EventEmitter {
  destroyed = false;
}

class FakeRawResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  headers: Record<string, string> | undefined;
  statusCode: number | undefined;
  chunks: string[] = [];
  writeResult = true;
  throwOnWriteHead: Error | undefined;
  throwOnWrite: Error | undefined;
  throwOnEnd: Error | undefined;
  endCalls = 0;

  writeHead(statusCode: number, headers?: Record<string, string>) {
    if (this.throwOnWriteHead) throw this.throwOnWriteHead;
    this.statusCode = statusCode;
    this.headers = headers;
    return this;
  }

  write(chunk: string) {
    if (this.throwOnWrite) throw this.throwOnWrite;
    this.chunks.push(chunk);
    return this.writeResult;
  }

  end() {
    this.endCalls += 1;
    if (this.throwOnEnd) throw this.throwOnEnd;
    this.writableEnded = true;
    return this;
  }
}

function createFakePair() {
  const reqRaw = new FakeRawRequest();
  const resRaw = new FakeRawResponse();
  const hijack = vi.fn();
  const request = { raw: reqRaw as unknown as IncomingMessage };
  const reply = { raw: resRaw as unknown as ServerResponse, hijack };
  return { reqRaw, resRaw, request, reply, hijack };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('openSseStream & closeAllSseStreams (#40)', () => {
  it('handles pre-closed streams safely without calling writeHead, adding to streams, or leaking timers', () => {
    vi.useFakeTimers();
    const { reqRaw, resRaw, request, reply, hijack } = createFakePair();
    reqRaw.destroyed = true;
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({ request, reply, streams, heartbeatMs: 1_000 });

    expect(hijack).toHaveBeenCalledTimes(1);
    expect(stream.isClosed()).toBe(true);
    expect(resRaw.statusCode).toBeUndefined();
    expect(resRaw.chunks).toEqual([]);
    expect(streams.size).toBe(0);

    stream.onClose(cleanup);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(stream.write('data: late\n\n')).toBe(false);
    expect(resRaw.chunks).toEqual([]);

    vi.advanceTimersByTime(5_000);
    expect(resRaw.chunks).toEqual([]);

    // 即使关闭后底层 socket 才发出 EPIPE，也不能抛出未捕获异常
    expect(() => resRaw.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    expect(() => reqRaw.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
  });

  it('guards synchronous write throws (ERR_STREAM_WRITE_AFTER_END) and runs idempotent cleanup', () => {
    vi.useFakeTimers();
    const { resRaw, request, reply } = createFakePair();
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({ request, reply, streams, heartbeatMs: 1_000 });
    stream.onClose(cleanup);
    expect(streams.size).toBe(1);
    expect(resRaw.chunks).toEqual([': connected\n\n']);

    resRaw.throwOnWrite = Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' });
    expect(stream.write('data: boom\n\n')).toBe(false);
    expect(stream.isClosed()).toBe(true);
    expect(streams.size).toBe(0);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 再次写入或调用 close/end 均为幂等无副作用
    expect(stream.write('data: again\n\n')).toBe(false);
    stream.close();
    stream.end();
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 心跳定时器已清除，不会继续写入
    vi.advanceTimersByTime(10_000);
    expect(resRaw.chunks).toEqual([': connected\n\n']);
  });

  it('catches EPIPE / ECONNRESET error events before and after close without crashing', () => {
    const { reqRaw, resRaw, request, reply } = createFakePair();
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({ request, reply, streams });
    stream.onClose(cleanup);

    expect(() => resRaw.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    expect(stream.isClosed()).toBe(true);
    expect(streams.size).toBe(0);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 关闭后再次收到延迟 socket error 也不能抛出 unhandled error
    expect(() => resRaw.emit('error', Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
    expect(() => reqRaw.emit('error', Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))).not.toThrow();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('resolves backpressure drain() on drain event and aborts immediately on close or error', async () => {
    const first = createFakePair();
    const stream1 = openSseStream({ request: first.request, reply: first.reply, heartbeatMs: 0 });
    first.resRaw.writeResult = false;
    expect(stream1.write('data: big\n\n')).toBe(false);
    let drained = false;
    const drainPromise1 = stream1.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    first.resRaw.emit('drain');
    await drainPromise1;
    expect(drained).toBe(true);
    stream1.close();

    // 等待 drain 期间对端断连（close）-> 立刻 resolve，绝不挂死
    const second = createFakePair();
    const stream2 = openSseStream({ request: second.request, reply: second.reply, heartbeatMs: 0 });
    second.resRaw.writeResult = false;
    expect(stream2.write('data: big\n\n')).toBe(false);
    const drainPromise2 = stream2.drain();
    second.resRaw.emit('close');
    await drainPromise2;
    expect(stream2.isClosed()).toBe(true);

    // 等待 drain 期间触发 EPIPE error -> 立刻 resolve，绝不挂死也不抛未捕获异常
    const third = createFakePair();
    const stream3 = openSseStream({ request: third.request, reply: third.reply, heartbeatMs: 0 });
    third.resRaw.writeResult = false;
    expect(stream3.write('data: big\n\n')).toBe(false);
    const drainPromise3 = stream3.drain();
    third.resRaw.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
    await drainPromise3;
    expect(stream3.isClosed()).toBe(true);
  });

  it('ignores request.raw close when closeOnRequestClose is false (POST SSE endpoints)', () => {
    const { reqRaw, resRaw, request, reply } = createFakePair();
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({
      request,
      reply,
      streams,
      closeOnRequestClose: false,
      initialPayload: false,
      heartbeatMs: 0
    });
    stream.onClose(cleanup);

    // POST 请求体读完触发 request.raw close，不能关闭响应流
    reqRaw.destroyed = true;
    reqRaw.emit('close');
    expect(stream.isClosed()).toBe(false);
    expect(stream.write('event: delta\ndata: {"text":"hi"}\n\n')).toBe(true);
    expect(resRaw.chunks).toEqual(['event: delta\ndata: {"text":"hi"}\n\n']);
    expect(cleanup).not.toHaveBeenCalled();

    // 只有 reply.raw close / end 才关闭流
    resRaw.emit('close');
    expect(stream.isClosed()).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(streams.size).toBe(0);
  });

  it('closeAllSseStreams safely ends active streams and skips ended/destroyed/throwing streams on shutdown', () => {
    const active = new FakeRawResponse();
    const alreadyEnded = new FakeRawResponse();
    alreadyEnded.writableEnded = true;
    const destroyed = new FakeRawResponse();
    destroyed.destroyed = true;
    const throwing = new FakeRawResponse();
    throwing.throwOnEnd = new Error('ERR_STREAM_DESTROYED');

    const streams = new Set<ServerResponse>([
      active as unknown as ServerResponse,
      alreadyEnded as unknown as ServerResponse,
      destroyed as unknown as ServerResponse,
      throwing as unknown as ServerResponse
    ]);

    expect(() => closeAllSseStreams(streams)).not.toThrow();
    expect(streams.size).toBe(0);
    expect(active.endCalls).toBe(1);
    expect(active.writableEnded).toBe(true);
    expect(alreadyEnded.endCalls).toBe(0);
    expect(destroyed.endCalls).toBe(0);
    expect(throwing.endCalls).toBe(1);
  });

  it('survives abrupt client disconnect and cleanly ends active SSE streams on Fastify preClose', async () => {
    const app = Fastify();
    const streams = new Set<ServerResponse>();
    let closedCount = 0;
    app.addHook('preClose', async () => {
      closeAllSseStreams(streams);
    });
    app.get('/sse', async (request, reply) => {
      const stream = openSseStream({ request, reply, streams, heartbeatMs: 60_000 });
      stream.onClose(() => { closedCount += 1; });
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      // 1. 客户端收到首帧后突然 destroy socket
      await new Promise<void>((resolve, reject) => {
        const req = get(`${address}/sse`, res => {
          res.once('data', () => {
            res.destroy();
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => resolve());
        setTimeout(() => reject(new Error('timed out waiting for SSE chunk')), 3_000);
      });

      // 等待服务端感知 socket 断开并清理
      for (let i = 0; i < 40 && closedCount === 0; i++) {
        await new Promise(r => setTimeout(r, 20));
      }
      expect(closedCount).toBe(1);
      expect(streams.size).toBe(0);

      // 2. 保持一条活跃连接，调用 app.close() 验证 preClose 安全收口且不挂死
      let secondEnded = false;
      await new Promise<void>((resolve, reject) => {
        const req = get(`${address}/sse`, res => {
          res.on('end', () => { secondEnded = true; });
          res.on('close', () => { secondEnded = true; });
          res.once('data', () => resolve());
        });
        req.on('error', () => { secondEnded = true; });
        setTimeout(() => reject(new Error('timed out waiting for second SSE chunk')), 3_000);
      });
      expect(streams.size).toBe(1);
      await app.close();
      expect(streams.size).toBe(0);
      expect(secondEnded || closedCount >= 2).toBe(true);
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});
