import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, Check, Copy, Download, ExternalLink, RefreshCw, Terminal } from 'lucide-react';
import { api, type SelfUpdateStatus } from './api';
import {
  downloadPercent,
  formatDesktopUpdateError,
  formatSpeed,
  formatTransferred,
  isDesktopManualInstallOnly,
  openDesktopReleasePage,
  type DesktopUpdateState,
  type FormattedDesktopUpdateError
} from './desktop-update';
import { ExitGate } from './ExitGate';
import { useBi, useLocale } from './i18n';
import { Spinner } from './Loaders';
import { SelfUpdateProgressPanel } from './SelfUpdateProgressPanel';
import {
  clearSelfUpdateFailure,
  createSelfUpdateWatchFromStatus,
  SELF_UPDATE_QUERY_KEY,
  setSelfUpdateStarting,
  setSelfUpdateWatch,
  shortVersion,
  useSelfUpdateClientState
} from './self-update-progress';
import { useModalFocusTrap } from './useModalFocusTrap';

export type QuickUpdateConfirmDialogProps = {
  open: boolean;
  onClose(): void;
  serverStatus?: SelfUpdateStatus;
  desktop?: {
    state?: DesktopUpdateState;
    installing: boolean;
    check?(): Promise<DesktopUpdateState | undefined>;
    download(): Promise<DesktopUpdateState | undefined>;
    install(): Promise<DesktopUpdateState | undefined>;
    openReleasePage?(version?: string): Promise<string | undefined>;
  };
};

export type QuickUpdateDesktopAction = 'open_release' | 'check' | 'install' | 'download' | 'busy' | 'close';

/** 根据桌面端更新状态机当前阶段决定主按钮动作，保证错误或手动降级态绝不再触发 install()。 */
export function resolveQuickUpdateDesktopAction(params: {
  state?: DesktopUpdateState;
  installing?: boolean;
  suggestManualDownload?: boolean;
  hasCheck?: boolean;
}): QuickUpdateDesktopAction {
  const { state, installing = false, suggestManualDownload = false, hasCheck = false } = params;
  const phase = state?.phase;
  if (installing || phase === 'checking' || phase === 'downloading' || phase === 'installing') {
    return 'busy';
  }
  if (isDesktopManualInstallOnly(state) || suggestManualDownload) {
    return 'open_release';
  }
  if (phase === 'error') {
    return hasCheck ? 'check' : 'close';
  }
  if (phase === 'downloaded') {
    return 'install';
  }
  if (phase === 'available') {
    return 'download';
  }
  return 'close';
}

export function buildManualUpdateCommand(status?: SelfUpdateStatus): string {
  const tag = status?.distTag?.trim() || 'latest';
  if (status?.runtime === 'foreground') {
    return `npm install -g @agent-dock/cli@${tag}`;
  }
  return `npm install -g @agent-dock/cli@${tag} && agent-dock restart`;
}

/**
 * 侧栏左下角新版本标签点击后直接唤起的二次确认更新弹窗：
 * - 复用真实更新链路（服务端 `api.startSelfUpdate` / 桌面端 `download`/`install`/`openReleasePage`）；
 * - 清晰展示 当前版本 → 目标版本、简洁人话影响说明与即时状态反馈；
 * - 桌面端状态机随 phase 自动收敛（macOS ad-hoc 签名引导手动下载；失败时切换友好恢复态，杜绝二次点击触发原始 IPC 报错）；
 * - 使用 ExitGate + ui-overlay/ui-dialog 保证入退场空间连续性；
 * - 通过 Portal 挂到 document.body，避免被侧栏 transform 包含块裁切。
 */
export function QuickUpdateConfirmDialog(props: QuickUpdateConfirmDialogProps) {
  if (typeof document === 'undefined' || !document.body) return null;
  return createPortal(
    <ExitGate open={props.open}>
      <QuickUpdateConfirmPanel {...props}/>
    </ExitGate>,
    document.body
  );
}

function QuickUpdateConfirmPanel({
  onClose,
  serverStatus,
  desktop
}: QuickUpdateConfirmDialogProps) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const selfUpdateClient = useSelfUpdateClientState();
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopActionError, setDesktopActionError] = useState<FormattedDesktopUpdateError | null>(null);
  const [copied, setCopied] = useState(false);

  const startServerUpdate = useMutation({
    mutationFn: api.startSelfUpdate,
    onMutate: () => {
      clearSelfUpdateFailure();
      setSelfUpdateStarting(true);
    },
    onSuccess: (next: SelfUpdateStatus) => {
      qc.setQueryData(SELF_UPDATE_QUERY_KEY, next);
      setSelfUpdateWatch(createSelfUpdateWatchFromStatus(next));
      setSelfUpdateStarting(false);
    },
    onError: () => { setSelfUpdateStarting(false); }
  });

  const isDesktop = Boolean(desktop);
  const desktopState = desktop?.state;
  const desktopPhase = desktopState?.phase;

  const currentRaw = isDesktop
    ? desktopState?.currentVersion
    : (selfUpdateClient.watch?.fromVersion ?? serverStatus?.currentVersion);
  const targetRaw = isDesktop
    ? desktopState?.latestVersion
    : (selfUpdateClient.watch?.targetVersion ?? serverStatus?.latestVersion);
  const currentShort = currentRaw ? shortVersion(currentRaw) : undefined;
  const targetShort = targetRaw ? shortVersion(targetRaw) : undefined;
  const distTag = !isDesktop ? serverStatus?.distTag : undefined;

  const isServerUpdating = !isDesktop && (
    selfUpdateClient.starting
    || Boolean(selfUpdateClient.watch)
    || Boolean(serverStatus?.updating)
  );
  const isDesktopChecking = isDesktop && desktopPhase === 'checking';
  const isDesktopDownloading = isDesktop && desktopPhase === 'downloading';
  const isDesktopInstalling = isDesktop && (desktopPhase === 'installing' || Boolean(desktop?.installing));
  const isDesktopDownloaded = isDesktop && desktopPhase === 'downloaded';
  const isDesktopError = isDesktop && desktopPhase === 'error';
  const isUpdatingNow = isServerUpdating || isDesktopChecking || isDesktopDownloading || isDesktopInstalling;
  const isSubmitting = startServerUpdate.isPending || desktopBusy;
  const isServerManualOnly = !isDesktop && !isUpdatingNow && serverStatus !== undefined && !serverStatus.canUpdate;
  const isDesktopManualOnly = isDesktop && !isUpdatingNow && isDesktopManualInstallOnly(desktopState);
  const manualCommand = buildManualUpdateCommand(serverStatus);

  const desktopStateFormattedError = isDesktopError
    ? formatDesktopUpdateError(
        {
          ...(desktopState?.error ? { error: desktopState.error } : {}),
          ...(desktopState?.errorCode ? { errorCode: desktopState.errorCode } : {})
        },
        locale
      )
    : null;
  const activeDesktopError = desktopActionError ?? desktopStateFormattedError;
  const desktopAction = isDesktop
    ? resolveQuickUpdateDesktopAction({
        ...(desktopState ? { state: desktopState } : {}),
        installing: Boolean(desktop?.installing),
        suggestManualDownload: Boolean(activeDesktopError?.suggestManualDownload),
        hasCheck: typeof desktop?.check === 'function'
      })
    : undefined;
  const shouldOpenReleasePage = desktopAction === 'open_release';
  const canRetryDesktopCheck = desktopAction === 'check';

  useModalFocusTrap({
    panel: panelRef,
    initial: cancelRef,
    dismissible: !isSubmitting,
    onDismiss: onClose
  });

  // 状态收敛：当桌面端更新切回非错误活跃态时清空上次动作报错；若已无待安装更新（idle/unsupported），自动关闭弹窗。
  useEffect(() => {
    if (!isDesktop) return;
    if (desktopPhase === 'idle' || desktopPhase === 'unsupported') {
      onClose();
      return;
    }
    if (desktopPhase && desktopPhase !== 'error') {
      setDesktopActionError(null);
    }
  }, [isDesktop, desktopPhase, onClose]);

  const handleCopyManualCommand = async () => {
    try {
      await navigator.clipboard.writeText(manualCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      /* ignore clipboard denial */
    }
  };

  const handleOpenReleasePage = async () => {
    if (desktop?.openReleasePage) {
      await desktop.openReleasePage(targetRaw);
    } else {
      await openDesktopReleasePage(undefined, desktopState, targetRaw);
    }
    onClose();
  };

  const handleConfirm = async () => {
    if (isSubmitting || isUpdatingNow) return;
    if (isDesktop && desktop) {
      if (shouldOpenReleasePage) {
        await handleOpenReleasePage();
        return;
      }
      setDesktopBusy(true);
      setDesktopActionError(null);
      try {
        if (desktopAction === 'check') {
          if (desktop.check) {
            const next = await desktop.check();
            if (next?.phase === 'error') {
              setDesktopActionError(formatDesktopUpdateError({ error: next.error, errorCode: next.errorCode }, locale));
              return;
            }
            if (next?.phase === 'idle') onClose();
          } else {
            onClose();
          }
          return;
        }
        if (desktopAction === 'install') {
          const next = await desktop.install();
          if (next?.phase === 'error') {
            setDesktopActionError(formatDesktopUpdateError({ error: next.error, errorCode: next.errorCode }, locale));
            return;
          }
          if (next && next.phase !== 'installing' && next.phase !== 'downloaded') {
            onClose();
          }
        } else if (desktopAction === 'download') {
          const next = await desktop.download();
          if (next?.phase === 'error') {
            setDesktopActionError(formatDesktopUpdateError({ error: next.error, errorCode: next.errorCode }, locale));
            return;
          }
          if (next?.phase === 'downloading') {
            onClose();
          }
        } else {
          onClose();
        }
      } catch (err) {
        setDesktopActionError(formatDesktopUpdateError({ error: err }, locale));
      } finally {
        setDesktopBusy(false);
      }
      return;
    }
    startServerUpdate.reset();
    startServerUpdate.mutate();
  };

  const errorMessage = activeDesktopError?.message ?? startServerUpdate.error?.message;
  const percent = desktopState ? Math.round(downloadPercent(desktopState)) : 0;
  const transferred = desktopState ? formatTransferred(desktopState) : '';
  const speed = desktopState ? formatSpeed(desktopState.bytesPerSecond) : '';

  const title = isUpdatingNow
    ? isDesktopChecking
      ? L('正在检查更新', 'Checking for Updates')
      : L('正在更新 AgentDock', 'Updating AgentDock')
    : isServerManualOnly
      ? L('需要手动更新', 'Manual Update Required')
      : isDesktopError
        ? L('更新未能完成', 'Update Failed')
        : isDesktopManualOnly
          ? L(
              `下载新版本 ${targetShort ? `v${targetShort}` : ''}`.trim(),
              `Download ${targetShort ? `v${targetShort}` : 'Update'}`
            )
          : isDesktopDownloaded
            ? L(
                `重启并安装 ${targetShort ? `v${targetShort}` : '新版本'}？`,
                `Restart and install ${targetShort ? `v${targetShort}` : 'update'}?`
              )
            : L(
                `更新到 ${targetShort ? `v${targetShort}` : '新版本'}？`,
                `Update to ${targetShort ? `v${targetShort}` : 'new version'}?`
              );

  const description = isUpdatingNow
    ? isDesktopChecking
      ? L('正在查询最新版本信息，请稍候。', 'Checking for the latest release.')
      : isDesktopDownloading
        ? L(
            `正在下载安装包（${percent}%）${speed ? ` · ${speed}` : ''}，下载完成后可一键重启安装。`,
            `Downloading update (${percent}%)${speed ? ` · ${speed}` : ''}. You can restart to install once ready.`
          )
        : L(
            '正在安装新版本并重启服务，完成后页面会自动刷新。',
            'Installing the new version and restarting. This page will reload automatically when ready.'
          )
    : isServerManualOnly
      ? serverStatus?.runtime === 'foreground'
        ? L(
            '当前在前台终端运行，无法自动重启。请在终端按 Ctrl-C 停止后执行下方命令，再重新启动。',
            'AgentDock is running in the foreground and cannot restart automatically. Stop it with Ctrl-C, run the command below, then start again.'
          )
        : L(
            '请在运行服务的主机终端执行下方命令完成更新。',
            'Run the command below on the host machine to update.'
          )
      : isDesktop
        ? isDesktopError
          ? shouldOpenReleasePage
            ? L(
                '请前往发布页下载新版安装包并覆盖安装。',
                'Download the new installer manually to replace the current app.'
              )
            : L(
                '本次更新未能完成，可以重新检查更新或稍后再试。',
                'The update could not be completed. Check again or try later.'
              )
          : isDesktopManualOnly
            ? L(
                '当前 macOS 安装包暂不支持应用内自动替换，请前往发布页下载新版安装包并覆盖安装。',
                'This macOS build does not support in-app installation yet. Download the new installer and replace the current app.'
              )
            : isDesktopDownloaded
              ? L(
                  '安装包已准备就绪。确认后将退出应用、完成安装并自动重新打开，进行中的任务会被中断。',
                  'The update is downloaded. AgentDock will quit, install, and relaunch. Active tasks will be interrupted.'
                )
              : L(
                  '将在后台下载安装包，下载完成后提示重启安装，不中断当前对话。',
                  'Downloads the update in the background and prompts to restart once ready.'
                )
        : L(
            '将自动安装新版本并重启服务。正在运行的任务会被中断，完成后页面自动刷新。',
            'Installs the new version and restarts the service. Active tasks will be interrupted and this page will auto-reload.'
          );

  const confirmLabel = isSubmitting
    ? L('正在处理…', 'Working…')
    : isDesktop
      ? shouldOpenReleasePage
        ? L('前往下载', 'Open Download Page')
        : isDesktopError
          ? L('重新检查', 'Check Again')
          : isDesktopDownloaded
            ? L('重启并安装', 'Restart & Install')
            : L('下载更新', 'Download Update')
      : L('确认更新', 'Update Now');

  const showOnlyCloseButton = isUpdatingNow || isServerManualOnly || (isDesktopError && !shouldOpenReleasePage && !canRetryDesktopCheck);

  const iconToneClass = isDesktopError
    ? 'bg-red-50 text-red-600 ring-1 ring-red-200/70 dark:text-red-300'
    : isServerManualOnly || isDesktopManualOnly
      ? 'bg-zinc-100 text-zinc-700 ring-1 ring-zinc-200/70'
      : 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/70 dark:text-emerald-300';

  return (
    <div
      data-testid="quick-update-confirm-overlay"
      className="ui-overlay fixed inset-0 z-[75] grid place-items-center bg-scrim/35 p-4"
      onMouseDown={event => {
        if (!isSubmitting && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="quick-update-dialog-title"
        aria-describedby="quick-update-dialog-desc"
        data-testid="quick-update-confirm-dialog"
        data-desktop-phase={desktopPhase ?? ''}
        className="ui-dialog w-full max-w-[420px] overflow-hidden rounded-[16px] border border-zinc-200 bg-white text-zinc-900 shadow-[0_28px_90px_rgba(24,24,27,.24)]"
      >
        <div className="space-y-3.5 px-5 pb-4 pt-5">
          <div className="flex items-start gap-3">
            <span
              className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${iconToneClass}`}
              aria-hidden="true"
            >
              {isUpdatingNow ? (
                <Spinner size={17} className="text-emerald-600 dark:text-emerald-300"/>
              ) : isDesktopError ? (
                <AlertTriangle size={18}/>
              ) : isServerManualOnly ? (
                <Terminal size={18}/>
              ) : isDesktopManualOnly ? (
                <ExternalLink size={18}/>
              ) : isDesktop && !isDesktopDownloaded ? (
                <Download size={18}/>
              ) : (
                <RefreshCw size={18}/>
              )}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <h2
                id="quick-update-dialog-title"
                className="text-[15.5px] font-semibold leading-snug tracking-[-.01em] text-zinc-900"
              >
                {title}
              </h2>
              <p
                id="quick-update-dialog-desc"
                className="mt-1 text-[12.5px] leading-5 text-zinc-500"
              >
                {description}
              </p>
            </div>
          </div>

          {(currentShort || targetShort) && (
            <div
              data-testid="quick-update-version-diff"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/75 px-3.5 py-2.5 text-[12.5px]"
            >
              <div className="flex min-w-0 items-center gap-2 font-mono tabular-nums">
                {currentShort && (
                  <span data-testid="quick-update-from-version" className="text-zinc-500">
                    v{currentShort}
                  </span>
                )}
                {currentShort && targetShort && (
                  <ArrowRight size={13} className="shrink-0 text-zinc-400" aria-hidden="true"/>
                )}
                {targetShort && (
                  <span
                    data-testid="quick-update-to-version"
                    className="rounded-md bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700 ring-1 ring-emerald-200/70 dark:text-emerald-300"
                  >
                    v{targetShort}
                  </span>
                )}
              </div>
              {distTag && distTag !== 'latest' && (
                <span className="rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-600">
                  {distTag}
                </span>
              )}
            </div>
          )}

          {(isServerUpdating || (!isDesktop && Boolean(selfUpdateClient.lastFailure || serverStatus?.lastError))) && (
            <SelfUpdateProgressPanel
              status={serverStatus}
              client={selfUpdateClient}
              compact
              onDismissFailure={clearSelfUpdateFailure}
            />
          )}

          {isDesktopDownloading && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-transform duration-300 origin-left"
                  style={{ transform: `scaleX(${Math.max(0.02, percent / 100)})` }}
                />
              </div>
              {transferred && (
                <div className="flex items-center justify-between text-[11px] tabular-nums text-zinc-400">
                  <span>{transferred}</span>
                  <span>{percent}%</span>
                </div>
              )}
            </div>
          )}

          {isServerManualOnly && (
            <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/80 p-3">
              <pre
                data-testid="quick-update-manual-command"
                className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11.5px] leading-5 text-zinc-800"
              >
                {manualCommand}
              </pre>
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="quick-update-copy-manual"
                  onClick={() => void handleCopyManualCommand()}
                  className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900"
                >
                  {copied ? <Check size={12} className="text-emerald-600 dark:text-emerald-300"/> : <Copy size={12}/>}
                  <span>{copied ? L('已复制', 'Copied') : L('复制命令', 'Copy Command')}</span>
                </button>
              </div>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              data-testid="quick-update-error"
              className="rounded-xl border border-red-200/80 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700 dark:text-red-300"
            >
              {errorMessage}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/70 px-4 py-3 sm:px-5">
          {showOnlyCloseButton ? (
            <button
              ref={cancelRef}
              type="button"
              data-testid="quick-update-close-btn"
              onClick={onClose}
              className="ui-press inline-flex min-h-[40px] items-center justify-center rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 sm:min-h-[34px] sm:rounded-lg sm:text-[12.5px]"
            >
              {L('知道了', 'Got it')}
            </button>
          ) : (
            <>
              <button
                ref={cancelRef}
                type="button"
                data-testid="quick-update-cancel-btn"
                disabled={isSubmitting}
                onClick={onClose}
                className="ui-press inline-flex min-h-[40px] flex-1 items-center justify-center rounded-xl border border-zinc-200 bg-white px-3.5 text-[13px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[34px] sm:flex-none sm:rounded-lg sm:text-[12.5px]"
              >
                {isDesktopError ? L('关闭', 'Close') : L('暂不更新', 'Later')}
              </button>
              <button
                type="button"
                data-testid={shouldOpenReleasePage ? 'quick-update-download-page-btn' : 'quick-update-confirm-btn'}
                disabled={isSubmitting}
                onClick={() => void handleConfirm()}
                className="ui-press inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-55 sm:min-h-[34px] sm:flex-none sm:rounded-lg sm:text-[12.5px]"
              >
                {isSubmitting && <Spinner size={13} className="text-current"/>}
                <span>{confirmLabel}</span>
                {!isSubmitting && shouldOpenReleasePage && <ExternalLink size={13} className="shrink-0 opacity-85"/>}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
