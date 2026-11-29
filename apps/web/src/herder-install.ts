import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type ExecutionEngineOverview,
  type HerdrInstallState,
  type HerdrProbeStatus
} from './api';

export type BiTranslator = (zh: string, en: string) => string;

export function formatInstallBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Shortens standard `~/.agentdock/...` home paths for compact badge display while keeping
 * custom or sandbox paths intact so operators can immediately see where the binary lives.
 */
export function formatDisplayHerdrPath(fullPath?: string): string {
  if (!fullPath) return '~/.agentdock/bin/herdr';
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+(\/\.agentdock\/.+)$/, '~$1');
}

export function formatHerdrBinarySourceLabel(
  status: Pick<HerdrProbeStatus, 'binarySource' | 'resolvedBinaryPath' | 'managedBinaryPath'>,
  L: BiTranslator
): string {
  switch (status.binarySource) {
    case 'managed':
      return L(
        `AgentDock 托管 · ${formatDisplayHerdrPath(status.resolvedBinaryPath ?? status.managedBinaryPath)}`,
        `AgentDock Managed · ${formatDisplayHerdrPath(status.resolvedBinaryPath ?? status.managedBinaryPath)}`
      );
    case 'configured':
      return L('自定义路径', 'Configured Path');
    case 'system':
      return L('系统 PATH', 'System PATH');
    default:
      return L('未安装', 'Not Installed');
  }
}

export function formatHerdrInstallPhaseLabel(
  state: HerdrInstallState | undefined,
  L: BiTranslator
): string {
  if (!state) return L('正在准备安装 Herdr…', 'Preparing Herdr installation…');
  const ver = state.targetVersion ? ` v${state.targetVersion.replace(/^v/i, '')}` : '';
  switch (state.phase) {
    case 'resolving':
      return L(`正在解析官方最新版本${ver}…`, `Resolving latest official release${ver}…`);
    case 'downloading': {
      const done = formatInstallBytes(state.downloadedBytes);
      const total = formatInstallBytes(state.totalBytes);
      const transfer = done && total ? ` (${done} / ${total})` : done ? ` (${done})` : '';
      return L(`正在下载 Herdr${ver}${transfer}…`, `Downloading Herdr${ver}${transfer}…`);
    }
    case 'extracting':
      return L(`正在准备 Herdr${ver} 可执行文件…`, `Preparing Herdr${ver} binary…`);
    case 'verifying':
      return L(`正在校验 SHA-256 与 --version 自检…`, `Verifying SHA-256 & --version…`);
    case 'completed':
      return L(`Herdr${ver} 已自动安装就绪`, `Herdr${ver} installed and ready`);
    case 'failed':
      return L('Herdr 自动安装失败', 'Herdr auto-install failed');
    default:
      return L('正在准备安装 Herdr…', 'Preparing Herdr installation…');
  }
}

export function useHerdrAutoInstall(initialInstallState?: HerdrInstallState) {
  const qc = useQueryClient();
  const [justInstalledVersion, setJustInstalledVersion] = useState<string>();
  const justInstalledTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    window.clearTimeout(justInstalledTimerRef.current);
  }, []);

  const installMutation = useMutation({
    mutationFn: (opts?: { force?: boolean; startDaemon?: boolean }) => api.installHerder(opts),
    onSuccess: data => {
      qc.setQueryData<ExecutionEngineOverview>(['execution-engines'], current =>
        current ? { ...current, herderStatus: data.herderStatus, supportedClis: data.supportedClis } : current
      );
      void qc.invalidateQueries({ queryKey: ['execution-engines'] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
      void qc.invalidateQueries({ queryKey: ['agents-admin'] });
      setJustInstalledVersion(data.herderStatus.binaryVersion || data.result.version || data.result.releaseVersion);
      window.clearTimeout(justInstalledTimerRef.current);
      justInstalledTimerRef.current = window.setTimeout(() => setJustInstalledVersion(undefined), 6000);
    }
  });

  const pollingActive = installMutation.isPending || Boolean(initialInstallState?.inProgress);

  const statusQuery = useQuery({
    queryKey: ['herder-install-status'],
    queryFn: () => api.herderInstallStatus(),
    enabled: pollingActive,
    refetchInterval: pollingActive ? 350 : false,
    refetchOnWindowFocus: false
  });

  // When a background install triggered by another tab finishes during polling, refresh execution-engines overview
  const wasPollingExternalRef = useRef(false);
  useEffect(() => {
    if (initialInstallState?.inProgress && !installMutation.isPending) {
      wasPollingExternalRef.current = true;
    }
    if (wasPollingExternalRef.current && statusQuery.data && !statusQuery.data.installState.inProgress) {
      wasPollingExternalRef.current = false;
      void qc.invalidateQueries({ queryKey: ['execution-engines'] });
    }
  }, [initialInstallState?.inProgress, installMutation.isPending, statusQuery.data, qc]);

  const liveInstallState: HerdrInstallState | undefined = statusQuery.data?.installState
    ?? installMutation.data?.installState
    ?? initialInstallState;

  const isInstalling = installMutation.isPending || Boolean(liveInstallState?.inProgress);
  const errorMessage = installMutation.error
    ? (installMutation.error instanceof Error ? installMutation.error.message : String(installMutation.error))
    : liveInstallState?.phase === 'failed'
      ? liveInstallState.error
      : undefined;

  return {
    install: (opts?: { force?: boolean; startDaemon?: boolean }) => {
      setJustInstalledVersion(undefined);
      installMutation.mutate(opts);
    },
    isInstalling,
    liveInstallState,
    errorMessage,
    justInstalledVersion,
    reset: () => {
      installMutation.reset();
      setJustInstalledVersion(undefined);
    }
  };
}
