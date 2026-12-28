import { memo, useId } from 'react';
import { Cpu } from 'lucide-react';
import anthropicSvg from '@lobehub/icons-static-svg/icons/anthropic.svg?raw';
import chatglmColorSvg from '@lobehub/icons-static-svg/icons/chatglm-color.svg?raw';
import claudeColorSvg from '@lobehub/icons-static-svg/icons/claude-color.svg?raw';
import cohereColorSvg from '@lobehub/icons-static-svg/icons/cohere-color.svg?raw';
import deepseekColorSvg from '@lobehub/icons-static-svg/icons/deepseek-color.svg?raw';
import doubaoColorSvg from '@lobehub/icons-static-svg/icons/doubao-color.svg?raw';
import geminiColorSvg from '@lobehub/icons-static-svg/icons/gemini-color.svg?raw';
import gemmaColorSvg from '@lobehub/icons-static-svg/icons/gemma-color.svg?raw';
import grokSvg from '@lobehub/icons-static-svg/icons/grok.svg?raw';
import kimiColorSvg from '@lobehub/icons-static-svg/icons/kimi-color.svg?raw';
import metaColorSvg from '@lobehub/icons-static-svg/icons/meta-color.svg?raw';
import minimaxColorSvg from '@lobehub/icons-static-svg/icons/minimax-color.svg?raw';
import mistralColorSvg from '@lobehub/icons-static-svg/icons/mistral-color.svg?raw';
import moonshotSvg from '@lobehub/icons-static-svg/icons/moonshot.svg?raw';
import ollamaSvg from '@lobehub/icons-static-svg/icons/ollama.svg?raw';
import openaiSvg from '@lobehub/icons-static-svg/icons/openai.svg?raw';
import perplexityColorSvg from '@lobehub/icons-static-svg/icons/perplexity-color.svg?raw';
import qwenColorSvg from '@lobehub/icons-static-svg/icons/qwen-color.svg?raw';
import volcengineColorSvg from '@lobehub/icons-static-svg/icons/volcengine-color.svg?raw';
import xaiSvg from '@lobehub/icons-static-svg/icons/xai.svg?raw';
import zhipuColorSvg from '@lobehub/icons-static-svg/icons/zhipu-color.svg?raw';
import {
  modelBrandDisplayName,
  modelVendorDisplayName,
  resolveModelBrand,
  resolveModelVendor,
  type ModelBrandId,
  type ModelVendorId
} from './model-vendor';

export interface ModelVendorLogoProps {
  modelId?: string;
  modelName?: string;
  /** 仅在 modelId 为空或为 default/auto 时用于辅助推断模型品牌 */
  agentHint?: string;
  /** 显式指定厂商时跳过推断 */
  vendor?: ModelVendorId;
  /** 显式指定具体模型品牌时优先渲染（如区分 gemini 与 gemma、kimi 与 moonshot） */
  brand?: ModelBrandId;
  size?: number;
  className?: string;
}

type OfficialBrandId = Exclude<ModelBrandId, 'default'>;

interface ParsedOfficialSvg {
  viewBox: string;
  fill: string;
  fillRule?: 'evenodd' | 'nonzero';
  innerMarkup: string;
  idTokens: readonly string[];
  variant: 'color' | 'mono';
  usesCurrentColor: boolean;
}

const EXPLICIT_VENDOR_TO_BRAND: Record<ModelVendorId, ModelBrandId> = {
  anthropic: 'claude',
  openai: 'openai',
  google: 'gemini',
  deepseek: 'deepseek',
  qwen: 'qwen',
  meta: 'llama',
  xai: 'grok',
  mistral: 'mistral',
  zhipu: 'glm',
  moonshot: 'kimi',
  minimax: 'minimax',
  cohere: 'cohere',
  perplexity: 'perplexity',
  bytedance: 'doubao',
  ollama: 'ollama',
  default: 'default'
};

/**
 * 解析编译期静态导入的 `@lobehub/icons-static-svg`（MIT）正版矢量 SVG：
 * - 提取外层 viewBox / fill / fill-rule 并剥离 `<title>`（避免原生 SVG tooltip 与 HoverTooltip 重叠）；
 * - 收集内部 `<defs>` 渐变 ID，供渲染期结合 React `useId()` 隔离，杜绝同屏多模型项渐变 ID 冲突。
 */
function parseOfficialSvg(raw: string, variant: 'color' | 'mono'): ParsedOfficialSvg {
  const openMatch = /<svg\b([^>]*)>/i.exec(raw);
  const openAttrs = openMatch?.[1] ?? '';
  const viewBox = /\bviewBox="([^"]+)"/i.exec(openAttrs)?.[1] ?? '0 0 24 24';
  const fill = /\bfill="([^"]+)"/i.exec(openAttrs)?.[1] ?? (variant === 'mono' ? 'currentColor' : 'none');
  const rawFillRule = /\bfill-rule="(evenodd|nonzero)"/i.exec(openAttrs)?.[1];
  const fillRule = rawFillRule === 'evenodd' || rawFillRule === 'nonzero' ? rawFillRule : undefined;

  const innerMarkup = raw
    .replace(/^[\s\S]*?<svg\b[^>]*>/i, '')
    .replace(/<\/svg>\s*$/i, '')
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .trim();

  const idTokens: string[] = [];
  const seen = new Set<string>();
  for (const match of innerMarkup.matchAll(/\bid="([^"]+)"/g)) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      idTokens.push(id);
    }
  }

  const usesCurrentColor = variant === 'mono' || fill === 'currentColor' || innerMarkup.includes('currentColor');

  return {
    viewBox,
    fill,
    fillRule,
    innerMarkup,
    idTokens,
    variant,
    usesCurrentColor
  };
}

function scopeSvgIds(icon: ParsedOfficialSvg, uid: string): string {
  if (icon.idTokens.length === 0) return icon.innerMarkup;
  let markup = icon.innerMarkup;
  for (let i = 0; i < icon.idTokens.length; i += 1) {
    const token = icon.idTokens[i]!;
    const scopedId = `mv-${uid}-${i}`;
    markup = markup
      .replaceAll(`id="${token}"`, `id="${scopedId}"`)
      .replaceAll(`url(#${token})`, `url(#${scopedId})`);
  }
  return markup;
}

const OFFICIAL_BRAND_SVGS: Record<OfficialBrandId, ParsedOfficialSvg> = {
  claude: parseOfficialSvg(claudeColorSvg, 'color'),
  anthropic: parseOfficialSvg(anthropicSvg, 'mono'),
  openai: parseOfficialSvg(openaiSvg, 'mono'),
  gemini: parseOfficialSvg(geminiColorSvg, 'color'),
  gemma: parseOfficialSvg(gemmaColorSvg, 'color'),
  deepseek: parseOfficialSvg(deepseekColorSvg, 'color'),
  qwen: parseOfficialSvg(qwenColorSvg, 'color'),
  llama: parseOfficialSvg(metaColorSvg, 'color'),
  grok: parseOfficialSvg(grokSvg, 'mono'),
  xai: parseOfficialSvg(xaiSvg, 'mono'),
  mistral: parseOfficialSvg(mistralColorSvg, 'color'),
  glm: parseOfficialSvg(chatglmColorSvg, 'color'),
  zhipu: parseOfficialSvg(zhipuColorSvg, 'color'),
  kimi: parseOfficialSvg(kimiColorSvg, 'color'),
  moonshot: parseOfficialSvg(moonshotSvg, 'mono'),
  minimax: parseOfficialSvg(minimaxColorSvg, 'color'),
  cohere: parseOfficialSvg(cohereColorSvg, 'color'),
  perplexity: parseOfficialSvg(perplexityColorSvg, 'color'),
  doubao: parseOfficialSvg(doubaoColorSvg, 'color'),
  volcengine: parseOfficialSvg(volcengineColorSvg, 'color'),
  ollama: parseOfficialSvg(ollamaSvg, 'mono')
};

const HAS_TEXT_COLOR_CLASS_RE = /\btext-(?:zinc|white|black|accent|ink|info|success|warning|danger|red|amber|orange|emerald|blue|sky)(?:-[0-9]+)?(?:\/[0-9]+)?\b/;

/**
 * 基于开源权威图标库 `@lobehub/icons-static-svg`（MIT，与 `@lobehub/icons` 同源构建）的模型与厂商正版矢量 Logo：
 * - 彩色品牌标（Claude / Gemini / Gemma / DeepSeek / Qwen / Meta / Mistral / GLM / Zhipu / Kimi / MiniMax / Cohere / Perplexity）直接使用官方全彩标；
 * - 单色/含 `currentColor` 品牌标（OpenAI / Grok / xAI / Moonshot / Ollama / Anthropic / Kimi 字母部分）自动继承语义前景色 `text-zinc-800`，在浅色、深色与 Tokyo Night 背景下均保持高对比锐利可见；
 * - 仅按需静态打包映射表中的正版图标，零外部网络请求、零全量图标库包体膨胀。
 */
export const ModelVendorLogo = memo(function ModelVendorLogo({
  modelId,
  modelName,
  agentHint,
  vendor: explicitVendor,
  brand: explicitBrand,
  size = 14,
  className = ''
}: ModelVendorLogoProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const vendor = explicitVendor ?? resolveModelVendor(modelId, modelName, agentHint);
  const brand: ModelBrandId = explicitBrand
    ?? (explicitVendor ? EXPLICIT_VENDOR_TO_BRAND[explicitVendor] : resolveModelBrand(modelId, modelName, agentHint));
  const vendorLabel = modelVendorDisplayName(vendor);
  const brandLabel = modelBrandDisplayName(brand);
  const hasExplicitTextColor = HAS_TEXT_COLOR_CLASS_RE.test(className);

  if (brand === 'default') {
    return (
      <Cpu
        size={size}
        strokeWidth={1.8}
        xmlns={undefined}
        aria-hidden="true"
        data-testid={`model-vendor-logo-${vendor}`}
        data-vendor={vendor}
        data-brand={brand}
        data-vendor-label={vendorLabel}
        data-brand-label={brandLabel}
        data-color-mode="brand"
        data-icon-variant="mono"
        data-icon-source="lucide"
        className={`shrink-0 ${hasExplicitTextColor ? '' : 'text-zinc-500'} ${className}`.trim()}
      />
    );
  }

  const icon = OFFICIAL_BRAND_SVGS[brand];
  const innerHtml = scopeSvgIds(icon, uid);
  const toneClass = icon.usesCurrentColor && !hasExplicitTextColor ? 'text-zinc-800' : '';

  return (
    <svg
      width={size}
      height={size}
      viewBox={icon.viewBox}
      fill={icon.fill}
      fillRule={icon.fillRule}
      aria-hidden="true"
      data-testid={`model-vendor-logo-${vendor}`}
      data-vendor={vendor}
      data-brand={brand}
      data-vendor-label={vendorLabel}
      data-brand-label={brandLabel}
      data-color-mode="brand"
      data-icon-variant={icon.variant}
      data-icon-source="lobehub"
      className={`shrink-0 ${toneClass} ${className}`.trim()}
      dangerouslySetInnerHTML={{ __html: innerHtml }}
    />
  );
});
