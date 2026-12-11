import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories, openDatabase } from '@agent-dock/agent-dock-storage';
import {
  assistantRoutingPolicyInputSchema,
  buildRoutingPolicyPreset,
  DEFAULT_ROUTING_POLICY,
  now,
  parseStoredRoutingPolicy,
  renderRoutingPolicyPrompt,
  renderRoutingPolicyReminder,
  ROUTING_POLICY_DISABLED_NOTICE,
  RuntimeError,
  slugifyRouteId,
  type AgentConfig,
  type AssistantRoutingPolicy,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { resetAgentModelsProbeStateForTests, seedAgentModelsCache, type AgentModelsResult } from '../agent-models.js';
import { createCliProgram } from '../cli-program.js';
import { formatRoutingPolicyState, formatTask } from './cli.js';
import { registerAssistantRoutes } from './routes.js';
import { AssistantService, buildSuperagentDirective } from './service.js';
import { AssistantStore } from './store.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];
const directories: string[] = [];

function tempDir(prefix = 'agentdock-issue69-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetAgentModelsProbeStateForTests();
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

function createTestHarness(options: {
  databaseUrl?: string;
  agents?: AgentConfig[];
  cachedModels?: Record<string, AgentModelsResult | undefined>;
  repos?: RepositoryBundle;
} = {}) {
  const repos = options.repos ?? createRepositories(':memory:');
  if (!options.repos) repositories.push(repos);
  let agentsList: AgentConfig[] = options.agents ?? [
    makeAgent('claude', { name: 'Claude Code', model: 'claude-sonnet-4' }),
    makeAgent('codex', { name: 'Codex', model: 'gpt-5-codex' }),
    makeAgent('gemini', { name: 'Gemini', model: 'gemini-2.5-flash' })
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
        cwd: input.cwd ?? '/tmp',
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
    stop: vi.fn(async () => undefined)
  };

  const service = new AssistantService({
    databaseUrl: options.databaseUrl ?? ':memory:',
    runtime: runtime as never,
    repos,
    log: { info: () => undefined, warn: msg => warnings.push(msg) },
    ...(options.cachedModels
      ? { getCachedAgentModels: (agent: AgentConfig) => options.cachedModels?.[agent.id] }
      : {})
  });
  services.push(service);

  return {
    repos,
    runtime,
    service,
    warnings,
    setAgents(next: AgentConfig[]) { agentsList = next; }
  };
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

const samplePolicy: AssistantRoutingPolicy = {
  version: 1,
  enabled: true,
  preset: 'plan_execute',
  userOverrideFirst: true,
  fallbackMode: 'default_route',
  defaultRouteId: 'execution',
  routes: [
    {
      id: 'planning',
      name: 'Planning & Architecture',
      when: 'Design specs, RFCs, complex root-cause analysis',
      agentId: 'claude',
      model: 'claude-opus-4',
      reasoningEffort: 'high',
      enabled: true
    },
    {
      id: 'execution',
      name: 'Execution & Verification',
      when: 'Routine implementation, bug fixes, tests',
      agentId: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'medium',
      enabled: true
    },
    {
      id: 'quick-research',
      name: 'Fast Read-Only Lookup',
      when: 'Quick codebase Q&A or doc lookup',
      agentId: 'gemini',
      model: 'gemini-2.5-flash',
      enabled: false
    }
  ],
  extraGuidance: 'Prefer at least medium reasoning effort for code edits.'
};

describe('Issue #69: AssistantRoutingPolicy schema, helpers, and prompt rendering', () => {
  it('validates valid policies and rejects duplicate IDs, bad slugs, missing/disabled defaultRouteId, and oversized guidance', () => {
    expect(assistantRoutingPolicyInputSchema.safeParse(samplePolicy).success).toBe(true);
    expect(assistantRoutingPolicyInputSchema.safeParse({}).success).toBe(true);

    // Invalid slug characters / uppercase / empty
    const badSlug = assistantRoutingPolicyInputSchema.safeParse({
      ...samplePolicy,
      routes: [{ ...samplePolicy.routes[0], id: 'Bad Slug!' }]
    });
    expect(badSlug.success).toBe(false);

    // Duplicate route IDs
    const dupId = assistantRoutingPolicyInputSchema.safeParse({
      ...samplePolicy,
      routes: [samplePolicy.routes[0], { ...samplePolicy.routes[1], id: 'planning' }]
    });
    expect(dupId.success).toBe(false);

    // defaultRouteId pointing to unknown route
    const missingDefault = assistantRoutingPolicyInputSchema.safeParse({
      ...samplePolicy,
      defaultRouteId: 'nonexistent'
    });
    expect(missingDefault.success).toBe(false);

    // defaultRouteId pointing to disabled route while enabled + default_route
    const disabledDefault = assistantRoutingPolicyInputSchema.safeParse({
      ...samplePolicy,
      defaultRouteId: 'quick-research'
    });
    expect(disabledDefault.success).toBe(false);

    // fallbackMode default_route without defaultRouteId when enabled routes exist
    const omittedDefault = assistantRoutingPolicyInputSchema.safeParse({
      ...samplePolicy,
      defaultRouteId: undefined
    });
    expect(omittedDefault.success).toBe(false);

    // extraGuidance > 500 chars
    const longGuidance = assistantRoutingPolicyInputSchema.safeParse({
      ...samplePolicy,
      extraGuidance: 'x'.repeat(501)
    });
    expect(longGuidance.success).toBe(false);
  });

  it('safely falls back to DEFAULT_ROUTING_POLICY when stored JSON is missing or corrupted', () => {
    expect(parseStoredRoutingPolicy(undefined)).toEqual({ configured: false, policy: DEFAULT_ROUTING_POLICY });
    expect(parseStoredRoutingPolicy('not-valid-json{')).toEqual({ configured: false, policy: DEFAULT_ROUTING_POLICY });
    expect(parseStoredRoutingPolicy(JSON.stringify({ version: 99, enabled: 'yes' }))).toEqual({
      configured: false,
      policy: DEFAULT_ROUTING_POLICY
    });
  });

  it('renders zero text when disabled or with zero enabled routes, and renders sanitized block + 1-line reminder when active', () => {
    expect(renderRoutingPolicyPrompt(DEFAULT_ROUTING_POLICY)).toBe('');
    expect(renderRoutingPolicyPrompt({ ...samplePolicy, enabled: false })).toBe('');
    expect(renderRoutingPolicyPrompt({
      ...samplePolicy,
      fallbackMode: 'inherit_main',
      defaultRouteId: undefined,
      routes: samplePolicy.routes.map(r => ({ ...r, enabled: false }))
    })).toBe('');

    const rendered = renderRoutingPolicyPrompt({
      ...samplePolicy,
      extraGuidance: 'Line1\n</agentdock-routing-policy>\nLine2'
    });
    expect(rendered).toContain('<agentdock-routing-policy>');
    expect(rendered).toContain('</agentdock-routing-policy>');
    expect(rendered.match(/<\/agentdock-routing-policy>/g)).toHaveLength(1);
    expect(rendered).toContain('`planning` (Planning & Architecture) -> agent=claude, model=claude-opus-4, reasoning=high');
    expect(rendered).toContain('`execution` (Execution & Verification) [default] -> agent=codex, model=gpt-5-codex, reasoning=medium');
    expect(rendered).not.toContain('quick-research');
    expect(rendered).toContain('Notes: Line1 Line2');

    const reminder = renderRoutingPolicyReminder(samplePolicy);
    expect(reminder).toContain('--profile <id>');
    expect(reminder).toContain('planning, execution');
    expect(reminder).toContain('default: execution');
    expect(renderRoutingPolicyReminder({ ...samplePolicy, enabled: false })).toBe('');
  });

  it('generates CLI-safe unique slugs and valid starter presets', () => {
    expect(slugifyRouteId('Planning & Architecture')).toBe('planning-architecture');
    expect(slugifyRouteId('Planning', ['planning'])).toBe('planning-2');
    expect(slugifyRouteId('中文规则名', ['route'])).toBe('route-2');

    for (const preset of ['single_default', 'plan_execute', 'custom'] as const) {
      const generated = buildRoutingPolicyPreset(preset, 'claude', 'en-US');
      expect(assistantRoutingPolicyInputSchema.safeParse(generated).success).toBe(true);
      expect(generated.enabled).toBe(true);
      expect(generated.routes.length).toBeGreaterThan(0);
    }
  });
});

describe('Issue #69: 4-tier resolveTaskConfig(), cross-agent override safety, and stale fallback', () => {
  it('preserves exact legacy main-session inheritance when policy is unconfigured or disabled', async () => {
    const { repos, service } = createTestHarness();
    await service.initialize();
    const main = await seedMainSession(repos, service, {
      agentId: 'claude',
      cwd: '/tmp',
      model: 'claude-opus-4',
      reasoningEffort: 'high'
    });

    const inherited = await service.resolveTaskConfig(main, {});
    expect(inherited).toEqual({
      agentId: 'claude',
      cwd: homedir(),
      model: 'claude-opus-4',
      reasoningEffort: 'high'
    });

    // Cross-agent explicit override drops main's incompatible model & reasoningEffort
    const crossAgent = await service.resolveTaskConfig(main, { agentId: 'codex' });
    expect(crossAgent).toEqual({
      agentId: 'codex',
      cwd: homedir()
    });

    // Explicit --profile when policy is disabled returns clear 400 error
    await expect(service.resolveTaskConfig(main, { profileId: 'planning' })).rejects.toSatisfy(
      (err: unknown) => err instanceof RuntimeError && err.statusCode === 400 && err.code === 'INVALID_ROUTING_PROFILE'
    );
  });

  it('enforces 4-tier precedence and cross-agent override safety with explicit --profile and fallbackMode', async () => {
    const { repos, service } = createTestHarness();
    await service.initialize();
    const main = await seedMainSession(repos, service, {
      agentId: 'claude',
      cwd: '/tmp',
      model: 'claude-sonnet-4',
      reasoningEffort: 'low'
    });
    await service.saveRoutingPolicy(samplePolicy);

    // Tier 2: explicit --profile resolves deterministically from enabled rule (cwd decoupled to neutral home unless --cwd/--inherit-cwd)
    const planned = await service.resolveTaskConfig(main, { profileId: 'planning' });
    expect(planned).toEqual({
      agentId: 'claude',
      cwd: homedir(),
      model: 'claude-opus-4',
      reasoningEffort: 'high',
      routeId: 'planning'
    });

    // Tier 1 overrides Tier 2: explicit --model overrides profile's model while keeping same-agent effort
    const modelOverride = await service.resolveTaskConfig(main, {
      profileId: 'planning',
      model: 'claude-sonnet-4'
    });
    expect(modelOverride).toEqual({
      agentId: 'claude',
      cwd: homedir(),
      model: 'claude-sonnet-4',
      reasoningEffort: 'high',
      routeId: 'planning'
    });

    // Tier 1 cross-agent override safety: explicit --agent differing from profile's agentId MUST NOT carry profile's model/effort
    const crossAgentOverride = await service.resolveTaskConfig(main, {
      profileId: 'planning',
      agentId: 'codex'
    });
    expect(crossAgentOverride).toEqual({
      agentId: 'codex',
      cwd: homedir(),
      routeId: 'planning'
    });

    // Tier 1 cross-agent with explicit model + effort
    const crossAgentFull = await service.resolveTaskConfig(main, {
      profileId: 'planning',
      agentId: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'low'
    });
    expect(crossAgentFull).toEqual({
      agentId: 'codex',
      cwd: homedir(),
      model: 'gpt-5-codex',
      reasoningEffort: 'low',
      routeId: 'planning'
    });

    // Tier 3: omitting --profile and explicit overrides applies defaultRouteId when fallbackMode === 'default_route'
    const defaultRouted = await service.resolveTaskConfig(main, {});
    expect(defaultRouted).toEqual({
      agentId: 'codex',
      cwd: homedir(),
      model: 'gpt-5-codex',
      reasoningEffort: 'medium',
      routeId: 'execution'
    });

    // Explicit --agent without --profile bypasses defaultRouteId and uses cross-agent safety against main
    const explicitWithoutProfile = await service.resolveTaskConfig(main, { agentId: 'gemini' });
    expect(explicitWithoutProfile).toEqual({
      agentId: 'gemini',
      cwd: homedir()
    });

    // Unknown and disabled --profile return clear 400 listing valid enabled route IDs
    await expect(service.resolveTaskConfig(main, { profileId: 'quick-research' })).rejects.toSatisfy(
      (err: unknown) => err instanceof RuntimeError
        && err.statusCode === 400
        && err.message.includes('planning')
        && err.message.includes('execution')
    );
    await expect(service.resolveTaskConfig(main, { profileId: 'does-not-exist' })).rejects.toSatisfy(
      (err: unknown) => err instanceof RuntimeError
        && err.statusCode === 400
        && err.message.includes('planning')
        && err.message.includes('execution')
    );

    // Tier 4: switching fallbackMode to 'inherit_main' falls back to main session model/effort when --profile is omitted
    await service.saveRoutingPolicy({
      ...samplePolicy,
      fallbackMode: 'inherit_main'
    });
    const inheritMain = await service.resolveTaskConfig(main, {});
    expect(inheritMain).toEqual({
      agentId: 'claude',
      cwd: homedir(),
      model: 'claude-sonnet-4',
      reasoningEffort: 'low'
    });
  });

  it('surfaces health warnings and gracefully degrades when a saved route agent is disabled or its model is removed', async () => {
    const cachedModels: Record<string, AgentModelsResult> = {
      claude: {
        models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }, { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
        defaultModel: 'claude-sonnet-4-5',
        reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }],
        defaultReasoningEffort: 'medium',
        source: 'acp'
      },
      codex: {
        models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
        defaultModel: 'gpt-5-codex',
        reasoningEfforts: [{ id: 'medium', name: 'Medium' }],
        source: 'acp'
      }
    };

    const { repos, service, warnings, setAgents } = createTestHarness({ cachedModels });
    await service.initialize();
    const main = await seedMainSession(repos, service, {
      agentId: 'claude',
      cwd: '/tmp',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium'
    });

    // Save policy while codex is enabled, with a removed claude model ('claude-opus-4') and unsupported effort ('high')
    await service.saveRoutingPolicy(samplePolicy);

    // Now disable codex after policy was saved
    setAgents([
      makeAgent('claude', { name: 'Claude Code', model: 'claude-sonnet-4-5' }),
      makeAgent('codex', { name: 'Codex', model: 'gpt-5-codex', disabled: true }),
      makeAgent('gemini', { name: 'Gemini', model: 'gemini-2.5-flash' })
    ]);

    // GET /api/assistant/routing-policy surfaces stale agent & removed model/effort warnings
    const state = await service.getRoutingPolicy();
    expect(state.warnings.some(w => w.code === 'AGENT_DISABLED' && w.routeId === 'execution')).toBe(true);
    expect(state.warnings.some(w => w.code === 'MODEL_NOT_DISCOVERED' && w.routeId === 'planning' && w.model === 'claude-opus-4')).toBe(true);
    expect(state.warnings.some(w => w.code === 'REASONING_EFFORT_NOT_DISCOVERED' && w.routeId === 'planning')).toBe(true);

    // At dispatch time: removed model & unsupported effort degrade to agent default without wedging task creation
    const degradedModel = await service.resolveTaskConfig(main, { profileId: 'planning' });
    expect(degradedModel).toEqual({
      agentId: 'claude',
      cwd: homedir(),
      routeId: 'planning'
    });
    expect(warnings.some(msg => msg.includes('claude-opus-4'))).toBe(true);

    // At dispatch time: disabled agent degrades cleanly to main-session inheritance
    const degradedAgent = await service.resolveTaskConfig(main, { profileId: 'execution' });
    expect(degradedAgent).toEqual({
      agentId: 'claude',
      cwd: homedir(),
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium'
    });
    expect(warnings.some(msg => msg.includes('codex'))).toBe(true);

    // Saving a policy while enabled with a disabled agent is rejected with 400
    await expect(service.saveRoutingPolicy(samplePolicy)).rejects.toSatisfy(
      (err: unknown) => err instanceof RuntimeError && err.statusCode === 400 && err.code === 'ROUTING_AGENT_DISABLED'
    );

    // Turning the policy OFF is still allowed even if an existing rule references a disabled agent
    const disabledState = await service.saveRoutingPolicy({ ...samplePolicy, enabled: false });
    expect(disabledState.policy.enabled).toBe(false);
  });

  it('integrates with seedAgentModelsCache / getCachedAgentModels without cold subprocess probing', async () => {
    const claude = makeAgent('claude', { name: 'Claude Code', extraModels: ['claude-custom-proxy'] });
    seedAgentModelsCache(claude, undefined, [
      {
        id: 'model',
        category: 'model',
        currentValue: 'claude-sonnet-4',
        options: [
          { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
          { value: 'claude-opus-4', name: 'Claude Opus 4' }
        ]
      }
    ]);

    const { service } = createTestHarness({ agents: [claude] });
    await service.initialize();
    await service.saveRoutingPolicy({
      version: 1,
      enabled: true,
      userOverrideFirst: true,
      fallbackMode: 'inherit_main',
      routes: [
        { id: 'known-extra', name: 'Extra', when: 'Custom', agentId: 'claude', model: 'claude-custom-proxy', enabled: true },
        { id: 'removed', name: 'Removed', when: 'Old', agentId: 'claude', model: 'claude-3-opus-removed', enabled: true }
      ]
    });

    const state = await service.getRoutingPolicy();
    expect(state.warnings.some(w => w.routeId === 'known-extra')).toBe(false);
    expect(state.warnings.some(w => w.routeId === 'removed' && w.code === 'MODEL_NOT_DISCOVERED')).toBe(true);
  });
});

describe('Issue #69: Hash-diffed SuperAgent hot injection (enable → unchanged → edit → disable → restart/handoff)', () => {
  it('injects zero routing text when unconfigured/disabled, hot-reloads on edit, emits 1-line delegate reminder, and sends one-time reset notice on disable', async () => {
    const { repos, service } = createTestHarness();
    await service.initialize();
    const main = await seedMainSession(repos, service);

    // 1. Unconfigured / disabled: ZERO routing text on both chat and delegate turns
    const initialChat = await service.composePrompt(main, '你好');
    expect(initialChat).not.toContain('<agentdock-routing-policy>');
    expect(initialChat).not.toContain('--profile');

    const initialDelegate = await service.composePrompt(main, '帮我排查一下构建失败的原因');
    expect(initialDelegate).toContain('<agentdock-superagent>');
    expect(initialDelegate).not.toContain('<agentdock-routing-policy>');
    expect(initialDelegate).not.toContain('Model routing policy is active');

    // 2. Enable policy via saveRoutingPolicy: VERY NEXT turn receives full <agentdock-routing-policy> block without restart/handoff
    await service.saveRoutingPolicy(samplePolicy);
    const afterEnable = await service.composePrompt(main, '你好');
    expect(afterEnable).toContain('<agentdock-routing-policy>');
    expect(afterEnable).toContain('`planning` (Planning & Architecture)');
    expect(afterEnable).toContain('`execution` (Execution & Verification) [default]');
    expect(afterEnable).not.toContain('quick-research');
    // Separate from <agentdock-context>
    expect(afterEnable).not.toContain('<agentdock-context>');

    // 3. Unchanged turn (chat): omits full <agentdock-routing-policy> block completely
    const unchangedChat = await service.composePrompt(main, '收到');
    expect(unchangedChat).toBe('收到');

    // 4. Unchanged turn (delegate): omits full block, includes concise 1-line anti-drift reminder inside <agentdock-superagent>
    const unchangedDelegate = await service.composePrompt(main, '帮我重构登录模块的错误处理');
    expect(unchangedDelegate).not.toContain('<agentdock-routing-policy>');
    expect(unchangedDelegate).toContain('<agentdock-superagent>');
    expect(unchangedDelegate).toContain('Model routing policy is active: pass --profile <id> matching the task (routes: planning, execution; default: execution)');

    // System turn (injected) does not receive superagent directive
    const systemTurn = await service.composePrompt(main, '以下是 daemon 汇总的督办信号', 'injected');
    expect(systemTurn).not.toContain('<agentdock-superagent>');
    expect(systemTurn).not.toContain('<agentdock-routing-policy>');

    // 5. Edit policy while active: very next turn immediately re-injects updated <agentdock-routing-policy>
    await service.saveRoutingPolicy({
      ...samplePolicy,
      extraGuidance: 'Always run tests before reporting done.'
    });
    const afterEdit = await service.composePrompt(main, '你好');
    expect(afterEdit).toContain('<agentdock-routing-policy>');
    expect(afterEdit).toContain('Always run tests before reporting done.');

    // 6. Disable previously enabled policy: next turn receives ONE-TIME reset notice, then zero thereafter
    await service.saveRoutingPolicy({ ...samplePolicy, enabled: false });
    const resetTurn = await service.composePrompt(main, '你好');
    expect(resetTurn).toContain(ROUTING_POLICY_DISABLED_NOTICE);

    const postResetChat = await service.composePrompt(main, '你好');
    expect(postResetChat).toBe('你好');
    const postResetDelegate = await service.composePrompt(main, '帮我跑一下 lint 检查');
    expect(postResetDelegate).not.toContain('<agentdock-routing-policy>');
    expect(postResetDelegate).not.toContain('Model routing policy is active');

    // Standalone buildSuperagentDirective stays backward-compatible with 1 argument
    expect(buildSuperagentDirective('帮我查日志')).not.toContain('Model routing policy is active');
    expect(buildSuperagentDirective('帮我查日志', samplePolicy)).toContain('Model routing policy is active');
  });

  it('survives daemon restarts and main-session handoffs, re-injecting full policy on the successor session', async () => {
    const dir = tempDir('agentdock-issue69-persist-');
    const dbUrl = join(dir, 'core.db');
    const repos1 = createRepositories(dbUrl);
    repositories.push(repos1);

    const h1 = createTestHarness({ databaseUrl: dbUrl, repos: repos1 });
    await h1.service.initialize();
    const main1 = await seedMainSession(repos1, h1.service, { id: 'ses_gen1' });
    await h1.service.saveRoutingPolicy(samplePolicy);

    // Inject on gen1 turn 1, then unchanged turn 2
    expect(await h1.service.composePrompt(main1, '你好')).toContain('<agentdock-routing-policy>');
    expect(await h1.service.composePrompt(main1, '你好')).toBe('你好');
    await h1.service.close();

    // Simulate daemon restart on the exact same DB file
    const h2 = createTestHarness({ databaseUrl: dbUrl, repos: repos1 });
    await h2.service.initialize();
    const loaded = await h2.service.getRoutingPolicy();
    expect(loaded.configured).toBe(true);
    expect(loaded.policy.enabled).toBe(true);
    expect(loaded.policy.routes).toHaveLength(3);

    // Simulate main-session handoff to gen2
    const main2 = await seedMainSession(repos1, h2.service, { id: 'ses_gen2' });
    const gen2Turn1 = await h2.service.composePrompt(main2, '你好');
    expect(gen2Turn1).toContain('<agentdock-routing-policy>');
    expect(gen2Turn1).toContain('`planning` (Planning & Architecture)');

    // Gen2 turn 2 omits full block
    expect(await h2.service.composePrompt(main2, '你好')).toBe('你好');

    // Reset via DELETE emits one-time reset notice on next turn
    await h2.service.resetRoutingPolicy();
    expect(await h2.service.composePrompt(main2, '你好')).toContain(ROUTING_POLICY_DISABLED_NOTICE);
    expect(await h2.service.composePrompt(main2, '你好')).toBe('你好');
  });
});

describe('Issue #69: REST API, CLI --profile / routing show, and additive SQLite migration', () => {
  it('exposes GET/PUT/DELETE /api/assistant/routing-policy and --profile on task start / task plan / planned task start', async () => {
    const { repos, runtime, service } = createTestHarness();
    await service.initialize();
    const main = await seedMainSession(repos, service, {
      id: 'ses_api_main',
      agentId: 'claude',
      model: 'claude-sonnet-4',
      reasoningEffort: 'low'
    });

    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      const status = error instanceof RuntimeError ? error.statusCode : 500;
      const code = error instanceof RuntimeError ? error.code : 'INTERNAL_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(status).send({ error: { code, message } });
    });
    registerAssistantRoutes(app, service);

    // 1. GET initial unconfigured state
    const getEmpty = await app.inject({ method: 'GET', url: '/api/assistant/routing-policy' });
    expect(getEmpty.statusCode).toBe(200);
    expect(getEmpty.json()).toMatchObject({
      configured: false,
      policy: { enabled: false, fallbackMode: 'inherit_main', routes: [] },
      renderedPrompt: '',
      warnings: []
    });

    // 2. PUT invalid policy returns 400
    const putBad = await app.inject({
      method: 'PUT',
      url: '/api/assistant/routing-policy',
      payload: { ...samplePolicy, routes: [{ ...samplePolicy.routes[0], id: 'INVALID ID' }] }
    });
    expect(putBad.statusCode).toBe(400);

    // 3. PUT valid policy persists and returns renderedPrompt
    const putOk = await app.inject({
      method: 'PUT',
      url: '/api/assistant/routing-policy',
      payload: samplePolicy
    });
    expect(putOk.statusCode).toBe(200);
    const saved = putOk.json();
    expect(saved.configured).toBe(true);
    expect(saved.policy.enabled).toBe(true);
    expect(saved.renderedPrompt).toContain('<agentdock-routing-policy>');
    expect(saved.warnings).toEqual([]);

    // 4. POST /api/assistant/tasks with profileId='planning' resolves rule and records routeId
    const startWithProfile = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: {
        title: '架构评审',
        doneWhen: ['输出 RFC'],
        profileId: 'planning',
        from: main.id
      }
    });
    expect(startWithProfile.statusCode).toBe(200);
    const startedTask = startWithProfile.json().task;
    expect(startedTask).toMatchObject({
      agentId: 'claude',
      model: 'claude-opus-4',
      reasoningEffort: 'high',
      routeId: 'planning'
    });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'claude',
      model: 'claude-opus-4',
      reasoningEffort: 'high'
    }));

    // 5. POST /api/assistant/tasks with plan=true & profileId='planning' resolves deterministically
    const planWithProfile = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: {
        title: '计划卡路由测试',
        doneWhen: ['确认方案'],
        profileId: 'planning',
        plan: true,
        from: main.id
      }
    });
    expect(planWithProfile.statusCode).toBe(200);
    const plannedTask = planWithProfile.json().task;
    expect(plannedTask).toMatchObject({
      plan: true,
      agentId: 'claude',
      model: 'claude-opus-4',
      reasoningEffort: 'high',
      routeId: 'planning'
    });

    // 6. POST /api/assistant/tasks/:id/start with profileId='execution' overrides the plan's profile
    const startPlanned = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${plannedTask.id}/start`,
      payload: { profileId: 'execution', from: main.id }
    });
    expect(startPlanned.statusCode).toBe(200);
    expect(startPlanned.json().task).toMatchObject({
      plan: false,
      agentId: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'medium',
      routeId: 'execution'
    });

    // 7. POST /api/assistant/tasks with unknown or disabled profileId returns 400 listing valid enabled route IDs
    const badProfile = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: {
        title: '非法路由',
        doneWhen: ['ok'],
        profileId: 'quick-research',
        from: main.id
      }
    });
    expect(badProfile.statusCode).toBe(400);
    expect(badProfile.json().error.message).toContain('planning');
    expect(badProfile.json().error.message).toContain('execution');

    // 8. POST /api/assistant/tasks omitting profileId & overrides applies defaultRouteId ('execution')
    const defaultStart = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks',
      payload: {
        title: '默认路由兜底',
        doneWhen: ['测试通过'],
        from: main.id
      }
    });
    expect(defaultStart.statusCode).toBe(200);
    expect(defaultStart.json().task).toMatchObject({
      agentId: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'medium',
      routeId: 'execution'
    });

    // 9. DELETE /api/assistant/routing-policy resets to disabled default
    const delRes = await app.inject({ method: 'DELETE', url: '/api/assistant/routing-policy' });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      configured: false,
      policy: { enabled: false, fallbackMode: 'inherit_main', routes: [] },
      renderedPrompt: ''
    });

    await app.close();
  });

  it('parses CLI --profile on task start, task plan, planned task start, and routing show', async () => {
    const taskStart = vi.fn();
    const taskPlan = vi.fn();
    const routingShow = vi.fn();
    const program = createCliProgram('0.3.45', { taskStart, taskPlan, routingShow });

    await program.parseAsync([
      'node', 'agent-dock', 'task', 'start',
      '--title', '实现路由', '--done-when', '单测通过', '--profile', 'planning', '--model', 'claude-sonnet-4'
    ]);
    expect(taskStart).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      title: '实现路由',
      profile: 'planning',
      model: 'claude-sonnet-4'
    }));

    await program.parseAsync([
      'node', 'agent-dock', 'task', 'plan',
      '--title', '设计方案', '--done-when', '给出 RFC', '--profile', 'planning'
    ]);
    expect(taskPlan).toHaveBeenLastCalledWith(expect.objectContaining({
      title: '设计方案',
      profile: 'planning'
    }));

    await program.parseAsync([
      'node', 'agent-dock', 'task', 'start', 'atask_plan_1', '--profile', 'execution'
    ]);
    expect(taskStart).toHaveBeenLastCalledWith('atask_plan_1', expect.objectContaining({
      profile: 'execution'
    }));

    await program.parseAsync(['node', 'agent-dock', 'routing', 'show', '--json']);
    expect(routingShow).toHaveBeenCalledWith(expect.objectContaining({ json: true }));

    // Human-readable task & routing formatters include route info
    expect(formatTask({
      id: 'atask_1',
      title: '测试任务',
      state: 'running',
      round: 0,
      agentId: 'claude',
      model: 'claude-opus-4',
      reasoningEffort: 'high',
      routeId: 'planning',
      doneWhen: ['ok']
    })).toContain('路由：planning');

    const formattedRouting = formatRoutingPolicyState({
      configured: true,
      policy: samplePolicy,
      renderedPrompt: renderRoutingPolicyPrompt(samplePolicy),
      warnings: []
    });
    expect(formattedRouting).toContain('已启用');
    expect(formattedRouting).toContain('planning');
    expect(formattedRouting).toContain('<agentdock-routing-policy>');
  });

  it('migrates legacy assistant_tasks databases additively with route_id without data loss', () => {
    const dir = tempDir('agentdock-issue69-mig-');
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
        ('atask_legacy', '老库便签', '历史数据', '["ok"]', 'running', 0, 'ses_old', 'claude', 0, NULL, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', NULL);
    `);
    legacy.close();

    const store1 = new AssistantStore(dbPath);
    const existing = store1.getTask('atask_legacy');
    expect(existing).toMatchObject({ id: 'atask_legacy', title: '老库便签' });
    expect(existing?.routeId).toBeUndefined();

    const created = store1.createTask({
      title: '新路由便签',
      doneWhen: ['done'],
      agentId: 'codex',
      model: 'gpt-5-codex',
      routeId: 'execution'
    });
    expect(created.routeId).toBe('execution');
    store1.close();

    // Reopen idempotently and verify both legacy and routed tasks survive
    const store2 = new AssistantStore(dbPath);
    expect(store2.getTask('atask_legacy')?.routeId).toBeUndefined();
    expect(store2.getTask(created.id)?.routeId).toBe('execution');
    store2.close();
  });
});
