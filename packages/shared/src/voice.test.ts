import { describe, expect, it } from 'vitest';
import {
  buildDiscussHandoffPrompt,
  buildVoiceTurnStyleHint,
  DEFAULT_LOCAL_STT_MODEL_ID,
  DEFAULT_LOCAL_TTS_MODEL_ID,
  DEFAULT_PUBLIC_VOICE_CONFIG,
  filterSpokenText,
  findLocalVoiceModelSpec,
  isSpeakableAssistantEvent,
  LOCAL_TTS_SPEAKER_PRESETS,
  LOCAL_VOICE_MODEL_CATALOG,
  pickVoiceProgressCue,
  SentenceChunker,
  synthesizeDiscussBrief,
  VOICE_SILENCE_PRESETS
} from './voice.js';

describe('isSpeakableAssistantEvent', () => {
  it('accepts only assistant text events and rejects thinking, tools, status, user text, and warnings', () => {
    expect(isSpeakableAssistantEvent({ type: 'text', data: { text: '你好世界' } })).toBe(true);
    expect(isSpeakableAssistantEvent({ type: 'text', data: { role: 'assistant', text: 'Done!' } })).toBe(true);

    expect(isSpeakableAssistantEvent({ type: 'thinking', data: { text: 'Let me think...' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'tool_call', data: { name: 'bash', text: 'ls' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'tool_result', data: { text: 'ok' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'permission_request', data: { text: 'allow?' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'status', data: { state: 'thinking' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'raw_terminal', data: { text: '\x1b[32mhi' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'text', data: { role: 'user', text: 'Hi agent' } })).toBe(false);
    expect(isSpeakableAssistantEvent({ type: 'text', data: { text: 'Warning: rate limit approaching' } })).toBe(false);
  });
});

describe('filterSpokenText', () => {
  it('replaces fenced code blocks with brief cue or skips them based on codeBlockMode', () => {
    const md = [
      '我把语音过滤写好了。',
      '```ts',
      'export function foo(a: number) { return a + 1; }',
      '```',
      '你可以直接运行测试。'
    ].join('\n');

    const briefZh = filterSpokenText(md, { locale: 'zh-CN', codeBlockMode: 'brief' });
    expect(briefZh.hadCodeBlock).toBe(true);
    expect(briefZh.text).toContain('我把语音过滤写好了。');
    expect(briefZh.text).toContain('代码已输出在屏幕上。');
    expect(briefZh.text).not.toContain('export function');

    const briefEn = filterSpokenText(md, { locale: 'en-US', codeBlockMode: 'brief' });
    expect(briefEn.text).toContain('Code shown on screen.');

    const skipped = filterSpokenText(md, { locale: 'zh-CN', codeBlockMode: 'skip' });
    expect(skipped.hadCodeBlock).toBe(true);
    expect(skipped.text).not.toContain('代码已输出在屏幕上');
    expect(skipped.text).not.toContain('export function');
    expect(skipped.text).toContain('你可以直接运行测试。');
  });

  it('strips Markdown symbols, URLs, long file paths, tables, and <agentdock-*> XML cards', () => {
    const raw = [
      '## 核心进度',
      '- 修改了 [voice.ts](file:///Users/codeax/workspace/agent-dock/packages/shared/src/voice.ts#L10-L20) 与 `/Users/codeax/workspace/agent-dock/apps/server/src/voice/service.ts`',
      '- 参考文档：https://openspeech.bytedance.com/api/v3/tts/unidirectional',
      '',
      '| 项目 | 状态 |',
      '| --- | --- |',
      '| TTS | 已完成 |',
      '',
      '请看下面确认。',
      '<agentdock-ask-user-question id="q1" title="选一个方案">',
      '  <question id="c1" multi="false">',
      '    <prompt>要继续吗？</prompt>',
      '    <option value="yes">继续</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    const res = filterSpokenText(raw, { locale: 'zh-CN', codeBlockMode: 'brief' });
    expect(res.hadTable).toBe(true);
    expect(res.hadInteractiveCard).toBe(true);
    expect(res.cardTitle).toBe('选一个方案');
    expect(res.text).not.toContain('##');
    expect(res.text).not.toContain('https://');
    expect(res.text).not.toContain('/Users/codeax');
    expect(res.text).not.toContain('<agentdock-');
    expect(res.text).not.toContain('<option');
    expect(res.text).toContain('voice.ts');
    expect(res.text).toContain('service.ts');
    expect(res.text).toContain('核心进度');
    expect(res.text).toContain('表格详情已在屏幕上展示。');
  });

  it('strips unclosed streaming <agentdock-... tail so raw XML never leaks aloud', () => {
    const partial = '好的，我发一个选择卡给你。\n<agentdock-confirm-action id="c1" title="确认发布';
    const res = filterSpokenText(partial, { locale: 'zh-CN', streaming: true });
    expect(res.hadInteractiveCard).toBe(true);
    expect(res.text).toBe('好的，我发一个选择卡给你。');
  });
});

describe('SentenceChunker', () => {
  it('emits the first sentence immediately on terminal punctuation for low-latency startup', () => {
    const chunker = new SentenceChunker({ locale: 'zh-CN', codeBlockMode: 'brief' });
    expect(chunker.push('你好，我已')).toEqual([]);
    const first = chunker.push('经检查完仓库了。接下来我们');
    expect(first).toEqual(['你好，我已经检查完仓库了。']);
    const second = chunker.push('直接接入火山引擎！');
    expect(second).toEqual(['接下来我们直接接入火山引擎！']);
    expect(chunker.flush()).toEqual([]);
  });

  it('never leaks fenced code blocks or split XML tags across chunks', () => {
    const chunker = new SentenceChunker({ locale: 'zh-CN', codeBlockMode: 'skip' });
    const emitted: string[] = [];
    const chunks = [
      '先看结论。',
      '\n```typescript\nconst secret',
      ' = 123;\nconsole.log(secret);\n```\n',
      '改完直接跑单测。',
      '\n<agentdock-confirm',
      '-action id="a1" title="确认执行"><summary>ok</summary></agentdock-confirm-action>'
    ];
    for (const chunk of chunks) {
      emitted.push(...chunker.push(chunk));
    }
    emitted.push(...chunker.flush());

    const joined = emitted.join(' ');
    expect(joined).toContain('先看结论。');
    expect(joined).toContain('改完直接跑单测。');
    expect(joined).not.toContain('const secret');
    expect(joined).not.toContain('<agentdock-');
    expect(joined).toContain('确认执行');
  });
});

describe('Voice style hints & Discuss->Handoff brief helpers', () => {
  it('builds localized style hints and handoff briefs cleanly', () => {
    expect(buildVoiceTurnStyleHint('direct', 'zh-CN')).toContain('语音对话模式');
    expect(buildVoiceTurnStyleHint('discuss', 'en-US')).toContain('Brainstorm Mode');

    const brief = synthesizeDiscussBrief([
      { role: 'user', text: '想做一个只读正文、支持火山 TTS 和随时打断的语音模式' },
      { role: 'assistant', text: '收到，我们用轻量悬浮面板实现，思考过程保持静音。' },
      { role: 'user', text: '还要能先聊需求再交给交付 Agent' }
    ], 'zh-CN');

    expect(brief.userPoints).toHaveLength(2);
    expect(brief.markdown).toContain('核心诉求');
    expect(brief.markdown).toContain('已对齐思路');

    const handoff = buildDiscussHandoffPrompt(brief.markdown, 'zh-CN');
    expect(handoff).toContain('请按以下语音讨论对齐的需求摘要直接落地执行');
    expect(handoff).toContain('核心诉求');
  });

  it('exposes built-in local STT/TTS model catalog, hands-free defaults, and bilingual progress cues', () => {
    expect(DEFAULT_PUBLIC_VOICE_CONFIG.handsFree).toBe(true);
    expect(DEFAULT_PUBLIC_VOICE_CONFIG.silenceCommitMs).toBeGreaterThanOrEqual(2200);
    expect(DEFAULT_PUBLIC_VOICE_CONFIG.progressFeedback).toBe(true);
    expect(VOICE_SILENCE_PRESETS.some(p => p.ms === DEFAULT_PUBLIC_VOICE_CONFIG.silenceCommitMs)).toBe(true);
    expect(LOCAL_TTS_SPEAKER_PRESETS.length).toBeGreaterThanOrEqual(5);

    const sttSpec = findLocalVoiceModelSpec(DEFAULT_LOCAL_STT_MODEL_ID);
    const ttsSpec = findLocalVoiceModelSpec(DEFAULT_LOCAL_TTS_MODEL_ID);
    expect(sttSpec?.kind).toBe('stt');
    expect(ttsSpec?.kind).toBe('tts');
    expect(sttSpec?.mirrorUrls.length).toBeGreaterThan(0);
    expect(ttsSpec?.mirrorUrls.length).toBeGreaterThan(0);
    expect(LOCAL_VOICE_MODEL_CATALOG).toHaveLength(2);

    expect(pickVoiceProgressCue('tool', 0, 'zh-CN')).toBe('好，我查一下。');
    expect(pickVoiceProgressCue('thinking', 0, 'en-US')).toContain('think');
    expect(pickVoiceProgressCue('tool', 99, 'en-US')).toBeTruthy();
  });
});
