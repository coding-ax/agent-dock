import { describe, expect, it } from 'vitest';
import type { DockEvent } from './api';
import { computeLiveStreamTps, estimateTokensFromText, latestTurnUsageEventTps } from './live-tps';

const evt = (seq: number, type: DockEvent['type'], timestamp: string, data: Record<string, any>): DockEvent => ({
  id: `e_${seq}`,
  sequence: seq,
  type,
  timestamp,
  data
});

describe('live-tps 实时流式估算与校准', () => {
  it('按中英文权重估算 token 数', () => {
    // 12 ASCII chars -> 3 tokens
    expect(estimateTokensFromText('hello world!')).toBeCloseTo(3, 4);
    // 6 CJK chars -> 4 tokens
    expect(estimateTokensFromText('你好世界测试')).toBeCloseTo(4, 4);
    expect(estimateTokensFromText('')).toBe(0);
  });

  it('从最新 turn_usage 状态事件 0ms 算出校准 TPS（仅用 outputTokens）', () => {
    const events: DockEvent[] = [
      evt(1, 'status', '2026-11-26T00:00:01.000Z', { state: 'turn_usage', outputTokens: 200, thoughtTokens: 100, generationMs: 4000 }),
      evt(2, 'status', '2026-11-26T00:00:10.000Z', { state: 'turn_usage', outputTokens: 769, thoughtTokens: 547, generationMs: 6049 })
    ];
    expect(latestTurnUsageEventTps(events)).toBe(127.1);
  });

  it('流式输出期间按 3 秒滑动窗口计算实时 TPS，并在轮次结束后退出估算态', () => {
    const t0 = Date.parse('2026-11-26T00:00:00.000Z');
    const events: DockEvent[] = [
      evt(1, 'text', new Date(t0).toISOString(), { role: 'user', text: '写一段代码' }),
      // 1s: 160 ASCII chars = 40 tokens
      evt(2, 'text', new Date(t0 + 1000).toISOString(), { role: 'assistant', text: 'a'.repeat(160) }),
      // 2s: 160 ASCII chars = 40 tokens
      evt(3, 'text', new Date(t0 + 2000).toISOString(), { role: 'assistant', text: 'b'.repeat(160) }),
      // 3s: 160 ASCII chars = 40 tokens
      evt(4, 'text', new Date(t0 + 3000).toISOString(), { role: 'assistant', text: 'c'.repeat(160) })
    ];
    // t0 + 3000ms 时，样本跨度为 2000ms（1s..3s），累计 120 tokens -> 60.0 t/s
    const live = computeLiveStreamTps(events, t0 + 3000, true);
    expect(live.activeTool).toBe(false);
    expect(live.tps).toBe(60);

    // 收到 turn_usage 后立刻退出估算态，交由真实校准值接管
    const settled = computeLiveStreamTps([
      ...events,
      evt(5, 'status', new Date(t0 + 3200).toISOString(), { state: 'turn_usage', outputTokens: 120, generationMs: 2000 })
    ], t0 + 3200, true);
    expect(settled.tps).toBeNull();
  });

  it('工具执行期间保持最后生成速率且不归零衰减', () => {
    const t0 = Date.parse('2026-11-26T00:00:00.000Z');
    const events: DockEvent[] = [
      evt(1, 'text', new Date(t0).toISOString(), { role: 'user', text: '查文件' }),
      evt(2, 'thinking', new Date(t0 + 1000).toISOString(), { text: 'a'.repeat(200) }), // 50 tok
      evt(3, 'tool_call', new Date(t0 + 2000).toISOString(), { id: 'tc1', status: 'running', input: { path: 'a'.repeat(200) } }) // ~53 tok
    ];
    // 工具已经执行了 10 秒（t0 + 12000ms），仍保持 activeTool=true 且速率不归零
    const duringTool = computeLiveStreamTps(events, t0 + 12000, true);
    expect(duringTool.activeTool).toBe(true);
    expect(duringTool.phase).toBe('holding');
    expect(duringTool.tps).not.toBeNull();
    expect(duringTool.tps!).toBeGreaterThan(50);

    // 工具刚结束（tool_result）且模型仍在思考下一段输出（首字延迟 4 秒），速率继续稳定保持而不闪断为 null
    const afterToolResult = computeLiveStreamTps([
      ...events,
      evt(4, 'tool_result', new Date(t0 + 12000).toISOString(), { id: 'tc1', output: 'done' })
    ], t0 + 16000, true);
    expect(afterToolResult.activeTool).toBe(false);
    expect(afterToolResult.phase).toBe('holding');
    expect(afterToolResult.tps).toBe(duringTool.tps);

    // 工具结束后首帧若只有极短碎片（<4 tok），仍保持上一有效速率不闪烁；攒够后按新突发平滑切换
    const tinyResume = computeLiveStreamTps([
      ...events,
      evt(4, 'tool_result', new Date(t0 + 12000).toISOString(), { id: 'tc1', output: 'done' }),
      evt(5, 'text', new Date(t0 + 16500).toISOString(), { role: 'assistant', text: '好' })
    ], t0 + 16500, true);
    expect(tinyResume.tps).toBe(duringTool.tps);
    expect(tinyResume.phase).toBe('streaming');

    const resumedBurst = computeLiveStreamTps([
      ...events,
      evt(4, 'tool_result', new Date(t0 + 12000).toISOString(), { id: 'tc1', output: 'done' }),
      evt(5, 'text', new Date(t0 + 16500).toISOString(), { role: 'assistant', text: 'a'.repeat(80) }), // 20 tok
      evt(6, 'text', new Date(t0 + 17500).toISOString(), { role: 'assistant', text: 'b'.repeat(160) }) // 40 tok
    ], t0 + 17500, true);
    expect(resumedBurst.phase).toBe('streaming');
    // 新突发跨度 1s 累计 60 tok -> 60.0 t/s，不把工具静默期计入分母
    expect(resumedBurst.tps).toBe(60);
  });

  it('忙碌轮次尚未产出足够样本时返回 waiting，非忙碌或已结算返回 idle', () => {
    const t0 = Date.parse('2026-11-26T00:00:00.000Z');
    const waiting = computeLiveStreamTps([
      evt(1, 'text', new Date(t0).toISOString(), { role: 'user', text: '开始任务' })
    ], t0 + 1000, true);
    expect(waiting).toEqual({ tps: null, activeTool: false, phase: 'waiting' });

    const idle = computeLiveStreamTps([
      evt(1, 'text', new Date(t0).toISOString(), { role: 'user', text: '开始任务' }),
      evt(2, 'text', new Date(t0 + 1000).toISOString(), { role: 'assistant', text: 'a'.repeat(160) })
    ], t0 + 1500, false);
    expect(idle).toEqual({ tps: null, activeTool: false, phase: 'idle' });
  });
});
