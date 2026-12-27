import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'bench',
  'coverage',
  '.git',
  '.worktrees',
  '.agentdock',
  '.vite'
]);

const SKIP_REL_PREFIXES = [
  'apps/desktop/runtime/',
  'apps/desktop/.smoke/',
  'apps/server/public/'
];

const SCAN_ROOTS = ['packages', 'apps', 'tests', 'scripts'] as const;

function collectAllTestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const rel = relative(root, fullPath).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (SKIP_REL_PREFIXES.some(prefix => `${rel}/`.startsWith(prefix))) continue;
        walk(fullPath);
        continue;
      }
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
        found.push(rel);
      }
    }
  };
  for (const sub of SCAN_ROOTS) {
    walk(join(root, sub));
  }
  return found.sort();
}

function globToRegExp(pattern: string): RegExp {
  // Supports **, *, {a,b} brace expansion used in vitest.config.ts include/exclude
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 3;
      } else {
        re += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      re += '[^/]*';
      i += 1;
    } else if (ch === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close === -1) {
        re += '\\{';
        i += 1;
      } else {
        const alts = pattern.slice(i + 1, close).split(',').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        re += `(?:${alts.join('|')})`;
        i = close + 1;
      }
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

describe('L0 contract: repository test discovery completeness', () => {
  it('ensures every *.test.* and *.spec.* file in the repo is matched by vitest.config.ts', async () => {
    const configModule = await import('../../../vitest.config.js');
    const config = configModule.default as {
      test?: { include?: string[]; exclude?: string[] };
    };
    const includePatterns = config.test?.include ?? [];
    const excludePatterns = config.test?.exclude ?? [];
    expect(includePatterns.length).toBeGreaterThan(0);

    const includeRes = includePatterns.map(globToRegExp);
    const excludeRes = excludePatterns.map(globToRegExp);

    const allTestFiles = collectAllTestFiles(REPO_ROOT);
    expect(allTestFiles.length).toBeGreaterThan(400);

    // Ensure .test.tsx and scripts/*.test.mjs are explicitly represented
    expect(allTestFiles.some(file => file.endsWith('.test.tsx'))).toBe(true);
    expect(allTestFiles.some(file => file.startsWith('scripts/') && file.endsWith('.test.mjs'))).toBe(true);

    const uncaptured = allTestFiles.filter(file => {
      const included = includeRes.some(re => re.test(file));
      const excluded = excludeRes.some(re => re.test(file));
      return !included || excluded;
    });

    expect(
      uncaptured,
      `Found test/spec files NOT discovered by vitest.config.ts:\n  - ${uncaptured.join('\n  - ')}`
    ).toEqual([]);
  });

  it('guards against accidental node:test usage in vitest-discovered scripts/*.test.mjs files', () => {
    const scriptTests = collectAllTestFiles(REPO_ROOT).filter(file => file.startsWith('scripts/'));
    expect(scriptTests.length).toBeGreaterThanOrEqual(2);
    for (const rel of scriptTests) {
      const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} must use vitest instead of node:test`).not.toMatch(/from\s+['"]node:test['"]/);
    }
  });
});
