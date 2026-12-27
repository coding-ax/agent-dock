import { create } from 'zustand';
import type { WorkstreamMention } from '../multi-quote';

export type BoardView = 'workstreams' | 'lanes';
export type InboxSectionTab = 'decisions' | 'reviews';

export interface PendingTurnJump {
  sessionId: string;
  taskId?: string;
  turnId?: string;
  turnIndex?: number;
  cardInstanceId?: string;
  nonce: number;
}

const BOARD_VIEW_KEY = 'agentdock.board-view';

function readExplicitBoardView(): BoardView | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const raw = localStorage.getItem(BOARD_VIEW_KEY);
    return raw === 'lanes' || raw === 'workstreams' ? raw : undefined;
  } catch {
    return undefined;
  }
}

interface HubStore {
  /** 工作台顶部「事项总览 | 实时看板」当前视图；未开管家且无历史事项时默认落「实时看板」防空屏。 */
  boardView: BoardView;
  /** 用户是否曾手动切换并固定过视图（仅手动切换时持久化，不因自动落点锁定）。 */
  boardViewExplicit: boolean;
  setBoardView(view: BoardView): void;
  /** 仅在用户尚未显式选择视图时，根据管家启用态/事项数自动落点。 */
  applyAutoBoardView(view: BoardView): void;
  /** 事项总览「@追问」→ 主会话输入框插入事项胶囊（一次性消费）。 */
  pendingMention?: { mention: WorkstreamMention; nonce: number };
  requestMention(mention: WorkstreamMention): void;
  consumeMention(nonce: number): void;
  /** 事项总览「去拍板 / 去查看」→ 回到会话并打开收件箱（可指定 Tab 与焦点卡，一次性消费）。 */
  pendingInboxFocus?: { cardKey?: string; tab?: InboxSectionTab; nonce: number };
  requestInboxFocus(cardKey?: string, tab?: InboxSectionTab): void;
  consumeInboxFocus(nonce: number): void;
  /** 跨会话「直达产出轮次」一次性跳转请求：先切换目标会话，再由 SessionPane 消费定位高亮。 */
  pendingTurnJump?: PendingTurnJump;
  requestTurnJump(target: Omit<PendingTurnJump, 'nonce'>): void;
  consumeTurnJump(nonce: number): void;
  /** 从待拍板里的管家提案跳转查看管家实时 Trace（一次性消费）。 */
  pendingStewardOpen?: { nonce: number };
  requestStewardOpen(): void;
  consumeStewardOpen(nonce: number): void;
  /** 从便签卡片「所属事项」回链直达工作台事项总览并展开定位到该事项（一次性消费）。 */
  pendingWorkstreamFocus?: { workstreamId: string; nonce: number };
  requestWorkstreamFocus(workstreamId: string): void;
  consumeWorkstreamFocus(nonce: number): void;
}

let nonceSeed = 0;
const nextNonce = () => Date.now() * 1000 + (nonceSeed = (nonceSeed + 1) % 1000);

const initialExplicitView = readExplicitBoardView();

export const useHubStore = create<HubStore>(set => ({
  boardView: initialExplicitView ?? 'lanes',
  boardViewExplicit: Boolean(initialExplicitView),
  setBoardView: view => {
    try { localStorage.setItem(BOARD_VIEW_KEY, view); } catch { /* ignore */ }
    set({ boardView: view, boardViewExplicit: true });
  },
  applyAutoBoardView: view => set(state => (
    state.boardViewExplicit || state.boardView === view ? state : { boardView: view }
  )),
  requestMention: mention => set({ pendingMention: { mention, nonce: nextNonce() } }),
  consumeMention: nonce => set(state => (state.pendingMention?.nonce === nonce ? { pendingMention: undefined } : state)),
  requestInboxFocus: (cardKey, tab) => set({
    pendingInboxFocus: {
      ...(cardKey ? { cardKey } : {}),
      ...(tab ? { tab } : {}),
      nonce: nextNonce()
    }
  }),
  consumeInboxFocus: nonce => set(state => (state.pendingInboxFocus?.nonce === nonce ? { pendingInboxFocus: undefined } : state)),
  requestTurnJump: target => set({ pendingTurnJump: { ...target, nonce: nextNonce() } }),
  consumeTurnJump: nonce => set(state => (state.pendingTurnJump?.nonce === nonce ? { pendingTurnJump: undefined } : state)),
  requestStewardOpen: () => set({ pendingStewardOpen: { nonce: nextNonce() } }),
  consumeStewardOpen: nonce => set(state => (state.pendingStewardOpen?.nonce === nonce ? { pendingStewardOpen: undefined } : state)),
  requestWorkstreamFocus: workstreamId => set({ pendingWorkstreamFocus: { workstreamId, nonce: nextNonce() } }),
  consumeWorkstreamFocus: nonce => set(state => (state.pendingWorkstreamFocus?.nonce === nonce ? { pendingWorkstreamFocus: undefined } : state))
}));
