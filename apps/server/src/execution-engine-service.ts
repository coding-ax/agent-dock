import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_EXECUTION_ENGINE_SETTINGS,
  EXECUTION_ENGINE_CONFIG_KEY,
  isExecutionEngineId,
  normalizeExecutionEngineSettings,
  resolveEngineCapabilities,
  RuntimeError,
  type ConfigRepository,
  type ExecutionEngineDescriptor,
  type ExecutionEngineOverview,
  type ExecutionEngineSettings,
  type HerdrProbeStatus
} from '@agent-dock/agent-dock-shared';
import {
  defaultTranscriptReaderRegistry,
  listSupportedHerdrClis,
  probeHerdrHealth
} from '@agent-dock/agent-dock-herder-client';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';

export interface ExecutionEngineServiceOptions {
  config: ConfigRepository;
  defaults?: ExecutionEngineSettings;
  env?: NodeJS.ProcessEnv;
  probeHerdr?: typeof probeHerdrHealth;
  commandExists?: (command: string) => boolean;
}

export class ExecutionEngineService {
  private readonly defaults: ExecutionEngineSettings;
  private readonly env: NodeJS.ProcessEnv;
  private readonly probeFn: typeof probeHerdrHealth;
  private readonly commandExists?: (command: string) => boolean;
  private cachedSettings?: ExecutionEngineSettings;
  private cachedProbe?: { at: number; key: string; value: HerdrProbeStatus };

  constructor(private readonly options: ExecutionEngineServiceOptions) {
    this.defaults = normalizeExecutionEngineSettings(options.defaults, DEFAULT_EXECUTION_ENGINE_SETTINGS);
    this.env = options.env ?? process.env;
    this.probeFn = options.probeHerdr ?? probeHerdrHealth;
    this.commandExists = options.commandExists;
  }

  async getSettings(): Promise<ExecutionEngineSettings> {
    if (this.cachedSettings) return this.cachedSettings;
    const raw = await this.options.config.get(EXECUTION_ENGINE_CONFIG_KEY);
    if (!raw?.trim()) {
      this.cachedSettings = this.defaults;
      return this.cachedSettings;
    }
    try {
      this.cachedSettings = normalizeExecutionEngineSettings(JSON.parse(raw), this.defaults);
    } catch {
      this.cachedSettings = this.defaults;
    }
    return this.cachedSettings;
  }

  async updateSettings(patch: unknown): Promise<ExecutionEngineSettings> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RuntimeError('INVALID_EXECUTION_ENGINE_CONFIG', '执行引擎配置必须是 JSON 对象', 400);
    }
    const body = patch as Record<string, unknown>;
    if (body.defaultEngine !== undefined && !isExecutionEngineId(body.defaultEngine)) {
      throw new RuntimeError('INVALID_EXECUTION_ENGINE', `不支持的执行引擎：${String(body.defaultEngine)}（仅支持 acpx 或 herder）`, 400);
    }
    const current = await this.getSettings();
    const merged = normalizeExecutionEngineSettings(
      {
        defaultEngine: body.defaultEngine ?? current.defaultEngine,
        herder: {
          ...current.herder,
          ...(body.herder && typeof body.herder === 'object' ? body.herder as Record<string, unknown> : {})
        }
      },
      this.defaults
    );
    await this.options.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify(merged));
    this.cachedSettings = merged;
    this.cachedProbe = undefined;
    return merged;
  }

  async probeHerdr(forceRefresh = false): Promise<HerdrProbeStatus> {
    const settings = await this.getSettings();
    const cacheKey = `${settings.herder.binaryPath}|${settings.herder.socketPath}|${settings.herder.sessionName}`;
    if (!forceRefresh && this.cachedProbe && this.cachedProbe.key === cacheKey && Date.now() - this.cachedProbe.at < 10_000) {
      return this.cachedProbe.value;
    }
    const value = await this.probeFn({
      binaryPath: settings.herder.binaryPath,
      socketPath: settings.herder.socketPath,
      sessionName: settings.herder.sessionName,
      env: this.env,
      commandExists: this.commandExists
    });
    this.cachedProbe = { at: Date.now(), key: cacheKey, value };
    return value;
  }

  listEngines(): ExecutionEngineDescriptor[] {
    return [
      {
        id: 'acpx',
        name: 'ACPX (ACP Protocol)',
        capabilities: resolveEngineCapabilities('acpx')
      },
      {
        id: 'herder',
        name: 'Herdr (Direct CLI)',
        capabilities: resolveEngineCapabilities('herder')
      }
    ];
  }

  listSupportedClis() {
    return listSupportedHerdrClis({
      commandExists: this.commandExists,
      transcriptRegistry: defaultTranscriptReaderRegistry
    });
  }

  async getOverview(forceProbe = false): Promise<ExecutionEngineOverview> {
    const settings = await this.getSettings();
    const herderStatus = await this.probeHerdr(forceProbe);
    const supportedClis = this.listSupportedClis();
    const transcriptAdapters = defaultTranscriptReaderRegistry.listAdapters().map(adapter => ({
      id: adapter.id,
      displayName: adapter.displayName,
      agentIds: [...adapter.agentIds]
    }));
    return {
      settings,
      engines: this.listEngines(),
      herderStatus,
      supportedClis,
      transcriptAdapters
    };
  }
}

export function registerExecutionEngineRoutes(
  app: FastifyInstance,
  service: ExecutionEngineService | undefined,
  runtime: AgentDockRuntime
): void {
  if (service) {
    app.get<{ Querystring: { refresh?: string } }>('/api/execution-engines', async request => {
      const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
      return service.getOverview(refresh);
    });

    app.put('/api/execution-engines', async request => {
      await service.updateSettings(request.body);
      return service.getOverview(true);
    });

    app.post('/api/execution-engines/herder/probe', async () => {
      const herderStatus = await service.probeHerdr(true);
      const supportedClis = service.listSupportedClis();
      return { herderStatus, supportedClis };
    });
  }

  // Send semantic keystrokes (e.g. ['enter'], ['y', 'enter'], ['esc'], ['ctrl+c']) directly to a Herdr session pane.
  app.post<{ Params: { id: string }; Body: { keys?: unknown } }>('/api/sessions/:id/herder/keys', async request => {
    const rawKeys = request.body?.keys;
    if (!Array.isArray(rawKeys) || !rawKeys.length || !rawKeys.every(item => typeof item === 'string' && item.trim())) {
      throw new RuntimeError('INVALID_KEYS', 'keys 必须是非空字符串数组', 400);
    }
    return runtime.sendHerderKeys(request.params.id, rawKeys);
  });
}
