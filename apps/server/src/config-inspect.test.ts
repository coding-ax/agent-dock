import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  ENV_REDACTED_PLACEHOLDER,
  EXECUTION_ENGINE_CONFIG_KEY,
  RuntimeError,
  type ConfigRepository
} from '@agent-dock/agent-dock-shared';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { buildApp } from './app.js';
import { createCliProgram } from './cli-program.js';
import {
  parseConfigInspectFilters,
  runConfigInspect,
  type ConfigInspectResponse
} from './config-inspect.js';
import { larkBotsConfigKey } from './lark/config.js';
import { INTERNAL_SPOKE_AUTH_HEADER } from './nodes/security.js';
import { publicUrlConfigKey } from './share-link.js';
import {
  issueMasterToken,
  issueSessionToken,
  webAccessCookieNameFor
} from './web-access.js';

function createMemoryConfigRepo(initial: Record<string, string> = {}): ConfigRepository {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    async get(key: string) {
      return store.get(key);
    },
    async set(key: string, value: string) {
      store.set(key, value);
    }
  };
}

function createStubRuntime(): AgentDockRuntime {
  return {
    listAgents: async () => [],
    listSessions: async () => [],
    getSession: async () => undefined
  } as unknown as AgentDockRuntime;
}

describe('Issue #187 Phase 3: config inspect CLI & Master-only diagnostic API', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('validates and normalizes category/scope filters and rejects invalid values', () => {
    expect(parseConfigInspectFilters({
      category: ['override,default', 'INFRA'],
      scope: 'server,lark',
      onlySet: 'true'
    })).toEqual({
      category: ['override', 'default', 'infra'],
      scope: ['server', 'lark'],
      onlySet: true,
      includeInternal: false,
      includeOutbound: false,
      includeDeprecated: false
    });

    expect(parseConfigInspectFilters({ all: true })).toEqual({
      onlySet: false,
      includeInternal: true,
      includeOutbound: true,
      includeDeprecated: true
    });

    expect(() => parseConfigInspectFilters({ category: 'bogus' })).toThrow(RuntimeError);
    expect(() => parseConfigInspectFilters({ scope: 'nonexistent' })).toThrow(RuntimeError);
  });

  it('parses `agent-dock config inspect` CLI options via createCliProgram', async () => {
    const configInspect = vi.fn();
    const program = createCliProgram('0.4.49', { configInspect });
    await program.parseAsync([
      'node',
      'agent-dock',
      'config',
      'inspect',
      '--json',
      '--only-set',
      '-c', 'override',
      '-c', 'default',
      '-s', 'server,lark',
      '--include-internal',
      '--daemon'
    ]);
    expect(configInspect).toHaveBeenCalledWith(expect.objectContaining({
      json: true,
      onlySet: true,
      category: ['override', 'default'],
      scope: ['server,lark'],
      includeInternal: true,
      daemon: true
    }));
  });

  it('runs local `config inspect` in text and JSON modes while strictly redacting secrets and never-expose vars', async () => {
    const rawSecret = 'cli_lark_secret_DO_NOT_LEAK_XYZ987';
    const rawAgentsSecret = 'sk-agents-json-secret-DO_NOT_LEAK';
    const rawDesktopNonce = 'desktop-instance-nonce-DO_NOT_LEAK';
    const rawGroupToken = 'group-tools-bearer-DO_NOT_LEAK';

    const env: NodeJS.ProcessEnv = {
      AGENTDOCK_HOST: '127.0.0.1',
      AGENTDOCK_PORT: '4399',
      AGENTDOCK_LOCAL_ONLY: 'true',
      HERDR_SOCKET_PATH: '/tmp/herdr-compat.sock',
      LARK_APP_ID: 'cli_visible_app_id',
      LARK_APP_SECRET: rawSecret,
      AGENTDOCK_AGENTS_JSON: JSON.stringify([{ id: 'custom', env: { API_KEY: rawAgentsSecret } }]),
      AGENTDOCK_DESKTOP_INSTANCE: rawDesktopNonce,
      agentdock_group_tools_token: rawGroupToken
    };

    const jsonOutput = await runConfigInspect({ json: true, onlySet: true, all: true }, { env });
    const parsed = JSON.parse(jsonOutput) as ConfigInspectResponse;
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe('local');
    expect(parsed.summary.configured).toBe(parsed.entries.length);
    expect(parsed.summary.redacted).toBeGreaterThanOrEqual(4);

    const byKey = new Map(parsed.entries.map(item => [item.key, item]));
    expect(byKey.get('AGENTDOCK_PORT')).toMatchObject({ source: 'env', effectiveValue: '4399', redacted: false });
    expect(byKey.get('AGENTDOCK_HERDR_SOCKET_PATH')).toMatchObject({
      source: 'alias',
      matchedAlias: 'HERDR_SOCKET_PATH',
      effectiveValue: '/tmp/herdr-compat.sock',
      redacted: false
    });
    expect(byKey.get('LARK_APP_ID')).toMatchObject({ source: 'env', effectiveValue: 'cli_visible_app_id', redacted: false });
    expect(byKey.get('LARK_APP_SECRET')).toMatchObject({ source: 'env', configured: true, redacted: true });
    expect(byKey.get('LARK_APP_SECRET')?.effectiveValue).toBeUndefined();
    expect(byKey.get('AGENTDOCK_AGENTS_JSON')?.effectiveValue).toBeUndefined();
    expect(byKey.get('AGENTDOCK_DESKTOP_INSTANCE')?.effectiveValue).toBeUndefined();
    expect(byKey.get('agentdock_group_tools_token')?.effectiveValue).toBeUndefined();

    const textOutput = await runConfigInspect({ onlySet: true, all: true }, { env });
    expect(textOutput).toContain('AgentDock 环境变量诊断 (local)');
    expect(textOutput).toContain('AGENTDOCK_PORT = 4399  [env]');
    expect(textOutput).toContain('AGENTDOCK_HERDR_SOCKET_PATH = /tmp/herdr-compat.sock  [alias:HERDR_SOCKET_PATH]');
    expect(textOutput).toContain(`LARK_APP_SECRET = ${ENV_REDACTED_PLACEHOLDER}  [env] {sensitive}`);

    for (const secret of [rawSecret, rawAgentsSecret, rawDesktopNonce, rawGroupToken]) {
      expect(jsonOutput).not.toContain(secret);
      expect(textOutput).not.toContain(secret);
    }
  });

  it('supports `--daemon` mode by calling `/api/config/env-inspect` with serialized query filters', async () => {
    const calls: Array<{ path: string; method: string }> = [];
    const mockResponse: ConfigInspectResponse = {
      ok: true,
      mode: 'daemon',
      summary: {
        total: 1,
        configured: 1,
        envSet: 0,
        redacted: 0,
        byCategory: { override: 1, default: 0, infra: 0, internal: 0, outbound: 0 },
        bySource: { cli: 1, env: 0, alias: 0, db: 0, builtin: 0, unset: 0 }
      },
      entries: [{
        key: 'AGENTDOCK_LOCAL_ONLY',
        category: 'override',
        valueType: 'boolean',
        precedence: 'cli > env > builtin',
        scope: ['server', 'cli', 'config'],
        sensitive: false,
        exposure: 'public',
        inEnvExample: true,
        deprecated: false,
        cliFlag: '--local-only',
        source: 'cli',
        configured: true,
        envSet: false,
        effectiveValue: 'true',
        defaultValue: 'false',
        redacted: false,
        descriptionZh: '仅本机监听',
        descriptionEn: 'Loopback only'
      }]
    };

    const text = await runConfigInspect(
      { daemon: true, category: ['override'], onlySet: true },
      {
        call: async <T>(path: string, method: 'GET') => {
          calls.push({ path, method });
          return mockResponse as unknown as T;
        }
      }
    );

    expect(calls).toEqual([{ path: '/api/config/env-inspect?category=override&onlySet=true', method: 'GET' }]);
    expect(text).toContain('AgentDock 环境变量诊断 (daemon)');
    expect(text).toContain('AGENTDOCK_LOCAL_ONLY = true  [cli]');
  });

  it('enforces Master-only auth, rejects unauthenticated/session/node requests, attributes CLI+DB+Env sources, and never leaks secrets on GET /api/config/env-inspect', async () => {
    const webSecret = 'unit-test-master-web-secret-0123456789abcdef';
    const envLarkSecret = 'env_lark_secret_NEVER_EXPOSE_001';
    const dbLarkSecret = 'db_lark_secret_NEVER_EXPOSE_002';
    const desktopNonce = 'desktop_nonce_NEVER_EXPOSE_003';

    const configRepo = createMemoryConfigRepo({
      [publicUrlConfigKey]: 'https://stored.example.com',
      [EXECUTION_ENGINE_CONFIG_KEY]: JSON.stringify({
        defaultEngine: 'herder',
        herder: {
          binaryPath: '/opt/bin/herdr',
          sessionName: 'team-box',
          socketPath: '',
          enableTranscriptSidecar: true,
          autoStartServer: false
        }
      }),
      [larkBotsConfigKey]: JSON.stringify([{
        appId: 'cli_stored_bot',
        appSecret: dbLarkSecret,
        name: 'Ops Bot',
        domain: 'https://open.larksuite.com'
      }])
    });

    const app = await buildApp(createStubRuntime(), {
      webAuth: { enabled: true, secret: webSecret },
      config: configRepo,
      nodes: {
        localNodeInstanceId: 'node_local',
        verifyInternalSpokeSecret: (secret: string) => secret === 'valid-spoke-secret'
      } as unknown as Parameters<typeof buildApp>[1] extends { nodes?: infer N } ? N : never,
      env: {
        AGENTDOCK_PORT: '4422',
        AGENTDOCK_PUBLIC_URL: 'https://env-override.example.com',
        LARK_APP_SECRET: envLarkSecret,
        AGENTDOCK_DESKTOP_INSTANCE: desktopNonce
      },
      startupFlags: {
        localOnlySource: 'cli',
        listeningDisabledSource: 'both'
      }
    });
    apps.push(app);

    const masterToken = issueMasterToken(webSecret);
    const sessionToken = issueSessionToken('ses_share_1', webSecret);
    const masterCookie = `${webAccessCookieNameFor('master', webSecret)}=${encodeURIComponent(masterToken)}`;
    const sessionCookie = `${webAccessCookieNameFor('session', webSecret)}=${encodeURIComponent(sessionToken)}`;

    // 1. Unauthenticated non-loopback request -> 401
    const unauth = await app.inject({
      method: 'GET',
      url: '/api/config/env-inspect',
      remoteAddress: '192.168.1.50',
      headers: { host: '192.168.1.10:4310' }
    });
    expect(unauth.statusCode).toBe(401);

    // 2. Session share token -> 403 FORBIDDEN (Master-only)
    const sessionRes = await app.inject({
      method: 'GET',
      url: '/api/config/env-inspect',
      remoteAddress: '192.168.1.50',
      headers: { host: '192.168.1.10:4310', cookie: sessionCookie }
    });
    expect(sessionRes.statusCode).toBe(403);

    // 2b. Cross-node proxy request -> 403 FORBIDDEN (never allowed cross-node)
    const nodeProxyRes = await app.inject({
      method: 'GET',
      url: '/api/config/env-inspect',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:4310',
        [INTERNAL_SPOKE_AUTH_HEADER]: 'valid-spoke-secret'
      }
    });
    expect(nodeProxyRes.statusCode).toBe(403);

    // 3. Invalid filter param with Master token -> 400 INVALID_ENV_FILTER
    const badFilter = await app.inject({
      method: 'GET',
      url: '/api/config/env-inspect?category=invalid_cat',
      remoteAddress: '192.168.1.50',
      headers: { host: '192.168.1.10:4310', cookie: masterCookie }
    });
    expect(badFilter.statusCode).toBe(400);
    expect(badFilter.json()).toMatchObject({ error: { code: 'INVALID_ENV_FILTER' } });

    // 4. Master token -> 200 OK with Cache-Control: no-store, accurate CLI/Env/DB sources, ZERO secret leakage
    const masterRes = await app.inject({
      method: 'GET',
      url: '/api/config/env-inspect?all=true&onlySet=true',
      remoteAddress: '192.168.1.50',
      headers: { host: '192.168.1.10:4310', cookie: masterCookie }
    });
    expect(masterRes.statusCode).toBe(200);
    expect(masterRes.headers['cache-control']).toBe('no-store');

    const rawBody = masterRes.body;
    expect(rawBody).not.toContain(envLarkSecret);
    expect(rawBody).not.toContain(dbLarkSecret);
    expect(rawBody).not.toContain(desktopNonce);
    expect(rawBody).not.toContain(webSecret);

    const payload = masterRes.json() as ConfigInspectResponse;
    expect(payload.ok).toBe(true);
    expect(payload.mode).toBe('daemon');

    const byKey = new Map(payload.entries.map(item => [item.key, item]));
    expect(byKey.get('AGENTDOCK_LOCAL_ONLY')).toMatchObject({ source: 'cli', effectiveValue: 'true', redacted: false });
    expect(byKey.get('AGENTDOCK_DISABLE_LARK_LISTENER')).toMatchObject({ source: 'cli', effectiveValue: 'true', redacted: false });
    expect(byKey.get('AGENTDOCK_PUBLIC_URL')).toMatchObject({ source: 'env', effectiveValue: 'https://env-override.example.com', redacted: false });
    expect(byKey.get('AGENTDOCK_PORT')).toMatchObject({ source: 'env', effectiveValue: '4422', redacted: false });
    expect(byKey.get('AGENTDOCK_DEFAULT_ENGINE')).toMatchObject({ source: 'db', effectiveValue: 'herder', redacted: false });
    expect(byKey.get('AGENTDOCK_HERDR_BINARY')).toMatchObject({ source: 'db', effectiveValue: '/opt/bin/herdr', redacted: false });
    expect(byKey.get('AGENTDOCK_HERDR_AUTO_START')).toMatchObject({ source: 'db', effectiveValue: 'false', redacted: false });
    expect(byKey.get('LARK_APP_ID')).toMatchObject({ source: 'db', effectiveValue: 'cli_stored_bot', redacted: false });
    expect(byKey.get('LARK_APP_SECRET')).toMatchObject({ source: 'db', configured: true, redacted: true });
    expect(byKey.get('LARK_APP_SECRET')?.effectiveValue).toBeUndefined();
    expect(byKey.get('AGENTDOCK_DESKTOP_INSTANCE')).toMatchObject({ source: 'env', configured: true, redacted: true });
    expect(byKey.get('AGENTDOCK_DESKTOP_INSTANCE')?.effectiveValue).toBeUndefined();
  });
});
