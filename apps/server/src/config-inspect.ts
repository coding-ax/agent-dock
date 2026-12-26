import type { FastifyInstance } from 'fastify';
import {
  envCategories,
  envScopes,
  EXECUTION_ENGINE_CONFIG_KEY,
  formatEnvInspectionText,
  inspectEnvRegistry,
  isEnvCategory,
  isEnvScope,
  normalizeExecutionEngineSettings,
  RuntimeError,
  type ConfigRepository,
  type EnvCategory,
  type EnvInspectOverrideContext,
  type EnvInspectionReport,
  type EnvScope,
  type StartupFlagSource
} from '@agent-dock/agent-dock-shared';
import { readLarkConfigs } from './lark/config.js';
import type { SelfUpdateService } from './self-update.js';
import { callDaemon, requireDaemon } from './session-cli.js';
import { normalizePublicUrl, publicUrlConfigKey } from './share-link.js';
import type { VerifiedWebToken } from './web-access.js';

export interface ConfigInspectQueryInput {
  category?: string | string[];
  scope?: string | string[];
  onlySet?: boolean | string;
  includeInternal?: boolean | string;
  includeOutbound?: boolean | string;
  includeDeprecated?: boolean | string;
  all?: boolean | string;
}

export interface ConfigInspectCliOptions {
  json?: boolean;
  category?: string[];
  scope?: string[];
  onlySet?: boolean;
  includeInternal?: boolean;
  includeOutbound?: boolean;
  includeDeprecated?: boolean;
  all?: boolean;
  daemon?: boolean;
}

export interface ParsedConfigInspectFilters {
  category?: EnvCategory[];
  scope?: EnvScope[];
  onlySet: boolean;
  includeInternal: boolean;
  includeOutbound: boolean;
  includeDeprecated: boolean;
}

export interface ConfigInspectResponse extends EnvInspectionReport {
  ok: true;
  mode: 'local' | 'daemon';
}

export interface ConfigInspectRoutesOptions {
  env?: NodeJS.ProcessEnv;
  webAuthEnabled?: boolean;
  config?: ConfigRepository;
  selfUpdate?: Pick<SelfUpdateService, 'getPolicy'>;
  listeningDisabledSource?: StartupFlagSource;
  localOnlySource?: StartupFlagSource;
}

export interface ConfigInspectCliDeps {
  env?: NodeJS.ProcessEnv;
  context?: EnvInspectOverrideContext;
  call?: <T>(path: string, method: 'GET') => Promise<T>;
}

function splitListOption(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items
    .flatMap(entry => entry.split(','))
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
}

function parseTruthyFlag(raw: boolean | string | undefined): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/** 校验并规范化 CLI / HTTP 诊断查询过滤参数。 */
export function parseConfigInspectFilters(input: ConfigInspectQueryInput = {}): ParsedConfigInspectFilters {
  const rawCategories = splitListOption(input.category);
  const categories: EnvCategory[] = [];
  for (const item of rawCategories) {
    if (!isEnvCategory(item)) {
      throw new RuntimeError(
        'INVALID_ENV_FILTER',
        `无效的环境变量分类 "${item}"，允许值：${envCategories.join(', ')}`,
        400
      );
    }
    if (!categories.includes(item)) categories.push(item);
  }

  const rawScopes = splitListOption(input.scope);
  const scopes: EnvScope[] = [];
  for (const item of rawScopes) {
    if (!isEnvScope(item)) {
      throw new RuntimeError(
        'INVALID_ENV_FILTER',
        `无效的作用域 "${item}"，允许值：${envScopes.join(', ')}`,
        400
      );
    }
    if (!scopes.includes(item)) scopes.push(item);
  }

  const all = parseTruthyFlag(input.all);
  return {
    ...(categories.length > 0 ? { category: categories } : {}),
    ...(scopes.length > 0 ? { scope: scopes } : {}),
    onlySet: parseTruthyFlag(input.onlySet),
    includeInternal: all || parseTruthyFlag(input.includeInternal),
    includeOutbound: all || parseTruthyFlag(input.includeOutbound),
    includeDeprecated: all || parseTruthyFlag(input.includeDeprecated)
  };
}

/**
 * 采集运行中服务端的只读来源上下文（CLI 启动参数与 DB 持久化配置），
 * 仅传递非敏感生效值或脱敏配置占位标记，绝不将密钥明文带入诊断对象。
 */
export async function collectRuntimeEnvInspectContext(
  options: Pick<ConfigInspectRoutesOptions, 'config' | 'selfUpdate' | 'listeningDisabledSource' | 'localOnlySource'>
): Promise<EnvInspectOverrideContext> {
  const cliValues: Record<string, string | undefined> = {};
  if (options.localOnlySource === 'cli' || options.localOnlySource === 'both') {
    cliValues.AGENTDOCK_LOCAL_ONLY = 'true';
  }
  if (options.listeningDisabledSource === 'cli' || options.listeningDisabledSource === 'both') {
    cliValues.AGENTDOCK_DISABLE_LARK_LISTENER = 'true';
  }

  const storedValues: Record<string, string | undefined> = {};
  if (options.config) {
    try {
      const storedPublicUrl = normalizePublicUrl(await options.config.get(publicUrlConfigKey));
      if (storedPublicUrl) storedValues.AGENTDOCK_PUBLIC_URL = storedPublicUrl;
    } catch { /* ignore read errors during read-only diagnostics */ }

    try {
      const rawEngine = await options.config.get(EXECUTION_ENGINE_CONFIG_KEY);
      if (rawEngine?.trim()) {
        const parsed = normalizeExecutionEngineSettings(JSON.parse(rawEngine));
        storedValues.AGENTDOCK_DEFAULT_ENGINE = parsed.defaultEngine;
        if (parsed.herder.binaryPath) storedValues.AGENTDOCK_HERDR_BINARY = parsed.herder.binaryPath;
        if (parsed.herder.sessionName) storedValues.AGENTDOCK_HERDR_SESSION = parsed.herder.sessionName;
        if (parsed.herder.socketPath) storedValues.AGENTDOCK_HERDR_SOCKET_PATH = parsed.herder.socketPath;
        storedValues.AGENTDOCK_HERDR_AUTO_START = String(parsed.herder.autoStartServer);
        storedValues.AGENTDOCK_HERDR_TRANSCRIPT_SIDECAR = String(parsed.herder.enableTranscriptSidecar);
      }
    } catch { /* ignore malformed/unreadable stored engine settings */ }

    try {
      const bots = await readLarkConfigs(options.config);
      const primary = bots[0];
      if (primary) {
        if (primary.appId?.trim()) storedValues.LARK_APP_ID = primary.appId.trim();
        // 严禁把明文 appSecret 放入诊断上下文；仅标记已配置，由 inspectEnvRegistry 统一脱敏。
        if (primary.appSecret?.trim()) storedValues.LARK_APP_SECRET = 'configured';
        if (primary.domain?.trim()) storedValues.LARK_OPEN_API_BASE_URL = primary.domain.trim();
      }
    } catch { /* ignore unreadable lark config */ }
  }

  const policyRegistry = options.selfUpdate?.getPolicy().registry?.trim();
  if (policyRegistry) {
    storedValues.AGENTDOCK_UPDATE_REGISTRY = policyRegistry;
  }

  return { cliValues, storedValues };
}

/**
 * 注册 Master-only 只读环境诊断接口：`GET /api/config/env-inspect`。
 * - 强制仅本机所有者 / Master 凭证访问（拒绝会话分享令牌与跨节点代理请求）；
 * - 响应禁止缓存（Cache-Control: no-store）；
 * - 任何 `sensitive: true` 或 `exposure: 'never'` 变量强制脱敏，绝不下发明文。
 */
export function registerConfigInspectRoutes(
  app: FastifyInstance,
  options: ConfigInspectRoutesOptions = {}
): void {
  app.get<{ Querystring: ConfigInspectQueryInput }>('/api/config/env-inspect', async (request, reply) => {
    const nodeAuth = (request as unknown as { nodeAuth?: 'internal' | 'direct' }).nodeAuth;
    if (nodeAuth) {
      return reply.code(403).send({
        error: { code: 'FORBIDDEN', message: '环境配置诊断仅允许本机所有者访问，禁止跨节点代理调用。' }
      });
    }
    const claim = (request as unknown as { webClaim?: VerifiedWebToken | null }).webClaim;
    if (claim?.kind === 'session' || (options.webAuthEnabled === true && claim?.kind !== 'master')) {
      return reply.code(403).send({
        error: { code: 'FORBIDDEN', message: '环境配置诊断仅允许 Master 凭证访问。' }
      });
    }

    const filters = parseConfigInspectFilters(request.query);
    const context = await collectRuntimeEnvInspectContext(options);
    const report = inspectEnvRegistry({
      env: options.env ?? process.env,
      context,
      ...filters
    });

    reply.header('cache-control', 'no-store');
    const response: ConfigInspectResponse = {
      ok: true,
      mode: 'daemon',
      ...report
    };
    return response;
  });
}

function buildInspectQueryPath(filters: ParsedConfigInspectFilters): string {
  const params = new URLSearchParams();
  if (filters.category?.length) params.set('category', filters.category.join(','));
  if (filters.scope?.length) params.set('scope', filters.scope.join(','));
  if (filters.onlySet) params.set('onlySet', 'true');
  if (filters.includeInternal) params.set('includeInternal', 'true');
  if (filters.includeOutbound) params.set('includeOutbound', 'true');
  if (filters.includeDeprecated) params.set('includeDeprecated', 'true');
  const qs = params.toString();
  return qs ? `/api/config/env-inspect?${qs}` : '/api/config/env-inspect';
}

async function defaultDaemonGet<T>(path: string, method: 'GET'): Promise<T> {
  const state = requireDaemon();
  return callDaemon<T>(state, path, method);
}

/** 执行 `agent-dock config inspect` 命令（支持本地模式与 `--daemon` 实时模式，严格脱敏）。 */
export async function runConfigInspect(
  options: ConfigInspectCliOptions = {},
  deps: ConfigInspectCliDeps = {}
): Promise<string> {
  const filters = parseConfigInspectFilters(options);

  if (options.daemon) {
    const call = deps.call ?? defaultDaemonGet;
    const response = await call<ConfigInspectResponse>(buildInspectQueryPath(filters), 'GET');
    const report: EnvInspectionReport = {
      summary: response.summary,
      entries: response.entries
    };
    if (options.json) {
      return `${JSON.stringify({ ok: true, mode: 'daemon', ...report }, null, 2)}\n`;
    }
    return formatEnvInspectionText(report, { modeLabel: 'daemon' });
  }

  const report = inspectEnvRegistry({
    env: deps.env ?? process.env,
    ...(deps.context ? { context: deps.context } : {}),
    ...filters
  });
  if (options.json) {
    return `${JSON.stringify({ ok: true, mode: 'local', ...report }, null, 2)}\n`;
  }
  return formatEnvInspectionText(report, { modeLabel: 'local' });
}
