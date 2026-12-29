import { describe, expect, it } from 'vitest';
import { supervisionSystemRoundCopy } from './supervision-notice-copy';

describe('supervision system round copy', () => {
  it('provides concise human-readable bilingual supervision labels with zero internal jargon', () => {
    const zh = supervisionSystemRoundCopy('zh-CN');
    expect(zh).toEqual({
      title: '督办回报',
      badge: '自动督办',
      description: '侧边任务有新进展，已汇总回主会话'
    });

    const en = supervisionSystemRoundCopy('en-US');
    expect(en).toEqual({
      title: 'Supervision Update',
      badge: 'Auto',
      description: 'Updates from side sessions summarized here'
    });
    expect(/[\u4e00-\u9fff]/.test(`${en.title} ${en.badge} ${en.description}`)).toBe(false);
  });
});
