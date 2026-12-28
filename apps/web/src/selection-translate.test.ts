import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { SelectionTranslateCard } from './SelectionTranslatePopover';
import {
  computeTranslatePopoverPosition,
  formatTranslateErrorMessage,
  inferClientTargetLang,
  splitTranslatedInlineCode
} from './selection-translate';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

describe('selection translation placement & helpers', () => {
  it('places the translation card below selection on desktop and flips above when bottom space is tight', () => {
    const below = computeTranslatePopoverPosition({
      anchorRect: { top: 220, bottom: 244, left: 320, right: 560, width: 240, height: 24 },
      popoverHeight: 160,
      viewport: { width: 1280, height: 800 }
    });
    expect(below.placement).toBe('bottom');
    expect(below.width).toBe(400);
    expect(below.top).toBe(254);
    expect(below.left).toBe(240);

    const flipped = computeTranslatePopoverPosition({
      anchorRect: { top: 680, bottom: 704, left: 320, right: 560, width: 240, height: 24 },
      popoverHeight: 180,
      viewport: { width: 1280, height: 800 }
    });
    expect(flipped.placement).toBe('top');
    expect(flipped.top).toBe(490);
  });

  it('fits cleanly inside a 390x844 mobile viewport with 12px horizontal margins and zero overflow', () => {
    const pos = computeTranslatePopoverPosition({
      anchorRect: { top: 300, bottom: 324, left: 260, right: 382, width: 122, height: 24 },
      popoverHeight: 180,
      viewport: { width: 390, height: 844 }
    });
    expect(pos.width).toBe(366);
    expect(pos.left).toBe(12);
    expect(pos.left + pos.width).toBeLessThanOrEqual(378);
    expect(pos.top).toBeGreaterThanOrEqual(12);
    expect(pos.top + 180).toBeLessThanOrEqual(844 - 12);
  });

  it('infers target language matching server rules (English thinking -> zh-CN, Chinese w/ code -> en-US)', () => {
    expect(inferClientTargetLang('First inspect `ThinkingStep` in apps/web/src/TimelineItems.tsx.', 'zh-CN')).toBe('zh-CN');
    expect(inferClientTargetLang('First inspect `ThinkingStep` in apps/web/src/TimelineItems.tsx.', 'en-US')).toBe('zh-CN');
    expect(inferClientTargetLang('请排查 `ThinkingStep` 在 apps/web/src/TimelineItems.tsx 中的滚动裁切', 'zh-CN')).toBe('en-US');
    expect(inferClientTargetLang('これはテストの思考過程です', 'en-US')).toBe('en-US');
    expect(inferClientTargetLang('これはテストの思考過程です', 'zh-CN')).toBe('zh-CN');
  });

  it('splits inline backtick code spans without breaking unmatched backticks', () => {
    expect(splitTranslatedInlineCode('先检查 `ThinkingStep` 与 `AbortController`。')).toEqual([
      { kind: 'text', value: '先检查 ' },
      { kind: 'code', value: 'ThinkingStep' },
      { kind: 'text', value: ' 与 ' },
      { kind: 'code', value: 'AbortController' },
      { kind: 'text', value: '。' }
    ]);
    expect(splitTranslatedInlineCode('unmatched `backtick text')).toEqual([
      { kind: 'text', value: 'unmatched `backtick text' }
    ]);
  });

  it('maps error codes to concise bilingual copy with zero Chinese leakage in en-US', () => {
    const codes = [
      'LLM_NOT_CONFIGURED',
      'FORBIDDEN',
      'LLM_UNAUTHORIZED',
      'INVALID_ASSIST_INPUT',
      'TEXT_TOO_LONG',
      'LLM_TIMEOUT',
      'LLM_RATE_LIMIT',
      'LLM_NETWORK',
      'LLM_EMPTY_REPLY',
      'UNKNOWN_ERROR'
    ];
    for (const code of codes) {
      const zh = formatTranslateErrorMessage(code, '上游服务返回异常：连接超时', 'zh-CN');
      const en = formatTranslateErrorMessage(code, '上游服务返回异常：连接超时', 'en-US');
      expect(zh.message.length).toBeGreaterThan(0);
      expect(en.message.length).toBeGreaterThan(0);
      expect(CJK_RE.test(en.message), `en-US leaked CJK for ${code}: ${en.message}`).toBe(false);
    }
    expect(formatTranslateErrorMessage('LLM_NOT_CONFIGURED', undefined, 'zh-CN').kind).toBe('unconfigured');
    expect(formatTranslateErrorMessage('FORBIDDEN', undefined, 'en-US').kind).toBe('forbidden');
  });
});

describe('SelectionTranslateCard SSR & bilingual rendering', () => {
  function renderCard(
    locale: 'zh-CN' | 'en-US',
    props: Parameters<typeof SelectionTranslateCard>[0]
  ) {
    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(SelectionTranslateCard, props)
        )
      )
    );
  }

  it('renders loading, done, unconfigured, and error states cleanly with zero CJK leak in en-US', () => {
    const enLoading = renderCard('en-US', {
      status: 'loading',
      translatedText: '',
      targetLang: 'zh-CN'
    });
    expect(enLoading).toContain('Translating');
    expect(CJK_RE.test(enLoading), `en-US loading leaked CJK: ${enLoading}`).toBe(false);

    const enDone = renderCard('en-US', {
      status: 'done',
      translatedText: 'Inspect `ThinkingStep` inside TimelineItems.tsx.',
      targetLang: 'en-US',
      truncated: true,
      onCopy: () => undefined,
      onRetry: () => undefined,
      onClose: () => undefined
    });
    expect(enDone).toContain('Translation');
    expect(enDone).toContain('<code');
    expect(enDone).toContain('ThinkingStep');
    expect(enDone).toContain('data-testid="selection-translate-copy"');
    expect(enDone).toContain('data-testid="selection-translate-retry"');
    expect(CJK_RE.test(enDone), `en-US done leaked CJK: ${enDone}`).toBe(false);

    const enUnconfigured = renderCard('en-US', {
      status: 'unconfigured',
      translatedText: '',
      targetLang: 'zh-CN',
      error: formatTranslateErrorMessage('LLM_NOT_CONFIGURED', undefined, 'en-US'),
      onOpenLlmSettings: () => undefined,
      onClose: () => undefined
    });
    expect(enUnconfigured).toContain('Configure');
    expect(enUnconfigured).toContain('data-testid="selection-translate-open-settings"');
    expect(CJK_RE.test(enUnconfigured), `en-US unconfigured leaked CJK: ${enUnconfigured}`).toBe(false);

    const zhUnconfigured = renderCard('zh-CN', {
      status: 'unconfigured',
      translatedText: '',
      targetLang: 'zh-CN',
      error: formatTranslateErrorMessage('LLM_NOT_CONFIGURED', undefined, 'zh-CN'),
      onOpenLlmSettings: () => undefined,
      onClose: () => undefined
    });
    expect(zhUnconfigured).toContain('还没有可用的模型连接');
    expect(zhUnconfigured).toContain('去配置');
  });

  it('wires Portal, ExitGate, shadow-3, bg-elevated, ThinkingStep markers, and capture-phase scroll listener', () => {
    const translateSrc = readFileSync(join(sourceDir, 'SelectionTranslatePopover.tsx'), 'utf8');
    expect(translateSrc).toContain('createPortal');
    expect(translateSrc).toContain('<ExitGate');
    expect(translateSrc).toContain('shadow-3');
    expect(translateSrc).toContain('bg-elevated');
    expect(translateSrc).toContain('ui-popover');
    expect(translateSrc).toContain('data-selection-translate-popover');

    const quotePopoverSrc = readFileSync(join(sourceDir, 'SelectionQuotePopover.tsx'), 'utf8');
    expect(quotePopoverSrc).toContain('resolveTimelineSelection');
    expect(quotePopoverSrc).toContain('selection-translate-button');
    expect(quotePopoverSrc).toContain('capture: true');
    expect(quotePopoverSrc).toContain('bg-elevated/95');
    expect(quotePopoverSrc).toContain('shadow-2');
    expect(quotePopoverSrc).toContain('suppressed');
    expect(quotePopoverSrc).toContain('[data-selection-translate-popover]');

    const typewriterSrc = readFileSync(join(sourceDir, 'TypewriterText.tsx'), 'utf8');
    expect(typewriterSrc).toContain('data-thinking-output=""');

    const timelineItemsSrc = readFileSync(join(sourceDir, 'TimelineItems.tsx'), 'utf8');
    expect(timelineItemsSrc).toContain('data-thinking-scroll=""');
  });
});
