import {
  normalizeSidebarSectionCollapsed,
  type SidebarListSectionKey,
  type SidebarSectionCollapseState
} from './session-list-sections';

/**
 * 侧栏时间视图固定分区独立滚动与拖拽分栏纯状态模型（Issue #152）。
 *
 * 设计要点：
 * - 普通会话（regular）与主会话任务（mainTasks）各自拥有常驻分区头与独立虚拟化滚动区；
 * - 两者均非空且均展开时，共享中间容器并按持久化比例 `splitRatio` 上下分栏，支持拖拽与键盘微调；
 * - 任一区折叠或为空时，另一区自动回收 100% 剩余高度；
 * - 某区条目很少时按内容自然高度封顶（`maxHeight`），避免在大屏下留出尴尬空白；
 * - 自动 / 机器会话（machine）常驻底部，默认折叠，展开时占独立有界虚拟滚动区（若上两区均折叠则撑满）。
 */

export const SIDEBAR_TIME_SPLIT_RATIO_KEY = 'agentdock:sidebar-time-split-ratio';
export const SIDEBAR_PINNED_HEIGHT_KEY = 'agentdock:sidebar-pinned-height';

export const DEFAULT_SIDEBAR_TIME_SPLIT_RATIO = 0.58;
export const MIN_SIDEBAR_TIME_SPLIT_RATIO = 0.22;
export const MAX_SIDEBAR_TIME_SPLIT_RATIO = 0.78;
export const MIN_SPLIT_PANE_HEIGHT_PX = 64;

export const DESKTOP_SECTION_HEADER_HEIGHT_PX = 28;
export const DESKTOP_PINNED_MIN_VISIBLE_ROWS = 1;
export const DESKTOP_PINNED_MAX_VISIBLE_ROWS = 2.5;
export const DESKTOP_PINNED_KEYBOARD_STEP_ROWS = 0.5;
/** 置顶区标题栏（28px）+ 拖拽分割线（10px）+ 侧栏壳底部缓冲（4px）。 */
export const DESKTOP_PINNED_CHROME_PX = DESKTOP_SECTION_HEADER_HEIGHT_PX + 14;
export const DESKTOP_PINNED_RESERVED_LOWER_MIN_PX = 148;
export const DESKTOP_MACHINE_MIN_HEIGHT_PX = 68;
export const DESKTOP_MACHINE_MAX_HEIGHT_PX = 188;

export interface SidebarStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 解析持久化存储中的置顶区偏好高度（正整数像素）；无效、空值、NaN 或非正数返回 `null`。
 */
export function parseSidebarPinnedHeight(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === 'boolean' || typeof raw === 'object') {
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.round(numeric);
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.round(raw);
  }
  return null;
}

/**
 * 从 localStorage 安全读取置顶区偏好高度；兼容纯数字字符串与 JSON 序列化值，异常值静默回落 `null`。
 */
export function readSidebarPinnedHeight(storage?: Pick<SidebarStorageLike, 'getItem'> | null): number | null {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(SIDEBAR_PINNED_HEIGHT_KEY);
    if (raw === null) return null;
    const direct = parseSidebarPinnedHeight(raw);
    if (direct !== null) return direct;
    try {
      return parseSidebarPinnedHeight(JSON.parse(raw));
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

/**
 * 写入或清除（传入 `null`/`undefined` 或无效值）置顶区偏好高度。
 */
export function writeSidebarPinnedHeight(
  heightPx: number | null | undefined,
  storage?: Pick<SidebarStorageLike, 'setItem' | 'removeItem'> | null
): void {
  const target = storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : storage;
  if (!target) return;
  try {
    const parsed = parseSidebarPinnedHeight(heightPx);
    if (parsed === null) {
      target.removeItem(SIDEBAR_PINNED_HEIGHT_KEY);
    } else {
      target.setItem(SIDEBAR_PINNED_HEIGHT_KEY, String(parsed));
    }
  } catch {
    // 隐私模式或存储配额满时静默降级
  }
}

/**
 * 将置顶区高度夹取到合法像素区间 `[minHeightPx, maxHeightPx]`。
 * 缺失或非有限数值时回落至 `defaultHeightPx`（同样受边界夹取）。
 */
export function clampSidebarPinnedHeight(
  raw: unknown,
  bounds: {
    minHeightPx: number;
    maxHeightPx: number;
    defaultHeightPx?: number;
  }
): number {
  const min = Math.max(0, Math.round(Number.isFinite(bounds.minHeightPx) ? bounds.minHeightPx : 0));
  const max = Math.max(min, Math.round(Number.isFinite(bounds.maxHeightPx) ? bounds.maxHeightPx : min));
  const rawFallback = bounds.defaultHeightPx ?? min;
  const fallback = Math.max(min, Math.min(max, Math.round(Number.isFinite(rawFallback) ? rawFallback : min)));

  if (raw === null || raw === undefined || typeof raw === 'boolean' || typeof raw === 'object') {
    return fallback;
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return fallback;
  }
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.round(Math.max(min, Math.min(max, numeric)));
}

export function computePinnedHeightFromPointer(input: {
  startHeightPx: number;
  startPointerY: number;
  pointerY: number;
  minHeightPx: number;
  maxHeightPx: number;
}): number {
  const deltaY = Number.isFinite(input.pointerY) && Number.isFinite(input.startPointerY)
    ? input.pointerY - input.startPointerY
    : 0;
  return clampSidebarPinnedHeight(input.startHeightPx + deltaY, {
    minHeightPx: input.minHeightPx,
    maxHeightPx: input.maxHeightPx,
    defaultHeightPx: input.startHeightPx
  });
}

export function nudgeSidebarPinnedHeight(input: {
  currentHeightPx: number;
  deltaRows: number;
  rowHeightPx?: number;
  minHeightPx: number;
  maxHeightPx: number;
}): number {
  const rowH = Number.isFinite(input.rowHeightPx) && (input.rowHeightPx ?? 0) > 0 ? input.rowHeightPx! : 34;
  const deltaPx = Math.round(input.deltaRows * rowH);
  return clampSidebarPinnedHeight(input.currentHeightPx + deltaPx, {
    minHeightPx: input.minHeightPx,
    maxHeightPx: input.maxHeightPx,
    defaultHeightPx: input.currentHeightPx
  });
}

export type SidebarPinnedResizeKeyAction =
  | { readonly kind: 'set'; readonly heightPx: number }
  | { readonly kind: 'reset' };

/**
 * 解析置顶分割线的键盘调节指令：
 * - `ArrowUp` / `ArrowDown`：按半行（0.5 行）步进微调；
 * - `Home`：恢复默认 2.5 行高度；
 * - `End`：展开到当前允许的最大高度。
 */
export function resolveSidebarPinnedResizeKeyAction(input: {
  key: string;
  currentHeightPx: number;
  minHeightPx: number;
  maxHeightPx: number;
  rowHeightPx?: number;
}): SidebarPinnedResizeKeyAction | null {
  if (input.key === 'ArrowUp') {
    return {
      kind: 'set',
      heightPx: nudgeSidebarPinnedHeight({
        currentHeightPx: input.currentHeightPx,
        deltaRows: -DESKTOP_PINNED_KEYBOARD_STEP_ROWS,
        rowHeightPx: input.rowHeightPx,
        minHeightPx: input.minHeightPx,
        maxHeightPx: input.maxHeightPx
      })
    };
  }
  if (input.key === 'ArrowDown') {
    return {
      kind: 'set',
      heightPx: nudgeSidebarPinnedHeight({
        currentHeightPx: input.currentHeightPx,
        deltaRows: DESKTOP_PINNED_KEYBOARD_STEP_ROWS,
        rowHeightPx: input.rowHeightPx,
        minHeightPx: input.minHeightPx,
        maxHeightPx: input.maxHeightPx
      })
    };
  }
  if (input.key === 'Home') {
    return { kind: 'reset' };
  }
  if (input.key === 'End') {
    return {
      kind: 'set',
      heightPx: clampSidebarPinnedHeight(input.maxHeightPx, {
        minHeightPx: input.minHeightPx,
        maxHeightPx: input.maxHeightPx,
        defaultHeightPx: input.maxHeightPx
      })
    };
  }
  return null;
}

/**
 * 依据普通会话、便签会话与自动会话的展开/折叠状态，计算下方分区的最小保留高度，
 * 确保置顶区放大时绝不裁切下方分区；有任意下方分区时至少保留 148px。
 */
export function computeReservedLowerHeightPx(input: {
  hasRegular: boolean;
  hasMainTasks: boolean;
  hasMachine: boolean;
  regularOpen: boolean;
  mainTasksOpen: boolean;
  machineOpen: boolean;
}): number {
  const hasLower = input.hasRegular || input.hasMainTasks || input.hasMachine;
  if (!hasLower) return 0;

  let reserved = 0;
  const dualSplit = input.regularOpen && input.mainTasksOpen;
  if (input.hasRegular) {
    reserved += input.regularOpen ? MIN_SPLIT_PANE_HEIGHT_PX : DESKTOP_SECTION_HEADER_HEIGHT_PX;
  }
  if (dualSplit) {
    reserved += 10;
  }
  if (input.hasMainTasks) {
    reserved += input.mainTasksOpen ? MIN_SPLIT_PANE_HEIGHT_PX : DESKTOP_SECTION_HEADER_HEIGHT_PX + 5;
  }
  if (input.hasMachine) {
    reserved += (input.machineOpen ? DESKTOP_MACHINE_MIN_HEIGHT_PX : DESKTOP_SECTION_HEADER_HEIGHT_PX) + 9;
  }

  return Math.max(DESKTOP_PINNED_RESERVED_LOWER_MIN_PX, reserved);
}

export interface SidebarPinnedPaneLayout {
  readonly showPinned: boolean;
  readonly showPinnedResizer: boolean;
  readonly pinnedListHeightPx: number;
  readonly defaultPinnedHeightPx: number;
  readonly minPinnedHeightPx: number;
  readonly maxPinnedHeightPx: number;
  readonly pinnedNaturalHeightPx: number;
  readonly reservedLowerHeightPx: number;
  readonly isCustomHeight: boolean;
}

/**
 * 计算桌面侧栏置顶区的高度边界、默认/自定义高度与拖拽分割线显隐（Issue #227）。
 */
export function computePinnedPaneLayout(input: {
  pinnedCount: number;
  hasLowerSections: boolean;
  reservedLowerHeightPx?: number;
  preferredPinnedHeightPx?: number | null;
  timeShellHeightPx?: number | null;
  rowHeightPx?: number;
}): SidebarPinnedPaneLayout {
  const rowH = Number.isFinite(input.rowHeightPx) && (input.rowHeightPx ?? 0) > 0 ? input.rowHeightPx! : 34;
  const count = Math.max(0, Math.floor(Number.isFinite(input.pinnedCount) ? input.pinnedCount : 0));
  const reservedLowerHeightPx = input.hasLowerSections
    ? Math.max(
        DESKTOP_PINNED_RESERVED_LOWER_MIN_PX,
        Math.round(Number.isFinite(input.reservedLowerHeightPx) ? input.reservedLowerHeightPx! : DESKTOP_PINNED_RESERVED_LOWER_MIN_PX)
      )
    : 0;

  if (count <= 0) {
    return {
      showPinned: false,
      showPinnedResizer: false,
      pinnedListHeightPx: 0,
      defaultPinnedHeightPx: 0,
      minPinnedHeightPx: 0,
      maxPinnedHeightPx: 0,
      pinnedNaturalHeightPx: 0,
      reservedLowerHeightPx,
      isCustomHeight: false
    };
  }

  const pinnedNaturalHeightPx = Math.round(count * rowH);
  const rawDefaultHeightPx = Math.round(Math.min(count, DESKTOP_PINNED_MAX_VISIBLE_ROWS) * rowH);
  const minPinnedHeightPx = Math.min(pinnedNaturalHeightPx, Math.round(DESKTOP_PINNED_MIN_VISIBLE_ROWS * rowH));

  const hasShellHeight = typeof input.timeShellHeightPx === 'number'
    && Number.isFinite(input.timeShellHeightPx)
    && input.timeShellHeightPx > 0;

  const shellAvailablePinnedPx = hasShellHeight
    ? Math.max(
        minPinnedHeightPx,
        Math.floor(input.timeShellHeightPx! - DESKTOP_PINNED_CHROME_PX - reservedLowerHeightPx)
      )
    : pinnedNaturalHeightPx;

  const maxPinnedHeightPx = Math.max(
    minPinnedHeightPx,
    Math.min(pinnedNaturalHeightPx, shellAvailablePinnedPx)
  );

  const defaultPinnedHeightPx = Math.max(
    minPinnedHeightPx,
    Math.min(maxPinnedHeightPx, rawDefaultHeightPx)
  );

  const exceedsDefaultRows = count > DESKTOP_PINNED_MAX_VISIBLE_ROWS;
  const showPinnedResizer = exceedsDefaultRows && input.hasLowerSections && maxPinnedHeightPx > minPinnedHeightPx;

  const parsedPreferred = parseSidebarPinnedHeight(input.preferredPinnedHeightPx);
  // 仅在分割线可见（置顶超过 2.5 行且存在下方分区）时应用用户自定义高度；
  // 当置顶取消至 <= 2.5 行或下方无分区时，自动贴合默认/自然高度，既不留白也不把条目锁进过窄区域。
  const isCustomHeight = showPinnedResizer && parsedPreferred !== null;
  const pinnedListHeightPx = isCustomHeight
    ? clampSidebarPinnedHeight(parsedPreferred, {
        minHeightPx: minPinnedHeightPx,
        maxHeightPx: maxPinnedHeightPx,
        defaultHeightPx: defaultPinnedHeightPx
      })
    : defaultPinnedHeightPx;

  return {
    showPinned: true,
    showPinnedResizer,
    pinnedListHeightPx,
    defaultPinnedHeightPx,
    minPinnedHeightPx,
    maxPinnedHeightPx,
    pinnedNaturalHeightPx,
    reservedLowerHeightPx,
    isCustomHeight
  };
}

export function clampSidebarSplitRatio(raw: unknown): number {
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(numeric)) return DEFAULT_SIDEBAR_TIME_SPLIT_RATIO;
  const clamped = Math.max(MIN_SIDEBAR_TIME_SPLIT_RATIO, Math.min(MAX_SIDEBAR_TIME_SPLIT_RATIO, numeric));
  return Math.round(clamped * 1000) / 1000;
}

export function computeSplitRatioFromPointer(input: {
  pointerY: number;
  containerTop: number;
  containerHeight: number;
}): number {
  if (!Number.isFinite(input.containerHeight) || input.containerHeight <= 0) {
    return DEFAULT_SIDEBAR_TIME_SPLIT_RATIO;
  }
  const raw = (input.pointerY - input.containerTop) / input.containerHeight;
  return clampSidebarSplitRatio(raw);
}

export function nudgeSidebarSplitRatio(current: number, delta: number): number {
  return clampSidebarSplitRatio(clampSidebarSplitRatio(current) + delta);
}

export type SidebarSplitFocusTarget = 'regular' | 'mainTasks';

export interface SidebarFocusToggleMeta {
  /** 当前是否处于「仅看该区」状态（自身展开且另一区已收起）。 */
  readonly isFocusedSolo: boolean;
}

/**
 * 判断「仅看某区 / 恢复双区」快捷切换态。
 */
export function getSidebarFocusToggleMeta(
  sectionCollapsed: Partial<SidebarSectionCollapseState> | null | undefined,
  target: SidebarSplitFocusTarget
): SidebarFocusToggleMeta {
  const state = normalizeSidebarSectionCollapsed(sectionCollapsed);
  const other: SidebarSplitFocusTarget = target === 'regular' ? 'mainTasks' : 'regular';
  return {
    isFocusedSolo: !state[target] && state[other]
  };
}

/**
 * 一键切换「仅看某区 ↔ 恢复双区同屏」（复用既有 `sectionCollapsed` 持久化态，零状态分叉）。
 */
export function toggleSidebarFocusSection(
  sectionCollapsed: Partial<SidebarSectionCollapseState> | null | undefined,
  target: SidebarSplitFocusTarget
): SidebarSectionCollapseState {
  const state = normalizeSidebarSectionCollapsed(sectionCollapsed);
  const other: SidebarSplitFocusTarget = target === 'regular' ? 'mainTasks' : 'regular';
  if (!state[target] && state[other]) {
    return { ...state, regular: false, mainTasks: false };
  }
  return { ...state, [target]: false, [other]: true };
}

export type TimePaneMode = 'hidden' | 'collapsed' | 'split' | 'fill';

export interface SidebarTimeViewPaneLayout {
  readonly showPinned: boolean;
  readonly showPinnedResizer: boolean;
  readonly pinnedListHeightPx: number;
  readonly defaultPinnedHeightPx: number;
  readonly minPinnedHeightPx: number;
  readonly maxPinnedHeightPx: number;
  readonly pinnedNaturalHeightPx: number;
  readonly reservedLowerHeightPx: number;
  readonly isPinnedHeightCustom: boolean;
  readonly hasLowerSections: boolean;
  readonly regularMode: TimePaneMode;
  readonly mainTasksMode: TimePaneMode;
  readonly showSplitResizer: boolean;
  readonly regularFlexGrow: number;
  readonly mainTasksFlexGrow: number;
  /** 双区同屏时若内容极少则按自然高度封顶，把多余空间让给另一区；`undefined` 表示不封顶。 */
  readonly regularMaxHeightPx: number | undefined;
  readonly mainTasksMaxHeightPx: number | undefined;
  readonly machineMode: 'hidden' | 'collapsed' | 'bounded' | 'fill';
  readonly machineNaturalHeightPx: number;
}

/**
 * 计算桌面侧栏时间视图四个固定区域的布局模式与尺寸约束。
 */
export function computeSidebarTimeViewPaneLayout(input: {
  pinnedCount: number;
  regularCount: number;
  mainTasksCount: number;
  machineCount: number;
  regularContentHeightPx: number;
  mainTasksContentHeightPx: number;
  machineContentHeightPx: number;
  sectionCollapsed: Partial<SidebarSectionCollapseState> | null | undefined;
  splitRatio: number;
  rowHeightPx?: number;
  preferredPinnedHeightPx?: number | null;
  timeShellHeightPx?: number | null;
}): SidebarTimeViewPaneLayout {
  const rowH = input.rowHeightPx ?? 34;
  const collapsed = normalizeSidebarSectionCollapsed(input.sectionCollapsed);
  const ratio = clampSidebarSplitRatio(input.splitRatio);

  const hasRegular = input.regularCount > 0;
  const hasMainTasks = input.mainTasksCount > 0;
  const hasMachine = input.machineCount > 0;
  const hasLowerSections = hasRegular || hasMainTasks || hasMachine;

  const regularOpen = hasRegular && !collapsed.regular;
  const mainTasksOpen = hasMainTasks && !collapsed.mainTasks;
  const machineOpen = hasMachine && !collapsed.machine;

  const reservedLowerHeightPx = computeReservedLowerHeightPx({
    hasRegular,
    hasMainTasks,
    hasMachine,
    regularOpen,
    mainTasksOpen,
    machineOpen
  });

  const pinnedLayout = computePinnedPaneLayout({
    pinnedCount: input.pinnedCount,
    hasLowerSections,
    reservedLowerHeightPx,
    preferredPinnedHeightPx: input.preferredPinnedHeightPx,
    timeShellHeightPx: input.timeShellHeightPx,
    rowHeightPx: rowH
  });

  let regularMode: TimePaneMode = 'hidden';
  let mainTasksMode: TimePaneMode = 'hidden';
  let showSplitResizer = false;

  if (regularOpen && mainTasksOpen) {
    regularMode = 'split';
    mainTasksMode = 'split';
    showSplitResizer = true;
  } else {
    if (hasRegular) regularMode = regularOpen ? 'fill' : 'collapsed';
    if (hasMainTasks) mainTasksMode = mainTasksOpen ? 'fill' : 'collapsed';
  }

  // 头部 + 内边距缓冲（6px），用于双区同屏时在条目很少的情况下避免大面积留白。
  const paneChromePx = DESKTOP_SECTION_HEADER_HEIGHT_PX + 8;
  const regularNaturalPx = paneChromePx + Math.max(0, input.regularContentHeightPx);
  const mainTasksNaturalPx = paneChromePx + Math.max(0, input.mainTasksContentHeightPx);
  const machineNaturalHeightPx = paneChromePx + Math.max(0, input.machineContentHeightPx);

  const regularFlexGrow = Math.round(ratio * 1000);
  const mainTasksFlexGrow = Math.max(1, 1000 - regularFlexGrow);

  const machineMode: 'hidden' | 'collapsed' | 'bounded' | 'fill' = !hasMachine
    ? 'hidden'
    : !machineOpen
      ? 'collapsed'
      : !regularOpen && !mainTasksOpen
        ? 'fill'
        : 'bounded';

  return {
    showPinned: pinnedLayout.showPinned,
    showPinnedResizer: pinnedLayout.showPinnedResizer,
    pinnedListHeightPx: pinnedLayout.pinnedListHeightPx,
    defaultPinnedHeightPx: pinnedLayout.defaultPinnedHeightPx,
    minPinnedHeightPx: pinnedLayout.minPinnedHeightPx,
    maxPinnedHeightPx: pinnedLayout.maxPinnedHeightPx,
    pinnedNaturalHeightPx: pinnedLayout.pinnedNaturalHeightPx,
    reservedLowerHeightPx: pinnedLayout.reservedLowerHeightPx,
    isPinnedHeightCustom: pinnedLayout.isCustomHeight,
    hasLowerSections,
    regularMode,
    mainTasksMode,
    showSplitResizer,
    regularFlexGrow,
    mainTasksFlexGrow,
    regularMaxHeightPx: showSplitResizer ? regularNaturalPx : undefined,
    mainTasksMaxHeightPx: showSplitResizer ? mainTasksNaturalPx : undefined,
    machineMode,
    machineNaturalHeightPx
  };
}

/**
 * 移动端时间视图的分区切换降级（避免窄屏双垂直滚动冲突，1 次点击即可在三区间直达）。
 * 当当前选中的分区变空（例如全部归档或筛选切空）时，自动回落到首个非空分区。
 */
export function resolveMobileTimeSectionTab(
  requested: SidebarListSectionKey,
  counts: { regular: number; pinned: number; mainTasks: number; machine: number }
): SidebarListSectionKey {
  const regularTotal = counts.pinned + counts.regular;
  const has = (key: SidebarListSectionKey) =>
    key === 'regular' ? regularTotal > 0 : key === 'mainTasks' ? counts.mainTasks > 0 : counts.machine > 0;

  if (has(requested)) return requested;
  if (regularTotal > 0) return 'regular';
  if (counts.mainTasks > 0) return 'mainTasks';
  if (counts.machine > 0) return 'machine';
  return 'regular';
}
