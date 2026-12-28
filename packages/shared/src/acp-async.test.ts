import { describe, expect, it } from 'vitest';
import {
  ACP_IDLE_ASYNC_EVENT_SOURCE,
  isIdleDiagnosticWarningLine,
  isStandaloneIdleDiagnosticChunk,
  pickFinalAssistantText,
  redactAsyncNoticeText,
  stripIdleAsyncNoticeHeader,
  stripLeadingIdleDiagnosticLines
} from './index.js';

describe('acp-async helpers (#160 stage 2)', () => {
  it('redacts tokens, API keys, Bearer headers, and extracts human message from raw JSON-RPC payloads', () => {
    expect(redactAsyncNoticeText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 failed')).toBe('Authorization: Bearer [REDACTED] failed');
    expect(redactAsyncNoticeText('api_key=sk-test1234567890abcdef and token=ghp_1234567890abcdef1234')).toBe('api_key=[REDACTED] and token=[REDACTED]');
    expect(redactAsyncNoticeText('agentdock_group_tools_token=secret_xyz_123456')).toBe('agentdock_group_tools_token=[REDACTED]');
    expect(
      redactAsyncNoticeText(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Background worker failed: Bearer sk-live1234567890abcd' } }))
    ).toBe('Background worker failed: Bearer [REDACTED]');
    // 常规路径与退出码不受误伤
    expect(redactAsyncNoticeText('构建脚本 /tmp/build.sh 退出码 1')).toBe('构建脚本 /tmp/build.sh 退出码 1');
    // 括号包裹的 Bearer 凭据保留右括号且多次脱敏严格幂等
    const wrapped = 'GPU OOM (Authorization: Bearer sk-sandbox-secret-999999)';
    const once = redactAsyncNoticeText(wrapped);
    expect(once).toBe('GPU OOM (Authorization: Bearer [REDACTED])');
    expect(redactAsyncNoticeText(redactAsyncNoticeText(once))).toBe(once);
  });

  it('excludes idle async notices from normal turn pickFinalAssistantText calculation', () => {
    const finalText = pickFinalAssistantText([
      { type: 'text', data: { role: 'user', text: '跑个任务' } },
      { type: 'text', data: { role: 'assistant', text: '正常回答' } },
      { type: 'text', data: { role: 'assistant', source: ACP_IDLE_ASYNC_EVENT_SOURCE, text: '后台异步通知' } }
    ]);
    expect(finalText).toBe('正常回答');
  });

  it('strips idle async markdown headers and identifies/strips leading CLI diagnostic warnings (#209)', () => {
    expect(stripIdleAsyncNoticeHeader('🔔 **后台任务进展通知**\n\nWarning: clamping SessionEnd hook timeout to 3s')).toBe(
      'Warning: clamping SessionEnd hook timeout to 3s'
    );
    expect(stripIdleAsyncNoticeHeader('⚠️ **后台任务异常通知**\n\n渲染进程 OOM。')).toBe('渲染进程 OOM。');
    expect(stripIdleAsyncNoticeHeader('🔔 **后台任务完成通知**\n\n后台构建已完成。')).toBe('后台构建已完成。');
    expect(stripIdleAsyncNoticeHeader('普通消息文本')).toBe('普通消息文本');

    expect(isIdleDiagnosticWarningLine('Warning: clamping SessionEnd hook timeout to 3s in /Users/x/.codex/hooks.json')).toBe(true);
    expect(isIdleDiagnosticWarningLine('⚠ Warning: deprecated flag')).toBe(true);
    expect(isIdleDiagnosticWarningLine('[WARN] fallback to default profile')).toBe(true);
    expect(isIdleDiagnosticWarningLine('(node:4123) [DEP0040] DeprecationWarning: punycode is deprecated')).toBe(true);
    expect(isIdleDiagnosticWarningLine('后台构建已完成（含 1 条 Warning: unused var）')).toBe(false);

    // 完整单条/多条诊断警告块被识别为独立诊断块；仅含前缀的分片返回 false 留待聚拢后剥离
    expect(isStandaloneIdleDiagnosticChunk('Warning: clamping SessionEnd hook timeout to 3s')).toBe(true);
    expect(isStandaloneIdleDiagnosticChunk('Warning: ')).toBe(false);
    expect(isStandaloneIdleDiagnosticChunk('Warning:')).toBe(false);
    expect(isStandaloneIdleDiagnosticChunk('(node:4123) [DEP0040] DeprecationWarning: punycode\n(Use `node --trace-deprecation ...` to show where the warning was created)')).toBe(true);
    expect(isStandaloneIdleDiagnosticChunk('Warning: hook clamped\n后台构建已完成')).toBe(false);

    // 仅剥离开头诊断行，保留后续真实通知与多行正文中的 Warning 行
    expect(stripLeadingIdleDiagnosticLines('Warning: clamping SessionEnd hook timeout to 3s')).toBe('');
    expect(stripLeadingIdleDiagnosticLines('Warning: clamping SessionEnd hook timeout to 3s\n\n后台构建已完成。')).toBe('后台构建已完成。');
    const multiLineReport = '后台构建已完成，但有以下提示：\nWarning: bundle size exceeds 500KB';
    expect(stripLeadingIdleDiagnosticLines(multiLineReport)).toBe(multiLineReport);
  });
});
