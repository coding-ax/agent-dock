#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReleaseVersion } from './release-version.mjs';

const FORBIDDEN_BROWSER_DEPS = new Set([
  'playwright',
  '@playwright/test',
  'puppeteer',
  'puppeteer-core',
  'selenium-webdriver'
]);

const SNAKE_CASE_RE = /^[a-z][a-z0-9_]*$/;

function readText(root, relPath) {
  return readFileSync(join(root, relPath), 'utf8');
}

function stripCodeFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (match) {
      if (!fence) fence = match[1][0];
      else if (match[1][0] === fence) fence = null;
      continue;
    }
    if (!fence) kept.push(line);
  }
  return kept.join('\n');
}

function collectMarkdownFiles(root) {
  const candidates = [];
  for (const top of ['AGENTS.md', 'README.md', 'README_zh.md']) {
    if (existsSync(join(root, top))) candidates.push(top);
  }
  const docsDir = join(root, 'docs');
  if (existsSync(docsDir)) {
    for (const entry of readdirSync(docsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        candidates.push(join('docs', entry.name));
      }
    }
  }
  const skillsDir = join(root, '.claude', 'skills');
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      const skillFile = join('.claude', 'skills', entry.name, 'SKILL.md');
      if (entry.isDirectory() && existsSync(join(root, skillFile))) {
        candidates.push(skillFile);
      }
    }
  }
  return candidates;
}

export function runRepoLint(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const violations = [];
  const add = (rule, file, message) => violations.push({ rule, file, message });

  // 1. Self-restart guard wiring in CLI
  const cliTs = readText(root, 'apps/server/src/cli.ts');
  for (const action of ['stop', 'restart', 'update']) {
    if (!cliTs.includes(`guardSelfRestart('${action}')`)) {
      add('self-guard-wiring', 'apps/server/src/cli.ts', `Missing guardSelfRestart('${action}') call in CLI handler.`);
    }
  }

  // 2. ACPX persisted session_options keys must remain snake_case
  const acpClientTs = readText(root, 'packages/acp-client/src/index.ts');
  const sessionOptionWrites = [...acpClientTs.matchAll(/\bnextSessionOptions\.([A-Za-z0-9_]+)\s*=/g)];
  for (const match of sessionOptionWrites) {
    const key = match[1];
    if (!SNAKE_CASE_RE.test(key)) {
      add('acpx-persisted-keys', 'packages/acp-client/src/index.ts', `Persisted session_options key "${key}" must be snake_case.`);
    }
  }

  // 3. Mobile viewport, #root 100dvh shell, and root shellRef contract
  const indexHtml = readText(root, 'apps/web/index.html');
  const viewportMatch = /<meta\s+name="viewport"\s+content="([^"]+)"/i.exec(indexHtml);
  if (!viewportMatch) {
    add('mobile-viewport-layout', 'apps/web/index.html', 'Missing <meta name="viewport"> tag.');
  } else {
    const directives = new Set(viewportMatch[1].split(',').map(part => part.trim()));
    for (const required of ['width=device-width', 'initial-scale=1.0', 'viewport-fit=cover', 'interactive-widget=resizes-content']) {
      if (!directives.has(required)) {
        add('mobile-viewport-layout', 'apps/web/index.html', `Viewport meta missing required directive "${required}".`);
      }
    }
  }

  const indexCss = readText(root, 'apps/web/src/index.css');
  if (!/html,\s*body\s*\{[^}]*height:\s*100%/.test(indexCss)) {
    add('mobile-viewport-layout', 'apps/web/src/index.css', 'Expected "html, body { height: 100%; }".');
  }
  if (!/#root\s*\{[^}]*height:\s*100dvh[^}]*overflow:\s*hidden/.test(indexCss)) {
    add('mobile-viewport-layout', 'apps/web/src/index.css', 'Expected "#root { height: 100dvh; overflow: hidden; }" to avoid iOS visualViewport fighting.');
  }
  if (!/\bbody\s*\{[^}]*overflow:\s*hidden/.test(indexCss)) {
    add('mobile-viewport-layout', 'apps/web/src/index.css', 'Expected "body { ... overflow: hidden; }".');
  }

  const appTsx = readText(root, 'apps/web/src/App.tsx');
  const shellMatch = /<div\s+ref=\{shellRef\}([^>]*)>/.exec(appTsx);
  if (!shellMatch) {
    add('mobile-viewport-layout', 'apps/web/src/App.tsx', 'Missing root shell <div ref={shellRef} ...>.');
  } else {
    const attrs = shellMatch[1];
    if (!attrs.includes('overflow-hidden') || !attrs.includes('h-full')) {
      add('mobile-viewport-layout', 'apps/web/src/App.tsx', 'Root shell <div ref={shellRef}> must include both "h-full" and "overflow-hidden".');
    }
    if (/\bstyle\s*=/.test(attrs)) {
      add('mobile-viewport-layout', 'apps/web/src/App.tsx', 'Root shell <div ref={shellRef}> must not have a JSX style prop (managed imperatively by useVisualViewportShell).');
    }
  }

  // 4. Markdown table horizontal scrolling must live on .markdown-table-scroll wrapper, NOT display:block on <table>
  if (!/\.markdown-table-scroll\s*\{[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/s.test(indexCss)) {
    add('mobile-markdown-table-scroll', 'apps/web/src/index.css', 'Expected .markdown-table-scroll with max-width: 100% and overflow-x: auto.');
  }
  if (/\.markdown(?:-table-scroll)?\s+table\s*\{[^}]*display:\s*block/s.test(indexCss)) {
    add('mobile-markdown-table-scroll', 'apps/web/src/index.css', 'Do not apply display: block to .markdown table (breaks iOS WebKit horizontal scroll; wrap table in .markdown-table-scroll).');
  }
  const richBlocksTsx = readText(root, 'apps/web/src/rich-markdown/RichBlocks.tsx');
  if (!richBlocksTsx.includes('markdown-table-scroll')) {
    add('mobile-markdown-table-scroll', 'apps/web/src/rich-markdown/RichBlocks.tsx', 'Markdown tables must be wrapped in .markdown-table-scroll.');
  }

  // 5. Release package & prepack contract
  const serverPkg = JSON.parse(readText(root, 'apps/server/package.json'));
  if (serverPkg.name !== '@agent-dock/cli') {
    add('release-package-contract', 'apps/server/package.json', `Package name must be "@agent-dock/cli", got "${serverPkg.name}".`);
  }
  try {
    parseReleaseVersion(serverPkg.version);
  } catch (error) {
    add('release-package-contract', 'apps/server/package.json', error instanceof Error ? error.message : String(error));
  }
  const prepack = String(serverPkg.scripts?.prepack ?? '');
  for (const token of ['build:packages', '../web', 'pnpm build']) {
    if (!prepack.includes(token)) {
      add('release-package-contract', 'apps/server/package.json', `prepack script must include "${token}" so publishing cannot ship stale workspace packages.`);
    }
  }

  // 6. Browser automation dependency hygiene
  const pkgJsonFiles = ['package.json', 'apps/server/package.json', 'apps/web/package.json', 'apps/desktop/package.json']
    .filter(p => existsSync(join(root, p)));
  for (const rel of pkgJsonFiles) {
    const pkg = JSON.parse(readText(root, rel));
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const dep of Object.keys(pkg[section] ?? {})) {
        if (FORBIDDEN_BROWSER_DEPS.has(dep)) {
          add('browser-deps-hygiene', rel, `Unauthorized headless browser dependency "${dep}" in ${section}.`);
        }
      }
    }
  }

  // 7. Agent instruction & doc link hygiene
  if (existsSync(join(root, 'CLAUDE.md'))) {
    const claudeMd = readText(root, 'CLAUDE.md').trim();
    if (claudeMd !== '@AGENTS.md') {
      add('agent-docs-hygiene', 'CLAUDE.md', 'CLAUDE.md must stay a single-line pointer "@AGENTS.md" to avoid instruction drift.');
    }
  }

  const linkRe = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;
  for (const rel of collectMarkdownFiles(root)) {
    const body = stripCodeFences(readText(root, rel)).replace(/`[^`]*`/g, '');
    const baseDir = dirname(join(root, rel));
    for (const match of body.matchAll(linkRe)) {
      const rawTarget = match[1].trim().replace(/^<|>$/g, '').split(/\s+/)[0];
      if (!rawTarget || rawTarget.startsWith('#') || /^(?:https?|mailto|file|tel):/i.test(rawTarget)) continue;
      const cleanPath = decodeURIComponent(rawTarget.split('#')[0].split('?')[0]);
      if (!cleanPath) continue;
      const resolved = resolve(baseDir, cleanPath);
      if (!existsSync(resolved)) {
        add('agent-docs-hygiene', rel, `Broken relative markdown link "${rawTarget}" (resolved to ${relative(root, resolved)}).`);
      }
    }
  }

  // 8. Guard against dead backticked/UI references to removed docs/*.md or .claude/skills/*/SKILL.md
  const docRefFiles = [
    ...collectMarkdownFiles(root),
    'apps/web/src/output-plugins/OutputPluginsCenterPanel.tsx'
  ].filter(rel => existsSync(join(root, rel)));
  const deadRefRe = /(?<![A-Za-z0-9_./-])((?:docs\/[A-Za-z0-9._-]+\.md)|(?:\.claude\/skills\/[A-Za-z0-9._-]+\/SKILL\.md))(?![A-Za-z0-9_./-])/g;
  for (const rel of docRefFiles) {
    const content = stripCodeFences(readText(root, rel));
    for (const match of content.matchAll(deadRefRe)) {
      const refPath = match[1];
      if (!existsSync(join(root, refPath))) {
        add('no-dead-doc-refs', rel, `References non-existent documentation/skill path "${refPath}".`);
      }
    }
  }

  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = runRepoLint();
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`[lint:${v.rule}] ${v.file}: ${v.message}\n`);
    }
    process.stderr.write(`Repo lint failed with ${violations.length} violation(s).\n`);
    process.exit(1);
  }
  process.stdout.write('Repo lint passed (8 rule groups, 0 violations).\n');
}
