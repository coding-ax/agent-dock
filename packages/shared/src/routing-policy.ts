import { z } from 'zod';

export const routingFallbackModes = ['default_route', 'inherit_main'] as const;
export type RoutingFallbackMode = (typeof routingFallbackModes)[number];

export const routingPolicyPresets = ['single_default', 'plan_execute', 'custom'] as const;
export type RoutingPolicyPreset = (typeof routingPolicyPresets)[number];

/** URL/CLI-safe slug for `--profile <id>`: lowercase alphanumeric + `-`/`_`, max 48 chars. */
export const ROUTE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const ROUTING_POLICY_MAX_ROUTES = 20;
export const ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS = 500;

export interface ModelRouteRule {
  /** URL/CLI-safe slug used by `--profile <id>`, e.g. "planning", "execution", "review" */
  id: string;
  /** Human-readable display label, e.g. "Planning & Architecture" */
  name: string;
  /** Concise description of when the SuperAgent should pick this route */
  when: string;
  /** Target agent ID from AgentDock's configured/discovered agents */
  agentId: string;
  /** Optional model ID; omitted means use the target agent's default model */
  model?: string;
  /** Optional reasoning effort level supported by the target agent/model */
  reasoningEffort?: string;
  /** Whether this rule is currently active */
  enabled: boolean;
}

export interface AssistantRoutingPolicy {
  version: 1;
  /** Master switch. Defaults to false (100% backward-compatible inherit-main behavior). */
  enabled: boolean;
  /** Active preset label for UI ergonomics: "single_default" | "plan_execute" | "custom" */
  preset?: RoutingPolicyPreset;
  /** When true (default), explicit user instructions in chat always override policy rules. */
  userOverrideFirst: boolean;
  /** Behavior when a task does not match a specific route or omits `--profile`. */
  fallbackMode: RoutingFallbackMode;
  /** Route ID used when fallbackMode === "default_route". */
  defaultRouteId?: string;
  /** Ordered list of routes (higher entries take precedence on ambiguous tasks). */
  routes: ModelRouteRule[];
  /** Optional short supplemental guidance injected with the policy (bounded <= 500 chars). */
  extraGuidance?: string;
  updatedAt?: string;
}

export type RoutingPolicyWarningCode =
  | 'AGENT_NOT_FOUND'
  | 'AGENT_DISABLED'
  | 'MODEL_NOT_DISCOVERED'
  | 'REASONING_EFFORT_NOT_DISCOVERED'
  | 'DEFAULT_ROUTE_MISSING'
  | 'NO_ENABLED_ROUTES';

export interface RoutingPolicyWarning {
  code: RoutingPolicyWarningCode;
  routeId?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  message: string;
}

export interface AssistantRoutingPolicyState {
  configured: boolean;
  policy: AssistantRoutingPolicy;
  renderedPrompt: string;
  warnings: RoutingPolicyWarning[];
}

export const DEFAULT_ROUTING_POLICY: AssistantRoutingPolicy = {
  version: 1,
  enabled: false,
  preset: 'custom',
  userOverrideFirst: true,
  fallbackMode: 'inherit_main',
  routes: []
};

export const ROUTING_POLICY_DISABLED_NOTICE = [
  '<agentdock-routing-policy>',
  'Side-task model routing policy has been disabled. Stop applying earlier routing rules and fall back to inheriting the main session\'s agent/model/reasoning effort unless the user explicitly overrides them.',
  '</agentdock-routing-policy>'
].join('\n');

const optionalTrimmedString = (max: number) => z.preprocess(
  value => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  },
  z.string().max(max).optional()
);

const trimmedString = (min: number, max: number) => z.preprocess(
  value => (typeof value === 'string' ? value.trim() : value),
  z.string().min(min).max(max)
);

export const modelRouteRuleSchema = z.object({
  id: z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value),
    z.string()
      .min(1, 'Route ID is required')
      .max(48, 'Route ID must be at most 48 characters')
      .regex(ROUTE_ID_PATTERN, 'Route ID must start with a lowercase letter or digit and contain only lowercase letters, digits, "-" or "_"')
  ),
  name: trimmedString(1, 80),
  when: z.preprocess(
    value => (value === undefined || value === null ? '' : typeof value === 'string' ? value.trim() : value),
    z.string().max(300)
  ).default(''),
  agentId: trimmedString(1, 120),
  model: optionalTrimmedString(200),
  reasoningEffort: optionalTrimmedString(64),
  enabled: z.boolean().default(true)
});

export const assistantRoutingPolicyInputSchema = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean().default(false),
  preset: z.enum(routingPolicyPresets).optional(),
  userOverrideFirst: z.boolean().default(true),
  fallbackMode: z.enum(routingFallbackModes).default('inherit_main'),
  defaultRouteId: optionalTrimmedString(48),
  routes: z.array(modelRouteRuleSchema).max(ROUTING_POLICY_MAX_ROUTES).default([]),
  extraGuidance: optionalTrimmedString(ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS),
  updatedAt: optionalTrimmedString(64)
}).superRefine((policy, ctx) => {
  const seen = new Set<string>();
  for (let index = 0; index < policy.routes.length; index += 1) {
    const route = policy.routes[index]!;
    const key = route.id.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routes', index, 'id'],
        message: `Duplicate route ID "${route.id}"`
      });
    }
    seen.add(key);
  }

  if (policy.defaultRouteId) {
    const defaultRoute = policy.routes.find(route => route.id === policy.defaultRouteId);
    if (!defaultRoute) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultRouteId'],
        message: `Default route "${policy.defaultRouteId}" does not match any route in routes`
      });
    } else if (policy.enabled && policy.fallbackMode === 'default_route' && !defaultRoute.enabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultRouteId'],
        message: `Default route "${policy.defaultRouteId}" must be enabled when fallbackMode is "default_route"`
      });
    }
  } else if (policy.enabled && policy.fallbackMode === 'default_route' && policy.routes.some(route => route.enabled)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultRouteId'],
      message: 'defaultRouteId is required when fallbackMode is "default_route"'
    });
  }
});

export type AssistantRoutingPolicyInput = z.input<typeof assistantRoutingPolicyInputSchema>;

export function normalizeRoutingPolicy(
  input: z.infer<typeof assistantRoutingPolicyInputSchema>
): AssistantRoutingPolicy {
  const routes: ModelRouteRule[] = input.routes.map(route => ({
    id: route.id,
    name: route.name,
    when: route.when,
    agentId: route.agentId,
    ...(route.model ? { model: route.model } : {}),
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    enabled: route.enabled
  }));
  const defaultRouteId = input.defaultRouteId && routes.some(route => route.id === input.defaultRouteId)
    ? input.defaultRouteId
    : undefined;
  return {
    version: 1,
    enabled: input.enabled,
    ...(input.preset ? { preset: input.preset } : {}),
    userOverrideFirst: input.userOverrideFirst,
    fallbackMode: input.fallbackMode,
    ...(defaultRouteId ? { defaultRouteId } : {}),
    routes,
    ...(input.extraGuidance ? { extraGuidance: input.extraGuidance } : {}),
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {})
  };
}

/**
 * Safely parse a stored routing policy JSON payload.
 * Never throws: corrupted or schema-incompatible values fall back to DEFAULT_ROUTING_POLICY.
 */
export function parseStoredRoutingPolicy(raw: string | null | undefined): { configured: boolean; policy: AssistantRoutingPolicy } {
  if (!raw?.trim()) {
    return { configured: false, policy: { ...DEFAULT_ROUTING_POLICY, routes: [] } };
  }
  try {
    const parsed = assistantRoutingPolicyInputSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return { configured: false, policy: { ...DEFAULT_ROUTING_POLICY, routes: [] } };
    }
    return { configured: true, policy: normalizeRoutingPolicy(parsed.data) };
  } catch {
    return { configured: false, policy: { ...DEFAULT_ROUTING_POLICY, routes: [] } };
  }
}

export function getEnabledRoutes(policy: AssistantRoutingPolicy): ModelRouteRule[] {
  return policy.routes.filter(route => route.enabled);
}

export function isRoutingPolicyActive(policy: AssistantRoutingPolicy): boolean {
  return policy.enabled && getEnabledRoutes(policy).length > 0;
}

export function getActiveDefaultRoute(policy: AssistantRoutingPolicy): ModelRouteRule | undefined {
  if (!policy.enabled || policy.fallbackMode !== 'default_route' || !policy.defaultRouteId) return undefined;
  return getEnabledRoutes(policy).find(route => route.id === policy.defaultRouteId);
}

/** Sanitize single-line text injected into `<agentdock-routing-policy>` so embedded tags/newlines cannot corrupt the block. */
function sanitizeInlinePromptText(value: string): string {
  return value
    .replace(/<\/?agentdock-routing-policy>/gi, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Render the exact `<agentdock-routing-policy>` block injected into the SuperAgent on policy activation/changes.
 * Returns empty string when disabled or when no enabled routes exist (zero-cost when disabled).
 */
export function renderRoutingPolicyPrompt(policy: AssistantRoutingPolicy): string {
  const enabledRoutes = getEnabledRoutes(policy);
  if (!policy.enabled || !enabledRoutes.length) return '';

  const defaultRoute = getActiveDefaultRoute(policy);
  const fallbackDesc = defaultRoute
    ? `default route (\`${defaultRoute.id}\`)`
    : 'inherit main session';
  const precedenceLine = policy.userOverrideFirst
    ? `- Precedence: explicit user request > matched route (\`--profile <id>\`) > ${fallbackDesc}.`
    : `- Precedence: matched route (\`--profile <id>\`) > ${fallbackDesc}.`;
  const usageLine = policy.userOverrideFirst
    ? '- Always pass `--profile <id>` to `agent-dock task start` / `task plan` instead of guessing raw model IDs, unless the user explicitly names a different `--agent`/`--model`/`--reasoning-effort`.'
    : '- Always pass `--profile <id>` to `agent-dock task start` / `task plan` instead of guessing raw model IDs.';

  const header = `Side-task model routing policy (enabled${policy.updatedAt ? `; updated ${sanitizeInlinePromptText(policy.updatedAt)}` : ''}):`;
  const routeLines = enabledRoutes.map(route => {
    const safeName = sanitizeInlinePromptText(route.name) || route.id;
    const isDefault = defaultRoute?.id === route.id;
    const targetParts = [
      `agent=${sanitizeInlinePromptText(route.agentId)}`,
      ...(route.model ? [`model=${sanitizeInlinePromptText(route.model)}`] : []),
      ...(route.reasoningEffort ? [`reasoning=${sanitizeInlinePromptText(route.reasoningEffort)}`] : [])
    ];
    const safeWhen = sanitizeInlinePromptText(route.when);
    return `- \`${route.id}\` (${safeName})${isDefault ? ' [default]' : ''} -> ${targetParts.join(', ')}${safeWhen ? ` | When: ${safeWhen}` : ''}`;
  });

  const safeGuidance = policy.extraGuidance ? sanitizeInlinePromptText(policy.extraGuidance) : '';
  return [
    '<agentdock-routing-policy>',
    header,
    precedenceLine,
    usageLine,
    'Routes (in priority order):',
    ...routeLines,
    ...(safeGuidance ? [`Notes: ${safeGuidance}`] : []),
    '</agentdock-routing-policy>'
  ].join('\n');
}

/**
 * Concise single-line anti-drift pointer appended inside `<agentdock-superagent>` on `delegate` turns
 * when routing policy is active. Returns empty string when disabled or no enabled routes exist.
 */
export function renderRoutingPolicyReminder(policy: AssistantRoutingPolicy | undefined): string {
  if (!policy || !isRoutingPolicyActive(policy)) return '';
  const enabledRoutes = getEnabledRoutes(policy);
  const routeIds = enabledRoutes.map(route => route.id).join(', ');
  const defaultRoute = getActiveDefaultRoute(policy);
  const fallbackSegment = defaultRoute
    ? `default: ${defaultRoute.id}`
    : 'fallback: inherit main';
  const overrideSuffix = policy.userOverrideFirst
    ? ', unless the user explicitly specifies an agent/model/effort'
    : '';
  return `Model routing policy is active: pass --profile <id> matching the task (routes: ${routeIds}; ${fallbackSegment})${overrideSuffix}.`;
}

/** Generate a CLI-safe route ID slug from a human display name, ensuring uniqueness against existing IDs. */
export function slugifyRouteId(name: string, existingIds: readonly string[] = [], fallback = 'route'): string {
  const baseRaw = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 42);
  const base = baseRaw && ROUTE_ID_PATTERN.test(baseRaw) ? baseRaw : fallback;
  const taken = new Set(existingIds.map(id => id.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base.slice(0, 44)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${fallback}-${Date.now().toString(36).slice(-4)}`;
}

export function buildRoutingPolicyPreset(
  preset: RoutingPolicyPreset,
  defaultAgentId: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): AssistantRoutingPolicy {
  const agentId = defaultAgentId.trim() || 'claude';
  const zh = locale === 'zh-CN';

  if (preset === 'single_default') {
    return {
      version: 1,
      enabled: true,
      preset: 'single_default',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'default',
      routes: [
        {
          id: 'default',
          name: zh ? '默认侧边任务' : 'Default Side Task',
          when: zh ? '所有委派的侧边任务（与主会话模型解耦）' : 'All delegated side tasks (decoupled from main session)',
          agentId,
          enabled: true
        }
      ]
    };
  }

  if (preset === 'plan_execute') {
    return {
      version: 1,
      enabled: true,
      preset: 'plan_execute',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'execution',
      routes: [
        {
          id: 'planning',
          name: zh ? '规划与架构设计' : 'Planning & Architecture',
          when: zh
            ? '技术方案、架构改造、复杂根因分析、策略设计'
            : 'Design specs, RFCs, complex root-cause analysis, architecture changes',
          agentId,
          reasoningEffort: 'high',
          enabled: true
        },
        {
          id: 'execution',
          name: zh ? '执行与验证' : 'Execution & Verification',
          when: zh
            ? '常规代码实现、修 Bug、跑测试、CLI 运维、日志排查'
            : 'Routine implementation, bug fixes, tests, CLI operations, log investigation',
          agentId,
          reasoningEffort: 'medium',
          enabled: true
        }
      ]
    };
  }

  return {
    version: 1,
    enabled: true,
    preset: 'custom',
    userOverrideFirst: true,
    fallbackMode: 'default_route',
    defaultRouteId: 'execution',
    routes: [
      {
        id: 'planning',
        name: zh ? '规划与架构' : 'Planning & Architecture',
        when: zh
          ? '设计方案、架构拆分、复杂根因排查'
          : 'Design specs, architecture changes, complex root-cause analysis',
        agentId,
        reasoningEffort: 'high',
        enabled: true
      },
      {
        id: 'execution',
        name: zh ? '实现与修复' : 'Execution & Implementation',
        when: zh
          ? '功能开发、缺陷修复、构建与测试执行'
          : 'Feature implementation, bug fixes, build and test execution',
        agentId,
        reasoningEffort: 'medium',
        enabled: true
      },
      {
        id: 'review',
        name: zh ? '代码评审与验收' : 'Review & Verification',
        when: zh
          ? 'Code Review、回归验收、安全与边界检查'
          : 'Code review, regression checks, security and edge-case audits',
        agentId,
        reasoningEffort: 'medium',
        enabled: true
      },
      {
        id: 'research',
        name: zh ? '轻量调研与检索' : 'Quick Research',
        when: zh
          ? '只读代码检索、文档问答、信息汇总'
          : 'Read-only codebase Q&A, doc lookup, lightweight summarization',
        agentId,
        enabled: false
      }
    ]
  };
}
