import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestTimeoutError, DEFAULT_API_TIMEOUT_MS, json } from './api';

describe('web api default request timeout (#26)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('defaults to 30s timeout constant', () => {
    expect(DEFAULT_API_TIMEOUT_MS).toBe(30_000);
  });

  it('aborts hanging requests and throws ApiRequestTimeoutError when timeoutMs elapses', async () => {
    let observedAborted = false;
    globalThis.fetch = vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        observedAborted = true;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;

    await expect(json('/api/sessions/test/config', { timeoutMs: 40 })).rejects.toBeInstanceOf(ApiRequestTimeoutError);
    expect(observedAborted).toBe(true);
  });

  it('propagates caller AbortSignal cancellation without misclassifying as timeout', async () => {
    globalThis.fetch = vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('User cancelled');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;

    const controller = new AbortController();
    const pending = json('/api/sessions', { signal: controller.signal, timeoutMs: 5_000 });
    controller.abort();

    await expect(pending).rejects.toSatisfy((error: unknown) => {
      return !(error instanceof ApiRequestTimeoutError) && error instanceof Error && error.name === 'AbortError';
    });
  });
});
