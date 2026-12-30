import { describe, expect, it } from 'vitest';
import {
  encodeLarkTextWithEmotions,
  fallbackLarkPostEmotions,
  hasLarkInlineEmotions,
  postContentHasEmotionElements,
  resolveLarkInlineEmotion,
  resolveLarkReactionEmojiInput,
  tokenizeLarkInlineEmotions
} from './lark-inline-emotion.js';

describe('lark-inline-emotion', () => {
  it('resolves verified Chinese, English, and mixed-case Feishu emotion tokens', () => {
    expect(resolveLarkInlineEmotion('[捂脸]')?.code).toBe('FACEPALM');
    expect(resolveLarkInlineEmotion('赞')?.code).toBe('THUMBSUP');
    expect(resolveLarkInlineEmotion('[微笑]')?.code).toBe('SMILE');
    expect(resolveLarkInlineEmotion('[破涕为笑]')?.code).toBe('LOL');
    expect(resolveLarkInlineEmotion('[思考]')?.code).toBe('THINKING');
    expect(resolveLarkInlineEmotion('[fire]')?.code).toBe('Fire');
    expect(resolveLarkInlineEmotion('[onit]')?.code).toBe('OnIt');
    expect(resolveLarkInlineEmotion('[INFO]')).toBeUndefined();
    expect(resolveLarkInlineEmotion('[TODO]')).toBeUndefined();
  });

  it('encodes known inline emotion tokens while skipping code spans, fenced blocks, escaped tokens, and markdown links', () => {
    const input = '辛苦啦 [捂脸] [赞] 看链接 [赞](https://example.com) 和 `[微笑]` 与 \\[完成] 以及 [TODO]：\n```\n[捂脸] [火]\n```\n收尾 [撒花]';
    expect(hasLarkInlineEmotions(input)).toBe(true);
    const elements = encodeLarkTextWithEmotions(input);
    expect(elements).toEqual([
      { tag: 'text', text: '辛苦啦 ' },
      { tag: 'emotion', emoji_type: 'FACEPALM' },
      { tag: 'text', text: ' ' },
      { tag: 'emotion', emoji_type: 'THUMBSUP' },
      { tag: 'text', text: ' 看链接 [赞](https://example.com) 和 `[微笑]` 与 \\[完成] 以及 [TODO]：\n```\n[捂脸] [火]\n```\n收尾 ' },
      { tag: 'emotion', emoji_type: 'PARTY' }
    ]);
  });

  it('leaves plain text and unclosed code fences untouched', () => {
    expect(hasLarkInlineEmotions('正常文本 [INFO] [0]')).toBe(false);
    expect(tokenizeLarkInlineEmotions('```ts\nconst x = "[捂脸]";')).toEqual([
      { kind: 'text', text: '```ts\nconst x = "[捂脸]";' }
    ]);
  });

  it('downgrades post emotion elements to Unicode or literal fallback and merges adjacent text nodes', () => {
    const post = {
      zh_cn: {
        title: '',
        content: [[
          { tag: 'text', text: '搞定啦 ' },
          { tag: 'emotion', emoji_type: 'FACEPALM' },
          { tag: 'text', text: ' ' },
          { tag: 'emotion', emoji_type: 'THUMBSUP' },
          { tag: 'at', user_id: 'ou_1', user_name: 'Alice' }
        ]]
      }
    };
    expect(postContentHasEmotionElements(post)).toBe(true);
    const unicode = fallbackLarkPostEmotions(post, 'unicode');
    expect(postContentHasEmotionElements(unicode)).toBe(false);
    expect(unicode).toEqual({
      zh_cn: {
        title: '',
        content: [[
          { tag: 'text', text: '搞定啦 🤦 👍' },
          { tag: 'at', user_id: 'ou_1', user_name: 'Alice' }
        ]]
      }
    });

    const literal = fallbackLarkPostEmotions(post, 'literal');
    expect(literal).toEqual({
      zh_cn: {
        title: '',
        content: [[
          { tag: 'text', text: '搞定啦 [捂脸] [点赞]' },
          { tag: 'at', user_id: 'ou_1', user_name: 'Alice' }
        ]]
      }
    });
  });

  it('normalizes reaction emoji inputs from bracket tokens, Unicode, and official codes', () => {
    expect(resolveLarkReactionEmojiInput('[捂脸]')).toBe('FACEPALM');
    expect(resolveLarkReactionEmojiInput('赞')).toBe('THUMBSUP');
    expect(resolveLarkReactionEmojiInput('👍')).toBe('THUMBSUP');
    expect(resolveLarkReactionEmojiInput(':fire:')).toBe('Fire');
    expect(resolveLarkReactionEmojiInput('OnIt')).toBe('OnIt');
    expect(resolveLarkReactionEmojiInput('不是表情 123')).toBeUndefined();
  });
});
