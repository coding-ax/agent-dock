import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActivityPanel, TimelineItem } from './TimelineItems';
import { AssistantMarkdown } from './TypewriterText';
import { I18nProvider, setLocalePreference } from './i18n';
import { TooltipProvider } from './HoverTooltip';
import type { TimelineActivityGroup, TimelineEvent } from './timeline';

const at = '2026-01-01T00:00:00.000Z';
const tool = (id: string, status: string): TimelineEvent => ({ id, sequence: 2, type: 'tool_call', timestamp: at, data: { id, name: 'Read', status } } as TimelineEvent);
const assistantText = (id: string, text: string): TimelineEvent => ({ id, sequence: 3, type: 'text', timestamp: at, data: { role: 'assistant', text } } as TimelineEvent);
const group = (events: TimelineEvent[]): TimelineActivityGroup => ({ id: `group-${events[0]!.id}`, label: 'x', labelTitle: 'x', events, startedAt: at });
const panel = (groups: TimelineActivityGroup[], ongoing = true) =>
  renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ActivityPanel, { groups, ongoing, sessionId: 's1', modelLabel: 'Claude', startedAt: at })));
// 「处理中」那一行的外壳：显示与留空时是同一个 min-h-8 节点。
const slots = (html: string) => html.split('relative min-h-8 py-1').length - 1;

describe('processing row keeps its place while tools come and go', () => {
  it('shows the processing row before any step exists', () => {
    const html = panel([]);
    expect(slots(html)).toBe(1);
    expect(html).toContain('处理中');
  });

  it('reserves the same row, empty, while a tool is still running', () => {
    // 连续工具调用会并进同一行；「处理中」若随每次起落增删，时间线就跟着上下跳 32px。
    const running = panel([group([tool('c1', 'completed'), tool('c2', 'running')])]);
    const idle = panel([group([tool('c1', 'completed'), tool('c2', 'completed')])]);
    expect(slots(running)).toBe(1);
    expect(running).not.toContain('处理中');
    expect(running).toContain('aria-hidden="true" class="relative min-h-8 py-1');
    expect(slots(idle)).toBe(1);
    expect(idle).toContain('处理中');
  });

  it('stops the step line at the last step while the reserved row is empty', () => {
    expect(panel([group([tool('c1', 'running')])])).toContain('left-2 top-2 w-px bg-zinc-200 bottom-11');
    expect(panel([group([tool('c1', 'completed')])])).toContain('left-2 top-2 w-px bg-zinc-200 bottom-3');
  });

  it('lets a streaming answer take the row over instead of reserving it below', () => {
    const html = panel([group([tool('c1', 'completed'), assistantText('a1', '好')])]);
    expect(slots(html)).toBe(0);
  });

  it('keeps elapsed time visible when a tool replaces the processing row', () => {
    const html = panel([group([tool('c1', 'running')])]);
    expect(html).not.toContain('处理中');
    expect(html).toContain('已用时');
  });

  it('never reserves the row once the turn is over', () => {
    expect(slots(panel([group([tool('c1', 'completed')])], false))).toBe(0);
  });

  it('still shows elapsed time after finishing without any recorded steps', () => {
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ActivityPanel, {
      groups: [], ongoing: false, sessionId: 's1', modelLabel: 'Claude',
      startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:08:00.000Z'
    })));
    expect(html).toContain('已处理 8 分钟');
  });
});

describe('streaming answer height', () => {
  it('occupies at least one line while streaming, even before the first character shows', () => {
    // 打字机从 0 字起播：空 article 的上下外边距叠成一个，顶替「处理中」时时间线先缩 44px 再撑开 50px。
    const streaming = renderToStaticMarkup(createElement(AssistantMarkdown, { text: '好', active: true, sessionId: 's1' }));
    expect(streaming).toContain('min-h-[1.7em]');
    expect(renderToStaticMarkup(createElement(AssistantMarkdown, { text: '好', active: false, sessionId: 's1' }))).not.toContain('min-h-[1.7em]');
  });
});

describe('final answer entrance', () => {
  const answer = (timestamp: string) => ({ id: 'a1', sequence: 3, type: 'text', timestamp, data: { role: 'assistant', text: '回答' } } as TimelineEvent);
  const render = (replay: boolean) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(TimelineItem, { event: answer(at), final: true, streaming: false, replay, sessionId: 's1' })));

  it('does not fade back in when the answer moves out of the activity panel at turn end', () => {
    expect(render(false)).not.toContain('ui-timeline-item');
  });

  it('still fades in with the rest of the history on first paint', () => {
    expect(render(true)).toContain('ui-timeline-item');
  });
});

describe('unresolved tools in completed turns (#38)', () => {
  const searchTool = (id: string, status: string, startedAt = '2026-01-01T00:00:00.000Z', completedAt?: string): TimelineEvent => ({
    id,
    sequence: 2,
    type: status === 'completed' || status === 'failed' ? 'tool_result' : 'tool_call',
    timestamp: startedAt,
    data: {
      id,
      name: 'grep_search',
      kind: 'search',
      input: { query: 'needle' },
      status,
      startedAt,
      ...(completedAt ? { completedAt } : {})
    }
  } as TimelineEvent);

  it('stops running copy, spinner, shimmer, and live elapsed once the turn is no longer ongoing (zh-CN & en-US)', () => {
    // 刻意用多小时前的起点，确认非进行态绝不会按 Date.now() 算出数小时/数天耗时。
    const mixedGroup = group([
      searchTool('s1', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:02.000Z'),
      searchTool('s2', 'running', '2026-01-01T00:00:03.000Z')
    ]);
    const singleUnresolvedGroup = group([
      searchTool('s3', 'running', '2026-01-01T00:00:03.000Z')
    ]);

    try {
      setLocalePreference('zh-CN');
      const zhMixed = renderToStaticMarkup(createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TooltipProvider, null, createElement(ActivityPanel, {
          groups: [mixedGroup],
          ongoing: false,
          hasAnswer: true,
          taskStatus: 'completed',
          sessionId: 's1',
          modelLabel: 'Trae',
          startedAt: '2026-01-01T00:00:00.000Z',
          completedAt: '2026-01-01T00:00:10.000Z',
          forceOpen: true,
          activeStepId: 'tools-s1'
        }))
      ));
      expect(zhMixed).not.toContain('正在搜索内容');
      expect(zhMixed).not.toContain('ui-shimmer-text');
      expect(zhMixed).not.toContain('animate-spin');
      expect(zhMixed).not.toContain('小时');
      expect(zhMixed).not.toContain('天');
      expect(zhMixed).toContain('状态未回传');
      expect(zhMixed).toContain('1 项状态未回传');
      expect(zhMixed).toContain('搜索了内容');
      // 展开后的 ToolCard：已完成的项保留精确耗时（2 秒），未回传项显示状态未回传且不转圈
      expect(zhMixed).toContain('2 秒');
      expect(zhMixed.split('data-tool-unresolved=""').length - 1).toBe(2);
      // 只有 1 项已完成，不得把未回传项伪造成「搜索了 2 次内容」
      expect(zhMixed).not.toContain('搜索了 2 次内容');

      const zhSingle = renderToStaticMarkup(createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TooltipProvider, null, createElement(ActivityPanel, {
          groups: [singleUnresolvedGroup],
          ongoing: false,
          hasAnswer: true,
          taskStatus: 'completed',
          sessionId: 's1',
          modelLabel: 'Trae',
          startedAt: '2026-01-01T00:00:00.000Z',
          completedAt: '2026-01-01T00:00:10.000Z',
          forceOpen: true,
          activeStepId: 'tools-s3'
        }))
      ));
      expect(zhSingle).toContain('搜索内容');
      expect(zhSingle).toContain('状态未回传');
      expect(zhSingle).not.toContain('正在搜索内容');
      expect(zhSingle).not.toContain('搜索了内容');
      expect(zhSingle).not.toContain('animate-spin');
      expect(zhSingle).not.toContain('天');
      expect(zhSingle.split('data-tool-unresolved=""').length - 1).toBe(2);

      // 进行中的轮次仍正常显示进行态文案与 ToolCard Spinner
      const zhLive = renderToStaticMarkup(createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TooltipProvider, null, createElement(ActivityPanel, {
          groups: [mixedGroup],
          ongoing: true,
          sessionId: 's1',
          modelLabel: 'Trae',
          startedAt: '2026-01-01T00:00:00.000Z',
          activeStepId: 'tools-s1'
        }))
      ));
      expect(zhLive).toContain('正在搜索内容 · 已完成 1 项');
      expect(zhLive).toContain('ui-shimmer-text');
      expect(zhLive).toContain('animate-spin');

      setLocalePreference('en-US');
      const enMixed = renderToStaticMarkup(createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TooltipProvider, null, createElement(ActivityPanel, {
          groups: [mixedGroup],
          ongoing: false,
          hasAnswer: true,
          taskStatus: 'completed',
          sessionId: 's1',
          modelLabel: 'Trae',
          startedAt: '2026-01-01T00:00:00.000Z',
          completedAt: '2026-01-01T00:00:10.000Z',
          forceOpen: true,
          activeStepId: 'tools-s1'
        }))
      ));
      expect(enMixed).toContain('No final status');
      expect(enMixed).not.toContain('Searching code');
      expect(enMixed).not.toContain('animate-spin');
      expect(enMixed).not.toContain('ui-shimmer-text');
      expect(enMixed.split('data-tool-unresolved=""').length - 1).toBe(2);
    } finally {
      setLocalePreference('zh-CN');
    }
  });

  it('does not show missing-final warning or multi-hour elapsed on a folded earlier block while the turn is still running (#37 + #38)', () => {
    const unresolvedOnlyGroup = group([searchTool('s4', 'running', '2026-01-01T00:00:03.000Z')]);
    // 独立穿插过程块仅含未回传工具且 completedAt 缺失时，标题诚实显示「查看执行过程」而不算多小时耗时。
    const unresolvedPanelHtml = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ActivityPanel, {
      groups: [unresolvedOnlyGroup],
      ongoing: false,
      hasAnswer: true,
      taskStatus: 'completed',
      sessionId: 's1',
      modelLabel: 'Trae',
      startedAt: '2026-01-01T00:00:03.000Z'
    })));
    expect(unresolvedPanelHtml).toContain('查看执行过程');
    expect(unresolvedPanelHtml).not.toContain('小时');
    expect(unresolvedPanelHtml).not.toContain('天');

    // 进行中轮次里前置过程块先收起时（taskStatus=running, ongoing=false），绝不误报「未产生最终输出」。
    const runningFoldedHtml = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ActivityPanel, {
      groups: [group([searchTool('s5', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:02.000Z')])],
      ongoing: false,
      hasAnswer: false,
      taskStatus: 'running',
      sessionId: 's1',
      modelLabel: 'Trae',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:02.000Z'
    })));
    expect(runningFoldedHtml).not.toContain('未返回最终输出');
  });
});
