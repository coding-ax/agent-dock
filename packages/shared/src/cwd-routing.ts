import { z } from 'zod';

export const sideTaskDefaultCwdModes = ['inherit_main', 'home', 'custom'] as const;
export type SideTaskDefaultCwdMode = (typeof sideTaskDefaultCwdModes)[number];

/** URL/CLI-safe slug for workspace routing entries: lowercase alphanumeric + `-`/`_`, max 48 chars. */
export const WORKSPACE_ROUTE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const CWD_POLICY_MAX_WORKSPACES = 30;
export const CWD_POLICY_MAX_ALIASES = 10;
export const CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS = 500;

export interface WorkspaceRouteHint {
  /** Short unique slug identifier, e.g. "agent-dock", "neutral-home" */
  id: string;
  /** Human-readable display name, e.g. "AgentDock Main Repo" */
  name: string;
  /** Absolute directory path (or `~` / `~/...`) */
  path: string;
  /** Concise description of when SuperAgent should choose this directory as `--cwd` */
  when: string;
  /** Optional short aliases/keywords used for matching & path mismatch hints */
  aliases?: string[];
  /** Whether this workspace entry is active */
  enabled: boolean;
}

export interface AssistantCwdPolicy {
  version: 1;
  /** How default side-task cwd is chosen when neither `--cwd` nor `--inherit-cwd` is passed. Defaults to "inherit_main". */
  defaultCwdMode: SideTaskDefaultCwdMode;
  /** Custom default side-task directory (used when `defaultCwdMode === "custom"`). Supports `~` expansion. */
  defaultSideTaskCwd?: string;
  /** Warn when a task's title/notes appear to reference a different known workspace than the resolved target cwd. */
  warnOnPathMismatch: boolean;
  /** Ordered list of known workspaces & neutral directories injected into SuperAgent context. */
  workspaces: WorkspaceRouteHint[];
  /** Optional short supplemental directory-routing guidance (<= 500 chars). */
  extraGuidance?: string;
  updatedAt?: string;
}

export type CwdPolicyWarningCode =
  | 'DEFAULT_CWD_MISSING'
  | 'DEFAULT_CWD_NOT_DIRECTORY'
  | 'DEFAULT_CWD_INACCESSIBLE'
  | 'WORKSPACE_PATH_MISSING'
  | 'WORKSPACE_NOT_DIRECTORY'
  | 'WORKSPACE_INACCESSIBLE'
  | 'MAIN_SESSION_IN_WORKSPACE';

export interface CwdPolicyWarning {
  code: CwdPolicyWarningCode;
  workspaceId?: string;
  path?: string;
  message: string;
}

export interface TaskCwdMismatchWarning {
  code: 'TASK_CWD_MISMATCH';
  targetCwd: string;
  suggestedCwd: string;
  workspaceId?: string;
  workspaceName?: string;
  matchedText: string;
  message: string;
}

export interface AssistantCwdPolicyState {
  configured: boolean;
  policy: AssistantCwdPolicy;
  /** Effective default side-task directory currently used when `--cwd` and `--inherit-cwd` are omitted. */
  effectiveDefaultCwd: string;
  /** Daemon user's home directory (`~`). */
  homeDirectory: string;
  renderedPrompt: string;
  warnings: CwdPolicyWarning[];
}

export const DEFAULT_CWD_POLICY: AssistantCwdPolicy = {
  version: 1,
  defaultCwdMode: 'inherit_main',
  warnOnPathMismatch: true,
  workspaces: []
};

export const CWD_POLICY_RESET_NOTICE = [
  '<agentdock-directory-routing>',
  'Side-task directory routing policy has been reset to defaults. Omitting `--cwd` now inherits the main session working directory by default. Pass `--cwd <abs-path>` whenever a task targets a different repository or a neutral directory (`~`).',
  '</agentdock-directory-routing>'
].join('\n');

/**
 * Checks whether a path string is an absolute POSIX/Windows path or an explicit home-relative path (`~`, `~/...`, `~\...`).
 */
export function isAbsoluteOrHomePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true;
  if (trimmed.startsWith('/')) return true;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  if (trimmed.startsWith('\\\\')) return true;
  return false;
}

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

const aliasesSchema = z.preprocess(
  value => {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) return value;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string') return value;
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out.length ? out : undefined;
  },
  z.array(z.string().min(1).max(60)).max(CWD_POLICY_MAX_ALIASES).optional()
);

export const workspaceRouteHintSchema = z.object({
  id: z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value),
    z.string()
      .min(1, 'Workspace ID is required')
      .max(48, 'Workspace ID must be at most 48 characters')
      .regex(
        WORKSPACE_ROUTE_ID_PATTERN,
        'Workspace ID must start with a lowercase letter or digit and contain only lowercase letters, digits, "-" or "_"'
      )
  ),
  name: trimmedString(1, 80),
  path: z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value),
    z.string()
      .min(1, 'Workspace path is required')
      .max(500, 'Workspace path must be at most 500 characters')
      .refine(isAbsoluteOrHomePath, 'Workspace path must be an absolute path or start with ~/')
  ),
  when: z.preprocess(
    value => (value === undefined || value === null ? '' : typeof value === 'string' ? value.trim() : value),
    z.string().max(300)
  ).default(''),
  aliases: aliasesSchema,
  enabled: z.boolean().default(true)
});

export const assistantCwdPolicyInputSchema = z.object({
  version: z.literal(1).default(1),
  defaultCwdMode: z.enum(sideTaskDefaultCwdModes).optional(),
  defaultSideTaskCwd: optionalTrimmedString(500),
  warnOnPathMismatch: z.boolean().default(true),
  workspaces: z.array(workspaceRouteHintSchema).max(CWD_POLICY_MAX_WORKSPACES).default([]),
  extraGuidance: optionalTrimmedString(CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS),
  updatedAt: optionalTrimmedString(64)
}).superRefine((policy, ctx) => {
  const effectiveMode: SideTaskDefaultCwdMode = policy.defaultCwdMode
    ?? (policy.defaultSideTaskCwd ? 'custom' : 'inherit_main');

  if (effectiveMode === 'custom') {
    if (!policy.defaultSideTaskCwd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultSideTaskCwd'],
        message: 'defaultSideTaskCwd is required when defaultCwdMode is "custom"'
      });
    } else if (!isAbsoluteOrHomePath(policy.defaultSideTaskCwd)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultSideTaskCwd'],
        message: 'defaultSideTaskCwd must be an absolute path or start with ~/'
      });
    }
  } else if (policy.defaultSideTaskCwd && !isAbsoluteOrHomePath(policy.defaultSideTaskCwd)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultSideTaskCwd'],
      message: 'defaultSideTaskCwd must be an absolute path or start with ~/'
    });
  }

  const seen = new Set<string>();
  for (let index = 0; index < policy.workspaces.length; index += 1) {
    const workspace = policy.workspaces[index]!;
    const key = workspace.id.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workspaces', index, 'id'],
        message: `Duplicate workspace ID "${workspace.id}"`
      });
    }
    seen.add(key);
  }
});

export type AssistantCwdPolicyInput = z.input<typeof assistantCwdPolicyInputSchema>;

export function normalizeCwdPolicy(
  input: z.infer<typeof assistantCwdPolicyInputSchema>
): AssistantCwdPolicy {
  const defaultCwdMode: SideTaskDefaultCwdMode = input.defaultCwdMode
    ?? (input.defaultSideTaskCwd ? 'custom' : 'inherit_main');
  const workspaces: WorkspaceRouteHint[] = input.workspaces.map(workspace => ({
    id: workspace.id,
    name: workspace.name,
    path: workspace.path,
    when: workspace.when,
    ...(workspace.aliases?.length ? { aliases: [...workspace.aliases] } : {}),
    enabled: workspace.enabled
  }));
  return {
    version: 1,
    defaultCwdMode,
    ...(input.defaultSideTaskCwd ? { defaultSideTaskCwd: input.defaultSideTaskCwd } : {}),
    warnOnPathMismatch: input.warnOnPathMismatch,
    workspaces,
    ...(input.extraGuidance ? { extraGuidance: input.extraGuidance } : {}),
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {})
  };
}

/**
 * Safely parse a stored directory routing policy JSON payload.
 * Never throws: corrupted or schema-incompatible values fall back to DEFAULT_CWD_POLICY.
 */
export function parseStoredCwdPolicy(
  raw: string | null | undefined
): { configured: boolean; policy: AssistantCwdPolicy } {
  if (!raw?.trim()) {
    return { configured: false, policy: { ...DEFAULT_CWD_POLICY, workspaces: [] } };
  }
  try {
    const parsed = assistantCwdPolicyInputSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return { configured: false, policy: { ...DEFAULT_CWD_POLICY, workspaces: [] } };
    }
    return { configured: true, policy: normalizeCwdPolicy(parsed.data) };
  } catch {
    return { configured: false, policy: { ...DEFAULT_CWD_POLICY, workspaces: [] } };
  }
}

export function getEnabledWorkspaces(policy: AssistantCwdPolicy): WorkspaceRouteHint[] {
  return policy.workspaces.filter(workspace => workspace.enabled);
}

/**
 * Returns true when the directory routing policy differs from the built-in zero-config default
 * (`inherit_main` with no workspaces or extra guidance) and therefore warrants injecting
 * an explicit `<agentdock-directory-routing>` block.
 */
export function isCwdPolicyCustomized(policy: AssistantCwdPolicy): boolean {
  return policy.defaultCwdMode !== 'inherit_main'
    || getEnabledWorkspaces(policy).length > 0
    || Boolean(policy.extraGuidance?.trim());
}

/** Sanitize single-line text injected into `<agentdock-directory-routing>` so embedded tags/newlines cannot corrupt the block. */
function sanitizeInlineDirectoryText(value: string): string {
  return value
    .replace(/<\/?agentdock-directory-routing>/gi, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface RenderCwdPolicyOptions {
  effectiveDefaultCwd?: string;
  homeDirectory?: string;
}

/**
 * Render the `<agentdock-directory-routing>` block injected into SuperAgent on activation/changes.
 * Returns empty string when unconfigured (built-in neutral default is already covered by the main system prompt).
 */
export function renderCwdPolicyPrompt(
  policy: AssistantCwdPolicy,
  options: RenderCwdPolicyOptions = {}
): string {
  if (!isCwdPolicyCustomized(policy)) return '';

  const enabledWorkspaces = getEnabledWorkspaces(policy);
  const safeHome = sanitizeInlineDirectoryText(options.homeDirectory ?? '~') || '~';
  const safeEffective = sanitizeInlineDirectoryText(
    options.effectiveDefaultCwd
      ?? (policy.defaultCwdMode === 'custom' ? (policy.defaultSideTaskCwd ?? safeHome) : safeHome)
  );

  let defaultLine: string;
  if (policy.defaultCwdMode === 'custom') {
    defaultLine = `- Default side-task cwd when \`--cwd\` is omitted: \`${safeEffective}\` (custom default; independent from the main session's cwd).`;
  } else if (policy.defaultCwdMode === 'home') {
    defaultLine = `- Default side-task cwd when \`--cwd\` is omitted: \`${safeEffective || safeHome}\` (neutral home directory; independent from the main session's cwd).`;
  } else {
    defaultLine = `- Default side-task cwd when \`--cwd\` is omitted: inherit main session cwd${safeEffective ? ` (\`${safeEffective}\`)` : ''}. Still pass \`--cwd <abs-path>\` whenever a task targets a different repository or a neutral directory (\`~\`).`;
  }

  const usageLine = policy.defaultCwdMode === 'inherit_main'
    ? '- Pass `--cwd <abs-path>` to `agent-dock task start` / `task plan` whenever a task targets a different repository or workspace; omit `--cwd` to inherit the main session directory.'
    : '- Always pass `--cwd <abs-path>` to `agent-dock task start` / `task plan` when a task targets a specific repository or workspace; pass `--inherit-cwd` ONLY when you intentionally want to reuse the main session\'s directory.';

  const header = `Side-task working directory routing${policy.updatedAt ? ` (updated ${sanitizeInlineDirectoryText(policy.updatedAt)})` : ''}:`;
  const workspaceLines = enabledWorkspaces.map(workspace => {
    const safeName = sanitizeInlineDirectoryText(workspace.name) || workspace.id;
    const safePath = sanitizeInlineDirectoryText(workspace.path);
    const safeWhen = sanitizeInlineDirectoryText(workspace.when);
    const safeAliases = (workspace.aliases ?? [])
      .map(sanitizeInlineDirectoryText)
      .filter(Boolean);
    const aliasSuffix = safeAliases.length ? ` [aliases: ${safeAliases.join(', ')}]` : '';
    return `- \`${workspace.id}\` (${safeName}) -> \`${safePath}\`${safeWhen ? ` | When: ${safeWhen}` : ''}${aliasSuffix}`;
  });

  const safeGuidance = policy.extraGuidance ? sanitizeInlineDirectoryText(policy.extraGuidance) : '';
  return [
    '<agentdock-directory-routing>',
    header,
    defaultLine,
    usageLine,
    ...(workspaceLines.length ? ['Known workspaces & directories (in priority order):', ...workspaceLines] : []),
    ...(safeGuidance ? [`Notes: ${safeGuidance}`] : []),
    '</agentdock-directory-routing>'
  ].join('\n');
}

/**
 * Concise single-line anti-drift directory pointer appended inside `<agentdock-superagent>` on `delegate` turns.
 */
export function renderCwdPolicyReminder(
  policy: AssistantCwdPolicy | undefined,
  options: RenderCwdPolicyOptions = {}
): string {
  const effectivePolicy = policy ?? DEFAULT_CWD_POLICY;
  const enabledWorkspaces = getEnabledWorkspaces(effectivePolicy);
  const safeEffective = sanitizeInlineDirectoryText(
    options.effectiveDefaultCwd
      ?? (effectivePolicy.defaultCwdMode === 'custom' ? (effectivePolicy.defaultSideTaskCwd ?? '~') : '~')
  ) || '~';

  const workspaceHint = enabledWorkspaces.length
    ? `; known workspaces: ${enabledWorkspaces
      .slice(0, 6)
      .map(ws => `${ws.id}=${sanitizeInlineDirectoryText(ws.path)}`)
      .join(', ')}${enabledWorkspaces.length > 6 ? `, +${enabledWorkspaces.length - 6} more` : ''}`
    : '';

  if (effectivePolicy.defaultCwdMode === 'inherit_main') {
    if (!enabledWorkspaces.length && !effectivePolicy.extraGuidance?.trim()) return '';
    return `Directory routing: omitting --cwd inherits main session cwd (default); pass --cwd <abs-path> whenever targeting a different repository or neutral directory (~)${workspaceHint}.`;
  }
  if (effectivePolicy.defaultCwdMode === 'custom') {
    return `Directory routing: omitting --cwd uses default side-task cwd (${safeEffective}), NOT main session cwd; pass --cwd <abs-path> for target repos or --inherit-cwd to reuse main cwd${workspaceHint}.`;
  }
  return `Directory routing: omitting --cwd uses neutral default (${safeEffective}), NOT main session cwd; pass --cwd <abs-path> for target repos or --inherit-cwd only to reuse main cwd${workspaceHint}.`;
}

/** Generate a CLI-safe workspace ID slug from a display name or folder basename, ensuring uniqueness. */
export function slugifyWorkspaceId(
  name: string,
  existingIds: readonly string[] = [],
  fallback = 'workspace'
): string {
  const baseRaw = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 42);
  const base = baseRaw && WORKSPACE_ROUTE_ID_PATTERN.test(baseRaw) ? baseRaw : fallback;
  const taken = new Set(existingIds.map(id => id.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base.slice(0, 44)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${fallback}-${Date.now().toString(36).slice(-4)}`;
}
