import type { Locale } from '@agent-dock/agent-dock-shared';
import type { ResolvedTranslateTargetLang } from './api';
import { bi } from './i18n';
import type { SelectionRect, SelectionSourceKind } from './selection-quote';

/** 与服务端 MAX_TRANSLATE_CHARS 保持一致，避免超长选区发往上游后被拒。 */
export const MAX_SELECTION_TRANSLATE_CHARS = 6_000;

export interface SelectionTranslateRequest {
  id: number;
  text: string;
  rect: SelectionRect;
  sourceKind: SelectionSourceKind;
}

export interface TranslatePopoverPlacement {
  left: number;
  top: number;
  width: number;
  maxBodyHeight: number;
  placement: 'top' | 'bottom';
}

export type TranslateInlineSegment = { kind: 'text' | 'code'; value: string };

export interface FormattedTranslateError {
  kind: 'unconfigured' | 'forbidden' | 'unauthorized' | 'error';
  message: string;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 计算划词翻译结果浮层的 fixed 定位与自适应尺寸：
 * - 桌面端宽 400px，移动端（<= 480px）自动占满视口并保留左右 12px 安全边距，零横向溢出；
 * - 默认置于选区下方，便于对照上方原文阅读；下方空间不足且上方更宽裕时自动翻转至上方；
 * - 随流式译文高度增长重新钳位在视口安全区内，彻底避免被 `overflow-y-auto` 容器裁切或掉出屏幕。
 */
export function computeTranslatePopoverPosition({
  anchorRect,
  popoverHeight,
  viewport,
  preferPlacement = 'bottom',
  gap = 10,
  margin = 12
}: {
  anchorRect: SelectionRect;
  popoverHeight: number;
  viewport: { width: number; height: number };
  preferPlacement?: 'top' | 'bottom';
  gap?: number;
  margin?: number;
}): TranslatePopoverPlacement {
  const maxAvailableWidth = Math.max(220, viewport.width - margin * 2);
  const width = viewport.width <= 480
    ? maxAvailableWidth
    : Math.min(400, maxAvailableWidth);

  const idealLeft = anchorRect.left + anchorRect.width / 2 - width / 2;
  const left = Math.round(clamp(idealLeft, margin, viewport.width - width - margin));

  const effectiveHeight = Math.min(Math.max(popoverHeight, 96), Math.max(120, viewport.height - margin * 2));
  const spaceBelow = viewport.height - anchorRect.bottom - gap - margin;
  const spaceAbove = anchorRect.top - gap - margin;

  let placement: 'top' | 'bottom' = preferPlacement;
  if (preferPlacement === 'bottom' && spaceBelow < effectiveHeight && spaceAbove > spaceBelow) {
    placement = 'top';
  } else if (preferPlacement === 'top' && spaceAbove < effectiveHeight && spaceBelow > spaceAbove) {
    placement = 'bottom';
  }

  const rawTop = placement === 'bottom'
    ? anchorRect.bottom + gap
    : anchorRect.top - effectiveHeight - gap;
  const top = Math.round(clamp(rawTop, margin, Math.max(margin, viewport.height - effectiveHeight - margin)));

  const maxBodyHeight = Math.round(clamp(Math.min(260, viewport.height * 0.44), 120, 280));

  return { left, top, width, maxBodyHeight, placement };
}

function stripCodeAndPaths(text: string): string {
  const stripped = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:^|[\s([{"'“「])(?:\/?[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/g, ' ')
    .replace(/\b[A-Za-z0-9_-]+\.(?:tsx?|jsx?|mjs|cjs|css|json|md|ya?ml|sh|py|rs|go|sql|html)\b/g, ' ')
    .trim();
  return stripped || text;
}

/** 与服务端 resolveTranslateTargetLanguage 保持一致的客户端目标语预测，避免首帧方向切换闪烁。 */
export function inferClientTargetLang(text: string, uiLocale: Locale): ResolvedTranslateTargetLang {
  const sample = stripCodeAndPaths(text);
  const cjkCount = (sample.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const kanaOrHangulCount = (sample.match(/[\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const latinCount = (sample.match(/[A-Za-z]/g) ?? []).length;

  if (kanaOrHangulCount > 0 && kanaOrHangulCount >= Math.max(2, Math.floor(cjkCount * 0.25))) {
    return uiLocale === 'en-US' ? 'en-US' : 'zh-CN';
  }
  if (cjkCount > 0 && (latinCount === 0 || cjkCount / (cjkCount + latinCount * 0.35) >= 0.45)) {
    return 'en-US';
  }
  if (cjkCount === 0 && latinCount === 0) {
    const otherLetters = (sample.match(/\p{L}/gu) ?? []).length;
    if (otherLetters > 0 && uiLocale === 'en-US') return 'en-US';
  }
  return 'zh-CN';
}

/** 轻量切分译文中的单行反引号片段（`code`），在零 Markdown 解析开销下突出显示标识符与路径。 */
export function splitTranslatedInlineCode(text: string): TranslateInlineSegment[] {
  if (!text) return [];
  const segments: TranslateInlineSegment[] = [];
  const re = /`([^`\n]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: 'text', value: text.slice(lastIndex, match.index) });
    }
    segments.push({ kind: 'code', value: match[1]! });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * 将后端错误码与原始信息映射为面向普通用户的简洁双语文案：
 * - 不直接甩出内部错误码或技术栈；
 * - 在 `en-US` 界面下严格屏蔽后端可能返回的中文错误串，保证零中文泄漏。
 */
export function formatTranslateErrorMessage(
  code: string | undefined,
  rawMessage: string | undefined,
  locale: Locale
): FormattedTranslateError {
  switch (code) {
    case 'LLM_NOT_CONFIGURED':
      return {
        kind: 'unconfigured',
        message: bi(
          '还没有可用的模型连接，配置后即可划词翻译。',
          'No model connection configured yet. Set one up to translate selections.',
          locale
        )
      };
    case 'FORBIDDEN':
      return {
        kind: 'forbidden',
        message: bi(
          '当前分享链接不支持划词翻译。',
          'Selection translation is unavailable in shared session links.',
          locale
        )
      };
    case 'LLM_UNAUTHORIZED':
      return {
        kind: 'unauthorized',
        message: bi(
          '模型密钥无效或已过期，请检查模型设置。',
          'Model credentials are invalid or expired. Check your model settings.',
          locale
        )
      };
    case 'INVALID_ASSIST_INPUT':
    case 'TEXT_TOO_LONG':
      return {
        kind: 'error',
        message: bi(
          `选中的文本过长（最多 ${MAX_SELECTION_TRANSLATE_CHARS} 字符），请缩小范围后重试。`,
          `Selection is too long (up to ${MAX_SELECTION_TRANSLATE_CHARS.toLocaleString()} characters). Try a shorter passage.`,
          locale
        )
      };
    case 'LLM_TIMEOUT':
      return {
        kind: 'error',
        message: bi('翻译响应超时，请稍后重试。', 'Translation timed out. Please try again.', locale)
      };
    case 'LLM_RATE_LIMIT':
    case 'LLM_QUOTA':
      return {
        kind: 'error',
        message: bi('模型请求过于频繁，请稍后重试。', 'Model rate limit reached. Try again shortly.', locale)
      };
    case 'LLM_NETWORK':
      return {
        kind: 'error',
        message: bi('无法连接到模型服务，请检查网络或地址配置。', 'Could not reach the model service. Check your connection or settings.', locale)
      };
    case 'LLM_EMPTY_REPLY':
    case 'LLM_EMPTY_RESPONSE':
    case 'LLM_STREAM_INTERRUPTED':
      return {
        kind: 'error',
        message: bi('本次未返回译文，请重试。', 'No translation was returned. Please try again.', locale)
      };
    default: {
      const cleaned = rawMessage?.trim();
      if (locale === 'en-US') {
        if (cleaned && cleaned.length <= 140 && !CJK_CHAR_RE.test(cleaned)) {
          return { kind: 'error', message: cleaned };
        }
        return {
          kind: 'error',
          message: 'Translation failed. Please try again.'
        };
      }
      if (cleaned && cleaned.length <= 120) {
        return { kind: 'error', message: cleaned };
      }
      return {
        kind: 'error',
        message: '翻译失败，请稍后重试。'
      };
    }
  }
}
