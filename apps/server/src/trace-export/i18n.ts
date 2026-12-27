import type { Session } from '@agent-dock/agent-dock-shared';
import type { TraceExportLang, TraceRedactionPolicy, TraceRedactionRuleId } from './types.js';

export interface TraceExportStrings {
  titleSession: string;
  titleTask: string;
  privacyWarning: string;
  rawPrivacyWarning: string;
  redactionBanner: (policy: TraceRedactionPolicy, rules: readonly TraceRedactionRuleId[]) => string;
  redactionStatusValue: (policy: TraceRedactionPolicy, rules: readonly TraceRedactionRuleId[]) => string;
  inProgressCutoffNote: (cutoffAt: string, maxSeq: number) => string;
  sectionMetadata: string;
  sectionUsage: string;
  sectionSystemPrompt: string;
  sectionTasks: string;
  sectionTimeline: string;
  sectionSummary: string;
  fieldScope: string;
  fieldRedaction: string;
  fieldExportedAt: string;
  fieldCutoffAt: string;
  fieldSchemaVersion: string;
  fieldAgentDockVersion: string;
  fieldSessionId: string;
  fieldTitle: string;
  fieldState: string;
  fieldInterruptIntent: string;
  fieldAgent: string;
  fieldModel: string;
  fieldReasoningEffort: string;
  fieldEngine: string;
  fieldProtocol: string;
  fieldPermissionMode: string;
  fieldSource: string;
  fieldSshHost: string;
  fieldCwd: string;
  fieldRunId: string;
  fieldCreatedAt: string;
  fieldUpdatedAt: string;
  fieldLastMessageAt: string;
  fieldArchivedAt: string;
  fieldSessionError: string;
  scopeSessionLabel: string;
  scopeTaskLabel: (taskId: string, index?: number) => string;
  fieldTokens: string;
  fieldCostUsd: string;
  fieldDurationMs: string;
  fieldGenerationMs: string;
  fieldTtftMs: string;
  fieldAvgTps: string;
  fieldTurnCount: string;
  systemPromptSummary: (chars: number, redacted: boolean) => string;
  noTasks: string;
  noEvents: string;
  taskHeader: (index: number, taskId: string, status: string, statusLabel: string) => string;
  taskOrigin: string;
  taskPrompt: string;
  taskSentPromptDiff: (chars: number) => string;
  taskFinalText: string;
  taskTurnRange: string;
  taskAttachments: string;
  turnAnchorLabel: (index: number | undefined, taskId: string) => string;
  roleUser: string;
  roleAssistant: string;
  roleSystem: (origin: string) => string;
  roleSystemNotice: (kind: string) => string;
  thinkingSummary: (chars: number, mergedCount?: number) => string;
  toolCallHeading: (name: string, status?: string) => string;
  toolCarriedOver: string;
  toolId: string;
  toolStatus: string;
  toolDuration: string;
  toolInput: string;
  toolOutput: string;
  permissionHeading: string;
  errorHeading: string;
  errorCode: string;
  statusHeading: string;
  completedHeading: string;
  taskEventHeading: string;
  rawTerminalHeading: string;
  attachmentsLabel: string;
  summaryTasks: string;
  summaryRawEvents: string;
  summaryExportedEvents: string;
  summaryToolCalls: string;
  summaryErrors: string;
  summaryRedactions: string;
  summaryRedactionsUnredacted: string;
  summaryErrorList: string;
  mergedChunksNote: (count: number) => string;
  unanchoredTaskNote: string;
}

const REDACTION_RULE_LABELS: Record<TraceExportLang, Record<TraceRedactionRuleId, string>> = {
  zh: {
    tokens: '访问令牌与 API Key',
    headers: '请求头与 Cookie',
    urls: '带凭证 URL 与私钥',
    fields: '敏感字段与配置密钥'
  },
  en: {
    tokens: 'Access Tokens & API Keys',
    headers: 'Auth Headers & Cookies',
    urls: 'Credentialed URLs & Private Keys',
    fields: 'Sensitive Fields & Configured Secrets'
  }
};

export function localizeRedactionRule(rule: TraceRedactionRuleId, lang: TraceExportLang): string {
  return REDACTION_RULE_LABELS[lang][rule] ?? rule;
}

const ZH_STRINGS: TraceExportStrings = {
  titleSession: 'AgentDock 执行 Trace（完整会话）',
  titleTask: 'AgentDock 执行 Trace（单轮任务）',
  privacyWarning: '已按所选规则脱敏凭据与密钥；导出文件仅保存在本地，不会自动上传或发送。分享前请自行检查是否包含敏感业务内容。',
  rawPrivacyWarning: '本次导出未启用脱敏（RAW），文件内容保留明文凭据与密钥；仅限本机自查排障，切勿直接外发或粘贴到公开 Issue。',
  redactionBanner: (policy, rules) => {
    if (policy === 'none' || !rules.length) {
      return '未脱敏（RAW）：本次导出已关闭自动脱敏，文件内容可能包含明文 Token、Cookie、App Secret、带凭证 URL 或私钥。仅限本机自查，请勿直接外发。';
    }
    const labels = rules.map(rule => localizeRedactionRule(rule, 'zh')).join('、');
    return policy === 'default-strict'
      ? `已启用自动脱敏（全部规则：${labels}）；分享前请仍自行检查业务信息。`
      : `已启用自定义脱敏（生效规则：${labels}）；未勾选类别将保留原文，分享前请自行检查。`;
  },
  redactionStatusValue: (policy, rules) => {
    if (policy === 'none' || !rules.length) return '`unredacted`（未脱敏 · RAW）';
    const labels = rules.map(rule => localizeRedactionRule(rule, 'zh')).join('、');
    return policy === 'default-strict'
      ? `\`redacted\`（默认全量：${labels}）`
      : `\`redacted\`（自定义：${labels}）`;
  },
  inProgressCutoffNote: (cutoffAt, maxSeq) =>
    `导出截止时间（执行中快照）：${cutoffAt}（当前任务或会话仍在执行中，仅包含截止至序列号 #${maxSeq} 的已持久化记录）`,
  sectionMetadata: '诊断元数据',
  sectionUsage: '已采集用量与耗时',
  sectionSystemPrompt: '会话系统提示词',
  sectionTasks: '任务清单',
  sectionTimeline: '执行事件时间线',
  sectionSummary: '诊断摘要',
  fieldScope: '导出范围',
  fieldRedaction: '脱敏状态',
  fieldExportedAt: '导出时间',
  fieldCutoffAt: '导出截止时间（执行中）',
  fieldSchemaVersion: '格式版本',
  fieldAgentDockVersion: 'AgentDock 版本',
  fieldSessionId: '会话 ID',
  fieldTitle: '会话标题',
  fieldState: '会话状态',
  fieldInterruptIntent: '中断原因',
  fieldAgent: 'Agent',
  fieldModel: '模型',
  fieldReasoningEffort: '思考深度',
  fieldEngine: '执行引擎',
  fieldProtocol: '协议',
  fieldPermissionMode: '权限模式',
  fieldSource: '来源',
  fieldSshHost: 'SSH 主机',
  fieldCwd: '工作目录',
  fieldRunId: '运行 ID',
  fieldCreatedAt: '创建时间',
  fieldUpdatedAt: '更新时间',
  fieldLastMessageAt: '最后对话时间',
  fieldArchivedAt: '归档时间',
  fieldSessionError: '会话错误',
  scopeSessionLabel: '整个会话（完整持久化记录）',
  scopeTaskLabel: (taskId, index) => (index !== undefined ? `单轮任务 · 第 ${index} 轮 (\`${taskId}\`)` : `单轮任务 (\`${taskId}\`)`),
  fieldTokens: 'Token 统计',
  fieldCostUsd: '费用（USD）',
  fieldDurationMs: '总耗时',
  fieldGenerationMs: '有效生成耗时',
  fieldTtftMs: '首字延迟（TTFT）',
  fieldAvgTps: '平均速度（TPS）',
  fieldTurnCount: '已采集轮数',
  systemPromptSummary: (chars, redacted) => redacted
    ? `展开查看脱敏后的系统提示词（${chars} 字符）`
    : `展开查看系统提示词原文（${chars} 字符）`,
  noTasks: '当前导出范围内没有任务记录。',
  noEvents: '当前导出范围内没有持久化事件记录。',
  taskHeader: (index, taskId, status, statusLabel) => `第 ${index} 轮 · \`${taskId}\` · \`${status}\`（${statusLabel}）`,
  taskOrigin: '来源',
  taskPrompt: '提示词',
  taskSentPromptDiff: chars => `展开查看实际发送给 Agent 的完整请求（含注入内容，${chars} 字符）`,
  taskFinalText: '最终输出',
  taskTurnRange: '事件序号范围',
  taskAttachments: '附件引用',
  turnAnchorLabel: (index, taskId) => (index !== undefined ? `第 ${index} 轮（\`${taskId}\`）` : `任务 \`${taskId}\``),
  roleUser: '用户输入',
  roleAssistant: '助手输出',
  roleSystem: origin => `系统轮次（\`${origin}\`）`,
  roleSystemNotice: kind => `系统提醒（\`${kind}\`）`,
  thinkingSummary: (chars, mergedCount) =>
    mergedCount && mergedCount > 1
      ? `思考过程（${chars} 字符，合并 ${mergedCount} 条流式分片）`
      : `思考过程（${chars} 字符）`,
  toolCallHeading: (name, status) => (status ? `工具调用：\`${name}\`（\`${status}\`）` : `工具调用：\`${name}\``),
  toolCarriedOver: '延续自更早轮次的后台工具',
  toolId: '调用 ID',
  toolStatus: '状态',
  toolDuration: '耗时',
  toolInput: '入参',
  toolOutput: '输出 / 结果',
  permissionHeading: '权限请求',
  errorHeading: '错误',
  errorCode: '错误码',
  statusHeading: '状态事件',
  completedHeading: '轮次完成',
  taskEventHeading: '任务状态更新',
  rawTerminalHeading: '终端原始输出',
  attachmentsLabel: '附件元数据',
  summaryTasks: '任务数',
  summaryRawEvents: '原始事件行数',
  summaryExportedEvents: '时间线条目数（合并流式分片后）',
  summaryToolCalls: '工具调用事件数',
  summaryErrors: '错误事件数',
  summaryRedactions: '脱敏替换次数',
  summaryRedactionsUnredacted: '0（未启用脱敏 · RAW）',
  summaryErrorList: '关键错误列表',
  mergedChunksNote: count => `合并 ${count} 条流式分片`,
  unanchoredTaskNote: '该任务尚未产生轮次锚点事件（可能仍在排队、已取消或连接阶段失败），仅导出该任务记录及明确关联的事件。'
};

const EN_STRINGS: TraceExportStrings = {
  titleSession: 'AgentDock Execution Trace (Full Session)',
  titleTask: 'AgentDock Execution Trace (Single Task)',
  privacyWarning: 'Credentials matching the selected rules were redacted. The exported file is saved locally only and is never uploaded or sent automatically. Please review for sensitive business content before sharing.',
  rawPrivacyWarning: 'This export is UNREDACTED (RAW) and retains plaintext credentials and secrets. Keep it local for troubleshooting only — do not share publicly or attach to public issues.',
  redactionBanner: (policy, rules) => {
    if (policy === 'none' || !rules.length) {
      return 'UNREDACTED (RAW): Automatic redaction was turned off for this export. This file may contain plaintext tokens, cookies, App Secrets, credentialed URLs, or private keys. Keep local only and do not share externally.';
    }
    const labels = rules.map(rule => localizeRedactionRule(rule, 'en')).join(', ');
    return policy === 'default-strict'
      ? `Automatic redaction active (all rules: ${labels}). Please review for sensitive business content before sharing.`
      : `Custom redaction active (rules: ${labels}). Unchecked categories remain verbatim; please review before sharing.`;
  },
  redactionStatusValue: (policy, rules) => {
    if (policy === 'none' || !rules.length) return '`unredacted` (RAW — unredacted)';
    const labels = rules.map(rule => localizeRedactionRule(rule, 'en')).join(', ');
    return policy === 'default-strict'
      ? `\`redacted\` (Default strict: ${labels})`
      : `\`redacted\` (Custom: ${labels})`;
  },
  inProgressCutoffNote: (cutoffAt, maxSeq) =>
    `Export Cutoff (In-Progress Snapshot): ${cutoffAt} (The task or session is still running; includes persisted records up to sequence #${maxSeq} only)`,
  sectionMetadata: 'Diagnostic Metadata',
  sectionUsage: 'Collected Usage & Timing',
  sectionSystemPrompt: 'Session System Prompt',
  sectionTasks: 'Tasks',
  sectionTimeline: 'Execution Event Timeline',
  sectionSummary: 'Diagnostic Summary',
  fieldScope: 'Export Scope',
  fieldRedaction: 'Redaction',
  fieldExportedAt: 'Exported At',
  fieldCutoffAt: 'Export Cutoff (In Progress)',
  fieldSchemaVersion: 'Schema Version',
  fieldAgentDockVersion: 'AgentDock Version',
  fieldSessionId: 'Session ID',
  fieldTitle: 'Title',
  fieldState: 'Session State',
  fieldInterruptIntent: 'Interrupt Intent',
  fieldAgent: 'Agent',
  fieldModel: 'Model',
  fieldReasoningEffort: 'Reasoning Effort',
  fieldEngine: 'Execution Engine',
  fieldProtocol: 'Protocol',
  fieldPermissionMode: 'Permission Mode',
  fieldSource: 'Source',
  fieldSshHost: 'SSH Host',
  fieldCwd: 'Working Directory',
  fieldRunId: 'Run ID',
  fieldCreatedAt: 'Created At',
  fieldUpdatedAt: 'Updated At',
  fieldLastMessageAt: 'Last Message At',
  fieldArchivedAt: 'Archived At',
  fieldSessionError: 'Session Error',
  scopeSessionLabel: 'Full Session (All persisted records)',
  scopeTaskLabel: (taskId, index) => (index !== undefined ? `Single Task · Turn #${index} (\`${taskId}\`)` : `Single Task (\`${taskId}\`)`),
  fieldTokens: 'Tokens',
  fieldCostUsd: 'Cost (USD)',
  fieldDurationMs: 'Total Duration',
  fieldGenerationMs: 'Generation Duration',
  fieldTtftMs: 'TTFT',
  fieldAvgTps: 'Average TPS',
  fieldTurnCount: 'Recorded Turns',
  systemPromptSummary: (chars, redacted) => redacted
    ? `Expand redacted system prompt (${chars} chars)`
    : `Expand raw system prompt (${chars} chars)`,
  noTasks: 'No task records found within the export scope.',
  noEvents: 'No persisted event records found within the export scope.',
  taskHeader: (index, taskId, status, statusLabel) => `Turn #${index} · \`${taskId}\` · \`${status}\` (${statusLabel})`,
  taskOrigin: 'Origin',
  taskPrompt: 'Prompt',
  taskSentPromptDiff: chars => `Expand actual prompt sent to Agent (including injected content, ${chars} chars)`,
  taskFinalText: 'Final Output',
  taskTurnRange: 'Event Sequence Range',
  taskAttachments: 'Attachments',
  turnAnchorLabel: (index, taskId) => (index !== undefined ? `Turn #${index} (\`${taskId}\`)` : `Task \`${taskId}\``),
  roleUser: 'User Input',
  roleAssistant: 'Assistant Output',
  roleSystem: origin => `System Turn (\`${origin}\`)`,
  roleSystemNotice: kind => `System Notice (\`${kind}\`)`,
  thinkingSummary: (chars, mergedCount) =>
    mergedCount && mergedCount > 1
      ? `Thinking (${chars} chars, merged ${mergedCount} streaming chunks)`
      : `Thinking (${chars} chars)`,
  toolCallHeading: (name, status) => (status ? `Tool Call: \`${name}\` (\`${status}\`)` : `Tool Call: \`${name}\``),
  toolCarriedOver: 'Carried over from an earlier turn',
  toolId: 'Call ID',
  toolStatus: 'Status',
  toolDuration: 'Duration',
  toolInput: 'Input',
  toolOutput: 'Output / Result',
  permissionHeading: 'Permission Request',
  errorHeading: 'Error',
  errorCode: 'Error Code',
  statusHeading: 'Status Event',
  completedHeading: 'Turn Completed',
  taskEventHeading: 'Task Update',
  rawTerminalHeading: 'Raw Terminal Output',
  attachmentsLabel: 'Attachment Metadata',
  summaryTasks: 'Tasks',
  summaryRawEvents: 'Raw Event Rows',
  summaryExportedEvents: 'Timeline Entries (after coalescing stream chunks)',
  summaryToolCalls: 'Tool Call Events',
  summaryErrors: 'Error Events',
  summaryRedactions: 'Redacted Occurrences',
  summaryRedactionsUnredacted: '0 (Unredacted · RAW)',
  summaryErrorList: 'Recorded Errors',
  mergedChunksNote: count => `merged ${count} streaming chunks`,
  unanchoredTaskNote: 'This task does not have a turn anchor event yet (it may still be queued, cancelled, or failed before dispatch). Only the task record and events explicitly linked to it are exported.'
};

export function getTraceExportStrings(lang: TraceExportLang): TraceExportStrings {
  return lang === 'en' ? EN_STRINGS : ZH_STRINGS;
}

const SESSION_STATE_LABELS: Record<TraceExportLang, Record<string, string>> = {
  zh: {
    created: '已创建',
    starting: '启动中',
    idle: '空闲',
    thinking: '思考中',
    running_tool: '调用工具中',
    waiting_for_permission: '等待权限确认',
    interrupting: '中断中',
    interrupted: '已中断',
    completed: '已完成',
    failed: '失败',
    stopped: '已停止'
  },
  en: {
    created: 'Created',
    starting: 'Starting',
    idle: 'Idle',
    thinking: 'Thinking',
    running_tool: 'Running Tool',
    waiting_for_permission: 'Waiting for Permission',
    interrupting: 'Interrupting',
    interrupted: 'Interrupted',
    completed: 'Completed',
    failed: 'Failed',
    stopped: 'Stopped'
  }
};

const INTERRUPT_INTENT_LABELS: Record<TraceExportLang, Record<string, string>> = {
  zh: {
    user: '用户主动停止',
    agent_cancelled: 'Agent 取消执行',
    daemon_restart: '守护进程重启导致中断'
  },
  en: {
    user: 'Stopped by user',
    agent_cancelled: 'Cancelled by agent',
    daemon_restart: 'Interrupted by daemon restart'
  }
};

const TASK_STATUS_LABELS: Record<TraceExportLang, Record<string, string>> = {
  zh: {
    queued: '排队中',
    running: '执行中',
    completed: '已完成',
    failed: '失败',
    interrupted: '已中断',
    cancelled: '已取消',
    steered: '已轮中引导'
  },
  en: {
    queued: 'Queued',
    running: 'Running',
    completed: 'Completed',
    failed: 'Failed',
    interrupted: 'Interrupted',
    cancelled: 'Cancelled',
    steered: 'Steered'
  }
};

export function localizeSessionState(state: Session['state'], lang: TraceExportLang, interruptIntent?: Session['interruptIntent']): string {
  const base = SESSION_STATE_LABELS[lang][state] ?? state;
  if (state === 'interrupted' && interruptIntent) {
    const intentLabel = INTERRUPT_INTENT_LABELS[lang][interruptIntent];
    if (intentLabel) return lang === 'zh' ? `${base}（${intentLabel}）` : `${base} (${intentLabel})`;
  }
  return base;
}

export function localizeInterruptIntent(intent: NonNullable<Session['interruptIntent']>, lang: TraceExportLang): string {
  return INTERRUPT_INTENT_LABELS[lang][intent] ?? intent;
}

export function localizeTaskStatus(status: string, lang: TraceExportLang): string {
  return TASK_STATUS_LABELS[lang][status] ?? status;
}
