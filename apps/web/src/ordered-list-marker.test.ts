import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownContent, resolveOrderedListDigitTier } from './MarkdownContent';
import { ShareMarkdownBlocks } from './TraceShareCard';
import type { MarkdownBlockUnit } from './trace-image-export-model';

const sourceDir = dirname(fileURLToPath(import.meta.url));

function extractEmPaddingLeft(css: string, selectorPattern: RegExp): number {
  const match = selectorPattern.exec(css);
  expect(match, `Missing CSS rule matching ${selectorPattern}`).not.toBeNull();
  const body = match![0];
  const padMatch = /padding-left:\s*([0-9.]+)em\b/.exec(body);
  expect(padMatch, `Expected em-based padding-left in: ${body}`).not.toBeNull();
  return Number(padMatch![1]);
}

describe('Issue #199: Fira Code ordered-list marker anti-clipping', () => {
  describe('resolveOrderedListDigitTier', () => {
    it('classifies single-, double-, triple-, and quadruple-digit ordered lists accurately', () => {
      expect(resolveOrderedListDigitTier(undefined, 3)).toBe('1');
      expect(resolveOrderedListDigitTier(1, 9)).toBe('1');
      expect(resolveOrderedListDigitTier(2, 3)).toBe('1');
      expect(resolveOrderedListDigitTier(0, 10)).toBe('1');

      expect(resolveOrderedListDigitTier(undefined, 10)).toBe('2');
      expect(resolveOrderedListDigitTier(1, 99)).toBe('2');
      expect(resolveOrderedListDigitTier(8, 3)).toBe('2'); // 8, 9, 10
      expect(resolveOrderedListDigitTier(10, 2)).toBe('2');

      expect(resolveOrderedListDigitTier(undefined, 100)).toBe('3');
      expect(resolveOrderedListDigitTier(99, 2)).toBe('3'); // 99, 100
      expect(resolveOrderedListDigitTier(100, 1)).toBe('3');

      expect(resolveOrderedListDigitTier(undefined, 1000)).toBe('4');
      expect(resolveOrderedListDigitTier(1000, 1)).toBe('4');
      expect(resolveOrderedListDigitTier(99999, 1)).toBe('4');
    });

    it('accounts for explicit li[value] jumps and continuation items', () => {
      expect(resolveOrderedListDigitTier(1, 3, [undefined, 99, undefined])).toBe('3'); // 1, 99, 100
      expect(resolveOrderedListDigitTier(1, 2, [undefined, 12])).toBe('2');
    });
  });

  describe('MarkdownContent & TraceShareCard ordered list rendering', () => {
    it('annotates <ol> with exact data-ol-digits for single-, multi-digit, custom-start, and nested lists', () => {
      const singleMd = '前置说明：\n\n1. 第一项\n2. 第二项\n3. 第三项';
      const singleHtml = renderToStaticMarkup(createElement(MarkdownContent, { sessionId: undefined, children: singleMd }));
      expect(singleHtml).toContain('<ol data-ol-digits="1">');

      const doubleMd = Array.from({ length: 12 }, (_, idx) => `${idx + 1}. 第 ${idx + 1} 项`).join('\n');
      const doubleHtml = renderToStaticMarkup(createElement(MarkdownContent, { sessionId: undefined, children: doubleMd }));
      expect(doubleHtml).toContain('<ol data-ol-digits="2">');

      const startCrossBoundaryMd = '8. 第八项\n9. 第九项\n10. 第十项';
      const startCrossHtml = renderToStaticMarkup(createElement(MarkdownContent, { sessionId: undefined, children: startCrossBoundaryMd }));
      expect(startCrossHtml).toMatch(/<ol start="8" data-ol-digits="2">/);

      const tripleStartMd = '100. 第一百项\n101. 第一百零一项';
      const tripleHtml = renderToStaticMarkup(createElement(MarkdownContent, { sessionId: undefined, children: tripleStartMd }));
      expect(tripleHtml).toMatch(/<ol start="100" data-ol-digits="3">/);

      // 嵌套列表独立计算各自层级位数：外层 2 项（1 位），内层 10 项（2 位），互不撑歪缩进。
      const nestedMd = [
        '1. 外层第一项',
        ...Array.from({ length: 10 }, (_, idx) => `   ${idx + 1}. 内层第 ${idx + 1} 项`),
        '2. 外层第二项',
        '   - 无序子项 A',
        '   - 无序子项 B'
      ].join('\n');
      const nestedHtml = renderToStaticMarkup(createElement(MarkdownContent, { sessionId: undefined, children: nestedMd }));
      expect(nestedHtml).toContain('<ol data-ol-digits="1">');
      expect(nestedHtml).toContain('<ol data-ol-digits="2">');
      expect(nestedHtml).toContain('<ul>');
    });

    it('annotates ShareMarkdownBlocks ordered lists without affecting unordered lists', () => {
      const blocks: MarkdownBlockUnit[] = [
        {
          kind: 'list',
          blockIndex: 0,
          ordered: true,
          start: 1,
          items: [
            { itemIndex: 0, markdown: '第一步' },
            { itemIndex: 1, markdown: '第二步' }
          ]
        },
        {
          kind: 'list',
          blockIndex: 1,
          ordered: true,
          start: 10,
          items: [
            { itemIndex: 0, markdown: '第十步' },
            { itemIndex: 1, markdown: '第十一步' }
          ]
        },
        {
          kind: 'list',
          blockIndex: 2,
          ordered: false,
          start: 1,
          items: [{ itemIndex: 0, markdown: '无序项' }]
        }
      ];

      const html = renderToStaticMarkup(
        createElement(ShareMarkdownBlocks, {
          itemId: 'entry-1',
          blocks,
          cardTheme: 'light',
          enableRichBlocks: false,
          maskedSignature: '',
          interactive: false
        })
      );

      expect(html).toContain('<ol data-ol-digits="1" class="ui-share-list ui-share-list--ordered">');
      expect(html).toContain('<ol start="10" data-ol-digits="2" class="ui-share-list ui-share-list--ordered">');
      expect(html).toContain('<ul class="ui-share-list ui-share-list--unordered">');
    });
  });

  describe('CSS invariants across index.css, copilot-hub.css, TraceShareCard.css, and rich-markdown.css', () => {
    const indexCss = readFileSync(join(sourceDir, 'index.css'), 'utf8');
    const hubCss = readFileSync(join(sourceDir, 'copilot-hub', 'copilot-hub.css'), 'utf8');
    const shareCss = readFileSync(join(sourceDir, 'TraceShareCard.css'), 'utf8');
    const richCss = readFileSync(join(sourceDir, 'rich-markdown', 'rich-markdown.css'), 'utf8');

    it('keeps scroll-safe layout/style containment on .ui-timeline-turn-virtual without content-visibility: auto (#222)', () => {
      const ruleMatch = /\.ui-timeline-turn-virtual\s*\{([^}]*)\}/.exec(indexCss);
      expect(ruleMatch).toBeTruthy();
      const body = ruleMatch![1]!;
      expect(body).toMatch(/contain:\s*layout\s+style/);
      expect(body).not.toMatch(/content-visibility:\s*auto/);
      expect(body).not.toMatch(/contain-intrinsic-size/);
    });

    it('gives ordered lists sufficient em-based padding-left across all 4 digit tiers for Fira Code markers', () => {
      // Fira Code 单字符宽 ~0.615em："1. "≈1.85em、"10. "≈2.46em、"100. "≈3.08em、"1000. "≈3.69em。
      const checkOrderedScope = (css: string, baseSelector: string, escapedBase: string) => {
        const tier1 = extractEmPaddingLeft(css, new RegExp(`${escapedBase}\\s*\\{[^}]*\\}`));
        const tier2 = extractEmPaddingLeft(css, new RegExp(`${escapedBase}[^\\{]*2[^\\{]*\\{[^}]*\\}`));
        const tier3 = extractEmPaddingLeft(css, new RegExp(`${escapedBase}[^\\{]*3[^\\{]*\\{[^}]*\\}`));
        const tier4 = extractEmPaddingLeft(css, new RegExp(`${escapedBase}[^\\{]*4[^\\{]*\\{[^}]*\\}`));

        expect(tier1, `${baseSelector} tier-1 padding-left`).toBeGreaterThanOrEqual(2.0);
        expect(tier2, `${baseSelector} tier-2 padding-left`).toBeGreaterThanOrEqual(2.6);
        expect(tier3, `${baseSelector} tier-3 padding-left`).toBeGreaterThanOrEqual(3.25);
        expect(tier4, `${baseSelector} tier-4 padding-left`).toBeGreaterThanOrEqual(3.9);
        expect(css, `${baseSelector} tabular-nums marker`).toMatch(
          new RegExp(`${escapedBase}[^\\{]*>\\s*li::marker\\s*\\{[^}]*font-variant-numeric:\\s*tabular-nums`)
        );
      };

      checkOrderedScope(indexCss, '.markdown ol', '\\.markdown ol');
      checkOrderedScope(indexCss, '.ui-user-bubble ol', '\\.ui-user-bubble ol');
      checkOrderedScope(hubCss, '.ui-steward-markdown ol', '\\.ui-steward-markdown ol');
      checkOrderedScope(shareCss, '.ui-share-list--ordered', '\\.ui-share-list--ordered');

      // Milkdown / ProseMirror 编辑器依赖纯 CSS :has() 与 [start]（无 data-ol-digits）
      const pmTier1 = extractEmPaddingLeft(indexCss, /\.composer-editor \.ProseMirror ol\s*\{[^}]*\}/);
      const pmTier2 = extractEmPaddingLeft(indexCss, /\.composer-editor \.ProseMirror ol:where\(\[start\],\s*:has\(> li:nth-child\(10\)\)\)\s*\{[^}]*\}/);
      const pmTier3 = extractEmPaddingLeft(indexCss, /\.composer-editor \.ProseMirror ol:where\(:has\(> li:nth-child\(100\)\)\)\s*\{[^}]*\}/);
      const pmTier4 = extractEmPaddingLeft(indexCss, /\.composer-editor \.ProseMirror ol:where\(:has\(> li:nth-child\(1000\)\)\)\s*\{[^}]*\}/);
      expect(pmTier1).toBeGreaterThanOrEqual(2.0);
      expect(pmTier2).toBeGreaterThanOrEqual(2.6);
      expect(pmTier3).toBeGreaterThanOrEqual(3.25);
      expect(pmTier4).toBeGreaterThanOrEqual(3.9);
      expect(indexCss).toMatch(/\.composer-editor \.ProseMirror ol > li::marker\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
    });

    it('preserves unordered list alignment and keeps ol.ui-rich-steps reset intact', () => {
      expect(indexCss).toMatch(/\.markdown ul\s*\{[^}]*padding-left:\s*1\.4rem[^}]*list-style:\s*disc/);
      expect(indexCss).toMatch(/\.ui-user-bubble ul\s*\{[^}]*padding-left:\s*1\.35rem[^}]*list-style:\s*disc/);
      expect(indexCss).toMatch(/\.composer-editor \.ProseMirror ul\s*\{[^}]*padding-left:\s*20px[^}]*list-style:\s*disc/);
      expect(hubCss).toMatch(/\.ui-steward-markdown ul\s*\{[^}]*padding-left:\s*1\.25rem/);

      // 步进时间轴 ol.ui-rich-steps 不受多位数 padding-left 规则污染
      expect(indexCss).toContain('.markdown ol:not(.ui-rich-steps):where(');
      expect(indexCss).toContain('.ui-user-bubble ol:not(.ui-rich-steps):where(');
      expect(hubCss).toContain('.ui-steward-markdown ol:not(.ui-rich-steps):where(');
      expect(richCss).toMatch(/\.markdown ol\.ui-rich-steps,\s*\.ui-user-bubble ol\.ui-rich-steps\s*\{[^}]*list-style:\s*none;[^}]*padding-left:\s*0;/);
    });
  });
});
