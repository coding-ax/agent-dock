import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * G3: 硬编码字面量与彩色噪音守卫。
 *
 * 1. board.css / copilot-hub.css / mobile-shell.css / companion.css 中 hex 与数字型 rgb/rgba 字面量为 0；
 * 2. 全仓 TSX 中 shadow-[...rgba( 数量 <= 145 基线，且在本轮重构文件中为 0；
 * 3. bg-(sky|emerald|amber|blue|violet|indigo)-[5-9]00 在本轮重构文件中为 0；
 * 4. .ui-field[aria-invalid] 不含硬编码 #fca5a5。
 */
const sourceDir = dirname(fileURLToPath(import.meta.url));

const TOKENIZED_CSS_FILES = [
  'board/board.css',
  'copilot-hub/copilot-hub.css',
  'mobile/mobile-shell.css',
  'companion/companion.css'
] as const;

import { REFACTORED_TSX_FILES } from './redesign-guards.config';

function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) {
      results.push(full);
    }
  }
  return results;
}

describe('G3: 主题硬编码字面量与阴影守卫', () => {
  it('board/copilot-hub/mobile-shell/companion 四份样式表不含任何 hex 或数字型 rgb/rgba 字面量', () => {
    const offenders: string[] = [];
    const hexRe = /#[0-9a-fA-F]{3,8}\b/g;
    const numericRgbRe = /\brgba?\(\s*\d/g;

    for (const rel of TOKENIZED_CSS_FILES) {
      const content = stripCssComments(readFileSync(join(sourceDir, rel), 'utf8'));
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        for (const m of line.matchAll(hexRe)) {
          offenders.push(`${rel}:${idx + 1} hex literal ${m[0]}`);
        }
        for (const m of line.matchAll(numericRgbRe)) {
          offenders.push(`${rel}:${idx + 1} numeric rgb/rgba ${m[0]}`);
        }
      });
    }

    expect(offenders, `以下样式表仍存在硬编码颜色字面量：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('index.css 中 .ui-field[aria-invalid] 使用语义 --danger Token 而非 #fca5a5', () => {
    const css = readFileSync(join(sourceDir, 'index.css'), 'utf8');
    const invalidLine = css.split('\n').find(line => line.includes('.ui-field[aria-invalid="true"]')) ?? '';
    expect(invalidLine).toContain('var(--danger)');
    expect(invalidLine).not.toContain('#fca5a5');
  });

  it('全仓 TSX 任意值 rgba 阴影不超过 v0.4.55 基线 (145)，且本轮重构文件为 0', () => {
    const shadowRgbaRe = /shadow-\[[^\]]*rgba\(/g;
    let total = 0;
    for (const file of collectTsxFiles(sourceDir)) {
      const content = readFileSync(file, 'utf8');
      for (const _m of content.matchAll(shadowRgbaRe)) total += 1;
    }
    expect(total).toBeLessThanOrEqual(145);

    const refactoredOffenders: string[] = [];
    for (const rel of REFACTORED_TSX_FILES) {
      const full = join(sourceDir, rel);
      if (!existsSync(full)) continue;
      const content = readFileSync(full, 'utf8');
      for (const m of content.matchAll(shadowRgbaRe)) {
        const line = content.slice(0, m.index).split('\n').length;
        refactoredOffenders.push(`${rel}:${line} (${m[0]})`);
      }
    }
    expect(refactoredOffenders).toEqual([]);
  });

  it('本轮重构文件不含 Tailwind 500+ 彩色填充类', () => {
    const colorful500Re = /\bbg-(?:sky|emerald|amber|blue|violet|indigo)-[5-9]00\b/g;
    const offenders: string[] = [];
    for (const rel of REFACTORED_TSX_FILES) {
      const full = join(sourceDir, rel);
      if (!existsSync(full)) continue;
      const content = readFileSync(full, 'utf8');
      for (const m of content.matchAll(colorful500Re)) {
        const line = content.slice(0, m.index).split('\n').length;
        offenders.push(`${rel}:${line} (${m[0]})`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
