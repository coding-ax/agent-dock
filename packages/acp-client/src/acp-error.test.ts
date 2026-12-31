import { describe, expect, it } from 'vitest';
import {
  describeAcpError,
  extractAcpErrorDetails,
  MAX_ACP_ERROR_DETAILS_SERIALIZED_CHARS,
  MAX_ACP_ERROR_TEXT_CHARS,
  redactAcpErrorText,
  sanitizeAcpErrorDetails
} from './acp-error.js';
import { normalizeAcpxEvent } from './index.js';

describe('ACP JSON-RPC error.data.details extraction, redaction, and safety (#230)', () => {
  it('extracts JSON-RPC error.data.details instead of bare "Internal error"', () => {
    const rpcErr = Object.assign(new Error('Internal error'), {
      code: -32603,
      data: { details: 'Codex did not return any models' }
    });

    expect(describeAcpError(rpcErr)).toBe('Codex did not return any models');
    expect(extractAcpErrorDetails(rpcErr)).toBe('Codex did not return any models');
  });

  it('extracts data.details across cause chains and acpx turnError acp.data.details payloads', () => {
    const innerRpc = Object.assign(new Error('Internal error'), {
      code: -32603,
      data: { details: 'thread ext-3 already has an active writer' }
    });
    const wrapped = new Error('无法将 Codex 权限模式设为 agent-full-access，已停止执行。', { cause: innerRpc });
    expect(describeAcpError(wrapped)).toBe('thread ext-3 already has an active writer');
    expect(extractAcpErrorDetails(wrapped)).toBe('thread ext-3 already has an active writer');

    const turnErr = Object.assign(new Error('Internal error'), {
      code: 'RUNTIME',
      acp: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Codex did not return any models' }
      }
    });
    expect(describeAcpError(turnErr)).toBe('Codex did not return any models');
    expect(extractAcpErrorDetails(turnErr)).toBe('Codex did not return any models');

    const envelope = {
      type: 'error',
      message: 'Internal error',
      error: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Upstream gateway rejected model list' }
      }
    };
    expect(describeAcpError(envelope)).toBe('Upstream gateway rejected model list');
    expect(extractAcpErrorDetails(envelope)).toBe('Upstream gateway rejected model list');
  });

  it('safely handles non-object errors, non-string details, primitives, and plain structured data', () => {
    expect(describeAcpError(null)).toBe('null');
    expect(describeAcpError(undefined)).toBe('undefined');
    expect(describeAcpError(404)).toBe('404');
    expect(describeAcpError(false)).toBe('false');
    expect(describeAcpError('plain error text')).toBe('plain error text');
    expect(extractAcpErrorDetails(null)).toBeUndefined();
    expect(extractAcpErrorDetails(undefined)).toBeUndefined();
    expect(extractAcpErrorDetails('plain string')).toBeUndefined();
    expect(extractAcpErrorDetails(123)).toBeUndefined();
    expect(extractAcpErrorDetails(new Error('SDK unavailable'))).toBeUndefined();

    const objectDetailsErr = Object.assign(new Error('Internal error'), {
      code: -32603,
      data: {
        details: {
          reason: 'empty_models_cache',
          status: 200,
          count: 0n,
          ok: false
        }
      }
    });
    const extracted = extractAcpErrorDetails(objectDetailsErr);
    expect(extracted).toEqual({
      reason: 'empty_models_cache',
      status: 200,
      count: '0',
      ok: false
    });
    expect(() => JSON.stringify(extracted)).not.toThrow();
    expect(describeAcpError(objectDetailsErr)).toContain('empty_models_cache');

    const numericDetailsErr = Object.assign(new Error('Internal error'), {
      data: { details: 503 }
    });
    expect(extractAcpErrorDetails(numericDetailsErr)).toBe(503);
    expect(describeAcpError(numericDetailsErr)).toBe('503');

    const stringDataErr = Object.assign(new Error('Internal error'), {
      data: 'raw string data detail'
    });
    expect(extractAcpErrorDetails(stringDataErr)).toBe('raw string data detail');
    expect(describeAcpError(stringDataErr)).toBe('raw string data detail');

    const nonFiniteErr = Object.assign(new Error('Internal error'), {
      data: { details: { ratio: Number.NaN, limit: Number.POSITIVE_INFINITY } }
    });
    expect(extractAcpErrorDetails(nonFiniteErr)).toEqual({ ratio: 'NaN', limit: 'Infinity' });
  });

  it('guards against circular references, excessive depth, throwing getters, and oversized payloads', () => {
    const circularCause: Record<string, unknown> = new Error('Internal error') as unknown as Record<string, unknown>;
    circularCause.cause = circularCause;
    expect(describeAcpError(circularCause)).toBe('Internal error');
    expect(extractAcpErrorDetails(circularCause)).toBeUndefined();

    const circularDetails: Record<string, unknown> = { label: 'root' };
    circularDetails.self = circularDetails;
    const circularErr = Object.assign(new Error('Internal error'), {
      data: { details: circularDetails }
    });
    const sanitizedCircular = extractAcpErrorDetails(circularErr) as Record<string, unknown>;
    expect(sanitizedCircular).toEqual({ label: 'root', self: '[Circular]' });
    expect(() => JSON.stringify(sanitizedCircular)).not.toThrow();

    // Deep nesting guard
    let deep: Record<string, unknown> = { leaf: 'bottom' };
    for (let i = 0; i < 12; i += 1) deep = { nested: deep };
    const sanitizedDeep = sanitizeAcpErrorDetails(deep);
    expect(JSON.stringify(sanitizedDeep)).toContain('[MaxDepth]');

    // Throwing getter guard
    const hostile = {};
    Object.defineProperty(hostile, 'bad', {
      enumerable: true,
      get() {
        throw new Error('boom getter');
      }
    });
    const hostileErr = Object.assign(new Error('Internal error'), {
      data: { details: hostile }
    });
    expect(extractAcpErrorDetails(hostileErr)).toEqual({ bad: '[Unreadable]' });

    // Oversized string truncation
    const hugeString = 'x'.repeat(MAX_ACP_ERROR_TEXT_CHARS + 500);
    const hugeStringErr = Object.assign(new Error('Internal error'), {
      data: { details: hugeString }
    });
    const truncatedDetails = extractAcpErrorDetails(hugeStringErr) as string;
    expect(truncatedDetails.length).toBeLessThanOrEqual(MAX_ACP_ERROR_TEXT_CHARS);
    expect(truncatedDetails.endsWith('… [truncated]')).toBe(true);
    expect(describeAcpError(hugeStringErr).length).toBeLessThanOrEqual(MAX_ACP_ERROR_TEXT_CHARS);

    // Oversized object keys, array items, and serialized budget truncation
    const manyKeys: Record<string, string> = {};
    for (let i = 0; i < 45; i += 1) manyKeys[`k${i}`] = 'v'.repeat(600);
    const bounded = sanitizeAcpErrorDetails(manyKeys);
    const serialized = JSON.stringify(bounded);
    expect(serialized.length).toBeLessThanOrEqual(MAX_ACP_ERROR_DETAILS_SERIALIZED_CHARS + 2);
    expect(serialized).toContain('[truncated]');

    const manyItems = Array.from({ length: 50 }, (_, idx) => idx);
    const boundedArr = sanitizeAcpErrorDetails(manyItems) as unknown[];
    expect(boundedArr.length).toBe(33);
    expect(boundedArr[32]).toBe('[... 18 more items]');
  });

  it('redacts sensitive credentials in both error strings and structured details while keeping diagnostics intact', () => {
    const raw = [
      'Upstream failed:',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
      'x-api-key: super-secret-header-value',
      'Cookie: session=abc123def456',
      'https://api.example.com/v1/models?api_key=sk-test1234567890abcdef&client_version=0.180.0',
      'token=ghp_1234567890abcdef1234',
      '{"api_key":"sk-live1234567890abcdef","reason":"Codex did not return any models"}',
      '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG\n-----END PRIVATE KEY-----'
    ].join('\n');

    const redacted = redactAcpErrorText(raw);
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('super-secret-header-value');
    expect(redacted).not.toContain('session=abc123def456');
    expect(redacted).not.toContain('sk-test1234567890abcdef');
    expect(redacted).not.toContain('ghp_1234567890abcdef1234');
    expect(redacted).not.toContain('sk-live1234567890abcdef');
    expect(redacted).not.toContain('MIIEvAIBADANBgkqhkiG');
    expect(redacted).toContain('Codex did not return any models');
    expect(redacted).toContain('client_version=0.180.0');
    // Idempotent
    expect(redactAcpErrorText(redacted)).toBe(redacted);

    const secretDetailsErr = Object.assign(new Error('Internal error'), {
      code: -32603,
      data: {
        details: {
          authorization: 'Bearer sk-should-hide-123456',
          api_key: 'raw-api-key-value',
          nested: { clientSecret: 'keep-or-redact', client_secret: 'secret-value-xyz' },
          reason: 'Model lookup failed with Bearer sk-inline1234567890ab'
        }
      }
    });
    const sanitized = extractAcpErrorDetails(secretDetailsErr) as Record<string, any>;
    expect(sanitized.authorization).toBe('[REDACTED]');
    expect(sanitized.api_key).toBe('[REDACTED]');
    expect(sanitized.nested.client_secret).toBe('[REDACTED]');
    expect(sanitized.reason).toBe('Model lookup failed with Bearer [REDACTED]');
    expect(JSON.stringify(sanitized)).not.toContain('sk-should-hide-123456');
    expect(JSON.stringify(sanitized)).not.toContain('raw-api-key-value');
    expect(JSON.stringify(sanitized)).not.toContain('secret-value-xyz');
    expect(JSON.stringify(sanitized)).not.toContain('sk-inline1234567890ab');
  });

  it('normalizes acpx error events with acp.data.details and redacts sensitive fields', () => {
    const normalized = normalizeAcpxEvent({
      type: 'error',
      message: 'Internal error',
      acp: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Codex did not return any models (Authorization: Bearer sk-secret1234567890)' }
      }
    });

    expect(normalized?.type).toBe('error');
    expect(normalized?.data.message).toBe('Codex did not return any models (Authorization: Bearer [REDACTED])');
    expect(normalized?.data.details).toBe('Codex did not return any models (Authorization: Bearer [REDACTED])');
    expect(JSON.stringify(normalized?.data.detail)).not.toContain('sk-secret1234567890');

    const bare = normalizeAcpxEvent({ type: 'error' });
    expect(bare?.type).toBe('error');
    expect(bare?.data.message).toBe('Agent error');
  });
});
