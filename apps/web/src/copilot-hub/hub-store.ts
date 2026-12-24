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

function readBoardView(): BoardView {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(BOARD_VIEW_KEY) === 'lanes' ? 'lanes' : 'workstreams';
  } catch {
    return 'workstreams';
  }
}

interface HubStore {
  /** 看板区顶部「事项 | 执行看板」切换，默认面向主会话用户的事项总览。 */
  boardView: BoardView;
  setBoardView(view: BoardView): void;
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
}

let nonceSeed = 0;
const nextNonce = () => Date.now() * 1000 + (nonceSeed = (nonceSeed + 1) % 1000);

export const useHubStore = create<HubStore>(set => ({
  boardView: readBoardView(),
  setBoardView: view => {
    try { localStorage.setItem(BOARD_VIEW_KEY, view); } catch { /* ignore */ }
    set({ boardView: view });
  },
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
  consumeStewardOpen: nonce => set(state => (state.pendingStewardOpen?.nonce === nonce ? { pendingStewardOpen: undefined } : state))
}));
