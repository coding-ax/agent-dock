import { larkReactionEmojiOptions, normalizeLarkReactionEmoji } from './lark-reaction-emoji.js';

/**
 * 飞书原生行内表情（`post` 富文本 `tag: "emotion"`）映射目录。
 *
 * 所有 `code` 均来自飞书开放平台官方文档《表情文案说明》（`emojis-introduce`）
 * 与 `larkReactionEmojiOptions` 已验证的 `emoji_type` 枚举值；
 * 出站渲染 `post` 富文本时，仅将本目录内已验证的 `[表情名]` / `[CODE]` 编码为
 * `{ tag: 'emotion', emoji_type }`，未知方括号文案（如 `[INFO]`、`[TODO]`）
 * 以及代码块、行内代码、Markdown 链接 `[label](url)` 一律保持原样。
 */

export interface LarkInlineEmotionEntry {
  /** 飞书官方 `emoji_type`（区分大小写，如 `FACEPALM`、`OnIt`、`Fire`）。 */
  code: string;
  /** 不支持原生 emotion 节点时的 Unicode 回退字符。 */
  emoji: string;
  /** 中文展示名。 */
  label: string;
  /** 可匹配的行内方括号内文案（不含方括号，大小写不敏感）。 */
  tokens: readonly string[];
}

const extraVerifiedEmotions: readonly LarkInlineEmotionEntry[] = [
  { code: 'FACEPALM', emoji: '🤦', label: '捂脸', tokens: ['捂脸', '捂脸哭', '扶额', 'facepalm'] },
  { code: 'THINKING', emoji: '🤔', label: '思考', tokens: ['思考', 'thinking'] },
  { code: 'CHUCKLE', emoji: '🤭', label: '偷笑', tokens: ['偷笑', '窃笑', 'chuckle'] },
  { code: 'SMART', emoji: '😏', label: '机智', tokens: ['机智', '聪明', 'smart'] },
  { code: 'WITTY', emoji: '😉', label: '灵机一动', tokens: ['灵机一动', 'witty'] },
  { code: 'LOL', emoji: '😂', label: '破涕为笑', tokens: ['破涕为笑', '笑哭', 'lol'] },
  { code: 'SOB', emoji: '😭', label: '大哭', tokens: ['大哭', '哭泣', 'sob'] },
  { code: 'CRY', emoji: '😢', label: '流泪', tokens: ['流泪', '哭', '委屈', 'cry'] },
  { code: 'SWEAT', emoji: '😅', label: '汗', tokens: ['汗', '流汗', '冷汗', 'sweat'] },
  { code: 'PETRIFIED', emoji: '😱', label: '石化', tokens: ['石化', '惊呆', 'petrified'] },
  { code: 'SKULL', emoji: '💀', label: '骷髅', tokens: ['骷髅', '完蛋', 'skull'] },
  { code: 'SHAKE', emoji: '🤝', label: '握手', tokens: ['握手', '合作', 'shake'] },
  { code: 'SHY', emoji: '😳', label: '害羞', tokens: ['羞涩', 'shy'] }
];

const extraTokensByCode: Readonly<Record<string, readonly string[]>> = {
  OnIt: ['在办了', '收到', '正在处理'],
  THUMBSUP: ['赞', '点赞', '强', '棒', 'thumbsup'],
  OK: ['好的', 'ok', '没问题'],
  DONE: ['完成', '搞定', 'done'],
  HEART: ['爱心', '心', '红心', 'heart'],
  SMILE: ['微笑', '开心', '笑', 'smile'],
  LAUGH: ['大笑', '哈哈', 'laugh'],
  Fire: ['火', '火了', 'fire'],
  PARTY: ['庆祝', '撒花', '礼花', 'party'],
  GLANCE: ['偷看', '围观', '瞄一眼', 'glance'],
  CLAP: ['鼓掌', '拍手', 'clap'],
  FINGERHEART: ['比心', 'fingerheart'],
  PRAISE: ['赞赏', '夸奖', 'praise'],
  JIAYI: ['加一', '+1', 'jiayi'],
  WINK: ['眨眼', 'wink'],
  BLUSH: ['害羞', '脸红', 'blush'],
  YEAH: ['耶', '剪刀手', 'yeah'],
  WOW: ['哇', '惊讶', 'wow'],
  LOVE: ['爱了', '色', 'love'],
  MUSCLE: ['加油', '奋斗', '努力', 'muscle'],
  THANKS: ['感谢', '抱拳', '谢谢', 'thanks'],
  APPLAUSE: ['喝彩', 'applause'],
  ROSE: ['玫瑰', '花', 'rose'],
  BEER: ['啤酒', '干杯', 'beer'],
  CAKE: ['蛋糕', '生日', 'cake'],
  GIFT: ['礼物', 'gift'],
  Trophy: ['奖杯', 'trophy'],
  BOMB: ['炸弹', 'bomb'],
  Music: ['音乐', 'music'],
  FIREWORKS: ['烟花', 'fireworks'],
  HEARTBROKEN: ['心碎', 'heartbroken'],
  POOP: ['便便', 'poop'],
  Hundred: ['一百分', '100', '满分', 'hundred'],
  CheckMark: ['勾', '对勾', 'checkmark'],
  CrossMark: ['叉', '错叉', 'crossmark'],
  Coffee: ['咖啡', 'coffee'],
  Pin: ['图钉', '置顶', 'pin'],
  SALUTE: ['敬礼', 'salute'],
  OKR: ['okr', '目标'],
  ThumbsDown: ['踩', '弱', 'thumbsdown'],
  NO: ['不行', '禁止', 'no']
};

function buildCatalog(): readonly LarkInlineEmotionEntry[] {
  const entries: LarkInlineEmotionEntry[] = [];
  const seenCodes = new Set<string>();
  for (const option of larkReactionEmojiOptions) {
    const tokens = new Set<string>([option.code]);
    for (const part of option.label.split(/[\/／（()）\s]+/).map(item => item.trim()).filter(Boolean)) {
      tokens.add(part);
    }
    for (const alias of extraTokensByCode[option.code] ?? []) {
      tokens.add(alias);
    }
    entries.push({
      code: option.code,
      emoji: option.emoji,
      label: option.label,
      tokens: [...tokens]
    });
    seenCodes.add(option.code.toLowerCase());
  }
  for (const extra of extraVerifiedEmotions) {
    if (seenCodes.has(extra.code.toLowerCase())) continue;
    const tokens = new Set<string>([extra.code, extra.label, ...extra.tokens]);
    entries.push({
      code: extra.code,
      emoji: extra.emoji,
      label: extra.label,
      tokens: [...tokens]
    });
    seenCodes.add(extra.code.toLowerCase());
  }
  return entries;
}

export const larkInlineEmotionCatalog: readonly LarkInlineEmotionEntry[] = buildCatalog();

const byLowerCode = new Map<string, LarkInlineEmotionEntry>();
const byLowerToken = new Map<string, LarkInlineEmotionEntry>();
for (const entry of larkInlineEmotionCatalog) {
  byLowerCode.set(entry.code.toLowerCase(), entry);
  for (const token of entry.tokens) {
    const key = token.trim().toLowerCase();
    if (key && !byLowerToken.has(key)) {
      byLowerToken.set(key, entry);
    }
  }
}

export function findLarkInlineEmotionByCode(code: string | undefined): LarkInlineEmotionEntry | undefined {
  const trimmed = code?.trim();
  if (!trimmed) return undefined;
  return byLowerCode.get(trimmed.toLowerCase());
}

/**
 * 解析方括号内（或带方括号的）行内表情文案，如 `[捂脸]`、`捂脸`、`[赞]`、`[SMILE]`。
 * 未命中已验证官方映射时返回 `undefined`（避免误伤 `[INFO]` / `[TODO]` 等普通文本）。
 */
export function resolveLarkInlineEmotion(rawToken: string | undefined): LarkInlineEmotionEntry | undefined {
  const trimmed = rawToken?.trim();
  if (!trimmed) return undefined;
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  if (!inner) return undefined;
  return byLowerToken.get(inner.toLowerCase()) ?? byLowerCode.get(inner.toLowerCase());
}

/**
 * 规范化主动 reaction 输入（兼容 `[捂脸]` / `捂脸` / `[赞]` / `👍` / `:ok:` / `Fire` / `FACEPALM`）。
 * 空串返回 `''`，无效值返回 `undefined`。
 */
export function resolveLarkReactionEmojiInput(input: unknown): string | undefined {
  if (input === null || input === undefined) return '';
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (!trimmed) return '';
  const inline = resolveLarkInlineEmotion(trimmed);
  if (inline) return inline.code;
  return normalizeLarkReactionEmoji(trimmed);
}

export type LarkInlineTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'emotion'; code: string; emoji: string; raw: string };

const MAX_BRACKET_TOKEN_LENGTH = 24;

/**
 * 将文本切分为普通文本与已验证飞书行内表情片段：
 * - 跳过围栏代码块（```...```）与行内代码（`...`）；
 * - 跳过反斜杠转义（`\[赞]`）与 Markdown 链接（`[赞](https://...)`）；
 * - 未知 `[xxx]` 原样保留为文本。
 */
export function tokenizeLarkInlineEmotions(text: string): LarkInlineTextSegment[] {
  if (!text) return [];
  const segments: LarkInlineTextSegment[] = [];
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = segments.at(-1);
    if (prev?.kind === 'text') prev.text += chunk;
    else segments.push({ kind: 'text', text: chunk });
  };

  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) pushText(text.slice(plainStart, end));
  };

  while (i < text.length) {
    // 1. 围栏代码块：``` ... ```
    if (text.startsWith('```', i)) {
      const closeIdx = text.indexOf('```', i + 3);
      if (closeIdx >= 0) {
        i = closeIdx + 3;
        continue;
      }
      // 未闭合围栏按普通文本处理至结尾，防止代码块内容被误解析。
      i = text.length;
      break;
    }

    // 2. 行内代码：` ... `
    if (text[i] === '`') {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      const delim = '`'.repeat(tickLen);
      const closeIdx = text.indexOf(delim, i + tickLen);
      if (closeIdx >= 0) {
        i = closeIdx + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }

    // 3. 候选 [emotion] 令牌
    if (text[i] === '[') {
      const escaped = i > 0 && text[i - 1] === '\\';
      if (!escaped) {
        const maxSearch = Math.min(text.length, i + MAX_BRACKET_TOKEN_LENGTH + 2);
        let closeIdx = -1;
        for (let j = i + 1; j < maxSearch; j += 1) {
          const ch = text[j];
          if (ch === '\n' || ch === '\r' || ch === '[') break;
          if (ch === ']') {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx > i + 1) {
          // Markdown 链接 `[label](url)` 不转为表情。
          const isMarkdownLink = text[closeIdx + 1] === '(';
          if (!isMarkdownLink) {
            const inner = text.slice(i + 1, closeIdx);
            const matched = resolveLarkInlineEmotion(inner);
            if (matched) {
              flushPlain(i);
              segments.push({
                kind: 'emotion',
                code: matched.code,
                emoji: matched.emoji,
                raw: text.slice(i, closeIdx + 1)
              });
              i = closeIdx + 1;
              plainStart = i;
              continue;
            }
          }
        }
      }
    }

    i += 1;
  }

  flushPlain(text.length);
  return segments;
}

export function hasLarkInlineEmotions(text: string): boolean {
  return tokenizeLarkInlineEmotions(text).some(segment => segment.kind === 'emotion');
}

export type LarkPostInlineElement =
  | { tag: 'text'; text: string }
  | { tag: 'emotion'; emoji_type: string };

/** 将普通文本编码为飞书 `post` 行内元素序列（含原生 `emotion` 节点）。 */
export function encodeLarkTextWithEmotions(text: string): LarkPostInlineElement[] {
  const segments = tokenizeLarkInlineEmotions(text);
  if (segments.length === 0) return [];
  return segments.map(segment => (
    segment.kind === 'emotion'
      ? { tag: 'emotion' as const, emoji_type: segment.code }
      : { tag: 'text' as const, text: segment.text }
  ));
}

export type LarkEmotionFallbackMode = 'unicode' | 'literal';

function fallbackTextForEmotion(emojiType: string, mode: LarkEmotionFallbackMode): string {
  const entry = findLarkInlineEmotionByCode(emojiType);
  if (mode === 'literal') {
    return `[${entry?.label ?? emojiType}]`;
  }
  return entry?.emoji ?? `[${emojiType}]`;
}

function fallbackParagraphElements(
  paragraph: unknown,
  mode: LarkEmotionFallbackMode
): unknown {
  if (!Array.isArray(paragraph)) return paragraph;
  const out: Array<Record<string, unknown>> = [];
  for (const rawEl of paragraph) {
    if (!rawEl || typeof rawEl !== 'object' || Array.isArray(rawEl)) continue;
    const el = rawEl as Record<string, unknown>;
    if (el.tag === 'emotion') {
      const emojiType = String(el.emoji_type ?? '').trim();
      const text = fallbackTextForEmotion(emojiType || 'SMILE', mode);
      const prev = out.at(-1);
      if (prev && prev.tag === 'text' && typeof prev.text === 'string') {
        prev.text += text;
      } else {
        out.push({ tag: 'text', text });
      }
      continue;
    }
    if (el.tag === 'text' && typeof el.text === 'string') {
      const prev = out.at(-1);
      if (prev && prev.tag === 'text' && typeof prev.text === 'string') {
        prev.text += el.text;
        continue;
      }
    }
    out.push({ ...el });
  }
  return out;
}

/**
 * 将飞书 `post` 富文本内容中的 `tag: "emotion"` 元素安全降级为 Unicode 或 `[表情名]` 纯文本，
 * 并合并相邻 `text` 节点。用于平台/租户拒绝 `emotion` 标签或特定 `emoji_type`（如 230001）时的无感回退。
 */
export function fallbackLarkPostEmotions(
  postContent: unknown,
  mode: LarkEmotionFallbackMode = 'unicode'
): unknown {
  if (!postContent || typeof postContent !== 'object' || Array.isArray(postContent)) {
    return postContent;
  }
  const record = postContent as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    return {
      ...record,
      content: record.content.map(paragraph => fallbackParagraphElements(paragraph, mode))
    };
  }
  const next: Record<string, unknown> = {};
  for (const [localeKey, value] of Object.entries(record)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as Record<string, unknown>).content)) {
      const body = value as Record<string, unknown>;
      next[localeKey] = {
        ...body,
        content: (body.content as unknown[]).map(paragraph => fallbackParagraphElements(paragraph, mode))
      };
    } else {
      next[localeKey] = value;
    }
  }
  return next;
}

/** 判断飞书 `post` 内是否包含任意 `tag: "emotion"` 元素。 */
export function postContentHasEmotionElements(postContent: unknown): boolean {
  if (!postContent || typeof postContent !== 'object' || Array.isArray(postContent)) return false;
  const record = postContent as Record<string, unknown>;
  const checkRows = (rows: unknown): boolean => Array.isArray(rows)
    && rows.some(row => Array.isArray(row) && row.some(el => el && typeof el === 'object' && (el as Record<string, unknown>).tag === 'emotion'));
  if (Array.isArray(record.content)) return checkRows(record.content);
  return Object.values(record).some(value => value && typeof value === 'object' && checkRows((value as Record<string, unknown>).content));
}
