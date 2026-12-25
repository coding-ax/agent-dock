import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from './i18n';
import { ReactionEmojiOptionList, shouldCloseEmojiMenuOnScroll } from './ReactionEmojiPicker';

describe('ReactionEmojiPicker scroll handling & occupied mutual-exclusion', () => {
  it('keeps the menu open while its own list scrolls', () => {
    const inside = {} as Node;
    const menu = { contains: (node: Node) => node === inside };
    expect(shouldCloseEmojiMenuOnScroll(menu, inside)).toBe(false);
  });

  it('closes when the page or panel behind it scrolls', () => {
    const outside = {} as Node;
    const menu = { contains: () => false };
    expect(shouldCloseEmojiMenuOnScroll(menu, outside)).toBe(true);
    expect(shouldCloseEmojiMenuOnScroll(null, outside)).toBe(true);
  });

  it('marks and disables occupied emojis in multi-select mode in both zh-CN and en-US without CJK leak', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ReactionEmojiOptionList, {
          multiple: true,
          values: ['OK'],
          occupiedEmojis: { fire: '/review', done: '/summary' },
          onToggle: () => undefined
        })
      )
    );
    expect(zhHtml).toContain('data-occupied-by="/review"');
    expect(zhHtml).toContain('已被「/review」占用');
    expect(zhHtml).toContain('data-occupied-by="/summary"');
    expect(zhHtml).toContain('disabled=""');

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionEmojiOptionList, {
          multiple: true,
          values: ['OK'],
          occupiedEmojis: { fire: '/review', done: '/summary' },
          onToggle: () => undefined
        })
      )
    );
    expect(enHtml).toContain('data-occupied-by="/review"');
    expect(enHtml).toContain('Used by &quot;/review&quot;');
    expect(CJK_RE.test(enHtml), `en-US ReactionEmojiOptionList leaked CJK: ${enHtml}`).toBe(false);
  });
});
