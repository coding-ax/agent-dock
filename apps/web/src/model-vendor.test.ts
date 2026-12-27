import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { modelVendorDisplayName, resolveModelVendor, type ModelVendorId } from './model-vendor';
import { ModelVendorLogo } from './ModelVendorLogo';

describe('model-vendor resolution & ModelVendorLogo', () => {
  it('resolves all 14 major vendors from model IDs and display names', () => {
    const cases: Array<[string, ModelVendorId]> = [
      ['gpt-5.4', 'openai'],
      ['o3-mini', 'openai'],
      ['o4-mini-high', 'openai'],
      ['codex-mini-latest', 'openai'],
      ['claude-opus-4-6', 'anthropic'],
      ['claude-sonnet-4-5', 'anthropic'],
      ['claude-3-5-haiku', 'anthropic'],
      ['gemini-2.5-pro', 'google'],
      ['gemini-4-neon', 'google'],
      ['gemma-3-27b', 'google'],
      ['deepseek-r1', 'deepseek'],
      ['deepseek-chat', 'deepseek'],
      ['dsh-v3', 'deepseek'],
      ['qwen2.5-coder-32b', 'qwen'],
      ['qwq-32b', 'qwen'],
      ['llama-3.3-70b-instruct', 'meta'],
      ['grok-3-beta', 'xai'],
      ['mistral-large-latest', 'mistral'],
      ['codestral-2501', 'mistral'],
      ['glm-4.5-air', 'zhipu'],
      ['kimi-k2', 'moonshot'],
      ['moonshot-v1-128k', 'moonshot'],
      ['minimax-m1', 'minimax'],
      ['abab6.5s-chat', 'minimax'],
      ['doubao-1.5-pro-32k', 'bytedance'],
      ['seed-thinking-pro', 'bytedance'],
      ['command-r-plus', 'cohere'],
      ['sonar-pro', 'perplexity']
    ];
    for (const [modelId, expected] of cases) {
      expect(resolveModelVendor(modelId), `modelId=${modelId}`).toBe(expected);
    }
  });

  it('extracts true vendor from provider/model-id proxy routes instead of router prefix', () => {
    expect(resolveModelVendor('openrouter/anthropic/claude-sonnet-4')).toBe('anthropic');
    expect(resolveModelVendor('workbuddy/deepseek-r1')).toBe('deepseek');
    expect(resolveModelVendor('proxy-gw/google/gemini-2.5-flash')).toBe('google');
    expect(resolveModelVendor('openai/ft-internal-v2')).toBe('openai');
    expect(resolveModelVendor('bedrock:anthropic.claude-3-7-sonnet')).toBe('anthropic');
  });

  it('matches Google Antigravity codenames from display names and handles agent fallback only when modelId is empty', () => {
    expect(resolveModelVendor('custom-id', 'Gemini Neon')).toBe('google');
    expect(resolveModelVendor('custom-id', 'Orchestrator (Carbon)')).toBe('google');
    expect(resolveModelVendor('claude-3-5-haiku')).toBe('anthropic');
    expect(resolveModelVendor('fable', 'Fable 5.2')).toBe('anthropic');
    expect(resolveModelVendor('default', 'Default (recommended)', 'claude')).toBe('anthropic');
    expect(resolveModelVendor('', '默认模型', 'claude')).toBe('anthropic');
    expect(resolveModelVendor('', '默认模型', 'codex')).toBe('openai');
    expect(resolveModelVendor('', '默认模型', 'antigravity')).toBe('google');
    // 明确给出未知自定义模型 ID 时返回默认兜底 Logo，不强行误标为 Agent 厂商
    expect(resolveModelVendor('my-local-custom-llm-7b', 'My Local LLM', 'claude')).toBe('default');
  });

  it('renders crisp inline SVG logos for every vendor plus default fallback with zero external URLs', () => {
    const vendors: ModelVendorId[] = [
      'openai', 'anthropic', 'google', 'deepseek', 'qwen', 'meta', 'xai',
      'mistral', 'zhipu', 'moonshot', 'minimax', 'bytedance', 'cohere', 'perplexity', 'default'
    ];
    for (const vendor of vendors) {
      const html = renderToStaticMarkup(createElement(ModelVendorLogo, { vendor, size: 15 }));
      expect(html).toContain(`data-testid="model-vendor-logo-${vendor}"`);
      expect(html).toContain('<svg');
      expect(html).not.toContain('http://');
      expect(html).not.toContain('https://');
      expect(modelVendorDisplayName(vendor)).toBeTruthy();
    }
  });
});
