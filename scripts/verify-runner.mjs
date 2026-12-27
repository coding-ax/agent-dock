#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CLI = resolve(REPO_ROOT, 'apps/server/dist/cli.js');
const BUILD_NODE_OPTIONS = '--max-old-space-size=4096';

function usage() {
  return [
    'Usage: node scripts/verify-runner.mjs <profile> [options]',
    '',
    'Profiles:',
    '  fast      Lint + Typecheck + L0 contracts + L1 runtime matrix (~20-40s)',
    '  runtime   L1 runtime matrix + L2-A real stdio ACPX harness',
    '  acpx      L0 ACP deps/API/corpus + build + L0 build audit + L2-A + L3-A + L3-B cleanroom',
    '  sandbox   build + L2-B isolated fullstack sandbox E2E',
    '  ci-fast   Lint + build + Typecheck + L0 + full non-verify Vitest + L1',
    '  release   Full release gate: Lint + build + Typecheck + L0 + full Vitest + L1 + L2-A + L2-B + L3',
    '',
    'Options:',
    '  --report-dir <dir>   Output directory (default: .agentdock/verify-reports/<run-id>)',
    '  --skip-build         Skip build stage if apps/server/dist/cli.js already exists',
    '  --fail-fast          Stop immediately after the first failed stage',
    '  -h, --help           Show this help'
  ].join('\n');
}

function parseCliArgs(argv) {
  let profile = '';
  let reportDir = '';
  let skipBuild = false;
  let failFast = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true, profile: '', reportDir: '', skipBuild: false, failFast: false };
    }
    if (arg === '--skip-build') {
      skipBuild = true;
      continue;
    }
    if (arg === '--fail-fast') {
      failFast = true;
      continue;
    }
    if (arg === '--report-dir' && argv[i + 1]) {
      reportDir = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--report-dir=')) {
      reportDir = arg.slice('--report-dir='.length);
      continue;
    }
    if (arg === '--') continue;
    if (!arg.startsWith('-') && !profile) {
      profile = arg;
    }
  }
  return { help: false, profile, reportDir, skipBuild, failFast };
}

function makeStageDefs() {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return {
    lint: {
      id: 'lint',
      label: 'Lint',
      kind: 'command',
      cmd: pnpmCmd,
      args: ['lint']
    },
    typecheck: {
      id: 'typecheck',
      label: 'Typecheck',
      kind: 'command',
      cmd: pnpmCmd,
      args: ['typecheck']
    },
    build: {
      id: 'build',
      label: 'Build workspace',
      kind: 'build',
      cmd: pnpmCmd,
      args: ['build'],
      env: { NODE_OPTIONS: BUILD_NODE_OPTIONS }
    },
    'l0-contracts': {
      id: 'l0-contracts',
      label: 'L0 Contracts & Build Audit',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l0-contracts/'],
      requireBuild: true
    },
    'l0-contracts-fast': {
      id: 'l0-contracts',
      label: 'L0 Contracts',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l0-contracts/'],
      requireBuild: false
    },
    'l0-acp-deps-api': {
      id: 'l0-acp-deps-api',
      label: 'L0 ACP Deps, API & Wire Corpus',
      kind: 'vitest',
      vitestArgs: [
        'tests/verify/l0-contracts/acp-deps-and-patches.contract.test.ts',
        'tests/verify/l0-contracts/acpx-api-surface.contract.test.ts',
        'tests/verify/l0-contracts/acp-wire-corpus.contract.test.ts'
      ],
      requireBuild: false
    },
    'l0-build-artifacts': {
      id: 'l0-build-artifacts',
      label: 'L0 Build External Audit',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l0-contracts/build-artifacts.contract.test.ts'],
      requireBuild: true
    },
    'unit-and-integration': {
      id: 'unit-and-integration',
      label: 'Repo Unit & Component Vitest',
      kind: 'vitest',
      vitestArgs: [
        '--maxWorkers=4',
        '--exclude', 'tests/verify/**',
        '--exclude', '**/node_modules/**',
        '--exclude', '**/dist/**',
        '--exclude', 'apps/desktop/runtime/**'
      ],
      requireBuild: true
    },
    'l1-runtime-matrix': {
      id: 'l1-runtime-matrix',
      label: 'L1 Runtime Matrix (RT-01~RT-10)',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l1-runtime-matrix/'],
      requireBuild: false
    },
    'l2a-acpx-harness': {
      id: 'l2a-acpx-harness',
      label: 'L2-A Real stdio ACPX Harness',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l2-acpx-harness/'],
      requireBuild: false
    },
    'l2b-sandbox-e2e': {
      id: 'l2b-sandbox-e2e',
      label: 'L2-B Isolated Sandbox Fullstack E2E',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l2-sandbox-e2e/'],
      requireBuild: true
    },
    'l3a-acpx-migration': {
      id: 'l3a-acpx-migration',
      label: 'L3-A Legacy SQLite & acpx Migration',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l3-upgrade-compat/sqlite-and-acpx-migration.test.ts'],
      requireBuild: false
    },
    'l3b-npm-pack-cleanroom': {
      id: 'l3b-npm-pack-cleanroom',
      label: 'L3-B npm pack Cleanroom Smoke',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l3-upgrade-compat/npm-pack-cleanroom.test.ts'],
      requireBuild: true
    },
    'l3-upgrade-compat': {
      id: 'l3-upgrade-compat',
      label: 'L3 Upgrade, Cleanroom & Coexistence',
      kind: 'vitest',
      vitestArgs: ['tests/verify/l3-upgrade-compat/'],
      requireBuild: true
    }
  };
}

const PROFILES = {
  fast: ['lint', 'typecheck', 'l0-contracts-fast', 'l1-runtime-matrix'],
  runtime: ['l1-runtime-matrix', 'l2a-acpx-harness'],
  acpx: ['l0-acp-deps-api', 'build', 'l0-build-artifacts', 'l2a-acpx-harness', 'l3a-acpx-migration', 'l3b-npm-pack-cleanroom'],
  sandbox: ['build', 'l2b-sandbox-e2e'],
  'ci-fast': ['lint', 'build', 'typecheck', 'l0-contracts', 'unit-and-integration', 'l1-runtime-matrix'],
  release: [
    'lint',
    'build',
    'typecheck',
    'l0-contracts',
    'unit-and-integration',
    'l1-runtime-matrix',
    'l2a-acpx-harness',
    'l2b-sandbox-e2e',
    'l3-upgrade-compat'
  ]
};

function readGitSha() {
  const res = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : 'unknown';
}

function readPackageVersions() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages/acp-client/package.json'), 'utf8'));
    return {
      acpxVersion: pkg.dependencies?.acpx ?? 'unknown',
      sdkVersion: pkg.dependencies?.['@agentclientprotocol/sdk'] ?? 'unknown'
    };
  } catch {
    return { acpxVersion: 'unknown', sdkVersion: 'unknown' };
  }
}

function captureProcessSnapshot() {
  if (process.platform === 'win32') return '(process snapshot unavailable on win32)';
  const res = spawnSync('ps', ['aux'], { encoding: 'utf8', timeout: 5_000 });
  if (res.status !== 0) return `(ps failed: ${res.stderr})`;
  const lines = res.stdout.split(/\r?\n/);
  const header = lines[0] ?? '';
  const interesting = lines.slice(1).filter(line => /node|acpx|agent-dock|scripted-acp/i.test(line));
  return [header, ...interesting].join('\n');
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = (seconds % 60).toFixed(1);
  return `${mins}m${rem}s`;
}

function parseVitestJson(jsonPath) {
  if (!existsSync(jsonPath)) {
    return { testCounts: null, failedCases: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const testCounts = {
      files: Number(parsed.testResults?.length ?? 0),
      total: Number(parsed.numTotalTests ?? 0),
      passed: Number(parsed.numPassedTests ?? 0),
      failed: Number(parsed.numFailedTests ?? 0),
      skipped: Number(parsed.numPendingTests ?? 0) + Number(parsed.numTodoTests ?? 0)
    };
    const failedCases = [];
    for (const suite of parsed.testResults ?? []) {
      const file = String(suite.name ?? '').replace(`${REPO_ROOT}/`, '');
      if (suite.status === 'failed' && (!suite.assertionResults || suite.assertionResults.length === 0)) {
        failedCases.push({
          file,
          name: '(suite failed before assertions)',
          message: String(suite.message ?? '').slice(0, 600)
        });
      }
      for (const assertion of suite.assertionResults ?? []) {
        if (assertion.status === 'failed') {
          failedCases.push({
            file,
            name: assertion.fullName || assertion.title || 'unknown',
            message: (assertion.failureMessages ?? []).join('\n').slice(0, 600)
          });
        }
      }
    }
    return { testCounts, failedCases };
  } catch {
    return { testCounts: null, failedCases: [] };
  }
}

function runSubprocess(cmd, args, env) {
  return new Promise(resolveRun => {
    const chunks = [];
    const child = spawn(cmd, args, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk);
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk);
      chunks.push(chunk);
    });
    child.on('error', err => {
      const msg = `\n[verify-runner] spawn error: ${err.message}\n`;
      process.stderr.write(msg);
      chunks.push(Buffer.from(msg));
      resolveRun({ exitCode: 1, output: Buffer.concat(chunks).toString('utf8') });
    });
    child.on('close', (code, signal) => {
      resolveRun({
        exitCode: typeof code === 'number' ? code : 1,
        signal: signal ?? null,
        output: Buffer.concat(chunks).toString('utf8')
      });
    });
  });
}

function buildMarkdownSummary(report) {
  const badge = report.status === 'passed' ? 'PASS' : 'FAIL';
  const lines = [
    `## AgentDock Verification Report — \`${report.profile}\` (${badge})`,
    '',
    `- **Run ID**: \`${report.runId}\` | **Git SHA**: \`${report.gitSha}\` | **Duration**: ${formatDuration(report.durationMs)}`,
    `- **Runtime**: Node \`${report.nodeVersion}\` (${report.platform}) | \`acpx@${report.acpxVersion}\` | \`@agentclientprotocol/sdk@${report.sdkVersion}\``,
    `- **Totals**: ${report.totals.passedStages}/${report.totals.stages} stages passed | ${report.totals.passedTests}/${report.totals.tests} tests passed (${report.totals.failedTests} failed)`,
    '',
    '| Stage | Status | Duration | Tests (Pass / Total) |',
    '| --- | --- | ---: | ---: |'
  ];

  for (const stage of report.stages) {
    const statusText = stage.status === 'passed' ? 'PASS' : stage.status === 'skipped' ? 'SKIP' : 'FAIL';
    const testsCol = stage.testCounts
      ? `${stage.testCounts.passed} / ${stage.testCounts.total}${stage.testCounts.failed ? ` (${stage.testCounts.failed} failed)` : ''}`
      : '—';
    lines.push(`| ${stage.label} (\`${stage.id}\`) | ${statusText} | ${formatDuration(stage.durationMs)} | ${testsCol} |`);
  }

  const allFailures = report.stages.flatMap(stage =>
    stage.failedCases.map(fc => ({ stageId: stage.id, ...fc }))
  );
  if (allFailures.length > 0) {
    lines.push('', '### Failed Cases', '');
    for (const fc of allFailures.slice(0, 30)) {
      lines.push(`- **[\`${fc.stageId}\`]** \`${fc.file}\` › ${fc.name}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help || !cli.profile) {
    process.stdout.write(`${usage()}\n`);
    process.exit(cli.help ? 0 : 1);
  }
  const stageKeys = PROFILES[cli.profile];
  if (!stageKeys) {
    process.stderr.write(`[verify-runner] Unknown profile "${cli.profile}".\n\n${usage()}\n`);
    process.exit(1);
  }

  const startedAt = new Date();
  const runId = `${startedAt.toISOString().replace(/[:.]/g, '-')}-${cli.profile}`;
  const reportDir = cli.reportDir
    ? resolve(REPO_ROOT, cli.reportDir)
    : resolve(REPO_ROOT, '.agentdock/verify-reports', runId);
  const stagesDir = join(reportDir, 'stages');
  const diagnosticsRoot = join(reportDir, 'diagnostics');
  mkdirSync(stagesDir, { recursive: true });

  const defs = makeStageDefs();
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const versions = readPackageVersions();
  const stageResults = [];
  let buildFailed = false;
  let hadFailure = false;

  process.stdout.write(`\n[verify-runner] Starting profile "${cli.profile}" (runId=${runId})\n`);
  process.stdout.write(`[verify-runner] Report dir: ${reportDir}\n\n`);

  for (const key of stageKeys) {
    const def = defs[key];
    if (!def) throw new Error(`Internal error: missing stage definition for "${key}"`);

    if (def.kind === 'build' && cli.skipBuild && existsSync(DIST_CLI)) {
      process.stdout.write(`[verify-runner] Skipping stage "${def.id}" (--skip-build & dist/cli.js present)\n`);
      stageResults.push({
        id: def.id,
        label: def.label,
        status: 'skipped',
        durationMs: 0,
        exitCode: 0,
        testCounts: null,
        failedCases: [],
        diagnosticsDir: null
      });
      continue;
    }

    if ((buildFailed && def.requireBuild) || (cli.failFast && hadFailure)) {
      stageResults.push({
        id: def.id,
        label: def.label,
        status: 'skipped',
        durationMs: 0,
        exitCode: 0,
        testCounts: null,
        failedCases: [],
        diagnosticsDir: null
      });
      continue;
    }

    process.stdout.write(`\n==================== [${def.id}] ${def.label} ====================\n`);
    const stageStart = Date.now();
    const stageDiagScratch = join(stagesDir, `${def.id}.diag`);
    mkdirSync(stageDiagScratch, { recursive: true });

    const stageEnv = {
      ...process.env,
      ...(def.env ?? {}),
      ...(def.requireBuild ? { VERIFY_REQUIRE_BUILD_ARTIFACTS: '1' } : {}),
      VERIFY_DIAG_DIR: stageDiagScratch
    };

    let cmd = def.cmd;
    let args = def.args;
    const vitestJsonPath = join(stagesDir, `${def.id}.vitest.json`);
    if (def.kind === 'vitest') {
      cmd = pnpmCmd;
      args = [
        'exec', 'vitest', 'run',
        ...def.vitestArgs,
        '--reporter=default',
        '--reporter=json',
        `--outputFile=${vitestJsonPath}`
      ];
    }

    const res = await runSubprocess(cmd, args, stageEnv);
    const durationMs = Date.now() - stageStart;
    const { testCounts, failedCases } = def.kind === 'vitest'
      ? parseVitestJson(vitestJsonPath)
      : { testCounts: null, failedCases: [] };
    const passed = res.exitCode === 0 && (testCounts ? testCounts.failed === 0 : true);

    let diagnosticsDir = null;
    if (!passed) {
      hadFailure = true;
      if (def.kind === 'build') buildFailed = true;
      diagnosticsDir = join(diagnosticsRoot, def.id);
      mkdirSync(diagnosticsDir, { recursive: true });
      writeFileSync(join(diagnosticsDir, 'stage-output.log'), res.output, 'utf8');
      writeFileSync(join(diagnosticsDir, 'process-snapshot.txt'), captureProcessSnapshot(), 'utf8');
      if (existsSync(vitestJsonPath)) {
        cpSync(vitestJsonPath, join(diagnosticsDir, 'vitest-results.json'));
      }
      if (existsSync(stageDiagScratch) && readdirSync(stageDiagScratch).length > 0) {
        cpSync(stageDiagScratch, join(diagnosticsDir, 'artifacts'), { recursive: true });
      }
    }

    stageResults.push({
      id: def.id,
      label: def.label,
      status: passed ? 'passed' : 'failed',
      durationMs,
      exitCode: res.exitCode,
      testCounts,
      failedCases,
      diagnosticsDir
    });
  }

  const finishedAt = new Date();
  const totals = {
    stages: stageResults.length,
    passedStages: stageResults.filter(s => s.status === 'passed').length,
    failedStages: stageResults.filter(s => s.status === 'failed').length,
    skippedStages: stageResults.filter(s => s.status === 'skipped').length,
    tests: stageResults.reduce((acc, s) => acc + (s.testCounts?.total ?? 0), 0),
    passedTests: stageResults.reduce((acc, s) => acc + (s.testCounts?.passed ?? 0), 0),
    failedTests: stageResults.reduce((acc, s) => acc + (s.testCounts?.failed ?? 0), 0)
  };

  const report = {
    runId,
    profile: cli.profile,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status: totals.failedStages === 0 ? 'passed' : 'failed',
    gitSha: readGitSha(),
    acpxVersion: versions.acpxVersion,
    sdkVersion: versions.sdkVersion,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    reportDir,
    totals,
    stages: stageResults
  };

  const reportJsonPath = join(reportDir, 'verify-report.json');
  const summaryMdPath = join(reportDir, 'summary.md');
  const summaryMd = buildMarkdownSummary(report);

  writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(summaryMdPath, summaryMd, 'utf8');

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${summaryMd}\n`, 'utf8');
    } catch { /* ignore summary write failures */ }
  }

  process.stdout.write(`\n${summaryMd}\n`);
  process.stdout.write(`[verify-runner] Report written to ${reportJsonPath}\n`);
  process.exit(report.status === 'passed' ? 0 : 1);
}

main().catch(err => {
  process.stderr.write(`[verify-runner] Fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
