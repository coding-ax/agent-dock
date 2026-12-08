import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { DEFAULT_HERDR_ENGINE_SETTINGS, type AgentConfig, type AgentEvent } from '@agent-dock/agent-dock-shared';
import { MockHerdrServer } from '../../../packages/herder-client/src/mock-server.js';
import { buildApp } from './app.js';
import { ExecutionEngineService } from './execution-engine-service.js';
import { saveLarkConfig } from './lark/config.js';
import { larkHandoverChannel } from './lark/handover-binding.js';
import { LARK_ASK_ACTION_SUBMIT, LARK_ASK_CARD_CHANNEL } from './lark/ask-user-question-card.js';
import { LarkMessageCoordinator, renderLarkCardElements, toLarkCardCallbackResponse } from './lark/listener.js';
import type { LarkCardService } from './lark/service.js';
import { LarkTurnSyncService, type LarkTurnSyncCardPort } from './lark/turn-sync.js';
import { LarkTurnTracker } from './lark/turn-tracker.js';
import { AskUserQuestionService } from './ask-user-question.js';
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

  it('Scenario 5: verifies Herdr x Lark turn-sync, rich Markdown fallback, source badges, XML card lock, and herder_blocked quick-key flow after v0.3.31', async () => {
    const richXmlReply = [
      'Herdr 执行总结：',
      '',
      '> [!TIP]',
      '> Herdr 混合读面与 `v0.3.31` 富文本 ==零冲突共存==，按 <kbd>Esc</kbd> 关闭全屏预览。',
      '',
      '```metrics',
      '引擎: Herdr v0.9.5 | JSONL 旁路',
      '单测通过: 100% | +0 回归',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[AgentDock] --> B[Herdr PTY]',
      '```',
      '',
      '<agentdock-ask-user-question id="herdr_lark_q1" title="确认发布策略">',
      '  <question id="channel" multi="false" allow-other="true">',
      '    <prompt>选择本次发布渠道？</prompt>',
      '    <option value="beta" recommended="true" description="先发测试版">发布 @beta</option>',
      '    <option value="latest" description="直接发正式版">发布 0.3.32 latest</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    let promptCount = 0;
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        promptCount += 1;
        if (promptCount === 1) {
          helpers.setStatus(pane.pane.pane_id, 'working');
          setTimeout(() => {
            helpers.appendOutput(pane.pane.pane_id, `${richXmlReply}\n`);
            helpers.setStatus(pane.pane.pane_id, 'done');
          }, 20);
          return;
        }
        if (text.includes('trigger-blocked')) {
          helpers.appendOutput(pane.pane.pane_id, '❯ No, exit\n  Yes, I trust this folder\n');
          setTimeout(() => {
            helpers.setStatus(pane.pane.pane_id, 'blocked', { stateLabels: { blocked: 'Trust workspace check' } });
          }, 15);
          return;
        }
        helpers.setStatus(pane.pane.pane_id, 'working');
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `Received follow-up: ${text.slice(0, 80)}\n`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 20);
      },
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('enter')) {
          helpers.appendOutput(pane.pane.pane_id, 'Trust confirmed via quick keys!\n');
          helpers.setStatus(pane.pane.pane_id, 'done');
        }
      }
    });

    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    const executionEngine = new ExecutionEngineService({
      config: repos.config,
      defaults: {
        defaultEngine: 'herder',
        herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
      },
      commandExists: cmd => ['kimi', 'herdr'].includes(cmd)
    });
    const runtime = new AgentDockRuntime(repos, {
      getExecutionEngineSettings: () => executionEngine.getSettings(),
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    const outputPlugins = new OutputPluginService({ config: repos.config, channelMappings: repos.channelMappings, runtime });
    const askService = new AskUserQuestionService({ config: repos.config, channelMappings: repos.channelMappings, runtime, outputPlugins });
    const turnTracker = new LarkTurnTracker();

    const sentCards: Array<Record<string, unknown>> = [];
    const updatedCards: Array<Record<string, unknown>> = [];
    const interactiveCards: Array<{ chatId?: string; card: Record<string, unknown> }> = [];
    let cardSeq = 0;
    const cardPort = {
      send: vi.fn(async (input: Record<string, unknown>) => {
        sentCards.push(input);
        return { messageId: `om_turn_${++cardSeq}`, chatId: 'oc_herdr_lark' };
      }),
      update: vi.fn(async (input: Record<string, unknown>) => {
        updatedCards.push(input);
        return { messageId: String(input.messageId), chatId: 'oc_herdr_lark' };
      }),
      sendText: vi.fn(async () => ({ messageId: `om_txt_${++cardSeq}`, chatId: 'oc_herdr_lark' })),
      sendInteractiveCard: vi.fn(async (input: { chatId?: string; card: Record<string, unknown> }) => {
        interactiveCards.push(input);
        return { messageId: `om_ask_${++cardSeq}`, chatId: input.chatId ?? 'oc_herdr_lark' };
      }),
      updateInteractiveCard: vi.fn(async () => ({ messageId: 'om_ask_1', chatId: 'oc_herdr_lark' })),
      getUserName: vi.fn(async () => '暮雪离歌'),
      getChat: vi.fn(async () => ({ chatId: 'oc_herdr_lark', name: 'Herdr QA 群', userCount: 1 }))
    };

    const app = await buildApp(runtime, { executionEngine });
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker,
      outputPlugins,
      resolveService: async () => cardPort as unknown as LarkTurnSyncCardPort,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });

    try {
      await runtime.initialize([makeAgent('kimi')]);
      await saveLarkConfig(repos.config, undefined, {
        appId: 'cli_herdr_bot',
        appSecret: 'secret_herdr_bot',
        name: 'Herdr 测试机器人',
        defaultAgentId: 'kimi',
        listening: true,
        pushIntervalMs: 500
      });

      const session = await runtime.start({ agentId: 'kimi', engine: 'herder', cwd: process.cwd() });
      const handoverChannel = larkHandoverChannel('cli_herdr_bot');
      await repos.channelMappings.save({
        id: `${handoverChannel}:oc_herdr_lark`,
        channel: handoverChannel,
        externalId: 'oc_herdr_lark',
        sessionId: session.id,
        extra: JSON.stringify({
          appId: 'cli_herdr_bot',
          chatId: 'oc_herdr_lark',
          sessionId: session.id,
          name: 'Herdr QA 群',
          turnSync: { enabled: true, web: true, supervision: true, schedule: true, maintenance: false }
        }),
        createdAt: new Date().toISOString()
      });

      syncService.start();

      // 1. Run Herdr turn containing v0.3.31 rich Markdown + trailing AskUserQuestion XML
      const turn1 = await runtime.send(session.id, '输出 Herdr 压测总结与发布策略选择');
      expect(turn1.status).toBe('completed');
      await syncService.flushPending();

      // Verify turn-sync card pushed with 20-origin sourceBadge + degraded rich Markdown
      const finalCardPayload = (updatedCards.at(-1) ?? sentCards.at(-1)) as {
        sourceBadge?: { label: string; color: string };
        elements?: Array<{ element_id?: string; content?: string }>;
      } | undefined;
      expect(finalCardPayload).toBeDefined();
      expect(finalCardPayload?.sourceBadge).toEqual({ label: '💻 网页同步', color: 'blue' });
      const finalOutputEl = finalCardPayload?.elements?.find(el => el.element_id === 'final_output');
      const finalContent = String(finalOutputEl?.content ?? '');
      expect(finalContent).toContain('💡 **提示**');
      expect(finalContent).toContain('**零冲突共存**');
      expect(finalContent).toContain('`Esc`');
      expect(finalContent).toContain('- **引擎**：**Herdr v0.9.5**（JSONL 旁路）');
      expect(finalContent).toContain('👇 请在下方交互卡片中确认并作答');
      expect(finalContent).not.toContain('```metrics');
      expect(finalContent).not.toContain('<agentdock-ask-user-question');

      // 2. Verify AskUserQuestion XML card dispatched with sourceBadge and locks on Lark callback
      expect(interactiveCards).toHaveLength(1);
      const askCardJson = JSON.stringify(interactiveCards[0]!.card);
      expect(askCardJson).toContain('确认发布策略');
      expect(askCardJson).toContain('💻 网页同步');

      const askMappings = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
      expect(askMappings).toHaveLength(1);
      const persistedCard = JSON.parse(askMappings[0]!.extra!) as { cardId: string; messageId: string };

      const coordinator = new LarkMessageCoordinator(
        runtime as any,
        cardPort as unknown as LarkCardService,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        () => 0,
        'ou_bot',
        undefined,
        repos.channelMappings,
        repos.config,
        askService,
        outputPlugins,
        undefined,
        turnTracker,
        10
      );
      const callbackRes = await coordinator.handleAction(
        { action: LARK_ASK_ACTION_SUBMIT, card_id: persistedCard.cardId },
        'ou_user_1',
        {
          openMessageId: persistedCard.messageId,
          openChatId: 'oc_herdr_lark',
          formValue: { q_0_sel: 'beta' }
        }
      );
      // Verify v0.3.31 Schema 2.0 synchronous locked card response
      const cbResp = toLarkCardCallbackResponse(callbackRes);
      expect(cbResp?.toast.type).toBe('success');
      expect(cbResp?.card?.type).toBe('raw');
      const syncCard = cbResp?.card?.data as { schema?: string; header?: unknown; body?: { elements?: Array<{ tag?: string; element_id?: string }> } };
      expect(syncCard?.schema).toBe('2.0');
      expect(syncCard?.header).toBeUndefined();
      expect(syncCard?.body?.elements?.some(el => el.element_id === 'card_status_header')).toBe(true);
      expect(syncCard?.body?.elements?.some(el => el.tag === 'form' || el.tag === 'button')).toBe(false);
      const lockedCardJson = JSON.stringify(syncCard);
      expect(lockedCardJson).toContain("<text_tag color='green'>已回答</text_tag>");
      expect(lockedCardJson).toContain('发布 @beta');
      expect(lockedCardJson).not.toContain(LARK_ASK_ACTION_SUBMIT);

      // Wait briefly for the dispatched answer turn on the Herdr session to settle
      await new Promise(resolve => setTimeout(resolve, 120));

      // 3. Verify herder_blocked Tier A semantic card + buttons & Tier B live-terminal guidance (zh-CN + en-US, zero CJK leaks)
      const trustBlockedEvents: AgentEvent[] = [{
        id: 'evt_blocked_1',
        sessionId: session.id,
        sequence: 99,
        type: 'permission_request',
        timestamp: new Date().toISOString(),
        data: {
          id: 'perm_h1',
          title: 'Do you trust this workspace?',
          preview: 'Do you trust this workspace?\n/tmp/lark-trust-repo\n  1. Yes, trust\n❯ 2. No, exit',
          status: 'pending',
          source: 'herder_blocked'
        }
      }];
      const zhTrustEls = JSON.stringify(renderLarkCardElements(trustBlockedEvents, { traceLimit: 10 }, false, false, {
        locale: 'zh-CN',
        taskId: 'lark_task_1',
        canResolveHerderPermission: true
      }));
      const enTrustEls = JSON.stringify(renderLarkCardElements(trustBlockedEvents, { traceLimit: 10 }, false, false, {
        locale: 'en-US',
        taskId: 'lark_task_1',
        canResolveHerderPermission: true
      }));
      expect(zhTrustEls).toContain('允许访问此工作目录？');
      expect(zhTrustEls).toContain('/tmp/lark-trust-repo');
      expect(zhTrustEls).toContain('信任并继续');
      expect(zhTrustEls).toContain('拒绝');
      expect(zhTrustEls).toContain('herder_permission_approve');
      expect(zhTrustEls).toContain('herder_permission_decline');
      expect(zhTrustEls).not.toContain('快捷按键');
      expect(zhTrustEls).not.toContain('Enter / Esc');
      expect(enTrustEls).toContain('Trust this workspace folder?');
      expect(enTrustEls).toContain('Trust & Continue');
      expect(enTrustEls).toContain('Decline');
      expect(enTrustEls).not.toContain('quick keys');
      expect(/[\u4e00-\u9fff]/.test(enTrustEls)).toBe(false);

      // Tier B (login) renders Live Terminal guidance without semantic buttons
      const loginBlockedEvents: AgentEvent[] = [{
        id: 'evt_blocked_login',
        sessionId: session.id,
        sequence: 101,
        type: 'permission_request',
        timestamp: new Date().toISOString(),
        data: {
          id: 'perm_h_login',
          title: 'CLI requires sign-in in Live Terminal',
          preview: 'Login to TRAE CLI\nPress Enter to open browser',
          status: 'pending',
          source: 'herder_blocked'
        }
      }];
      const enLoginEls = JSON.stringify(renderLarkCardElements(loginBlockedEvents, { traceLimit: 10 }, false, false, {
        locale: 'en-US',
        taskId: 'lark_task_1',
        canResolveHerderPermission: true
      }));
      expect(enLoginEls).toContain('Terminal Awaiting Sign-In');
      expect(enLoginEls).toContain('Live Terminal');
      expect(enLoginEls).not.toContain('herder_permission_approve');
      expect(/[\u4e00-\u9fff]/.test(enLoginEls)).toBe(false);

      const resolvedBlockedEvents: AgentEvent[] = [{
        ...trustBlockedEvents[0]!,
        id: 'evt_blocked_1_done',
        sequence: 100,
        data: { ...trustBlockedEvents[0]!.data, status: 'approved', resolvedVia: 'semantic' }
      }];
      const zhResolvedEls = JSON.stringify(renderLarkCardElements(resolvedBlockedEvents, { traceLimit: 10 }, false, false, { locale: 'zh-CN' }));
      const enResolvedEls = JSON.stringify(renderLarkCardElements(resolvedBlockedEvents, { traceLimit: 10 }, false, false, { locale: 'en-US' }));
      expect(zhResolvedEls).toContain('已信任工作目录');
      expect(zhResolvedEls).toContain("color='green'");
      expect(enResolvedEls).toContain('Trusted workspace folder');
      expect(enResolvedEls).toContain("color='green'");
      expect(/[\u4e00-\u9fff]/.test(enResolvedEls)).toBe(false);

      // Verify LarkMessageCoordinator.handleAction resolves herder_permission_approve cleanly through runtime
      const resolvePermissionSpy = vi.fn(async () => ({ id: 'perm_h1', status: 'approved' }));
      const larkPermCoord = new LarkMessageCoordinator(
        { ...(runtime as any), resolvePermission: resolvePermissionSpy },
        cardPort as unknown as LarkCardService,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        () => 0,
        'ou_bot',
        undefined,
        repos.channelMappings,
        repos.config,
        askService,
        outputPlugins,
        undefined,
        turnTracker,
        10
      );
      (larkPermCoord as any).tasks.set('lark_perm_task_1', {
        id: 'lark_perm_task_1',
        state: 'running',
        sessionId: session.id,
        config: { appId: 'cli_herdr_bot', appSecret: 'secret_herdr_bot' },
        event: { chatId: 'oc_herdr_lark', messageId: 'om_1', chatType: 'group', messageType: 'text', content: '{}', mentions: [] },
        requestUpdate: vi.fn(async () => undefined)
      });
      const approveRes = await larkPermCoord.handleAction(
        { action: 'herder_permission_approve', task_id: 'lark_perm_task_1', permission_id: 'perm_h1' },
        'ou_user_1'
      );
      expect(approveRes.type).toBe('success');
      expect(resolvePermissionSpy).toHaveBeenCalledWith(session.id, 'perm_h1', true);
      larkPermCoord.stop();

      const blockedTurnPromise = runtime.send(session.id, 'trigger-blocked');
      // Wait for blocked state
      for (let i = 0; i < 40; i++) {
        const s = await runtime.getSessionWithTitle(session.id);
        if (s?.state === 'waiting_for_permission' || s?.engineMeta?.blocked) break;
        await new Promise(r => setTimeout(r, 20));
      }
      // Down arrow keeps blocked; Enter unblocks cleanly via HTTP route
      const downRes = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/herder/keys`, payload: { keys: ['down'] } });
      expect(downRes.statusCode).toBe(200);
      expect((await runtime.getSessionWithTitle(session.id))?.state).toBe('waiting_for_permission');

      const enterRes = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/herder/keys`, payload: { keys: ['enter'] } });
      expect(enterRes.statusCode).toBe(200);
      const blockedTurn = await blockedTurnPromise;
      expect(blockedTurn.status).toBe('completed');
      expect(blockedTurn.finalText).toContain('Trust confirmed via quick keys!');
      coordinator.stop();
    } finally {
      syncService.close();
      await app.close();
      await runtime.shutdown();
      repos.close();
    }
  });

  it('exposes POST /api/execution-engines/herder/install and GET /install/status with managed discovery, daemon start, and unsupported platform guard', async () => {
    const repos = createRepositories(':memory:');
    let installed = false;
    const managedPath = '/tmp/sandbox-ad-home/bin/herdr';
    const installHerdr = vi.fn(async opts => {
      opts?.onProgress?.({ phase: 'downloading', progress: 60, downloadedBytes: 600, totalBytes: 1000, targetVersion: '0.9.5' });
      installed = true;
      return {
        installedPath: managedPath,
        version: 'herdr 0.9.5',
        releaseVersion: '0.9.5',
        alreadyInstalled: false,
        sha256: 'a'.repeat(64),
        verifiedSha256: true
      };
    });
    const ensureHerdrServer = vi.fn(async () => ({} as any));
    const executionEngine = new ExecutionEngineService({
      config: repos.config,
      env: { AGENTDOCK_HOME: '/tmp/sandbox-ad-home' },
      platform: 'darwin',
      arch: 'arm64',
      commandExists: cmd => installed && cmd === managedPath,
      installHerdr,
      ensureHerdrServer,
      probeHerdr: async opts => ({
        checkedAt: '2026-11-29T08:00:00.000Z',
        binaryPath: opts?.binaryPath ?? 'herdr',
        ...(installed ? { resolvedBinaryPath: managedPath } : {}),
        binarySource: installed ? 'managed' : 'none',
        managedBinaryPath: managedPath,
        canAutoInstall: true,
        installState: opts?.installState,
        binaryFound: installed,
        ...(installed ? { binaryVersion: 'herdr 0.9.5' } : {}),
        socketPath: '/tmp/herdr.sock',
        isolationMode: 'shared',
        socketExists: installed,
        reachable: installed,
        ...(installed ? { serverVersion: '0.9.5' } : {})
      })
    });

    const runtime = new AgentDockRuntime(repos, {
      getExecutionEngineSettings: () => executionEngine.getSettings(),
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    await runtime.initialize([makeAgent('kimi')]);
    const app = await buildApp(runtime, { executionEngine });

    try {
      const beforeStatus = await app.inject({ method: 'GET', url: '/api/execution-engines/herder/install/status' });
      expect(beforeStatus.statusCode).toBe(200);
      expect(beforeStatus.json()).toMatchObject({
        canAutoInstall: true,
        managedBinaryPath: managedPath,
        installState: { phase: 'idle', inProgress: false }
      });

      const beforeOverview = await app.inject({ method: 'GET', url: '/api/execution-engines' });
      expect(beforeOverview.statusCode).toBe(200);
      expect(beforeOverview.json().herderStatus).toMatchObject({
        binaryFound: false,
        binarySource: 'none',
        managedBinaryPath: managedPath,
        canAutoInstall: true
      });

      const installRes = await app.inject({
        method: 'POST',
        url: '/api/execution-engines/herder/install',
        payload: { force: false, startDaemon: true }
      });
      expect(installRes.statusCode).toBe(200);
      const installBody = installRes.json();
      expect(installHerdr).toHaveBeenCalledOnce();
      expect(ensureHerdrServer).toHaveBeenCalledOnce();
      expect(installBody).toMatchObject({
        daemonStarted: true,
        installState: { phase: 'completed', inProgress: false, progress: 100, installedPath: managedPath },
        herderStatus: {
          binaryFound: true,
          binarySource: 'managed',
          resolvedBinaryPath: managedPath,
          reachable: true,
          serverVersion: '0.9.5'
        }
      });

      const afterStatus = await app.inject({ method: 'GET', url: '/api/execution-engines/herder/install/status' });
      expect(afterStatus.statusCode).toBe(200);
      expect(afterStatus.json().installState).toMatchObject({
        phase: 'completed',
        inProgress: false,
        installedPath: managedPath
      });
    } finally {
      await app.close();
      await runtime.shutdown();
      repos.close();
    }

    // Unsupported platform (win32) returns HTTP 400 cleanly
    const winRepos = createRepositories(':memory:');
    const winEngine = new ExecutionEngineService({
      config: winRepos.config,
      platform: 'win32',
      arch: 'x64'
    });
    const winRuntime = new AgentDockRuntime(winRepos, {
      getExecutionEngineSettings: () => winEngine.getSettings(),
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    await winRuntime.initialize([makeAgent('kimi')]);
    const winApp = await buildApp(winRuntime, { executionEngine: winEngine });
    try {
      const statusRes = await winApp.inject({ method: 'GET', url: '/api/execution-engines/herder/install/status' });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().canAutoInstall).toBe(false);

      const postRes = await winApp.inject({ method: 'POST', url: '/api/execution-engines/herder/install', payload: {} });
      expect(postRes.statusCode).toBe(400);
      expect(postRes.json().error?.code).toBe('HERDR_AUTO_INSTALL_UNSUPPORTED');
    } finally {
      await winApp.close();
      await winRuntime.shutdown();
      winRepos.close();
    }
  });
});
