import { Cat } from 'lucide-react';

/**
 * 会话类型里的小猫标记。
 *
 * 主会话派出的侧边会话、侧边聊天标签都归到同一只猫上：它表达的是
 * 「这条会话由主会话派生」，而不是「这是一张便签」或「这是一条消息」。
 * 线条造型与终端 / 文件 / 日志等 lucide 面板图标一致，小尺寸下也能辨认。
 */
export function KittenGlyph({ size = 12, strokeWidth = 2, label, className }: {
  size?: number;
  strokeWidth?: number;
  label?: string;
  className?: string;
}) {
  return <Cat
    size={size}
    strokeWidth={strokeWidth}
    className={className}
    {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
  />;
}
