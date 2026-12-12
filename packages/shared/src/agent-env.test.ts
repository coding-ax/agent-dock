import { describe, expect, it } from 'vitest';
import {
  agentEnvRecordSchema,
  areEnvRecordsEqual,
  diffUserEnvFromEffective,
  isSensitiveAgentEnvKey,
  isValidAgentEnvKey,
  mergeAgentEnv,
  resolveAgentEnvLayers
} from './agent-env.js';

describe('agent-env validation and layering helpers', () => {
  it('validates POSIX-style env var names', () => {
    expect(isValidAgentEnvKey('HTTP_PROXY')).toBe(true);
    expect(isValidAgentEnvKey('http_proxy')).toBe(true);
    expect(isValidAgentEnvKey('_INTERNAL_2')).toBe(true);
    expect(isValidAgentEnvKey('A')).toBe(true);

    expect(isValidAgentEnvKey('')).toBe(false);
    expect(isValidAgentEnvKey('1PROXY')).toBe(false);
    expect(isValidAgentEnvKey('HTTP-PROXY')).toBe(false);
    expect(isValidAgentEnvKey('HTTP PROXY')).toBe(false);
    expect(isValidAgentEnvKey('FOO=BAR')).toBe(false);
  });

  it('detects sensitive env keys without false positives on proxy/base-url keys', () => {
    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLIENT_SECRET', 'PROXY_PASSWORD', 'DB_PASSWD', 'AWS_CREDENTIAL', 'my_token']) {
      expect(isSensitiveAgentEnvKey(key), key).toBe(true);
    }
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ANTHROPIC_BASE_URL', 'AGY_CLI_AUTO_COMPACT_OVERRIDE', 'DEBUG']) {
      expect(isSensitiveAgentEnvKey(key), key).toBe(false);
    }
  });

  it('parses, trims keys, allows empty values, and rejects invalid/duplicate keys or NUL values', () => {
    expect(agentEnvRecordSchema.parse({
      ' HTTP_PROXY ': 'http://127.0.0.1:7890',
      NO_PROXY: ''
    })).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: ''
    });

    expect(agentEnvRecordSchema.safeParse({ '1INVALID': 'x' }).success).toBe(false);
    expect(agentEnvRecordSchema.safeParse({ 'BAD-KEY': 'x' }).success).toBe(false);
    expect(agentEnvRecordSchema.safeParse({ ' FOO ': '1', FOO: '2' }).success).toBe(false);
    expect(agentEnvRecordSchema.safeParse({ FOO: 'bad\0value' }).success).toBe(false);
  });

  it('merges defaultEnv and userEnv with user precedence and migrates legacy rows cleanly', () => {
    expect(mergeAgentEnv({ A: '1', B: '2' }, { B: 'override', C: '3' })).toEqual({
      A: '1',
      B: 'override',
      C: '3'
    });

    expect(diffUserEnvFromEffective({ A: '1', B: 'override', C: '3' }, { A: '1', B: '2' })).toEqual({
      B: 'override',
      C: '3'
    });

    // Legacy built-in row without explicit userEnv
    expect(resolveAgentEnvLayers({
      builtin: true,
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', HTTP_PROXY: 'http://127.0.0.1:7890' }
    })).toEqual({
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      userEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
      effectiveEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1', HTTP_PROXY: 'http://127.0.0.1:7890' }
    });

    // Built-in row with explicit empty userEnv restores defaults
    expect(resolveAgentEnvLayers({
      builtin: true,
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      userEnv: {},
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' }
    })).toEqual({
      defaultEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' },
      userEnv: {},
      effectiveEnv: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1' }
    });

    expect(areEnvRecordsEqual({ A: '1', B: '2' }, { B: '2', A: '1' })).toBe(true);
    expect(areEnvRecordsEqual({ A: '1' }, { A: '2' })).toBe(false);
  });
});
