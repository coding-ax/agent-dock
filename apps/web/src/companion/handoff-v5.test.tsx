import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssistantState, AssistantTask, Session } from '../api';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { TooltipProvider } from '../HoverTooltip';
import { ActivityPanel, TimelineItem } from '../TimelineItems';
import type { TimelineActivityGroup, TimelineEvent } from '../timeline';
import {
  buildActorIdentity,
  compactOneLineSummary,
  extractDispatchCallsFromEvents,
  extractDispatchCallsFromGroups,
  formatDurationClock,
  markHandoffAnimationPlayed,
  parseDispatchToolEvent,
  resetPlayedHandoffAnimationsForTest,
  resolveDispatchCardState,
  resolveSupervisionCardState,
  sanitizeHumanSummary,
  shouldPlayHandoffLaunchAnimation,
  sortSupervisionItemsByPriority
} from './handoff-model';
import { HandoffRelayCard } from './HandoffRelayCard';
import { SupervisionNotice } from './SupervisionNotice';
import { SystemRoundNotice } from './LifecycleNotices';

const here = dirname(fileURLToPath(import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

afterEach(() => {
  resetPlayedHandoffAnimationsForTest();
  resetLocaleForTest('system', 'zh-CN');
});

function makeEvent(overrides: Partial<TimelineEvent> & { data: TimelineEvent['data'] }): TimelineEvent {
  return {
    id: overrides.id ?? 'ev_1',
    sequence: overrides.sequence ?? 1,
    type: overrides.type ?? 'tool_call',
    timestamp: overrides.timestamp ?? '2026-12-29T10:00:00.000Z',
    data: overrides.data
  };
}

function makeTask(overrides: Partial<AssistantTask> = {}): AssistantTask {
  return {
    id: 'atask_sse_pool',
    title: '修复非 HTTPS 多标签页 SSE 连接池耗尽',
    notes: '使用 BroadcastChannel 主从共享单条 SSE',
    doneWhen: ['8 个标签页仅维持 1 条活跃连接', '主标签关闭后 300ms 内副标签自动接管'],
    state: 'running',
    round: 0,
    sessionId: 'ses_side_1',
    ownerSessionId: 'ses_main',
    agentId: 'codex',
    model: 'gpt-5.4-codex',
    plan: false,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:01:00.000Z',
    startedAt: '2026-12-29T10:00:02.000Z',
    runStartedAt: '2026-12-29T10:00:02.000Z',
    ...overrides
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_main',
    agentId: 'claude',
    model: 'claude-opus-4-6',
    cwd: '/repo',
    state: 'idle',
    createdAt: '2026-12-29T09:00:00.000Z',
    updatedAt: '2026-12-29T10:01:00.000Z',
    ...overrides
  } as Session;
}

describe('v5 handoff-model pure logic & replay guardrails', () => {
  it('parses agent-dock task start / plan / review rework / append tool events accurately', () => {
    const startEvent = makeEvent({
      id: 'ev_start',
      data: {
        status: 'completed',
        input: {
          command: 'agent-dock task start --title "修复 SSE 连接池" --agent codex --model gpt-5.4-codex --done-when "仅维持 1 条连接" --done-when "18 条单测绿灯"'
        },
        output: {
          stdout: 'atask_sse_pool  修复 SSE 连接池\n状态：running  返工：0 轮  会话：ses_side_1\nAgent：codex  模型：gpt-5.4-codex'
        }
      }
    });

    const parsed = parseDispatchToolEvent(startEvent);
    expect(parsed).not.toBeNull();
    expect(parsed!.action).toBe('start');
    expect(parsed!.taskId).toBe('atask_sse_pool');
    expect(parsed!.title).toBe('修复 SSE 连接池');
    expect(parsed!.targetSessionId).toBe('ses_side_1');
    expect(parsed!.targetAgentId).toBe('codex');
    expect(parsed!.targetModel).toBe('gpt-5.4-codex');
    expect(parsed!.doneWhen).toEqual(['仅维持 1 条连接', '18 条单测绿灯']);
    expect(parsed!.terminal).toBe(true);
    expect(parsed!.failed).toBe(false);

    const reworkEvent = makeEvent({
      id: 'ev_rework',
      data: {
        status: 'completed',
        input: { command: 'agent-dock task review atask_sse_pool --verdict rework --note "补齐 390px 热区单测"' }
      }
    });
    const parsedRework = parseDispatchToolEvent(reworkEvent);
    expect(parsedRework?.action).toBe('rework');
    expect(parsedRework?.taskId).toBe('atask_sse_pool');
    expect(parsedRework?.reworkNote).toBe('补齐 390px 热区单测');

    // Non-rework review or regular shell commands are NOT treated as dispatch cards
    const normalShell = makeEvent({ data: { input: { command: 'pnpm test' } } });
    expect(parseDispatchToolEvent(normalShell)).toBeNull();
    const acceptedReview = makeEvent({
      data: { input: { command: 'agent-dock task review atask_sse_pool --verdict accepted' } }
    });
    expect(parseDispatchToolEvent(acceptedReview)).toBeNull();
  });

  it('matches real Antigravity multi-line bound-CLI dispatch scripts ($NODE/$CLI, heredoc containing --help, CRLF output) without false positives', () => {
    // Real production regression sample from main session ses_83d4bda0 / atask_c488ee58
    const realAntigravityCmd = [
      "NODE='/Users/codeax/.nvm/versions/node/v24.16.0/bin/node'",
      "CLI='/Users/codeax/.nvm/versions/node/v24.16.0/lib/node_modules/@agent-dock/cli/dist/cli.js'",
      '',
      "NOTES=$(cat <<'EOF'",
      '用户要求：「看下我本地 magpie 现在还有些啥」',
      '1. 运行 `which magpie`、`magpie --version`、`magpie --help`（注意 heredoc 中含 --help 与 --title "伪标题"）。',
      'EOF',
      ')',
      '',
      '"$NODE" "$CLI" task start \\',
      '  --profile lightweight \\',
      '  --cwd /Users/codeax \\',
      '  --title "只读盘点本机 magpie 当前状态与托管资产清单" \\',
      '  --done-when "纯只读检查本机 magpie 并对照 --help 核验，调用 agent-dock task report --kind done 汇报结果" \\',
      '  --notes "$NOTES"'
    ].join('\n');

    const realOutput = [
      'Command exited with code 0.',
      '',
      'Command output:',
      'atask_c488ee58-f11b-430d-9bea-6cf8d51a04cc  只读盘点本机 magpie 当前状态与托管资产清单\r',
      '状态：running  返工：0 轮  会话：ses_64975f84-efa1-415c-8a40-e6f030dea9e3  调度：ses_83d4bda0-acaa-4fc8-8fe8-965142b73c5e\r',
      '路由：lightweight  Agent：codex  目录：/Users/codeax  模型：workbuddy/deepseek-v4.1-flash  思考深度：low\r'
    ].join('\n');

    // Initial tool_call (before output arrives) MUST already match to show live dispatching card!
    const callEvent = makeEvent({
      id: 'evt_call',
      type: 'tool_call',
      data: {
        id: 'call_4585287513251059399',
        kind: 'execute',
        status: 'running',
        input: { CommandLine: realAntigravityCmd, WaitMsBeforeAsync: 10000 }
      }
    });
    const parsedCall = parseDispatchToolEvent(callEvent);
    expect(parsedCall).not.toBeNull();
    expect(parsedCall!.action).toBe('start');
    expect(parsedCall!.toolCallId).toBe('call_4585287513251059399');
    expect(parsedCall!.title).toBe('只读盘点本机 magpie 当前状态与托管资产清单');
    expect(parsedCall!.profile).toBe('lightweight');
    expect(parsedCall!.notes).toBeUndefined(); // MUST NOT leak literal "$NOTES"
    expect(parsedCall!.terminal).toBe(false);

    const resultEvent = makeEvent({
      id: 'evt_result',
      type: 'tool_result',
      data: {
        id: 'call_4585287513251059399',
        kind: 'execute',
        status: 'completed',
        input: { CommandLine: realAntigravityCmd, WaitMsBeforeAsync: 10000 },
        output: realOutput
      }
    });
    const merged = extractDispatchCallsFromEvents([callEvent, resultEvent]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.taskId).toBe('atask_c488ee58-f11b-430d-9bea-6cf8d51a04cc');
    expect(merged[0]!.targetSessionId).toBe('ses_64975f84-efa1-415c-8a40-e6f030dea9e3');
    expect(merged[0]!.targetAgentId).toBe('codex');
    expect(merged[0]!.targetModel).toBe('workbuddy/deepseek-v4.1-flash');
    expect(merged[0]!.terminal).toBe(true);

    // Direct quoted node + cli.js & npx & bound-CLI append/rework
    const directNode = parseDispatchToolEvent(makeEvent({
      data: {
        status: 'completed',
        input: { CommandLine: `'/opt/node/bin/node' '/opt/lib/node_modules/@agent-dock/cli/dist/cli.js' task plan --title "方案评审"` }
      }
    }));
    expect(directNode?.action).toBe('plan');
    expect(directNode?.title).toBe('方案评审');

    const varAppend = parseDispatchToolEvent(makeEvent({
      data: {
        status: 'completed',
        input: { CommandLine: "NODE=/usr/bin/node\nCLI=/opt/@agent-dock/cli/dist/cli.js\n\"$NODE\" \"$CLI\" task append atask_d223 --text \"$MSG\"" }
      }
    }));
    expect(varAppend?.action).toBe('append');
    expect(varAppend?.taskId).toBe('atask_d223');
    expect(varAppend?.reworkNote).toBeUndefined(); // MUST NOT leak literal "$MSG"

    // False-positive guards: help flags, grep/rg/git/node -e, task show, review accepted
    expect(parseDispatchToolEvent(makeEvent({ data: { input: { CommandLine: 'agent-dock task start --help' } } }))).toBeNull();
    expect(parseDispatchToolEvent(makeEvent({ data: { input: { CommandLine: 'rg "agent-dock task start" apps/web/src' } } }))).toBeNull();
    expect(parseDispatchToolEvent(makeEvent({ data: { input: { CommandLine: 'git commit -m "fix agent-dock task start"' } } }))).toBeNull();
    expect(parseDispatchToolEvent(makeEvent({ data: { input: { CommandLine: 'node -e "console.log(\'agent-dock task start\')"' } } }))).toBeNull();
    expect(parseDispatchToolEvent(makeEvent({
      data: {
        input: { CommandLine: "NODE=/usr/bin/node\nCLI=/opt/@agent-dock/cli/dist/cli.js\n\"$NODE\" \"$CLI\" task show atask_c488ee58" }
      }
    }))).toBeNull();
    expect(parseDispatchToolEvent(makeEvent({
      data: {
        input: { CommandLine: "NODE=/usr/bin/node\nCLI=/opt/@agent-dock/cli/dist/cli.js\n\"$NODE\" \"$CLI\" task review atask_c488ee58 --verdict accepted --note \"ok\"" }
      }
    }))).toBeNull();

    // compactOneLineSummary trims verbose production reports + evidence blocks cleanly
    const verboseReport = '已完成本机 magpie 纯只读盘点：CLI 0.1.7448（~/.local/bin/magpie），桌面 App 正在运行，Library 共 5 个 skills，共享 MCP 为空，12 个 provider、3 个插件包、7 份备份。（证据：magpie --version; magpie status; ps aux | grep magpie）（atask_c488ee58）';
    const compact = compactOneLineSummary(verboseReport);
    expect(compact.length).toBeLessThanOrEqual(76);
    expect(compact).not.toContain('证据');
    expect(compact).not.toContain('atask_');
  });

  it('strictly blocks launch animations during historical replay or duplicate mounts', () => {
    expect(shouldPlayHandoffLaunchAnimation({
      key: 'launch:ev_1',
      replay: true,
      state: 'running'
    })).toBe(false);

    expect(shouldPlayHandoffLaunchAnimation({
      key: 'launch:ev_1',
      replay: false,
      state: 'succeeded'
    })).toBe(false);

    expect(shouldPlayHandoffLaunchAnimation({
      key: 'launch:ev_live',
      replay: false,
      state: 'running'
    })).toBe(true);

    markHandoffAnimationPlayed('launch:ev_live');
    expect(shouldPlayHandoffLaunchAnimation({
      key: 'launch:ev_live',
      replay: false,
      state: 'running'
    })).toBe(false);
  });

  it('sanitizes internal protocol IDs/jargon and sorts batch supervision items by priority', () => {
    const clean = sanitizeHumanSummary(
      '已完成修复（atask_1234abcd），同步检查 ses_9988ffaa 与 daemon 状态 <agentdock-ask-user-question id="q1">x</agentdock-ask-user-question>'
    );
    expect(clean).not.toContain('atask_');
    expect(clean).not.toContain('ses_');
    expect(clean).not.toContain('daemon');
    expect(clean).not.toContain('<agentdock-');

    const sorted = sortSupervisionItemsByPriority(
      [
        { kind: 'review', title: 'R', detail: '' },
        { kind: 'user_stopped', title: 'U', detail: '' },
        { kind: 'failed', title: 'F', detail: '' },
        { kind: 'needs_you', title: 'N', detail: '' }
      ],
      () => false
    );
    expect(sorted.map(item => item.kind)).toEqual(['needs_you', 'failed', 'review', 'user_stopped']);
  });

  it('formats honest duration clocks and maps dispatch/supervision states accurately', () => {
    expect(formatDurationClock(78_000)).toBe('01:18');
    expect(formatDurationClock(3_665_000)).toBe('1:01:05');
    expect(formatDurationClock(undefined)).toBe('');

    const dispatch = parseDispatchToolEvent(makeEvent({
      data: {
        status: 'completed',
        input: { command: 'agent-dock task start --title "测试"' }
      }
    }))!;
    expect(resolveDispatchCardState({ dispatch, task: makeTask({ state: 'running', round: 0 }), turnOngoing: false })).toBe('running');
    expect(resolveDispatchCardState({ dispatch, task: makeTask({ state: 'running', round: 2 }), turnOngoing: false })).toBe('rework');
    expect(resolveDispatchCardState({ dispatch, task: makeTask({ state: 'review' }), turnOngoing: false })).toBe('review');
    expect(resolveDispatchCardState({ dispatch, task: makeTask({ state: 'closed', outcome: 'accepted' }), turnOngoing: false })).toBe('succeeded');
    expect(resolveDispatchCardState({ dispatch, task: makeTask({ state: 'closed', outcome: 'cancelled' }), turnOngoing: false })).toBe('cancelled');
    expect(resolveSupervisionCardState('needs_you')).toBe('needs');
    expect(resolveSupervisionCardState('failed')).toBe('failed');
  });

  it('deduplicates repeated dispatch calls within turn activity groups even when initial tool_call lacks taskId', () => {
    const groups: TimelineActivityGroup[] = [
      {
        id: 'g1',
        label: 'dispatch',
        labelTitle: 'dispatch',
        startedAt: '2026-12-29T10:00:00.000Z',
        events: [
          makeEvent({
            id: 'e1',
            type: 'tool_call',
            timestamp: '2026-12-29T10:00:00.000Z',
            data: { toolCallId: 'tc_a', status: 'running', input: { command: 'agent-dock task start --title "任务 A" --agent codex' } }
          }),
          makeEvent({
            id: 'e2',
            type: 'tool_result',
            timestamp: '2026-12-29T10:00:02.000Z',
            data: { toolCallId: 'tc_a', status: 'completed', input: { command: 'agent-dock task start --title "任务 A" --agent codex' }, output: 'atask_a  任务 A\n会话：ses_a' }
          })
        ]
      }
    ];
    const extracted = extractDispatchCallsFromGroups(groups);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]!.taskId).toBe('atask_a');
    expect(extracted[0]!.targetSessionId).toBe('ses_a');
    expect(extracted[0]!.startedAt).toBe('2026-12-29T10:00:00.000Z');
    expect(extracted[0]!.terminal).toBe(true);

    const claudeActor = buildActorIdentity({ agentId: 'claude', model: 'claude-sonnet-4-6', locale: 'en-US' });
    const codexActor = buildActorIdentity({ agentId: 'codex', model: 'gpt-5.4-codex', locale: 'en-US' });
    const gatewayActor = buildActorIdentity({ agentId: 'codex', model: 'workbuddy/deepseek-v4.1-flash', locale: 'en-US' });
    expect(claudeActor.modelLabel).toBe('sonnet-4-6');
    expect(codexActor.modelLabel).toBe('gpt-5.4');
    expect(gatewayActor.modelLabel).toBe('deepseek-v4.1-flash');
    expect(gatewayActor.model).toBe('workbuddy/deepseek-v4.1-flash');
  });
});

describe('v5 optical components rendering, i18n parity & CSS guards', () => {
  it('renders HandoffRelayCard with holographic rings, 3-node circuit, @lobehub/icons logo, and 4-bar equalizer without CJK leaks in en-US', () => {
    const source = buildActorIdentity({ isKitten: false, agentId: 'claude', model: 'claude-opus-4-6', locale: 'en-US' });
    const target = buildActorIdentity({ isKitten: false, agentId: 'codex', model: 'gpt-5.4-codex', locale: 'en-US' });

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(HandoffRelayCard, {
            id: 'card-1',
            state: 'running',
            source,
            target,
            title: 'Fix non-HTTPS SSE connection pool exhaustion',
            summary: 'Running BroadcastChannel failover verification…',
            anim: 'forward',
            milestones: [{ label: '2 criteria', tone: 'active' }]
          })
        )
      )
    );

    expect(html).toContain('ui-handoff-card');
    expect(html).toContain('ui-handoff-orbit-svg');
    expect(html).toContain('ui-handoff-nodes');
    expect(html).toContain('ui-handoff-eq');
    expect(html).toContain('data-icon-source="lobehub"');
    expect(html).toContain('Running');
    expect(html).toContain('Brief');
    expect(CJK_RE.test(html), `HandoffRelayCard leaked CJK in en-US: ${html}`).toBe(false);
  });

  it('persists HandoffDispatchCard on settled ActivityPanel and works without QueryClientProvider', () => {
    const groups: TimelineActivityGroup[] = [
      {
        id: 'g_dispatch',
        label: '派出便签',
        labelTitle: '派出便签',
        startedAt: '2026-12-29T10:00:00.000Z',
        completedAt: '2026-12-29T10:00:04.000Z',
        events: [
          makeEvent({
            id: 'ev_disp_1',
            type: 'tool_result',
            data: {
              status: 'completed',
              input: { command: 'agent-dock task start --title "核对暗色模式对比度" --agent gemini --model gemini-2.5-pro --done-when "对比度 ≥ 4.8:1"' },
              output: 'atask_contrast  核对暗色模式对比度\n状态：running  返工：0 轮  会话：ses_side_2\nAgent：gemini  模型：gemini-2.5-pro'
            }
          })
        ]
      }
    ];

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(ActivityPanel, {
            groups,
            ongoing: false,
            replay: true,
            sessionId: 'ses_main',
            sessionAgentId: 'claude',
            sessionModel: 'claude-opus-4-6',
            modelLabel: 'Claude',
            startedAt: '2026-12-29T10:00:00.000Z',
            completedAt: '2026-12-29T10:00:04.000Z'
          })
        )
      )
    );

    expect(html).toContain('data-persistent-handoffs');
    expect(html).toContain('核对暗色模式对比度');
    expect(html).toContain('ui-handoff-card');
    // Historical replay must NOT attach launch animation on mount
    expect(html).not.toContain('data-anim="forward"');
  });

  it('renders SupervisionNotice single optical card and multi-item priority batch digest with zero legacy boxes or raw IDs', () => {
    const qc = new QueryClient();
    const state: AssistantState = {
      mainSessionId: 'ses_main',
      mainSession: makeSession({ id: 'ses_main', agentId: 'claude', model: 'claude-opus-4-6' }),
      companion: { name: '小A同学', adoptedAt: '2026-12-01T00:00:00.000Z' },
      tasks: [
        makeTask({ id: 'atask_1', title: '重构状态机', state: 'review', agentId: 'codex', model: 'gpt-5.4-codex' }),
        makeTask({ id: 'atask_2', title: '旧版 Safari 降级策略', state: 'needs_user', agentId: 'gemini', model: 'gemini-2.5-pro' })
      ],
      watches: [],
      drafts: []
    };
    qc.setQueryData(['assistant-state'], state);
    qc.setQueryData(['sessions'], [
      makeSession({ id: 'ses_main', agentId: 'claude', model: 'claude-opus-4-6' }),
      makeSession({ id: 'ses_side_1', agentId: 'codex', model: 'gpt-5.4-codex' })
    ]);

    const singleHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'zh-CN' },
          createElement(
            TooltipProvider,
            null,
            createElement(SupervisionNotice, {
              detail: '以下是 daemon 汇总的督办信号。\n- [review] 重构状态机：已完成 18 条回归单测（atask_1）',
              timestamp: '2026-12-29T11:26:00.000Z',
              sessionId: 'ses_main',
              replay: true
            })
          )
        )
      )
    );
    expect(singleHtml).toContain('data-supervision-mode="single"');
    expect(singleHtml).toContain('ui-handoff-card');
    expect(singleHtml).toContain('ui-handoff-subline');
    // Restraint-first: main surface NEVER pushes intrusive Approve/Rework buttons; manual override stays unmounted inside the collapsed Details drawer until expanded.
    expect(singleHtml).not.toContain('>验收通过<');
    expect(singleHtml).not.toContain('>打回返工<');
    expect(singleHtml).not.toContain('data-testid="handoff-approve-btn"');
    expect(singleHtml).toContain('ui-handoff-expand-btn');
    expect(singleHtml).not.toContain('系统自动开了一轮');
    expect(singleHtml).not.toContain('atask_1');
    expect(singleHtml).not.toContain('daemon');

    const qcEn = new QueryClient();
    const stateEn: AssistantState = {
      mainSessionId: 'ses_main',
      mainSession: makeSession({ id: 'ses_main', agentId: 'claude', model: 'claude-opus-4-6' }),
      companion: { name: 'Kitten', adoptedAt: '2026-12-01T00:00:00.000Z' },
      tasks: [
        makeTask({ id: 'atask_1', title: 'Refactor state machine', state: 'review', agentId: 'codex', model: 'gpt-5.4-codex' }),
        makeTask({ id: 'atask_2', title: 'Legacy Safari fallback', state: 'needs_user', agentId: 'gemini', model: 'gemini-2.5-pro' })
      ],
      watches: [],
      drafts: []
    };
    qcEn.setQueryData(['assistant-state'], stateEn);
    qcEn.setQueryData(['sessions'], [
      makeSession({ id: 'ses_main', agentId: 'claude', model: 'claude-opus-4-6' }),
      makeSession({ id: 'ses_side_1', agentId: 'codex', model: 'gpt-5.4-codex' })
    ]);

    const batchEnHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qcEn },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(SupervisionNotice, {
              detail: '- [review] Refactor state machine：All tests green（atask_1）\n- [needs_you] Legacy Safari fallback：Need decision（atask_2）',
              timestamp: '2026-12-29T11:26:00.000Z',
              sessionId: 'ses_main',
              replay: true
            })
          )
        )
      )
    );
    expect(batchEnHtml).toContain('data-supervision-mode="batch"');
    expect(batchEnHtml).toContain('ui-digest-card');
    expect(batchEnHtml).not.toContain('atask_1');
    expect(batchEnHtml).not.toContain('atask_2');
    expect(CJK_RE.test(batchEnHtml), `Batch SupervisionNotice en-US leaked CJK: ${batchEnHtml}`).toBe(false);
  });

  it('renders maintenance round as 28px silent patrol micro-pill in both zh-CN and en-US', () => {
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(SystemRoundNotice, {
          origin: 'maintenance',
          text: '🧹 整理轮次 · 已完成便签 3 张',
          detail: '系统整理记录',
          timestamp: '2026-12-29T11:28:00.000Z'
        })
      )
    );
    expect(zhHtml).toContain('data-testid="silent-patrol-pill"');
    expect(zhHtml).toContain('ui-patrol-pill');
    expect(zhHtml).toContain('ui-patrol-dot');
    expect(zhHtml).not.toContain('系统轮次 · 不是你发的');

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(SystemRoundNotice, {
          origin: 'maintenance',
          text: '🧹 Maintenance · 3 notes tidied',
          detail: 'Silent patrol run',
          timestamp: '2026-12-29T11:28:00.000Z'
        })
      )
    );
    expect(enHtml).toContain('ui-patrol-pill');
    expect(CJK_RE.test(enHtml), `SilentPatrolPill en-US leaked CJK: ${enHtml}`).toBe(false);
  });

  it('routes injected supervision and maintenance events cleanly through TimelineItem', () => {
    const supHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(TimelineItem, {
            event: makeEvent({
              type: 'text',
              data: {
                role: 'user',
                origin: 'injected',
                text: '📋 Supervision',
                detail: '- [review] Verify contrast：All themes passed（atask_99）'
              }
            }),
            sessionId: 'ses_main',
            sessionAgentId: 'claude',
            sessionModel: 'claude-opus-4-6',
            replay: true
          })
        )
      )
    );
    expect(supHtml).toContain('data-supervision-mode="single"');
    expect(CJK_RE.test(supHtml), `TimelineItem supervision en-US leaked CJK: ${supHtml}`).toBe(false);
  });

  it('defines @property --beam-angle, 28px patrol pill, and prefers-reduced-motion disablement in companion.css', () => {
    const css = readFileSync(join(here, 'companion.css'), 'utf8');
    expect(css).toContain('@property --beam-angle');
    expect(css).toContain('.ui-patrol-pill');
    expect(css).toContain('height: 28px;');
    expect(css).toContain('.ui-handoff-eq');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });
});
