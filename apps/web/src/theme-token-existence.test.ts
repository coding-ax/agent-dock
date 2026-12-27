import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_THEMES, themeToCssVariables as defaultThemeToCssVariables } from '@agent-dock/agent-dock-shared';

/**
 * G2: CSS 自定义属性存在性与双端落地守卫（防止未定义 Token 导致状态点/角标/光晕静默变透明）。
 *
 * 硬性约束：
 * 1. src 下所有 .css/.tsx/.ts 中任意 var(--name) 必须在 index.css、motion.css、themeToCssVariables(20套主题)
 *    或同文件/组件局部动态变量中存在真实声明；
 * 2. 所有语义状态与层级阴影变量（--success / --warning / --danger / --info / --on-danger / --shadow-1/2/3
 *    以及所有以 --warning / --danger / --success / --info 开头的状态 Token）必须同时在
 *    index.css（:root 与 :root[data-theme="dark"]）与 themeToCssVariables(全部 20 套内置主题) 中定义，
 *    绝不允许只写死在 index.css 而脱离 20 套主题引擎，更不允许只消费不定义。
 */
const defaultSourceDir = dirname(fileURLToPath(import.meta.url));
const scanSourceDir = process.env.AGENTDOCK_TOKEN_SCAN_ROOT
  ? resolve(process.env.AGENTDOCK_TOKEN_SCAN_ROOT)
  : defaultSourceDir;

function collectFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, exts));
    } else if (exts.some(ext => entry.name.endsWith(ext)) && !entry.name.includes('.test.')) {
      results.push(full);
    }
  }
  return results;
}

function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractDeclaredVars(text: string): Set<string> {
  const out = new Set<string>();
  const clean = stripCssComments(text);
  for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    out.add(m[1]!);
  }
  return out;
}

function extractRootBlocks(indexCss: string): { light: Set<string>; dark: Set<string> } {
  const clean = stripCssComments(indexCss);
  const lightMatch = /:root\s*\{([\s\S]*?)\}/.exec(clean);
  const darkMatch = /:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/.exec(clean);
  return {
    light: extractDeclaredVars(lightMatch?.[1] ?? ''),
    dark: extractDeclaredVars(darkMatch?.[1] ?? '')
  };
}

/** 由 JS style={{ '--x': ... }} 或运行时容器动态注入的组件局部布局/动画变量白名单。 */
const RUNTIME_DYNAMIC_VAR_PREFIXES = [
  '--sb-',
  '--m-',
  '--pane-',
  '--drawer-',
  '--pet-',
  '--pill-',
  '--genui-',
  '--ui-metrics-',
  '--ui-table-',
  '--chart-',
  '--board-',
  '--rich-',
  '--paper'
];

const RUNTIME_DYNAMIC_VARS = new Set([
  '--mx',
  '--my',
  '--i',
  '--tilt',
  '--tape-tilt',
  '--bubble-ms',
  '--edge-pull',
  '--cat-breath-duration',
  '--scale-factor',
  '--user-unit',
  '--font-sans'
]);

const SEMANTIC_STATUS_OR_SHADOW_RE = /^--(?:success|warning|danger|info|on-danger|shadow-[123])(?:-[a-z0-9-]+)?$/;

function isLocalOrDynamicVar(name: string, fileContent: string, allCssDecls: Set<string>): boolean {
  if (RUNTIME_DYNAMIC_VARS.has(name)) return true;
  if (RUNTIME_DYNAMIC_VAR_PREFIXES.some(prefix => name.startsWith(prefix))) {
    // --sb- / --m- / 等局部前缀：允许同文件声明或由组件运行时内联 style 注入
    if (fileContent.includes(`${name}:`) || allCssDecls.has(name)) return true;
    if (name.startsWith('--sb-') || name.startsWith('--m-') || name.startsWith('--pane-') || name.startsWith('--drawer-') || name.startsWith('--pet-') || name.startsWith('--pill-') || name.startsWith('--genui-') || name.startsWith('--ui-metrics-') || name.startsWith('--ui-table-') || name.startsWith('--chart-')) {
      return true;
    }
  }
  return new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`).test(fileContent);
}

describe('G2: CSS 变量存在性与 20 套主题双端落地守卫', () => {
  it('src/**/*.{css,tsx,ts} 中每个 var(--name) 都有合法定义，且语义状态/阴影 Token 在 index.css 与 themeToCssVariables 双端齐全', async () => {
    const sharedMod = process.env.AGENTDOCK_TOKEN_SHARED_THEMES
      ? await import(resolve(process.env.AGENTDOCK_TOKEN_SHARED_THEMES))
      : { BUILTIN_THEMES, themeToCssVariables: defaultThemeToCssVariables };
    const builtinThemes = sharedMod.BUILTIN_THEMES as typeof BUILTIN_THEMES;
    const themeToCssVariables = sharedMod.themeToCssVariables as typeof defaultThemeToCssVariables;
    const indexCss = readFileSync(join(scanSourceDir, 'index.css'), 'utf8');
    const motionCss = readFileSync(join(scanSourceDir, 'motion.css'), 'utf8');
    const rootBlocks = extractRootBlocks(indexCss);
    const motionVars = extractDeclaredVars(motionCss);

    const allThemeVarSets = builtinThemes.map(theme => ({
      id: theme.id,
      vars: new Set(Object.keys(themeToCssVariables(theme)))
    }));

    const allFiles = collectFiles(scanSourceDir, ['.css', '.tsx', '.ts']);
    const allCssDecls = new Set<string>();
    for (const file of allFiles) {
      if (file.endsWith('.css')) {
        for (const v of extractDeclaredVars(readFileSync(file, 'utf8'))) {
          allCssDecls.add(v);
        }
      }
    }

    const undefinedOffenders: string[] = [];

    for (const file of allFiles) {
      const rel = relative(scanSourceDir, file);
      const raw = readFileSync(file, 'utf8');
      const content = file.endsWith('.css') ? stripCssComments(raw) : raw;

      for (const match of content.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        const varName = match[1]!;
        const line = content.slice(0, match.index).split('\n').length;

        const inIndexLight = rootBlocks.light.has(varName);
        const inIndexDark = rootBlocks.dark.has(varName);
        const inMotion = motionVars.has(varName);
        const inAllThemes = allThemeVarSets.every(entry => entry.vars.has(varName));

        const known =
          (inIndexLight && inIndexDark) ||
          inIndexLight ||
          inMotion ||
          inAllThemes ||
          allCssDecls.has(varName) ||
          isLocalOrDynamicVar(varName, content, allCssDecls);

        if (!known) {
          undefinedOffenders.push(`${rel}:${line} (${varName})`);
        }
      }
    }

    expect(
      undefinedOffenders,
      `发现未定义的 CSS 变量引用：\n${undefinedOffenders.join('\n')}`
    ).toEqual([]);
  });

  it('语义状态与阴影 Token（--success/--warning/--danger/--info/--on-danger/--shadow-1..3）必须在 index.css 与 themeToCssVariables(20套主题) 双端落地', async () => {
    const sharedMod = process.env.AGENTDOCK_TOKEN_SHARED_THEMES
      ? await import(resolve(process.env.AGENTDOCK_TOKEN_SHARED_THEMES))
      : { BUILTIN_THEMES, themeToCssVariables: defaultThemeToCssVariables };
    const builtinThemes = sharedMod.BUILTIN_THEMES as typeof BUILTIN_THEMES;
    const themeToCssVariables = sharedMod.themeToCssVariables as typeof defaultThemeToCssVariables;
    const indexCss = readFileSync(join(scanSourceDir, 'index.css'), 'utf8');
    const rootBlocks = extractRootBlocks(indexCss);
    const allThemeVarSets = builtinThemes.map(theme => ({
      id: theme.id,
      vars: new Set(Object.keys(themeToCssVariables(theme)))
    }));
    const allFiles = collectFiles(scanSourceDir, ['.css', '.tsx', '.ts']);
    const unbridgedSemanticOffenders: string[] = [];

    for (const file of allFiles) {
      const rel = relative(scanSourceDir, file);
      const raw = readFileSync(file, 'utf8');
      const content = file.endsWith('.css') ? stripCssComments(raw) : raw;
      for (const match of content.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        const varName = match[1]!;
        if (!SEMANTIC_STATUS_OR_SHADOW_RE.test(varName)) continue;
        const line = content.slice(0, match.index).split('\n').length;
        const inIndexLight = rootBlocks.light.has(varName);
        const inIndexDark = rootBlocks.dark.has(varName);
        const inAllThemes = allThemeVarSets.every(entry => entry.vars.has(varName));
        if (!inIndexLight || !inIndexDark || !inAllThemes) {
          const missingAt = [
            !inIndexLight ? 'index.css(:root)' : null,
            !inIndexDark ? 'index.css([data-theme="dark"])' : null,
            !inAllThemes ? 'themeToCssVariables(BUILTIN_THEMES)' : null
          ].filter(Boolean).join('+');
          unbridgedSemanticOffenders.push(`${rel}:${line} ${varName} missing in ${missingAt}`);
        }
      }
    }

    expect(
      unbridgedSemanticOffenders,
      `发现语义状态/阴影 Token 未在 index.css 与 themeToCssVariables() 双端落地（共 ${unbridgedSemanticOffenders.length} 处）：\n${unbridgedSemanticOffenders.join('\n')}`
    ).toEqual([]);
  });
});
