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
  it('resolves all 15 major vendors (including ByteDance/Volcengine and Ollama) from model IDs and display names', () => {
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
      ['command-r-plus', 'cohere'],
      ['sonar-pro', 'perplexity'],
      ['doubao-1.5-pro-32k', 'bytedance'],
      ['doubao-seed-1-6-thinking', 'bytedance'],
      ['volcengine/custom-endpoint', 'bytedance'],
      ['ollama/custom-7b', 'ollama'],
      ['ollama:phi4-mini', 'ollama']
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
    expect(resolveModelVendor('ollama/llama-3.3-70b')).toBe('meta');
    expect(resolveModelVendor('ollama/deepseek-r1:14b')).toBe('deepseek');
    expect(resolveModelVendor('ollama/qwen2.5-coder:32b')).toBe('qwen');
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
    expect(resolveModelVendor('', '默认模型', 'ollama')).toBe('ollama');
    // 明确给出未知自定义模型 ID 时返回默认兜底 Logo，不强行误标为 Agent 厂商
    expect(resolveModelVendor('my-local-custom-llm-7b', 'My Local LLM', 'claude')).toBe('default');
  });

  it('renders crisp official inline SVG logos for every vendor plus default fallback with zero external URLs', () => {
    const vendors: ModelVendorId[] = [
      'openai', 'anthropic', 'google', 'deepseek', 'qwen', 'meta', 'xai',
      'mistral', 'zhipu', 'moonshot', 'minimax', 'cohere', 'perplexity', 'bytedance', 'ollama', 'default'
    ];
    for (const vendor of vendors) {
      const html = renderToStaticMarkup(createElement(ModelVendorLogo, { vendor, size: 15 }));
      expect(html).toContain(`data-testid="model-vendor-logo-${vendor}"`);
      expect(html).toContain('data-color-mode="brand"');
      expect(html).toContain(vendor === 'default' ? 'data-icon-source="lucide"' : 'data-icon-source="lobehub"');
      expect(html).toContain('<svg');
      expect(html).not.toContain('<title');
      expect(html).not.toContain('http://');
      expect(html).not.toContain('https://');
      expect(modelVendorDisplayName(vendor)).toBeTruthy();
    }
  });

  it('resolves model-specific official LobeHub brands (color & monochrome variants) with unique gradient IDs', () => {
    const brandCases: Array<[string, string | undefined, ModelBrandId]> = [
      ['claude-opus-4-6', 'Claude Opus 4.6', 'claude'],
      ['anthropic/custom-ft', 'Anthropic Custom', 'anthropic'],
      ['gemini-2.5-pro', 'Gemini 2.5 Pro', 'gemini'],
      ['gemma-3-27b', 'Gemma 3 27B', 'gemma'],
      ['openai/gpt-5.4', 'GPT-5.4', 'openai'],
      ['deepseek-r1', 'DeepSeek R1', 'deepseek'],
      ['qwen3-coder', 'Qwen3 Coder', 'qwen'],
      ['llama-3.3-70b', 'Llama 3.3', 'llama'],
      ['grok-3', 'Grok 3', 'grok'],
      ['xai/custom-model', 'xAI Custom', 'xai'],
      ['mistral-large', 'Mistral Large', 'mistral'],
      ['glm-4.5', 'GLM 4.5', 'glm'],
      ['zhipu/custom-model', 'Zhipu Custom', 'zhipu'],
      ['kimi-k2', 'Kimi K2', 'kimi'],
      ['moonshot-v1-128k', 'Moonshot v1', 'moonshot'],
      ['minimax-m1', 'MiniMax M1', 'minimax'],
      ['command-r-plus', 'Command R+', 'cohere'],
      ['sonar-pro', 'Sonar Pro', 'perplexity'],
      ['doubao-1.5-pro', 'Doubao 1.5 Pro', 'doubao'],
      ['volcengine/custom-model', 'Volcengine Custom', 'volcengine'],
      ['ollama/custom-7b', 'Ollama Custom 7B', 'ollama'],
      ['my-custom-7b', 'Custom 7B', 'default']
    ];
    for (const [modelId, modelName, expectedBrand] of brandCases) {
      expect(resolveModelBrand(modelId, modelName), modelId).toBe(expectedBrand);
      expect(modelBrandDisplayName(expectedBrand)).toBeTruthy();
    }

    // Official LobeHub .Color brand marks
    const claudeHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'claude-opus-4-6', size: 15 }));
    expect(claudeHtml).toContain('data-brand="claude"');
    expect(claudeHtml).toContain('data-icon-variant="color"');
    expect(claudeHtml).toContain('#D97757');

    const geminiHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'gemini-2.5-pro', size: 15 }));
    expect(geminiHtml).toContain('data-brand="gemini"');
    expect(geminiHtml).toContain('data-icon-variant="color"');
    expect(geminiHtml).toContain('#3186FF');
    expect(geminiHtml).toContain('#08B962');
    expect(geminiHtml).toContain('#F94543');
    expect(geminiHtml).toContain('#FABC12');

    const gemmaHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'gemma-3-27b', size: 15 }));
    expect(gemmaHtml).toContain('data-brand="gemma"');
    expect(gemmaHtml).toContain('#446EFF');
    expect(gemmaHtml).toContain('#2E96FF');

    const deepseekHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'deepseek-r1', size: 15 }));
    expect(deepseekHtml).toContain('data-brand="deepseek"');
    expect(deepseekHtml).toContain('#4D6BFE');

    const mistralHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'mistral-large', size: 15 }));
    expect(mistralHtml).toContain('data-brand="mistral"');
    expect(mistralHtml).toContain('#FFAF00');
    expect(mistralHtml).toContain('#E10500');

    const doubaoHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'doubao-1.5-pro', size: 15 }));
    expect(doubaoHtml).toContain('data-brand="doubao"');
    expect(doubaoHtml).toContain('data-icon-variant="color"');
    expect(doubaoHtml).toContain('#1E37FC');
    expect(doubaoHtml).toContain('#37E1BE');

    const volcHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'volcengine/custom-ft', size: 15 }));
    expect(volcHtml).toContain('data-brand="volcengine"');
    expect(volcHtml).toContain('data-icon-variant="color"');
    expect(volcHtml).toContain('#006EFF');
    expect(volcHtml).toContain('#00E5E5');

    // Kimi color mark combines official blue dot (#1783FF) with theme-adaptive currentColor K
    const kimiHtml = renderToStaticMarkup(createElement(ModelVendorLogo, { modelId: 'kimi-k2', size: 15 }));
    expect(kimiHtml).toContain('data-brand="kimi"');
    expect(kimiHtml).toContain('#1783FF');
    expect(kimiHtml).toContain('currentColor');
    expect(kimiHtml).toContain('text-zinc-800');

    // Pure monochrome marks (OpenAI, Grok, xAI, Ollama, Moonshot, Anthropic) MUST use currentColor + semantic foreground for light/dark/Tokyo Night contrast
    const monoBrands: ModelBrandId[] = ['openai', 'grok', 'xai', 'ollama', 'moonshot', 'anthropic'];
    for (const brand of monoBrands) {
      const html = renderToStaticMarkup(createElement(ModelVendorLogo, { brand, size: 15 }));
      expect(html, brand).toContain(`data-brand="${brand}"`);
      expect(html, brand).toContain('data-icon-variant="mono"');
      expect(html, brand).toContain('fill="currentColor"');
      expect(html, brand).toContain('text-zinc-800');
    }

    // Sibling gradient icons (Gemini, Gemma, Meta/Llama, MiniMax, GLM) must never collide on linearGradient IDs
    for (const modelId of ['gemini-2.5-pro', 'gemma-3-27b', 'llama-3.3-70b', 'minimax-m1', 'glm-4.5']) {
      const pairHtml = renderToStaticMarkup(
        createElement('div', null,
          createElement(ModelVendorLogo, { modelId, size: 15 }),
          createElement(ModelVendorLogo, { modelId, size: 15 })
        )
      );
      const ids = [...pairHtml.matchAll(/id="(mv-[^"]+)"/g)].map(m => m[1]!);
      expect(ids.length, modelId).toBeGreaterThanOrEqual(2);
      expect(ids.length % 2, modelId).toBe(0);
      expect(new Set(ids).size, modelId).toBe(ids.length);
      for (const id of ids) {
        expect(pairHtml, `${modelId} missing url(#${id})`).toContain(`url(#${id})`);
      }
    }
  });
});
