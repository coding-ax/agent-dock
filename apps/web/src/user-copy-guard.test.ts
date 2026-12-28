import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { webMessages } from './i18n/messages';

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * G9: 面向普通用户的界面文案守卫。
 * 禁止将内部实现术语、协议名、Issue 编号或数据库名直接暴露给普通用户。
 * 注：ACPX 与 Herdr 为行业知名开源执行引擎项目名，明确允许面向用户展示（不得替换为令人困惑的“结构化模式”）。
 * 允许白名单仅限：引擎高级诊断面板（ExecutionEnginePanel.tsx）与搜索关键词索引（settings-registry.ts）。
 */
const FORBIDDEN_USER_COPY_RE =
  /(caffeinate|\bdaemon\b|JSONL|\bPTY\b|SQLite|RFC 7523|open_id|#76|无损纳编|防重启风暴|全血|旁路|结构化模式)/;

const ALLOWLIST_FILES = new Set([
  'ExecutionEnginePanel.tsx',
  'settings/settings-registry.ts'
]);

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

describe('G9: 用户可见文案去黑话守卫', () => {
  it('i18n zh-CN 与 en-US 文案表不含面向用户的内部术语黑话', () => {
    const violations: string[] = [];
    for (const [localeName, table] of [
      ['zh-CN', webMessages['zh-CN']],
      ['en-US', webMessages['en-US']]
    ] as const) {
      for (const [key, value] of Object.entries(table)) {
        const match = value.match(FORBIDDEN_USER_COPY_RE);
        if (match) {
          violations.push(`${localeName}[${key}] -> "${match[0]}" in "${value}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('非高级诊断组件中的 L(...) 中文用户文案不含内部实现黑话', () => {
    const violations: string[] = [];
    const callRe = /\bL\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

    for (const file of collectTsFiles(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, '/');
      if (ALLOWLIST_FILES.has(rel)) continue;
      const src = readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = callRe.exec(src))) {
        const text = match[2] ?? '';
        const hit = text.match(FORBIDDEN_USER_COPY_RE);
        if (hit) {
          const line = src.slice(0, match.index).split('\n').length;
          violations.push(`${rel}:${line} -> "${hit[0]}" in "${text.slice(0, 80)}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
