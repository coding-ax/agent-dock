import { describe, expect, it } from 'vitest';
import {
  SESSION_TITLE_MAX_CHARS,
  normalizeSessionTitle,
  resolveSessionDisplayTitle,
  resolveSessionTitle,
  summarizeFirstPromptTitle,
  summarizeSessionTitle
} from './session-title.js';

describe('summarizeSessionTitle', () => {
  it('null/undefined/纯空白 → 空串', () => {
    expect(summarizeSessionTitle(undefined)).toBe('');
    expect(summarizeSessionTitle(null)).toBe('');
    expect(summarizeSessionTitle('   \n\t ')).toBe('');
  });

  it('折叠换行与连续空白为单空格', () => {
    expect(summarizeSessionTitle('帮我\n爬   85\t个群')).toBe('帮我 爬 85 个群');
  });

  it('短文本原样返回并去首尾空白', () => {
    expect(summarizeSessionTitle('  修一下闪屏  ')).toBe('修一下闪屏');
  });

  it('超长截断并加省略号', () => {
    const out = summarizeSessionTitle('a'.repeat(200));
    expect(out).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
  });

  it('支持自定义上限', () => {
    expect(summarizeSessionTitle('abcdef', 3)).toBe('abc…');
  });
});

describe('normalizeSessionTitle', () => {
  it('接受一个已经是标题的字符串，同样折叠空白并截断', () => {
    expect(normalizeSessionTitle('  修一下  闪屏 ')).toBe('修一下 闪屏');
    expect(normalizeSessionTitle('a'.repeat(200))).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
  });

  // Agent 侧没有统一的长度约定（Claude 限 256、Codex 不限），落库前必须自己收口。
  it('全空白视为没有标题', () => {
    expect(normalizeSessionTitle('   ')).toBe('');
    expect(normalizeSessionTitle(null)).toBe('');
  });
});

describe('resolveSessionTitle', () => {
  it('三级优先级：用户 > Agent > 首条 prompt', () => {
    expect(resolveSessionTitle({ customTitle: '我起的', agentTitle: 'Agent 起的', firstPrompt: '原问题' })).toEqual({ title: '我起的', source: 'user' });
    expect(resolveSessionTitle({ agentTitle: 'Agent 起的', firstPrompt: '原问题' })).toEqual({ title: 'Agent 起的', source: 'agent' });
    expect(resolveSessionTitle({ firstPrompt: '原问题' })).toEqual({ title: '原问题', source: 'prompt' });
  });

  // 清空自定义名 = 恢复自动，靠的就是「空串不算数」这条。
  it('空白字符串的 custom/agent 不算数，继续往下回落', () => {
    expect(resolveSessionTitle({ customTitle: '  ', agentTitle: '\n', firstPrompt: '原问题' })).toEqual({ title: '原问题', source: 'prompt' });
  });

  it('三级都空时返回 undefined（调用方据此不加字段，而不是加一个空串）', () => {
    expect(resolveSessionTitle({})).toBeUndefined();
    expect(resolveSessionTitle({ customTitle: null, agentTitle: null, firstPrompt: '' })).toBeUndefined();
  });

  it('Agent 标题也走截断，不会把侧栏撑坏', () => {
    const resolved = resolveSessionTitle({ agentTitle: 'b'.repeat(300) });
    expect(resolved?.source).toBe('agent');
    expect(resolved?.title).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
  });

  it('首条 prompt 含前置控制/协议块时清洗出真实请求，但绝不改动显式 customTitle / agentTitle', () => {
    const noisyPrompt = [
      '[session protocol block]',
      '...several lines of instructions...',
      '',
      'Actual user request: investigate the failing test'
    ].join('\n');

    expect(resolveSessionTitle({ firstPrompt: noisyPrompt })).toEqual({
      title: 'Actual user request: investigate the failing test',
      source: 'prompt'
    });
    expect(resolveSessionTitle({
      customTitle: '[AgentDock 用户询问卡片协议] 调试会话',
      agentTitle: '<agentdock-context> agent title',
      firstPrompt: noisyPrompt
    })).toEqual({
      title: '[AgentDock 用户询问卡片协议] 调试会话',
      source: 'user'
    });
    expect(resolveSessionTitle({
      agentTitle: '<agentdock-context> agent title',
      firstPrompt: noisyPrompt
    })).toEqual({
      title: '<agentdock-context> agent title',
      source: 'agent'
    });
  });
});

describe('summarizeFirstPromptTitle', () => {
  it('剥离多个连续 AgentDock 交互卡片协议块并提取实际用户请求', () => {
    const prompt = [
      '[AgentDock 用户询问卡片协议]',
      '仅在真正需要用户拍板时在回复最末尾输出 XML 块。',
      '<agentdock-ask-user-question id="q1">',
      '  <question id="q1"><prompt>选择</prompt></question>',
      '</agentdock-ask-user-question>',
      '规则：标签必须闭合。',
      '',
      '[AgentDock 操作确认卡片协议]',
      '仅在高风险操作前附带确认卡。',
      '<agentdock-confirm-action id="c1"><summary>说明</summary></agentdock-confirm-action>',
      '',
      '帮我修复看板 Recent Done 被历史会话刷屏的问题'
    ].join('\n');

    expect(summarizeFirstPromptTitle(prompt)).toBe('帮我修复看板 Recent Done 被历史会话刷屏的问题');
  });

  it('剥离前置 XML 控制信封（agentdock-context / agentdock-superagent / system-reminder）', () => {
    const prompt = [
      '<agentdock-context>',
      '你的名字：小橘',
      '',
      '事项：',
      '- [atask_1] 巡检',
      '</agentdock-context>',
      '',
      '<agentdock-superagent>',
      '请先派活不要自己改代码',
      '</agentdock-superagent>',
      '',
      '<system-reminder>',
      'Internal note',
      '</system-reminder>',
      '',
      '排查 WebSocket 断线重连问题'
    ].join('\n');

    expect(summarizeFirstPromptTitle(prompt)).toBe('排查 WebSocket 断线重连问题');
  });

  it('剥离上下文衔接块、断点续跑块、定时任务头与飞书上下文头', () => {
    const bridgePrompt = [
      '[AgentDock 会话上下文衔接]',
      '以下是此前最近的对话摘要：',
      '<previous-conversation-summary turns="1">',
      '[第 1 轮 · 用户]',
      '旧消息',
      '',
      '[第 1 轮 · 助手]',
      '旧回复',
      '</previous-conversation-summary>',
      '',
      '[当前用户消息]',
      '继续完善单测覆盖率'
    ].join('\n');
    expect(summarizeFirstPromptTitle(bridgePrompt)).toBe('继续完善单测覆盖率');

    const recoveryPrompt = [
      '[AgentDock 系统断点续跑指令]',
      '上一轮因重启中断。',
      '',
      '【安全护栏 — 先核对现状，再决定续做】',
      '1. 检查 git status',
      '',
      '【中断前的原始请求】',
      '完成支付回调幂等校验'
    ].join('\n');
    expect(summarizeFirstPromptTitle(recoveryPrompt)).toBe('完成支付回调幂等校验');

    expect(summarizeFirstPromptTitle('[AgentDock 定时任务 sch_1 · 每日巡检 · 第 3 次触发]\n检查构建状态')).toBe('检查构建状态');

    const larkPrompt = [
      '[当前飞书会话]',
      '名称：研发群',
      'Chat ID：oc_123',
      '',
      '总结一下今天上线风险'
    ].join('\n');
    expect(summarizeFirstPromptTitle(larkPrompt)).toBe('总结一下今天上线风险');
  });

  it('不误伤普通用户的方括号前缀、HTML/JSX 标签与单行文本，并遵守长度截断', () => {
    expect(summarizeFirstPromptTitle('[bug] 登录按钮在 Safari 下错位')).toBe('[bug] 登录按钮在 Safari 下错位');
    expect(summarizeFirstPromptTitle('<div>修复卡片对齐问题</div>')).toBe('<div>修复卡片对齐问题</div>');
    expect(summarizeFirstPromptTitle('[AgentDock] 帮我看下这个报错')).toBe('[AgentDock] 帮我看下这个报错');

    const longReal = `[session protocol block]\nline 1\n\n${'测'.repeat(200)}`;
    const out = summarizeFirstPromptTitle(longReal);
    expect(out).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
  });

  it('纯控制信封无正文时返回空串以便回退 Agent 名称', () => {
    expect(summarizeFirstPromptTitle('<agentdock-context>仅系统上下文</agentdock-context>')).toBe('');
    expect(summarizeFirstPromptTitle('[AgentDock] 用户询问卡片协议已关闭，请不要再输出 <agentdock-ask-user-question> XML 块，直接用自然语言提问即可。')).toBe('');
  });
});

describe('resolveSessionDisplayTitle', () => {
  it('统一展示标题优先级：已计算 title > customTitle > agentTitle > 清洗后 prompt > agentName > agentId', () => {
    expect(resolveSessionDisplayTitle({ title: '已算标题', agentId: 'codex' }, { agentName: 'Codex' })).toBe('已算标题');
    expect(resolveSessionDisplayTitle({ customTitle: '手动命名', agentTitle: 'Agent 名', agentId: 'codex' }, { firstPrompt: '首条消息' })).toBe('手动命名');
    expect(resolveSessionDisplayTitle({ agentTitle: 'Agent 名', agentId: 'codex' }, { firstPrompt: '首条消息' })).toBe('Agent 名');
    expect(resolveSessionDisplayTitle({ agentId: 'codex' }, { firstPrompt: '[session protocol block]\nrules\n\n修个 bug' })).toBe('修个 bug');
    expect(resolveSessionDisplayTitle({ agentId: 'codex' }, { agentName: 'Codex CLI' })).toBe('Codex CLI');
    expect(resolveSessionDisplayTitle({ agentId: 'codex' })).toBe('codex');
  });
});
