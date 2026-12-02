import { create } from 'zustand';
import { bi } from './i18n';
import type { RouteMode } from './session-url';
import type { OptimisticMessage } from './timeline';

export type PaneKind = 'primary' | 'secondary';

/**
 * 右栏面板的标签类型。
 *
 * 终端与文件都**不是**会话——但服务端把它们划成了会话的子资源
 * （终端 WS 路径是 /api/sessions/:id/terminal、pty 的 cwd 取自会话；fs 路由同样挂在
 * /api/sessions/:id/fs 下并用会话 cwd 做 realpath 收敛，见 fs-paths.ts）。
 * 所以这两种标签靠 anchorSessionId 锚定一个会话，自己不持有会话。
 */
export type PaneTabKind = 'session' | 'terminal' | 'side-chat' | 'files' | 'raw';

export interface PaneTab {
  /** 标签自身身份，与 sessionId 解耦——同一个会话可以同时开「会话」和「终端」两个标签。 */
  id: string;
  kind: PaneTabKind;
  /** 这个标签所属的主会话；切换主会话时只显示该会话自己的标签。 */
  ownerSessionId?: string;
  /** session / side-chat 的会话 id。 */
  sessionId?: string;
  /** terminal / files 锚定的会话 id（服务端按会话划授权面，见上）。 */
  anchorSessionId?: string;
  /** 标签上显示的名字。 */
  title?: string;
  /** Markdown link target for a file preview tab. */
  filePath?: string;
  /** 目标高亮起始行（1-based）。 */
  fileLine?: number;
  /** 目标高亮结束行（1-based，可选）。 */
  fileEndLine?: number;
  /** 每次点击文件链接递增，用于触发复用 Tab 内的重新选中与滚屏定位。 */
  filePreviewNonce?: number;
  /** 每次显式请求接管或聚焦实时 Agent PTY 时递增，驱动 TerminalPanel 切到 Agent PTY 并聚焦 xterm。 */
  terminalFocusNonce?: number;
}

export type TerminalTargetMode = 'agent' | 'shell';

interface PaneView {
  paneOpen: boolean;
  activeTabId?: string;
}

const paneKey = (id?: string) => id ?? '';
const emptyPane: PaneView = { paneOpen: false };

type Store = {
  /** 主区当前路由语义：root(`/`) / main(`/main`) / home(`/new`) / session(`/sessions/:id`)。 */
  routeMode: RouteMode;
  primarySessionId?: string;
  /** 所有会话的右栏标签，保留挂载以维持终端连接。 */
  tabs: PaneTab[];
  paneViews: Record<string, PaneView>;
  /** 副屏显示状态与标签生命周期分离：隐藏时保留终端等已挂载内容。 */
  paneOpen: boolean;
  activeTabId?: string;
  /** 一次性会话草稿：打开新标签前写入，SessionPane 挂载时取出并聚焦。 */
  sessionDrafts: Record<string, string>;
  /** 跨页交接的首条乐观消息：DraftComposer 提交后写入，SessionPane 首帧直接渲染避免切换空白。 */
  pendingSessionMessages: Record<string, OptimisticMessage[]>;
  /** 各会话终端面板当前所处的连接模式（Agent PTY / Shell），供阻塞卡片动态切换按钮状态。 */
  terminalModes: Record<string, TerminalTargetMode>;
  setSession(id?: string): void;
  /** 进入/绑定固定主会话主路由 `/main`；传入 resolvedId 指向当前活跃主会话（未加载或未认领时可为 undefined）。 */
  setMainSession(resolvedId?: string): void;
  /** 将当前已打开的会话视图原地提升为固定主路由 `/main`，保留右栏标签与开关状态。 */
  promoteCurrentToMain(): void;
  /** 进入显式新建对话页 `/new`（刷新不回跳主路由）。 */
  setHome(): void;
  /** 回到根路由 `/`。 */
  setRoot(): void;
  setSessionDraft(sessionId: string, text: string): void;
  clearSessionDraft(sessionId: string): void;
  addPendingSessionMessage(sessionId: string, message: OptimisticMessage): void;
  clearPendingSessionMessages(sessionId: string): void;
  setTerminalMode(sessionId: string, mode: TerminalTargetMode): void;
  /** 开一个标签并激活它。同 id 已存在时只激活，不重复开。 */
  openTab(tab: PaneTab, ownerSessionId?: string): void;
  /** 打开或聚焦实时终端标签：递增 terminalFocusNonce 驱动 TerminalPanel 切回 Agent PTY 并聚焦 xterm。 */
  openLiveTerminal(sessionId: string, ownerSessionId?: string): void;
  /** 复用右栏单个文件预览标签打开指定文件与可选行号，避免连续点击导致标签爆炸。 */
  openFilePreview(input: { sessionId: string; filePath: string; startLine?: number; endLine?: number; title?: string }): void;
  closeTab(id: string): void;
  activateTab(id: string): void;
  /**
   * 回填会话类标签的标题。会话标签的标题应该来自会话本身，但 URL 还原时会话数据还没到，
   * 只能先拿会话 id 兜底；数据到位后由调用方回填。
   * 注意是原地替换数组里的对象：调用方按 `tabs.filter` 派生视图，换新对象会破坏对象同一性。
   */
  renameTab(id: string, title: string): void;
  closeAllTabs(): void;
  togglePane(): void;
  /** 地址栏导航只覆盖目标会话的显示状态，不清空其他会话的标签。 */
  restoreFromUrl(id?: string, tab?: PaneTab, mode?: RouteMode): void;
};

export const useDockStore = create<Store>(set => ({
  routeMode: 'root',
  primarySessionId: undefined,
  tabs: [],
  paneViews: {},
  paneOpen: false,
  activeTabId: undefined,
  sessionDrafts: {},
  pendingSessionMessages: {},
  terminalModes: {},
  setSession: id => set(state => {
    const view = state.paneViews[paneKey(id)] ?? emptyPane;
    return { routeMode: id ? 'session' : 'root', primarySessionId: id, paneOpen: view.paneOpen, activeTabId: view.activeTabId };
  }),
  setMainSession: resolvedId => set(state => {
    const view = resolvedId ? (state.paneViews[paneKey(resolvedId)] ?? emptyPane) : emptyPane;
    return { routeMode: 'main', primarySessionId: resolvedId, paneOpen: view.paneOpen, activeTabId: view.activeTabId };
  }),
  promoteCurrentToMain: () => set({ routeMode: 'main' }),
  setHome: () => set({ routeMode: 'home', primarySessionId: undefined, paneOpen: false, activeTabId: undefined }),
  setRoot: () => set({ routeMode: 'root', primarySessionId: undefined, paneOpen: false, activeTabId: undefined }),
  setSessionDraft: (sessionId, text) => set(state => ({ sessionDrafts: { ...state.sessionDrafts, [sessionId]: text } })),
  clearSessionDraft: sessionId => set(state => {
    if (!(sessionId in state.sessionDrafts)) return {};
    const sessionDrafts = { ...state.sessionDrafts };
    delete sessionDrafts[sessionId];
    return { sessionDrafts };
  }),
  addPendingSessionMessage: (sessionId, message) => set(state => {
    const existing = state.pendingSessionMessages[sessionId] ?? [];
    if (existing.some(item => item.id === message.id || (message.taskId && item.taskId === message.taskId))) {
      return {};
    }
    return {
      pendingSessionMessages: {
        ...state.pendingSessionMessages,
        [sessionId]: [...existing, message]
      }
    };
  }),
  clearPendingSessionMessages: sessionId => set(state => {
    if (!(sessionId in state.pendingSessionMessages)) return {};
    const pendingSessionMessages = { ...state.pendingSessionMessages };
    delete pendingSessionMessages[sessionId];
    return { pendingSessionMessages };
  }),
  setTerminalMode: (sessionId, mode) => set(state => {
    if (state.terminalModes[sessionId] === mode) return {};
    return { terminalModes: { ...state.terminalModes, [sessionId]: mode } };
  }),
  openTab: (tab, ownerSessionId) => set(state => {
    const owner = ownerSessionId ?? tab.ownerSessionId ?? state.primarySessionId;
    const key = paneKey(owner);
    const ownedTab = { ...tab, ownerSessionId: owner };
    const tabs = state.tabs.some(item => item.id === tab.id) ? state.tabs : [...state.tabs, ownedTab];
    const view: PaneView = { paneOpen: true, activeTabId: tab.id };
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  openLiveTerminal: (sessionId, ownerSessionId) => set(state => {
    const owner = ownerSessionId ?? state.primarySessionId ?? sessionId;
    const key = paneKey(owner);
    const tabId = `terminal:${owner}`;
    const existingIndex = state.tabs.findIndex(item => item.id === tabId);
    let tabs: PaneTab[];
    if (existingIndex >= 0) {
      const existing = state.tabs[existingIndex]!;
      tabs = [...state.tabs];
      tabs[existingIndex] = {
        ...existing,
        ownerSessionId: owner,
        anchorSessionId: sessionId,
        terminalFocusNonce: (existing.terminalFocusNonce ?? 0) + 1
      };
    } else {
      tabs = [...state.tabs, {
        id: tabId,
        kind: 'terminal',
        ownerSessionId: owner,
        anchorSessionId: sessionId,
        title: bi('终端', 'Terminal'),
        terminalFocusNonce: 1
      }];
    }
    const view: PaneView = { paneOpen: true, activeTabId: tabId };
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  openFilePreview: input => set(state => {
    const owner = state.primarySessionId ?? input.sessionId;
    const key = paneKey(owner);
    const tabId = `files:${owner}`;
    const normalizedPath = input.filePath.replace(/\/+$/, '');
    const title = input.title ?? (normalizedPath.split('/').at(-1) || (input.filePath.startsWith('/') ? '/' : bi("文件", "Files")));
    const existingIndex = state.tabs.findIndex(item => item.id === tabId);
    let tabs: PaneTab[];
    if (existingIndex >= 0) {
      const existing = state.tabs[existingIndex]!;
      tabs = [...state.tabs];
      tabs[existingIndex] = {
        ...existing,
        ownerSessionId: owner,
        anchorSessionId: input.sessionId,
        filePath: input.filePath,
        fileLine: input.startLine,
        fileEndLine: input.endLine,
        filePreviewNonce: (existing.filePreviewNonce ?? 0) + 1,
        title
      };
    } else {
      tabs = [...state.tabs, {
        id: tabId,
        kind: 'files',
        ownerSessionId: owner,
        anchorSessionId: input.sessionId,
        filePath: input.filePath,
        fileLine: input.startLine,
        fileEndLine: input.endLine,
        filePreviewNonce: 1,
        title
      }];
    }
    const view: PaneView = { paneOpen: true, activeTabId: tabId };
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  closeTab: id => set(state => {
    const tab = state.tabs.find(item => item.id === id);
    if (!tab) return {};
    const owner = tab.ownerSessionId;
    const ownedTabs = state.tabs.filter(item => item.ownerSessionId === owner);
    const index = ownedTabs.findIndex(item => item.id === id);
    const siblings = ownedTabs.filter(item => item.id !== id);
    const tabs = state.tabs.filter(item => item.id !== id);
    const previous = state.paneViews[paneKey(owner)] ?? emptyPane;
    // 关掉活跃标签后接上相邻的一个（优先右边，没有就左边），否则右栏会空着但标签还在。
    const view = { ...previous, activeTabId: previous.activeTabId === id ? (siblings[index] ?? siblings[index - 1])?.id : previous.activeTabId };
    return { tabs, paneViews: { ...state.paneViews, [paneKey(owner)]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  activateTab: id => set(state => {
    if (!state.tabs.some(tab => tab.id === id && tab.ownerSessionId === state.primarySessionId)) return {};
    const view = { ...(state.paneViews[paneKey(state.primarySessionId)] ?? emptyPane), activeTabId: id };
    return { activeTabId: id, paneViews: { ...state.paneViews, [paneKey(state.primarySessionId)]: view } };
  }),
  renameTab: (id, title) => set(state => {
    const index = state.tabs.findIndex(tab => tab.id === id);
    // 同值直接返回空 patch：调用方的 effect 依赖 tabs，无谓的新数组会来回触发。
    if (index < 0 || state.tabs[index]!.title === title) return {};
    const tabs = [...state.tabs];
    tabs[index] = { ...tabs[index]!, title };
    return { tabs };
  }),
  closeAllTabs: () => set(state => {
    const view = emptyPane;
    return { tabs: state.tabs.filter(tab => tab.ownerSessionId !== state.primarySessionId), ...view, activeTabId: undefined, paneViews: { ...state.paneViews, [paneKey(state.primarySessionId)]: view } };
  }),
  togglePane: () => set(state => {
    const view = { ...(state.paneViews[paneKey(state.primarySessionId)] ?? emptyPane), paneOpen: !state.paneOpen };
    return { paneOpen: view.paneOpen, paneViews: { ...state.paneViews, [paneKey(state.primarySessionId)]: view } };
  }),
  restoreFromUrl: (id, tab, mode) => set(state => {
    const routeMode: RouteMode = mode ?? (id ? 'session' : 'root');
    if (!id) {
      return { routeMode, primarySessionId: undefined, paneOpen: false, activeTabId: undefined };
    }
    const key = paneKey(id);
    const tabs = tab && !state.tabs.some(item => item.id === tab.id) ? [...state.tabs, { ...tab, ownerSessionId: id }] : state.tabs;
    const view: PaneView = { paneOpen: Boolean(tab), activeTabId: tab?.id ?? state.paneViews[key]?.activeTabId };
    return { routeMode, primarySessionId: id, tabs, paneViews: { ...state.paneViews, [key]: view }, paneOpen: view.paneOpen, activeTabId: view.activeTabId };
  })
}));
