import { describe, expect, it } from 'vitest';
import {
  ACP_IDLE_ASYNC_EVENT_SOURCE,
  pickFinalAssistantText,
  redactAsyncNoticeText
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
});
