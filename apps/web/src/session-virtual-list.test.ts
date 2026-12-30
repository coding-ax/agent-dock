import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from './api';
import { groupSessions, groupSessionsByTime } from './session-groups';
import {
  buildVirtualLayout,
  computeScrollToIndexOffset,
  computeVirtualWindow,
  findAdjacentFocusableIndex
} from './virtual-list-engine';
import {
  buildDesktopFlatSessionRows,
  buildDesktopProjectRows,
  buildDesktopRegularRows,
  buildMobileProjectRows,
  buildMobileSearchRows,
  buildMobileTimeRows,
  DESKTOP_AGENT_HEADER_HEIGHT,
  DESKTOP_SESSION_ROW_HEIGHT,
  DESKTOP_TIME_GROUP_HEADER_GAP_HEIGHT,
  DESKTOP_TIME_GROUP_HEADER_HEIGHT,
  DESKTOP_WORKSPACE_EMPTY_HEIGHT,
  DESKTOP_WORKSPACE_HEADER_HEIGHT,
  MOBILE_FOOTER_HINT_HEIGHT,
  MOBILE_KITTEN_CARD_HEIGHT,
  MOBILE_SEARCH_ROW_HEIGHT,
  MOBILE_SECTION_HEADER_HEIGHT,
  MOBILE_SESSION_ROW_HEIGHT,
  MOBILE_TIME_GROUP_HEADER_HEIGHT
} from './session-virtual-rows';
import {
  clampSidebarPinnedHeight,
  clampSidebarSplitRatio,
  computePinnedHeightFromPointer,
  computePinnedPaneLayout,
  computeReservedLowerHeightPx,
  computeSidebarTimeViewPaneLayout,
  computeSplitRatioFromPointer,
  DEFAULT_SIDEBAR_TIME_SPLIT_RATIO,
  DESKTOP_PINNED_CHROME_PX,
  DESKTOP_PINNED_KEYBOARD_STEP_ROWS,
  DESKTOP_PINNED_MAX_VISIBLE_ROWS,
  DESKTOP_PINNED_MIN_VISIBLE_ROWS,
  DESKTOP_PINNED_RESERVED_LOWER_MIN_PX,
  getSidebarFocusToggleMeta,
  MAX_SIDEBAR_TIME_SPLIT_RATIO,
  MIN_SIDEBAR_TIME_SPLIT_RATIO,
  nudgeSidebarPinnedHeight,
  nudgeSidebarSplitRatio,
  parseSidebarPinnedHeight,
  readSidebarPinnedHeight,
  resolveMobileTimeSectionTab,
  resolveSidebarPinnedResizeKeyAction,
  SIDEBAR_PINNED_HEIGHT_KEY,
  toggleSidebarFocusSection,
  writeSidebarPinnedHeight,
  type SidebarStorageLike
} from './sidebar-split-layout';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { bindSidebarPinnedResizeListeners, SidebarPinnedResizer } from './SidebarPinnedResizer';
import { computeSessionHoverCardPosition } from './SidebarSessionHoverOverlay';
import { VirtualScrollArea } from './VirtualScrollArea';

const sourceDir = dirname(fileURLToPath(import.meta.url));

function makeSession(index: number, over: Partial<Session> = {}): Session {
  const iso = new Date(Date.UTC(2026, 11, 22, 8, 0, 0) - index * 60_000).toISOString();
  return {
    id: `ses_${index}`,
    agentId: index % 2 === 0 ? 'codex' : 'claude',
    state: 'idle',
    cwd: `/workspace/repo-${index % 4}`,
    runId: `run_${index}`,
    title: `会话 ${index}`,
    createdAt: iso,
    updatedAt: iso,
    lastMessageAt: iso,
    ...over
  };
}

describe('Issue #151: Variable-height virtual list engine', () => {
  it('handles empty and small lists without out-of-bounds indices', () => {
    const emptyLayout = buildVirtualLayout([]);
    expect(emptyLayout.totalHeight).toBe(0);
    expect(computeVirtualWindow({ layout: emptyLayout, scrollTop: 100, viewportHeight: 400 })).toEqual({
      startIndex: 0,
      endIndex: 0,
      mountedIndices: [],
      totalHeight: 0,
      clampedScrollTop: 0
    });

    const single = buildVirtualLayout([{ key: 'a', height: 34 }]);
    const win = computeVirtualWindow({ layout: single, scrollTop: 0, viewportHeight: 300, overscan: 4 });
    expect(win.mountedIndices).toEqual([0]);
    expect(win.totalHeight).toBe(34);
  });

  it('mounts only a tight viewport window + overscan for 700 variable-height rows and tracks mid/bottom scroll cleanly', () => {
    const items = Array.from({ length: 700 }, (_, i) => ({
      key: `row_${i}`,
      height: i % 25 === 0 ? 24 : 34
    }));
    const layout = buildVirtualLayout(items);
    expect(layout.count).toBe(700);
    expect(layout.offsets[700]).toBe(layout.totalHeight);

    const topWin = computeVirtualWindow({ layout, scrollTop: 0, viewportHeight: 340, overscan: 5 });
    expect(topWin.startIndex).toBe(0);
    expect(topWin.mountedIndices.length).toBeLessThanOrEqual(20);
    expect(topWin.mountedIndices.length).toBeGreaterThanOrEqual(10);

    const midScroll = Math.floor(layout.totalHeight / 2);
    const midWin = computeVirtualWindow({ layout, scrollTop: midScroll, viewportHeight: 340, overscan: 5 });
    expect(midWin.startIndex).toBeGreaterThan(300);
    expect(midWin.endIndex).toBeLessThan(400);
    expect(midWin.mountedIndices.length).toBeLessThanOrEqual(24);

    const bottomWin = computeVirtualWindow({
      layout,
      scrollTop: layout.totalHeight + 9999,
      viewportHeight: 340,
      overscan: 5
    });
    expect(bottomWin.endIndex).toBe(700);
    expect(bottomWin.mountedIndices.at(-1)).toBe(699);
    expect(bottomWin.clampedScrollTop).toBe(layout.totalHeight - 340);
  });

  it('clamps overscrolled offsets safely when filtered/collapsed lists shrink', () => {
    const shrunk = buildVirtualLayout([
      { key: 'a', height: 34 },
      { key: 'b', height: 34 },
      { key: 'c', height: 34 }
    ]);
    const win = computeVirtualWindow({ layout: shrunk, scrollTop: 9_000, viewportHeight: 400, overscan: 4 });
    expect(win.clampedScrollTop).toBe(0);
    expect(win.mountedIndices).toEqual([0, 1, 2]);
  });

  it('retains off-screen extraIndices (dragged / renaming rows) in sorted deduplicated order', () => {
    const layout = buildVirtualLayout(Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, height: 34 })));
    const win = computeVirtualWindow({
      layout,
      scrollTop: 3400, // around index 100
      viewportHeight: 340,
      overscan: 3,
      extraIndices: [180, 2, 102, 2, -1, 999]
    });
    expect(win.mountedIndices[0]).toBe(2);
    expect(win.mountedIndices.at(-1)).toBe(180);
    expect(new Set(win.mountedIndices).size).toBe(win.mountedIndices.length);
  });

  it('computes exact scrollToIndex offsets for auto / start / center without jitter when already visible', () => {
    const layout = buildVirtualLayout(Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, height: 34 })));
    // Already visible item -> returns null (zero scroll jump)
    expect(computeScrollToIndexOffset({ layout, index: 5, scrollTop: 0, viewportHeight: 340, align: 'auto' })).toBeNull();
    // Below viewport -> scrolls down just enough + padding
    const down = computeScrollToIndexOffset({ layout, index: 50, scrollTop: 0, viewportHeight: 340, align: 'auto', padding: 4 });
    expect(down).toBe(51 * 34 - 340 + 4);
    // Above viewport -> scrolls up to itemTop - padding
    const up = computeScrollToIndexOffset({ layout, index: 10, scrollTop: 1000, viewportHeight: 340, align: 'auto', padding: 4 });
    expect(up).toBe(10 * 34 - 4);
    // Center align
    const centered = computeScrollToIndexOffset({ layout, index: 50, scrollTop: 0, viewportHeight: 340, align: 'center' });
    expect(centered).toBe(Math.round(50 * 34 - (340 - 34) / 2));
  });

  it('skips non-focusable headers during keyboard ArrowUp / ArrowDown / Home / End navigation', () => {
    const items = [
      { kind: 'header' },
      { kind: 'row', id: 1 },
      { kind: 'row', id: 2 },
      { kind: 'header' },
      { kind: 'row', id: 3 }
    ] as const;
    const focusable = (item: (typeof items)[number]) => item.kind === 'row';
    expect(findAdjacentFocusableIndex(items, 1, 'next', focusable)).toBe(2);
    expect(findAdjacentFocusableIndex(items, 2, 'next', focusable)).toBe(4);
    expect(findAdjacentFocusableIndex(items, 4, 'prev', focusable)).toBe(2);
    expect(findAdjacentFocusableIndex(items, 4, 'first', focusable)).toBe(1);
    expect(findAdjacentFocusableIndex(items, 1, 'last', focusable)).toBe(4);
    expect(findAdjacentFocusableIndex(items, 1, 'prev', focusable)).toBe(-1);
  });
});

describe('Issue #151: Flat virtual row models (Desktop & Mobile)', () => {
  it('flattens Desktop regular time groups with exact first vs subsequent header heights', () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const today = makeSession(1, { lastMessageAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z' });
    const yesterday = makeSession(2, { lastMessageAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:00.000Z' });
    const groups = groupSessionsByTime([today, yesterday], now, 'zh-CN');
    const rows = buildDesktopRegularRows(groups);

    expect(rows.map(r => [r.kind, r.height])).toEqual([
      ['time-header', DESKTOP_TIME_GROUP_HEADER_HEIGHT],
      ['session', DESKTOP_SESSION_ROW_HEIGHT],
      ['time-header', DESKTOP_TIME_GROUP_HEADER_GAP_HEIGHT],
      ['session', DESKTOP_SESSION_ROW_HEIGHT]
    ]);
  });

  it('omits collapsed workspace/agent children in Desktop Project View flat rows and preserves side-chats', () => {
    const parent = makeSession(1, { cwd: '/repo/a', agentId: 'codex' });
    const child = makeSession(2, { cwd: '/repo/a', agentId: 'claude', source: 'side-chat', sourceId: parent.id });
    const other = makeSession(3, { cwd: '/repo/b', agentId: 'codex' });
    const groups = [
      ...groupSessions([parent, child, other]),
      { cwd: '/repo/empty', label: 'empty', latest: '2026-12-20T00:00:00.000Z', agents: [] }
    ];

    const expanded = buildDesktopProjectRows({
      workspaces: groups,
      collapsedWorkspaces: new Set(),
      collapsedAgentGroups: new Set(),
      isBusy: () => false
    });
    expect(expanded.map(r => [r.kind, r.height])).toEqual([
      ['workspace-header', DESKTOP_WORKSPACE_HEADER_HEIGHT],
      ['agent-header', DESKTOP_AGENT_HEADER_HEIGHT],
      ['project-session', DESKTOP_SESSION_ROW_HEIGHT],
      ['project-session', DESKTOP_SESSION_ROW_HEIGHT],
      ['workspace-header', DESKTOP_WORKSPACE_HEADER_HEIGHT],
      ['agent-header', DESKTOP_AGENT_HEADER_HEIGHT],
      ['project-session', DESKTOP_SESSION_ROW_HEIGHT],
      ['workspace-header', DESKTOP_WORKSPACE_HEADER_HEIGHT],
      ['workspace-empty', DESKTOP_WORKSPACE_EMPTY_HEIGHT]
    ]);

    // Collapsing /repo/a drops its agent header, parent, and side-chat completely (0 mounted children)
    const collapsed = buildDesktopProjectRows({
      workspaces: groups,
      collapsedWorkspaces: new Set(['/repo/a']),
      collapsedAgentGroups: new Set(['/repo/b\0codex']),
      isBusy: () => false
    });
    expect(collapsed.map(r => r.kind)).toEqual([
      'workspace-header',
      'workspace-header',
      'agent-header',
      'workspace-header',
      'workspace-empty'
    ]);
  });

  it('builds section-scoped Mobile Time, Project, and Search virtual rows cleanly', () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const pinned = [makeSession(0, { pinnedAt: '2026-12-22T11:00:00.000Z' })];
    const regular = [makeSession(1, { lastMessageAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z' })];
    const mainTasks = [makeSession(2)];
    const machine = [makeSession(3)];
    const regularGroups = groupSessionsByTime(regular, now, 'zh-CN');

    const regRows = buildMobileTimeRows({
      activeTab: 'regular',
      pinned,
      regularGroups,
      mainTasks,
      machine,
      hasAnyOrdinarySession: true
    });
    expect(regRows.map(r => [r.kind, r.height])).toEqual([
      ['kitten-card', MOBILE_KITTEN_CARD_HEIGHT],
      ['pinned-header', MOBILE_SECTION_HEADER_HEIGHT],
      ['session', MOBILE_SESSION_ROW_HEIGHT],
      ['time-header', MOBILE_TIME_GROUP_HEADER_HEIGHT],
      ['session', MOBILE_SESSION_ROW_HEIGHT],
      ['footer-hint', MOBILE_FOOTER_HINT_HEIGHT]
    ]);

    const taskRows = buildMobileTimeRows({
      activeTab: 'mainTasks',
      pinned,
      regularGroups,
      mainTasks,
      machine,
      hasAnyOrdinarySession: true
    });
    expect(taskRows.map(r => r.kind)).toEqual(['kitten-card', 'session', 'footer-hint']);
    expect(taskRows[1]?.kind === 'session' ? taskRows[1].inMainTasksSection : false).toBe(true);

    const projectRows = buildMobileProjectRows({
      projectGroups: groupSessions([...pinned, ...regular]),
      hasAnyOrdinarySession: true
    });
    expect(projectRows[0]?.kind).toBe('kitten-card');
    expect(projectRows.some(r => r.kind === 'workspace-header')).toBe(true);

    const searchRows = buildMobileSearchRows([{ session: regular[0]!, agentName: 'Codex' }]);
    expect(searchRows).toHaveLength(1);
    expect(searchRows[0]?.height).toBe(MOBILE_SEARCH_ROW_HEIGHT);
  });

  it('isolates Desktop and Mobile project virtual rows by composite (nodeId, cwd) key', () => {
    const localSession = makeSession(10, { cwd: '/shared/repo', agentId: 'codex' });
    const remoteSession = makeSession(11, {
      cwd: '/shared/repo',
      agentId: 'claude',
      nodeId: 'node_mac',
      nodeName: 'worker-mac'
    });
    const groups = groupSessions([localSession, remoteSession]);
    expect(groups).toHaveLength(2);

    // Collapsing local /shared/repo MUST NOT collapse remote node_mac /shared/repo
    const desktopRows = buildDesktopProjectRows({
      workspaces: groups,
      collapsedWorkspaces: new Set(['/shared/repo']),
      collapsedAgentGroups: new Set(),
      isBusy: () => false
    });
    expect(desktopRows.map(row => row.key)).toEqual([
      'ws:/shared/repo',
      'ws:remote:node_mac:/shared/repo',
      'ag:remote:node_mac:/shared/repo\0claude',
      'ps:ses_11'
    ]);

    const mobileRows = buildMobileProjectRows({
      projectGroups: groups,
      hasAnyOrdinarySession: true
    });
    const mobileHeaders = mobileRows.filter(row => row.kind === 'workspace-header');
    expect(mobileHeaders.map(row => [row.key, row.nodeId, row.nodeName])).toEqual([
      ['mobile:ws:/shared/repo', undefined, undefined],
      ['mobile:ws:remote:node_mac:/shared/repo', 'node_mac', 'worker-mac']
    ]);
  });
});

describe('Issue #152: Independent fixed split-pane layout & mobile degradation', () => {
  it('clamps split ratios from storage, pointer drag, and keyboard nudges', () => {
    expect(clampSidebarSplitRatio(undefined)).toBe(DEFAULT_SIDEBAR_TIME_SPLIT_RATIO);
    expect(clampSidebarSplitRatio(NaN)).toBe(DEFAULT_SIDEBAR_TIME_SPLIT_RATIO);
    expect(clampSidebarSplitRatio(0.05)).toBe(MIN_SIDEBAR_TIME_SPLIT_RATIO);
    expect(clampSidebarSplitRatio(0.95)).toBe(MAX_SIDEBAR_TIME_SPLIT_RATIO);

    expect(computeSplitRatioFromPointer({ pointerY: 300, containerTop: 100, containerHeight: 400 })).toBe(0.5);
    expect(computeSplitRatioFromPointer({ pointerY: 105, containerTop: 100, containerHeight: 400 })).toBe(MIN_SIDEBAR_TIME_SPLIT_RATIO);
    expect(computeSplitRatioFromPointer({ pointerY: 495, containerTop: 100, containerHeight: 400 })).toBe(MAX_SIDEBAR_TIME_SPLIT_RATIO);

    expect(nudgeSidebarSplitRatio(0.5, 0.05)).toBe(0.55);
    expect(nudgeSidebarSplitRatio(MAX_SIDEBAR_TIME_SPLIT_RATIO, 0.1)).toBe(MAX_SIDEBAR_TIME_SPLIT_RATIO);
  });

  it('supports 1-click focus section <-> restore dual-pane split using existing sectionCollapsed state', () => {
    const bothOpen = { regular: false, mainTasks: false, machine: true };
    expect(getSidebarFocusToggleMeta(bothOpen, 'regular').isFocusedSolo).toBe(false);

    const focusRegular = toggleSidebarFocusSection(bothOpen, 'regular');
    expect(focusRegular).toEqual({ regular: false, mainTasks: true, machine: true });
    expect(getSidebarFocusToggleMeta(focusRegular, 'regular').isFocusedSolo).toBe(true);

    const restored = toggleSidebarFocusSection(focusRegular, 'regular');
    expect(restored).toEqual({ regular: false, mainTasks: false, machine: true });

    const focusMain = toggleSidebarFocusSection(focusRegular, 'mainTasks');
    expect(focusMain).toEqual({ regular: true, mainTasks: false, machine: true });
    expect(getSidebarFocusToggleMeta(focusMain, 'mainTasks').isFocusedSolo).toBe(true);
  });

  it('allocates independent split panes, reclaims space on collapse, caps pinned rows, and handles bottom machine bar', () => {
    const dual = computeSidebarTimeViewPaneLayout({
      pinnedCount: 12,
      regularCount: 391,
      mainTasksCount: 208,
      machineCount: 42,
      regularContentHeightPx: 391 * 34 + 120,
      mainTasksContentHeightPx: 208 * 34,
      machineContentHeightPx: 42 * 34,
      sectionCollapsed: { regular: false, mainTasks: false, machine: true },
      splitRatio: 0.6
    });
    expect(dual.showPinned).toBe(true);
    expect(dual.pinnedListHeightPx).toBe(Math.round(DESKTOP_PINNED_MAX_VISIBLE_ROWS * 34));
    expect(dual.regularMode).toBe('split');
    expect(dual.mainTasksMode).toBe('split');
    expect(dual.showSplitResizer).toBe(true);
    expect(dual.regularFlexGrow).toBe(600);
    expect(dual.mainTasksFlexGrow).toBe(400);
    expect(dual.machineMode).toBe('collapsed');

    // Collapsing regular gives mainTasks full fill
    const regCollapsed = computeSidebarTimeViewPaneLayout({
      pinnedCount: 0,
      regularCount: 391,
      mainTasksCount: 208,
      machineCount: 42,
      regularContentHeightPx: 10000,
      mainTasksContentHeightPx: 7000,
      machineContentHeightPx: 1400,
      sectionCollapsed: { regular: true, mainTasks: false, machine: false },
      splitRatio: 0.58
    });
    expect(regCollapsed.regularMode).toBe('collapsed');
    expect(regCollapsed.mainTasksMode).toBe('fill');
    expect(regCollapsed.showSplitResizer).toBe(false);
    expect(regCollapsed.machineMode).toBe('bounded');

    // Collapsing both regular & mainTasks lets expanded machine fill remaining space
    const bothCollapsed = computeSidebarTimeViewPaneLayout({
      pinnedCount: 0,
      regularCount: 10,
      mainTasksCount: 5,
      machineCount: 42,
      regularContentHeightPx: 400,
      mainTasksContentHeightPx: 170,
      machineContentHeightPx: 1400,
      sectionCollapsed: { regular: true, mainTasks: true, machine: false },
      splitRatio: 0.58
    });
    expect(bothCollapsed.machineMode).toBe('fill');
  });

  it('auto-falls back Mobile section tab when selected section becomes empty', () => {
    expect(resolveMobileTimeSectionTab('mainTasks', { regular: 10, pinned: 0, mainTasks: 5, machine: 3 })).toBe('mainTasks');
    expect(resolveMobileTimeSectionTab('mainTasks', { regular: 10, pinned: 0, mainTasks: 0, machine: 3 })).toBe('regular');
    expect(resolveMobileTimeSectionTab('regular', { regular: 0, pinned: 0, mainTasks: 4, machine: 3 })).toBe('mainTasks');
    expect(resolveMobileTimeSectionTab('regular', { regular: 0, pinned: 0, mainTasks: 0, machine: 3 })).toBe('machine');
  });
});

describe('Issue #151 + #152: SSR bounded DOM mount, zero-clipping hover portal, and static guards', () => {
  it('mounts only a small bounded slice of DOM rows in VirtualScrollArea for 650 sessions', () => {
    const sessions = Array.from({ length: 650 }, (_, i) => makeSession(i));
    const rows = buildDesktopFlatSessionRows(sessions);
    const html = renderToStaticMarkup(
      createElement(VirtualScrollArea, {
        listId: 'test-650',
        testId: 'test-virtual-650',
        items: rows,
        defaultViewportHeight: 340,
        overscan: 5,
        renderItem: row => {
          const item = row as (typeof rows)[number];
          return createElement('div', { 'data-session-row': 'true', 'data-session-id': item.session.id }, item.session.title);
        }
      })
    );

    const mountedRowCount = (html.match(/data-session-row="true"/g) ?? []).length;
    expect(html).toContain('data-total-count="650"');
    expect(mountedRowCount).toBeGreaterThanOrEqual(10);
    expect(mountedRowCount).toBeLessThanOrEqual(20);
  });

  it('positions SessionHoverCard to the right with zero bottom/right viewport clipping', () => {
    const mid = computeSessionHoverCardPosition({
      anchorRect: { left: 8, right: 260, top: 200, bottom: 234 },
      cardWidth: 340,
      cardHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    expect(mid).toEqual({ left: 268, top: 200, side: 'right' });

    // Bottom row must clamp upward inside viewport (zero clipping!)
    const bottom = computeSessionHoverCardPosition({
      anchorRect: { left: 8, right: 260, top: 750, bottom: 784 },
      cardWidth: 340,
      cardHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    expect(bottom.side).toBe('right');
    expect(bottom.top + 220).toBeLessThanOrEqual(800 - 8);
  });

  it('wires shared Portal hover-bridge overlay, down-scoped unread subscription, and dual-pane virtualization', () => {
    const overlaySrc = readFileSync(join(sourceDir, 'SidebarSessionHoverOverlay.tsx'), 'utf8');
    expect(overlaySrc).toContain('createPortal(');
    expect(overlaySrc).toContain('document.body');
    expect(overlaySrc).toContain('computeHoverBridgeRect');
    expect(overlaySrc).toContain('createHoverGraceController');
    expect(overlaySrc).toContain('HOVER_CLOSE_GRACE_MS');
    expect(overlaySrc).toContain('data-session-hover-bridge');
    expect(overlaySrc).toContain('onPointerEnter=');
    expect(overlaySrc).toContain('onPointerLeave=');

    const appSrc = readFileSync(join(sourceDir, 'App.tsx'), 'utf8');
    const appBody = appSrc.slice(appSrc.indexOf('export default function App()'));
    // App body must NOT subscribe to the full unreadBySession map (down-scoped into SessionRow & SectionHeaderUnreadDot)
    expect(appBody).not.toContain('state => state.unreadBySession');
    expect(appBody).toContain('sidebar-split-resizer');
    expect(appBody).toContain('sidebar-virtual-regular');
    expect(appBody).toContain('sidebar-virtual-mainTasks');
    expect(appBody).toContain('sidebar-virtual-machine');
    expect(appBody).toContain('sidebar-virtual-project');
    expect(appBody).toContain('<SidebarSessionHoverOverlay');

    const mobileSrc = readFileSync(join(sourceDir, 'mobile', 'MobileSessionsPage.tsx'), 'utf8');
    expect(mobileSrc).toContain('mobile-time-section-tabs');
    expect(mobileSrc).toContain('mobile-sessions-virtual-list');
    expect(mobileSrc).toContain('mobile-session-search-virtual-list');
  });
});

class MemorySidebarStorage implements SidebarStorageLike {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null { return this.store.get(key) ?? null; }
  setItem(key: string, value: string): void { this.store.set(key, value); }
  removeItem(key: string): void { this.store.delete(key); }
  has(key: string): boolean { return this.store.has(key); }
}

class FakePinnedWindow {
  private readonly listeners = new Map<string, Set<(event: any) => void>>();
  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, event: any): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

describe('Issue #227: Resizable sidebar pinned sessions pane, keyboard controls, and persistence', () => {
  it('preserves default 2.5-row pinned height when no custom preference is stored', () => {
    const layout = computeSidebarTimeViewPaneLayout({
      pinnedCount: 6,
      regularCount: 12,
      mainTasksCount: 4,
      machineCount: 2,
      regularContentHeightPx: 12 * 34,
      mainTasksContentHeightPx: 4 * 34,
      machineContentHeightPx: 2 * 34,
      sectionCollapsed: { regular: false, mainTasks: false, machine: true },
      splitRatio: 0.58,
      timeShellHeightPx: 640
    });
    expect(layout.showPinned).toBe(true);
    expect(layout.pinnedListHeightPx).toBe(Math.round(DESKTOP_PINNED_MAX_VISIBLE_ROWS * 34));
    expect(layout.defaultPinnedHeightPx).toBe(85);
    expect(layout.minPinnedHeightPx).toBe(Math.round(DESKTOP_PINNED_MIN_VISIBLE_ROWS * 34));
    expect(layout.maxPinnedHeightPx).toBe(6 * 34);
    expect(layout.showPinnedResizer).toBe(true);
    expect(layout.isPinnedHeightCustom).toBe(false);
  });

  it('shows the drag resizer only when pinned rows exceed 2.5 and lower sections exist', () => {
    const base = {
      regularContentHeightPx: 200,
      mainTasksContentHeightPx: 200,
      machineContentHeightPx: 200,
      sectionCollapsed: { regular: false, mainTasks: false, machine: true },
      splitRatio: 0.58,
      timeShellHeightPx: 600
    };

    // <= 2.5 rows -> always hidden even with lower sections
    expect(computeSidebarTimeViewPaneLayout({ ...base, pinnedCount: 0, regularCount: 5, mainTasksCount: 2, machineCount: 1 }).showPinnedResizer).toBe(false);
    expect(computeSidebarTimeViewPaneLayout({ ...base, pinnedCount: 1, regularCount: 5, mainTasksCount: 2, machineCount: 1 }).showPinnedResizer).toBe(false);
    expect(computeSidebarTimeViewPaneLayout({ ...base, pinnedCount: 2, regularCount: 5, mainTasksCount: 2, machineCount: 1 }).showPinnedResizer).toBe(false);

    // > 2.5 rows + zero lower sections -> cleanly hidden
    const pinnedOnly = computeSidebarTimeViewPaneLayout({
      ...base,
      pinnedCount: 6,
      regularCount: 0,
      mainTasksCount: 0,
      machineCount: 0
    });
    expect(pinnedOnly.showPinned).toBe(true);
    expect(pinnedOnly.hasLowerSections).toBe(false);
    expect(pinnedOnly.showPinnedResizer).toBe(false);
    expect(pinnedOnly.pinnedListHeightPx).toBe(85);

    // > 2.5 rows + ANY single lower section (regular / mainTasks / machine) -> shown
    expect(computeSidebarTimeViewPaneLayout({ ...base, pinnedCount: 3, regularCount: 1, mainTasksCount: 0, machineCount: 0 }).showPinnedResizer).toBe(true);
    expect(computeSidebarTimeViewPaneLayout({ ...base, pinnedCount: 3, regularCount: 0, mainTasksCount: 1, machineCount: 0 }).showPinnedResizer).toBe(true);
    expect(computeSidebarTimeViewPaneLayout({ ...base, pinnedCount: 3, regularCount: 0, mainTasksCount: 0, machineCount: 1 }).showPinnedResizer).toBe(true);

    // Degenerate tiny shell where max === min -> hidden to avoid unusable handle
    const tinyShell = computeSidebarTimeViewPaneLayout({
      ...base,
      pinnedCount: 6,
      regularCount: 10,
      mainTasksCount: 5,
      machineCount: 2,
      timeShellHeightPx: 180
    });
    expect(tinyShell.maxPinnedHeightPx).toBe(tinyShell.minPinnedHeightPx);
    expect(tinyShell.showPinnedResizer).toBe(false);
  });

  it('clamps pinned height to [1 row, min(naturalHeight, shellAvailableHeight)] and reserves lower pane space', () => {
    // Reserved lower height adapts to section open/collapsed states and enforces 148px floor
    expect(computeReservedLowerHeightPx({
      hasRegular: false, hasMainTasks: false, hasMachine: false,
      regularOpen: false, mainTasksOpen: false, machineOpen: false
    })).toBe(0);
    expect(computeReservedLowerHeightPx({
      hasRegular: true, hasMainTasks: false, hasMachine: false,
      regularOpen: true, mainTasksOpen: false, machineOpen: false
    })).toBe(DESKTOP_PINNED_RESERVED_LOWER_MIN_PX);

    const dualMachineCollapsed = computeReservedLowerHeightPx({
      hasRegular: true, hasMainTasks: true, hasMachine: true,
      regularOpen: true, mainTasksOpen: true, machineOpen: false
    });
    const dualMachineExpanded = computeReservedLowerHeightPx({
      hasRegular: true, hasMainTasks: true, hasMachine: true,
      regularOpen: true, mainTasksOpen: true, machineOpen: true
    });
    expect(dualMachineCollapsed).toBeGreaterThan(DESKTOP_PINNED_RESERVED_LOWER_MIN_PX);
    expect(dualMachineExpanded).toBeGreaterThan(dualMachineCollapsed);

    // Natural content height cap prevents trailing whitespace on tall viewports
    const tallShell = computePinnedPaneLayout({
      pinnedCount: 4,
      hasLowerSections: true,
      reservedLowerHeightPx: 175,
      preferredPinnedHeightPx: 320,
      timeShellHeightPx: 900
    });
    expect(tallShell.maxPinnedHeightPx).toBe(4 * 34);
    expect(tallShell.pinnedListHeightPx).toBe(4 * 34);
    expect(tallShell.isCustomHeight).toBe(true);

    // Shell height cap protects lower sections from clipping
    const compactShellHeight = 420;
    const expectedCap = compactShellHeight - DESKTOP_PINNED_CHROME_PX - dualMachineCollapsed;
    const capped = computeSidebarTimeViewPaneLayout({
      pinnedCount: 12,
      regularCount: 20,
      mainTasksCount: 10,
      machineCount: 5,
      regularContentHeightPx: 20 * 34,
      mainTasksContentHeightPx: 10 * 34,
      machineContentHeightPx: 5 * 34,
      sectionCollapsed: { regular: false, mainTasks: false, machine: true },
      splitRatio: 0.58,
      preferredPinnedHeightPx: 360,
      timeShellHeightPx: compactShellHeight
    });
    expect(capped.maxPinnedHeightPx).toBe(expectedCap);
    expect(capped.pinnedListHeightPx).toBe(expectedCap);

    // Expanding machine increases reserved lower height and dynamically tightens pinned cap
    const machineOpened = computeSidebarTimeViewPaneLayout({
      pinnedCount: 12,
      regularCount: 20,
      mainTasksCount: 10,
      machineCount: 5,
      regularContentHeightPx: 20 * 34,
      mainTasksContentHeightPx: 10 * 34,
      machineContentHeightPx: 5 * 34,
      sectionCollapsed: { regular: false, mainTasks: false, machine: false },
      splitRatio: 0.58,
      preferredPinnedHeightPx: 360,
      timeShellHeightPx: compactShellHeight
    });
    expect(machineOpened.maxPinnedHeightPx).toBeLessThan(capped.maxPinnedHeightPx);
    expect(machineOpened.pinnedListHeightPx).toBe(machineOpened.maxPinnedHeightPx);

    // Minimum 1 row clamp
    const tooSmall = computePinnedPaneLayout({
      pinnedCount: 6,
      hasLowerSections: true,
      reservedLowerHeightPx: 148,
      preferredPinnedHeightPx: 10,
      timeShellHeightPx: 600
    });
    expect(tooSmall.pinnedListHeightPx).toBe(34);

    // Graceful degradation when timeShellHeightPx is unavailable (e.g. no ResizeObserver)
    const noShellMeasure = computePinnedPaneLayout({
      pinnedCount: 5,
      hasLowerSections: true,
      reservedLowerHeightPx: 148,
      preferredPinnedHeightPx: 500,
      timeShellHeightPx: null
    });
    expect(noShellMeasure.maxPinnedHeightPx).toBe(5 * 34);
    expect(noShellMeasure.pinnedListHeightPx).toBe(5 * 34);
  });

  it('shrinks to fit automatically on unpin without trailing whitespace or trapping collapsed height', () => {
    // Expanded preference of 180px shrinks cleanly from 6 -> 4 -> 2 -> 1 pinned rows
    const sixPinned = computePinnedPaneLayout({
      pinnedCount: 6,
      hasLowerSections: true,
      preferredPinnedHeightPx: 180,
      timeShellHeightPx: 700
    });
    expect(sixPinned.pinnedListHeightPx).toBe(180);
    expect(sixPinned.showPinnedResizer).toBe(true);

    const fourPinned = computePinnedPaneLayout({
      pinnedCount: 4,
      hasLowerSections: true,
      preferredPinnedHeightPx: 180,
      timeShellHeightPx: 700
    });
    expect(fourPinned.pinnedListHeightPx).toBe(4 * 34);
    expect(fourPinned.showPinnedResizer).toBe(true);

    const twoPinned = computePinnedPaneLayout({
      pinnedCount: 2,
      hasLowerSections: true,
      preferredPinnedHeightPx: 180,
      timeShellHeightPx: 700
    });
    expect(twoPinned.pinnedListHeightPx).toBe(2 * 34);
    expect(twoPinned.showPinnedResizer).toBe(false);

    // Shrunk preference of 1 row (34px) must NOT trap 2 items when resizer hides at <= 2.5 rows
    const twoPinnedAfterShrink = computePinnedPaneLayout({
      pinnedCount: 2,
      hasLowerSections: true,
      preferredPinnedHeightPx: 34,
      timeShellHeightPx: 700
    });
    expect(twoPinnedAfterShrink.showPinnedResizer).toBe(false);
    expect(twoPinnedAfterShrink.pinnedListHeightPx).toBe(2 * 34);
  });

  it('clamps raw values, computes pointer deltas, and handles keyboard ArrowUp/ArrowDown/Home/End', () => {
    expect(clampSidebarPinnedHeight(undefined, { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(85);
    expect(clampSidebarPinnedHeight(NaN, { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(85);
    expect(clampSidebarPinnedHeight('', { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(85);
    expect(clampSidebarPinnedHeight(false, { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(85);
    expect(clampSidebarPinnedHeight(12, { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(34);
    expect(clampSidebarPinnedHeight(999, { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(204);
    expect(clampSidebarPinnedHeight(120.6, { minHeightPx: 34, maxHeightPx: 204, defaultHeightPx: 85 })).toBe(121);

    // Pointer drag calculation + clamping
    expect(computePinnedHeightFromPointer({
      startHeightPx: 85,
      startPointerY: 200,
      pointerY: 260,
      minHeightPx: 34,
      maxHeightPx: 204
    })).toBe(145);
    expect(computePinnedHeightFromPointer({
      startHeightPx: 85,
      startPointerY: 200,
      pointerY: 50,
      minHeightPx: 34,
      maxHeightPx: 204
    })).toBe(34);
    expect(computePinnedHeightFromPointer({
      startHeightPx: 85,
      startPointerY: 200,
      pointerY: 900,
      minHeightPx: 34,
      maxHeightPx: 204
    })).toBe(204);

    // Keyboard half-row steps + Home reset + End maximize
    const stepPx = Math.round(DESKTOP_PINNED_KEYBOARD_STEP_ROWS * 34);
    expect(stepPx).toBe(17);
    expect(nudgeSidebarPinnedHeight({ currentHeightPx: 85, deltaRows: 0.5, minHeightPx: 34, maxHeightPx: 204 })).toBe(102);
    expect(nudgeSidebarPinnedHeight({ currentHeightPx: 85, deltaRows: -0.5, minHeightPx: 34, maxHeightPx: 204 })).toBe(68);
    expect(nudgeSidebarPinnedHeight({ currentHeightPx: 40, deltaRows: -0.5, minHeightPx: 34, maxHeightPx: 204 })).toBe(34);
    expect(nudgeSidebarPinnedHeight({ currentHeightPx: 198, deltaRows: 0.5, minHeightPx: 34, maxHeightPx: 204 })).toBe(204);

    expect(resolveSidebarPinnedResizeKeyAction({ key: 'ArrowDown', currentHeightPx: 85, minHeightPx: 34, maxHeightPx: 204 })).toEqual({ kind: 'set', heightPx: 102 });
    expect(resolveSidebarPinnedResizeKeyAction({ key: 'ArrowUp', currentHeightPx: 85, minHeightPx: 34, maxHeightPx: 204 })).toEqual({ kind: 'set', heightPx: 68 });
    expect(resolveSidebarPinnedResizeKeyAction({ key: 'Home', currentHeightPx: 150, minHeightPx: 34, maxHeightPx: 204 })).toEqual({ kind: 'reset' });
    expect(resolveSidebarPinnedResizeKeyAction({ key: 'End', currentHeightPx: 85, minHeightPx: 34, maxHeightPx: 204 })).toEqual({ kind: 'set', heightPx: 204 });
    expect(resolveSidebarPinnedResizeKeyAction({ key: 'Escape', currentHeightPx: 85, minHeightPx: 34, maxHeightPx: 204 })).toBeNull();
  });

  it('persists pinned height to localStorage and safely falls back on invalid/corrupted values', () => {
    const storage = new MemorySidebarStorage();
    expect(readSidebarPinnedHeight(storage)).toBeNull();

    writeSidebarPinnedHeight(156, storage);
    expect(storage.getItem(SIDEBAR_PINNED_HEIGHT_KEY)).toBe('156');
    expect(readSidebarPinnedHeight(storage)).toBe(156);

    // JSON-serialized numeric string compatibility
    storage.setItem(SIDEBAR_PINNED_HEIGHT_KEY, JSON.stringify('172'));
    expect(readSidebarPinnedHeight(storage)).toBe(172);

    // Invalid / corrupted storage values all degrade cleanly to null (default 2.5 rows)
    for (const bad of ['', '   ', 'abc', 'NaN', 'Infinity', '0', '-40', 'null', 'true', '{}', '{broken']) {
      storage.setItem(SIDEBAR_PINNED_HEIGHT_KEY, bad);
      expect(readSidebarPinnedHeight(storage), `should reject ${JSON.stringify(bad)}`).toBeNull();
    }
    expect(parseSidebarPinnedHeight(null)).toBeNull();
    expect(parseSidebarPinnedHeight(undefined)).toBeNull();
    expect(parseSidebarPinnedHeight(false)).toBeNull();
    expect(parseSidebarPinnedHeight([120])).toBeNull();
    expect(parseSidebarPinnedHeight(0)).toBeNull();
    expect(parseSidebarPinnedHeight(-12)).toBeNull();

    // Resetting clears the storage key cleanly
    writeSidebarPinnedHeight(160, storage);
    expect(storage.has(SIDEBAR_PINNED_HEIGHT_KEY)).toBe(true);
    writeSidebarPinnedHeight(null, storage);
    expect(storage.has(SIDEBAR_PINNED_HEIGHT_KEY)).toBe(false);
    expect(readSidebarPinnedHeight(storage)).toBeNull();

    // Throwing storage degrades silently
    const brokenStorage: SidebarStorageLike = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('blocked'); }
    };
    expect(() => readSidebarPinnedHeight(brokenStorage)).not.toThrow();
    expect(readSidebarPinnedHeight(brokenStorage)).toBeNull();
    expect(() => writeSidebarPinnedHeight(150, brokenStorage)).not.toThrow();
    expect(() => writeSidebarPinnedHeight(null, brokenStorage)).not.toThrow();
  });

  it('binds pointer drag listeners with cursor/userSelect lock, pointerId filtering, and clean teardown', () => {
    const win = new FakePinnedWindow();
    const bodyStyle = { cursor: 'default', userSelect: 'auto' };
    const onMove = vi.fn();
    const onEnd = vi.fn();

    const unbind = bindSidebarPinnedResizeListeners({
      win,
      pointerId: 7,
      startY: 200,
      bodyStyle,
      onMove,
      onEnd
    });
    expect(bodyStyle).toEqual({ cursor: 'row-resize', userSelect: 'none' });
    expect(win.listenerCount('pointermove')).toBe(1);

    // Ignores stray pointerId
    win.emit('pointermove', { pointerId: 99, clientY: 260 });
    expect(onMove).not.toHaveBeenCalled();

    // Tracks matching pointerId
    win.emit('pointermove', { pointerId: 7, clientY: 245 });
    expect(onMove).toHaveBeenCalledWith(245);

    // Ends on pointerup, restores bodyStyle, and removes all listeners
    win.emit('pointerup', { pointerId: 7 });
    expect(onEnd).toHaveBeenCalledWith(true);
    expect(bodyStyle).toEqual({ cursor: 'default', userSelect: 'auto' });
    expect(win.listenerCount('pointermove')).toBe(0);
    expect(win.listenerCount('pointerup')).toBe(0);
    expect(win.listenerCount('pointercancel')).toBe(0);
    expect(win.listenerCount('blur')).toBe(0);
    unbind();

    // Click without movement reports hasMoved=false (so double-click reset never races with drag commit)
    const onEndClick = vi.fn();
    bindSidebarPinnedResizeListeners({
      win,
      pointerId: 3,
      startY: 180,
      bodyStyle,
      onMove: () => {},
      onEnd: onEndClick
    });
    win.emit('pointerup', { pointerId: 3 });
    expect(onEndClick).toHaveBeenCalledWith(false);
    expect(bodyStyle).toEqual({ cursor: 'default', userSelect: 'auto' });

    // Early unmount restores bodyStyle and cleans listeners
    const onEndUnmount = vi.fn();
    const detach = bindSidebarPinnedResizeListeners({
      win,
      pointerId: 4,
      startY: 180,
      bodyStyle,
      onMove: () => {},
      onEnd: onEndUnmount
    });
    expect(bodyStyle.cursor).toBe('row-resize');
    detach();
    expect(bodyStyle).toEqual({ cursor: 'default', userSelect: 'auto' });
    expect(win.listenerCount('pointermove')).toBe(0);
    expect(onEndUnmount).not.toHaveBeenCalled();
  });

  it('renders accessible horizontal separator markup and wires ResizeObserver + pointer capture in source', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(SidebarPinnedResizer, {
            currentHeightPx: 119,
            minHeightPx: 34,
            maxHeightPx: 204,
            onChangeHeight: () => {},
            onResetHeight: () => {}
          })
        )
      )
    );
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="horizontal"');
    expect(html).toContain('aria-valuemin="34"');
    expect(html).toContain('aria-valuemax="204"');
    expect(html).toContain('aria-valuenow="119"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('data-testid="sidebar-pinned-resizer"');
    expect(html).toContain('cursor-row-resize');
    expect(html).not.toContain('<input');

    const resizerSrc = readFileSync(join(sourceDir, 'SidebarPinnedResizer.tsx'), 'utf8');
    expect(resizerSrc).toContain('setPointerCapture');
    expect(resizerSrc).toContain('releasePointerCapture');

    const appSrc = readFileSync(join(sourceDir, 'App.tsx'), 'utf8');
    expect(appSrc).toContain('<SidebarPinnedResizer');
    expect(appSrc).toContain('ResizeObserver');
    expect(appSrc).toContain('SIDEBAR_PINNED_HEIGHT_KEY');
    expect(appSrc).toContain('readSidebarPinnedHeight');
    expect(appSrc).toContain('writeSidebarPinnedHeight');
  });
});
