import { describe, expect, it } from 'vitest';
import { getUpdateRestartDescriptionKey, normalizeTaskRecoveryModeForCopy } from './update-restart-copy';
import { webMessages } from './i18n/messages';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('update-restart-copy', () => {
  it('normalizes unknown recovery modes to the backend default (auto)', () => {
    expect(normalizeTaskRecoveryModeForCopy('auto')).toBe('auto');
    expect(normalizeTaskRecoveryModeForCopy('confirm')).toBe('confirm');
    expect(normalizeTaskRecoveryModeForCopy('off')).toBe('off');
    expect(normalizeTaskRecoveryModeForCopy(undefined)).toBe('auto');
    expect(normalizeTaskRecoveryModeForCopy('unexpected')).toBe('auto');
  });

  it('maps every target and recovery mode to distinct zh-CN and CJK-free en-US copy', () => {
    const targets = ['service', 'desktop'] as const;
    const modes = ['auto', 'confirm', 'off'] as const;

    for (const target of targets) {
      const seenZh = new Set<string>();
      const seenEn = new Set<string>();
      for (const mode of modes) {
        const key = getUpdateRestartDescriptionKey(target, mode);
        const zh = webMessages['zh-CN'][key];
        const en = webMessages['en-US'][key];
        expect(zh.length).toBeGreaterThan(20);
        expect(en.length).toBeGreaterThan(20);
        expect(CJK_RE.test(en), `${key} en-US leaked CJK`).toBe(false);
        expect(zh).not.toMatch(/daemon|checkpoint|JSONL/i);
        expect(en).not.toMatch(/daemon|checkpoint|JSONL/i);
        seenZh.add(zh);
        seenEn.add(en);
      }
      expect(seenZh.size).toBe(3);
      expect(seenEn.size).toBe(3);
    }
  });
});
