/**
 * 跨平台「永不休眠 / 保持屏幕常亮（Keep Awake）」共享契约。
 *
 * 覆盖 macOS、Windows 与主流 Linux（含 GNOME / KDE / XFCE / Wayland / X11 与无桌面服务器），
 * 以及 Electron 桌面端 `powerSaveBlocker` 桥接。
 *
 * 设计要点：
 * - 向后兼容旧字段 `supported` / `enabled` / `keepDisplay` / `reason`；
 * - 新增细粒度 `capabilities` 区分「永不休眠」与「保持屏幕常亮」，如实反映无桌面 Linux 仅支持防休眠；
 * - 新增结构化 `reasonCode` / `keepDisplayReasonCode`，让前端按语言渲染自然人话，不向普通用户暴露底层 API 名。
 */

export const DESKTOP_KEEP_AWAKE_URL_ENV = 'AGENTDOCK_DESKTOP_KEEP_AWAKE_URL';
export const DESKTOP_KEEP_AWAKE_TOKEN_ENV = 'AGENTDOCK_DESKTOP_KEEP_AWAKE_TOKEN';

export type KeepAwakePlatform = 'darwin' | 'win32' | 'linux' | 'other';

export type KeepAwakeBackendId =
  | 'electron-power-save-blocker'
  | 'macos-caffeinate'
  | 'windows-power-request'
  | 'linux-systemd-inhibit'
  | 'linux-gnome-session'
  | 'linux-kde-inhibit'
  | 'linux-dbus-screensaver'
  | 'linux-systemd-and-desktop'
  | 'none';

export type KeepAwakeReasonCode =
  | 'unsupported_platform'
  | 'runtime_mode_unsupported'
  | 'missing_macos_helper'
  | 'missing_windows_helper'
  | 'missing_linux_inhibitor'
  | 'linux_headless_no_display'
  | 'linux_display_inhibitor_unavailable';

export interface KeepAwakeCapabilities {
  /** 是否支持阻止系统空闲休眠（永不休眠）。 */
  preventSleep: boolean;
  /** 是否支持阻止屏幕自动熄灭/屏保（屏幕常亮 / 永不息屏）。 */
  keepDisplay: boolean;
  /** 仅支持防休眠、不支持防息屏时的结构化原因码。 */
  keepDisplayReasonCode?: KeepAwakeReasonCode;
  /** 仅支持防休眠、不支持防息屏时的默认可读说明。 */
  keepDisplayReason?: string;
}

export interface KeepAwakeStatus {
  /** 向后兼容：至少支持「永不休眠」时为 true。 */
  supported: boolean;
  /** 是否正在阻止系统空闲休眠。 */
  enabled: boolean;
  /** 用户保存的「保持屏幕常亮」偏好；主开关关闭时保留。 */
  keepDisplay: boolean;
  /** 「保持屏幕常亮」当前是否真实生效（enabled && keepDisplay && capabilities.keepDisplay）。 */
  keepDisplayActive?: boolean;
  /** 整体不支持时的结构化原因码。 */
  reasonCode?: KeepAwakeReasonCode;
  /** 整体不支持时的默认可读说明（向后兼容旧字段）。 */
  reason?: string;
  /** 当前平台标识。 */
  platform?: KeepAwakePlatform;
  /** 分项能力探测结果。 */
  capabilities?: KeepAwakeCapabilities;
  /** 当前底层策略标识（仅供诊断/日志使用，不直接展示给普通用户）。 */
  backend?: KeepAwakeBackendId;
}

export interface KeepAwakeUpdateInput {
  enabled?: boolean;
  keepDisplay?: boolean;
}

export function normalizeKeepAwakePlatform(platform: string | undefined): KeepAwakePlatform {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') return platform;
  return 'other';
}

/**
 * 读取规范化的能力矩阵（兼容未返回 `capabilities` 字段的旧版服务端响应）。
 */
export function resolveKeepAwakeCapabilities(status?: KeepAwakeStatus | null): KeepAwakeCapabilities {
  if (!status) return { preventSleep: false, keepDisplay: false };
  if (status.capabilities) return status.capabilities;
  return {
    preventSleep: Boolean(status.supported),
    keepDisplay: Boolean(status.supported)
  };
}

/**
 * 判断「保持屏幕常亮」当前是否真实生效。
 */
export function isKeepDisplayActive(status?: KeepAwakeStatus | null): boolean {
  if (!status || !status.supported || !status.enabled) return false;
  if (typeof status.keepDisplayActive === 'boolean') return status.keepDisplayActive;
  const caps = resolveKeepAwakeCapabilities(status);
  return Boolean(status.keepDisplay && caps.keepDisplay);
}
