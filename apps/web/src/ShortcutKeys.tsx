import {
  detectShortcutPlatform,
  formatShortcutKeys,
  parseShortcutLabel,
  type ShortcutPlatform,
  type ShortcutSpec
} from './useShortcuts';

export interface ShortcutKeysProps {
  /** 结构化快捷键定义（优先推荐，自动适配当前平台符号与顺序）。 */
  shortcut?: ShortcutSpec;
  /** 预格式化快捷键字符串（例如来自 Shortcut.label 或右键菜单条目）。 */
  label?: string;
  /** 显式键帽序列（例如 `['↑', '↓']` 或 `['1']`）。 */
  keys?: readonly string[];
  /** 显式指定平台（用于测试或跨平台预览）。 */
  platform?: ShortcutPlatform;
  /** 键帽视觉语义：默认中性灰、反色强调底（accent / 实心按钮）。 */
  tone?: 'default' | 'on-accent';
  /** 尺寸：default 为通用 19px，sm 为按钮内嵌 18px。 */
  size?: 'default' | 'sm';
  /** 默认对读屏隐藏（通常外层按钮/标签已含 aria-label 或可读文案）。 */
  ariaHidden?: boolean;
  testId?: string;
  className?: string;
}

/**
 * 统一跨平台快捷键键帽组。
 * - 自动按操作系统输出对应按键符号与顺序（macOS: `⇧` `⌘` `B`，Win/Linux: `Ctrl` `Shift` `B`）。
 * - 独立 `<kbd>` 键帽 + 舒适呼吸间距，文字型键名自动加宽横向内边距。
 */
export function ShortcutKeys({
  shortcut,
  label,
  keys,
  platform,
  tone = 'default',
  size = 'default',
  ariaHidden = true,
  testId,
  className = ''
}: ShortcutKeysProps) {
  const resolvedPlatform = platform ?? detectShortcutPlatform();
  const tokens = keys
    ? keys
    : shortcut
      ? formatShortcutKeys(shortcut, resolvedPlatform)
      : label
        ? parseShortcutLabel(label)
        : [];

  if (!tokens.length) return null;

  const toneClass = tone === 'on-accent' ? 'ui-kbd-on-accent' : '';
  const sizeClass = size === 'sm' ? 'ui-kbd-sm' : '';

  return (
    <span
      data-testid={testId}
      data-shortcut-platform={resolvedPlatform}
      aria-hidden={ariaHidden || undefined}
      className={['ui-shortcut', className].filter(Boolean).join(' ')}
    >
      {tokens.map((token, index) => {
        const isWide = Array.from(token).length > 1;
        const kbdClass = ['ui-kbd', sizeClass, isWide ? 'ui-kbd-wide' : '', toneClass].filter(Boolean).join(' ');
        return (
          <kbd key={`${index}:${token}`} className={kbdClass}>
            {token}
          </kbd>
        );
      })}
    </span>
  );
}
