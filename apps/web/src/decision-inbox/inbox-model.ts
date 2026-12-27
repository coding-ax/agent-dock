import {
  GLOBAL_DECISION_INBOX_SESSION_ID,
  isStewardProposalCard,
  type AskUserQuestionSpec,
  type BatchInteractionItemInput,
  type ConfirmActionSpec,
  type DecisionInboxCard,
  type DecisionInboxSnapshot,
  type DeclarativeOutputPluginSpec,
  type InboxReviewItem,
  type InboxReviewItemRef,
  type InboxReviewSignal,
  type StewardActionProposal
} from '@agent-dock/agent-dock-shared';

export type InboxTab = 'decisions' | 'reviews';
export type InboxReviewScope = 'all' | 'current';

/** 收件箱里每张卡的本地草稿（按 sessionId + 卡片键持久化，关抽屉 / 刷新都不丢）。 */
export interface InboxDraft {
  answers: Record<string, string[]>;
  other: Record<string, string>;
  decision?: 'confirm' | 'cancel';
  comment?: string;
  action?: string;
  /** 管家提案卡逐项勾选的事项 ID 子集（未设置时默认全选提案里的全部目标事项）。 */
  selectedWorkstreamIds?: string[];
  /** 管家提案卡是否勾选联动归档关联的已结束普通会话。 */
  archiveLinkedSessions?: boolean;
}

export const emptyDraft = (): InboxDraft => ({ answers: {}, other: {} });

export function cardKey(card: Pick<DecisionInboxCard, 'pluginId' | 'instanceId'>) {
  return `${card.pluginId}:${card.instanceId}`;
}

export function reviewItemKey(item: Pick<InboxReviewItem, 'sessionId' | 'taskId'>): string {
  return `${item.sessionId}:${item.taskId}`;
}

export function deduplicateReviewRefs(items: readonly Pick<InboxReviewItem, 'sessionId' | 'taskId'>[]): InboxReviewItemRef[] {
  const seen = new Set<string>();
  const unique: InboxReviewItemRef[] = [];
  for (const item of items) {
    const sessionId = item.sessionId.trim();
    const taskId = item.taskId.trim();
    if (!sessionId || !taskId) continue;
    const key = `${sessionId}:${taskId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ sessionId, taskId });
  }
  return unique;
}

/** 点「直达轮次」看过即自动已读：乐观移出新结果列表并归入最近已忽略/已读区。 */
export function applyReviewOpenedOptimistic(
  snapshot: DecisionInboxSnapshot,
  item: Pick<InboxReviewItem, 'sessionId' | 'taskId'>,
  openedAt: string
): DecisionInboxSnapshot {
  const targetKey = reviewItemKey(item);
  const prevPending = snapshot.reviewItems ?? [];
  const prevRecent = snapshot.recentlyReviewed ?? [];
  const moved = prevPending
    .filter(entry => reviewItemKey(entry) === targetKey)
    .map(entry => ({ ...entry, state: 'reviewed' as const, openedAt, reviewedAt: openedAt }));
  const nextPending = prevPending.filter(entry => reviewItemKey(entry) !== targetKey);
  const nextRecent = [
    ...moved,
    ...prevRecent.filter(entry => reviewItemKey(entry) !== targetKey)
  ].slice(0, 12);
  return {
    ...snapshot,
    reviewItems: nextPending,
    recentlyReviewed: nextRecent
  };
}

export function applyReviewsAckOptimistic(
  snapshot: DecisionInboxSnapshot,
  items: readonly Pick<InboxReviewItem, 'sessionId' | 'taskId'>[],
  reviewedAt: string
): DecisionInboxSnapshot {
  const targetKeys = new Set(items.map(reviewItemKey));
  const prevPending = snapshot.reviewItems ?? [];
  const prevRecent = snapshot.recentlyReviewed ?? [];
  const moved = prevPending
    .filter(entry => targetKeys.has(reviewItemKey(entry)))
    .map(entry => ({ ...entry, state: 'reviewed' as const, reviewedAt }));
  const nextPending = prevPending.filter(entry => !targetKeys.has(reviewItemKey(entry)));
  const nextRecent = [
    ...moved,
    ...prevRecent.filter(entry => !targetKeys.has(reviewItemKey(entry)))
  ].slice(0, 12);
  return {
    ...snapshot,
    reviewItems: nextPending,
    recentlyReviewed: nextRecent
  };
}

export function applyReviewsRestoreOptimistic(
  snapshot: DecisionInboxSnapshot,
  items: readonly InboxReviewItem[]
): DecisionInboxSnapshot {
  const targetKeys = new Set(items.map(reviewItemKey));
  const prevPending = snapshot.reviewItems ?? [];
  const prevRecent = snapshot.recentlyReviewed ?? [];
  const existingPendingKeys = new Set(prevPending.map(reviewItemKey));
  const restored = items
    .filter(entry => !existingPendingKeys.has(reviewItemKey(entry)))
    .map(entry => ({
      ...entry,
      state: 'pending' as const,
      reviewedAt: undefined
    }));
  const nextPending = [...restored, ...prevPending]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.turnIndex - a.turnIndex);
  const nextRecent = prevRecent.filter(entry => !targetKeys.has(reviewItemKey(entry)));
  return {
    ...snapshot,
    reviewItems: nextPending,
    recentlyReviewed: nextRecent
  };
}

/**
 * 统计「非当前正在浏览会话」的后台新结果数：
 * 入口轻提示仅提示其他后台/侧边会话的新交付，当前正在看的会话不亮提示点。
 */
export function countBackgroundReviewItems(
  items: readonly InboxReviewItem[],
  currentSessionId?: string
): number {
  const sid = currentSessionId?.trim();
  if (!sid || sid === GLOBAL_DECISION_INBOX_SESSION_ID) return items.length;
  let count = 0;
  for (const item of items) {
    if (item.sessionId !== sid) count += 1;
  }
  return count;
}

/**
 * 自动已读 ③：筛选当前前台会话底部已经看到完成输出、应静默标为已读的新结果。
 * 仅在页面可见、位于底部跟随态、未展开收件箱且未刚被用户手动恢复时触发。
 */
export function selectForegroundAutoReadReviews(input: {
  sessionId: string;
  items: readonly InboxReviewItem[];
  pageVisible: boolean;
  isFollowing: boolean;
  isDetached: boolean;
  inboxOpen: boolean;
  secondary: boolean;
  timelineLoaded: boolean;
  visibleTerminalTurnIds: ReadonlySet<string>;
  completedTaskIds: ReadonlySet<string>;
  restoredKeys: ReadonlySet<string>;
  attemptedKeys: ReadonlySet<string>;
}): InboxReviewItem[] {
  if (
    !input.sessionId
    || !input.pageVisible
    || !input.isFollowing
    || input.isDetached
    || input.inboxOpen
    || input.secondary
    || !input.timelineLoaded
  ) {
    return [];
  }
  return input.items.filter(item => {
    if (item.sessionId !== input.sessionId) return false;
    const key = reviewItemKey(item);
    if (input.restoredKeys.has(key) || input.attemptedKeys.has(key)) return false;
    return input.visibleTerminalTurnIds.has(item.turnId) || input.completedTaskIds.has(item.taskId);
  });
}

/** 紧迫度分层：有待拍板优先开「待拍板」；无待拍板但有待查看结论时直接聚焦「待查看」。 */
export function resolveInitialInboxTab(decisionCount: number, reviewCount: number): InboxTab {
  return decisionCount === 0 && reviewCount > 0 ? 'reviews' : 'decisions';
}

export function filterReviewItemsByScope(
  items: readonly InboxReviewItem[],
  scope: InboxReviewScope,
  currentSessionId?: string
): InboxReviewItem[] {
  const sid = currentSessionId?.trim();
  if (scope === 'current' && sid && sid !== GLOBAL_DECISION_INBOX_SESSION_ID) {
    return items.filter(item => item.sessionId === sid);
  }
  return items.slice();
}

export function reviewSignalLabel(
  signal: InboxReviewSignal,
  L: (zh: string, en: string) => string
): string {
  switch (signal) {
    case 'rich_blocks': return L('富文本结果', 'Rich blocks');
    case 'gen_ui': return L('交互视图', 'GenUI view');
    case 'info_card': return L('信息卡片', 'Info card');
    case 'task_delivery': return L('任务交付', 'Task delivery');
    case 'structured_report': return L('结构化报告', 'Structured report');
    case 'long_conclusion': return L('分析结论', 'Analysis');
  }
}

export function formatReviewRelativeTime(
  iso: string,
  nowMs: number,
  L: (zh: string, en: string) => string
): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return L('刚刚', 'Just now');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return L(`${mins} 分钟前`, `${mins}m ago`);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return L(`${hours} 小时前`, `${hours}h ago`);
  const days = Math.floor(hours / 24);
  return L(`${days} 天前`, `${days}d ago`);
}

export function askSpec(card: DecisionInboxCard): AskUserQuestionSpec | undefined {
  return card.kind === 'ask' ? card.spec as AskUserQuestionSpec : undefined;
}

export function confirmSpec(card: DecisionInboxCard): ConfirmActionSpec | undefined {
  return card.kind === 'confirm' ? card.spec as ConfirmActionSpec : undefined;
}

export function declarativeSpec(card: DecisionInboxCard): DeclarativeOutputPluginSpec | undefined {
  return card.kind === 'declarative' ? card.spec as DeclarativeOutputPluginSpec : undefined;
}

export function stewardProposalOf(card: DecisionInboxCard): StewardActionProposal | undefined {
  return isStewardProposalCard(card) ? card.stewardProposal : undefined;
}

/** 获取管家提案卡当前选中的事项 ID 集合（默认全选提案中的全部开放目标）。 */
export function selectedProposalWorkstreamIds(proposal: StewardActionProposal, selected?: readonly string[]): string[] {
  const available = proposal.items?.map(item => item.id) ?? proposal.workstreamIds ?? [];
  if (selected === undefined) return available;
  const set = new Set(selected);
  return available.filter(id => set.has(id));
}

/** 实时重算当前勾选子集的风险等级：若用户取消勾选了唯一未合入事项，高风险态立即降级。 */
export function selectedProposalRisk(
  proposal: StewardActionProposal,
  selected?: readonly string[],
  archiveLinkedSessions?: boolean
): 'low' | 'medium' | 'high' {
  if (proposal.kind !== 'close_workstreams') return proposal.risk ?? 'low';
  const ids = new Set(selectedProposalWorkstreamIds(proposal, selected));
  const picked = (proposal.items ?? []).filter(item => ids.has(item.id));
  if (picked.some(item => item.unmerged || item.activeTaskCount > 0 || item.activeSessionCount > 0)) return 'high';
  const archive = archiveLinkedSessions ?? proposal.archiveLinkedSessions ?? false;
  if (picked.length >= 3 || archive) return 'medium';
  return 'low';
}

/** 统计当前勾选子集关联的可安全归档已结束普通会话数（去重）。 */
export function archivableSessionCountForSelection(proposal: StewardActionProposal, selected?: readonly string[]): number {
  const ids = new Set(selectedProposalWorkstreamIds(proposal, selected));
  const sessions = new Set<string>();
  for (const item of proposal.items ?? []) {
    if (!ids.has(item.id)) continue;
    for (const sid of item.archivableSessionIds) sessions.add(sid);
  }
  return sessions.size;
}

/** 声明式卡片只有「纯按钮、无表单字段」时才能在收件箱里就地作答，否则引导回原对话。 */
export function canAnswerInline(card: DecisionInboxCard): boolean {
  if (card.kind !== 'declarative') return true;
  const spec = declarativeSpec(card);
  return Boolean(spec && spec.actions.length > 0 && spec.fields.length === 0);
}

export function isDraftComplete(card: DecisionInboxCard, draft: InboxDraft | undefined): boolean {
  if (!draft) return false;
  if (card.kind === 'confirm') {
    if (!draft.decision) return false;
    const proposal = stewardProposalOf(card);
    if (proposal && draft.decision === 'confirm' && proposal.kind === 'close_workstreams') {
      return selectedProposalWorkstreamIds(proposal, draft.selectedWorkstreamIds).length > 0;
    }
    return true;
  }
  if (card.kind === 'declarative') return canAnswerInline(card) && Boolean(draft.action);
  const spec = askSpec(card);
  if (!spec?.questions.length) return false;
  return spec.questions.every(q => (draft.answers[q.id]?.length ?? 0) > 0 || Boolean(draft.other[q.id]?.trim()));
}

/** 键盘 1–9 作答时的目标问题：第一个还没答的问题（全答完则最后一个）。 */
export function keyQuestionId(card: DecisionInboxCard, draft: InboxDraft | undefined): string | undefined {
  const spec = askSpec(card);
  if (!spec?.questions.length) return undefined;
  const pending = spec.questions.find(q => !((draft?.answers[q.id]?.length ?? 0) > 0 || draft?.other[q.id]?.trim()));
  return (pending ?? spec.questions[spec.questions.length - 1]!).id;
}

export function pickOption(card: DecisionInboxCard, draft: InboxDraft | undefined, questionId: string, value: string): InboxDraft {
  const base = draft ?? emptyDraft();
  const question = askSpec(card)?.questions.find(q => q.id === questionId);
  const current = base.answers[questionId] ?? [];
  const next = question?.multi
    ? (current.includes(value) ? current.filter(item => item !== value) : [...current, value])
    : [value];
  return { ...base, answers: { ...base.answers, [questionId]: next } };
}

export function toBatchItem(card: DecisionInboxCard, draft: InboxDraft): BatchInteractionItemInput {
  const title = card.title;
  if (card.kind === 'confirm') {
    const spec = confirmSpec(card)!;
    return {
      pluginId: card.pluginId,
      instanceId: card.instanceId,
      title,
      decision: draft.decision!,
      decisionLabel: draft.decision === 'confirm' ? spec.confirmLabel : spec.cancelLabel,
      ...(spec.risk ? { risk: spec.risk } : {}),
      ...(draft.comment?.trim() ? { comment: draft.comment.trim() } : {})
    };
  }
  if (card.kind === 'declarative') {
    const spec = declarativeSpec(card)!;
    const action = spec.actions.find(item => item.value === draft.action);
    return {
      pluginId: card.pluginId,
      instanceId: card.instanceId,
      title,
      actionValue: draft.action!,
      ...(action?.label ? { actionLabel: action.label } : {})
    };
  }
  const spec = askSpec(card)!;
  return {
    pluginId: card.pluginId,
    instanceId: card.instanceId,
    title,
    answers: spec.questions.map(question => {
      const values = draft.answers[question.id] ?? [];
      const other = draft.other[question.id]?.trim();
      return {
        questionId: question.id,
        prompt: question.prompt,
        selectedValues: values,
        selectedLabels: values.map(value => question.options.find(option => option.value === value)?.label ?? value),
        ...(other ? { otherText: other } : {})
      };
    })
  };
}

const DRAFTS_PREFIX = 'agentdock.inbox-drafts.';

export function loadInboxDrafts(sessionId: string): Record<string, InboxDraft> {
  try {
    const raw = localStorage.getItem(`${DRAFTS_PREFIX}${sessionId}`);
    return raw ? JSON.parse(raw) as Record<string, InboxDraft> : {};
  } catch {
    return {};
  }
}

export function saveInboxDrafts(sessionId: string, drafts: Record<string, InboxDraft>) {
  try {
    const key = `${DRAFTS_PREFIX}${sessionId}`;
    if (!Object.keys(drafts).length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(drafts));
  } catch {
    // ignore quota / privacy mode
  }
}

/** 在原对话流里找到这张卡（定位原对话）。 */
export function findTimelineCard(root: ParentNode, instanceId: string): HTMLElement | null {
  const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(instanceId) : instanceId.replace(/"/g, '\\"');
  // 同一 instanceId 可能先后出现（重答后仍保留旧卡），定位时取最后一张。
  const all = root.querySelectorAll<HTMLElement>(
    `[data-ask-card-id="${escaped}"], [data-confirm-card-id="${escaped}"], [data-output-plugin-instance="${escaped}"]`
  );
  return all.length ? all[all.length - 1]! : null;
}
