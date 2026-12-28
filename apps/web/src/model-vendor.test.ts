import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  modelBrandDisplayName,
  modelVendorDisplayName,
  resolveModelBrand,
  resolveModelVendor,
  type ModelBrandId,
  type ModelVendorId
} from './model-vendor';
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
      expect(html).toContain('data-color-mode="brand"');
      expect(html).toContain('<svg');
      expect(html).not.toContain('http://');
      expect(html).not.toContain('https://');
      expect(modelVendorDisplayName(vendor)).toBeTruthy();
    }
  });

  it('resolves model-specific brands (Claude spark, Gemini 4-point star vs Gemma crystal, Mistral multicolor) with unique gradient IDs', () => {
    const brandCases: Array<[string, string | undefined, ModelBrandId]> = [
      ['claude-opus-4-6', 'Claude Opus 4.6', 'claude'],
      ['gemini-2.5-pro', 'Gemini 2.5 Pro', 'gemini'],
      ['gemma-3-27b', 'Gemma 3 27B', 'gemma'],
      ['openai/gpt-5.4', 'GPT-5.4', 'openai'],
      ['deepseek-r1', 'DeepSeek R1', 'deepseek'],
      ['qwen3-coder', 'Qwen3 Coder', 'qwen'],
      ['llama-3.3-70b', 'Llama 3.3', 'llama'],
      ['grok-3', 'Grok 3', 'grok'],
      ['mistral-large', 'Mistral Large', 'mistral'],
      ['glm-4.5', 'GLM 4.5', 'glm'],
      ['kimi-k2', 'Kimi K2', 'kimi'],
      ['minimax-m1', 'MiniMax M1', 'minimax'],
      ['doubao-1.5-pro', 'Doubao Pro', 'doubao'],
      ['command-r-plus', 'Command R+', 'cohere'],
      ['sonar-pro', 'Sonar Pro', 'perplexity'],
      ['my-custom-7b', 'Custom 7B', 'default']
    ];
    for (const [modelId, modelName, expectedBrand] of brandCases) {
      expect(resolveModelBrand(modelId, modelName), modelId).toBe(expectedBrand);
      expect(modelBrandDisplayName(expectedBrand)).toBeTruthy();
    }

    // Claude uses warm coral-orange spark, Gemini uses tricolor gradient star, Mistral uses multicolor bars
    const claudeHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'claude-opus-4-6', size: 15 }));
    expect(claudeHtml).toContain('data-brand="claude"');
    expect(claudeHtml).toContain('#D97757');

    const geminiHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'gemini-2.5-pro', size: 15 }));
    expect(geminiHtml).toContain('data-brand="gemini"');
    expect(geminiHtml).toContain('#4285F4');
    expect(geminiHtml).toContain('#9B72CB');
    expect(geminiHtml).toContain('#D96570');

    const gemmaHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'gemma-3-27b', size: 15 }));
    expect(gemmaHtml).toContain('data-brand="gemma"');
    expect(gemmaHtml).toContain('#38BDF8');

    const mistralHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'mistral-large', size: 15 }));
    expect(mistralHtml).toContain('data-brand="mistral"');
    expect(mistralHtml).toContain('#FACC15');
    expect(mistralHtml).toContain('#EF4444');

    // Two sibling Gemini logos must never collide on linearGradient ID
    const pairHtml = renderToStaticMarkup(
      createElement('div', null,
        createElement(ModelVendorLogo, { modelId: 'gemini-2.5-pro', size: 15 }),
        createElement(ModelVendorLogo, { modelId: 'gemini-2.5-flash', size: 15 })
      )
    );
    const ids = [...pairHtml.matchAll(/id="(mv-[^"]+)"/g)].map(m => m[1]);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
  });
});
