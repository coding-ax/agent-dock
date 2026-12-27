import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const acpClientRequire = createRequire(resolve(REPO_ROOT, 'packages/acp-client/package.json'));

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('L0 contract: acpx/runtime API surface, session schema & SDK/adapter entrypoints', () => {
  it('exposes the required acpx/runtime exports, runtime methods, options, and manager introspection surface', async () => {
    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);

    for (const exportName of [
      'createAcpRuntime',
      'createAgentRegistry',
      'createRuntimeStore',
      'AcpRuntimeError',
      'isAcpRuntimeError'
    ] as const) {
      expect(typeof acpxRuntime[exportName], `acpx/runtime missing export "${exportName}"`).toBe('function');
    }

    const cwd = await mkdtemp(join(tmpdir(), 'ad-l0-api-surface-'));
    tempDirs.push(cwd);

    const runtime = acpxRuntime.createAcpRuntime({
      cwd,
      sessionStore: acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'state') }),
      agentRegistry: acpxRuntime.createAgentRegistry({ overrides: { mock: [process.execPath] } }),
      permissionMode: 'approve-all',
      nonInteractivePermissions: 'fail',
      onAcpMessage: () => undefined,
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } })
    });

    try {
      for (const methodName of [
        'ensureSession',
        'startTurn',
        'steerTurn',
        'setMode',
        'setModel',
        'setConfigOption',
        'getStatus',
        'getCapabilities',
        'close',
        'shutdown',
        'getManager'
      ] as const) {
        expect(typeof runtime[methodName], `acpx runtime instance missing method "${methodName}"`).toBe('function');
      }

      const manager = await runtime.getManager();
      expect(manager).toBeDefined();
      expect(typeof manager.resolveControlTimeoutMs).toBe('function');
      // AgentDock relies on liveClients / retainedSessionOwners for steering capability fallback introspection
      expect(
        manager.liveClients === undefined || typeof manager.liveClients[Symbol.iterator] === 'function',
        'manager.liveClients must be iterable when present'
      ).toBe(true);
      expect(
        manager.retainedSessionOwners === undefined || manager.retainedSessionOwners instanceof Map,
        'manager.retainedSessionOwners must be a Map when present'
      ).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  });

  it('round-trips acpx.session.v1 persistence record with all 6 AgentDock-critical snake_case fields', async () => {
    const acpxRuntime = await import(pathToFileURL(acpClientRequire.resolve('acpx/runtime')).href);
    const cwd = await mkdtemp(join(tmpdir(), 'ad-l0-session-schema-'));
    tempDirs.push(cwd);

    const store = acpxRuntime.createRuntimeStore({ stateDir: join(cwd, 'state') });
    const sessionKey = 'l0-schema-roundtrip';
    const nowIso = new Date().toISOString();

    const record = {
      schema: 'acpx.session.v1',
      acpxRecordId: sessionKey,
      acpSessionId: 'acp-ses-roundtrip-1',
      agentCommand: `${process.execPath} mock.mjs`,
      cwd,
      createdAt: nowIso,
      lastUsedAt: nowIso,
      lastSeq: 0,
      eventLog: {
        active_path: join(cwd, 'state', `${sessionKey}.stream.ndjson`),
        segment_count: 1,
        max_segment_bytes: 64 * 1024 * 1024,
        max_segments: 1
      },
      closed: true,
      title: 'Roundtrip Session',
      messages: [],
      updated_at: nowIso,
      cumulative_token_usage: {},
      request_token_usage: {},
      acpx: {
        session_options: {
          model: 'sonnet',
          system_prompt: 'be concise',
          env: { AGENTDOCK_PROBE: '1' }
        },
        desired_config_options: {
          'fast-mode': 'fast',
          effort: 'high'
        },
        config_options: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            name: 'Model',
            currentValue: 'sonnet',
            options: [{ value: 'sonnet', name: 'Sonnet' }]
          }
        ],
        reset_on_next_ensure: true,
        current_model_id: 'sonnet',
        current_mode_id: 'agent',
        desired_mode_id: 'agent-full-access'
      }
    };

    await store.save(record);
    const loaded = await store.load(sessionKey);
    expect(loaded).toBeDefined();
    expect(loaded.schema).toBe('acpx.session.v1');
    expect(loaded.acpx?.session_options).toEqual(record.acpx.session_options);
    expect(loaded.acpx?.desired_config_options).toEqual(record.acpx.desired_config_options);
    expect(loaded.acpx?.config_options).toEqual(record.acpx.config_options);
    expect(loaded.acpx?.reset_on_next_ensure).toBe(true);
    expect(loaded.acpx?.current_model_id).toBe('sonnet');
    expect(loaded.acpx?.current_mode_id).toBe('agent');
    expect(loaded.acpx?.desired_mode_id).toBe('agent-full-access');
  });

  it('resolves @agentclientprotocol/sdk, /unstable, claude-agent-acp bin, and codex-acp entrypoints', async () => {
    const sdk = await import(pathToFileURL(acpClientRequire.resolve('@agentclientprotocol/sdk')).href);
    expect(sdk.client).toBeDefined();
    expect(sdk.methods).toBeDefined();
    expect(typeof sdk.ndJsonStream).toBe('function');
    expect(sdk.PROTOCOL_VERSION).toBeDefined();

    const unstable = await import(pathToFileURL(acpClientRequire.resolve('@agentclientprotocol/sdk/unstable')).href);
    expect(typeof unstable.RequestError).toBe('function');
    expect(unstable.client).toBeDefined();

    // claude-agent-acp exports package.json + bin['claude-agent-acp'] (used by build.mjs and claude-acp.mjs)
    const claudePkgPath = acpClientRequire.resolve('@agentclientprotocol/claude-agent-acp/package.json');
    const claudePkg = JSON.parse(readFileSync(claudePkgPath, 'utf8')) as { bin?: string | Record<string, string> };
    const claudeBinRel = typeof claudePkg.bin === 'string' ? claudePkg.bin : claudePkg.bin?.['claude-agent-acp'];
    expect(claudeBinRel, '@agentclientprotocol/claude-agent-acp missing bin["claude-agent-acp"]').toBeTruthy();
    expect(existsSync(resolve(dirname(claudePkgPath), claudeBinRel!))).toBe(true);

    // codex-acp main entrypoint (used by build.mjs and codex-acp.mjs)
    const codexMain = acpClientRequire.resolve('@agentclientprotocol/codex-acp');
    expect(existsSync(codexMain)).toBe(true);
  });
});
