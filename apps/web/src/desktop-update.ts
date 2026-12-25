import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import type { UpdateBadgeState } from './self-update-progress';

/**
 * 桌面壳通过 preload 暴露的更新接口。
 *
 * 浏览器里访问同一个 Web UI 时 window.agentdockDesktop 不存在，SelfUpdateNotice
 * 会继续走服务端的 npm / daemon 流程；侧边栏的更新红点也按这里的状态判断。
 */

export const DESKTOP_RELEASES_BASE_URL = 'https://github.com/coding-ax/agent-dock/releases';

export type DesktopUpdatePhase = 'unsupported' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';

export type DesktopUpdateErrorCode =
  | 'signature_validation'
  | 'not_downloaded'
  | 'unsupported'
  | 'network'
  | 'install_failed'
  | 'unknown';

export type DesktopManualInstallReason = 'macos-adhoc-signature';

export type DesktopUpdateState = {
  phase: DesktopUpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  manualInstallOnly?: boolean;
  manualInstallReason?: DesktopManualInstallReason;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  error?: string;
  errorCode?: DesktopUpdateErrorCode;
  checkedAt?: number;
};

export type DesktopUpdateApi = {
  getState(): Promise<DesktopUpdateState>;
  check(): Promise<DesktopUpdateState>;
  download(): Promise<DesktopUpdateState>;
  install(): Promise<DesktopUpdateState>;
  openReleasePage?(version?: string): Promise<{ opened: boolean; url: string }>;
  subscribe(listener: (state: DesktopUpdateState) => void): number;
  unsubscribe(id: number): void;
};

export type FormattedDesktopUpdateError = {
  code: DesktopUpdateErrorCode;
  message: string;
  suggestManualDownload: boolean;
};

const CJK_RE = /[\u4e00-\u9fff]/;

export function buildDesktopReleaseUrl(version?: string, explicitUrl?: string): string {
  if (explicitUrl && /^https:\/\/github\.com\/coding-ax\/agent-dock\/releases/i.test(explicitUrl.trim())) {
    return explicitUrl.trim();
  }
  const clean = typeof version === 'string' ? version.trim().replace(/^v/i, '') : '';
  return clean ? `${DESKTOP_RELEASES_BASE_URL}/tag/v${encodeURIComponent(clean)}` : `${DESKTOP_RELEASES_BASE_URL}/latest`;
}

/** 剥离 Electron IPC 透传的 `Error invoking remote method '...': Error: ` 堆栈前缀。 */
export function stripElectronIpcErrorPrefix(raw: unknown): string {
  let text = (raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : raw == null ? '' : String(raw)).trim();
  while (text) {
    const next = text
      .replace(/^Error invoking remote method '[^']+':\s*/i, '')
      .replace(/^Error:\s*/i, '')
      .trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

export function classifyDesktopUpdateErrorCode(
  message?: string,
  explicitCode?: DesktopUpdateErrorCode
): DesktopUpdateErrorCode {
  if (explicitCode && explicitCode !== 'unknown') return explicitCode;
  const text = stripElectronIpcErrorPrefix(message);
  if (!text) return 'unknown';
  if (
    /code signature/i.test(text)
    || /did not pass validation/i.test(text)
    || /代码未能满足指定的代码要求/.test(text)
    || /failed to satisfy specified code requirement/i.test(text)
    || /designated requirement/i.test(text)
    || /ERR_UPDATER_INVALID_SIGNATURE/i.test(text)
  ) {
    return 'signature_validation';
  }
  if (/更新包尚未下载完成/.test(text) || /not downloaded/i.test(text)) {
    return 'not_downloaded';
  }
  if (/不支持应用内更新/.test(text) || /unsupported/i.test(text)) {
    return 'unsupported';
  }
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|ERR_TIMED_OUT|socket hang up|network error|net::ERR_/i.test(text)
  ) {
    return 'network';
  }
  return 'unknown';
}

export function isDesktopManualInstallOnly(state: DesktopUpdateState | undefined): boolean {
  if (!state) return false;
  if (state.manualInstallOnly) return true;
  if (state.errorCode === 'signature_validation') return true;
  if (state.phase === 'error' && classifyDesktopUpdateErrorCode(state.error, state.errorCode) === 'signature_validation') {
    return true;
  }
  return false;
}

/**
 * 将主进程或 Electron IPC 返回的原始错误收敛为人话双语文案：
 * - 永远不暴露 `Error invoking remote method ...`、本地缓存路径或底层签名校验堆栈；
 * - 英文界面绝不泄漏中文兜底字符；
 * - 明确标记是否应引导用户一键前往下载安装包。
 */
export function formatDesktopUpdateError(
  input: { error?: unknown; errorCode?: DesktopUpdateErrorCode | undefined },
  locale: Locale = 'zh-CN'
): FormattedDesktopUpdateError {
  const isEn = !locale.startsWith('zh');
  const cleaned = stripElectronIpcErrorPrefix(input.error);
  const code = classifyDesktopUpdateErrorCode(cleaned, input.errorCode);

  switch (code) {
    case 'signature_validation':
      return {
        code,
        message: isEn
          ? 'This update could not be verified against the current installation.'
          : '当前安装包与新版本签名不一致，无法在应用内直接替换。',
        suggestManualDownload: true
      };
    case 'not_downloaded':
      return {
        code,
        message: isEn
          ? 'The update is no longer ready to install. Please check for updates again.'
          : '更新状态已变化，请重新检查更新。',
        suggestManualDownload: false
      };
    case 'unsupported':
      return {
        code,
        message: isEn
          ? 'This build does not support in-app updates.'
          : '当前构建暂不支持应用内自动更新。',
        suggestManualDownload: true
      };
    case 'network':
      return {
        code,
        message: isEn
          ? 'Could not reach the update server. Check your connection and try again.'
          : '连接更新服务器失败，请检查网络后重试。',
        suggestManualDownload: false
      };
    case 'install_failed':
      return {
        code,
        message: isEn
          ? 'Failed to install the update. Retry or download the new installer manually.'
          : '安装更新失败，请重试或前往发布页手动下载安装包。',
        suggestManualDownload: true
      };
    default: {
      const looksInternal =
        !cleaned
        || cleaned.length > 160
        || /file:\/\//i.test(cleaned)
        || /ShipIt|Squirrel|codesign|designated requirement/i.test(cleaned)
        || /\n\s+at\s+/.test(cleaned)
        || (isEn && CJK_RE.test(cleaned));
      return {
        code: 'unknown',
        message: looksInternal
          ? (isEn
              ? 'Update failed. Please retry or download the new installer manually.'
              : '更新未能完成，请重试或前往发布页手动下载安装包。')
          : cleaned,
        suggestManualDownload: looksInternal
      };
    }
  }
}

/**
 * 确认「重启并安装」弹窗是否仍允许保持打开：
 * 仅在非手动降级构建且主进程仍处于 `downloaded` 或 `installing` 时允许打开，
 * 一旦进入 `error` / `idle` / `available` 等任何其他阶段即刻收敛关闭。
 */
export function shouldKeepDesktopInstallConfirmOpen(state: DesktopUpdateState | undefined): boolean {
  if (!state || isDesktopManualInstallOnly(state)) return false;
  return state.phase === 'downloaded' || state.phase === 'installing';
}

export async function openDesktopReleasePage(
  api?: Pick<DesktopUpdateApi, 'openReleasePage'>,
  state?: Pick<DesktopUpdateState, 'latestVersion' | 'releaseUrl'>,
  version?: string
): Promise<string> {
  const targetVersion = version ?? state?.latestVersion;
  const url = buildDesktopReleaseUrl(targetVersion, version ? undefined : state?.releaseUrl);
  if (api?.openReleasePage) {
    try {
      const result = await api.openReleasePage(targetVersion);
      if (result?.url) return result.url;
      return url;
    } catch {
      // Fall through to window.open when preload bridge rejects or is older.
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
  return url;
}

let desktopInstalling = false;
const desktopInstallingListeners = new Set<() => void>();

function subscribeDesktopInstalling(listener: () => void): () => void {
  desktopInstallingListeners.add(listener);
  return () => { desktopInstallingListeners.delete(listener); };
}

function getDesktopInstalling(): boolean {
  return desktopInstalling;
}

export function setDesktopInstalling(installing: boolean) {
  if (desktopInstalling === installing) return;
  desktopInstalling = installing;
  for (const listener of desktopInstallingListeners) listener();
}

export function desktopUpdateApi(): DesktopUpdateApi | undefined {
  return typeof window === 'undefined' ? undefined : window.agentdockDesktop?.update;
}

export function useDesktopUpdate() {
  const api = desktopUpdateApi();
  const [state, setState] = useState<DesktopUpdateState>();
  const installing = useSyncExternalStore(subscribeDesktopInstalling, getDesktopInstalling, getDesktopInstalling);
  useEffect(() => {
    if (!api) return;
    let alive = true;
    const id = api.subscribe(next => {
      if (!alive) return;
      if (next.phase !== 'installing') setDesktopInstalling(false);
      setState(next);
    });
    void api.getState().then(next => { if (alive) setState(next); }).catch(() => { /* shell 未就绪时忽略 */ });
    return () => {
      alive = false;
      api.unsubscribe(id);
    };
    // window.agentdockDesktop.update 在页面生命周期内不会换引用。
  }, [api]);
  const run = useCallback(async (action: 'check' | 'download' | 'install') => {
    if (!api) return undefined;
    const next = await api[action]();
    if (next.phase !== 'installing') setDesktopInstalling(false);
    setState(next);
    return next;
  }, [api]);
  const install = useCallback(async () => {
    if (!api) return undefined;
    setDesktopInstalling(true);
    try {
      const next = await api.install();
      if (next.phase !== 'installing') setDesktopInstalling(false);
      setState(next);
      return next;
    } catch (error) {
      setDesktopInstalling(false);
      void api.getState().then(latest => setState(latest)).catch(() => { /* ignore */ });
      throw error;
    }
  }, [api]);
  const openReleasePage = useCallback((version?: string) => (
    openDesktopReleasePage(api, state, version)
  ), [api, state]);
  return {
    api,
    state,
    installing,
    check: () => run('check'),
    download: () => run('download'),
    install,
    openReleasePage
  };
}

export function isDesktopUpdatePhase(state: DesktopUpdateState | undefined): boolean {
  return Boolean(state && ['available', 'downloading', 'downloaded', 'installing'].includes(state.phase));
}

export function isDesktopUpdatingPhase(state: DesktopUpdateState | undefined): boolean {
  return Boolean(state && ['downloading', 'installing'].includes(state.phase));
}

export function resolveDesktopUpdateBadge(state: DesktopUpdateState | undefined, installing = false): UpdateBadgeState {
  if (installing || isDesktopUpdatingPhase(state)) return 'updating';
  if (isDesktopUpdatePhase(state)) return 'available';
  return 'none';
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond?: number): string {
  return bytesPerSecond && bytesPerSecond > 0 ? `${formatBytes(bytesPerSecond)}/s` : '';
}

/** “12.3 MB / 45.6 MB · 2.1 MB/s” 里的体积部分；未知总大小时返回空串。 */
export function formatTransferred(state: DesktopUpdateState): string {
  if (!state.total) return '';
  return `${formatBytes(state.transferred)} / ${formatBytes(state.total)}`;
}

export function downloadPercent(state: DesktopUpdateState): number {
  const value = Number(state.percent);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}
