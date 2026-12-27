import {
  BUILTIN_GEN_UI_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  isStewardSession,
  type InboxReviewSignal,
  type OutputPluginRegistry,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import { isSideSessionDirectUserMessage } from '../assistant/user-pause.js';

/** 内部自动整理 / 交接 / 恢复轮次：既不向用户出拍板卡，也不进入新结果。 */
const HIDDEN_REVIEW_ORIGINS = new Set(['maintenance', 'handoff', 'recovery']);

/** 属于系统/定时/自动化而非人类直接发起的 task.origin。 */
const NON_USER_FOLLOWUP_ORIGINS = new Set([
  'injected',
  'assistant_reply',
  'maintenance',
  'handoff',
  'recovery',
  'schedule',
  'webhook',
  'sources-router',
  'system',
  'board-mention'
]);

const NON_USER_FOLLOWUP_ORIGIN_PREFIXES = ['steward:', 'lark-avatar:', 'router:', 'delegated:'];

const MAIN_SYSTEM_PROMPT_MARKERS = [
  '以下是 daemon 汇总的督办信号',
  '以下是 daemon 发起的整理轮次',
  '以下是上一代小猫的交接说明'
];

/** 判断一条 TaskRecord 是否属于人类在该会话里发出的后续消息（用于自动将更早轮次标为已读）。 */
export function isUserFollowUpTask(task: TaskRecord): boolean {
  if (task.status === 'cancelled') return false;
  const origin = task.origin?.trim();
  if (origin) {
    if (NON_USER_FOLLOWUP_ORIGINS.has(origin)) return false;
    if (NON_USER_FOLLOWUP_ORIGIN_PREFIXES.some(prefix => origin.startsWith(prefix))) return false;
    if (
      origin === 'ask-user-question-answer'
      || origin === 'ask_user_question_answer'
      || origin === 'confirm_action_interaction'
      || origin === 'emoji'
      || origin.startsWith('output-plugin:')
    ) {
      return true;
    }
  }
  const prompt = task.prompt?.trim() ?? '';
  if (!prompt) return false;
  if (!isSideSessionDirectUserMessage(prompt, origin)) return false;
  if (MAIN_SYSTEM_PROMPT_MARKERS.some(marker => prompt.includes(marker))) return false;
  return true;
}

/** 内部非用户会话前缀（飞书替身 / 路由 / 内部代理会话）：与通知中心口径保持一致。 */
const INTERNAL_SESSION_SOURCE_PREFIXES = ['lark-avatar', 'router', 'delegated'];

const RICH_BLOCKS_FENCE_RE = /^`{3,}\s*(?:metrics|steps)\b[^\n]*\n([\s\S]*?)^`{3,}\s*$/m;
const GEN_UI_FENCE_RE = /^`{3,}\s*(?:openui|a2ui)\b[^\n]*\n[\s\S]*?^`{3,}\s*$/m;
const ANY_FENCE_RE = /^`{3,}[^\n]*\n[\s\S]*?^`{3,}\s*$/gm;
const MARKDOWN_HEADING_RE = /^#{1,4}\s+(.+)$/m;
const BOLD_SECTION_RE = /(?:^|\n)\*\*([^*\n]{2,48})\*\*[：:]?(?:\s|$)/g;
const MARKDOWN_TABLE_RE = /^\|.+\|\s*\n\|[\s:|-]+\|/m;
const LIST_ITEM_RE = /(?:^|\n)\s*(?:[-*+]|\d+\.)\s+\S/g;
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/;

/** 仅包含简短礼貌确认或过程态回复的高频噪声短语。 */
const TRIVIAL_NOISE_RE = /^(?:好的|收到|明白|了解|知道了|正在处理|处理中|已完成|搞定了|没问题|ok|okay|sure|got it|done|noted|acknowledged|working on it)[!！。.，,\s]*$/i;

export interface ReviewClassification {
  signal: InboxReviewSignal;
  title: string;
  excerpt: string;
}

export interface ReviewCandidateSession {
  id: string;
  archivedAt?: string | null;
  source?: string | null;
  nodeId?: string | null;
}

/** 仅收录本地、未归档、非管家、非内部代理的常规/侧边/主会话。 */
export function isReviewCandidateSession(session: ReviewCandidateSession): boolean {
  if (!session.id?.trim()) return false;
  if (session.archivedAt) return false;
  if (session.nodeId) return false;
  if (isStewardSession(session)) return false;
  const source = session.source?.trim();
  if (source && INTERNAL_SESSION_SOURCE_PREFIXES.some(prefix => source.startsWith(prefix))) {
    return false;
  }
  return true;
}

/**
 * 中英加权信息长度：1 个 CJK 汉字计 2 单位，ASCII/拉丁字符计 1 单位，
 * 避免中英文结论字数口径失衡（约 90 汉字 ≈ 180 英文字符）。
 */
export function weightedInfoLength(text: string): number {
  let weight = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    weight += CJK_CHAR_RE.test(ch) ? 2 : 1;
  }
  return weight;
}

function cleanMarkdownLine(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/==([^=]+)==/g, '$1')
    .replace(/<\/?kbd>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function summarizeRichBlockBody(body: string): string {
  const items = body
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line
      .replace(/^\[[ x~]\]\s*/i, '')
      .replace(/\s*\|\s*/g, ' · ')
      .trim()
    )
    .filter(Boolean);
  return clipText(items.slice(0, 3).join('；'), 160);
}

function stripProtocolHeaderFromPrompt(prompt: string): string {
  const lines = prompt
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('[AgentDock ') && !line.startsWith('你是主会话派出的侧边会话'));
  const subjectLine = lines.find(line => line.startsWith('事项：'));
  if (subjectLine) return subjectLine.slice(3).trim();
  return lines[0] ?? '';
}

function stripProseForPreview(rawText: string): string {
  return rawText
    .replace(ANY_FENCE_RE, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\|[\s:|-]+\|$/gm, '')
    .replace(/^\|(.+)\|$/gm, (_m, inner: string) => inner.split('|').map(c => c.trim()).filter(Boolean).join(' · '))
    .trim();
}

function extractTitle(options: {
  proseText: string;
  explicitTitle?: string;
  assistantTaskTitle?: string;
  prompt?: string;
}): string {
  const explicit = options.explicitTitle?.trim();
  if (explicit) return clipText(cleanMarkdownLine(explicit), 64);

  const headingMatch = options.proseText.match(MARKDOWN_HEADING_RE);
  if (headingMatch?.[1]) {
    const cleaned = cleanMarkdownLine(headingMatch[1]);
    if (cleaned.length >= 2) return clipText(cleaned, 64);
  }

  const taskTitle = options.assistantTaskTitle?.trim();
  if (taskTitle) return clipText(taskTitle, 64);

  const stripped = stripProseForPreview(options.proseText);
  for (const rawLine of stripped.split('\n')) {
    const cleaned = cleanMarkdownLine(rawLine);
    if (cleaned.length >= 4) {
      return clipText(cleaned, 64);
    }
  }

  const promptTitle = cleanMarkdownLine(stripProtocolHeaderFromPrompt(options.prompt ?? ''));
  return clipText(promptTitle || '阶段结论', 64);
}

function extractExcerpt(options: {
  proseText: string;
  title: string;
  explicitSummary?: string;
  richBlockFallback?: string;
}): string {
  const explicit = options.explicitSummary?.trim();
  if (explicit) return clipText(cleanMarkdownLine(explicit), 170);

  const stripped = stripProseForPreview(options.proseText);
  const normalizedTitle = options.title.replace(/…$/, '').trim().toLowerCase();
  const lines: string[] = [];
  for (const rawLine of stripped.split('\n')) {
    const cleaned = cleanMarkdownLine(rawLine);
    if (!cleaned) continue;
    const lowered = cleaned.toLowerCase();
    if (lines.length === 0 && normalizedTitle && (lowered === normalizedTitle || lowered.startsWith(normalizedTitle))) {
      const rest = cleaned.slice(normalizedTitle.length).replace(/^[:：\-\s·]+/, '').trim();
      if (rest.length >= 8) lines.push(rest);
      continue;
    }
    lines.push(cleaned);
    if (lines.join(' ').length >= 220) break;
  }

  const joined = lines.join(' · ').trim();
  if (joined) return clipText(joined, 170);
  if (options.richBlockFallback) return options.richBlockFallback;
  return clipText(cleanMarkdownLine(stripped) || options.title, 170);
}

/**
 * 双轨混合防噪分类器（0 Token）：
 * - 轨道 1（高置信显式直通）：声明式 info-card、rich-blocks（metrics/steps）、gen-ui（openui/a2ui）、侧边任务进入 review 的交付轮；
 * - 轨道 2（0-Token 自动兜底）：过滤交互拍板轮、维护/交接轮、简短闲聊/确认、纯反问澄清，仅收录具备结构化交付特征或实质长度的结论。
 */
export function classifyReviewConclusion(input: {
  task: TaskRecord;
  registry: OutputPluginRegistry;
  assistantTask?: Pick<AssistantTask, 'id' | 'title' | 'stageTitle' | 'state'>;
  isLatestCompletedTurn: boolean;
}): ReviewClassification | null {
  const { task, registry, assistantTask, isLatestCompletedTurn } = input;
  if (task.status !== 'completed') return null;
  const origin = task.origin?.trim();
  if (origin && HIDDEN_REVIEW_ORIGINS.has(origin)) return null;

  const rawText = task.finalText?.trim() ?? '';
  if (!rawText) return null;

  const assistantTaskTitle = assistantTask?.stageTitle?.trim() || assistantTask?.title?.trim();

  // 1. 先检查末尾 XML 输出插件：交互型卡片归「待拍板」，严禁重复进入「待查看」；非交互 info-card 直通。
  const parsed = registry.parseTrailingOutput(rawText);
  if (parsed) {
    const plugin = registry.get(parsed.pluginId);
    if (plugin?.capabilities.interactive) {
      return null;
    }
    if (plugin && plugin.id !== BUILTIN_RICH_BLOCKS_PLUGIN_ID && plugin.id !== BUILTIN_GEN_UI_PLUGIN_ID) {
      const specObj = parsed.spec && typeof parsed.spec === 'object' ? (parsed.spec as { summary?: string }) : undefined;
      const title = extractTitle({
        proseText: parsed.proseText,
        explicitTitle: plugin.getTitle?.(parsed.spec) ?? plugin.name,
        assistantTaskTitle,
        prompt: task.prompt
      });
      const excerpt = extractExcerpt({
        proseText: parsed.proseText,
        title,
        ...(typeof specObj?.summary === 'string' ? { explicitSummary: specObj.summary } : {})
      });
      return { signal: 'info_card', title, excerpt };
    }
  }

  // 2. 轨道 1b：rich-blocks（metrics / steps 围栏块）直通
  const richMatch = rawText.match(RICH_BLOCKS_FENCE_RE);
  if (richMatch) {
    const title = extractTitle({ proseText: rawText, assistantTaskTitle, prompt: task.prompt });
    const excerpt = extractExcerpt({
      proseText: rawText,
      title,
      richBlockFallback: summarizeRichBlockBody(richMatch[1] ?? '')
    });
    return { signal: 'rich_blocks', title, excerpt };
  }

  // 3. 轨道 1c：gen-ui（openui / a2ui 围栏块）直通
  if (GEN_UI_FENCE_RE.test(rawText)) {
    const title = extractTitle({ proseText: rawText, assistantTaskTitle, prompt: task.prompt });
    const excerpt = extractExcerpt({ proseText: rawText, title });
    return { signal: 'gen_ui', title, excerpt };
  }

  const proseOnly = stripProseForPreview(rawText);
  const plainProse = cleanMarkdownLine(proseOnly);
  if (!plainProse || TRIVIAL_NOISE_RE.test(plainProse)) return null;

  const wLen = weightedInfoLength(plainProse);

  // 4. 轨道 1d：侧边任务进入待验收（review）时的最新终态交付轮直通
  if (assistantTask && assistantTask.state === 'review' && isLatestCompletedTurn && wLen >= 40) {
    const title = extractTitle({ proseText: rawText, assistantTaskTitle, prompt: task.prompt });
    const excerpt = extractExcerpt({ proseText: rawText, title });
    return { signal: 'task_delivery', title, excerpt };
  }

  // 5. 轨道 2（0-Token 自动降噪兜底：适度收紧门槛，避免普通短列表或日常聊天误入「新结果」）
  if (wLen < 80) return null;

  const hasHeading = MARKDOWN_HEADING_RE.test(rawText);
  const boldSectionCount = [...rawText.matchAll(BOLD_SECTION_RE)].length;
  const hasTable = MARKDOWN_TABLE_RE.test(rawText);
  const listItemCount = [...rawText.matchAll(LIST_ITEM_RE)].length;
  const hasCodeFence = ANY_FENCE_RE.test(rawText);
  ANY_FENCE_RE.lastIndex = 0;

  // 强结构化交付：独立 Markdown 表格或「标题 + 3+ 清单项 / 2+ 加粗分节 / 代码块」（约 40 汉字起）；
  // 无标题常规结构化交付：需具备更明确的报告结构（3+ 加粗分节 / 4+ 条目配加粗 / 代码块配列表）且约 120 汉字起。
  const hasStrongStructure = hasTable
    || (hasHeading && (listItemCount >= 3 || boldSectionCount >= 2 || hasCodeFence));
  const hasStandardStructure = (
    boldSectionCount >= 3
    || (listItemCount >= 4 && boldSectionCount >= 2)
    || (hasCodeFence && listItemCount >= 2)
  ) && wLen >= 240;

  if (hasStrongStructure || hasStandardStructure) {
    const title = extractTitle({ proseText: rawText, assistantTaskTitle, prompt: task.prompt });
    const excerpt = extractExcerpt({ proseText: rawText, title });
    return { signal: 'structured_report', title, excerpt };
  }

  // 过滤无结构的反问 / 澄清追问（避免把「你想要哪种方式？」当成结论）
  if (/[?？]\s*$/.test(plainProse) && wLen < 600) {
    return null;
  }

  // 无结构纯文本仅收录真正详尽的长分析（约 300 汉字 / 600 非空白英文字符起；daemon 自动注入轮进一步提高到 840）
  const longThreshold = origin === 'injected' ? 840 : 600;
  if (wLen >= longThreshold) {
    const title = extractTitle({ proseText: rawText, assistantTaskTitle, prompt: task.prompt });
    const excerpt = extractExcerpt({ proseText: rawText, title });
    return { signal: 'long_conclusion', title, excerpt };
  }

  return null;
}
