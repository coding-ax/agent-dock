import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { DEFAULT_HERDR_ENGINE_SETTINGS, type AgentConfig } from '@agent-dock/agent-dock-shared';
import { MockHerdrServer } from '../../../packages/herder-client/src/mock-server.js';
import { buildApp } from './app.js';
import { ExecutionEngineService } from './execution-engine-service.js';
import { OutputPluginService } from './output-plugins/index.js';

function makeAgent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: id.toUpperCase(),
    command: 'node',
    args: [],
    protocol: 'acp',
    model: 'default-model-x',
    extraModels: ['custom-proxy-model'],
    cwd: process.cwd(),
    env: {},
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: false,
    ...overrides
  };
}

describe('Server execution engine API routes & Herdr integration', () => {
  let mockHerdr: MockHerdrServer | undefined;

  afterEach(async () => {
    if (mockHerdr) {
      await mockHerdr.close();
      mockHerdr = undefined;
    }
  });

  it('exposes GET/PUT /api/execution-engines, skips ACP model probe for herder, creates herder sessions, and sends keys', async () => {
    mockHerdr = new MockHerdrServer();
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    const executionEngine = new ExecutionEngineService({
      config: repos.config,
      defaults: {
        defaultEngine: 'acpx',
        herder: {
          ...DEFAULT_HERDR_ENGINE_SETTINGS,
          socketPath,
          autoStartServer: false,
          enableTranscriptSidecar: false
        }
      },
      commandExists: cmd => ['claude', 'codex', 'agy', 'traecli', 'herdr'].includes(cmd)
    });

    const runtime = new AgentDockRuntime(repos, {
      getExecutionEngineSettings: () => executionEngine.getSettings(),
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_a, _p, onEvent) => ({
        async start() {},
        async send(prompt) {
          onEvent({ type: 'text', data: { text: `acpx:${prompt}` } });
          onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        async interrupt() {},
        async resume() {},
        async stop() {}
      })
    });

    await runtime.initialize([
      makeAgent('kimi'),
      makeAgent('trae', { name: 'Trae', command: 'traecli', args: ['acp', 'serve'] })
    ]);
    const app = await buildApp(runtime, { executionEngine });

    try {
      // 1. Overview reports both engines, 25+ supported CLIs (incl. Trae CLI), 15 transcript adapters, and live Herdr socket
      const getRes = await app.inject({ method: 'GET', url: '/api/execution-engines' });
      expect(getRes.statusCode).toBe(200);
      const overview = getRes.json();
      expect(overview.settings.defaultEngine).toBe('acpx');
      expect(overview.engines).toHaveLength(2);
      expect(overview.herderStatus.reachable).toBe(true);
      expect(overview.herderStatus.serverVersion).toBe('0.9.5');
      expect(overview.supportedClis.length).toBeGreaterThanOrEqual(25);
      expect(overview.supportedClis.find((c: { agentId: string }) => c.agentId === 'trae')).toMatchObject({
        agentId: 'trae',
        herdrKind: 'traecli',
        launchMode: 'pane-shell',
        installed: true,
        hasTranscriptSidecar: true,
        transcriptAdapterId: 'traecli-jsonl'
      });
      expect(overview.transcriptAdapters).toHaveLength(15);
      expect(overview.transcriptAdapters.map((a: { id: string }) => a.id)).toEqual(
        expect.arrayContaining([
          'claude-jsonl', 'codex-jsonl', 'antigravity-jsonl', 'cursor-jsonl',
          'traecli-jsonl', 'omp-jsonl', 'pi-jsonl', 'grok-jsonl',
          'kimi-jsonl', 'qwen-jsonl', 'copilot-jsonl', 'droid-jsonl',
          'qoder-jsonl', 'gemini-jsonl', 'opencode-jsonl'
        ])
      );

      // 2. PUT updates default engine & persists
      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/execution-engines',
        payload: { defaultEngine: 'herder', herder: { sessionName: '', enableTranscriptSidecar: false } }
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json().settings.defaultEngine).toBe('herder');

      // 3. Model discovery with engine=herder skips ACP completely and returns extraModels + defaultModel
      const modelsRes = await app.inject({ method: 'GET', url: '/api/agents/kimi/models?engine=herder' });
      expect(modelsRes.statusCode).toBe(200);
      const modelsBody = modelsRes.json();
      expect(modelsBody.source).not.toBe('acp');
      expect(modelsBody.warning).toBeUndefined();
      expect(modelsBody.defaultModel).toBe('default-model-x');
      expect(modelsBody.models.some((m: { id: string }) => m.id === 'custom-proxy-model')).toBe(true);

      // 4. POST /api/sessions with explicit engine='herder' spawns pane on mock Herdr socket
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'kimi', engine: 'herder', cwd: process.cwd() }
      });
      expect(createRes.statusCode).toBe(200);
      const createdSession = createRes.json();
      expect(createdSession.engine).toBe('herder');
      expect(createdSession.engineMeta?.paneId).toBeDefined();
      expect(createdSession.engineCapabilities?.liveTerminalAttach).toBe(true);
      expect(createdSession.engineCapabilities?.liveModelSwitch).toBe(false);

      // 5. POST /api/sessions/:id/herder/keys forwards keys to pane
      const keysRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${createdSession.id}/herder/keys`,
        payload: { keys: ['y', 'enter'] }
      });
      expect(keysRes.statusCode).toBe(200);
      expect(mockHerdr.getPane(createdSession.engineMeta.paneId)?.receivedKeys).toContainEqual(['y', 'enter']);

      // 5b. POST /api/sessions for traecli in herder mode launches cleanly in pane-shell mode
      const traeRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'trae', engine: 'herder', cwd: process.cwd() }
      });
      expect(traeRes.statusCode).toBe(200);
      const traeSession = traeRes.json();
      expect(traeSession.engine).toBe('herder');
      expect(traeSession.engineMeta?.launchMode).toBe('pane-shell');
      expect(traeSession.engineMeta?.agentKind).toBe('traecli');
      expect(traeSession.engineMeta?.paneId).toBeDefined();

      const traeKeysRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${traeSession.id}/herder/keys`,
        payload: { keys: ['enter'] }
      });
      expect(traeKeysRes.statusCode).toBe(200);
      expect(mockHerdr.getPane(traeSession.engineMeta.paneId)?.receivedKeys).toContainEqual(['enter']);

      // 6. Invalid engine rejected cleanly with 400
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { agentId: 'kimi', engine: 'invalid_engine' }
      });
      expect(badRes.statusCode).toBe(400);
    } finally {
      await app.close();
      await runtime.shutdown();
      repos.close();
    }
  });

  it('delivers output-plugin XML guidance via systemPrompt for Herdr cli-flag sessions without duplicating into Turn 1 user prompt (BUG-13)', async () => {
    const repos = createRepositories(':memory:');
    try {
      const outputPlugins = new OutputPluginService({ config: repos.config, channelMappings: repos.channelMappings });
      const session = { id: 'ses_claude_herder_sp', source: undefined, askUserQuestionEnabled: null, outputPlugins: undefined };

      const spGuidance = await outputPlugins.initialSystemPromptForSession(session);
      expect(spGuidance).toContain('[AgentDock 用户询问卡片协议]');
      expect(spGuidance).toContain('<agentdock-ask-user-question');

      // Turn 1 user prompt must remain 100% pure user text (never triggering bracketed-paste <pasted_content> refusal!)
      const turn1 = await outputPlugins.promptForSession(session, '查看 package.json 的 name 和 version');
      expect(turn1).toBe('查看 package.json 的 name 和 version');

      // Toggling plugin off mid-session still emits the disabled notice cleanly
      const turn2 = await outputPlugins.promptForSession(
        { ...session, askUserQuestionEnabled: false, outputPlugins: { 'ask-user-question': false } },
        '继续下一步'
      );
      expect(turn2).toContain('用户询问卡片协议已关闭');
    } finally {
      repos.close();
    }
  });
});
