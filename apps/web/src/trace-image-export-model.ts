import {
  defaultOutputPluginRegistry,
  isAssistantReplyOrigin,
  parseAssistantReplyOrigin,
  type Locale
} from '@agent-dock/agent-dock-shared';
import { bi, getCurrentLocale } from './i18n';
import { formatSendTime } from './send-time';
import {
  buildActivitySteps,
  EMOJI_TRIGGER_ORIGIN,
  sanitizeTerminalPreviewText,
  thinkingTitle,
  type TimelineActivityGroup,
  type TimelineEvent,
  type TimelineSection,
  type TimelineTurn
} from './timeline';
import { toolDetailView, type ToolDetailView } from './tool-detail';
import { elapsedMilliseconds, summarizeTools, toolActionLabel, toolPresentation, type ToolKind } from './tool-presentation';
import {
  createClientTraceRedactor,
  TRACE_IMAGE_REDACTION_RULE_IDS,
  type TraceImageRedactionRuleId
} from './trace-export-model';

export type TraceImageScope = 'with_prompt' | 'reply_only' | 'multiple';
export type TraceDetailLevel = 'messages_only' | 'compact' | 'expanded';
export type TraceShareCardTheme = 'light' | 'dark';

export type SelectableTraceItemKind =
  | 'user'
  | 'assistant'
  | 'assistant_reply'
  | 'activity'
  | 'warning'
  | 'error'
  | 'tool'
  | 'terminal';

export interface SelectableTraceItem {
  id: string;
  turnId: string;
  turnIndex: number;
  kind: SelectableTraceItemKind;
  isMessage: boolean;
  label: string;
  preview: string;
  timestamp?: string;
  section: TimelineSection;
  taskId?: string;
  sentPrompt?: string;
}

export type MarkdownBlockType =
  | 'heading'
  | 'paragraph'
  | 'code'
  | 'table'
  | 'math'
  | 'blockquote'
  | 'hr';

export interface MarkdownListItemUnit {
  itemIndex: number;
  markdown: string;
  taskChecked?: boolean;
}

export type MarkdownBlockUnit =
  | {
      kind: 'block';
      blockIndex: number;
      blockType: MarkdownBlockType;
      markdown: string;
    }
  | {
      kind: 'list';
      blockIndex: number;
      ordered: boolean;
      start: number;
      items: MarkdownListItemUnit[];
    };

export interface ShareCardToolRow {
  id: string;
  kind: ToolKind;
  label: string;
  detail?: string;
  elapsed?: string;
  failed: boolean;
  expandedLines?: string[];
  omittedLineCount?: number;
}

export interface ShareCardActivityStep {
  id: string;
  kind: 'thinking' | 'tools' | 'terminal' | 'text';
  title: string;
  subtitle?: string;
  meta?: string;
  toolKind?: ToolKind;
  failed?: boolean;
  tools?: ShareCardToolRow[];
  bodyMarkdown?: string;
  codeLines?: string[];
  omittedLineCount?: number;
}

export interface ShareCardActivitySummary {
  stepCount: number;
  elapsed?: string;
  status: 'done' | 'failed' | 'interrupted' | 'incomplete';
  steps: ShareCardActivityStep[];
}

export interface TraceShareCardEntry {
  id: string;
  turnId: string;
  kind: SelectableTraceItemKind;
  role: 'user' | 'assistant' | 'system' | 'activity';
  speakerLabel: string;
  anonymizedSpeakerLabel: string;
  timestamp?: string;
  markdown?: string;
  blocks?: MarkdownBlockUnit[];
  activity?: ShareCardActivitySummary;
  warningKind?: string;
}

const IMAGE_UPLOAD_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

function stripUploadImageReferenceLines(text: string): string {
  return text
    .split('\n')
    .filter(line => {
      const match = line.match(/^(?:\/file|\[文件\]|\[图片\])\s+(.+)$/);
      if (!match) return true;
      const path = match[1]!.trim();
      const ext = path.split('.').pop()?.toLowerCase();
      if (!ext || !IMAGE_UPLOAD_EXTENSIONS.has(`.${ext}`)) return true;
      return !path.includes('.agentdock/uploads');
    })
    .join('\n');
}

function compactPreview(text: string, maxLen = 84): string {
  const single = text
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*`~_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!single) return '';
  return single.length <= maxLen ? single : `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

/** 稳定选择键：在时间线多选和弹窗多选列表之间保持 100% 一致。 */
export function sectionSelectionId(section: TimelineSection): string {
  if (section.kind === 'activity') return `activity:${section.id}`;
  return `event:${section.event.id}`;
}

/** 将包含输出插件 XML（如 AskUserQuestion / ConfirmAction）的助手文本清洗为适合图片呈现的 Markdown。 */
export function sanitizeAssistantOutputForImage(text: string, locale: Locale = getCurrentLocale()): string {
  if (!text) return '';
  const split = defaultOutputPluginRegistry.splitStreamingOutput(text, false);
  if (split.kind === 'complete') {
    const plugin = defaultOutputPluginRegistry.get(split.pluginId);
    const title = plugin?.getTitle?.(split.spec) || plugin?.name || bi('交互卡片', 'Interactive Card', locale);
    const prose = split.proseText?.trim() ?? '';
    const cardSummary = `> [!NOTE] ${title}`;
    return prose ? `${prose}\n\n${cardSummary}` : cardSummary;
  }
  return text;
}

export function isExportableSection(section: TimelineSection): boolean {
  if (section.kind === 'activity') {
    return buildActivitySteps(section.groups).length > 0;
  }
  const event = section.event;
  if (event.type === 'thinking' || event.type === 'permission_request') return false;
  if (event.type === 'text') {
    if (event.data.origin === EMOJI_TRIGGER_ORIGIN) return Boolean((event.data.text ?? '').trim());
    const raw = typeof event.data.text === 'string' ? event.data.text : '';
    const cleaned = event.data.role === 'user' ? stripUploadImageReferenceLines(raw) : raw;
    return cleaned.trim().length > 0;
  }
  if (event.type === 'warning') return Boolean((event.data.text ?? '').trim());
  if (event.type === 'error') return Boolean((event.data.message ?? event.data.text ?? '').trim());
  if (event.type === 'tool_call' || event.type === 'tool_result') return true;
  if (event.type === 'raw_terminal') return Boolean(sanitizeTerminalPreviewText(String(event.data.text ?? '')).trim());
  return false;
}

export function isUserSection(section: TimelineSection): boolean {
  return section.kind === 'event' && section.event.type === 'text' && section.event.data.role === 'user';
}

export function isAssistantTextSection(section: TimelineSection): boolean {
  return section.kind === 'event' && section.event.type === 'text' && section.event.data.role !== 'user';
}

export function turnHasPromptAndReply(turn: TimelineTurn): boolean {
  const exportable = turn.sections.filter(isExportableSection);
  return exportable.some(isUserSection) && exportable.some(isAssistantTextSection);
}

export function turnHasExportableContent(turn: TimelineTurn): boolean {
  return turn.sections.some(isExportableSection);
}

export function collectSelectableTraceItems(
  turns: readonly TimelineTurn[],
  options: {
    sentPromptByTaskId?: ReadonlyMap<string, string>;
    assistantLabel?: string;
    locale?: Locale;
  } = {}
): SelectableTraceItem[] {
  const locale = options.locale ?? getCurrentLocale();
  const assistantLabel = options.assistantLabel?.trim() || 'Agent';
  const items: SelectableTraceItem[] = [];

  turns.forEach((turn, turnIndex) => {
    for (const section of turn.sections) {
      if (!isExportableSection(section)) continue;
      const id = sectionSelectionId(section);

      if (section.kind === 'activity') {
        const steps = buildActivitySteps(section.groups);
        const toolEvents = steps.flatMap(step => (step.kind === 'tools' ? step.events : []));
        const summary = toolEvents.length > 0
          ? (summarizeTools(toolEvents) || bi(`${toolEvents.length} 次工具调用`, `${toolEvents.length} tool call(s)`, locale))
          : bi(`${steps.length} 个执行步骤`, `${steps.length} trace step(s)`, locale);
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: 'activity',
          isMessage: false,
          label: bi('执行过程', 'Execution Trace', locale),
          preview: summary,
          timestamp: section.completedAt ?? section.startedAt,
          section
        });
        continue;
      }

      const event = section.event;
      const taskId = typeof event.data.taskId === 'string' ? event.data.taskId : undefined;
      const sentPrompt = taskId ? options.sentPromptByTaskId?.get(taskId) : undefined;

      if (event.type === 'text' && event.data.role === 'user') {
        const origin = event.data.origin;
        const isKitten = isAssistantReplyOrigin(origin);
        const meta = isKitten ? parseAssistantReplyOrigin(origin) : undefined;
        const raw = stripUploadImageReferenceLines(event.data.text ?? '');
        const label = isKitten
          ? (meta?.responderName
              ? `${meta.responderName}${bi('回复', ' Reply', locale)}`
              : bi('小猫回复', 'Kitten Reply', locale))
          : origin === EMOJI_TRIGGER_ORIGIN
            ? bi('表情触发', 'Reaction Trigger', locale)
            : bi('用户提问', 'User Prompt', locale);
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: isKitten ? 'assistant_reply' : 'user',
          isMessage: true,
          label,
          preview: compactPreview(raw) || label,
          timestamp: event.timestamp,
          section,
          taskId,
          sentPrompt
        });
        continue;
      }

      if (event.type === 'text') {
        const raw = sanitizeAssistantOutputForImage(event.data.text ?? '', locale);
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: 'assistant',
          isMessage: true,
          label: assistantLabel,
          preview: compactPreview(raw) || assistantLabel,
          timestamp: event.timestamp,
          section,
          taskId
        });
        continue;
      }

      if (event.type === 'warning') {
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: 'warning',
          isMessage: false,
          label: bi('警告提示', 'Warning', locale),
          preview: compactPreview(event.data.text ?? ''),
          timestamp: event.timestamp,
          section,
          taskId
        });
        continue;
      }

      if (event.type === 'error') {
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: 'error',
          isMessage: false,
          label: bi('错误提示', 'Error', locale),
          preview: compactPreview(event.data.message ?? event.data.text ?? ''),
          timestamp: event.timestamp,
          section,
          taskId
        });
        continue;
      }

      if (event.type === 'tool_call' || event.type === 'tool_result') {
        const pres = toolPresentation(event.data);
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: 'tool',
          isMessage: false,
          label: pres.label,
          preview: compactPreview(pres.detail ?? pres.label),
          timestamp: event.timestamp,
          section,
          taskId
        });
        continue;
      }

      if (event.type === 'raw_terminal') {
        const clean = sanitizeTerminalPreviewText(String(event.data.text ?? ''));
        items.push({
          id,
          turnId: turn.turnId,
          turnIndex,
          kind: 'terminal',
          isMessage: false,
          label: bi('终端输出', 'Terminal Output', locale),
          preview: compactPreview(clean),
          timestamp: event.timestamp,
          section,
          taskId
        });
      }
    }
  });

  return items;
}

export function resolveDefaultAnchorTurnId(
  turns: readonly TimelineTurn[],
  preferredTurnId?: string
): string | undefined {
  if (preferredTurnId && turns.some(turn => turn.turnId === preferredTurnId && turnHasExportableContent(turn))) {
    return preferredTurnId;
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]!.sections.some(section => isExportableSection(section) && isAssistantTextSection(section))) {
      return turns[i]!.turnId;
    }
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turnHasExportableContent(turns[i]!)) return turns[i]!.turnId;
  }
  return undefined;
}

export function computeDefaultSelectionForTurn(
  turns: readonly TimelineTurn[],
  turnId: string | undefined,
  scope: 'with_prompt' | 'reply_only' = 'with_prompt',
  includeActivity = false
): string[] {
  const targetTurn = turns.find(t => t.turnId === turnId);
  if (!targetTurn) return [];
  const exportable = targetTurn.sections.filter(isExportableSection);
  if (scope === 'reply_only') {
    const finals = exportable.filter(s => isAssistantTextSection(s) && s.kind === 'event' && s.final);
    if (finals.length > 0) return finals.map(sectionSelectionId);
    const assistants = exportable.filter(isAssistantTextSection);
    if (assistants.length > 0) return assistants.map(sectionSelectionId);
    return exportable.length > 0 ? [sectionSelectionId(exportable[0]!)] : [];
  }
  return exportable
    .filter(section => includeActivity || section.kind !== 'activity')
    .map(sectionSelectionId);
}

export function toggleSelectionId(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function toggleTurnSelection(
  selected: ReadonlySet<string>,
  turnItems: readonly Pick<SelectableTraceItem, 'id'>[]
): Set<string> {
  const next = new Set(selected);
  const allChecked = turnItems.length > 0 && turnItems.every(item => next.has(item.id));
  for (const item of turnItems) {
    if (allChecked) next.delete(item.id);
    else next.add(item.id);
  }
  return next;
}

export function selectOnlyMessageIds(items: readonly SelectableTraceItem[]): Set<string> {
  return new Set(items.filter(item => item.isMessage).map(item => item.id));
}

/** 根据当前已勾选的内容推导锚点轮次（取已勾选的最后一轮），供弹窗内快捷切回「完整问答 / 助手回复」时保持同一轮。 */
export function resolveAnchorTurnIdFromSelection(
  turns: readonly TimelineTurn[],
  selectedIds: ReadonlySet<string>
): string | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.sections.some(section => isExportableSection(section) && selectedIds.has(sectionSelectionId(section)))) {
      return turn.turnId;
    }
  }
  return resolveDefaultAnchorTurnId(turns);
}

/** 在自选模式下切换执行过程为摘要/详细时，若已选内容尚未包含过程块，则自动补充所选轮次的过程块。 */
export function includeActivitiesForSelectedTurns(
  items: readonly SelectableTraceItem[],
  selectedIds: ReadonlySet<string>
): Set<string> {
  const hasSelectedActivity = items.some(item => item.kind === 'activity' && selectedIds.has(item.id));
  if (hasSelectedActivity) return new Set(selectedIds);
  const selectedTurnIds = new Set(items.filter(item => selectedIds.has(item.id)).map(item => item.turnId));
  if (selectedTurnIds.size === 0) return new Set(selectedIds);
  const next = new Set(selectedIds);
  for (const item of items) {
    if (item.kind === 'activity' && selectedTurnIds.has(item.turnId)) {
      next.add(item.id);
    }
  }
  return next;
}

export function filterTraceSectionsForExport(input: {
  turns: readonly TimelineTurn[];
  scope: TraceImageScope;
  anchorTurnId?: string;
  anchorItemId?: string;
  selectedIds: ReadonlySet<string>;
  traceDetail: TraceDetailLevel;
}): TimelineSection[] {
  const { turns, scope, anchorItemId, selectedIds, traceDetail } = input;

  if (scope === 'multiple') {
    const out: TimelineSection[] = [];
    for (const turn of turns) {
      for (const section of turn.sections) {
        if (!isExportableSection(section)) continue;
        if (!selectedIds.has(sectionSelectionId(section))) continue;
        if (section.kind === 'activity' && traceDetail === 'messages_only') continue;
        out.push(section);
      }
    }
    return out;
  }

  const resolvedTurnId = resolveDefaultAnchorTurnId(turns, input.anchorTurnId);
  const turn = turns.find(item => item.turnId === resolvedTurnId);
  if (!turn) return [];

  const exportable = turn.sections.filter(isExportableSection);
  if (scope === 'reply_only') {
    if (anchorItemId) {
      const exact = exportable.find(section => sectionSelectionId(section) === anchorItemId);
      if (exact && isAssistantTextSection(exact)) return [exact];
    }
    const finals = exportable.filter(section => isAssistantTextSection(section) && section.kind === 'event' && section.final);
    if (finals.length > 0) return finals;
    const assistants = exportable.filter(isAssistantTextSection);
    if (assistants.length > 0) return assistants;
    if (anchorItemId) {
      const exact = exportable.find(section => sectionSelectionId(section) === anchorItemId);
      if (exact) return [exact];
    }
    return exportable.length > 0 ? [exportable[0]!] : [];
  }

  // scope === 'with_prompt'
  return exportable.filter(section => {
    if (section.kind === 'activity') return traceDetail !== 'messages_only';
    return true;
  });
}

/* ============================================================================
 * 块级手动打码（Click-to-Mask）：稳定键与 Markdown 块拆分器
 * ============================================================================ */

export function makeBlockRedactionKey(itemId: string, blockIndex: number, listItemIndex?: number): string {
  return listItemIndex === undefined ? `${itemId}:b${blockIndex}` : `${itemId}:b${blockIndex}:li${listItemIndex}`;
}

export function makeActivityStepRedactionKey(itemId: string, stepId: string, subIndex?: number): string {
  return subIndex === undefined ? `${itemId}:step:${stepId}` : `${itemId}:step:${stepId}:${subIndex}`;
}

export function toggleMaskedBlockKey(masked: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(masked);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

const FENCE_OPEN_RE = /^(\s{0,3})(`{3,}|~{3,})/;
const HEADING_RE = /^\s{0,3}#{1,6}(?:\s|$)/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^\s{0,3}>/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/;
const UNORDERED_LIST_RE = /^(\s{0,3})([-*+])\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s{0,3})(\d{1,9})([.)])\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;

function isFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index]!;
  const sep = lines[index + 1]!;
  return header.includes('|') && TABLE_SEP_RE.test(sep);
}

function parseListLine(line: string): {
  indent: number;
  ordered: boolean;
  start: number;
  markerWidth: number;
  content: string;
} | null {
  const ul = UNORDERED_LIST_RE.exec(line);
  if (ul) {
    return {
      indent: ul[1]!.length,
      ordered: false,
      start: 1,
      markerWidth: ul[1]!.length + ul[2]!.length + 1,
      content: ul[3]!
    };
  }
  const ol = ORDERED_LIST_RE.exec(line);
  if (ol) {
    return {
      indent: ol[1]!.length,
      ordered: true,
      start: Number.parseInt(ol[2]!, 10) || 1,
      markerWidth: ol[1]!.length + ol[2]!.length + ol[3]!.length + 1,
      content: ol[4]!
    };
  }
  return null;
}

function dedentLine(line: string, width: number): string {
  let removed = 0;
  let pos = 0;
  while (pos < line.length && removed < width) {
    if (line[pos] === ' ') {
      removed += 1;
      pos += 1;
    } else if (line[pos] === '\t') {
      removed += 2;
      pos += 1;
    } else {
      break;
    }
  }
  return line.slice(pos);
}

/**
 * 将 Markdown 正文拆分为可独立点击打码的顶层内容块（段落、标题、围栏代码块/Mermaid/SVG、
 * 表格、公式块、引用/Callout、分割线）与逐条列表项（无序/有序/任务复选框列表）。
 * 围栏代码块与块公式绝不误拆分。
 */
export function splitMarkdownIntoMaskableBlocks(markdown: string): MarkdownBlockUnit[] {
  const normalized = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) return [];
  const lines = normalized.split('\n');
  const units: MarkdownBlockUnit[] = [];
  let i = 0;

  while (i < lines.length) {
    if (!lines[i]!.trim()) {
      i += 1;
      continue;
    }

    const line = lines[i]!;
    const blockIndex = units.length;

    // 1. Fenced code block (including mermaid / svg / metrics / steps)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[2]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        buf.push(lines[i]!);
        const closing = isFenceClose(lines[i]!, fenceChar, fenceLen);
        i += 1;
        if (closing) break;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'code', markdown: buf.join('\n') });
      continue;
    }

    // 2. Display math block ($$...$$)
    if (/^\s*\$\$/.test(line)) {
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        units.push({ kind: 'block', blockIndex, blockType: 'math', markdown: line });
        i += 1;
        continue;
      }
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        buf.push(lines[i]!);
        const ends = /^\s*\$\$\s*$/.test(lines[i]!);
        i += 1;
        if (ends) break;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'math', markdown: buf.join('\n') });
      continue;
    }

    // 3. Heading
    if (HEADING_RE.test(line)) {
      units.push({ kind: 'block', blockIndex, blockType: 'heading', markdown: line });
      i += 1;
      continue;
    }

    // 4. Thematic break / HR
    if (HR_RE.test(line)) {
      units.push({ kind: 'block', blockIndex, blockType: 'hr', markdown: line });
      i += 1;
      continue;
    }

    // 5. Blockquote / GFM Callout
    if (BLOCKQUOTE_RE.test(line)) {
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (!next.trim()) break;
        if (
          BLOCKQUOTE_RE.test(next)
          || (!FENCE_OPEN_RE.test(next) && !HEADING_RE.test(next) && !HR_RE.test(next) && !parseListLine(next) && !isTableStart(lines, i))
        ) {
          buf.push(next);
          i += 1;
          continue;
        }
        break;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'blockquote', markdown: buf.join('\n') });
      continue;
    }

    // 6. GFM Table
    if (isTableStart(lines, i)) {
      const buf = [lines[i]!, lines[i + 1]!];
      i += 2;
      while (i < lines.length) {
        const next = lines[i]!;
        if (!next.trim() || !next.includes('|')) break;
        buf.push(next);
        i += 1;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'table', markdown: buf.join('\n') });
      continue;
    }

    // 7. List (each top-level list item independently maskable!)
    const firstList = parseListLine(line);
    if (firstList) {
      const ordered = firstList.ordered;
      const start = firstList.start;
      const baseIndent = firstList.indent;
      const listItems: MarkdownListItemUnit[] = [];

      while (i < lines.length) {
        const current = parseListLine(lines[i]!);
        if (!current || current.ordered !== ordered || current.indent !== baseIndent) break;

        let itemFirstContent = current.content;
        let taskChecked: boolean | undefined;
        if (!ordered) {
          const taskMatch = TASK_PREFIX_RE.exec(itemFirstContent);
          if (taskMatch) {
            taskChecked = taskMatch[1]!.toLowerCase() === 'x';
            itemFirstContent = taskMatch[2]!;
          }
        }

        const itemBuf = [itemFirstContent];
        const minContIndent = Math.max(2, current.markerWidth);
        i += 1;

        let inFenceChar: string | null = null;
        let inFenceLen = 0;

        while (i < lines.length) {
          const next = lines[i]!;
          if (inFenceChar) {
            const dedented = dedentLine(next, minContIndent);
            itemBuf.push(dedented);
            if (isFenceClose(dedented, inFenceChar, inFenceLen)) {
              inFenceChar = null;
              inFenceLen = 0;
            }
            i += 1;
            continue;
          }

          if (!next.trim()) {
            // Look ahead: stay inside this list item only if next non-blank line is indented continuation
            let look = i + 1;
            while (look < lines.length && !lines[look]!.trim()) look += 1;
            if (look < lines.length) {
              const peek = lines[look]!;
              const peekSpaces = /^(\s*)/.exec(peek)?.[1]?.length ?? 0;
              if (peekSpaces >= 2 && !(parseListLine(peek)?.indent === baseIndent)) {
                itemBuf.push('');
                i += 1;
                continue;
              }
              // Otherwise if next non-blank is a sibling list item, skip blank lines and let outer loop grab it
              const sibling = parseListLine(peek);
              if (sibling && sibling.ordered === ordered && sibling.indent === baseIndent) {
                i = look;
              }
            }
            break;
          }

          const sibling = parseListLine(next);
          if (sibling && sibling.indent <= baseIndent) break;

          const leadingSpaces = /^(\s*)/.exec(next)?.[1]?.length ?? 0;
          if (leadingSpaces >= 2) {
            const dedented = dedentLine(next, Math.min(minContIndent, leadingSpaces));
            const nestedFence = FENCE_OPEN_RE.exec(dedented);
            if (nestedFence) {
              inFenceChar = nestedFence[2]![0]!;
              inFenceLen = nestedFence[2]!.length;
            }
            itemBuf.push(dedented);
            i += 1;
            continue;
          }

          // Unindented continuation line of a lazy list item (stop at new block starts)
          if (FENCE_OPEN_RE.test(next) || HEADING_RE.test(next) || HR_RE.test(next) || BLOCKQUOTE_RE.test(next) || isTableStart(lines, i)) {
            break;
          }
          itemBuf.push(next.trim());
          i += 1;
        }

        listItems.push({
          itemIndex: listItems.length,
          markdown: itemBuf.join('\n').trimEnd(),
          ...(taskChecked !== undefined ? { taskChecked } : {})
        });
      }

      units.push({
        kind: 'list',
        blockIndex,
        ordered,
        start,
        items: listItems
      });
      continue;
    }

    // 8. Paragraph
    const buf = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (!next.trim()) break;
      if (
        FENCE_OPEN_RE.test(next)
        || /^\s*\$\$/.test(next)
        || HEADING_RE.test(next)
        || HR_RE.test(next)
        || BLOCKQUOTE_RE.test(next)
        || isTableStart(lines, i)
        || parseListLine(next)
      ) {
        break;
      }
      buf.push(next);
      i += 1;
    }
    units.push({ kind: 'block', blockIndex, blockType: 'paragraph', markdown: buf.join('\n') });
  }

  return units;
}

/* ============================================================================
 * 构造 TraceShareCard 渲染数据（含自动脱敏统计与活动过程裁剪）
 * ============================================================================ */

const MAX_EXPANDED_TOOL_LINES = 12;

function formatShareElapsed(ms: number | undefined, locale: Locale): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (locale === 'en-US') {
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
    return `${seconds}s`;
  }
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  return `${seconds} 秒`;
}

function stripDuplicateThinkingHeading(text: string, title: string): string {
  const lines = text.split('\n');
  const firstNonEmptyIdx = lines.findIndex(line => line.trim().length > 0);
  if (firstNonEmptyIdx < 0) return text;
  const normalizedFirst = lines[firstNonEmptyIdx]!
    .replace(/^\s*(?:#{1,6}\s+|\*\*|__)/, '')
    .replace(/(?:\*\*|__)\s*:?\s*$/, '')
    .replace(/[*_`]/g, '')
    .trim();
  if (normalizedFirst === title.trim()) {
    return lines.slice(firstNonEmptyIdx + 1).join('\n').trim();
  }
  return text.trim();
}

function localizeToolLabel(pres: ReturnType<typeof toolPresentation>, locale: Locale): string {
  if (locale === 'en-US' && /[\u4e00-\u9fff]/.test(pres.label)) {
    const action = toolActionLabel(pres, true);
    if (action && !/[\u4e00-\u9fff]/.test(action)) return action;
  }
  return pres.label;
}

function isToolFailedEvent(event: TimelineEvent): boolean {
  const status = typeof event.data.status === 'string' ? event.data.status.trim().toLowerCase() : '';
  return status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled' || status === 'rejected' || status === 'aborted';
}

function summarizeExpandedToolDetail(
  view: ToolDetailView,
  redact: (s: string) => string
): { lines?: string[]; omitted?: number } {
  const capLines = (rawLines: string[]) => {
    const clean = rawLines.map(line => redact(line));
    if (clean.length <= MAX_EXPANDED_TOOL_LINES) return { lines: clean };
    return {
      lines: clean.slice(0, MAX_EXPANDED_TOOL_LINES),
      omitted: clean.length - MAX_EXPANDED_TOOL_LINES
    };
  };

  if (view.kind === 'command') {
    const all: string[] = [`$ ${view.command}`];
    if (view.output) {
      all.push(...view.output.split('\n'));
    }
    return capLines(all);
  }
  if (view.kind === 'diff') {
    if (view.note) return capLines([view.note]);
    const all = view.lines.map(item => `${item.kind === 'add' ? '+' : item.kind === 'remove' ? '-' : ' '}${item.text}`);
    return capLines(all);
  }
  if (view.kind === 'paths') {
    const all = [...view.items];
    if (view.output) all.push(...view.output.split('\n'));
    return capLines(all);
  }
  const serialized = JSON.stringify(
    {
      ...(view.input !== undefined ? { input: view.input } : {}),
      ...(view.output !== undefined ? { output: view.output } : {})
    },
    null,
    2
  );
  if (!serialized || serialized === '{}') return {};
  return capLines(serialized.split('\n'));
}

export function buildShareCardActivitySummary(
  section: Extract<TimelineSection, { kind: 'activity' }>,
  traceDetail: TraceDetailLevel,
  redact: (text: string) => string,
  locale: Locale = getCurrentLocale()
): ShareCardActivitySummary {
  const rawSteps = buildActivitySteps(section.groups);
  const endAt = section.completedAt ?? section.groups.at(-1)?.completedAt;
  const elapsed = endAt
    ? formatShareElapsed(elapsedMilliseconds(section.startedAt ?? section.groups[0]?.startedAt, endAt), locale)
    : undefined;
  const status: ShareCardActivitySummary['status'] =
    section.taskStatus === 'failed'
      ? 'failed'
      : section.taskStatus === 'interrupted' || section.taskStatus === 'cancelled'
        ? 'interrupted'
        : section.taskStatus === 'incomplete'
          ? 'incomplete'
          : 'done';

  const steps: ShareCardActivityStep[] = rawSteps.map(step => {
    if (step.kind === 'thinking') {
      const rawText = step.event.data.text ?? '';
      const rawTitle = thinkingTitle(rawText, false) ?? bi('思考过程', 'Thought process', locale);
      const title = redact(rawTitle);
      const dedupedBody = stripDuplicateThinkingHeading(rawText, rawTitle);
      const body = traceDetail === 'expanded' && dedupedBody ? redact(dedupedBody) : undefined;
      return {
        id: step.id,
        kind: 'thinking',
        title,
        ...(body ? { bodyMarkdown: body } : {})
      };
    }

    if (step.kind === 'tools') {
      const firstPres = toolPresentation(step.events[0]!.data);
      const lastEvent = step.events.at(-1)!;
      const failedCount = step.events.filter(isToolFailedEvent).length;
      const summary = summarizeTools(step.events) || bi(`${step.events.length} 次工具调用`, `${step.events.length} tool call(s)`, locale);
      const stepElapsed = formatShareElapsed(
        elapsedMilliseconds(
          step.events[0]!.data.startedAt ?? step.events[0]!.timestamp,
          lastEvent.data.completedAt ?? lastEvent.timestamp
        ),
        locale
      );
      const metaParts: string[] = [];
      if (failedCount > 0) metaParts.push(bi(`${failedCount} 次失败`, `${failedCount} failed`, locale));
      if (step.events.length > 1) metaParts.push(bi(`${step.events.length} 次`, `${step.events.length} calls`, locale));
      if (stepElapsed) metaParts.push(stepElapsed);

      const tools: ShareCardToolRow[] = step.events.map(ev => {
        const pres = toolPresentation(ev.data);
        const evElapsed = formatShareElapsed(
          elapsedMilliseconds(ev.data.startedAt ?? ev.timestamp, ev.data.completedAt ?? ev.timestamp),
          locale
        );
        const expanded = traceDetail === 'expanded'
          ? summarizeExpandedToolDetail(toolDetailView(ev.data), redact)
          : {};
        const localizedLabel = localizeToolLabel(pres, locale);
        return {
          id: ev.id,
          kind: pres.kind,
          label: redact(localizedLabel),
          ...(pres.detail && pres.detail !== pres.label ? { detail: redact(pres.detail) } : {}),
          ...(evElapsed ? { elapsed: evElapsed } : {}),
          failed: isToolFailedEvent(ev),
          ...(expanded.lines?.length ? { expandedLines: expanded.lines } : {}),
          ...(expanded.omitted ? { omittedLineCount: expanded.omitted } : {})
        };
      });

      return {
        id: step.id,
        kind: 'tools',
        title: redact(summary),
        ...(firstPres.detail ? { subtitle: redact(firstPres.detail) } : {}),
        ...(metaParts.length > 0 ? { meta: metaParts.join(' · ') } : {}),
        toolKind: firstPres.kind,
        failed: failedCount > 0,
        tools
      };
    }

    if (step.kind === 'terminal') {
      const clean = redact(sanitizeTerminalPreviewText(String(step.event.data.text ?? '')));
      const lines = clean.split('\n').filter(Boolean);
      const capped = lines.slice(0, MAX_EXPANDED_TOOL_LINES);
      return {
        id: step.id,
        kind: 'terminal',
        title: bi('终端输出', 'Terminal Output', locale),
        meta: bi(`${lines.length} 行`, `${lines.length} lines`, locale),
        ...(lines.at(-1) ? { subtitle: lines.at(-1) } : {}),
        ...(traceDetail === 'expanded' && capped.length > 0
          ? { codeLines: capped, ...(lines.length > capped.length ? { omittedLineCount: lines.length - capped.length } : {}) }
          : {})
      };
    }

    // intermediate text step
    const body = redact(sanitizeAssistantOutputForImage(step.event.data.text ?? '', locale));
    return {
      id: step.id,
      kind: 'text',
      title: compactPreview(body, 96) || bi('阶段说明', 'Progress note', locale),
      ...(traceDetail === 'expanded' ? { bodyMarkdown: body } : {})
    };
  });

  return {
    stepCount: rawSteps.length,
    ...(elapsed ? { elapsed } : {}),
    status,
    steps
  };
}

export interface BuildTraceShareEntriesInput {
  sections: readonly TimelineSection[];
  assistantLabel: string;
  autoRedact: boolean;
  redactionRules?: readonly TraceImageRedactionRuleId[];
  traceDetail: TraceDetailLevel;
  locale: Locale;
}

export interface BuildTraceShareEntriesResult {
  entries: TraceShareCardEntry[];
  autoRedactionCount: number;
  countsByRule: Readonly<Partial<Record<TraceImageRedactionRuleId, number>>>;
}

export function buildTraceShareEntries(input: BuildTraceShareEntriesInput): BuildTraceShareEntriesResult {
  const { sections, assistantLabel, autoRedact, redactionRules, traceDetail, locale } = input;
  const redactor = createClientTraceRedactor({
    enabled: autoRedact,
    rules: redactionRules ?? TRACE_IMAGE_REDACTION_RULE_IDS
  });
  const redact = (value: string) => redactor.redactString(value);

  const entries: TraceShareCardEntry[] = [];

  for (const section of sections) {
    const id = sectionSelectionId(section);

    if (section.kind === 'activity') {
      const summary = buildShareCardActivitySummary(section, traceDetail, redact, locale);
      if (summary.steps.length === 0) continue;
      entries.push({
        id,
        turnId: section.turnId,
        kind: 'activity',
        role: 'activity',
        speakerLabel: bi('执行过程', 'Execution Trace', locale),
        anonymizedSpeakerLabel: bi('执行过程', 'Execution Trace', locale),
        timestamp: section.completedAt ?? section.startedAt,
        activity: summary
      });
      continue;
    }

    const event = section.event;

    if (event.type === 'text' && event.data.role === 'user') {
      const origin = event.data.origin;
      const isKitten = isAssistantReplyOrigin(origin);
      const meta = isKitten ? parseAssistantReplyOrigin(origin) : undefined;
      const raw = stripUploadImageReferenceLines(event.data.text ?? '');
      const markdown = redact(raw);
      const blocks = splitMarkdownIntoMaskableBlocks(markdown);
      entries.push({
        id,
        turnId: section.turnId,
        kind: isKitten ? 'assistant_reply' : 'user',
        role: 'user',
        speakerLabel: isKitten
          ? (meta?.responderName
              ? `${meta.responderName}${bi('回复', ' Reply', locale)}`
              : bi('小猫回复', 'Kitten Reply', locale))
          : bi('你', 'You', locale),
        anonymizedSpeakerLabel: bi('用户', 'User', locale),
        timestamp: event.timestamp,
        markdown,
        blocks
      });
      continue;
    }

    if (event.type === 'text') {
      const cleaned = sanitizeAssistantOutputForImage(event.data.text ?? '', locale);
      const markdown = redact(cleaned);
      const blocks = splitMarkdownIntoMaskableBlocks(markdown);
      entries.push({
        id,
        turnId: section.turnId,
        kind: 'assistant',
        role: 'assistant',
        speakerLabel: assistantLabel || 'Agent',
        anonymizedSpeakerLabel: 'Assistant',
        timestamp: event.timestamp,
        markdown,
        blocks
      });
      continue;
    }

    if (event.type === 'warning') {
      const markdown = redact(event.data.text ?? '');
      entries.push({
        id,
        turnId: section.turnId,
        kind: 'warning',
        role: 'system',
        speakerLabel: event.data.warningKind === 'skill'
          ? bi('Skill 提示', 'Skill Prompt', locale)
          : bi('Agent 警告', 'Agent Warning', locale),
        anonymizedSpeakerLabel: bi('提示', 'Notice', locale),
        timestamp: event.timestamp,
        markdown,
        blocks: splitMarkdownIntoMaskableBlocks(markdown),
        ...(typeof event.data.warningKind === 'string' ? { warningKind: event.data.warningKind } : {})
      });
      continue;
    }

    if (event.type === 'error') {
      const markdown = redact(event.data.message ?? event.data.text ?? bi('Agent 运行失败', 'Agent Run Failed', locale));
      entries.push({
        id,
        turnId: section.turnId,
        kind: 'error',
        role: 'system',
        speakerLabel: bi('Agent 错误', 'Agent Error', locale),
        anonymizedSpeakerLabel: bi('错误', 'Error', locale),
        timestamp: event.timestamp,
        markdown,
        blocks: splitMarkdownIntoMaskableBlocks(markdown)
      });
      continue;
    }

    if (event.type === 'tool_call' || event.type === 'tool_result') {
      const pres = toolPresentation(event.data);
      const expanded = summarizeExpandedToolDetail(toolDetailView(event.data), redact);
      const syntheticSummary: ShareCardActivitySummary = {
        stepCount: 1,
        status: isToolFailedEvent(event) ? 'failed' : 'done',
        steps: [
          {
            id: event.id,
            kind: 'tools',
            title: redact(pres.label),
            ...(pres.detail && pres.detail !== pres.label ? { subtitle: redact(pres.detail) } : {}),
            toolKind: pres.kind,
            failed: isToolFailedEvent(event),
            tools: [
              {
                id: event.id,
                kind: pres.kind,
                label: redact(pres.label),
                ...(pres.detail && pres.detail !== pres.label ? { detail: redact(pres.detail) } : {}),
                failed: isToolFailedEvent(event),
                ...(expanded.lines?.length ? { expandedLines: expanded.lines } : {}),
                ...(expanded.omitted ? { omittedLineCount: expanded.omitted } : {})
              }
            ]
          }
        ]
      };
      entries.push({
        id,
        turnId: section.turnId,
        kind: 'tool',
        role: 'activity',
        speakerLabel: bi('工具调用', 'Tool Call', locale),
        anonymizedSpeakerLabel: bi('工具调用', 'Tool Call', locale),
        timestamp: event.timestamp,
        activity: syntheticSummary
      });
      continue;
    }

    if (event.type === 'raw_terminal') {
      const clean = redact(sanitizeTerminalPreviewText(String(event.data.text ?? '')));
      const fenced = `\`\`\`text\n${clean}\n\`\`\``;
      entries.push({
        id,
        turnId: section.turnId,
        kind: 'terminal',
        role: 'system',
        speakerLabel: bi('终端输出', 'Terminal Output', locale),
        anonymizedSpeakerLabel: bi('终端输出', 'Terminal Output', locale),
        timestamp: event.timestamp,
        markdown: fenced,
        blocks: splitMarkdownIntoMaskableBlocks(fenced)
      });
    }
  }

  return {
    entries,
    autoRedactionCount: redactor.count,
    countsByRule: redactor.countsByRule
  };
}

export function formatTraceImageFilename(sessionSlugSource: string, now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const slug = sessionSlugSource
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'session';
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `agent-dock-trace-${slug}-${stamp}.png`;
}

export function formatCardEyebrowMeta(input: {
  entryCount: number;
  timestamp?: string;
  hideSenderAndTime: boolean;
  locale: Locale;
}): string {
  const { entryCount, timestamp, hideSenderAndTime, locale } = input;
  const excerptText = entryCount <= 1
    ? bi('单条摘录', 'Single excerpt', locale)
    : bi(`${entryCount} 条摘录`, `${entryCount} excerpts`, locale);
  if (hideSenderAndTime || !timestamp) return excerptText;
  const formattedTime = formatSendTime(timestamp, new Date(), locale);
  return formattedTime ? `${formattedTime} · ${excerptText}` : excerptText;
}
