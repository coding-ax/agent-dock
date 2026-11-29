import { z } from 'zod';

export const executionEngines = ['acpx', 'herder'] as const;
export type ExecutionEngineId = (typeof executionEngines)[number];

export const DEFAULT_EXECUTION_ENGINE: ExecutionEngineId = 'acpx';

export const EXECUTION_ENGINE_CONFIG_KEY = 'execution.engine.config';

export function isExecutionEngineId(value: unknown): value is ExecutionEngineId {
  return value === 'acpx' || value === 'herder';
}

export type ExternalSessionImportMode = 'acp' | 'herder-pane' | 'none';
export type SystemPromptChannel = 'native' | 'cli-flag' | 'first-turn-prefix';
export type HerdrLaunchMode = 'herdr-native' | 'pane-shell';

/**
 * Runtime metadata persisted per session for non-default or stateful execution engines
 * (e.g. Herdr workspace/pane binding, native CLI session ID, transcript sidecar source).
 */
export interface SessionEngineMeta {
  paneId?: string;
  workspaceId?: string;
  tabId?: string;
  agentName?: string;
  agentKind?: string;
  launchMode?: HerdrLaunchMode;
  nativeSessionId?: string;
  herdrSession?: string;
  socketPath?: string;
  transcriptSource?: string;
  transcriptPath?: string;
  blocked?: boolean;
  blockedReason?: string;
}

export const sessionEngineMetaSchema = z.object({
  paneId: z.string().optional(),
  workspaceId: z.string().optional(),
  tabId: z.string().optional(),
  agentName: z.string().optional(),
  agentKind: z.string().optional(),
  launchMode: z.enum(['herdr-native', 'pane-shell']).optional(),
  nativeSessionId: z.string().optional(),
  herdrSession: z.string().optional(),
  socketPath: z.string().optional(),
  transcriptSource: z.string().optional(),
  transcriptPath: z.string().optional(),
  blocked: z.boolean().optional(),
  blockedReason: z.string().optional()
});

/**
 * Capability matrix exposed on every session so Web UI and Lark adapters can
 * gracefully degrade features unsupported by the active execution engine.
 */
export interface EngineCapabilities {
  engine: ExecutionEngineId;
  /** Structured tool_call / tool_result cards (full in ACPX or when JSONL sidecar is active). */
  structuredTools: boolean;
  /** Structured thinking stream (full in ACPX or when JSONL sidecar is active). */
  thinkingStream: boolean;
  /** Protocol-level pre-tool permission interception & ToolRiskPolicy regex gate. */
  interactiveApproval: boolean;
  /** Dynamic model catalog discovery over ACP. */
  dynamicModels: boolean;
  /** Mid-session live model switching without restarting the session. */
  liveModelSwitch: boolean;
  /** Mid-session live reasoning effort switching without restarting the session. */
  liveReasoningSwitch: boolean;
  /** Accurate token / TPS / cost usage metrics. */
  usageMetrics: boolean;
  /** Direct attachment of Web TerminalPanel to the real Agent PTY. */
  liveTerminalAttach: boolean;
  /** Native session resume support. */
  sessionResume: boolean;
  /** Mid-turn interrupt support (ACP cancel or Herdr send_keys esc/ctrl+c). */
  midTurnInterrupt: boolean;
  externalSessionImport: ExternalSessionImportMode;
  systemPromptChannel: SystemPromptChannel;
  /** True when a Herdr session is enhanced by a structured JSONL transcript sidecar. */
  transcriptSidecarActive: boolean;
  /** Effective read-plane descriptor (e.g. 'acp', 'claude-jsonl', 'codex-jsonl', 'antigravity-jsonl', 'pty'). */
  effectiveReadMode: string;
}

export interface HerdrEngineSettings {
  /** Optional explicit Unix socket path; empty uses default (~/.config/herdr/herdr.sock or named session socket). */
  socketPath: string;
  /** Optional named Herdr session (`herdr --session <name>`). Empty shares default `~/.config/herdr/herdr.sock`. */
  sessionName: string;
  /** Binary path or command name for `herdr` CLI; defaults to `'herdr'`. */
  binaryPath: string;
  /** Enable pluggable local JSONL transcript sidecar readers (Claude/Codex/Antigravity/Gemini/OpenCode); defaults to true. */
  enableTranscriptSidecar: boolean;
  /** Automatically launch headless `herdr server` when the socket is unreachable; defaults to true. */
  autoStartServer: boolean;
}

export interface ExecutionEngineSettings {
  defaultEngine: ExecutionEngineId;
  herder: HerdrEngineSettings;
}

export const DEFAULT_HERDR_ENGINE_SETTINGS: HerdrEngineSettings = {
  socketPath: '',
  sessionName: '',
  binaryPath: 'herdr',
  enableTranscriptSidecar: true,
  autoStartServer: true
};

export const DEFAULT_EXECUTION_ENGINE_SETTINGS: ExecutionEngineSettings = {
  defaultEngine: DEFAULT_EXECUTION_ENGINE,
  herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS }
};

export const herdrEngineSettingsSchema = z.object({
  socketPath: z.string().default(''),
  sessionName: z.string().default(''),
  binaryPath: z.string().trim().min(1).default('herdr'),
  enableTranscriptSidecar: z.boolean().default(true),
  autoStartServer: z.boolean().default(true)
});

export const executionEngineSettingsSchema = z.object({
  defaultEngine: z.enum(executionEngines).default(DEFAULT_EXECUTION_ENGINE),
  herder: herdrEngineSettingsSchema.default(DEFAULT_HERDR_ENGINE_SETTINGS)
});

export interface HerdrCliSupportInfo {
  agentId: string;
  herdrKind: string;
  displayName: string;
  cliCommands: string[];
  installed: boolean;
  launchMode?: HerdrLaunchMode;
  hasTranscriptSidecar: boolean;
  transcriptAdapterId?: string;
  transcriptAdapterName?: string;
  systemPromptChannel: SystemPromptChannel;
}

export type HerdrBinarySource = 'configured' | 'system' | 'managed' | 'none';

export type HerdrInstallPhase =
  | 'idle'
  | 'resolving'
  | 'downloading'
  | 'extracting'
  | 'verifying'
  | 'completed'
  | 'failed';

export interface HerdrInstallState {
  phase: HerdrInstallPhase;
  inProgress: boolean;
  /** Monotonic 0–100 progress indicator when known. */
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  targetVersion?: string;
  installedPath?: string;
  installedVersion?: string;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface HerdrProbeStatus {
  checkedAt: string;
  binaryPath: string;
  /** Actual executable path on disk when discovered (e.g. ~/.agentdock/bin/herdr or /opt/homebrew/bin/herdr). */
  resolvedBinaryPath?: string;
  /** Where the binary was discovered from. */
  binarySource: HerdrBinarySource;
  /** AgentDock-managed binary destination path (e.g. ~/.agentdock/bin/herdr). */
  managedBinaryPath: string;
  /** True when one-click automatic installation is supported on this host OS/architecture. */
  canAutoInstall: boolean;
  /** Explanation when automatic installation is unavailable on this platform. */
  autoInstallReason?: string;
  /** Latest known in-memory installation state (idle / resolving / downloading / extracting / verifying / completed / failed). */
  installState?: HerdrInstallState;
  binaryFound: boolean;
  binaryVersion?: string;
  socketPath: string;
  sessionName?: string;
  isolationMode: 'shared' | 'isolated' | 'custom';
  socketExists: boolean;
  reachable: boolean;
  serverVersion?: string;
  protocolVersion?: number;
  activeAgentCount?: number;
  error?: string;
}

export interface ExecutionEngineDescriptor {
  id: ExecutionEngineId;
  name: string;
  capabilities: EngineCapabilities;
}

export interface ExecutionEngineOverview {
  settings: ExecutionEngineSettings;
  engines: ExecutionEngineDescriptor[];
  herderStatus: HerdrProbeStatus;
  supportedClis: HerdrCliSupportInfo[];
  transcriptAdapters: Array<{ id: string; displayName: string; agentIds: string[] }>;
}

/**
 * Returns true if the transcriptSource identifies a structured sidecar reader
 * (as opposed to `'none'`, `'pty'`, or empty).
 */
export function isStructuredTranscriptSource(source?: string | null): boolean {
  if (!source) return false;
  const normalized = source.trim().toLowerCase();
  return Boolean(normalized) && normalized !== 'none' && normalized !== 'pty';
}

/**
 * Computes the effective EngineCapabilities matrix for a session based on its
 * locked execution engine and live metadata (e.g. whether a JSONL sidecar attached).
 */
export function resolveEngineCapabilities(
  engine: ExecutionEngineId = DEFAULT_EXECUTION_ENGINE,
  meta?: SessionEngineMeta | null,
  options?: { agentId?: string }
): EngineCapabilities {
  if (engine === 'acpx') {
    return {
      engine: 'acpx',
      structuredTools: true,
      thinkingStream: true,
      interactiveApproval: true,
      dynamicModels: true,
      liveModelSwitch: true,
      liveReasoningSwitch: true,
      usageMetrics: true,
      liveTerminalAttach: false,
      sessionResume: true,
      midTurnInterrupt: true,
      externalSessionImport: 'acp',
      systemPromptChannel: 'native',
      transcriptSidecarActive: false,
      effectiveReadMode: 'acp'
    };
  }
  const sidecarActive = isStructuredTranscriptSource(meta?.transcriptSource);
  const agentId = (options?.agentId ?? meta?.agentKind ?? '').trim().toLowerCase();
  const systemPromptChannel: SystemPromptChannel = (agentId === 'claude' || agentId === 'omp') ? 'cli-flag' : 'first-turn-prefix';
  return {
    engine: 'herder',
    structuredTools: sidecarActive,
    thinkingStream: sidecarActive,
    interactiveApproval: false,
    dynamicModels: false,
    liveModelSwitch: false,
    liveReasoningSwitch: false,
    usageMetrics: sidecarActive,
    liveTerminalAttach: true,
    sessionResume: true,
    midTurnInterrupt: true,
    externalSessionImport: 'herder-pane',
    systemPromptChannel,
    transcriptSidecarActive: sidecarActive,
    effectiveReadMode: sidecarActive ? meta!.transcriptSource! : 'pty'
  };
}

/**
 * Three-level engine inheritance:
 * 1) Explicit per-session engine (locked on creation)
 * 2) Per-Agent override (`AgentConfig.engine`)
 * 3) Global default (`ExecutionEngineSettings.defaultEngine`, defaulting to `'acpx'`)
 */
export function resolveEffectiveEngine(input: {
  sessionEngine?: ExecutionEngineId | null;
  agentEngine?: ExecutionEngineId | null;
  defaultEngine?: ExecutionEngineId | null;
}): ExecutionEngineId {
  if (isExecutionEngineId(input.sessionEngine)) return input.sessionEngine;
  if (isExecutionEngineId(input.agentEngine)) return input.agentEngine;
  if (isExecutionEngineId(input.defaultEngine)) return input.defaultEngine;
  return DEFAULT_EXECUTION_ENGINE;
}

export function normalizeExecutionEngineSettings(raw: unknown, fallback: ExecutionEngineSettings = DEFAULT_EXECUTION_ENGINE_SETTINGS): ExecutionEngineSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      defaultEngine: fallback.defaultEngine,
      herder: { ...fallback.herder }
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawHerder = obj.herder && typeof obj.herder === 'object' ? obj.herder as Record<string, unknown> : {};
  const defaultEngine = isExecutionEngineId(obj.defaultEngine) ? obj.defaultEngine : fallback.defaultEngine;
  const socketPath = typeof rawHerder.socketPath === 'string' ? rawHerder.socketPath.trim() : fallback.herder.socketPath;
  const sessionName = typeof rawHerder.sessionName === 'string'
    ? rawHerder.sessionName.trim().replace(/[^A-Za-z0-9._-]/g, '')
    : fallback.herder.sessionName;
  const binaryPath = typeof rawHerder.binaryPath === 'string' && rawHerder.binaryPath.trim()
    ? rawHerder.binaryPath.trim()
    : fallback.herder.binaryPath;
  const enableTranscriptSidecar = typeof rawHerder.enableTranscriptSidecar === 'boolean'
    ? rawHerder.enableTranscriptSidecar
    : fallback.herder.enableTranscriptSidecar;
  const autoStartServer = typeof rawHerder.autoStartServer === 'boolean'
    ? rawHerder.autoStartServer
    : fallback.herder.autoStartServer;
  return {
    defaultEngine,
    herder: {
      socketPath,
      sessionName,
      binaryPath,
      enableTranscriptSidecar,
      autoStartServer
    }
  };
}
