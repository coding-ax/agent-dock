import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS,
  DECISION_INBOX_STALE_AFTER_TURNS,
  GLOBAL_DECISION_INBOX_SESSION_ID,
  normalizeOutputPluginId,
  RuntimeError,
  sanitizeAgentTitle,
  STEWARD_PROPOSAL_PLUGIN_ID,
  type ConfirmActionSpec,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import { isMainSystemTurnOrigin } from '../assistant/user-pause.js';
import type { OutputPluginService } from '../output-plugins/index.js';
import { classifyReviewConclusion, isReviewCandidateSession, isUserFollowUpTask } from './review-classifier.js';
import type { CopilotHubStore } from './store.js';
import type {
  DecisionInboxCard,
  DecisionInboxSnapshot,
  InboxReviewItem,
  InboxReviewItemRef,
  StewardActionProposal
} from './types.js';

/** 内部整理 / 交接轮次：既不计入主会话轮次，也不会向用户出卡。 */
const HIDDEN_ORIGINS = new Set(['maintenance', 'handoff']);
const MAX_REVIEW_SESSIONS_SCAN = 40;
const MAX_REVIEWS_PER_SESSION = 5;
const MAX_PENDING_REVIEW_ITEMS = 50;
const MAX_RECENTLY_REVIEWED_ITEMS = 12;
/** 超过 72 小时的旧结果自动沉淀过期，不再作为未读「新结果」打扰用户。 */
export const REVIEW_ITEM_MAX_AGE_MS = 72 * 60 * 60 * 1000;

export interface ReviewSessionMetadata {
  id: string;
  title?: string | null;
  customTitle?: string | null;
  agentTitle?: string | null;
  agentId?: string;
  cwd?: string;
  source?: string | null;
  archivedAt?: string | null;
  updatedAt: string;
  lastMessageAt?: string | null;
  nodeId?: string | null;
}

export interface DecisionInboxSnapshotOptions {
  /** 为 false 时仅扫描当前 sessionId，避免会话级分享凭证泄漏跨会话结论。 */
  includeCrossSessionReviews?: boolean;
}

export interface DecisionInboxDeps {
  store: CopilotHubStore;
  outputPlugins: OutputPluginService;
  listTasks(sessionId: string): Promise<TaskRecord[]>;
  /** 可选：提供活跃会话列表，支持「待查看结论」跨会话聚合（自动过滤归档/管家/远端/内部会话）。 */
  listReviewSessions?(): Promise<ReviewSessionMetadata[]> | ReviewSessionMetadata[];
  /** 可选：提供全量侧边任务便签列表，用于直通 review 交付与补充标题。 */
  listAssistantTasks?(): AssistantTask[];
  /** 卡片正文里提到的侧边便签是否已关闭（关联事件自动失效）。 */
  isAssistantTaskClosed?(taskId: string): boolean;
  /** 可选批量提供当前侧边便签状态，避免 snapshot 循环内重复克隆全量任务列表。 */
  listAssistantTaskStates?(): ReadonlyMap<string, string>;
  /** 可选：把卡片挂到看板管家的 Workstream 上用于展示。 */
  resolveWorkstream?(card: { pluginId: string; instanceId: string; title: string; text: string }): { id: string; title: string } | undefined;
  /** 可选：每次 snapshot 仅准备一次批量解析器，避免循环内重复全表扫 workstreams。 */
  createWorkstreamResolver?(): (card: { pluginId: string; instanceId: string; title: string; text: string }) => { id: string; title: string } | undefined;
  /** 可选：每次 snapshot 预索引 sessionId / assistantTaskId → Workstream 展示信息。 */
  createSessionWorkstreamResolver?(): (sessionId: string, assistantTaskId?: string) => { id: string; title: string } | undefined;
  /** 原生聚合看板管家待确认 Agentic 提案到「待拍板」。 */
  listPendingStewardProposals?(): StewardActionProposal[];
  dismissStewardProposal?(proposalId: string, comment?: string): Promise<unknown> | unknown;
  restoreStewardProposal?(proposalId: string): unknown;
  /** 可选：注入当前毫秒时间戳（测试确定性验证 72h 过期策略）。 */
  now?(): number;
}

function projectStewardProposalCard(proposal: StewardActionProposal, currentTurn: number): DecisionInboxCard {
  const items = proposal.items ?? [];
  const risk = proposal.risk ?? 'low';
  const unmergedItems = items.filter(item => item.unmerged);
  const activeItems = items.filter(item => item.activeTaskCount > 0 || item.activeSessionCount > 0);
  const archivableCount = new Set(items.flatMap(item => item.archivableSessionIds)).size;
  const details: Array<{ label: string; value: string }> = [];
  if (proposal.kind === 'close_workstreams') {
    details.push({ label: '目标事项', value: `${items.length || (proposal.workstreamIds?.length ?? 0)} 项` });
    if (unmergedItems.length > 0) {
      const preview = unmergedItems
        .slice(0, 5)
        .map(item => `${item.title} (${item.branch ?? 'branch'}${item.aheadCount ? ` +${item.aheadCount}` : ''})`)
        .join('、');
      details.push({
        label: '未合入风险',
        value: unmergedItems.length > 5 ? `${preview} 等 ${unmergedItems.length} 项` : preview
      });
    }
    if (activeItems.length > 0) {
      details.push({
        label: '活跃项提醒',
        value: `${activeItems.length} 个事项仍有进行中任务或会话`
      });
    }
    if (archivableCount > 0) {
      details.push({ label: '可联动归档', value: `${archivableCount} 条已结束普通会话` });
    }
  } else if (proposal.kind === 'archive_sessions') {
    details.push({ label: '目标会话', value: `${proposal.sessionIds?.length ?? 0} 条` });
  } else if (proposal.kind === 'rename_workstream' && proposal.targetTitle) {
    details.push({ label: '新标题', value: proposal.targetTitle });
  }

  const confirmLabel = proposal.kind === 'close_workstreams'
    ? (risk === 'high' ? '确认风险并完结' : '确认完结')
    : proposal.kind === 'archive_sessions'
      ? '确认归档'
      : '确认执行';

  const spec: ConfirmActionSpec = {
    id: proposal.id,
    title: proposal.summary,
    summary: proposal.reason || (proposal.kind === 'close_workstreams'
      ? '看板管家已逐项核查以下事项，确认放行后将执行完结并记录可一键撤销的审计日志。'
      : '看板管家提议执行以下操作，确认放行后生效并可撤销。'),
    risk,
    details,
    confirmLabel,
    cancelLabel: '暂不执行',
    allowComment: true,
    commentPlaceholder: '可选附言（将写入管家执行回执）'
  };

  const singleItem = items.length === 1 ? items[0] : undefined;
  return {
    pluginId: STEWARD_PROPOSAL_PLUGIN_ID,
    instanceId: proposal.id,
    kind: 'confirm',
    source: 'steward',
    title: proposal.summary,
    taskId: proposal.id,
    turnIndex: Math.max(1, currentTurn),
    distance: 0,
    staleAfter: DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS,
    risk,
    createdAt: proposal.createdAt,
    spec,
    ...(singleItem ? { workstreamId: singleItem.id, workstreamTitle: singleItem.title } : {}),
    stewardProposal: proposal
  };
}

export function cardKind(pluginId: string): DecisionInboxCard['kind'] {
  if (pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) return 'ask';
  if (pluginId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) return 'confirm';
  return 'declarative';
}

export function staleThreshold(card: Pick<DecisionInboxCard, 'kind' | 'risk'>): number {
  return card.kind === 'confirm' && card.risk === 'high'
    ? DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS
    : DECISION_INBOX_STALE_AFTER_TURNS;
}

function normalizeTitle(title: string) {
  return title.replace(/\s+/g, '').toLowerCase();
}

function resolveReviewSessionTitle(
  session: ReviewSessionMetadata | undefined,
  sessionId: string,
  assistantTask?: Pick<AssistantTask, 'title' | 'stageTitle'>
): string {
  const explicit = session?.customTitle?.trim()
    || sanitizeAgentTitle(session?.title)
    || sanitizeAgentTitle(session?.agentTitle)
    || assistantTask?.stageTitle?.trim()
    || assistantTask?.title?.trim();
  return explicit || sessionId;
}

/**
 * 决策收件箱：统一承载「待拍板」（未作答交互卡 + 管家提案）与「待查看结论/结果」（跨活跃会话聚合）。
 *
 * 真源是会话每轮的终态文本 + 交互幂等映射 + 显式查收表（`hub_inbox_reviews`）；
 * 读取 `snapshot()` 时对待查看结论严格 0 SQLite 写放大，仅在用户显式点击定位/已查收/恢复时持久化。
 */
export class DecisionInboxService {
  constructor(private readonly deps: DecisionInboxDeps) {}

  async snapshot(sessionId: string, options: DecisionInboxSnapshotOptions = {}): Promise<DecisionInboxSnapshot> {
    const trimmed = sessionId.trim();
    const isGlobal = !trimmed || trimmed === GLOBAL_DECISION_INBOX_SESSION_ID;
    const includeCrossSessionReviews = options.includeCrossSessionReviews ?? true;
    const tasks = isGlobal ? [] : await this.deps.listTasks(trimmed).catch(() => [] as TaskRecord[]);
    const registry = this.deps.outputPlugins.registry;
    const answered = isGlobal
      ? new Set<string>()
      : new Set(
          (await this.deps.outputPlugins.listSessionInteractions(trimmed).catch(() => []))
            .map(item => `${normalizeOutputPluginId(item.pluginId)}:${item.instanceId}`)
        );
    const states = isGlobal
      ? new Map<string, { state: string; reason?: string; taskId?: string; turnIndex: number; title?: string; risk?: string }>()
      : this.deps.store.listInboxStates(trimmed);

    let turn = 0;
    const found: Array<DecisionInboxCard & { text: string }> = [];
    for (const task of tasks) {
      const origin = task.origin?.trim();
      if (origin && HIDDEN_ORIGINS.has(origin)) continue;
      // 督办 / 定时 / 恢复等 daemon 自动轮次照常收卡，但不推进轮次：过时只看用户真正推进了几轮对话，
      // 否则侧边便签密集汇报时，刚出的卡几分钟就会被误判为「可能过时」。
      if (!isMainSystemTurnOrigin(origin)) turn += 1;
      const text = task.finalText ?? '';
      if (!text) continue;
      const parsed = registry.parseTrailingOutput(text);
      if (!parsed) continue;
      const plugin = registry.get(parsed.pluginId);
      if (!plugin?.capabilities.interactive || plugin.id === BUILTIN_RICH_BLOCKS_PLUGIN_ID) continue;
      const instanceId = plugin.getInstanceId(parsed.spec);
      if (!instanceId) continue;
      const pluginId = normalizeOutputPluginId(plugin.id);
      const title = plugin.getTitle?.(parsed.spec)?.trim() || plugin.name;
      const kind = cardKind(pluginId);
      const risk = kind === 'confirm' ? (parsed.spec as ConfirmActionSpec).risk : undefined;
      found.push({
        pluginId,
        instanceId,
        kind,
        title,
        taskId: task.id,
        turnIndex: turn,
        distance: 0,
        staleAfter: 0,
        ...(risk ? { risk } : {}),
        createdAt: task.updatedAt ?? task.createdAt,
        spec: parsed.spec,
        text: parsed.proseText
      });
    }
    const currentTurn = turn;

    const active: DecisionInboxCard[] = [];
    const possiblyStale: DecisionInboxCard[] = [];
    const invalidated: DecisionInboxSnapshot['invalidated'] = [];
    // 每次 snapshot 至多预索引一次便签状态与开放工作流，消除循环内 N+1 扫描与克隆。
    let assistantTaskStates: ReadonlyMap<string, string> | undefined;
    const isTaskClosed = (taskId: string): boolean => {
      if (this.deps.listAssistantTaskStates) {
        if (!assistantTaskStates) assistantTaskStates = this.deps.listAssistantTaskStates();
        return assistantTaskStates.get(taskId) === 'closed';
      }
      return this.deps.isAssistantTaskClosed?.(taskId) ?? false;
    };
    const hasTaskClosedCheck = Boolean(this.deps.listAssistantTaskStates || this.deps.isAssistantTaskClosed);
    let resolveWorkstreamFn: ((card: { pluginId: string; instanceId: string; title: string; text: string }) => { id: string; title: string } | undefined) | undefined;
    const resolveCardWorkstream = (card: { pluginId: string; instanceId: string; title: string; text: string }) => {
      if (this.deps.createWorkstreamResolver) {
        if (!resolveWorkstreamFn) resolveWorkstreamFn = this.deps.createWorkstreamResolver();
        return resolveWorkstreamFn(card);
      }
      return this.deps.resolveWorkstream?.(card);
    };
    const pendingUpserts: Parameters<CopilotHubStore['upsertInboxCard']>[0][] = [];

    for (let index = 0; index < found.length; index++) {
      const card = found[index]!;
      const key = `${card.pluginId}:${card.instanceId}`;
      const stored = states.get(key);
      const isAnswered = answered.has(key);
      let state = isAnswered ? 'answered' : stored?.state ?? 'pending';
      let reason = stored?.reason;
      if (state === 'pending') {
        // 关联事件自动失效：同标题的更新卡片取代旧卡；卡片引用的侧边便签已关闭。
        const newer = found.slice(index + 1).find(other => normalizeTitle(other.title) === normalizeTitle(card.title));
        if (newer) {
          state = 'auto_invalidated';
          reason = `已被第 ${newer.turnIndex} 轮的同名新卡片取代`;
        } else if (hasTaskClosedCheck) {
          const mentioned = [...new Set(`${card.title}\n${card.text}\n${JSON.stringify(card.spec)}`.match(/atask_[\w-]{6,}/g) ?? [])];
          const closed = mentioned.length > 0 && mentioned.every(id => isTaskClosed(id));
          if (closed) {
            state = 'auto_invalidated';
            reason = '关联的侧边便签已关闭';
          }
        }
      }
      // 仅当卡片首次发现或持久化字段实际变化时落库，消除只读 GET 路径上的无意义 SQLite 写放大。
      const needsPersist = !stored
        || stored.state !== state
        || (stored.reason ?? undefined) !== (reason ?? undefined)
        || stored.turnIndex !== card.turnIndex
        || (card.taskId && stored.taskId !== card.taskId)
        || (card.title && stored.title !== card.title)
        || (card.risk && stored.risk !== card.risk);
      if (needsPersist) {
        pendingUpserts.push({
          sessionId: trimmed,
          pluginId: card.pluginId,
          instanceId: card.instanceId,
          taskId: card.taskId,
          turnIndex: card.turnIndex,
          title: card.title,
          ...(card.risk ? { risk: card.risk } : {}),
          state: state as 'pending',
          ...(reason ? { reason } : {})
        });
      }
      if (state === 'auto_invalidated') {
        invalidated.push({ pluginId: card.pluginId, instanceId: card.instanceId, title: card.title, reason: reason ?? '' });
        continue;
      }
      if (state !== 'pending') continue;
      const distance = Math.max(0, currentTurn - card.turnIndex);
      const staleAfter = staleThreshold(card);
      const workstream = resolveCardWorkstream({ pluginId: card.pluginId, instanceId: card.instanceId, title: card.title, text: card.text });
      const { text: _text, ...rest } = card;
      const view: DecisionInboxCard = {
        ...rest,
        distance,
        staleAfter,
        ...(workstream ? { workstreamId: workstream.id, workstreamTitle: workstream.title } : {})
      };
      if (distance >= staleAfter) possiblyStale.push(view);
      else active.push(view);
    }
    if (pendingUpserts.length > 0) {
      this.deps.store.upsertInboxCardsBatch(pendingUpserts);
    }
    // 原生聚合看板管家待确认 Agentic 提案（无论是否开启主会话模式均可统一在「待拍板」审阅与放行）。
    const pendingStewardProposals = this.deps.listPendingStewardProposals?.() ?? [];
    for (const proposal of pendingStewardProposals) {
      active.push(projectStewardProposalCard(proposal, currentTurn));
    }
    const order = (a: DecisionInboxCard, b: DecisionInboxCard) => {
      const riskRank = (card: DecisionInboxCard) => (card.kind === 'confirm' ? (card.risk === 'high' ? 0 : 1) : 2);
      return riskRank(a) - riskRank(b) || b.turnIndex - a.turnIndex || b.createdAt.localeCompare(a.createdAt);
    };
    active.sort(order);
    possiblyStale.sort((a, b) => b.turnIndex - a.turnIndex);

    const { reviewItems, recentlyReviewed } = await this.collectReviewItems({
      currentSessionId: isGlobal ? undefined : trimmed,
      currentSessionTasks: isGlobal ? undefined : tasks,
      includeCrossSessionReviews
    });

    return {
      sessionId: isGlobal ? GLOBAL_DECISION_INBOX_SESSION_ID : trimmed,
      currentTurn,
      staleAfterTurns: DECISION_INBOX_STALE_AFTER_TURNS,
      active,
      possiblyStale,
      invalidated: invalidated.slice(-10),
      reviewItems,
      recentlyReviewed
    };
  }

  private async collectReviewItems(input: {
    currentSessionId?: string;
    currentSessionTasks?: TaskRecord[];
    includeCrossSessionReviews: boolean;
  }): Promise<{ reviewItems: InboxReviewItem[]; recentlyReviewed: InboxReviewItem[] }> {
    const registry = this.deps.outputPlugins.registry;
    const reviewStates = this.deps.store.listInboxReviewStates();
    const assistantTasks = this.deps.listAssistantTasks?.() ?? [];
    const assistantTaskBySession = new Map<string, AssistantTask>();
    for (const at of assistantTasks) {
      if (!at.sessionId) continue;
      const existing = assistantTaskBySession.get(at.sessionId);
      if (!existing || at.updatedAt > existing.updatedAt) {
        assistantTaskBySession.set(at.sessionId, at);
      }
    }
    const resolveSessionWorkstream = this.deps.createSessionWorkstreamResolver?.();

    const candidateSessions: ReviewSessionMetadata[] = [];
    const seenSessionIds = new Set<string>();

    if (input.includeCrossSessionReviews && this.deps.listReviewSessions) {
      const allSessions = await Promise.resolve(this.deps.listReviewSessions()).catch(() => [] as ReviewSessionMetadata[]);
      const eligible = allSessions
        .filter(session => isReviewCandidateSession(session))
        .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));
      for (const session of eligible) {
        if (candidateSessions.length >= MAX_REVIEW_SESSIONS_SCAN) break;
        seenSessionIds.add(session.id);
        candidateSessions.push(session);
      }
      if (input.currentSessionId && !seenSessionIds.has(input.currentSessionId)) {
        const matchedCurrent = allSessions.find(session => session.id === input.currentSessionId);
        if (!matchedCurrent || isReviewCandidateSession(matchedCurrent)) {
          seenSessionIds.add(input.currentSessionId);
          candidateSessions.push(matchedCurrent ?? {
            id: input.currentSessionId,
            updatedAt: new Date(0).toISOString()
          });
        }
      }
    } else if (input.currentSessionId) {
      let currentMeta: ReviewSessionMetadata | undefined;
      if (this.deps.listReviewSessions) {
        const allSessions = await Promise.resolve(this.deps.listReviewSessions()).catch(() => [] as ReviewSessionMetadata[]);
        currentMeta = allSessions.find(session => session.id === input.currentSessionId);
      }
      if (!currentMeta || isReviewCandidateSession(currentMeta)) {
        seenSessionIds.add(input.currentSessionId);
        candidateSessions.push(currentMeta ?? {
          id: input.currentSessionId,
          updatedAt: new Date(0).toISOString()
        });
      }
    }

    const nowMs = this.deps.now ? this.deps.now() : Date.now();
    const recentWindowAll: Array<{ item: InboxReviewItem; activeUnread: boolean }> = [];
    const explicitlyRestoredAll: InboxReviewItem[] = [];
    const reviewedAll: InboxReviewItem[] = [];

    for (const session of candidateSessions) {
      const sessionTasks = session.id === input.currentSessionId && input.currentSessionTasks
        ? input.currentSessionTasks
        : await this.deps.listTasks(session.id).catch(() => [] as TaskRecord[]);
      if (!sessionTasks.length) continue;

      let latestCompletedTaskId: string | undefined;
      for (let i = sessionTasks.length - 1; i >= 0; i--) {
        const t = sessionTasks[i]!;
        if (t.status === 'completed' && t.finalText?.trim()) {
          latestCompletedTaskId = t.id;
          break;
        }
      }

      // 自动已读 ②：找出该会话里最新一条人类用户发言索引；早于该索引的旧轮次视为用户已看过并继续推进。
      let latestUserTaskIndex = -1;
      for (let i = sessionTasks.length - 1; i >= 0; i--) {
        if (isUserFollowUpTask(sessionTasks[i]!)) {
          latestUserTaskIndex = i;
          break;
        }
      }

      const assistantTask = assistantTaskBySession.get(session.id);
      const sessionTitle = resolveReviewSessionTitle(session, session.id, assistantTask);
      const workstream = resolveSessionWorkstream?.(session.id, assistantTask?.id);

      let turn = 0;
      const sessionClassified: Array<{ item: InboxReviewItem; activeUnread: boolean; explicitlyRestored: boolean }> = [];
      for (let taskIndex = 0; taskIndex < sessionTasks.length; taskIndex++) {
        const task = sessionTasks[taskIndex]!;
        const origin = task.origin?.trim();
        if (origin && HIDDEN_ORIGINS.has(origin)) continue;
        if (!isMainSystemTurnOrigin(origin)) turn += 1;
        const classified = classifyReviewConclusion({
          task,
          registry,
          ...(assistantTask ? { assistantTask } : {}),
          isLatestCompletedTurn: task.id === latestCompletedTaskId
        });
        if (!classified) continue;

        const stored = reviewStates.get(`${session.id}:${task.id}`);
        // 自动已读 ①：点直达（历史遗留 opened 态或新 reviewed 态）均视为已读，不再滞留占数；
        // 仅当用户在「最近已忽略」中显式点「恢复」写回 pending 时，才作为显式恢复项保留展示。
        const isAlreadyRead = stored?.state === 'reviewed' || stored?.state === 'opened';
        const explicitlyRestored = stored?.state === 'pending';
        const state = isAlreadyRead ? 'reviewed' : 'pending';
        const createdAt = task.updatedAt ?? task.createdAt;
        const createdAtMs = Date.parse(createdAt);
        // 自动已读 ④：超过 72 小时的陈年结果自动过期沉淀。
        const isExpired = Number.isFinite(createdAtMs) && (nowMs - createdAtMs) > REVIEW_ITEM_MAX_AGE_MS;
        const supersededByUserFollowUp = latestUserTaskIndex > taskIndex;
        const item: InboxReviewItem = {
          sessionId: session.id,
          sessionTitle,
          ...(session.agentId ? { agentId: session.agentId } : {}),
          taskId: task.id,
          turnId: `turn-${task.id}`,
          turnIndex: Math.max(1, turn),
          title: classified.title,
          excerpt: classified.excerpt,
          signal: classified.signal,
          state,
          createdAt,
          ...(stored?.openedAt ? { openedAt: stored.openedAt } : {}),
          ...(stored?.reviewedAt ? { reviewedAt: stored.reviewedAt } : isAlreadyRead && stored?.openedAt ? { reviewedAt: stored.openedAt } : {}),
          ...(assistantTask ? {
            assistantTaskId: assistantTask.id,
            assistantTaskTitle: assistantTask.stageTitle?.trim() || assistantTask.title
          } : {}),
          ...(workstream ? { workstreamId: workstream.id, workstreamTitle: workstream.title } : {})
        };
        if (isAlreadyRead) {
          reviewedAll.push(item);
        }
        sessionClassified.push({
          item,
          activeUnread: !isAlreadyRead && !supersededByUserFollowUp && !isExpired,
          explicitlyRestored
        });
      }
      // 先按时间切出每个会话最近 N 条「全量结论窗口」（含已读、已过期与未读），再过滤已读项：
      // 避免超长会话点击「忽略 / 全部忽略」后不断把更早的历史轮次递补回列表。
      const windowStart = Math.max(0, sessionClassified.length - MAX_REVIEWS_PER_SESSION);
      for (let i = 0; i < sessionClassified.length; i++) {
        const entry = sessionClassified[i]!;
        if (i >= windowStart) {
          recentWindowAll.push({ item: entry.item, activeUnread: entry.activeUnread });
        }
        // 从「最近已忽略」手动恢复的轮次不受窗口/超期/后续轮次裁切，直到用户再次直达或忽略。
        if (entry.explicitlyRestored) {
          explicitlyRestoredAll.push(entry.item);
        }
      }
    }

    const compareByRecency = (a: InboxReviewItem, b: InboxReviewItem) =>
      b.createdAt.localeCompare(a.createdAt)
      || b.turnIndex - a.turnIndex
      || a.sessionId.localeCompare(b.sessionId)
      || a.taskId.localeCompare(b.taskId);

    // 全局上限同样先切「最近全量结论窗口」再过滤已读项，防止批量「全部忽略」后第 51+ 条旧结论立即顶出。
    recentWindowAll.sort((a, b) => compareByRecency(a.item, b.item));
    const pendingByKey = new Map<string, InboxReviewItem>();
    for (const entry of recentWindowAll.slice(0, MAX_PENDING_REVIEW_ITEMS)) {
      if (entry.activeUnread) {
        pendingByKey.set(`${entry.item.sessionId}:${entry.item.taskId}`, entry.item);
      }
    }
    for (const item of explicitlyRestoredAll) {
      const key = `${item.sessionId}:${item.taskId}`;
      if (!pendingByKey.has(key)) {
        pendingByKey.set(key, item);
      }
    }
    const reviewItems = [...pendingByKey.values()].sort(compareByRecency);

    reviewedAll.sort((a, b) => (b.reviewedAt ?? b.createdAt).localeCompare(a.reviewedAt ?? a.createdAt) || compareByRecency(a, b));

    return {
      reviewItems,
      recentlyReviewed: reviewedAll.slice(0, MAX_RECENTLY_REVIEWED_ITEMS)
    };
  }

  /** 记录点击「直达轮次」：看过即自动标为已读（reviewed），从新结果移除。 */
  markReviewOpened(sessionId: string, taskId: string): { opened: true; state: 'opened' | 'reviewed'; openedAt: string } {
    const sid = sessionId.trim();
    const tid = taskId.trim();
    if (!sid || !tid) {
      throw new RuntimeError('INVALID_INBOX_REVIEW_REF', 'sessionId 与 taskId 不能为空', 400);
    }
    const result = this.deps.store.markInboxReviewOpened(sid, tid);
    return { opened: true, state: result.state === 'reviewed' ? 'reviewed' : 'opened', openedAt: result.openedAt };
  }

  /** 显式标为「已查收」（单条或批量），严格 0 Token 持久化。 */
  markReviewsReviewed(items: ReadonlyArray<InboxReviewItemRef>): { reviewedCount: number } {
    const valid = items.filter(item => item.sessionId.trim() && item.taskId.trim());
    if (!valid.length) {
      throw new RuntimeError('INVALID_INBOX_REVIEW_REF', '请至少指定一条待查收项', 400);
    }
    return { reviewedCount: this.deps.store.markInboxReviewsReviewed(valid) };
  }

  /** 撤销已查收 / 从最近已查收恢复到待查看列表。 */
  restoreReviews(items: ReadonlyArray<InboxReviewItemRef>): { restoredCount: number } {
    const valid = items.filter(item => item.sessionId.trim() && item.taskId.trim());
    if (!valid.length) {
      throw new RuntimeError('INVALID_INBOX_REVIEW_REF', '请至少指定一条恢复项', 400);
    }
    return { restoredCount: this.deps.store.restoreInboxReviews(valid) };
  }

  /**
   * 手动跳过 / 标为过时：严格 0 Token、不触发任何 AI 轮次。
   * 询问卡走原生 skip（原对话流卡片同步显示「已跳过」）；管家提案卡同步驳回原提案以保证三端一致；
   * 其余卡片只从收件箱移出，原卡仍可就地作答。
   */
  async dismiss(sessionId: string, pluginId: string, instanceId: string, title?: string): Promise<{ dismissed: true }> {
    const canonicalId = normalizeOutputPluginId(pluginId);
    if (!canonicalId || !instanceId.trim()) {
      throw new RuntimeError('INVALID_DECISION_INBOX_DISMISS', 'pluginId 与 instanceId 不能为空', 400);
    }
    if (canonicalId === STEWARD_PROPOSAL_PLUGIN_ID) {
      await this.deps.dismissStewardProposal?.(instanceId.trim());
      return { dismissed: true };
    }
    if (!sessionId.trim() || sessionId.trim() === GLOBAL_DECISION_INBOX_SESSION_ID) {
      throw new RuntimeError('INVALID_DECISION_INBOX_DISMISS', 'sessionId、pluginId 与 instanceId 不能为空', 400);
    }
    if (canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      await this.deps.outputPlugins.submitInteraction({
        pluginId: canonicalId,
        sessionId,
        instanceId,
        source: 'web',
        skip: true,
        ...(title ? { title } : {})
      });
    }
    this.deps.store.setInboxState(sessionId.trim(), canonicalId, instanceId.trim(), 'skipped', 'user_skipped');
    return { dismissed: true };
  }

  async restore(sessionId: string, pluginId: string, instanceId: string) {
    const canonicalId = normalizeOutputPluginId(pluginId);
    if (canonicalId === STEWARD_PROPOSAL_PLUGIN_ID) {
      this.deps.restoreStewardProposal?.(instanceId.trim());
      return { restored: true };
    }
    if (canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      await this.deps.outputPlugins.revokeSubmittedInteraction(canonicalId, sessionId, instanceId).catch(() => false);
    }
    this.deps.store.setInboxState(sessionId.trim(), canonicalId, instanceId.trim(), 'pending');
    return { restored: true };
  }
}
