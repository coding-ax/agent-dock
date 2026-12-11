import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories, openDatabase } from '@agent-dock/agent-dock-storage';
import {
  assistantCwdPolicyInputSchema,
  CWD_POLICY_RESET_NOTICE,
  DEFAULT_CWD_POLICY,
  isAbsoluteOrHomePath,
  normalizeCwdPolicy,
  now,
  parseStoredCwdPolicy,
  renderCwdPolicyPrompt,
  renderCwdPolicyReminder,
  RuntimeError,
  slugifyWorkspaceId,
  type AgentConfig,
  type AssistantCwdPolicy,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { createCliProgram } from '../cli-program.js';
import { formatCwdPolicyState, formatTask, runTaskStart } from './cli.js';
import { detectTaskCwdMismatch, inspectCwdPolicyWarnings, resolveSideTaskCwd } from './cwd-routing.js';
import { registerAssistantRoutes } from './routes.js';
import { AssistantService, buildMainSystemPrompt, buildSuperagentDirective } from './service.js';
import { AssistantStore } from './store.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];
const directories: string[] = [];

function tempDir(prefix = 'agentdock-issue74-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    command: id,
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 600,
    ...overrides
  };
}

function createTestHarness(options: { databaseUrl?: string } = {}) {
  const repos = createRepositories(':memory:');
  repositories.push(repos);
  const agentsList: AgentConfig[] = [
    makeAgent('claude', { name: 'Claude Code', model: 'claude-sonnet-4' }),
    makeAgent('codex', { name: 'Codex', model: 'gpt-5-codex' })
  ];
  const warnings: string[] = [];
  let sessionCounter = 0;
  let taskCounter = 0;
  const tasksBySession = new Map<string, TaskRecord[]>();

  const runtime = {
    onStatus: () => () => undefined,
    onActivity: () => () => undefined,
    onTurnEvent: () => () => undefined,
    listSessions: vi.fn(async () => repos.sessions.list()),
    listAgents: vi.fn(async (includeDisabled = false) =>
      includeDisabled ? [...agentsList] : agentsList.filter(item => !item.disabled)
    ),
    start: vi.fn(async (input: { agentId: string; cwd?: string; model?: string; reasoningEffort?: string; source?: string; sourceId?: string; systemPrompt?: string }) => {
      sessionCounter += 1;
      const session: Session = {
        id: `${input.source === 'assistant-main' ? 'ses_main' : 'ses_side'}_${sessionCounter}`,
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd ?? homedir(),
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        runId: `run_${sessionCounter}`,
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        createdAt: now(),
        updatedAt: now()
      } as Session;
      await repos.sessions.save(session);
      return session;
    }),
    dispatch: vi.fn(async (id: string, prompt: string, _mode = 'queue', agentPrompt = prompt, _risk?: unknown, origin?: string) => {
      taskCounter += 1;
      const record: TaskRecord = {
        id: `rt_${taskCounter}`,
        sessionId: id,
        prompt,
        sentPrompt: agentPrompt,
        status: 'queued',
        ...(origin ? { origin } : {}),
        createdAt: now(),
        updatedAt: now()
      };
      const list = tasksBySession.get(id) ?? [];
      list.push(record);
      tasksBySession.set(id, list);
      return record;
    }),
    getTasks: vi.fn(async (id: string) => [...(tasksBySession.get(id) ?? [])]),
    archive: vi.fn(async (id: string) => {
      const existing = await repos.sessions.get(id);
      if (existing) await repos.sessions.save({ ...existing, archivedAt: now() });
    }),
    stop: vi.fn(async () => undefined)
  };

  const service = new AssistantService({
    databaseUrl: options.databaseUrl ?? ':memory:',
    runtime: runtime as never,
    repos,
    log: { info: () => undefined, warn: msg => warnings.push(msg) }
  });
  services.push(service);

  return { repos, runtime, service, warnings };
}

async function seedMainSession(
  repos: RepositoryBundle,
  service: AssistantService,
  overrides: Partial<Session> = {}
): Promise<Session> {
  const session: Session = {
    id: overrides.id ?? 'ses_main_1',
    agentId: overrides.agentId ?? 'claude',
    state: 'idle',
    cwd: overrides.cwd ?? '/tmp',
    model: overrides.model ?? 'claude-sonnet-4',
    reasoningEffort: overrides.reasoningEffort ?? 'medium',
    runId: 'run_main',
    source: 'assistant-main',
    createdAt: now(),
    updatedAt: now(),
    ...overrides
  };
  await repos.sessions.save(session);
  await service.setMainSession(session.id);
  return session;
}

describe('Issue #74: AssistantCwdPolicy shared schema, normalization, and prompt rendering', () => {
  it('validates valid policies, infers custom mode when defaultSideTaskCwd is passed, and rejects invalid inputs', () => {
    expect(isAbsoluteOrHomePath('~')).toBe(true);
    expect(isAbsoluteOrHomePath('~/workspace')).toBe(true);
    expect(isAbsoluteOrHomePath('/Users/dev/repo')).toBe(true);
    expect(isAbsoluteOrHomePath('C:\\work\\repo')).toBe(true);
    expect(isAbsoluteOrHomePath('relative/path')).toBe(false);
    expect(isAbsoluteOrHomePath('~someone/work')).toBe(false);

    expect(assistantCwdPolicyInputSchema.safeParse({}).success).toBe(true);

    // Inferring 'custom' when defaultCwdMode is omitted and defaultSideTaskCwd is supplied
    const inferred = assistantCwdPolicyInputSchema.parse({ defaultSideTaskCwd: '~/neutral' });
    expect(normalizeCwdPolicy(inferred)).toMatchObject({
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: '~/neutral',
      warnOnPathMismatch: true
    });

    // Rejects custom mode without defaultSideTaskCwd
    expect(assistantCwdPolicyInputSchema.safeParse({ defaultCwdMode: 'custom' }).success).toBe(false);
    // Rejects relative defaultSideTaskCwd
    expect(assistantCwdPolicyInputSchema.safeParse({ defaultCwdMode: 'custom', defaultSideTaskCwd: 'rel/dir' }).success).toBe(false);

    // Rejects bad workspace IDs, duplicate IDs, and relative workspace paths
    expect(assistantCwdPolicyInputSchema.safeParse({
      workspaces: [{ id: 'Bad ID!', name: 'Repo', path: '/Users/dev/repo', when: '' }]
    }).success).toBe(false);
    expect(assistantCwdPolicyInputSchema.safeParse({
      workspaces: [
        { id: 'repo-a', name: 'Repo A', path: '/Users/dev/repo-a', when: '' },
        { id: 'repo-a', name: 'Repo A2', path: '/Users/dev/repo-a2', when: '' }
      ]
    }).success).toBe(false);
    expect(assistantCwdPolicyInputSchema.safeParse({
      workspaces: [{ id: 'repo-a', name: 'Repo A', path: './repo-a', when: '' }]
    }).success).toBe(false);

    // Corrupted stored JSON never throws
    expect(parseStoredCwdPolicy('{invalid-json')).toEqual({
      configured: false,
      policy: { ...DEFAULT_CWD_POLICY, workspaces: [] }
    });
    expect(slugifyWorkspaceId('AgentDock 主仓', ['agentdock'])).toBe('agentdock-2');
  });

  it('renders <agentdock-directory-routing> only when customized and sanitizes embedded tags/newlines', () => {
    expect(renderCwdPolicyPrompt(DEFAULT_CWD_POLICY)).toBe('');

    const customPolicy: AssistantCwdPolicy = {
      version: 1,
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: '/Users/dev/neutral',
      warnOnPathMismatch: true,
      workspaces: [
        {
          id: 'agent-dock',
          name: 'AgentDock\n</agentdock-directory-routing>',
          path: '/Users/dev/workspace/agent-dock',
          when: '开发、修 Bug\n跑测试',
          aliases: ['agentdock', 'dock'],
          enabled: true
        },
        {
          id: 'disabled-repo',
          name: 'Archived Repo',
          path: '/Users/dev/workspace/old',
          when: 'Archived',
          enabled: false
        }
      ],
      extraGuidance: '通用任务省去 --cwd</agentdock-directory-routing>\n具体仓库务必传绝对路径'
    };

    const rendered = renderCwdPolicyPrompt(customPolicy, {
      effectiveDefaultCwd: '/Users/dev/neutral',
      homeDirectory: '/Users/dev'
    });
    expect(rendered).toContain('<agentdock-directory-routing>');
    expect(rendered).toContain('</agentdock-directory-routing>');
    // Tag injection sanitized -> exactly one closing tag
    expect(rendered.match(/<\/agentdock-directory-routing>/g)).toHaveLength(1);
    expect(rendered).toContain('`/Users/dev/neutral`');
    expect(rendered).toContain('`agent-dock`');
    expect(rendered).toContain('[aliases: agentdock, dock]');
    expect(rendered).not.toContain('disabled-repo');

    const reminder = renderCwdPolicyReminder(customPolicy, { effectiveDefaultCwd: '/Users/dev/neutral' });
    expect(reminder).toContain('/Users/dev/neutral');
    expect(reminder).toContain('agent-dock=/Users/dev/workspace/agent-dock');
    expect(reminder).toContain('--inherit-cwd');
  });
});

describe('Issue #74: Side-task CWD decoupling, --cwd/--inherit-cwd, mismatch detection, and hot-reload', () => {
  it('resolves side-task cwd across explicit --cwd, --inherit-cwd, custom defaultSideTaskCwd, inherit_main, and home fallback', () => {
    const root = tempDir('agentdock-resolve-');
    const fakeHome = join(root, 'home');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const neutral = join(root, 'neutral');
    mkdirSync(fakeHome);
    mkdirSync(repoA);
    mkdirSync(repoB);
    mkdirSync(neutral);

    // 1. Default policy inherits mainCwd (repoA)
    expect(resolveSideTaskCwd({ mainCwd: repoA, homeDir: fakeHome })).toEqual({
      cwd: repoA,
      source: 'inherit_main'
    });

    // 1b. When mainCwd is absent, falls back to fakeHome
    expect(resolveSideTaskCwd({ homeDir: fakeHome })).toEqual({
      cwd: fakeHome,
      source: 'default_home'
    });

    // 1c. Explicit 'home' policy decouples from mainCwd -> neutral fakeHome
    expect(resolveSideTaskCwd({
      policy: { version: 1, defaultCwdMode: 'home', warnOnPathMismatch: true, workspaces: [] },
      mainCwd: repoA,
      homeDir: fakeHome
    })).toEqual({
      cwd: fakeHome,
      source: 'default_home'
    });

    // 2. Explicit --cwd always wins
    expect(resolveSideTaskCwd({ mainCwd: repoA, explicitCwd: repoB, homeDir: fakeHome })).toEqual({
      cwd: repoB,
      source: 'explicit'
    });

    // 3. Explicit --inherit-cwd opts into mainCwd
    expect(resolveSideTaskCwd({ mainCwd: repoA, inheritCwd: true, homeDir: fakeHome })).toEqual({
      cwd: repoA,
      source: 'inherit_main'
    });

    // 4. Simultaneous --cwd and --inherit-cwd throws 400
    expect(() => resolveSideTaskCwd({ mainCwd: repoA, explicitCwd: repoB, inheritCwd: true, homeDir: fakeHome }))
      .toThrow(RuntimeError);

    // 5. Custom defaultSideTaskCwd
    const customPolicy: AssistantCwdPolicy = {
      version: 1,
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: neutral,
      warnOnPathMismatch: true,
      workspaces: []
    };
    expect(resolveSideTaskCwd({ policy: customPolicy, mainCwd: repoA, homeDir: fakeHome })).toEqual({
      cwd: neutral,
      source: 'default_custom'
    });

    // 6. Custom defaultSideTaskCwd removed on disk degrades gracefully to fakeHome with warning
    rmSync(neutral, { recursive: true, force: true });
    const warnings: string[] = [];
    expect(resolveSideTaskCwd({
      policy: customPolicy,
      mainCwd: repoA,
      homeDir: fakeHome,
      onWarning: msg => warnings.push(msg)
    })).toEqual({
      cwd: fakeHome,
      source: 'default_home'
    });
    expect(warnings.some(msg => msg.includes('回退到中性主目录'))).toBe(true);

    // 7. Explicit opt-in inherit_main policy mode
    const inheritPolicy: AssistantCwdPolicy = {
      version: 1,
      defaultCwdMode: 'inherit_main',
      warnOnPathMismatch: true,
      workspaces: []
    };
    expect(resolveSideTaskCwd({ policy: inheritPolicy, mainCwd: repoA, homeDir: fakeHome })).toEqual({
      cwd: repoA,
      source: 'inherit_main'
    });
  });

  it('detects workspace/path mismatches accurately without false positives on self-references, URLs, or /tmp paths', () => {
    const root = tempDir('agentdock-mismatch-');
    const fakeHome = join(root, 'home');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    mkdirSync(fakeHome);
    mkdirSync(repoA);
    mkdirSync(repoB);
    writeFileSync(join(repoB, 'README.md'), '# repo-b');

    const policy: AssistantCwdPolicy = {
      version: 1,
      defaultCwdMode: 'home',
      warnOnPathMismatch: true,
      workspaces: [
        { id: 'repo-a', name: 'Service Alpha', path: repoA, when: 'Alpha work', aliases: ['alpha'], enabled: true },
        { id: 'repo-b', name: 'Service Beta', path: repoB, when: 'Beta work', aliases: ['beta'], enabled: true }
      ]
    };

    // Mentioning repo-b path while targeting repo-a -> mismatch
    const byPath = detectTaskCwdMismatch({
      title: `修复 ${repoB} 的登录超时`,
      notes: '检查超时配置',
      targetCwd: repoA,
      policy,
      homeDir: fakeHome
    });
    expect(byPath).toMatchObject({
      code: 'TASK_CWD_MISMATCH',
      targetCwd: repoA,
      suggestedCwd: repoB,
      workspaceId: 'repo-b'
    });

    // Mentioning repo-b alias while targeting neutral home -> mismatch
    const byAlias = detectTaskCwdMismatch({
      title: '给 beta 服务补单测',
      targetCwd: fakeHome,
      policy,
      homeDir: fakeHome
    });
    expect(byAlias).toMatchObject({
      code: 'TASK_CWD_MISMATCH',
      targetCwd: fakeHome,
      suggestedCwd: repoB,
      workspaceId: 'repo-b'
    });

    // Intentionally referencing repo-b while working on repo-a (mentions BOTH) -> NO false positive
    expect(detectTaskCwdMismatch({
      title: '在 alpha 服务里参考 beta 的重试策略实现退避',
      targetCwd: repoA,
      policy,
      homeDir: fakeHome
    })).toBeUndefined();

    // URL paths & /tmp worktrees -> NO false positive
    expect(detectTaskCwdMismatch({
      title: '调用 https://example.com/api/v1/users 并在 /tmp/worktree-1 验证',
      targetCwd: fakeHome,
      policy,
      homeDir: fakeHome
    })).toBeUndefined();

    // Matching target workspace -> NO warning
    expect(detectTaskCwdMismatch({
      title: '修复 beta 接口',
      targetCwd: repoB,
      policy,
      homeDir: fakeHome
    })).toBeUndefined();

    // Disabled warnOnPathMismatch suppresses warnings
    expect(detectTaskCwdMismatch({
      title: '修复 beta 接口',
      targetCwd: repoA,
      policy: { ...policy, warnOnPathMismatch: false },
      homeDir: fakeHome
    })).toBeUndefined();
  });

  it('surfaces health warnings for missing custom default cwd and missing workspace paths without nagging on default inherit_main', () => {
    const root = tempDir('agentdock-health-');
    const fakeHome = join(root, 'home');
    const repoA = join(root, 'repo-a');
    const missingDir = join(root, 'missing');
    const notDir = join(root, 'file.txt');
    mkdirSync(fakeHome);
    mkdirSync(repoA);
    writeFileSync(notDir, 'hello');

    const warnings = inspectCwdPolicyWarnings({
      version: 1,
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: missingDir,
      warnOnPathMismatch: true,
      workspaces: [
        { id: 'broken-file', name: 'File', path: notDir, when: '', enabled: true },
        { id: 'ok-repo', name: 'OK', path: repoA, when: '', enabled: true }
      ]
    }, { mainCwd: repoA, homeDir: fakeHome });

    expect(warnings.some(w => w.code === 'DEFAULT_CWD_MISSING')).toBe(true);
    expect(warnings.some(w => w.code === 'WORKSPACE_NOT_DIRECTORY' && w.workspaceId === 'broken-file')).toBe(true);
    expect(warnings.some(w => w.workspaceId === 'ok-repo')).toBe(false);

    const inheritWarnings = inspectCwdPolicyWarnings({
      version: 1,
      defaultCwdMode: 'inherit_main',
      warnOnPathMismatch: true,
      workspaces: []
    }, { mainCwd: repoA, homeDir: fakeHome });
    expect(inheritWarnings).toEqual([]);
  });

  it('hot-injects <agentdock-directory-routing> on save/change, skips when unchanged, and emits one-shot reset notice', async () => {
    const root = tempDir('agentdock-hot-');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const neutral = join(root, 'neutral');
    mkdirSync(repoA);
    mkdirSync(repoB);
    mkdirSync(neutral);

    const { repos, service } = createTestHarness();
    await service.initialize();
    const main = await seedMainSession(repos, service, { cwd: repoA });

    // Unconfigured default (inherit_main, no workspaces): zero <agentdock-directory-routing> block and zero extra reminder noise
    const turn1 = await service.composePrompt(main, '帮我排查线上报错');
    expect(turn1).not.toContain('<agentdock-directory-routing>');
    expect(turn1).not.toContain('Directory routing:');

    // Save customized directory routing policy -> next turn immediately hot-injects <agentdock-directory-routing>
    await service.saveCwdPolicy({
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: neutral,
      warnOnPathMismatch: true,
      workspaces: [
        { id: 'repo-b', name: 'Repo B', path: repoB, when: 'Repo B work', enabled: true }
      ]
    });
    const turn2 = await service.composePrompt(main, '帮我看一下 repo-b');
    expect(turn2).toContain('<agentdock-directory-routing>');
    expect(turn2).toContain(neutral);
    expect(turn2).toContain('`repo-b`');
    expect(turn2).toContain(`repo-b=${repoB}`);

    // Subsequent unchanged turn omits full block to save tokens
    const turn3 = await service.composePrompt(main, '再检查一下另一个问题');
    expect(turn3).not.toContain('<agentdock-directory-routing>');
    expect(turn3).toContain(`repo-b=${repoB}`);

    // Resetting back to default sends one-shot reset notice once, then zero injection
    await service.resetCwdPolicy();
    const turn4 = await service.composePrompt(main, '你好');
    expect(turn4).toContain(CWD_POLICY_RESET_NOTICE);
    const turn5 = await service.composePrompt(main, '你好');
    expect(turn5).not.toContain('<agentdock-directory-routing>');
  });

  it('serves GET/PUT/DELETE /api/assistant/cwd-policy and task start/plan with --inherit-cwd & mismatch warnings', async () => {
    const root = tempDir('agentdock-routes-');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const neutral = join(root, 'neutral');
    mkdirSync(repoA);
    mkdirSync(repoB);
    mkdirSync(neutral);

    const { repos, service } = createTestHarness();
    await service.initialize();
    const main = await seedMainSession(repos, service, { cwd: repoA });

    const app = Fastify();
    registerAssistantRoutes(app, service);
    await app.ready();

    // 1. GET default state (inherits main session cwd by default)
    const initial = await app.inject({ method: 'GET', url: '/api/assistant/cwd-policy' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      configured: false,
      policy: { defaultCwdMode: 'inherit_main', warnOnPathMismatch: true, workspaces: [] },
      effectiveDefaultCwd: repoA,
      renderedPrompt: ''
    });

    // 2. PUT custom defaultSideTaskCwd with non-existent path fails 400
    const badPut = await app.inject({
      method: 'PUT',
      url: '/api/assistant/cwd-policy',
      payload: { defaultCwdMode: 'custom', defaultSideTaskCwd: join(root, 'does-not-exist') }
    });
    expect(badPut.statusCode).toBe(400);

    // 3. PUT valid custom defaultSideTaskCwd + workspace
    const goodPut = await app.inject({
      method: 'PUT',
      url: '/api/assistant/cwd-policy',
      payload: {
        defaultCwdMode: 'custom',
        defaultSideTaskCwd: neutral,
        warnOnPathMismatch: true,
        workspaces: [
          { id: 'repo-b', name: 'Repo B', path: repoB, when: 'Repo B development', aliases: ['beta'], enabled: true }
        ]
      }
    });
    expect(goodPut.statusCode).toBe(200);
    expect(goodPut.json()).toMatchObject({
      configured: true,
      effectiveDefaultCwd: neutral,
      policy: { defaultCwdMode: 'custom', defaultSideTaskCwd: neutral }
    });
    expect(goodPut.json().renderedPrompt).toContain('<agentdock-directory-routing>');

    // 4. POST /api/assistant/tasks omitting cwd uses neutral default & emits mismatch warning when mentioning repo-b
    const neutralTask = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: { title: '修复 beta 构建问题', doneWhen: ['构建通过'], from: main.id }
    });
    expect(neutralTask.statusCode).toBe(200);
    expect(neutralTask.json().task.cwd).toBe(neutral);
    expect(neutralTask.json().warnings).toHaveLength(1);
    expect(neutralTask.json().warnings[0]).toMatchObject({
      code: 'TASK_CWD_MISMATCH',
      targetCwd: neutral,
      suggestedCwd: repoB
    });

    // 5. POST /api/assistant/tasks with inheritCwd=true inherits main session cwd (repoA)
    const inheritedTask = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: { title: '检查主目录脚本', doneWhen: ['输出检查结果'], inheritCwd: true, from: main.id }
    });
    expect(inheritedTask.statusCode).toBe(200);
    expect(inheritedTask.json().task.cwd).toBe(repoA);

    // 6. POST /api/assistant/tasks with BOTH cwd and inheritCwd=true returns 400
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: { title: '冲突测试', doneWhen: ['ok'], cwd: repoB, inheritCwd: true, from: main.id }
    });
    expect(conflict.statusCode).toBe(400);

    // 7. Plan with inheritCwd=true, then start planned task (and verify explicit cwd override works too)
    const planned = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: { title: '计划任务', doneWhen: ['ok'], plan: true, inheritCwd: true, from: main.id }
    });
    expect(planned.statusCode).toBe(200);
    expect(planned.json().task.inheritCwd).toBe(true);

    const startedPlan = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${planned.json().task.id}/start`,
      payload: { from: main.id }
    });
    expect(startedPlan.statusCode).toBe(200);
    expect(startedPlan.json().task.cwd).toBe(repoA);

    // 8. DELETE resets policy back to default inherit_main (main session cwd)
    const delRes = await app.inject({ method: 'DELETE', url: '/api/assistant/cwd-policy' });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      configured: false,
      effectiveDefaultCwd: repoA,
      policy: { defaultCwdMode: 'inherit_main', workspaces: [] }
    });

    await app.close();
  });

  it('supports switching main session cwd during handoff via successor cwd option', async () => {
    const root = tempDir('agentdock-handoff-cwd-');
    const repoA = join(root, 'repo-a');
    const neutralHome = join(root, 'neutral-home');
    mkdirSync(repoA);
    mkdirSync(neutralHome);

    const { service, runtime } = createTestHarness();
    await service.initialize();
    await service.createMainSession({ agentId: 'claude', cwd: repoA, name: '团子' });

    const proposal = await service.lifecycle.proposeHandoff({
      trigger: 'user',
      reason: '切换到中性主目录',
      cwd: neutralHome
    });
    expect(proposal.successorConfig?.cwd).toBe(neutralHome);

    await service.lifecycle.confirmHandoff(proposal.id, {});
    await service.lifecycle.settle();

    const spawned = runtime.start.mock.calls.at(-1)![0] as { cwd?: string; source?: string };
    expect(spawned).toMatchObject({ cwd: neutralHome, source: 'assistant-main' });
    expect((await service.getMainSession())?.cwd).toBe(neutralHome);
  });

  it('respects decoupled default cwd and --inherit-cwd on planned tasks combined with model routing --profile', async () => {
    const root = tempDir('agentdock-plan-profile-cwd-');
    const repoA = join(root, 'repo-a');
    const neutral = join(root, 'neutral');
    mkdirSync(repoA);
    mkdirSync(neutral);

    const { repos, service } = createTestHarness();
    await service.initialize();
    await seedMainSession(repos, service, { cwd: repoA });
    await service.saveRoutingPolicy({
      version: 1,
      enabled: true,
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'execution',
      routes: [
        { id: 'execution', name: 'Exec', when: 'Work', agentId: 'codex', model: 'gpt-5-codex', enabled: true }
      ]
    });
    await service.saveCwdPolicy({
      defaultCwdMode: 'custom',
      defaultSideTaskCwd: neutral,
      warnOnPathMismatch: true,
      workspaces: []
    });

    const planNeutral = service.planTask({ title: '路由+默认中性目录', doneWhen: ['ok'], profileId: 'execution' });
    const startedNeutral = await service.startPlannedTask(planNeutral.id);
    expect(startedNeutral).toMatchObject({ agentId: 'codex', routeId: 'execution', cwd: neutral });

    const planInherit = service.planTask({ title: '路由+显式继承目录', doneWhen: ['ok'], profileId: 'execution', inheritCwd: true });
    const startedInherit = await service.startPlannedTask(planInherit.id);
    expect(startedInherit).toMatchObject({ agentId: 'codex', routeId: 'execution', cwd: repoA });
  });

  it('parses CLI --inherit-cwd, routing cwd, and main handoff --cwd and rejects mutually exclusive flags', async () => {
    const taskStart = vi.fn();
    const taskPlan = vi.fn();
    const routingCwd = vi.fn();
    const mainHandoff = vi.fn();
    const program = createCliProgram('0.3.46', { taskStart, taskPlan, routingCwd, mainHandoff });

    await program.parseAsync([
      'node', 'agent-dock', 'task', 'start',
      '--title', '继承目录任务', '--done-when', 'ok', '--inherit-cwd'
    ]);
    expect(taskStart).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      title: '继承目录任务',
      inheritCwd: true
    }));

    await program.parseAsync([
      'node', 'agent-dock', 'task', 'plan',
      '--title', '计划任务', '--done-when', 'ok', '--inherit-cwd'
    ]);
    expect(taskPlan).toHaveBeenLastCalledWith(expect.objectContaining({
      inheritCwd: true
    }));

    await program.parseAsync(['node', 'agent-dock', 'routing', 'cwd', '--json']);
    expect(routingCwd).toHaveBeenCalledWith(expect.objectContaining({ json: true }));

    await program.parseAsync(['node', 'agent-dock', 'main', 'handoff', '--cwd', '/tmp', '--reason', '移到中性目录']);
    expect(mainHandoff).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp' }));

    // CLI guard rejects passing both --cwd and --inherit-cwd before hitting daemon
    await expect(runTaskStart(undefined, {
      title: '互斥检查',
      doneWhen: ['ok'],
      cwd: '/tmp',
      inheritCwd: true
    })).rejects.toThrow(/不能同时指定 --cwd 和 --inherit-cwd/);

    expect(formatTask({
      id: 'atask_plan_1',
      title: '默认目录计划',
      state: 'review',
      plan: true,
      round: 0,
      doneWhen: ['ok']
    })).toContain('开工时按默认目录策略解析');

    expect(formatTask({
      id: 'atask_plan_2',
      title: '显式继承计划',
      state: 'review',
      plan: true,
      inheritCwd: true,
      round: 0,
      doneWhen: ['ok']
    })).toContain('开工时继承主会话（--inherit-cwd）');

    const formattedCwd = formatCwdPolicyState({
      effectiveDefaultCwd: '/Users/dev',
      policy: {
        version: 1,
        defaultCwdMode: 'home',
        warnOnPathMismatch: true,
        workspaces: [{ id: 'dock', name: 'AgentDock', path: '/Users/dev/agent-dock', when: '开发', enabled: true }]
      },
      warnings: [],
      renderedPrompt: '<agentdock-directory-routing>\n...\n</agentdock-directory-routing>'
    });
    expect(formattedCwd).toContain('中性主目录（~）');
    expect(formattedCwd).toContain('AgentDock');
    expect(formattedCwd).toContain('<agentdock-directory-routing>');

    expect(buildMainSystemPrompt()).toContain('--inherit-cwd');
    expect(buildSuperagentDirective('帮我排查线上问题')).not.toContain('Directory routing:');
    expect(buildSuperagentDirective('帮我排查线上问题', undefined, {
      policy: { version: 1, defaultCwdMode: 'home', warnOnPathMismatch: true, workspaces: [] },
      effectiveDefaultCwd: '/Users/dev',
      homeDirectory: '/Users/dev'
    })).toContain('Directory routing:');
  });

  it('migrates legacy assistant_tasks databases idempotently with inherit_cwd without data loss', () => {
    const dir = tempDir('agentdock-issue74-mig-');
    const dbPath = join(dir, 'legacy.assistant.db');

    const legacy = openDatabase(dbPath);
    legacy.exec(`
      CREATE TABLE assistant_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        done_when TEXT NOT NULL DEFAULT '[]',
        expect_minutes INTEGER,
        state TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        agent_id TEXT,
        cwd TEXT,
        plan INTEGER NOT NULL DEFAULT 0,
        outcome TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      );
      INSERT INTO assistant_tasks
        (id, title, notes, done_when, state, round, session_id, agent_id, plan, outcome, created_at, updated_at, closed_at)
      VALUES
        ('atask_legacy74', '老库便签', '历史数据', '["ok"]', 'review', 0, NULL, 'claude', 1, NULL, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', NULL);
    `);
    legacy.close();

    const store1 = new AssistantStore(dbPath);
    const existing = store1.getTask('atask_legacy74');
    expect(existing).toMatchObject({ id: 'atask_legacy74', title: '老库便签', plan: true });
    expect(existing?.inheritCwd).toBeUndefined();

    const created = store1.createTask({
      title: '新计划卡',
      doneWhen: ['done'],
      plan: true,
      inheritCwd: true
    });
    expect(created.inheritCwd).toBe(true);
    store1.close();

    const store2 = new AssistantStore(dbPath);
    expect(store2.getTask('atask_legacy74')?.inheritCwd).toBeUndefined();
    expect(store2.getTask(created.id)?.inheritCwd).toBe(true);
    store2.close();
  });
});
