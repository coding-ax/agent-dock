import { ACP_IDLE_ASYNC_EVENT_SOURCE, extractUnmanagedBackgroundNoticeData, formatUnmanagedBackgroundNotice, isCarriedOverToolCall, isSystemNoticeTextEvent, type AgentEvent, type Session, type TaskRecord } from '@agent-dock/agent-dock-shared';

/** daemon 开出来的轮次：底层都是 role=user，但都不是用户说的话。 */
const systemOriginLabels: Record<string, string> = {
  injected: '系统 · 自动轮次',
  maintenance: '系统 · 整理轮次',
  handoff: '系统 · 交接说明'
};
const systemOriginTags: Record<string, string> = {
  injected: ' [系统注入]',
  maintenance: ' [系统整理]',
  handoff: ' [交接说明]'
};

/**
 * 把会话事件流渲染成给「人/侧边会话里的 agent」读的纯文本转录，边迭代边写进 `write`。
 *
 * 纯函数、不碰 DB：CLI（session show）和单测都复用它。
 * 刻意省略 thinking token 流（量极大且是内部推理），只保留用户/助手文本、
 * 工具调用一行摘要、错误与警告——这是另一个 agent 接续任务真正需要的信息。
 *
 * 空行与末尾空白先攒着不写（`tail`），后面真有内容才落笔——等价于整份输出末尾的 trimEnd，
 * 而流式是没法反悔的，只能把决定推后。
 */
export function writeTranscript(events: Iterable<AgentEvent>, write: (chunk: string) => void): void {
  let tail = '';
  let wrote = false;
  const put = (chunk: string) => {
    const end = chunk.replace(/\s+$/, '');
    if (end) {
      if (tail) { write(tail); tail = ''; }
      write(end);
      wrote = true;
      tail = chunk.slice(end.length);
    } else tail += chunk;
  };
  // 同一角色相邻的 text 事件是 token 流落库后的碎片（合并逻辑原本只在 web 端
  // buildTimeline 里做），转录必须自己拼回整段，否则输出几十上百个「### 助手」。
  let pending: { speaker: string; parts: string[] } | undefined;
  let emittedUnmanagedNoticeInTurn = false;
  let lastTurnTaskId: string | undefined;
  const flush = () => {
    if (!pending) return;
    const text = pending.parts.join('').trim();
    if (text) {
      put(`### ${pending.speaker}\n`);
      put(`${text}\n`);
      put('\n');
    }
    pending = undefined;
  };
  for (const event of events) {
    // 更早轮次起在后台的进程每秒一条进度推送：每条都会多一行「工具调用」，还会把回答切成好几段。
    if (isCarriedOverToolCall(event)) continue;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const eventTaskId = typeof data.taskId === 'string' && data.taskId ? data.taskId : undefined;
    if (eventTaskId) {
      if (lastTurnTaskId && eventTaskId !== lastTurnTaskId) {
        emittedUnmanagedNoticeInTurn = false;
      }
      lastTurnTaskId = eventTaskId;
    }
    if (event.type === 'text') {
      if (data.role === 'user' && data.steered !== true) {
        emittedUnmanagedNoticeInTurn = false;
      }
      const isSystemNotice = isSystemNoticeTextEvent(event);
      if (isSystemNotice && data.systemNotice === 'unmanaged_background') {
        // 兼容旧版 v0.4.48–v0.4.50 同轮双发（status + text）：已由 status 渲染则去重跳过。
        if (emittedUnmanagedNoticeInTurn) continue;
        emittedUnmanagedNoticeInTurn = true;
      }
      const text = typeof data.text === 'string' ? data.text : '';
      // 督办、整理、交接说明的锚点底层也是 role=user，但它们不是用户说的话：
      // 显式标成 daemon 自动开的轮次，避免读转录时误认成用户指令。
      const origin = typeof data.origin === 'string' ? data.origin : '';
      const speaker = data.source === ACP_IDLE_ASYNC_EVENT_SOURCE
        ? '系统 · 后台通知'
        : isSystemNotice
          ? '系统 · 运行提醒'
          : (systemOriginLabels[origin] ?? (data.role === 'user' ? '用户' : '助手'));
      if (!pending || pending.speaker !== speaker) { flush(); pending = { speaker, parts: [] }; }
      pending.parts.push(text);
    } else {
      flush();
      if (event.type === 'status') {
        const noticeData = extractUnmanagedBackgroundNoticeData([event]);
        if (noticeData && !emittedUnmanagedNoticeInTurn) {
          const noticeText = noticeData.message?.trim() || formatUnmanagedBackgroundNotice({
            reason: noticeData.reason as any,
            unmanagedTools: (noticeData.tools ?? []).map(tool => ({
              id: tool.id ?? '',
              name: tool.name ?? '',
              kind: (tool.kind ?? 'background_command') as any,
              ...(tool.command ? { command: tool.command } : {}),
              ...(tool.backgroundTaskId ? { backgroundTaskId: tool.backgroundTaskId } : {}),
              isPersistentService: false
            }))
          });
          if (noticeText) {
            pending = { speaker: '系统 · 运行提醒', parts: [noticeText] };
            flush();
            emittedUnmanagedNoticeInTurn = true;
          }
        }
      } else if (event.type === 'tool_call' || event.type === 'tool_result') {
        const name = typeof data.name === 'string' ? data.name : '工具';
        const status = typeof data.status === 'string' ? `（${data.status}）` : '';
        put(`- 工具调用：${name}${status}\n`);
      } else if (event.type === 'error') {
        const text = typeof data.message === 'string' ? data.message : '';
        if (text) put(`> 错误：${text.replaceAll('\n', ' ')}\n`);
      }
    }
  }
  flush();
  if (wrote) write('\n');
}

/** 字符串形式：单测与需要整份文本的调用方用。参数是迭代器，所以这里也不物化事件。 */
export function formatTranscript(events: Iterable<AgentEvent>): string {
  const chunks: string[] = [];
  writeTranscript(events, chunk => { chunks.push(chunk); });
  return chunks.join('');
}

export interface SessionSummary {
  id: string;
  agentId: string;
  state: string;
  cwd: string;
  updatedAt: string;
  interruptIntent?: Session['interruptIntent'];
  title?: string;
  source?: string;
  archived?: boolean;
  isMain?: boolean;
  adopted?: boolean;
  taskId?: string;
  taskState?: string;
}

export function formatSessionList(sessions: SessionSummary[]): string {
  if (!sessions.length) return '暂无会话。\n';
  return sessions.map(session => {
    const base = `${session.id}  [${sessionStateText(session.state, session.interruptIntent)}]  agent=${session.agentId}  cwd=${session.cwd}  updated=${session.updatedAt}`;
    const extras: string[] = [];
    if (session.isMain) extras.push('[主会话]');
    else if (session.taskId) extras.push(`[已纳编 task=${session.taskId}${session.taskState ? `/${session.taskState}` : ''}]`);
    if (session.archived) extras.push('[已归档]');
    if (session.source && session.source !== 'assistant-main') extras.push(`source=${session.source}`);
    if (session.title) {
      const compact = session.title.replace(/\s+/g, ' ').trim();
      const chars = [...compact];
      extras.push(`title=${chars.length > 48 ? `${chars.slice(0, 48).join('').trimEnd()}…` : compact}`);
    }
    return extras.length ? `${base}  ${extras.join('  ')}` : base;
  }).join('\n') + '\n';
}

function sessionStateText(state: string, interruptIntent?: Session['interruptIntent']) {
  return state === 'interrupted' && interruptIntent === 'user' ? 'interrupted（用户主动停止）' : state;
}

export function sessionHeader(session: Session, tasks: TaskRecord[]): string {
  const taskLines = tasks.map(task =>
    `- 任务 ${task.id} [${task.status}]${systemOriginTags[task.origin ?? ''] ?? ''} ${task.prompt.replaceAll('\n', ' ').slice(0, 200)}`
  );
  return [
    `会话：${session.id}`,
    `Agent：${session.agentId}${session.model ? `（模型 ${session.model}）` : ''}`,
    `工作目录：${session.cwd}`,
    `状态：${sessionStateText(session.state, session.interruptIntent)}`,
    `创建：${session.createdAt}`,
    ...(tasks.length ? [`任务：`, ...taskLines] : [])
  ].join('\n') + '\n';
}
