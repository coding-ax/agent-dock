import type {
  WorkstreamBall,
  WorkstreamDeliverable,
  WorkstreamStatus,
  WorkstreamTaskView,
  WorkstreamView
} from '@agent-dock/agent-dock-shared';
import type { BoardView } from './hub-store';
import { groupOf, unmergedOf } from './workstream-model';

/** 便签卡片上展示的「所属事项」轻量摘要（用于便签 ↔ 事项双向回链）。 */
export interface LinkedWorkstreamSummary {
  id: string;
  title: string;
  status: WorkstreamStatus;
  ball: WorkstreamBall;
}

/**
 * 工作台（⌘⇧B）智能默认落点解析：
 * - 若用户已手动切换并记住了视图，优先尊重用户显式选择；
 * - 否则若看板管家已开启或已有历史事项快照，默认落入「事项总览」；
 * - 否则（新用户 / 管家默认关闭且 0 事项），默认落入「实时看板」（0 Token，零空屏）。
 */
export function resolveWorkspaceDefaultView(input: {
  explicitView?: BoardView;
  stewardEnabled?: boolean;
  workstreamCount?: number;
}): BoardView {
  if (input.explicitView) return input.explicitView;
  if (input.stewardEnabled || (input.workstreamCount ?? 0) > 0) return 'workstreams';
  return 'lanes';
}

/**
 * 为任意便签（assistant_task.id）建立到「所属事项」的反向索引：
 * - 若同一便签同时出现在多个事项中，优先展示进行中（open）且最近活跃的事项。
 */
export function buildTaskWorkstreamIndex(
  workstreams: readonly WorkstreamView[] | undefined
): ReadonlyMap<string, LinkedWorkstreamSummary> {
  const index = new Map<string, { summary: LinkedWorkstreamSummary; open: boolean; activity: string }>();
  if (!workstreams?.length) return new Map();

  for (const ws of workstreams) {
    if (ws.status === 'dismissed') continue;
    const open = ws.status === 'open';
    const activity = ws.lastActivityAt || ws.updatedAt;
    const summary: LinkedWorkstreamSummary = {
      id: ws.id,
      title: ws.title,
      status: ws.status,
      ball: ws.ball
    };
    for (const task of ws.tasks) {
      const prev = index.get(task.id);
      if (
        !prev
        || (open && !prev.open)
        || (open === prev.open && activity.localeCompare(prev.activity) > 0)
      ) {
        index.set(task.id, { summary, open, activity });
      }
    }
  }

  const result = new Map<string, LinkedWorkstreamSummary>();
  for (const [taskId, entry] of index.entries()) {
    result.set(taskId, entry.summary);
  }
  return result;
}

/** 提取某事项下仍处于未关闭状态的关联便签（用于完结时提示是否一并标记已验收）。 */
export function openLinkedTasksOf(ws: Pick<WorkstreamView, 'tasks'>): WorkstreamTaskView[] {
  return ws.tasks.filter(task => task.state !== 'closed');
}

/** 统一桌面端与移动端「完结事项」前的防误关护栏判断：未合入分支或存在未关闭关联便签时均展开轻量内联确认。 */
export function resolveWorkstreamCloseGuard(ws: Pick<WorkstreamView, 'deliverables' | 'tasks'>): {
  unmerged: WorkstreamDeliverable | undefined;
  openTasks: WorkstreamTaskView[];
  needsPrompt: boolean;
} {
  const unmerged = unmergedOf(ws);
  const openTasks = openLinkedTasksOf(ws);
  return {
    unmerged,
    openTasks,
    needsPrompt: Boolean(unmerged) || openTasks.length > 0
  };
}

/** 便签回链胶囊上的所属事项状态文案（双语、简短直观）。 */
export function linkedWorkstreamStatusLabel(
  ws: Pick<LinkedWorkstreamSummary, 'status' | 'ball'>,
  L: (zh: string, en: string) => string
): string {
  const group = groupOf(ws);
  if (group === 'mine') return L('轮到你', 'Your turn');
  if (group === 'ready') return L('可收尾', 'Ready to close');
  if (group === 'done') return L('已完结', 'Done');
  return L('AI 推进中', 'AI working');
}
