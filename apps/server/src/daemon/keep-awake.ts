import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { posix as posixPath, win32 as win32Path } from 'node:path';
import {
  DESKTOP_KEEP_AWAKE_TOKEN_ENV,
  DESKTOP_KEEP_AWAKE_URL_ENV,
  normalizeKeepAwakePlatform,
  type ConfigRepository,
  type KeepAwakeBackendId,
  type KeepAwakeCapabilities,
  type KeepAwakePlatform,
  type KeepAwakeReasonCode,
  type KeepAwakeStatus,
  type KeepAwakeUpdateInput
} from '@agent-dock/agent-dock-shared';

/**
 * 跨平台「运行时永不休眠 / 保持屏幕常亮（Keep Awake）」服务。
 *
 * 核心安全原则（绝不修改全局电源计划）：
 * 所有平台均采用**绑定进程 / 内核句柄 / 会话连接生命周期**的抑制机制；进程正常退出、被强杀
 * 或崩溃时，操作系统自动解除电源抑制，绝不会留下永久无法息屏休眠的脏状态：
 * - Electron 桌面端：通过本机回环令牌桥接调用原生 `powerSaveBlocker`（覆盖 macOS / Windows / Linux）；
 * - macOS (`darwin`)：`caffeinate -imsu [-d] -w <pid>`（通过 `-w` 绑定本进程退出即释）；
 * - Windows (`win32`)：隐藏子进程调用 Win32 `SetThreadExecutionState` + `PowerCreateRequest`，
 *   同时监听 `stdin` EOF 与父进程 PID 退出，并做 `READY` 握手确认；
 * - Linux (`linux`)：
 *   - 防系统休眠：优先 `systemd-inhibit --what=sleep --mode=block` 包装读取 `stdin` 的极轻 POSIX sh，
 *     父进程强杀时管道 EOF 立即释放锁（无桌面服务器同样有效）；
 *   - 防息屏/屏保：仅在检测到图形会话（`DISPLAY` / `WAYLAND_DISPLAY`）时启用，分层按桌面环境尝试
 *     `gnome-session-inhibit`、`kde-inhibit` 与 `python3` Session D-Bus（`org.freedesktop.ScreenSaver` /
 *     `org.gnome.SessionManager` / `org.freedesktop.portal.Inhibit` / XFCE / MATE / Cinnamon），
 *     无图形界面的 Linux 服务器诚实上报 `capabilities.keepDisplay = false`。
 *
 * 偏好存 configs 表，服务重启后按上次选择恢复；启动失败不拖垮主服务。
 */
export const keepAwakeConfigKey = 'system.keepAwake';
export const defaultCaffeinatePath = '/usr/bin/caffeinate';
export const DEFAULT_READY_TIMEOUT_MS = 12_000;
export const DEFAULT_BRIDGE_TIMEOUT_MS = 5_000;

export type {
  KeepAwakeBackendId,
  KeepAwakeCapabilities,
  KeepAwakePlatform,
  KeepAwakeReasonCode,
  KeepAwakeStatus,
  KeepAwakeUpdateInput
};

interface StoredKeepAwake {
  enabled: boolean;
  keepDisplay: boolean;
}

interface DesktopBridgeConfig {
  url: string;
  token: string;
}

interface LinuxProbe {
  hasGraphicalSession: boolean;
  hasSessionBus: boolean;
  hasSystemdRuntime: boolean;
  isGnomeLike: boolean;
  isKdeLike: boolean;
  systemdInhibitPath?: string;
  gnomeSessionInhibitPath?: string;
  kdeInhibitPath?: string;
  python3Path?: string;
  shPath: string;
}

export interface KeepAwakeProbeResult {
  platform: KeepAwakePlatform;
  supported: boolean;
  capabilities: KeepAwakeCapabilities;
  reasonCode?: KeepAwakeReasonCode;
  reason?: string;
  preferredBackend: KeepAwakeBackendId;
  desktopBridge?: DesktopBridgeConfig;
  caffeinatePath?: string;
  powershellPath?: string;
  linux?: LinuxProbe;
}

export interface KeepAwakeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  caffeinatePath?: string;
  powershellPath?: string;
  config?: ConfigRepository;
  /** 绑定的服务进程 PID；测试里可覆盖。 */
  daemonPid?: number;
  spawn?: typeof spawn;
  exists?: (path: string) => boolean;
  /** 可选覆盖二进制探测（测试用）。 */
  resolveBinary?: (name: string) => string | undefined;
  /** 可选覆盖 `/run/systemd/system` 探测（测试用）。 */
  systemdRuntime?: boolean;
  /** 子进程 `READY` 握手超时（毫秒）。 */
  readyTimeoutMs?: number;
  /** Electron 桌面桥接 HTTP 客户端（测试可注入）。 */
  fetch?: typeof globalThis.fetch;
}

const LINUX_HOLD_SH_SCRIPT = 'printf "READY\\n"; while IFS= read -r line; do [ "$line" = "EXIT" ] && break; done';

const REASON_MESSAGES: Record<KeepAwakeReasonCode, string> = {
  unsupported_platform: '当前操作系统暂不支持防休眠控制。',
  runtime_mode_unsupported: '当前运行方式暂不支持防休眠控制。',
  missing_macos_helper: '当前 macOS 环境缺少系统电源控制组件，暂无法开启。',
  missing_windows_helper: '当前 Windows 环境缺少系统电源脚本运行组件，暂无法开启。',
  missing_linux_inhibitor: '当前 Linux 环境未检测到可用的系统电源保持能力，暂无法开启。',
  linux_headless_no_display: '当前为无桌面环境，仅支持永不休眠。',
  linux_display_inhibitor_unavailable: '当前桌面环境未检测到可用的防息屏接口，仅支持永不休眠。'
};

function readEnvInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function parseLoopbackBridge(env: NodeJS.ProcessEnv): DesktopBridgeConfig | undefined {
  const rawUrl = env[DESKTOP_KEEP_AWAKE_URL_ENV]?.trim();
  const token = env[DESKTOP_KEEP_AWAKE_TOKEN_ENV]?.trim();
  if (!rawUrl || !token) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
      return undefined;
    }
    return { url: rawUrl.replace(/\/+$/, ''), token };
  } catch {
    return undefined;
  }
}

function resolvePosixBinary(
  name: string,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
  standardDirs: readonly string[] = ['/usr/bin', '/bin', '/usr/local/bin']
): string | undefined {
  const seen = new Set<string>();
  const dirs: string[] = [];
  const pushDir = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    dirs.push(trimmed);
  };
  for (const dir of standardDirs) pushDir(dir);
  for (const entry of (env.PATH ?? '').split(':')) pushDir(entry);
  for (const dir of dirs) {
    const candidate = posixPath.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

function resolveWindowsPowerShell(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
  explicitPath?: string
): string | undefined {
  if (explicitPath) return exists(explicitPath) ? explicitPath : undefined;

  const systemRoot = readEnvInsensitive(env, 'SystemRoot') ?? 'C:\\Windows';
  const programFiles = readEnvInsensitive(env, 'ProgramFiles') ?? 'C:\\Program Files';
  const candidates: string[] = [
    win32Path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    win32Path.join(programFiles, 'PowerShell', '7', 'pwsh.exe')
  ];

  const pathValue = readEnvInsensitive(env, 'PATH') ?? '';
  const pathDirs = pathValue.split(';').map(entry => entry.trim()).filter(Boolean);
  for (const dir of pathDirs) candidates.push(win32Path.join(dir, 'powershell.exe'));
  for (const dir of pathDirs) candidates.push(win32Path.join(dir, 'pwsh.exe'));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 生成 Windows 隐藏 PowerShell 电源保持脚本（兼容 Windows PowerShell 5.1 / C# 5 与 PowerShell 7+）。
 *
 * - 主线程调用 `SetThreadExecutionState`（强制成功），同时尽力申请 `PowerCreateRequest`
 *   （含 `PowerRequestExecutionRequired` 改善 Modern Standby 兼容性）；
 * - 后台线程同时监听 `stdin` EOF / `EXIT` 与父进程 PID 退出，任一触发立即释放句柄并清零状态退出；
 * - 即使本进程被强杀，Windows 内核也会自动撤销线程执行状态与 PowerRequest 内核句柄。
 */
export function buildWindowsKeepAwakeScript(options: { keepDisplay: boolean; parentPid?: number }): string {
  const keepDisplayLiteral = options.keepDisplay ? '$true' : '$false';
  const parentPid = Number.isInteger(options.parentPid) && (options.parentPid as number) > 0
    ? Math.floor(options.parentPid as number)
    : 0;
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Diagnostics;',
    'using System.Runtime.InteropServices;',
    'using System.Threading;',
    '',
    'public static class AgentDockKeepAwakeNative {',
    '    public const uint ES_CONTINUOUS = 0x80000000;',
    '    public const uint ES_SYSTEM_REQUIRED = 0x00000001;',
    '    public const uint ES_DISPLAY_REQUIRED = 0x00000002;',
    '    public const int PowerRequestDisplayRequired = 0;',
    '    public const int PowerRequestSystemRequired = 1;',
    '    public const int PowerRequestExecutionRequired = 3;',
    '',
    '    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '    public struct POWER_REQUEST_CONTEXT {',
    '        public uint Version;',
    '        public uint Flags;',
    '        [MarshalAs(UnmanagedType.LPWStr)]',
    '        public string SimpleReasonString;',
    '    }',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern uint SetThreadExecutionState(uint esFlags);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern IntPtr PowerCreateRequest(ref POWER_REQUEST_CONTEXT context);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern bool PowerSetRequest(IntPtr powerRequest, int requestType);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern bool PowerClearRequest(IntPtr powerRequest, int requestType);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern bool CloseHandle(IntPtr handle);',
    '',
    '    public static int Run(bool keepDisplay, int parentPid) {',
    '        uint flags = ES_CONTINUOUS | ES_SYSTEM_REQUIRED | (keepDisplay ? ES_DISPLAY_REQUIRED : 0u);',
    '        if (SetThreadExecutionState(flags) == 0) {',
    '            Console.Error.WriteLine("SetThreadExecutionState failed");',
    '            return 2;',
    '        }',
    '        IntPtr reqHandle = IntPtr.Zero;',
    '        bool setSystem = false;',
    '        bool setExec = false;',
    '        bool setDisplay = false;',
    '        try {',
    '            var ctx = new POWER_REQUEST_CONTEXT {',
    '                Version = 0,',
    '                Flags = 1,',
    '                SimpleReasonString = "AgentDock Keep Awake"',
    '            };',
    '            reqHandle = PowerCreateRequest(ref ctx);',
    '            if (reqHandle != IntPtr.Zero && reqHandle != new IntPtr(-1)) {',
    '                setSystem = PowerSetRequest(reqHandle, PowerRequestSystemRequired);',
    '                setExec = PowerSetRequest(reqHandle, PowerRequestExecutionRequired);',
    '                if (keepDisplay) {',
    '                    setDisplay = PowerSetRequest(reqHandle, PowerRequestDisplayRequired);',
    '                }',
    '            }',
    '        } catch {',
    '            reqHandle = IntPtr.Zero;',
    '        }',
    '        using (var exitSignal = new ManualResetEvent(false)) {',
    '            var stdinThread = new Thread(() => {',
    '                try {',
    '                    string line;',
    '                    while ((line = Console.In.ReadLine()) != null) {',
    '                        if (line.Trim().Equals("EXIT", StringComparison.OrdinalIgnoreCase)) break;',
    '                    }',
    '                } catch {',
    '                } finally {',
    '                    try { exitSignal.Set(); } catch { }',
    '                }',
    '            }) { IsBackground = true };',
    '            stdinThread.Start();',
    '            if (parentPid > 0) {',
    '                var parentThread = new Thread(() => {',
    '                    try {',
    '                        using (var proc = Process.GetProcessById(parentPid)) {',
    '                            proc.WaitForExit();',
    '                        }',
    '                    } catch {',
    '                    } finally {',
    '                        try { exitSignal.Set(); } catch { }',
    '                    }',
    '                }) { IsBackground = true };',
    '                parentThread.Start();',
    '            }',
    '            Console.Out.WriteLine("READY");',
    '            Console.Out.Flush();',
    '            try {',
    '                exitSignal.WaitOne();',
    '            } finally {',
    '                if (reqHandle != IntPtr.Zero && reqHandle != new IntPtr(-1)) {',
    '                    try {',
    '                        if (setDisplay) PowerClearRequest(reqHandle, PowerRequestDisplayRequired);',
    '                        if (setExec) PowerClearRequest(reqHandle, PowerRequestExecutionRequired);',
    '                        if (setSystem) PowerClearRequest(reqHandle, PowerRequestSystemRequired);',
    '                        CloseHandle(reqHandle);',
    '                    } catch { }',
    '                }',
    '                try { SetThreadExecutionState(ES_CONTINUOUS); } catch { }',
    '            }',
    '        }',
    '        return 0;',
    '    }',
    '}',
    "'@",
    `exit ([AgentDockKeepAwakeNative]::Run(${keepDisplayLiteral}, ${parentPid}))`
  ].join('\n');
}

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * 生成 Linux Session D-Bus 生命周期绑定抑制脚本（零第三方 pip 依赖，兼容系统自带 PyGObject `gi` 与 `dbus-python`）。
 *
 * - 支持 `org.freedesktop.ScreenSaver`（KDE / XFCE / GNOME / Cinnamon / MATE / LXQt）、
 *   `org.gnome.SessionManager`、`org.freedesktop.portal.Inhibit`（Wayland Portal）、
 *   `org.xfce.ScreenSaver` / `org.mate.ScreenSaver` / `org.cinnamon.ScreenSaver` 与
 *   `org.freedesktop.PowerManagement.Inhibit`；
 * - 抑制锁直接绑定在 D-Bus 连接生命周期上：收到 `stdin` EOF / `EXIT` / `SIGTERM` 时显式 `UnInhibit` 退出；
 *   即使进程被强杀，D-Bus 守护进程断开连接后也会立即自动释放抑制。
 */
export function buildLinuxDbusKeepAwakeScript(options: { preventSleep: boolean; keepDisplay: boolean }): string {
  const preventSleepPy = options.preventSleep ? 'True' : 'False';
  const keepDisplayPy = options.keepDisplay ? 'True' : 'False';
  return [
    'import signal, sys',
    `PREVENT_SLEEP = ${preventSleepPy}`,
    `KEEP_DISPLAY = ${keepDisplayPy}`,
    'APP = "AgentDock"',
    'REASON = "AgentDock Keep Awake"',
    'cleanups = []',
    '',
    'def acquire_gio():',
    '    from gi.repository import Gio, GLib',
    '    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)',
    '    flags = (8 if KEEP_DISPLAY else 0) | (4 if PREVENT_SLEEP else 0)',
    '    def call(dest, path, iface, method, params, reply_type=None):',
    '        return bus.call_sync(dest, path, iface, method, params, reply_type, Gio.DBusCallFlags.NONE, 3000, None)',
    '    got_display = not KEEP_DISPLAY',
    '    got_sleep = not PREVENT_SLEEP',
    '    if KEEP_DISPLAY:',
    '        for dest, path, iface in [',
    '            ("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver", "org.freedesktop.ScreenSaver"),',
    '            ("org.xfce.ScreenSaver", "/org/xfce/ScreenSaver", "org.xfce.ScreenSaver"),',
    '            ("org.mate.ScreenSaver", "/org/mate/ScreenSaver", "org.mate.ScreenSaver"),',
    '            ("org.cinnamon.ScreenSaver", "/org/cinnamon/ScreenSaver", "org.cinnamon.ScreenSaver"),',
    '        ]:',
    '            try:',
    '                res = call(dest, path, iface, "Inhibit", GLib.Variant("(ss)", (APP, REASON)), GLib.VariantType("(u)"))',
    '                cookie = res.unpack()[0]',
    '                cleanups.append(lambda d=dest, p=path, i=iface, c=cookie: call(d, p, i, "UnInhibit", GLib.Variant("(u)", (c,))))',
    '                got_display = True',
    '                break',
    '            except Exception:',
    '                pass',
    '    if (not got_display) or (not got_sleep):',
    '        try:',
    '            res = call("org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager", "Inhibit", GLib.Variant("(susu)", (APP, 0, REASON, flags or 8)), GLib.VariantType("(u)"))',
    '            cookie = res.unpack()[0]',
    '            cleanups.append(lambda c=cookie: call("org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager", "Uninhibit", GLib.Variant("(u)", (c,))))',
    '            if KEEP_DISPLAY:',
    '                got_display = True',
    '            if PREVENT_SLEEP:',
    '                got_sleep = True',
    '        except Exception:',
    '            pass',
    '    if (not got_display) or (not got_sleep):',
    '        try:',
    '            res = call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Inhibit", "Inhibit", GLib.Variant("(sua{sv})", ("", flags or 8, {"reason": GLib.Variant("s", REASON)})), GLib.VariantType("(o)"))',
    '            handle_path = res.unpack()[0]',
    '            cleanups.append(lambda p=handle_path: call("org.freedesktop.portal.Desktop", p, "org.freedesktop.portal.Request", "Close", None))',
    '            if KEEP_DISPLAY:',
    '                got_display = True',
    '            if PREVENT_SLEEP:',
    '                got_sleep = True',
    '        except Exception:',
    '            pass',
    '    if not got_sleep:',
    '        try:',
    '            res = call("org.freedesktop.PowerManagement", "/org/freedesktop/PowerManagement/Inhibit", "org.freedesktop.PowerManagement.Inhibit", "Inhibit", GLib.Variant("(ss)", (APP, REASON)), GLib.VariantType("(u)"))',
    '            cookie = res.unpack()[0]',
    '            cleanups.append(lambda c=cookie: call("org.freedesktop.PowerManagement", "/org/freedesktop/PowerManagement/Inhibit", "org.freedesktop.PowerManagement.Inhibit", "UnInhibit", GLib.Variant("(u)", (c,))))',
    '            got_sleep = True',
    '        except Exception:',
    '            pass',
    '    return got_display and got_sleep',
    '',
    'def acquire_dbus():',
    '    import dbus',
    '    bus = dbus.SessionBus()',
    '    flags = (8 if KEEP_DISPLAY else 0) | (4 if PREVENT_SLEEP else 0)',
    '    got_display = not KEEP_DISPLAY',
    '    got_sleep = not PREVENT_SLEEP',
    '    if KEEP_DISPLAY:',
    '        for dest, path, iface in [',
    '            ("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver", "org.freedesktop.ScreenSaver"),',
    '            ("org.xfce.ScreenSaver", "/org/xfce/ScreenSaver", "org.xfce.ScreenSaver"),',
    '            ("org.mate.ScreenSaver", "/org/mate/ScreenSaver", "org.mate.ScreenSaver"),',
    '            ("org.cinnamon.ScreenSaver", "/org/cinnamon/ScreenSaver", "org.cinnamon.ScreenSaver"),',
    '        ]:',
    '            try:',
    '                proxy = dbus.Interface(bus.get_object(dest, path), iface)',
    '                cookie = proxy.Inhibit(APP, REASON)',
    '                cleanups.append(lambda pr=proxy, c=cookie: pr.UnInhibit(c))',
    '                got_display = True',
    '                break',
    '            except Exception:',
    '                pass',
    '    if (not got_display) or (not got_sleep):',
    '        try:',
    '            proxy = dbus.Interface(bus.get_object("org.gnome.SessionManager", "/org/gnome/SessionManager"), "org.gnome.SessionManager")',
    '            cookie = proxy.Inhibit(APP, dbus.UInt32(0), REASON, dbus.UInt32(flags or 8))',
    '            cleanups.append(lambda pr=proxy, c=cookie: pr.Uninhibit(c))',
    '            if KEEP_DISPLAY:',
    '                got_display = True',
    '            if PREVENT_SLEEP:',
    '                got_sleep = True',
    '        except Exception:',
    '            pass',
    '    if (not got_display) or (not got_sleep):',
    '        try:',
    '            proxy = dbus.Interface(bus.get_object("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop"), "org.freedesktop.portal.Inhibit")',
    '            handle_path = proxy.Inhibit("", dbus.UInt32(flags or 8), {"reason": REASON})',
    '            req = dbus.Interface(bus.get_object("org.freedesktop.portal.Desktop", handle_path), "org.freedesktop.portal.Request")',
    '            cleanups.append(lambda r=req: r.Close())',
    '            if KEEP_DISPLAY:',
    '                got_display = True',
    '            if PREVENT_SLEEP:',
    '                got_sleep = True',
    '        except Exception:',
    '            pass',
    '    if not got_sleep:',
    '        try:',
    '            proxy = dbus.Interface(bus.get_object("org.freedesktop.PowerManagement", "/org/freedesktop/PowerManagement/Inhibit"), "org.freedesktop.PowerManagement.Inhibit")',
    '            cookie = proxy.Inhibit(APP, REASON)',
    '            cleanups.append(lambda pr=proxy, c=cookie: pr.UnInhibit(c))',
    '            got_sleep = True',
    '        except Exception:',
    '            pass',
    '    return got_display and got_sleep',
    '',
    'def release_all():',
    '    for fn in reversed(cleanups):',
    '        try:',
    '            fn()',
    '        except Exception:',
    '            pass',
    '    cleanups.clear()',
    '',
    'def on_signal(_signum, _frame):',
    '    release_all()',
    '    sys.exit(0)',
    '',
    'signal.signal(signal.SIGTERM, on_signal)',
    'signal.signal(signal.SIGINT, on_signal)',
    '',
    'ok = False',
    'for loader in (acquire_gio, acquire_dbus):',
    '    try:',
    '        if loader():',
    '            ok = True',
    '            break',
    '    except Exception:',
    '        release_all()',
    'if not ok:',
    '    release_all()',
    '    sys.stderr.write("No desktop D-Bus inhibitor available\\n")',
    '    sys.exit(2)',
    'sys.stdout.write("READY\\n")',
    'sys.stdout.flush()',
    'try:',
    '    for line in sys.stdin:',
    '        if line.strip().upper() == "EXIT":',
    '            break',
    'finally:',
    '    release_all()',
  ].join('\n');
}

/**
 * 探测当前运行环境的跨平台防休眠与防息屏能力矩阵（纯逻辑可注入，供运行时与单测共用）。
 */
export function probeKeepAwakeEnvironment(options: KeepAwakeOptions = {}): KeepAwakeProbeResult {
  const rawPlatform = options.platform ?? process.platform;
  const platform = normalizeKeepAwakePlatform(rawPlatform);
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;

  const desktopBridge = parseLoopbackBridge(env);
  if (desktopBridge) {
    return {
      platform,
      supported: true,
      capabilities: { preventSleep: true, keepDisplay: true },
      preferredBackend: 'electron-power-save-blocker',
      desktopBridge
    };
  }

  if (platform === 'darwin') {
    const caffeinatePath = options.caffeinatePath ?? defaultCaffeinatePath;
    if (!exists(caffeinatePath)) {
      return {
        platform,
        supported: false,
        capabilities: { preventSleep: false, keepDisplay: false },
        reasonCode: 'missing_macos_helper',
        reason: REASON_MESSAGES.missing_macos_helper,
        preferredBackend: 'none'
      };
    }
    return {
      platform,
      supported: true,
      capabilities: { preventSleep: true, keepDisplay: true },
      preferredBackend: 'macos-caffeinate',
      caffeinatePath
    };
  }

  if (platform === 'win32') {
    const powershellPath = resolveWindowsPowerShell(env, exists, options.powershellPath);
    if (!powershellPath) {
      return {
        platform,
        supported: false,
        capabilities: { preventSleep: false, keepDisplay: false },
        reasonCode: 'missing_windows_helper',
        reason: REASON_MESSAGES.missing_windows_helper,
        preferredBackend: 'none'
      };
    }
    return {
      platform,
      supported: true,
      capabilities: { preventSleep: true, keepDisplay: true },
      preferredBackend: 'windows-power-request',
      powershellPath
    };
  }

  if (platform === 'linux') {
    const findBin = (name: string, dirs?: readonly string[]) =>
      options.resolveBinary ? options.resolveBinary(name) : resolvePosixBinary(name, env, exists, dirs);

    const hasGraphicalSession = Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
    const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
    const hasSessionBus = Boolean(env.DBUS_SESSION_BUS_ADDRESS?.trim())
      || Boolean(xdgRuntimeDir && exists(posixPath.join(xdgRuntimeDir, 'bus')));
    const hasSystemdRuntime = options.systemdRuntime ?? exists('/run/systemd/system');

    const desktopHint = `${env.XDG_CURRENT_DESKTOP ?? ''} ${env.DESKTOP_SESSION ?? ''}`.toLowerCase();
    const isGnomeLike = /\b(gnome|ubuntu|pop|budgie|pantheon|unity|cinnamon)\b/.test(desktopHint)
      || desktopHint.includes('gnome')
      || desktopHint.includes('ubuntu');
    const isKdeLike = /\b(kde|plasma)\b/.test(desktopHint) || desktopHint.includes('kde') || desktopHint.includes('plasma');

    const systemdInhibitPath = findBin('systemd-inhibit');
    const gnomeSessionInhibitPath = findBin('gnome-session-inhibit');
    const kdeInhibitPath = findBin('kde-inhibit');
    const python3Path = findBin('python3');
    const shPath = findBin('sh', ['/bin', '/usr/bin', '/usr/local/bin']) ?? '/bin/sh';

    const hasSystemd = Boolean(systemdInhibitPath && hasSystemdRuntime);
    const hasGnomeInhibit = Boolean(hasGraphicalSession && gnomeSessionInhibitPath);
    const hasKdeInhibit = Boolean(hasGraphicalSession && kdeInhibitPath);
    const hasPythonDbus = Boolean(hasGraphicalSession && hasSessionBus && python3Path);

    const preventSleep = hasSystemd || hasGnomeInhibit || hasKdeInhibit || hasPythonDbus;
    if (!preventSleep) {
      return {
        platform,
        supported: false,
        capabilities: { preventSleep: false, keepDisplay: false },
        reasonCode: 'missing_linux_inhibitor',
        reason: REASON_MESSAGES.missing_linux_inhibitor,
        preferredBackend: 'none'
      };
    }

    let keepDisplay = false;
    let keepDisplayReasonCode: KeepAwakeReasonCode | undefined;
    let keepDisplayReason: string | undefined;

    if (!hasGraphicalSession) {
      keepDisplay = false;
      keepDisplayReasonCode = 'linux_headless_no_display';
      keepDisplayReason = REASON_MESSAGES.linux_headless_no_display;
    } else if (isGnomeLike) {
      // GNOME Shell / Mutter 仅依赖 systemd-inhibit --what=idle 并不能可靠阻止息屏，需要会话级抑制。
      keepDisplay = hasGnomeInhibit || hasPythonDbus;
      if (!keepDisplay) {
        keepDisplayReasonCode = 'linux_display_inhibitor_unavailable';
        keepDisplayReason = REASON_MESSAGES.linux_display_inhibitor_unavailable;
      }
    } else {
      keepDisplay = hasKdeInhibit || hasPythonDbus || hasGnomeInhibit || hasSystemd;
      if (!keepDisplay) {
        keepDisplayReasonCode = 'linux_display_inhibitor_unavailable';
        keepDisplayReason = REASON_MESSAGES.linux_display_inhibitor_unavailable;
      }
    }

    const preferredBackend: KeepAwakeBackendId = hasSystemd
      ? 'linux-systemd-inhibit'
      : isGnomeLike && hasGnomeInhibit
        ? 'linux-gnome-session'
        : isKdeLike && hasKdeInhibit
          ? 'linux-kde-inhibit'
          : hasPythonDbus
            ? 'linux-dbus-screensaver'
            : hasGnomeInhibit
              ? 'linux-gnome-session'
              : 'linux-kde-inhibit';

    return {
      platform,
      supported: true,
      capabilities: {
        preventSleep: true,
        keepDisplay,
        ...(keepDisplayReasonCode ? { keepDisplayReasonCode } : {}),
        ...(keepDisplayReason ? { keepDisplayReason } : {})
      },
      preferredBackend,
      linux: {
        hasGraphicalSession,
        hasSessionBus,
        hasSystemdRuntime,
        isGnomeLike,
        isKdeLike,
        ...(systemdInhibitPath ? { systemdInhibitPath } : {}),
        ...(gnomeSessionInhibitPath ? { gnomeSessionInhibitPath } : {}),
        ...(kdeInhibitPath ? { kdeInhibitPath } : {}),
        ...(python3Path ? { python3Path } : {}),
        shPath
      }
    };
  }

  return {
    platform,
    supported: false,
    capabilities: { preventSleep: false, keepDisplay: false },
    reasonCode: 'unsupported_platform',
    reason: REASON_MESSAGES.unsupported_platform,
    preferredBackend: 'none'
  };
}

interface SpawnReadySpec {
  command: string;
  args: string[];
  spawnOptions: SpawnOptions;
  waitForReadyLine: boolean;
  label: string;
}

export class KeepAwakeService {
  private activeChildren: ChildProcess[] = [];
  private activeBridge: DesktopBridgeConfig | undefined;
  private enabled = false;
  private keepDisplay = false;
  private activeKeepDisplay = false;
  private activeBackend: KeepAwakeBackendId = 'none';
  /** 串行化开关操作：连点两个开关时不会并发拉起多个抑制进程。 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: KeepAwakeOptions = {}) {}

  get caffeinatePath(): string {
    return this.options.caffeinatePath ?? defaultCaffeinatePath;
  }

  probe(): KeepAwakeProbeResult {
    return probeKeepAwakeEnvironment(this.options);
  }

  private hasActiveAssertion(): boolean {
    return this.activeBridge !== undefined || this.activeChildren.length > 0;
  }

  status(): KeepAwakeStatus {
    const probed = this.probe();
    if (!probed.supported) {
      return {
        supported: false,
        enabled: false,
        keepDisplay: false,
        keepDisplayActive: false,
        platform: probed.platform,
        capabilities: probed.capabilities,
        backend: 'none',
        ...(probed.reasonCode ? { reasonCode: probed.reasonCode } : {}),
        ...(probed.reason ? { reason: probed.reason } : {})
      };
    }
    const running = this.enabled && this.hasActiveAssertion();
    return {
      supported: true,
      enabled: running,
      keepDisplay: this.keepDisplay,
      keepDisplayActive: running && this.activeKeepDisplay && probed.capabilities.keepDisplay,
      platform: probed.platform,
      capabilities: probed.capabilities,
      backend: running ? this.activeBackend : probed.preferredBackend
    };
  }

  /** 服务启动时恢复上次的选择。失败只影响这个功能，不阻断启动。 */
  async restore(): Promise<void> {
    const probed = this.probe();
    if (!probed.supported || !this.options.config) return;
    const stored = await this.readStored();
    this.keepDisplay = stored.keepDisplay;
    if (!stored.enabled) return;
    // 若跨机器或切换为无桌面环境恢复，自动降级为仅防休眠而不阻断恢复。
    const effectiveKeepDisplay = stored.keepDisplay && probed.capabilities.keepDisplay;
    try {
      await this.start(probed, effectiveKeepDisplay);
      this.enabled = true;
    } catch (error) {
      console.warn(`[keep-awake] 恢复永不休眠失败：${error instanceof Error ? error.message : String(error)}`);
      await this.persist({ enabled: false, keepDisplay: this.keepDisplay }).catch(() => undefined);
    }
  }

  async set(input: KeepAwakeUpdateInput): Promise<KeepAwakeStatus> {
    const run = this.queue.then(() => this.apply(input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async apply(input: KeepAwakeUpdateInput): Promise<KeepAwakeStatus> {
    const probed = this.probe();
    if (!probed.supported) {
      throw new Error(probed.reason ?? REASON_MESSAGES.unsupported_platform);
    }
    if (input.keepDisplay === true && !probed.capabilities.keepDisplay) {
      throw new Error(probed.capabilities.keepDisplayReason ?? REASON_MESSAGES.linux_display_inhibitor_unavailable);
    }

    const nextEnabled = input.enabled ?? this.enabled;
    const nextKeepDisplay = input.keepDisplay ?? this.keepDisplay;
    const effectiveKeepDisplay = nextKeepDisplay && probed.capabilities.keepDisplay;

    if (!nextEnabled) {
      await this.stopAsync();
      this.enabled = false;
      this.keepDisplay = nextKeepDisplay;
    } else if (!this.hasActiveAssertion() || effectiveKeepDisplay !== this.activeKeepDisplay) {
      // 桌面 Electron bridge 原生支持无空窗模式切换；子进程后端先停旧再启新。
      if (probed.desktopBridge) {
        this.keepDisplay = nextKeepDisplay;
        try {
          await this.applyDesktopBridge(probed.desktopBridge, true, effectiveKeepDisplay);
          this.activeBridge = probed.desktopBridge;
          this.activeKeepDisplay = effectiveKeepDisplay;
          this.activeBackend = 'electron-power-save-blocker';
          this.enabled = true;
        } catch (error) {
          this.stopSync();
          this.enabled = false;
          await this.persist({ enabled: false, keepDisplay: nextKeepDisplay }).catch(() => undefined);
          throw new Error(`无法开启永不休眠：${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        await this.stopAsync();
        this.enabled = false;
        this.keepDisplay = nextKeepDisplay;
        try {
          await this.start(probed, effectiveKeepDisplay);
          this.enabled = true;
        } catch (error) {
          await this.persist({ enabled: false, keepDisplay: nextKeepDisplay }).catch(() => undefined);
          throw new Error(`无法开启永不休眠：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else {
      this.keepDisplay = nextKeepDisplay;
    }

    await this.persist({ enabled: this.enabled, keepDisplay: this.keepDisplay });
    return this.status();
  }

  /** 服务退出时释放断言；保留偏好，下次启动恢复。 */
  close(): void {
    this.stopSync();
    this.enabled = false;
  }

  private async start(probed: KeepAwakeProbeResult, effectiveKeepDisplay: boolean): Promise<void> {
    if (probed.desktopBridge) {
      await this.applyDesktopBridge(probed.desktopBridge, true, effectiveKeepDisplay);
      this.activeBridge = probed.desktopBridge;
      this.activeKeepDisplay = effectiveKeepDisplay;
      this.activeBackend = 'electron-power-save-blocker';
      return;
    }

    if (probed.platform === 'darwin') {
      const pid = String(this.options.daemonPid ?? process.pid);
      const args = ['-imsu', ...(effectiveKeepDisplay ? ['-d'] : []), '-w', pid];
      const child = await this.spawnAndAwaitReady({
        command: probed.caffeinatePath ?? this.caffeinatePath,
        args,
        spawnOptions: { stdio: 'ignore' },
        waitForReadyLine: false,
        label: 'macOS keep-awake'
      });
      this.attachActiveChildren([child], 'macos-caffeinate', effectiveKeepDisplay);
      return;
    }

    if (probed.platform === 'win32') {
      const script = buildWindowsKeepAwakeScript({
        keepDisplay: effectiveKeepDisplay,
        parentPid: this.options.daemonPid ?? process.pid
      });
      const encoded = encodePowerShellCommand(script);
      const child = await this.spawnAndAwaitReady({
        command: probed.powershellPath!,
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        spawnOptions: {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        },
        waitForReadyLine: true,
        label: 'Windows keep-awake'
      });
      this.attachActiveChildren([child], 'windows-power-request', effectiveKeepDisplay);
      return;
    }

    if (probed.platform === 'linux' && probed.linux) {
      await this.startLinux(probed.linux, effectiveKeepDisplay);
      return;
    }

    throw new Error(probed.reason ?? REASON_MESSAGES.unsupported_platform);
  }

  private async startLinux(linux: LinuxProbe, effectiveKeepDisplay: boolean): Promise<void> {
    const holdArgs = [linux.shPath, '-c', LINUX_HOLD_SH_SCRIPT];
    const hasSystemd = Boolean(linux.systemdInhibitPath && linux.hasSystemdRuntime);
    const env = this.options.env ?? process.env;
    const spawnOptions: SpawnOptions = { stdio: ['pipe', 'pipe', 'pipe'], env };

    const buildDesktopCandidates = (needSleep: boolean, needDisplay: boolean): Array<{ backend: KeepAwakeBackendId; spec: SpawnReadySpec }> => {
      const list: Array<{ backend: KeepAwakeBackendId; spec: SpawnReadySpec }> = [];
      const addGnome = () => {
        if (!linux.hasGraphicalSession || !linux.gnomeSessionInhibitPath) return;
        const inhibitFlags: string[] = [];
        if (needDisplay) inhibitFlags.push('--inhibit', 'idle');
        if (needSleep) inhibitFlags.push('--inhibit', 'suspend');
        if (inhibitFlags.length === 0) inhibitFlags.push('--inhibit', 'idle');
        list.push({
          backend: 'linux-gnome-session',
          spec: {
            command: linux.gnomeSessionInhibitPath,
            args: ['--app-id', 'AgentDock', '--reason', 'AgentDock Keep Awake', ...inhibitFlags, ...holdArgs],
            spawnOptions,
            waitForReadyLine: true,
            label: 'GNOME session inhibit'
          }
        });
      };
      const addKde = () => {
        if (!linux.hasGraphicalSession || !linux.kdeInhibitPath) return;
        const flags: string[] = [];
        if (needDisplay) flags.push('--screenSaver');
        if (needSleep) flags.push('--power');
        if (flags.length === 0) flags.push('--power');
        list.push({
          backend: 'linux-kde-inhibit',
          spec: {
            command: linux.kdeInhibitPath,
            args: [...flags, ...holdArgs],
            spawnOptions,
            waitForReadyLine: true,
            label: 'KDE inhibit'
          }
        });
      };
      const addPythonDbus = () => {
        if (!linux.hasGraphicalSession || !linux.hasSessionBus || !linux.python3Path) return;
        list.push({
          backend: 'linux-dbus-screensaver',
          spec: {
            command: linux.python3Path,
            args: ['-u', '-c', buildLinuxDbusKeepAwakeScript({ preventSleep: needSleep, keepDisplay: needDisplay })],
            spawnOptions,
            waitForReadyLine: true,
            label: 'Linux desktop session inhibit'
          }
        });
      };

      if (linux.isGnomeLike) {
        addGnome();
        addPythonDbus();
        addKde();
      } else if (linux.isKdeLike) {
        addKde();
        addPythonDbus();
        addGnome();
      } else {
        addPythonDbus();
        addGnome();
        addKde();
      }
      return list;
    };

    const started: ChildProcess[] = [];
    try {
      let systemdChild: ChildProcess | undefined;
      if (hasSystemd) {
        const what = effectiveKeepDisplay ? 'sleep:idle' : 'sleep';
        systemdChild = await this.spawnAndAwaitReady({
          command: linux.systemdInhibitPath!,
          args: ['--what=' + what, '--who=AgentDock', '--why=AgentDock Keep Awake', '--mode=block', ...holdArgs],
          spawnOptions,
          waitForReadyLine: true,
          label: 'Linux sleep inhibit'
        });
        started.push(systemdChild);
      }

      if (!effectiveKeepDisplay) {
        if (systemdChild) {
          this.attachActiveChildren(started, 'linux-systemd-inhibit', false);
          return;
        }
        // 无 systemd 桌面环境（如 OpenRC / Void / Artix）：走桌面会话抑制防休眠。
        const candidates = buildDesktopCandidates(true, false);
        let lastError: Error | undefined;
        for (const candidate of candidates) {
          try {
            const child = await this.spawnAndAwaitReady(candidate.spec);
            started.push(child);
            this.attachActiveChildren(started, candidate.backend, false);
            return;
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));
          }
        }
        throw lastError ?? new Error(REASON_MESSAGES.missing_linux_inhibitor);
      }

      // effectiveKeepDisplay === true：需要同时确保防息屏生效。
      const candidates = buildDesktopCandidates(!systemdChild, true);
      let desktopChild: ChildProcess | undefined;
      let desktopBackend: KeepAwakeBackendId | undefined;
      let lastDesktopError: Error | undefined;
      for (const candidate of candidates) {
        try {
          desktopChild = await this.spawnAndAwaitReady(candidate.spec);
          desktopBackend = candidate.backend;
          started.push(desktopChild);
          break;
        } catch (error) {
          lastDesktopError = error instanceof Error ? error : new Error(String(error));
        }
      }

      if (systemdChild && desktopChild) {
        this.attachActiveChildren(started, 'linux-systemd-and-desktop', true);
        return;
      }
      if (desktopChild && desktopBackend) {
        this.attachActiveChildren(started, desktopBackend, true);
        return;
      }
      // 非 GNOME 桌面（如 KDE / Wayland swayidle / hypridle）上，systemd-inhibit --what=sleep:idle 已可抑制空闲息屏。
      if (systemdChild && !linux.isGnomeLike) {
        this.attachActiveChildren(started, 'linux-systemd-inhibit', true);
        return;
      }
      throw lastDesktopError ?? new Error(REASON_MESSAGES.linux_display_inhibitor_unavailable);
    } catch (error) {
      for (const child of started) this.terminateChild(child);
      throw error;
    }
  }

  private async spawnAndAwaitReady(spec: SpawnReadySpec): Promise<ChildProcess> {
    const child = (this.options.spawn ?? spawn)(spec.command, spec.args, spec.spawnOptions);
    // 防止子进程提前退出时写入 stdin 触发未捕获 EPIPE 异常。
    child.stdin?.on('error', () => {});
    if (!spec.waitForReadyLine) {
      try {
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        return child;
      } catch (error) {
        this.terminateChild(child);
        throw error;
      }
    }

    const timeoutMs = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    return await new Promise<ChildProcess>((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';

      const cleanupListeners = () => {
        clearTimeout(timer);
        child.removeListener('error', onError);
        child.removeListener('exit', onEarlyExit);
        child.stdout?.removeListener('data', onStdout);
        child.stderr?.removeListener('data', onStderr);
        // 排空后续输出，避免管道缓冲满导致子进程阻塞。
        child.stdout?.resume();
        child.stderr?.resume();
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        this.terminateChild(child);
        reject(err);
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(child);
      };

      const onError = (err: Error) => fail(err);
      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const detail = stderrBuf.trim();
        fail(new Error(detail || `${spec.label} exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'null'})`));
      };
      const onStdout = (chunk: Buffer | string) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        if (lines.some(line => line.trim() === 'READY')) {
          succeed();
        }
      };
      const onStderr = (chunk: Buffer | string) => {
        if (stderrBuf.length < 4_096) stderrBuf += String(chunk);
      };

      const timer = setTimeout(() => {
        fail(new Error(`${spec.label} 启动超时`));
      }, timeoutMs);
      timer.unref?.();

      child.once('error', onError);
      child.once('exit', onEarlyExit);
      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
    });
  }

  private attachActiveChildren(children: ChildProcess[], backend: KeepAwakeBackendId, keepDisplayActive: boolean): void {
    this.activeChildren = children;
    this.activeBackend = backend;
    this.activeKeepDisplay = keepDisplayActive;
    for (const child of children) {
      // 正常关闭走 stop()，会先摘掉 exit 监听；能走到这里说明抑制进程被外部终止。
      child.once('exit', () => {
        if (!this.activeChildren.includes(child)) return;
        const siblings = this.activeChildren.filter(item => item !== child);
        this.activeChildren = [];
        this.activeKeepDisplay = false;
        this.activeBackend = 'none';
        this.enabled = false;
        for (const sibling of siblings) this.terminateChild(sibling);
        void this.persist({ enabled: false, keepDisplay: this.keepDisplay });
      });
    }
  }

  private terminateChild(child: ChildProcess): void {
    child.removeAllListeners('exit');
    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.once('error', () => {});
        child.stdin.end('EXIT\n');
      }
    } catch { /* stdin 已关闭 */ }
    if (child.exitCode === null && !child.killed) {
      try { child.kill('SIGTERM'); } catch { /* 已经退出 */ }
    }
  }

  private async applyDesktopBridge(bridge: DesktopBridgeConfig, enabled: boolean, keepDisplay: boolean): Promise<void> {
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_BRIDGE_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetchImpl(`${bridge.url}/apply`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bridge.token}`
        },
        body: JSON.stringify({ enabled, keepDisplay }),
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(`桌面电源桥接返回异常状态（${response.status}）`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async releaseDesktopBridge(bridge: DesktopBridgeConfig): Promise<void> {
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_BRIDGE_TIMEOUT_MS);
    timer.unref?.();
    try {
      await fetchImpl(`${bridge.url}/release`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        signal: controller.signal
      });
    } catch {
      /* 桌面退出时连接可能已断开，忽略释放异常 */
    } finally {
      clearTimeout(timer);
    }
  }

  private async stopAsync(): Promise<void> {
    const bridge = this.activeBridge;
    const children = this.activeChildren;
    this.activeBridge = undefined;
    this.activeChildren = [];
    this.activeKeepDisplay = false;
    this.activeBackend = 'none';
    for (const child of children) this.terminateChild(child);
    if (bridge) await this.releaseDesktopBridge(bridge);
  }

  private stopSync(): void {
    const bridge = this.activeBridge;
    const children = this.activeChildren;
    this.activeBridge = undefined;
    this.activeChildren = [];
    this.activeKeepDisplay = false;
    this.activeBackend = 'none';
    for (const child of children) this.terminateChild(child);
    if (bridge) void this.releaseDesktopBridge(bridge);
  }

  private async readStored(): Promise<StoredKeepAwake> {
    try {
      const raw = await this.options.config?.get(keepAwakeConfigKey);
      if (!raw) return { enabled: false, keepDisplay: false };
      const parsed = JSON.parse(raw) as Partial<StoredKeepAwake> | null;
      return { enabled: parsed?.enabled === true, keepDisplay: parsed?.keepDisplay === true };
    } catch {
      return { enabled: false, keepDisplay: false };
    }
  }

  private async persist(value: StoredKeepAwake): Promise<void> {
    await this.options.config?.set(keepAwakeConfigKey, JSON.stringify(value));
  }
}
