import { describe, expect, it } from 'vitest';
import {
  detectShortcutPlatform,
  formatShortcutKeys,
  formatShortcutMainKey,
  formatShortcutText,
  isMac,
  matchesShortcut,
  modKeyLabel,
  parseShortcutLabel,
  shortcutKeys,
  shortcutLabel,
  type Shortcut
} from './useShortcuts.js';

const event = (init: Partial<KeyboardEvent> & { key: string }) => ({
  key: init.key,
  metaKey: init.metaKey ?? false,
  ctrlKey: init.ctrlKey ?? false,
  altKey: init.altKey ?? false,
  shiftKey: init.shiftKey ?? false
});

describe('detectShortcutPlatform', () => {
  it('优先使用 userAgentData.platform 识别 macOS / Windows / Linux', () => {
    expect(detectShortcutPlatform({ userAgentData: { platform: 'macOS' }, platform: 'Win32' })).toBe('mac');
    expect(detectShortcutPlatform({ userAgentData: { platform: 'Windows' }, platform: 'Linux x86_64' })).toBe('windows');
    expect(detectShortcutPlatform({ userAgentData: { platform: 'Linux' }, userAgent: 'Mozilla/5.0' })).toBe('linux');
  });

  it('回退到 platform 与 userAgent 识别', () => {
    expect(detectShortcutPlatform({ platform: 'MacIntel' })).toBe('mac');
    expect(detectShortcutPlatform({ platform: 'iPad' })).toBe('mac');
    expect(detectShortcutPlatform({ platform: 'Win32' })).toBe('windows');
    expect(detectShortcutPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe('windows');
    expect(detectShortcutPlatform({ platform: 'Linux x86_64' })).toBe('linux');
    expect(detectShortcutPlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('linux');
    expect(detectShortcutPlatform({})).toBe('linux');
  });

  it('isMac / modKeyLabel 支持显式平台注入', () => {
    expect(isMac('mac')).toBe(true);
    expect(isMac('windows')).toBe(false);
    expect(isMac('linux')).toBe(false);
    expect(modKeyLabel('mac')).toBe('⌘');
    expect(modKeyLabel('windows')).toBe('Ctrl');
    expect(modKeyLabel('linux')).toBe('Ctrl');
  });
});

describe('matchesShortcut', () => {
  const terminal: Pick<Shortcut, 'key' | 'shift'> = { key: 't' };

  it('⌘T / Ctrl+T 都命中（默认兼容模式）', () => {
    expect(matchesShortcut(event({ key: 't', metaKey: true }), terminal)).toBe(true);
    expect(matchesShortcut(event({ key: 't', ctrlKey: true }), terminal)).toBe(true);
  });

  it('strictPlatform 模式下严格区分 macOS metaKey 与 Windows/Linux ctrlKey', () => {
    const search = { key: 'k', mod: true };
    expect(matchesShortcut(event({ key: 'k', metaKey: true }), search, { strictPlatform: true, platform: 'mac' })).toBe(true);
    expect(matchesShortcut(event({ key: 'k', ctrlKey: true }), search, { strictPlatform: true, platform: 'mac' })).toBe(false);

    expect(matchesShortcut(event({ key: 'k', ctrlKey: true }), search, { strictPlatform: true, platform: 'windows' })).toBe(true);
    expect(matchesShortcut(event({ key: 'k', metaKey: true }), search, { strictPlatform: true, platform: 'windows' })).toBe(false);

    expect(matchesShortcut(event({ key: 'k', ctrlKey: true }), search, { strictPlatform: true, platform: 'linux' })).toBe(true);
    expect(matchesShortcut(event({ key: 'k', metaKey: true }), search, { strictPlatform: true, platform: 'linux' })).toBe(false);
  });

  it('默认拒绝意外按下的 Alt（避免 Windows/Linux AltGr 误触）', () => {
    expect(matchesShortcut(event({ key: 'k', ctrlKey: true, altKey: true }), { key: 'k' })).toBe(false);
    expect(matchesShortcut(event({ key: 'k', metaKey: true, altKey: true }), { key: 'k', alt: true })).toBe(true);
  });

  it('不带修饰键不命中——输入框里打字不能触发面板', () => {
    expect(matchesShortcut(event({ key: 't' }), terminal)).toBe(false);
  });

  it('大小写不敏感（按住 shift 时 key 是大写）', () => {
    expect(matchesShortcut(event({ key: 'T', metaKey: true, shiftKey: true }), { key: 't', shift: true })).toBe(true);
  });

  it('⇧⌘S 与 ⌘S 是两回事，不互相命中', () => {
    const sideChat: Pick<Shortcut, 'key' | 'shift'> = { key: 's', shift: true };
    const plain: Pick<Shortcut, 'key' | 'shift'> = { key: 's' };
    expect(matchesShortcut(event({ key: 's', metaKey: true, shiftKey: true }), sideChat)).toBe(true);
    expect(matchesShortcut(event({ key: 's', metaKey: true }), sideChat)).toBe(false);
    expect(matchesShortcut(event({ key: 's', metaKey: true }), plain)).toBe(true);
    // 没要求 shift 的键位也不接受多按了 shift 的情况。
    expect(matchesShortcut(event({ key: 's', metaKey: true, shiftKey: true }), plain)).toBe(false);
  });

  it('支持显式 ctrl / alt 修饰键组合', () => {
    expect(matchesShortcut(event({ key: 'd', ctrlKey: true }), { key: 'd', mod: false, ctrl: true })).toBe(true);
    expect(matchesShortcut(event({ key: 'd', metaKey: true }), { key: 'd', mod: false, ctrl: true })).toBe(false);
  });

  it('别的键不命中', () => {
    expect(matchesShortcut(event({ key: 'k', metaKey: true }), terminal)).toBe(false);
  });
});

describe('formatShortcutKeys / formatShortcutText / shortcutLabel / parseShortcutLabel', () => {
  it('macOS 使用 Apple 原生符号与顺序 ⌃ ⌥ ⇧ ⌘', () => {
    expect(formatShortcutKeys({ mod: true, key: 'n' }, 'mac')).toEqual(['⌘', 'N']);
    expect(formatShortcutKeys({ mod: true, shift: true, key: 'b' }, 'mac')).toEqual(['⇧', '⌘', 'B']);
    expect(formatShortcutKeys({ ctrl: true, alt: true, shift: true, mod: true, key: 'x' }, 'mac')).toEqual(['⌃', '⌥', '⇧', '⌘', 'X']);
    expect(formatShortcutKeys({ mod: true, key: 'enter' }, 'mac')).toEqual(['⌘', '↩']);
    expect(formatShortcutKeys({ key: 'backspace' }, 'mac')).toEqual(['⌫']);
    expect(formatShortcutKeys({ key: 'escape' }, 'mac')).toEqual(['Esc']);
    expect(formatShortcutText({ mod: true, shift: true, key: 'd' }, 'mac')).toBe('⇧⌘D');
    expect(formatShortcutText({ mod: true, key: 'enter' }, 'mac')).toBe('⌘↩');
  });

  it('Windows 与 Linux 使用标准键名 Ctrl / Alt / Shift / Enter / Backspace / Esc', () => {
    for (const os of ['windows', 'linux'] as const) {
      expect(formatShortcutKeys({ mod: true, key: 'n' }, os)).toEqual(['Ctrl', 'N']);
      expect(formatShortcutKeys({ mod: true, shift: true, key: 'b' }, os)).toEqual(['Ctrl', 'Shift', 'B']);
      expect(formatShortcutKeys({ mod: true, ctrl: true, alt: true, shift: true, key: 'x' }, os)).toEqual(['Ctrl', 'Alt', 'Shift', 'X']);
      expect(formatShortcutKeys({ mod: true, key: 'enter' }, os)).toEqual(['Ctrl', 'Enter']);
      expect(formatShortcutKeys({ key: 'backspace' }, os)).toEqual(['Backspace']);
      expect(formatShortcutKeys({ key: 'escape' }, os)).toEqual(['Esc']);
      expect(formatShortcutText({ mod: true, shift: true, key: 'd' }, os)).toBe('Ctrl+Shift+D');
      expect(formatShortcutText({ mod: true, key: 'enter' }, os)).toBe('Ctrl+Enter');
      expect(shortcutKeys('b', true, os)).toEqual(['Ctrl', 'Shift', 'B']);
    }
  });

  it('formatShortcutMainKey 覆盖常见特殊键', () => {
    expect(formatShortcutMainKey('ArrowUp', 'mac')).toBe('↑');
    expect(formatShortcutMainKey('ArrowDown', 'windows')).toBe('↓');
    expect(formatShortcutMainKey('Tab', 'mac')).toBe('⇥');
    expect(formatShortcutMainKey('Tab', 'linux')).toBe('Tab');
    expect(formatShortcutMainKey(' ', 'windows')).toBe('Space');
  });

  it('parseShortcutLabel 正确拆分 macOS 紧凑符号与 Windows/Linux + 分隔字符串', () => {
    expect(parseShortcutLabel('⌘N')).toEqual(['⌘', 'N']);
    expect(parseShortcutLabel('⇧⌘S')).toEqual(['⇧', '⌘', 'S']);
    expect(parseShortcutLabel('⌘⇧B')).toEqual(['⌘', '⇧', 'B']);
    expect(parseShortcutLabel('Ctrl+Shift+S')).toEqual(['Ctrl', 'Shift', 'S']);
    expect(parseShortcutLabel('Ctrl+Enter')).toEqual(['Ctrl', 'Enter']);
    expect(parseShortcutLabel('Esc')).toEqual(['Esc']);
    expect(parseShortcutLabel('')).toEqual([]);
  });

  it('Mac 用 ⌘ / ⇧⌘（shortcutLabel 保持向后兼容）', () => {
    expect(shortcutLabel('t', false, true)).toBe('⌘T');
    expect(shortcutLabel('s', true, true)).toBe('⇧⌘S');
    expect(shortcutLabel('p', false, true)).toBe('⌘P');
  });

  it('其他平台用 Ctrl+，且 shift 写在中间', () => {
    expect(shortcutLabel('t', false, false)).toBe('Ctrl+T');
    expect(shortcutLabel('s', true, false)).toBe('Ctrl+Shift+S');
  });
});
