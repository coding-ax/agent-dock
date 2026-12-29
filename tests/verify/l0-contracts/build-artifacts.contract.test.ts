import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SERVER_ROOT = resolve(REPO_ROOT, 'apps/server');
const serverRequire = createRequire(resolve(SERVER_ROOT, 'package.json'));

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(m => (m.startsWith('node:') ? m.slice(5) : `node:${m}`))
]);

const REQUIRE_ARTIFACTS = process.env.VERIFY_REQUIRE_BUILD_ARTIFACTS === '1';

function extractPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0]!;
}

/**
 * Extracts all genuine static/dynamic external module specifiers from a built JS bundle
 * using the TypeScript AST parser (immune to comments and string literals like codegen templates).
 */
function extractExternalSpecifiers(code: string, fileName: string): Set<string> {
  const specs = new Set<string>();
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);

  const record = (raw: string | undefined) => {
    const spec = raw?.trim();
    if (!spec) return;
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('file:')) return;
    if (BUILTINS.has(spec)) return;
    specs.add(spec);
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0]!;
      if (ts.isStringLiteral(firstArg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          record(firstArg.text);
        } else if (
          ts.isIdentifier(node.expression)
          && (node.expression.text === 'require' || node.expression.text === '__require')
        ) {
          record(firstArg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return specs;
}

/**
 * Checks whether a package + optional subpath is resolvable from apps/server/package.json
 * via either ESM `import.meta.resolve`-style exports resolution or CJS `require.resolve`.
 */
function assertResolvableFromServer(specifier: string, originArtifact: string) {
  let cjsOk = false;
  try {
    serverRequire.resolve(specifier);
    cjsOk = true;
  } catch {
    cjsOk = false;
  }
  if (cjsOk) return;

  // ESM-only packages/subpaths (e.g. @openclaw/fs-safe/*, @agentclientprotocol/sdk/unstable):
  // verify package.json exports explicitly exposes the subpath.
  const pkgName = extractPackageName(specifier);
  const subpath = specifier === pkgName ? '.' : `./${specifier.slice(pkgName.length + 1)}`;
  const pkgJsonPath = serverRequire.resolve(`${pkgName}/package.json`);
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    exports?: Record<string, unknown> | string;
    main?: string;
    module?: string;
  };
  const exportsField = pkgJson.exports;
  if (typeof exportsField === 'string') {
    expect(subpath, `${originArtifact}: "${specifier}" not matched by string exports of ${pkgName}`).toBe('.');
    return;
  }
  if (exportsField && typeof exportsField === 'object') {
    const directHit = subpath in exportsField;
    const wildcardHit = Object.keys(exportsField).some(pattern => {
      if (!pattern.includes('*')) return false;
      const [prefix, suffix] = pattern.split('*');
      return subpath.startsWith(prefix!) && subpath.endsWith(suffix!);
    });
    expect(
      directHit || wildcardHit,
      `${originArtifact}: external specifier "${specifier}" is not exported by ${pkgName} (${pkgJsonPath})`
    ).toBe(true);
    return;
  }
  expect(
    subpath === '.' && Boolean(pkgJson.main || pkgJson.module),
    `${originArtifact}: cannot resolve external specifier "${specifier}" from apps/server`
  ).toBe(true);
}

describe('L0 contract: build artifact external dependency audit & #202 artifact-isolation guard', () => {
  it('audits every external import/require in apps/server/dist/cli.js and dist/vendor/* against apps/server/package.json dependencies', () => {
    const cliPath = resolve(SERVER_ROOT, 'dist/cli.js');
    if (!existsSync(cliPath)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing required build artifact: ${cliPath}. Run "pnpm build" first.`);
      }
      return;
    }

    const serverPkg = JSON.parse(readFileSync(resolve(SERVER_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const declaredDeps = new Set(Object.keys(serverPkg.dependencies ?? {}));

    // 1. Audit dist/cli.js: every single external package MUST be a direct production dependency
    //    (inlining acpx/runtime with packages:'external' means any undeclared package crashes global npm install!)
    const cliCode = readFileSync(cliPath, 'utf8');
    const cliExternals = extractExternalSpecifiers(cliCode, 'cli.js');
    expect(cliExternals.size, 'Expected dist/cli.js to contain external package imports').toBeGreaterThan(10);

    const missingInCli: string[] = [];
    for (const spec of [...cliExternals].sort()) {
      const pkgName = extractPackageName(spec);
      if (!declaredDeps.has(pkgName)) {
        missingInCli.push(`${spec} (missing "${pkgName}" from apps/server/package.json dependencies)`);
        continue;
      }
      assertResolvableFromServer(spec, 'apps/server/dist/cli.js');
    }
    expect(
      missingInCli,
      `dist/cli.js imports external packages missing from apps/server/package.json dependencies:\n  - ${missingInCli.join('\n  - ')}`
    ).toEqual([]);

    // 2. Audit dist/vendor/*:
    //    - lark-sdk.cjs has external deps that must be resolvable from @larksuiteoapi/node-sdk (a direct dep of apps/server)
    //    - claude-agent-acp.mjs & codex-acp.mjs are bundled standalone ESM (no non-builtin externals except optional/resolvable runtime deps)
    const larkVendorPath = resolve(SERVER_ROOT, 'dist/vendor/lark-sdk.cjs');
    expect(existsSync(larkVendorPath), 'Missing apps/server/dist/vendor/lark-sdk.cjs').toBe(true);
    const larkPkgJsonPath = serverRequire.resolve('@larksuiteoapi/node-sdk/package.json');
    const larkRequire = createRequire(larkPkgJsonPath);
    const larkPkg = JSON.parse(readFileSync(larkPkgJsonPath, 'utf8')) as { dependencies?: Record<string, string> };
    const larkAllowed = new Set([...declaredDeps, ...Object.keys(larkPkg.dependencies ?? {})]);
    const larkVendorCode = readFileSync(larkVendorPath, 'utf8');
    const larkExternals = extractExternalSpecifiers(larkVendorCode, 'lark-sdk.cjs');
    const missingLarkExternals: string[] = [];
    for (const spec of [...larkExternals].sort()) {
      const pkgName = extractPackageName(spec);
      if (!larkAllowed.has(pkgName)) {
        missingLarkExternals.push(spec);
        continue;
      }
      let ok = false;
      try { larkRequire.resolve(spec); ok = true; } catch {
        try { serverRequire.resolve(spec); ok = true; } catch { ok = false; }
      }
      expect(ok, `dist/vendor/lark-sdk.cjs external "${spec}" cannot be resolved`).toBe(true);
    }
    expect(missingLarkExternals, `Unresolved externals in dist/vendor/lark-sdk.cjs: ${missingLarkExternals.join(', ')}`).toEqual([]);

    // Issue #218: dist/vendor/lark-sdk.cjs must bundle @larksuiteoapi/node-sdk's own protobufjs runtime
    // (no external protobufjs / @protobufjs/* / long) and include the patched WSClient liveness/ownership guards.
    const leakedProtobufExternals = [...larkExternals].filter(spec => /^(?:protobufjs(?:\/|$)|@protobufjs\/|long(?:\/|$))/.test(spec));
    expect(
      leakedProtobufExternals,
      `dist/vendor/lark-sdk.cjs must bundle protobufjs to avoid mutating host protobufjs.util.Long: ${leakedProtobufExternals.join(', ')}`
    ).toEqual([]);
    for (const marker of ['applyReconnectOverrides', 'maxPingIntervalMs', 'cancelHandshake', 'livenessWsInstance']) {
      expect(
        larkVendorCode.includes(marker),
        `dist/vendor/lark-sdk.cjs is missing expected @larksuiteoapi/node-sdk patch marker "${marker}"`
      ).toBe(true);
    }

    for (const vendorBundle of ['claude-agent-acp.mjs', 'codex-acp.mjs'] as const) {
      const bundlePath = resolve(SERVER_ROOT, 'dist/vendor', vendorBundle);
      expect(existsSync(bundlePath), `Missing apps/server/dist/vendor/${vendorBundle}`).toBe(true);
      const bundleCode = readFileSync(bundlePath, 'utf8');
      const bundleExternals = extractExternalSpecifiers(bundleCode, vendorBundle);
      const unresolvable: string[] = [];
      for (const spec of [...bundleExternals].sort()) {
        const pkgName = extractPackageName(spec);
        if (!declaredDeps.has(pkgName)) {
          // Vendored standalone ESM bundles should not require undeclared production packages
          unresolvable.push(spec);
        }
      }
      expect(
        unresolvable,
        `dist/vendor/${vendorBundle} references undeclared external package(s): ${unresolvable.join(', ')}`
      ).toEqual([]);
    }
  });

  it('isolates dist/vendor/lark-sdk.cjs protobufjs runtime from host protobufjs v8 int64 serialization (Issue #218)', () => {
    const larkVendorPath = resolve(SERVER_ROOT, 'dist/vendor/lark-sdk.cjs');
    if (!existsSync(larkVendorPath)) {
      if (REQUIRE_ARTIFACTS) {
        throw new Error(`Missing required build artifact: ${larkVendorPath}. Run "pnpm build" first.`);
      }
      return;
    }

    const probeScript = `
      const { createRequire } = require('node:module');
      const serverReq = createRequire(${JSON.stringify(resolve(SERVER_ROOT, 'package.json'))});
      const hostProtobuf = serverReq('protobufjs');
      const hostMinimal = serverReq('protobufjs/minimal');
      const longBefore = hostProtobuf.util.Long;
      const minimalLongBefore = hostMinimal.util.Long;
      const sdk = serverReq(${JSON.stringify(larkVendorPath)});
      const longAfter = hostProtobuf.util.Long;
      const minimalLongAfter = hostMinimal.util.Long;
      const root = hostProtobuf.parse('syntax = "proto3"; message M { int64 id = 1; }').root;
      const M = root.lookupType('M');
      const bigId = '7312345678901234567';
      const bytes = M.encode(M.fromObject({ id: bigId })).finish();
      const decoded = M.toObject(M.decode(bytes), { longs: String });
      process.stdout.write(JSON.stringify({
        hasWSClient: typeof sdk.WSClient === 'function',
        hadLong: typeof longBefore === 'function',
        keptLong: longAfter === longBefore && typeof longAfter === 'function',
        keptMinimalLong: minimalLongAfter === minimalLongBefore && typeof minimalLongAfter === 'function',
        roundTripId: decoded.id
      }));
    `;
    const output = execFileSync(process.execPath, ['-e', probeScript], {
      cwd: SERVER_ROOT,
      encoding: 'utf8'
    });
    expect(JSON.parse(output)).toEqual({
      hasWSClient: true,
      hadLong: true,
      keptLong: true,
      keptMinimalLong: true,
      roundTripId: '7312345678901234567'
    });
  });

  it('guarantees static source scanners (env-registry & native-controls) produce identical file sets pre-build and post-build (#202)', () => {
    // Verify env-registry.test.ts explicitly skips build artifact directories
    const envTestSrc = readFileSync(resolve(REPO_ROOT, 'packages/shared/src/env-registry.test.ts'), 'utf8');
    expect(envTestSrc).toContain("'apps/server/public'");
    expect(envTestSrc).toContain("'apps/desktop/runtime'");

    // Verify native-controls-consistency.test.ts scans only apps/web/src (immune to apps/web/dist and apps/server/public)
    const nativeTestSrc = readFileSync(resolve(REPO_ROOT, 'apps/web/src/native-controls-consistency.test.ts'), 'utf8');
    expect(nativeTestSrc).toContain('const sourceDir = dirname(fileURLToPath(import.meta.url))');

    // Simulate pre-build vs post-build directory trees in tmpdir using the exact scanner exclusion contract
    const skipDirs = new Set(['node_modules', 'dist', 'build', '.git', 'release', 'out', 'coverage', '.turbo', '.vite']);
    const skipRelDirs = new Set(['apps/server/public', 'apps/desktop/runtime', 'apps/desktop/.smoke']);
    const exts = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);

    const scan = (root: string) => {
      const out: string[] = [];
      const walk = (dir: string) => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          const rel = relative(root, full).replaceAll('\\', '/');
          if (entry.isDirectory()) {
            if (skipDirs.has(entry.name) || skipRelDirs.has(rel)) continue;
            walk(full);
            continue;
          }
          if (!exts.has(extname(entry.name))) continue;
          out.push(rel);
        }
      };
      for (const top of ['packages', 'apps', 'scripts']) walk(join(root, top));
      return out.sort();
    };

    const tmp = mkdtempSync(join(tmpdir(), 'ad-l0-pre-post-build-'));
    try {
      const write = (rel: string, body: string) => {
        const full = join(tmp, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, body, 'utf8');
      };
      write('packages/shared/src/sample.ts', 'export const ok = true;');
      write('apps/web/src/App.tsx', 'export const App = () => null;');
      write('apps/web/public/sw.js', 'self.version = 1;');
      write('apps/server/src/cli.ts', 'export const cli = true;');

      const preBuildFiles = scan(tmp);

      // Inject simulated build outputs
      write('apps/server/public/index.html', '<html></html>');
      write('apps/server/public/assets/index-abc.js', 'console.log("AGENTDOCK_PHANTOM_VAR");');
      write('apps/server/dist/cli.js', 'console.log("AGENTDOCK_DIST_VAR");');
      write('apps/web/dist/assets/index.js', 'console.log("<select>");');
      write('apps/desktop/runtime/agentdock/dist/cli.js', 'console.log("AGENTDOCK_RUNTIME_VAR");');

      const postBuildFiles = scan(tmp);
      expect(postBuildFiles).toEqual(preBuildFiles);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
