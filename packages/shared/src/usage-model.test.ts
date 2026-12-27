import { describe, expect, it } from 'vitest';
import {
  USAGE_UNRECORDED_MODEL_KEY,
  describeUsageModel,
  normalizeTurnUsageModel,
  resolveEffectiveModelFromConfigOptions
} from './usage-model.js';

describe('describeUsageModel', () => {
  it('将空值与历史残留「默认模型」统一归入未记录模型', () => {
    for (const raw of [null, undefined, '', '   ', '默认模型', 'Default Model', '__unrecorded__']) {
      expect(describeUsageModel(raw)).toEqual({
        key: USAGE_UNRECORDED_MODEL_KEY,
        label: 'Model not recorded',
        raw: null,
        unrecorded: true
      });
    }
  });

  it('覆盖 PRD 5.3 表格全部规范化与展示名美化样例', () => {
    expect(describeUsageModel('gemini-4-neon')).toEqual({
      key: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      raw: 'gemini-4-neon',
      unrecorded: false
    });

    expect(describeUsageModel('cpa/claude-opus-5-5')).toEqual({
      key: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      raw: 'cpa/claude-opus-5-5',
      route: 'cpa',
      unrecorded: false
    });

    expect(describeUsageModel('cpa/claude-opus-5-5[1m]')).toEqual({
      key: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      raw: 'cpa/claude-opus-5-5[1m]',
      route: 'cpa',
      variantTag: '1m',
      variant: '1M 上下文',
      unrecorded: false
    });

    expect(describeUsageModel('workbuddy-ai/deepseek-v4.1-flash-sg[1m]')).toEqual({
      key: 'deepseek-v4.1-flash-sg',
      label: 'DeepSeek V4.1 Flash SG',
      raw: 'workbuddy-ai/deepseek-v4.1-flash-sg[1m]',
      route: 'workbuddy-ai',
      variantTag: '1m',
      variant: '1M 上下文',
      unrecorded: false
    });

    expect(describeUsageModel('magpie/trae-cn/Kuka-T-max')).toEqual({
      key: 'kuka-t-max',
      label: 'Kuka T Max',
      raw: 'magpie/trae-cn/Kuka-T-max',
      route: 'magpie/trae-cn',
      unrecorded: false
    });
  });

  it('先解码 opaque 二元组再规范化合并', () => {
    const decoded = describeUsageModel('["magpie","workbuddy/deepseek-v4.1-flash"]');
    expect(decoded).toEqual({
      key: 'deepseek-v4.1-flash',
      label: 'DeepSeek V4.1 Flash',
      raw: 'magpie/workbuddy/deepseek-v4.1-flash',
      route: 'magpie/workbuddy',
      unrecorded: false
    });
    expect(decoded.key).toBe(describeUsageModel('workbuddy/deepseek-v4.1-flash').key);
  });

  it('覆盖品牌词表与歧义/美化失败时回退原始 ID', () => {
    expect(describeUsageModel('gpt-5-2').label).toBe('GPT 5.2');
    expect(describeUsageModel('qwen-3-coder').label).toBe('Qwen 3 Coder');
    expect(describeUsageModel('kimi-k2.5').label).toBe('Kimi K2.5');
    expect(describeUsageModel('glm-5.3').label).toBe('GLM 5.3');
    expect(describeUsageModel('o3-mini').label).toBe('o3 Mini');
    // 含特殊符号、下划线或哈希 ID 时宁可朴素，直接回退原始 ID
    expect(describeUsageModel('custom_model@v2').label).toBe('custom_model@v2');
    expect(describeUsageModel('a8f3b9c1e2d40987654321').label).toBe('a8f3b9c1e2d40987654321');
    expect(describeUsageModel('cpa/weird:endpoint').label).toBe('weird:endpoint');
  });
});

describe('resolveEffectiveModelFromConfigOptions', () => {
  it('优先从 configOptions[model] 解开 Claude 槽位别名到真实上游模型', () => {
    const options = [
      {
        id: 'model',
        category: 'model',
        currentValue: 'opus',
        options: [
          { value: 'opus', name: 'workbuddy/deepseek-v4.1-flash[1m] (opus)' },
          { value: 'sonnet', name: 'workbuddy/deepseek-v4.1-flash[1m] (sonnet)' }
        ]
      }
    ];
    expect(resolveEffectiveModelFromConfigOptions(options, 'opus', 'claude')).toBe('workbuddy/deepseek-v4.1-flash[1m]');
  });

  it('configOptions 名称为泛化标签时回退到 slotResolver，且不落库未解析的 default', () => {
    const options = [
      {
        id: 'model',
        category: 'model',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default (recommended)' }]
      }
    ];
    expect(resolveEffectiveModelFromConfigOptions(options, 'default', 'claude')).toBeUndefined();
    expect(
      resolveEffectiveModelFromConfigOptions(options, 'default', 'claude', () => 'cpa/claude-opus-5-5')
    ).toBe('cpa/claude-opus-5-5');
  });

  it('解码 opaque wire 模型并过滤非法占位串', () => {
    expect(
      resolveEffectiveModelFromConfigOptions(undefined, '["magpie","workbuddy/deepseek-v4.1-flash"]', 'dsh')
    ).toBe('magpie/workbuddy/deepseek-v4.1-flash');
    expect(normalizeTurnUsageModel('默认模型')).toBeUndefined();
    expect(normalizeTurnUsageModel('  ')).toBeUndefined();
  });
});
