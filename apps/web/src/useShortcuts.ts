import { useRef } from 'react';
import { useEventListener } from 'ahooks';

/**
 * 全局快捷键与跨平台格式化模块。
 *
 * 约定：
 * - 键位与展示文案共用同一份结构化定义，避免「显示的」与「生效的」不一致。
 * - macOS 使用 Apple 原生修饰符顺序与符号：`⌃` / `⌥` / `⇧` / `⌘` / `↩` / `⌫` / `Esc`。
 * - Windows / Linux 使用标准键名：`Ctrl` / `Alt` / `Shift` / `Enter` / `Backspace` / `Esc`。
 * - 所有平台探测均支持传入模拟 navigator / platform，方便单测与预览校验。
 */
export type ShortcutPlatform = 'mac' | 'windows' | 'linux';

export interface NavigatorPlatformLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

export interface ShortcutSpec {
  /** 匹配用的主键（小写或标准键名，如 'k'、'enter'、'escape'、'backspace'、'arrowup'）。 */
  key: string;
  /** 主命令修饰键：macOS 为 ⌘ (metaKey)，Windows / Linux 为 Ctrl (ctrlKey)。 */
  mod?: boolean;
  /** 显式 Control 键（macOS 为 ⌃，Windows / Linux 为 Ctrl）。 */
  ctrl?: boolean;
  /** Alt / Option 键（macOS 为 ⌥，Windows / Linux 为 Alt）。 */
  alt?: boolean;
  /** Shift 键（macOS 为 ⇧，Windows / Linux 为 Shift）。 */
  shift?: boolean;
}

export interface Shortcut extends ShortcutSpec {
  /** 展示文案，例如 ⇧⌘S 或 Ctrl+Shift+S。 */
  label: string;
  description: string;
  /**
   * 仅在 Electron 桌面客户端的菜单里展示快捷键提示（例如 ⌘T / Ctrl+T 在普通浏览器中被「新建标签页」保留，
   * 网页无法拦截，展示会误导用户；仍保留 keydown 监听供桌面端与合成事件触发）。
   */
  desktopOnly?: boolean;
  run(): void;
}

/** 识别当前（或注入的）操作系统平台。 */
export function detectShortcutPlatform(nav?: NavigatorPlatformLike): ShortcutPlatform {
  const target = nav ?? (typeof navigator !== 'undefined' ? (navigator as NavigatorPlatformLike) : undefined);
  if (!target) return 'linux';
  const raw = (target.userAgentData?.platform || target.platform || target.userAgent || '').toLowerCase();
  if (/mac|iphone|ipad|ipod|darwin/.test(raw)) return 'mac';
  if (/win/.test(raw)) return 'windows';
  return 'linux';
}

/** 当前（或给定）平台是否为 macOS / Apple 家族。 */
export const isMac = (platform?: ShortcutPlatform): boolean => (platform ?? detectShortcutPlatform()) === 'mac';

/** 返回主命令修饰键文案：macOS 为 `⌘`，Windows / Linux 为 `Ctrl`。 */
export function modKeyLabel(platform: ShortcutPlatform = detectShortcutPlatform()): string {
  return platform === 'mac' ? '⌘' : 'Ctrl';
}

/** 规范化主键显示文案。 */
export function formatShortcutMainKey(key: string, platform: ShortcutPlatform = detectShortcutPlatform()): string {
  const mac = platform === 'mac';
  const lower = key.toLowerCase();
  switch (lower) {
    case 'enter':
    case 'return':
    case '↵':
    case '↩':
      return mac ? '↩' : 'Enter';
    case 'escape':
    case 'esc':
      return 'Esc';
    case 'backspace':
    case '⌫':
      return mac ? '⌫' : 'Backspace';
    case 'tab':
      return mac ? '⇥' : 'Tab';
    case ' ':
    case 'space':
      return 'Space';
    case 'arrowup':
      return '↑';
    case 'arrowdown':
      return '↓';
    case 'arrowleft':
      return '←';
    case 'arrowright':
      return '→';
    default:
      return key.length === 1 ? key.toUpperCase() : key;
  }
}

/**
 * 将结构化快捷键拆解为独立键帽序列（按操作系统原生顺序排列）。
 * - macOS: `⌃` → `⌥` → `⇧` → `⌘` → `<Key>`
 * - Windows / Linux: `Ctrl` → `Alt` → `Shift` → `<Key>`
 */
export function formatShortcutKeys(
  spec: ShortcutSpec,
  platform: ShortcutPlatform = detectShortcutPlatform()
): string[] {
  const mac = platform === 'mac';
  const tokens: string[] = [];

  if (mac) {
    if (spec.ctrl) tokens.push('⌃');
    if (spec.alt) tokens.push('⌥');
    if (spec.shift) tokens.push('⇧');
    if (spec.mod) tokens.push('⌘');
  } else {
    if (spec.mod || spec.ctrl) tokens.push('Ctrl');
    if (spec.alt) tokens.push('Alt');
    if (spec.shift) tokens.push('Shift');
  }

  tokens.push(formatShortcutMainKey(spec.key, platform));
  return tokens;
}

/**
 * 将结构化快捷键格式化为纯文本（适用于 Tooltip、aria-label、placeholder）。
 * - macOS: `⇧⌘S`、`⌘K`、`⌘↩`
 * - Windows / Linux: `Ctrl+Shift+S`、`Ctrl+K`、`Ctrl+Enter`
 */
export function formatShortcutText(
  spec: ShortcutSpec,
  platform: ShortcutPlatform = detectShortcutPlatform()
): string {
  const tokens = formatShortcutKeys(spec, platform);
  return platform === 'mac' ? tokens.join('') : tokens.join('+');
}

/**
 * 将预格式化字符串（如 `⇧⌘S`、`⌘⇧B`、`Ctrl+Shift+S`、`Ctrl+Enter`、`Esc`）解析为独立键帽数组。
 * 当调用方已有 `Shortcut.label` 字符串时，无需重复传结构化字段即可统一渲染独立键帽。
 */
export function parseShortcutLabel(label: string): string[] {
  const trimmed = label.trim();
  if (!trimmed) return [];

  // 带 + 分隔的 Windows/Linux 或通用形式，例如 Ctrl+Shift+S、Ctrl+Enter
  if (trimmed.includes('+') && trimmed.length > 1) {
    return trimmed
      .split('+')
      .map(part => part.trim())
      .filter(Boolean);
  }

  // macOS 紧凑符号序列，例如 ⇧⌘S、⌘⇧B、⌘↩、⌃⌥⇧⌘K
  const MAC_MOD_SYMBOLS = new Set(['⌃', '⌥', '⇧', '⌘']);
  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (MAC_MOD_SYMBOLS.has(ch)) {
      tokens.push(ch);
      i += 1;
      continue;
    }
    const rest = trimmed.slice(i);
    if (rest) tokens.push(rest);
    break;
  }
  return tokens;
}

/** 按当前平台拼展示文案：Mac 用 ⌘ / ⇧⌘，其他平台用 Ctrl+ / Ctrl+Shift+。 */
export function shortcutLabel(key: string, shift = false, mac = isMac()): string {
  const platform: ShortcutPlatform = mac ? 'mac' : 'windows';
  return formatShortcutText({ key, mod: true, shift }, platform);
}

/** 按当前平台拼结构化键帽数组（默认带主命令修饰键 mod）。 */
export function shortcutKeys(key: string, shift = false, platform: ShortcutPlatform = detectShortcutPlatform()): string[] {
  return formatShortcutKeys({ key, mod: true, shift }, platform);
}

export interface ShortcutMatchOptions {
  /**
   * 开启后严格按平台匹配主修饰键：
   * - macOS 仅接受 metaKey (⌘)，忽略 ctrlKey；
   * - Windows / Linux 仅接受 ctrlKey (Ctrl)，忽略 metaKey。
   * 默认 false 以兼容双端键盘混用与既有单测习惯。
   */
  strictPlatform?: boolean;
  platform?: ShortcutPlatform;
}

/** 这条事件是否命中该快捷键。导出来测，避免只能靠 DOM 事件测。 */
export function matchesShortcut(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey'> & Partial<Pick<KeyboardEvent, 'altKey'>>,
  shortcut: Pick<ShortcutSpec, 'key' | 'mod' | 'ctrl' | 'alt' | 'shift'>,
  options?: ShortcutMatchOptions
): boolean {
  const wantsMod = shortcut.mod ?? !shortcut.ctrl;
  const wantsCtrl = Boolean(shortcut.ctrl);
  const wantsAlt = Boolean(shortcut.alt);
  const wantsShift = Boolean(shortcut.shift);

  if (wantsMod) {
    if (options?.strictPlatform) {
      const mac = (options.platform ?? detectShortcutPlatform()) === 'mac';
      if (mac ? !event.metaKey : !event.ctrlKey) return false;
      if (mac && wantsCtrl !== event.ctrlKey) return false;
    } else if (!(event.metaKey || event.ctrlKey)) {
      return false;
    }
  } else if (wantsCtrl !== event.ctrlKey) {
    return false;
  }

  // 目标键位没要求 alt / shift 时也不允许它们被按下：⌘T 与 ⇧⌘T / AltGr+T 是两回事。
  if (wantsAlt !== Boolean(event.altKey)) return false;
  if (wantsShift !== event.shiftKey) return false;
  return event.key.toLowerCase() === shortcut.key.toLowerCase();
}

/**
 * 挂载全局快捷键。
 *
 * 表每次渲染都会是新数组，所以放进 ref 让监听器读最新值——否则要么把 listener 重挂一遍
 * （每次渲染都挂/拆一次 document 监听），要么闭包抓到旧的 run()。
 */
export function useShortcuts(shortcuts: Shortcut[]): void {
  const shortcutsRef = useRef(shortcuts);
  shortcutsRef.current = shortcuts;
  useEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    // 中文输入法组字过程中不响应（与仓库其他地方一致）。
    if (event.isComposing || event.keyCode === 229) return;
    const hit = shortcutsRef.current.find(shortcut => matchesShortcut(event, shortcut));
    if (!hit) return;
    // ⌘P 之类的浏览器默认行为必须盖掉，否则会弹打印框。
    event.preventDefault();
    hit.run();
  });
}
