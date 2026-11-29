import {
  ensureHerdrServer,
  installHerdrBinary,
  probeHerdrHealth,
  type InstallHerdrOptions,
  type InstallHerdrResult
} from '@agent-dock/agent-dock-herder-client';

export interface HerderInstallCliOptions {
  force?: boolean;
  start?: boolean;
  session?: string;
  socket?: string;
  manifestUrl?: string;
  json?: boolean;
}

export interface HerderStatusCliOptions {
  binaryPath?: string;
  session?: string;
  socket?: string;
  json?: boolean;
}

export interface HerderCliDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  installHerdr?: (options?: InstallHerdrOptions) => Promise<InstallHerdrResult>;
  probeHerdr?: typeof probeHerdrHealth;
  ensureServer?: typeof ensureHerdrServer;
  onProgressLine?: (line: string) => void;
}

export async function runHerderInstall(
  options: HerderInstallCliOptions = {},
  deps: HerderCliDeps = {}
): Promise<string> {
  const env = deps.env ?? process.env;
  const installFn = deps.installHerdr ?? installHerdrBinary;
  const probeFn = deps.probeHerdr ?? probeHerdrHealth;
  const ensureServerFn = deps.ensureServer ?? ensureHerdrServer;
  let lastPhase = '';

  const result = await installFn({
    force: options.force === true,
    env,
    platform: deps.platform,
    arch: deps.arch,
    ...(options.manifestUrl ? { manifestUrl: options.manifestUrl } : {}),
    onProgress: update => {
      if (options.json) return;
      if (update.phase !== lastPhase && update.phase !== 'completed') {
        lastPhase = update.phase;
        const label = update.phase === 'resolving'
          ? '正在解析 Herdr 官方最新版本…'
          : update.phase === 'downloading'
            ? `正在下载 Herdr ${update.targetVersion ? `v${update.targetVersion} ` : ''}二进制…`
            : update.phase === 'extracting'
              ? '正在准备可执行文件…'
              : update.phase === 'verifying'
                ? '正在校验 SHA-256 与 --version 自检…'
                : '';
        if (label) deps.onProgressLine?.(label);
      }
    }
  });

  let daemonStarted = false;
  let daemonError: string | undefined;
  if (options.start) {
    try {
      await ensureServerFn({
        binaryPath: result.installedPath,
        ...(options.session ? { sessionName: options.session } : {}),
        ...(options.socket ? { socketPath: options.socket } : {}),
        autoStartServer: true,
        env
      });
      daemonStarted = true;
    } catch (error) {
      daemonError = error instanceof Error ? error.message : String(error);
    }
  }

  const probe = await probeFn({
    ...(options.session ? { sessionName: options.session } : {}),
    ...(options.socket ? { socketPath: options.socket } : {}),
    env,
    platform: deps.platform,
    arch: deps.arch
  });

  if (options.json) {
    return `${JSON.stringify({
      ok: true,
      ...result,
      daemonStarted,
      ...(daemonError ? { daemonError } : {}),
      probe
    })}\n`;
  }

  const lines = [
    result.alreadyInstalled
      ? `Herdr 托管版本已就绪（使用 --force 可重新下载升级）`
      : `Herdr 已自动安装完成！`,
    `  版本      ${result.version}`,
    `  托管路径  ${result.installedPath}`,
    ...(result.verifiedSha256 ? ['  完整性    SHA-256 校验通过'] : []),
    `  探测来源  ${probe.binarySource}${probe.resolvedBinaryPath ? ` (${probe.resolvedBinaryPath})` : ''}`,
    `  Socket    ${probe.socketPath}${probe.reachable ? `（已连接 v${probe.serverVersion ?? ''}）` : '（未启动；可在会话创建时自动拉起或运行 herdr server）'}`,
    ...(daemonStarted ? ['  后台服务  herdr server 已拉起并连通'] : []),
    ...(daemonError ? [`  启动警告  ${daemonError}`] : [])
  ];
  return `${lines.join('\n')}\n`;
}

export async function runHerderStatus(
  options: HerderStatusCliOptions = {},
  deps: HerderCliDeps = {}
): Promise<string> {
  const probe = await (deps.probeHerdr ?? probeHerdrHealth)({
    ...(options.binaryPath ? { binaryPath: options.binaryPath } : {}),
    ...(options.session ? { sessionName: options.session } : {}),
    ...(options.socket ? { socketPath: options.socket } : {}),
    env: deps.env ?? process.env,
    platform: deps.platform,
    arch: deps.arch
  });

  if (options.json) {
    return `${JSON.stringify({ ok: true, probe })}\n`;
  }

  const lines = [
    `Herdr 二进制  ${probe.binaryFound ? `已安装 (${probe.binarySource})` : '未安装'}`,
    ...(probe.resolvedBinaryPath ? [`  实际路径    ${probe.resolvedBinaryPath}`] : []),
    ...(probe.binaryVersion ? [`  CLI 版本    ${probe.binaryVersion}`] : []),
    `  托管路径    ${probe.managedBinaryPath}`,
    `  自动安装    ${probe.canAutoInstall ? '支持（可运行 agent-dock herder install）' : `不支持（${probe.autoInstallReason ?? 'unsupported platform'}）`}`,
    `  Socket      ${probe.socketPath} (${probe.reachable ? `已连接 v${probe.serverVersion ?? ''}` : '未活跃'})`
  ];
  return `${lines.join('\n')}\n`;
}
