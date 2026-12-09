import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createAcpRuntime, createAgentRegistry, createRuntimeStore, type AcpRuntime, type AcpRuntimeEnsureInput, type AcpRuntimeHandle, type AcpRuntimeStatus } from 'acpx/runtime';
import type { AgentConfig, ExecutionEngineId } from '@agent-dock/agent-dock-shared';
import { buildAcpxSessionOptions, computeAgentExternalConfigFingerprint } from '@agent-dock/agent-dock-acp-client';

const run = promisify(execFile);
export const ACP_MODEL_PROBE_TIMEOUT_MS = 30_000;
export const ACP_MODEL_POSITIVE_CACHE_TTL_MS = 5 * 60_000;
/** 失败/超时结果负缓存 TTL（原 15s 过短易反复触发卡死探测，#26 提升至 90s）。 */
export const ACP_MODEL_NEGATIVE_CACHE_TTL_MS = 90_000;
/** 全局跨 Agent 并发冷探测上限，防止打开设置/连续切页拉起子进程风暴（#26）。 */
export const ACP_MODEL_PROBE_MAX_CONCURRENCY = 2;
/** 同一 Agent 连续超时达到阈值后开启熔断冷却窗口，期间直接回退上次成功缓存或备用列表。 */
export const ACP_MODEL_BREAKER_THRESHOLD = 2;
export const ACP_MODEL_BREAKER_COOLDOWN_MS = 120_000;
const ACP_PROBE_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface AgentModel { id: string; name: string }
export interface AgentModelsResult { models: AgentModel[]; defaultModel?: string; reasoningEfforts: AgentModel[]; defaultReasoningEffort?: string; source?: 'acp' | 'cli' | 'agent'; warning?: string }

export class AgentModelProbeTimeoutError extends Error {
  constructor(readonly phase: 'ensureSession' | 'getStatus' | 'close', readonly timeoutMs: number) {
    super(`Agent model probe ${phase} timed out after ${timeoutMs}ms`);
    this.name = 'AgentModelProbeTimeoutError';
  }
}

export function agentModelProbeWarning(error: unknown): string {
  if (error instanceof AgentModelProbeTimeoutError) return 'Agent 配置读取超时，暂时使用备用信息，可重新读取。';
  const detail = error && typeof error === 'object' && 'data' in error ? (error as { data: unknown }).data : undefined;
  if (typeof detail === 'string' && detail.includes('failed to load configuration')) {
    return 'Agent 配置加载失败，请检查配置格式与 CLI 版本是否兼容后重新读取。';
  }
  return '未能通过 ACP 读取 Agent 配置，暂时使用备用信息，可重新读取。';
}

export async function withAgentModelProbeTimeout<T>(phase: AgentModelProbeTimeoutError['phase'], timeoutMs: number, operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AgentModelProbeTimeoutError(phase, timeoutMs)), timeoutMs);
  });
  // 超时后若底层 operation 晚到拒绝，避免冒泡为 UnhandledPromiseRejection。
  void operation.catch(() => undefined);
  try { return await Promise.race([operation, timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

class ProbeConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(task: () => Promise<T>, maxOverride?: number): Promise<T> {
    const limit = Math.max(1, maxOverride ?? this.maxConcurrency);
    if (this.active >= limit) {
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  resetForTests(): void {
    this.active = 0;
    this.queue.length = 0;
  }
}

const probeLimiter = new ProbeConcurrencyLimiter(ACP_MODEL_PROBE_MAX_CONCURRENCY);

const cliCommands: Record<string, { command: string; args: string[]; parse(output: string): AgentModel[] }> = {
  cursor: {
    command: 'cursor-agent', args: ['--list-models'],
    parse: output => output.split(/\r?\n/).flatMap(line => {
      const match = line.trim().match(/^(\S+)\s+-\s+(.+)$/);
      return match ? [{ id: match[1]!, name: match[2]!.replace(/\s+\(default\)$/, '') }] : [];
    })
  },
  trae: { command: 'traecli', args: ['models'], parse: parseModelIds },
  opencode: { command: 'opencode', args: ['models'], parse: parseModelIds },
  pi: {
    command: 'pi', args: ['--list-models'],
    parse: output => output.split(/\r?\n/).slice(1).flatMap(line => {
      const match = line.trim().match(/^(\S+)\s+(\S+)\s+/);
      return match ? [{ id: `${match[1]}/${match[2]}`, name: match[2]! }] : [];
    })
  }
};

function parseModelIds(output: string): AgentModel[] {
  return output.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/\s/.test(line) && !line.startsWith('[')).map(id => ({ id, name: id }));
}

export function modelsFromAcpStatus(status: AcpRuntimeStatus | undefined): AgentModelsResult | undefined {
  if (!status) return undefined;
  const configOptions = Array.isArray(status.details?.configOptions) ? status.details.configOptions as Array<Record<string, any>> : [];
  const modelOption = configOptions.find(option => option.id === 'model' || option.category === 'model');
  const reasoningOption = configOptions.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
  const names = new Map<string, string>();
  for (const option of Array.isArray(modelOption?.options) ? modelOption.options : []) {
    // 同一 model id 可能带多个别名（如 "xxx[1M]" 与 "xxx"）。保留首个名称，
    // 后续同 id 项不得覆盖，否则列表里的名字会随探测顺序漂移。
    if (typeof option?.value === 'string' && !names.has(option.value)) {
      names.set(option.value, typeof option.name === 'string' ? option.name : option.value);
    }
  }
  const reasoningEfforts = (Array.isArray(reasoningOption?.options) ? reasoningOption.options : []).flatMap((option: any) => typeof option?.value === 'string' ? [{ id: option.value, name: typeof option.name === 'string' ? option.name : option.value }] : []);
  // availableModelIds 也可能重复上报同一 id；去重避免下拉出现两行完全同值的选项。
  const ids = [...new Set(status.models?.availableModelIds?.length ? status.models.availableModelIds : [...names.keys()])];
  if (!ids.length && !status.models?.currentModelId && !reasoningEfforts.length) return undefined;
  return {
    models: ids.map(id => ({ id, name: names.get(id) ?? id })),
    ...(status.models?.currentModelId ? { defaultModel: status.models.currentModelId } : {}),
    reasoningEfforts,
    ...(typeof reasoningOption?.currentValue === 'string' ? { defaultReasoningEffort: reasoningOption.currentValue } : {}),
    source: 'acp'
  };
}

export async function shutdownProbeRuntime(runtime: AcpRuntime, timeoutMs = ACP_PROBE_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  if (typeof runtime.shutdown !== 'function') return;
  await withAgentModelProbeTimeout('close', timeoutMs, Promise.resolve(runtime.shutdown())).catch(() => undefined);
}

export async function probeModelsThroughAcpRuntime(runtime: AcpRuntime, input: AcpRuntimeEnsureInput, timeoutMs = ACP_MODEL_PROBE_TIMEOUT_MS): Promise<AgentModelsResult | undefined> {
  let handle: AcpRuntimeHandle | undefined;
  let abandoned = false;
  const close = (target: AcpRuntimeHandle) => withAgentModelProbeTimeout('close', Math.min(timeoutMs, ACP_PROBE_SHUTDOWN_TIMEOUT_MS),
    runtime.close({ handle: target, reason: 'AgentDock model discovery', discardPersistentState: true })).catch(() => undefined);
  const pending = runtime.ensureSession(input);
  // A Promise timeout does not cancel its operation. A late successful ensure
  // must still close its child, even after the HTTP request has returned.
  void pending.then(result => { if (abandoned) return close(result); }, () => undefined);
  try {
    handle = await withAgentModelProbeTimeout('ensureSession', timeoutMs, pending);
    const status = runtime.getStatus
      ? await withAgentModelProbeTimeout('getStatus', timeoutMs, Promise.resolve(runtime.getStatus({ handle })))
      : undefined;
    return modelsFromAcpStatus(status);
  } finally {
    abandoned = true;
    if (handle) await close(handle);
    // 无论 ensureSession 是否超时未返回 handle，显式关闭整个临时 probe runtime，
    // 立即终止其持有的子进程连接，避免删掉 stateDir 后留下孤儿子进程（#26）。
    await shutdownProbeRuntime(runtime, Math.min(timeoutMs, ACP_PROBE_SHUTDOWN_TIMEOUT_MS));
  }
}

async function discoverThroughAcp(agent: AgentConfig, model?: string): Promise<AgentModelsResult | undefined> {
  const stateDir = await mkdtemp(join(tmpdir(), 'agentdock-models-'));
  const runtime = createAcpRuntime({
    cwd: agent.cwd ?? process.cwd(),
    sessionStore: createRuntimeStore({ stateDir }),
    agentRegistry: createAgentRegistry({ overrides: { [agent.id]: [agent.command, ...agent.args] } }),
    permissionMode: agent.permissionMode === 'full-trust' ? 'approve-all' : agent.permissionMode === 'deny-all' ? 'deny-all' : 'approve-reads',
    nonInteractivePermissions: 'fail',
    timeoutMs: Math.min(agent.timeout * 1000, ACP_MODEL_PROBE_TIMEOUT_MS)
  });
  try {
    return await probeModelsThroughAcpRuntime(runtime, { sessionKey: `agentdock-model-probe-${crypto.randomUUID()}`, agent: agent.id, mode: 'oneshot', cwd: agent.cwd ?? process.cwd(), sessionOptions: buildAcpxSessionOptions({ ...agent, model: model ?? agent.model }) });
  } finally {
    await shutdownProbeRuntime(runtime);
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function discoverThroughCli(agentId: string, agentEnv?: Record<string, string>): Promise<AgentModel[]> {
  const definition = cliCommands[agentId];
  if (!definition) return [];
  const env = agentEnv && Object.keys(agentEnv).length ? { ...process.env, ...agentEnv } : process.env;
  const { stdout } = await run(definition.command, definition.args, { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, env });
  return definition.parse(stdout);
}

export function agentModelsCacheKey(agent: AgentConfig, model?: string, engine: ExecutionEngineId = 'acpx'): string {
  // Environment values may contain secrets; keep only their digest in cache keys.
  return createHash('sha256').update(JSON.stringify({
    id: agent.id, engine, command: agent.command, args: agent.args, version: agent.version,
    cwd: agent.cwd ?? process.cwd(), env: Object.entries(agent.env).sort(([a], [b]) => a.localeCompare(b)),
    configuredModel: agent.model, extraModels: agent.extraModels ?? [], model, permissionMode: agent.permissionMode, timeout: agent.timeout
  })).digest('hex');
}

export function modelsFromConfigOptions(configOptions: Array<Record<string, any>>, extraModels?: string[]): AgentModelsResult | undefined {
  const modelOption = configOptions.find(option => option.id === 'model' || option.category === 'model');
  const reasoningOption = configOptions.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
  const names = new Map<string, string>();
  for (const option of Array.isArray(modelOption?.options) ? modelOption.options : []) {
    if (typeof option?.value === 'string' && !names.has(option.value)) {
      names.set(option.value, typeof option.name === 'string' ? option.name : option.value);
    }
  }
  const reasoningEfforts = (Array.isArray(reasoningOption?.options) ? reasoningOption.options : []).flatMap((option: any) => typeof option?.value === 'string' ? [{ id: option.value, name: typeof option.name === 'string' ? option.name : option.value }] : []);
  const currentModelId = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
  const ids = [...names.keys()];
  if (!ids.length && !currentModelId && !reasoningEfforts.length) return undefined;
  const models = ids.map(id => ({ id, name: names.get(id) ?? id }));
  if (extraModels?.length) {
    const seen = new Set(models.map(item => item.id));
    for (const id of extraModels) {
      if (id && !seen.has(id)) {
        seen.add(id);
        models.push({ id, name: id });
      }
    }
  }
  return {
    models,
    ...(currentModelId ? { defaultModel: currentModelId } : {}),
    reasoningEfforts,
    ...(typeof reasoningOption?.currentValue === 'string' ? { defaultReasoningEffort: reasoningOption.currentValue } : {}),
    source: 'acp'
  };
}

const cache = new Map<string, { agentId: string; expiresAt: number; value: AgentModelsResult; externalFingerprint?: string }>();
/** 最近一次成功 ACP 探测结果的备份，熔断或短暂超时时优先返回可用模型目录。 */
const lastGoodCache = new Map<string, { agentId: string; value: AgentModelsResult; externalFingerprint?: string }>();
/** 按 agent.id 记录连续超时次数与熔断截止时间戳。 */
const probeBreakers = new Map<string, { consecutiveTimeouts: number; openUntil: number }>();
// 同一个 (agent, model) 的并发探测合流（single-flight），避免连切模型或并发打开页面时
// 同时拉起多个重复的 oneshot CLI 子进程抢 CPU。
const inFlight = new Map<string, Promise<AgentModelsResult>>();

export function invalidateAgentModelsCache(agentId?: string): void {
  if (!agentId) {
    cache.clear();
    lastGoodCache.clear();
    probeBreakers.clear();
    return;
  }
  for (const [key, entry] of cache.entries()) {
    if (entry.agentId === agentId) cache.delete(key);
  }
  for (const [key, entry] of lastGoodCache.entries()) {
    if (entry.agentId === agentId) lastGoodCache.delete(key);
  }
  probeBreakers.delete(agentId);
}

export function seedAgentModelsCache(
  agent: AgentConfig,
  model: string | undefined,
  configOptions: Array<Record<string, any>> | undefined,
  nowMs = Date.now(),
  externalFingerprint?: string
): AgentModelsResult | undefined {
  if (!Array.isArray(configOptions) || !configOptions.length) return undefined;
  const parsed = modelsFromConfigOptions(configOptions, agent.extraModels);
  if (!parsed) return undefined;
  const expiresAt = nowMs + ACP_MODEL_POSITIVE_CACHE_TTL_MS;
  const key = agentModelsCacheKey(agent, model);
  cache.set(key, { agentId: agent.id, expiresAt, value: parsed, externalFingerprint });
  lastGoodCache.set(key, { agentId: agent.id, value: parsed, externalFingerprint });
  probeBreakers.delete(agent.id);
  if (model) {
    const baseKey = agentModelsCacheKey(agent, undefined);
    const existingBase = cache.get(baseKey);
    if (!existingBase || (externalFingerprint && existingBase.externalFingerprint && existingBase.externalFingerprint !== externalFingerprint)) {
      cache.set(baseKey, { agentId: agent.id, expiresAt, value: parsed, externalFingerprint });
    }
    const existingGood = lastGoodCache.get(baseKey);
    if (!existingGood || (externalFingerprint && existingGood.externalFingerprint && existingGood.externalFingerprint !== externalFingerprint)) {
      lastGoodCache.set(baseKey, { agentId: agent.id, value: parsed, externalFingerprint });
    }
  }
  return parsed;
}

/**
 * 同步读取已缓存的模型探测结果，不触发任何冷启动子进程探测。
 * 供模型路由策略健康检查（GET /api/assistant/routing-policy）与派活期陈旧模型降级使用。
 */
export function getCachedAgentModels(
  agent: AgentConfig,
  model?: string,
  engine: ExecutionEngineId = agent.engine ?? 'acpx',
  nowMs = Date.now()
): AgentModelsResult | undefined {
  const keys = model
    ? [agentModelsCacheKey(agent, model, engine), agentModelsCacheKey(agent, undefined, engine)]
    : [agentModelsCacheKey(agent, undefined, engine)];
  for (const key of keys) {
    const entry = cache.get(key);
    if (entry && entry.expiresAt > nowMs && entry.value.models.length > 0) {
      return entry.value;
    }
  }
  for (const key of keys) {
    const good = lastGoodCache.get(key);
    if (good && good.value.models.length > 0) {
      return good.value;
    }
  }
  // 回退：同 agentId 下任意仍有效的缓存目录（例如仅按某具体模型探测过一次）。
  for (const entry of cache.values()) {
    if (entry.agentId === agent.id && entry.expiresAt > nowMs && entry.value.models.length > 0) {
      return entry.value;
    }
  }
  for (const good of lastGoodCache.values()) {
    if (good.agentId === agent.id && good.value.models.length > 0) {
      return good.value;
    }
  }
  return undefined;
}

export interface DiscoverAgentModelsOptions {
  /** 从活跃会话内存复用 configOptions，命中时跳过冷启动子进程探测（#26）。 */
  getActiveConfigOptions?: () => Promise<Array<Record<string, any>> | undefined> | Array<Record<string, any>> | undefined;
  /** 测试注入用：替换外部网关配置文件指纹，验证网关切换后自动失效缓存。 */
  externalConfigFingerprint?: string;
  /** 测试注入用：替换真实冷探测实现。 */
  probeAcp?: (agent: AgentConfig, model?: string) => Promise<AgentModelsResult | undefined>;
  /** 测试注入用：替换 CLI 兜底探测实现。 */
  probeCli?: (agentId: string, agentEnv?: Record<string, string>) => Promise<AgentModel[]>;
  /** 测试注入用：自定义时钟。 */
  now?: () => number;
  /** 测试注入用：自定义并发上限。 */
  maxConcurrency?: number;
}

export function resetAgentModelsProbeStateForTests(): void {
  cache.clear();
  lastGoodCache.clear();
  probeBreakers.clear();
  inFlight.clear();
  probeLimiter.resetForTests();
}

function mergeExtraModels(value: AgentModelsResult, extraModels?: string[]): AgentModelsResult {
  if (!extraModels?.length) return value;
  const seen = new Set(value.models.map(m => m.id));
  const extras = extraModels
    .filter(id => id && !seen.has(id))
    .map(id => ({ id, name: id }));
  return extras.length ? { ...value, models: [...value.models, ...extras] } : value;
}

export async function discoverAgentModels(
  agent: AgentConfig,
  model?: string,
  forceRefresh = false,
  engine: ExecutionEngineId = 'acpx',
  options: DiscoverAgentModelsOptions = {}
): Promise<AgentModelsResult> {
  const now = options.now ?? Date.now;
  const externalFingerprint = options.externalConfigFingerprint
    ?? await computeAgentExternalConfigFingerprint(agent).catch(() => undefined);
  const cacheKey = agentModelsCacheKey(agent, model, engine);
  const cached = cache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > now()) {
    if (!cached.externalFingerprint && externalFingerprint) {
      cached.externalFingerprint = externalFingerprint;
    }
    if (!externalFingerprint || !cached.externalFingerprint || cached.externalFingerprint === externalFingerprint) {
      return cached.value;
    }
    // 外部网关/配置文件发生变化（如 Magpie 切网关或更新插件目录）：立即失效陈旧缓存与熔断器。
    cache.delete(cacheKey);
    probeBreakers.delete(agent.id);
  }

  // 若已有活跃会话内存缓存了该 Agent 的 configOptions，非强制刷新时直接复用，免去冷启动子进程（#26）。
  if (!forceRefresh && engine !== 'herder' && options.getActiveConfigOptions) {
    const liveOptions = await Promise.resolve(options.getActiveConfigOptions()).catch(() => undefined);
    const seeded = seedAgentModelsCache(agent, model, liveOptions, now(), externalFingerprint);
    if (seeded) return seeded;
  }

  const flightKey = forceRefresh ? `${cacheKey}:refresh` : `${cacheKey}:${externalFingerprint ?? ''}`;
  const existing = inFlight.get(flightKey);
  if (existing) return existing;

  const probeAcp = options.probeAcp ?? discoverThroughAcp;
  const probeCli = options.probeCli ?? discoverThroughCli;

  const pending = (async (): Promise<AgentModelsResult> => {
    let value: AgentModelsResult | undefined;
    let warning: string | undefined;
    const goodEntry = lastGoodCache.get(cacheKey);
    const usableGood = goodEntry && (!externalFingerprint || !goodEntry.externalFingerprint || goodEntry.externalFingerprint === externalFingerprint)
      ? goodEntry.value
      : undefined;
    // Herdr 引擎直驱原生 CLI，跳过 ACP 探测：直接走 CLI 探测 + extraModels + 允许自由输入模型 ID。
    if (engine !== 'herder') {
      const breaker = probeBreakers.get(agent.id);
      if (!forceRefresh && breaker && breaker.openUntil > now()) {
        warning = 'Agent 配置探测连续超时，已暂缓自动探测并优先使用缓存/备用信息，稍后可手动重新读取。';
        if (usableGood) value = { ...usableGood };
      } else {
        try {
          value = await probeLimiter.run(() => probeAcp(agent, model), options.maxConcurrency);
          if (value?.models.length || value?.reasoningEfforts.length || value?.defaultModel) {
            probeBreakers.delete(agent.id);
          }
        } catch (error) {
          warning = agentModelProbeWarning(error);
          if (error instanceof AgentModelProbeTimeoutError) {
            const prev = probeBreakers.get(agent.id);
            const consecutiveTimeouts = (prev?.consecutiveTimeouts ?? 0) + 1;
            const openUntil = consecutiveTimeouts >= ACP_MODEL_BREAKER_THRESHOLD
              ? now() + ACP_MODEL_BREAKER_COOLDOWN_MS
              : 0;
            probeBreakers.set(agent.id, { consecutiveTimeouts, openUntil });
          }
          if (usableGood) value = { ...usableGood };
        }
      }
    }
    if (!value?.models.length) {
      try {
        const models = await probeCli(agent.id, agent.env);
        if (models.length) value = { models, ...(agent.model ? { defaultModel: agent.model } : {}), reasoningEfforts: value?.reasoningEfforts ?? [], ...(value?.defaultReasoningEffort ? { defaultReasoningEffort: value.defaultReasoningEffort } : {}), source: 'cli' };
      } catch { /* Fall through to the Agent's configured default. */ }
    }
    value ??= { models: [], ...(agent.model ? { defaultModel: agent.model } : {}), reasoningEfforts: [], source: 'agent' };
    // Merge user-supplied extra models (e.g. reverse-proxied models not advertised
    // by the provider's /models endpoint). Existing IDs take precedence to keep
    // their display names; extra models fall back to using the ID as the name.
    value = mergeExtraModels(value, agent.extraModels);
    if (value.source === 'acp' && !warning) {
      lastGoodCache.set(cacheKey, { agentId: agent.id, value, externalFingerprint });
    }
    if (warning) value = { ...value, warning };
    const ttlMs = value.source === 'acp' && !warning ? ACP_MODEL_POSITIVE_CACHE_TTL_MS : ACP_MODEL_NEGATIVE_CACHE_TTL_MS;
    cache.set(cacheKey, { agentId: agent.id, expiresAt: now() + ttlMs, value, externalFingerprint });
    return value;
  })();
  inFlight.set(flightKey, pending);
  try { return await pending; }
  finally { if (inFlight.get(flightKey) === pending) inFlight.delete(flightKey); }
}
