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
  type HerdrCliSupportInfo,
  type HerdrInstallState,
  type HerdrProbeStatus
} from '@agent-dock/agent-dock-shared';
import {
  defaultTranscriptReaderRegistry,
  ensureHerdrServer,
  getHerdrAutoInstallSupport,
  HerdrInstallerManager,
  installHerdrBinary,
  listSupportedHerdrClis,
  probeHerdrHealth,
  resolveManagedHerdrBinaryPath,
  type InstallHerdrResult
} from '@agent-dock/agent-dock-herder-client';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';

export interface ExecutionEngineServiceOptions {
  config: ConfigRepository;
  defaults?: ExecutionEngineSettings;
  env?: NodeJS.ProcessEnv;
  probeHerdr?: typeof probeHerdrHealth;
  installHerdr?: typeof installHerdrBinary;
  ensureHerdrServer?: typeof ensureHerdrServer;
  commandExists?: (command: string) => boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  standardSearchDirs?: readonly string[];
}

export interface HerdrInstallStatusResponse {
  installState: HerdrInstallState;
  canAutoInstall: boolean;
  managedBinaryPath: string;
  autoInstallReason?: string;
}

export interface HerdrInstallResponse {
  installState: HerdrInstallState;
  result: InstallHerdrResult;
  herderStatus: HerdrProbeStatus;
  supportedClis: HerdrCliSupportInfo[];
  daemonStarted: boolean;
  daemonError?: string;
}

export class ExecutionEngineService {
  private readonly defaults: ExecutionEngineSettings;
  private readonly env: NodeJS.ProcessEnv;
  private readonly probeFn: typeof probeHerdrHealth;
  private readonly ensureServerFn: typeof ensureHerdrServer;
  private readonly installer: HerdrInstallerManager;
  private readonly commandExists?: (command: string) => boolean;
  private cachedSettings?: ExecutionEngineSettings;
  private cachedProbe?: { at: number; key: string; value: HerdrProbeStatus };

  constructor(private readonly options: ExecutionEngineServiceOptions) {
    this.defaults = normalizeExecutionEngineSettings(options.defaults, DEFAULT_EXECUTION_ENGINE_SETTINGS);
    this.env = options.env ?? process.env;
    this.probeFn = options.probeHerdr ?? probeHerdrHealth;
    this.ensureServerFn = options.ensureHerdrServer ?? ensureHerdrServer;
    this.installer = new HerdrInstallerManager(options.installHerdr ?? installHerdrBinary);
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

  getHerdrInstallStatus(): HerdrInstallStatusResponse {
    const support = getHerdrAutoInstallSupport({
      platform: this.options.platform,
      arch: this.options.arch,
      env: this.env
    });
    const managedBinaryPath = resolveManagedHerdrBinaryPath({
      env: this.env,
      platform: this.options.platform
    });
    return {
      installState: this.installer.getStatus(),
      canAutoInstall: support.canAutoInstall,
      managedBinaryPath,
      ...(support.reason ? { autoInstallReason: support.reason } : {})
    };
  }

  async probeHerdr(forceRefresh = false): Promise<HerdrProbeStatus> {
    const settings = await this.getSettings();
    const installState = this.installer.getStatus();
    const cacheKey = `${settings.herder.binaryPath}|${settings.herder.socketPath}|${settings.herder.sessionName}`;
    if (!forceRefresh && this.cachedProbe && this.cachedProbe.key === cacheKey && Date.now() - this.cachedProbe.at < 10_000) {
      return { ...this.cachedProbe.value, installState };
    }
    const value = await this.probeFn({
      binaryPath: settings.herder.binaryPath,
      socketPath: settings.herder.socketPath,
      sessionName: settings.herder.sessionName,
      env: this.env,
      platform: this.options.platform,
      arch: this.options.arch,
      standardSearchDirs: this.options.standardSearchDirs,
      installState,
      commandExists: this.commandExists
    });
    this.cachedProbe = { at: Date.now(), key: cacheKey, value };
    return value;
  }

  async installHerdr(input: {
    force?: boolean;
    startDaemon?: boolean;
    manifestUrl?: string;
    baseUrl?: string;
  } = {}): Promise<HerdrInstallResponse> {
    const support = getHerdrAutoInstallSupport({
      platform: this.options.platform,
      arch: this.options.arch,
      env: this.env
    });
    if (!support.canAutoInstall) {
      throw new RuntimeError(
        'HERDR_AUTO_INSTALL_UNSUPPORTED',
        support.reason ?? 'Automatic Herdr installation is not supported on this platform.',
        400
      );
    }

    let result: InstallHerdrResult;
    try {
      result = await this.installer.install({
        force: input.force === true,
        env: this.env,
        platform: this.options.platform,
        arch: this.options.arch,
        ...(input.manifestUrl ? { manifestUrl: input.manifestUrl } : {}),
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {})
      });
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(
        'HERDR_INSTALL_FAILED',
        error instanceof Error ? error.message : String(error),
        502
      );
    }

    this.cachedProbe = undefined;
    const settings = await this.getSettings();
    const shouldStartDaemon = input.startDaemon ?? settings.herder.autoStartServer;
    let daemonStarted = false;
    let daemonError: string | undefined;

    if (shouldStartDaemon) {
      try {
        await this.ensureServerFn({
          binaryPath: settings.herder.binaryPath,
          socketPath: settings.herder.socketPath,
          sessionName: settings.herder.sessionName,
          autoStartServer: true,
          env: this.env
        });
        daemonStarted = true;
      } catch (err) {
        daemonError = err instanceof Error ? err.message : String(err);
      }
    }

    const herderStatus = await this.probeHerdr(true);
    const supportedClis = this.listSupportedClis();
    return {
      installState: this.installer.getStatus(),
      result,
      herderStatus,
      supportedClis,
      daemonStarted,
      ...(daemonError ? { daemonError } : {})
    };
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

    app.get('/api/execution-engines/herder/install/status', async () => service.getHerdrInstallStatus());

    app.post<{ Body?: { force?: unknown; startDaemon?: unknown; autoStart?: unknown } }>(
      '/api/execution-engines/herder/install',
      async request => {
        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const force = body.force === true;
        const startDaemon = typeof body.startDaemon === 'boolean'
          ? body.startDaemon
          : typeof body.autoStart === 'boolean'
            ? body.autoStart
            : undefined;
        return service.installHerdr({
          force,
          ...(startDaemon !== undefined ? { startDaemon } : {})
        });
      }
    );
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
