/** 会话列表标题的最大字符数（按 JS code unit 计，足够中文场景）。 */
export const SESSION_TITLE_MAX_CHARS = 120;

/**
 * 把一段文本压成一行标题：
 * 折叠所有连续空白（含换行）为单个空格、去首尾空白、超长截断加省略号；空输入返回空串。
 */
export function summarizeSessionTitle(prompt: string | null | undefined, maxChars = SESSION_TITLE_MAX_CHARS): string {
  const flat = (prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/**
 * 已知控制/协议 XML 包装块（只剥离 AgentDock 自身与常见 Agent 运行时的系统信封，
 * 不碰普通用户输入里的 HTML/JSX 标签如 `<div>` / `<Button>`）。
 */
const LEADING_CONTROL_XML_RE = /^<((?:agentdock-[a-z][a-z0-9-]*)|system-reminder|environment_context|user_instructions|instructions|permissions instructions|collaboration_mode|turn_aborted|local-command-caveat|command-name|command-message|command-args|local-command-stdout|previous-conversation-summary)(?=[\s>])[^>]*>[\s\S]*?<\/\1>\s*/i;

/** 定时任务首行头（如 `[AgentDock 定时任务 sch_1 · 巡检 · 第 1 次触发]\n实际任务内容`）。 */
const LEADING_SCHEDULE_HEADER_RE = /^\[AgentDock\s+定时任务[^\]]*\]\s*/i;

/** 已知方括号协议/系统指令区块的首行标题（与 output-plugins / bubble-injection / lark / task-recovery 标记对齐）。 */
const LEADING_AGENTDOCK_BRACKET_RE = /^\[AgentDock(?:\s+[^\]\n]*)?\]/i;
const LEADING_KNOWN_CONTEXT_BRACKET_RE = /^\[(?:当前飞书会话|飞书聊天上下文|飞书群工具说明|机器人身份|系统指令|系统提示|系统上下文|session\s+protocol(?:\s+block)?|protocol\s+block|system\s+(?:prompt|instructions?|context|protocol)|control\s+block|agent\s+instructions?)\]\s*(?:\n|$)/i;

/** 单行即完整的系统提醒/停用提示（即使后面没有真实用户输入也不应成为会话标题）。 */
const SINGLE_LINE_CONTROL_NOTICE_RE = /^\[AgentDock(?:\s+(?:群工具提醒|凭证保密(?:要求|提醒)|交互卡片提醒|强约束))?\][^\n]*(?:协议已关闭|插件（metrics \/ steps）已关闭|已关闭，请不要再输出|群工具完整用法|本地 Web 控制台访问令牌是机密|请在回复最末尾直接附带对应原生 XML 块|ACPX 按轮次收口)/i;

/** 控制块之后的显式用户消息小标题（仅在前面已剥离过控制块时移除）。 */
const LEADING_USER_WRAPPER_LABEL_RE = /^\[(?:当前用户消息|用户请求|user\s+request|current\s+user\s+message)\]\s*\n+/i;

const RECOVERY_ORIGINAL_MARKER = '【中断前的原始请求】';
const CONTEXT_BRIDGE_CLOSE_TAG = '</previous-conversation-summary>';

/**
 * 查找方括号控制块的结束位置：逐行扫描并跳过围栏代码块与 `<agentdock-*>` XML 块，
 * 直到遇到块外的第一个空行；返回空行之后的正文起始偏移（若整段直到文末都没有空行则返回 `null`）。
 */
function findBracketBlockSplitOffset(text: string): number | null {
  const lines = text.split('\n');
  let offset = 0;
  let inFence = false;
  let openAgentDockTag: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const nextOffset = offset + line.length + (i < lines.length - 1 ? 1 : 0);

    if (trimmed.startsWith('```')) {
      inFence = !inFence;
    } else if (!inFence) {
      if (openAgentDockTag) {
        if (new RegExp(`</${openAgentDockTag}\\s*>`, 'i').test(trimmed)) {
          openAgentDockTag = null;
        }
      } else {
        const openMatch = /^<(agentdock-[a-z][a-z0-9-]*)(?=[\s>])[^>]*>/i.exec(trimmed);
        if (openMatch) {
          const tagName = openMatch[1]!;
          const selfClosed = /\/>\s*$/.test(trimmed) || new RegExp(`</${tagName}\\s*>`, 'i').test(trimmed);
          if (!selfClosed) openAgentDockTag = tagName;
        }
      }
    }

    if (i > 0 && !inFence && !openAgentDockTag && trimmed === '') {
      let restStart = nextOffset;
      while (restStart < text.length && /\s/.test(text[restStart]!)) {
        restStart += 1;
      }
      return restStart;
    }

    offset = nextOffset;
  }

  return null;
}

/**
 * 剥离首条 prompt 开头可能混入的控制/协议信封（例如 XML 交互插件协议、`<agentdock-context>`、
 * `<system-reminder>`、飞书上下文说明、上下文衔接摘要、断点续跑说明等），提取真正面向用户的请求正文。
 * 不改变用户/Agent 显式提供的标题（`normalizeSessionTitle` 不走这里）。
 */
function stripLeadingControlEnvelopes(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n').trimStart();
  let strippedAny = false;

  for (let iter = 0; iter < 24 && text; iter += 1) {
    // 1. 已知控制/系统 XML 信封（<agentdock-*>、<system-reminder> 等）
    const xmlMatch = LEADING_CONTROL_XML_RE.exec(text);
    if (xmlMatch) {
      text = text.slice(xmlMatch[0].length).trimStart();
      strippedAny = true;
      continue;
    }

    // 2. 断点续跑指令块：直接跳到「【中断前的原始请求】」后的原请求
    if (/^\[AgentDock\s+系统断点续跑指令\]/i.test(text)) {
      const markerIdx = text.indexOf(RECOVERY_ORIGINAL_MARKER);
      if (markerIdx >= 0) {
        text = text.slice(markerIdx + RECOVERY_ORIGINAL_MARKER.length).trimStart();
        strippedAny = true;
        continue;
      }
    }

    // 3. 会话上下文衔接块：内部含 <previous-conversation-summary>（可能有空行），整块跳到闭合标签之后
    if (/^\[AgentDock\s+会话上下文衔接\]/i.test(text)) {
      const closeIdx = text.toLowerCase().indexOf(CONTEXT_BRIDGE_CLOSE_TAG);
      if (closeIdx >= 0) {
        text = text.slice(closeIdx + CONTEXT_BRIDGE_CLOSE_TAG.length).trimStart();
        strippedAny = true;
        continue;
      }
    }

    // 4. 定时任务首行头（单换行后直接是任务正文）
    const scheduleMatch = LEADING_SCHEDULE_HEADER_RE.exec(text);
    if (scheduleMatch && text.slice(scheduleMatch[0].length).trim()) {
      text = text.slice(scheduleMatch[0].length).trimStart();
      strippedAny = true;
      continue;
    }

    // 5. 已知方括号控制/协议区块（按空行分隔后续块或用户正文）
    const isAgentDockBracket = LEADING_AGENTDOCK_BRACKET_RE.test(text);
    const isKnownContextBracket = !isAgentDockBracket && LEADING_KNOWN_CONTEXT_BRACKET_RE.test(text);
    if (isAgentDockBracket || isKnownContextBracket) {
      const splitAt = findBracketBlockSplitOffset(text);
      if (splitAt !== null) {
        text = text.slice(splitAt).trimStart();
        strippedAny = true;
        continue;
      }
      // 整段没有后续空行：若是纯多行协议块或已知单行停用/提醒通知，则视为纯控制噪音清空；
      // 否则（例如用户手写 `[AgentDock] 帮我看下这个 bug`）保留原样。
      if (text.includes('\n') || SINGLE_LINE_CONTROL_NOTICE_RE.test(text)) {
        text = '';
        strippedAny = true;
      }
      break;
    }

    // 6. 紧跟控制块之后的显式用户请求小标题（如 `[当前用户消息]\n`）
    if (strippedAny) {
      const labelMatch = LEADING_USER_WRAPPER_LABEL_RE.exec(text);
      if (labelMatch) {
        text = text.slice(labelMatch[0].length).trimStart();
        continue;
      }
    }

    break;
  }

  return text;
}

/**
 * 专门把会话首条存储 prompt 清洗并压缩成可读的一行列表/看板标题：
 * - 先剥离已知的前置控制/协议块（如 `[AgentDock 用户询问卡片协议]`、`<agentdock-context>`、`[session protocol block]` 等）；
 * - 再折叠空白并按 `maxChars` 截断；
 * - 不会影响显式 `customTitle` / `agentTitle`（它们走 `normalizeSessionTitle`）。
 */
export function summarizeFirstPromptTitle(prompt: string | null | undefined, maxChars = SESSION_TITLE_MAX_CHARS): string {
  if (!prompt) return '';
  const cleaned = stripLeadingControlEnvelopes(prompt);
  return summarizeSessionTitle(cleaned, maxChars);
}

/**
 * 清洗一个由外部（Agent 或用户）提供的标题。
 *
 * 和 `summarizeFirstPromptTitle` 的差别在于语义：这里接受的是「已经是标题的字符串」，
 * 只做空白折叠与长度收口，绝不剥离方括号或标签前缀。全空白视为「没有标题」，返回空串。
 */
export function normalizeSessionTitle(value: string | null | undefined, maxChars = SESSION_TITLE_MAX_CHARS): string {
  return summarizeSessionTitle(value, maxChars);
}

/** 展示名的三个来源档位，与 `SessionTitleSource` 一一对应。 */
export type SessionTitleSource = 'user' | 'agent' | 'prompt';

/**
 * 按「用户手改的 > Agent 推来的 > 首条 prompt 清洗摘要」算出一个会话的展示名。
 *
 * 三级是刻意的：用户命名过就锁定，不让 Agent 把它悄悄冲掉；Agent 没给（真机上多数
 * adapter 不给，见 acpx 的 `applySessionInfoUpdate` 只在收到 `session_info_update` 时才写）
 * 就退回清洗后的首条 prompt 摘要，保证列表与看板标题可读且一致。
 *
 * `title` 为空时返回 `undefined`——调用方据此决定是「不设字段」还是「设成空串」，
 * 沿用了 `listSessions()` 原先的「没有消息的会话 title 缺省」。
 */
export function resolveSessionTitle(input: {
  customTitle?: string | null;
  agentTitle?: string | null;
  firstPrompt?: string | null;
}): { title: string; source: SessionTitleSource } | undefined {
  const custom = normalizeSessionTitle(input.customTitle);
  if (custom) return { title: custom, source: 'user' };
  const agent = normalizeSessionTitle(input.agentTitle);
  if (agent) return { title: agent, source: 'agent' };
  const prompt = summarizeFirstPromptTitle(input.firstPrompt);
  return prompt ? { title: prompt, source: 'prompt' } : undefined;
}

/**
 * 统一解析会话在列表、看板等展示面的最终显示标题：
 * - 优先使用 `runtime.listSessions()` / `getSessionWithTitle()` 已按 `customTitle > agentTitle > firstPrompt` 算好的 `session.title`；
 * - 若调用方手里只有裸 Session，再回退到同一套 `resolveSessionTitle()` 口径；
 * - 全部为空时与前端 `sessionLabel()` 对齐，回退到 Agent 名称或 `agentId`。
 */
export function resolveSessionDisplayTitle(
  session: {
    title?: string | null;
    customTitle?: string | null;
    agentTitle?: string | null;
    agentId: string;
  },
  options?: { agentName?: string | null; firstPrompt?: string | null }
): string {
  const precomputed = normalizeSessionTitle(session.title);
  if (precomputed) return precomputed;
  const resolved = resolveSessionTitle({
    customTitle: session.customTitle,
    agentTitle: session.agentTitle,
    firstPrompt: options?.firstPrompt
  });
  if (resolved) return resolved.title;
  return normalizeSessionTitle(options?.agentName) || session.agentId;
}
