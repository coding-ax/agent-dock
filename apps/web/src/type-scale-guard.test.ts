import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REFACTORED_TSX_FILES } from './redesign-guards.config';

/**
 * G4: 排版阶梯与圆角收敛守卫。
 *
 * 1. tailwind.config.js 必须注册 text-micro..text-display 排版别名与 shadow-1/2/3；
 * 2. 本轮重构文件中禁止出现散碎字号与非法任意值圆角。
 */
const sourceDir = dirname(fileURLToPath(import.meta.url));
const webDir = dirname(sourceDir);

const FORBIDDEN_TEXT_RE = /\btext-\[(?:9|9\.5|10|10\.5|11\.5|12\.5|13\.5|14\.5|15\.5)px\]/g;
const FORBIDDEN_RADIUS_RE = /\brounded-\[(?:3|4|4\.5|5|7|9|10|14|18)px\]/g;

/** 移动端 iOS 规范 28x28 图标块是唯一允许 rounded-[7px] 的特例（§3.9）。 */
const MOBILE_ICON_RADIUS_ALLOWLIST = new Set([
  'mobile/MobileSettingsPage.tsx',
  'mobile/MobileSessionsPage.tsx',
  'mobile/MobileWorkPage.tsx'
]);

describe('G4: 排版阶梯与圆角规范守卫', () => {
  it('tailwind.config.js 注册完整的 6 级 UI 排版别名与 3 级语义阴影', () => {
    const config = readFileSync(join(webDir, 'tailwind.config.js'), 'utf8');
    for (const token of ['micro:', 'caption:', 'body:', 'title:', 'heading:', 'display:']) {
      expect(config, `tailwind.config.js 缺少 fontSize.${token}`).toContain(token);
    }
    for (const shadow of ["1: 'var(--shadow-1)'", "2: 'var(--shadow-2)'", "3: 'var(--shadow-3)'"]) {
      expect(config, `tailwind.config.js 缺少 boxShadow ${shadow}`).toContain(shadow);
    }
    for (const color of ["success: v('success')", "warning: v('warning')", "danger: v('danger')", "info: v('info')", "'on-danger': v('on-danger')"]) {
      expect(config, `tailwind.config.js 缺少 color ${color}`).toContain(color);
    }
  });

  it('本轮重构文件不含禁用字号与禁用任意值圆角', () => {
    const offenders: string[] = [];
    for (const rel of REFACTORED_TSX_FILES) {
      const full = join(sourceDir, rel);
      if (!existsSync(full)) continue;
      const content = readFileSync(full, 'utf8');
      for (const m of content.matchAll(FORBIDDEN_TEXT_RE)) {
        const line = content.slice(0, m.index).split('\n').length;
        offenders.push(`${rel}:${line} forbidden font size ${m[0]}`);
      }
      for (const m of content.matchAll(FORBIDDEN_RADIUS_RE)) {
        if (m[0] === 'rounded-[7px]' && MOBILE_ICON_RADIUS_ALLOWLIST.has(rel)) continue;
        const line = content.slice(0, m.index).split('\n').length;
        offenders.push(`${rel}:${line} forbidden radius ${m[0]}`);
      }
    }
    expect(offenders, `以下位置出现禁用字号或禁用圆角：\n${offenders.join('\n')}`).toEqual([]);
  });
});
