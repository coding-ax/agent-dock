import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from './api';
import { buildTimeline, buildTimelineSections, groupTimelineSections, type TimelineEvent } from './timeline';
import {
  collectSelectableTraceItems,
  computeVirtualListAnchorScrollTop,
  resolveSelectableListAnchorIndex,
  type SelectableTraceItem
} from './trace-image-export-model';
import {
  SELECTABLE_LIST_ROW_HEIGHT,
  SELECTABLE_LIST_VIEWPORT_HEIGHT,
  VirtualSelectableList
} from './TraceImageExportDialog';
import {
  captureShareSelectScrollAnchor,
  compensateShareSelectScrollAnchor
} from './share-select-scroll-anchor';
import { useModalFocusTrap } from './useModalFocusTrap';

const here = dirname(fileURLToPath(import.meta.url));

class MiniEventTarget {
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Record<string, unknown> & { type: string; bubbles?: boolean }): boolean {
    let cur: MiniNode | null = this as unknown as MiniNode;
    const bubbles = event.bubbles ?? true;
    while (cur) {
      const set = cur.listeners.get(event.type);
      if (set) {
        event.currentTarget = cur;
        for (const listener of [...set]) {
          listener(event);
        }
      }
      if (!bubbles) break;
      if (cur instanceof MiniNode) {
        cur = cur.parentNode ?? (cur === cur.ownerDocument.documentElement ? (cur.ownerDocument as unknown as MiniNode) : null);
      } else {
        break;
      }
    }
    return true;
  }
}

class MiniNode extends MiniEventTarget {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;

  constructor(nodeType: number, ownerDocument: MiniDocument) {
    super();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, refNode: MiniNode | null): T {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.nodeValue = text;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  scrollTop = 0;
  clientHeight = 0;
  scrollHeight = 0;
  focusCalls: Array<FocusOptions | undefined> = [];
  rectProvider?: () => { top: number; bottom: number; height: number; left?: number; right?: number; width?: number };

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }

  get dataset(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of this.attributes) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        out[camel] = v;
      }
    }
    return out;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(value: string) {
    this.attributes.set('class', value);
  }

  get textContent(): string {
    let out = '';
    for (const child of this.childNodes) {
      if (child instanceof MiniText) out += child.nodeValue;
      else if (child instanceof MiniElement) out += child.textContent;
    }
    return out;
  }

  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(new MiniText(value, this.ownerDocument));
  }

  focus(options?: FocusOptions): void {
    this.focusCalls.push(options);
    this.ownerDocument.activeElement = this;
  }

  getBoundingClientRect(): DOMRect {
    const rect = this.rectProvider?.() ?? { top: 0, bottom: this.clientHeight, height: this.clientHeight };
    const top = rect.top;
    const height = rect.height;
    const bottom = rect.bottom ?? top + height;
    const left = rect.left ?? 0;
    const width = rect.width ?? 300;
    return {
      top,
      bottom,
      height,
      left,
      right: rect.right ?? left + width,
      width,
      x: left,
      y: top,
      toJSON: () => ({ top, bottom, height, left, width })
    } as DOMRect;
  }

  matches(selector: string): boolean {
    const attrEq = /^\[([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"\]$/.exec(selector.trim());
    if (attrEq) {
      const attrName = attrEq[1]!;
      const expected = attrEq[2]!.replace(/\\(.)/g, '$1');
      return this.getAttribute(attrName) === expected;
    }
    const attrHas = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector.trim());
    if (attrHas) {
      return this.attributes.has(attrHas[1]!);
    }
    return this.tagName.toLowerCase() === selector.trim().toLowerCase();
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniElement && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
}

class MiniDocument extends MiniEventTarget {
  nodeType = 9;
  documentElement: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;
  defaultView: Record<string, unknown> | null = null;

  constructor() {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }

  createComment(text: string): MiniText {
    return new MiniText(text, this);
  }
}

function buildSelectableItems(turnCount: number): SelectableTraceItem[] {
  const tasks: Task[] = [];
  const events: TimelineEvent[] = [];
  let seq = 1;
  for (let i = 0; i < turnCount; i++) {
    const num = i + 1;
    const baseMs = Date.UTC(2026, 11, 20, 9, 0, 0) + i * 60_000;
    const taskId = `anchor_task_${num}`;
    tasks.push({
      id: taskId,
      sessionId: 'sess_anchor_197',
      prompt: `Prompt for turn ${num}`,
      status: 'completed',
      createdAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs + 20_000).toISOString()
    });
    events.push({
      id: `u_${num}`,
      sequence: seq++,
      type: 'text',
      timestamp: new Date(baseMs).toISOString(),
      data: { role: 'user', taskId, text: `User prompt #${num} talking about topic_${num}` }
    });
    events.push({
      id: `t_${num}`,
      sequence: seq++,
      type: 'tool_call',
      timestamp: new Date(baseMs + 5_000).toISOString(),
      data: {
        toolCallId: `tc_${num}`,
        name: 'read_file',
        status: 'completed',
        startedAt: new Date(baseMs + 5_000).toISOString(),
        completedAt: new Date(baseMs + 8_000).toISOString(),
        input: { path: `/workspace/mod_${num}.ts` },
        output: `ok_${num}`
      }
    });
    events.push({
      id: `a_${num}`,
      sequence: seq++,
      type: 'text',
      timestamp: new Date(baseMs + 15_000).toISOString(),
      data: { role: 'assistant', text: `Assistant reply #${num} explaining result_${num}` }
    });
  }
  const timeline = buildTimeline(events, tasks);
  const sections = buildTimelineSections(timeline, tasks);
  const turns = groupTimelineSections(sections);
  return collectSelectableTraceItems(turns, { assistantLabel: 'Codex', locale: 'zh-CN' });
}

function createFakeTimelineContainer(options: {
  turnCount: number;
  containerTop?: number;
  clientHeight?: number;
  initialScrollTop: number;
  shareSelectMode: boolean;
}) {
  const doc = new MiniDocument();
  const container = doc.createElement('div');
  const containerTop = options.containerTop ?? 60;
  const clientHeight = options.clientHeight ?? 600;
  let shareSelectMode = options.shareSelectMode;

  container.clientHeight = clientHeight;
  container.scrollTop = options.initialScrollTop;
  container.rectProvider = () => ({ top: containerTop, bottom: containerTop + clientHeight, height: clientHeight });

  interface SectionSpec {
    turnId: string;
    sectionId: string;
    baseHeight: number;
    selectModeExtraHeight: number;
  }

  const turnHeaderHeight = 30; // 模拟多条目轮次插入的「选择本轮」勾选栏高度
  const specs: SectionSpec[] = [];
  for (let i = 1; i <= options.turnCount; i++) {
    const turnId = `turn-${i}`;
    specs.push({ turnId, sectionId: `event:u_${i}`, baseHeight: 72, selectModeExtraHeight: 20 });
    specs.push({ turnId, sectionId: `activity:act_${i}`, baseHeight: 56, selectModeExtraHeight: 16 });
    specs.push({ turnId, sectionId: `event:a_${i}`, baseHeight: 140, selectModeExtraHeight: 34 });
  }

  const rebuildDom = () => {
    container.childNodes = [];
    let cursorY = 32; // py-8
    const byTurn = new Map<string, SectionSpec[]>();
    for (const spec of specs) {
      const list = byTurn.get(spec.turnId) ?? [];
      list.push(spec);
      byTurn.set(spec.turnId, list);
    }

    for (const [turnId, turnSpecs] of byTurn) {
      const turnOuter = doc.createElement('div');
      if (shareSelectMode && turnSpecs.length > 1) {
        cursorY += turnHeaderHeight;
      }
      const turnStartY = cursorY;
      const turnEl = doc.createElement('div');
      turnEl.setAttribute('data-timeline-turn', turnId);

      for (const spec of turnSpecs) {
        const itemHeight = spec.baseHeight + (shareSelectMode ? spec.selectModeExtraHeight : 0);
        const rowPadTop = shareSelectMode ? 8 : 0; // my-0.5 + py-1.5
        const rowPadBottom = shareSelectMode ? 8 : 0;
        const sectionStartY = cursorY + rowPadTop;
        const sectionEl = doc.createElement('div');
        sectionEl.setAttribute('data-share-section-id', spec.sectionId);
        sectionEl.rectProvider = () => ({
          top: containerTop + sectionStartY - container.scrollTop,
          bottom: containerTop + sectionStartY + itemHeight - container.scrollTop,
          height: itemHeight
        });
        turnEl.appendChild(sectionEl);
        cursorY += rowPadTop + itemHeight + rowPadBottom + 12;
      }

      const turnEndY = cursorY;
      turnEl.rectProvider = () => ({
        top: containerTop + turnStartY - container.scrollTop,
        bottom: containerTop + turnEndY - container.scrollTop,
        height: turnEndY - turnStartY
      });
      turnOuter.appendChild(turnEl);
      container.appendChild(turnOuter);
      cursorY += 40; // mb-10
    }

    // 底部 padding：多选模式多出 pb-24（+64px）
    cursorY += shareSelectMode ? 96 : 32;
    container.scrollHeight = cursorY;
    // 模拟浏览器在 scrollHeight 缩小时自动钳制 scrollTop
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    if (container.scrollTop > maxScrollTop) {
      container.scrollTop = maxScrollTop;
    }
  };

  rebuildDom();

  return {
    container: container as unknown as HTMLElement,
    setShareSelectMode(next: boolean) {
      shareSelectMode = next;
      // 每次切换模式重建子节点，模拟 React renderSelectableSection 替换外层包装节点（旧 DOM 节点脱离文档）
      rebuildDom();
    },
    getSectionTop(sectionId: string): number {
      const el = (container as unknown as HTMLElement).querySelector<HTMLElement>(`[data-share-section-id="${sectionId}"]`);
      if (!el) throw new Error(`Missing section ${sectionId}`);
      return el.getBoundingClientRect().top;
    }
  };
}

describe('Issue #197: export image scroll anchor & focus restoration regressions', () => {
  let doc: MiniDocument;
  let host: MiniElement;
  let root: Root | null = null;
  let rafQueue: FrameRequestCallback[] = [];
  let prevGlobals: Record<string, unknown> = {};

  beforeEach(() => {
    doc = new MiniDocument();
    host = doc.createElement('div');
    doc.body.appendChild(host);
    rafQueue = [];
    const fakeWindow = new MiniEventTarget() as unknown as Record<string, unknown>;
    fakeWindow.document = doc;
    fakeWindow.HTMLIFrameElement = class HTMLIFrameElement {};
    fakeWindow.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    fakeWindow.cancelAnimationFrame = vi.fn();
    fakeWindow.setTimeout = globalThis.setTimeout.bind(globalThis);
    fakeWindow.clearTimeout = globalThis.clearTimeout.bind(globalThis);
    fakeWindow.HTMLElement = MiniElement;
    fakeWindow.Element = MiniElement;
    doc.defaultView = fakeWindow;

    const globalRef = globalThis as Record<string, unknown>;
    prevGlobals = {
      window: globalRef.window,
      document: globalRef.document,
      HTMLElement: globalRef.HTMLElement,
      HTMLIFrameElement: globalRef.HTMLIFrameElement,
      Element: globalRef.Element,
      Node: globalRef.Node,
      requestAnimationFrame: globalRef.requestAnimationFrame,
      cancelAnimationFrame: globalRef.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: globalRef.IS_REACT_ACT_ENVIRONMENT
    };
    globalRef.window = fakeWindow;
    globalRef.document = doc;
    globalRef.HTMLElement = MiniElement;
    globalRef.HTMLIFrameElement = fakeWindow.HTMLIFrameElement;
    globalRef.Element = MiniElement;
    globalRef.Node = MiniNode;
    globalRef.requestAnimationFrame = fakeWindow.requestAnimationFrame;
    globalRef.cancelAnimationFrame = fakeWindow.cancelAnimationFrame;
    globalRef.IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    const globalRef = globalThis as Record<string, unknown>;
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalRef[k];
      else globalRef[k] = v;
    }
  });

  it('positions VirtualSelectableList at middle/bottom trigger anchor on mount and never yanks back on subsequent toggles', () => {
    const items = buildSelectableItems(60); // 180 selectable rows
    expect(items).toHaveLength(180);
    const targetItem = items.find(item => item.id === 'event:a_40')!;
    const targetIndex = items.indexOf(targetItem);
    expect(targetIndex).toBe(119);

    const expectedScrollTop = computeVirtualListAnchorScrollTop({
      totalCount: items.length,
      anchorIndex: targetIndex,
      viewportHeight: SELECTABLE_LIST_VIEWPORT_HEIGHT,
      itemHeight: SELECTABLE_LIST_ROW_HEIGHT
    });
    expect(expectedScrollTop).toBe((targetIndex - 1) * SELECTABLE_LIST_ROW_HEIGHT);

    let setQueryExternal!: (q: string) => void;
    let toggleItemExternal!: (id: string) => void;
    let setItemsExternal!: (next: SelectableTraceItem[]) => void;

    function Harness() {
      const [query, setQuery] = useState('');
      const [selected, setSelected] = useState<Set<string>>(() => new Set(['event:u_40', 'event:a_40']));
      const [currentItems, setCurrentItems] = useState<SelectableTraceItem[]>(items);
      setQueryExternal = setQuery;
      setItemsExternal = setCurrentItems;
      toggleItemExternal = (id: string) => {
        setSelected(prev => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };
      const hasSearch = query.trim().length > 0;
      return createElement(VirtualSelectableList, {
        items: currentItems,
        selectedIds: selected,
        onToggle: item => toggleItemExternal(item.id),
        resetScrollKey: query.trim().toLowerCase(),
        initialAnchorTurnId: hasSearch ? undefined : targetItem.turnId,
        initialAnchorItemId: hasSearch ? undefined : targetItem.id,
        initialSelectedIds: hasSearch ? undefined : ['event:u_40', 'event:a_40'],
        ariaLabel: 'Selectable items'
      });
    }

    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(createElement(Harness));
    });

    const listEl = host.querySelector('[data-testid="share-multiselect-virtual-list"]')!;
    expect(listEl).not.toBeNull();
    // 1. 初次挂载即定位到触发消息（第 40 轮助手回复），绝不恒定回到 0
    expect(listEl.scrollTop).toBe(expectedScrollTop);
    expect(listEl.querySelector('[data-testid="share-multi-item-event:a_40"]')).not.toBeNull();
    expect(listEl.querySelector('[data-testid="share-multi-item-event:u_1"]')).toBeNull();

    // 2. 用户手动滚动到第 55 轮并勾选/取消勾选多项：严禁触发非预期回滚
    const userScrolledTop = 162 * SELECTABLE_LIST_ROW_HEIGHT;
    act(() => {
      listEl.scrollTop = userScrolledTop;
      listEl.dispatchEvent({ type: 'scroll', target: listEl, bubbles: false });
    });
    expect(listEl.scrollTop).toBe(userScrolledTop);
    expect(listEl.querySelector('[data-testid="share-multi-item-event:u_55"]')).not.toBeNull();

    act(() => {
      toggleItemExternal('event:u_55');
      toggleItemExternal('event:a_40');
    });
    expect(listEl.scrollTop).toBe(userScrolledTop);
    expect(listEl.querySelector('[data-testid="share-multi-item-event:u_55"]')).not.toBeNull();

    // 3. 输入搜索词时重置到顶部（0）；清空搜索词后恢复定位到锚点
    const filteredToTurn5 = items.filter(item => item.turnIndex === 4);
    act(() => {
      setItemsExternal(filteredToTurn5);
      setQueryExternal('result_5');
    });
    expect(listEl.scrollTop).toBe(0);
    expect(listEl.querySelector('[data-testid="share-multi-item-event:a_5"]')).not.toBeNull();

    act(() => {
      setItemsExternal(items);
      setQueryExternal('');
    });
    expect(listEl.scrollTop).toBe(expectedScrollTop);
    expect(listEl.querySelector('[data-testid="share-multi-item-event:a_40"]')).not.toBeNull();
  });

  it('clamps VirtualSelectableList cleanly at the bottom when triggered from the last turn', () => {
    const items = buildSelectableItems(60);
    const lastItem = items.at(-1)!;
    const expectedBottomTop = computeVirtualListAnchorScrollTop({
      totalCount: items.length,
      anchorIndex: items.length - 1,
      viewportHeight: SELECTABLE_LIST_VIEWPORT_HEIGHT,
      itemHeight: SELECTABLE_LIST_ROW_HEIGHT
    });
    expect(expectedBottomTop).toBe(items.length * SELECTABLE_LIST_ROW_HEIGHT - SELECTABLE_LIST_VIEWPORT_HEIGHT);

    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(createElement(VirtualSelectableList, {
        items,
        selectedIds: new Set([lastItem.id]),
        onToggle: () => undefined,
        resetScrollKey: '',
        initialAnchorTurnId: lastItem.turnId,
        initialSelectedIds: [lastItem.id],
        ariaLabel: 'Selectable items'
      }));
    });

    const listEl = host.querySelector('[data-testid="share-multiselect-virtual-list"]')!;
    expect(listEl.scrollTop).toBe(expectedBottomTop);
    expect(listEl.querySelector(`[data-testid="share-multi-item-${lastItem.id}"]`)).not.toBeNull();
  });

  it('compensates timeline scrollTop with 0px visual jump when entering and exiting shareSelectMode', () => {
    const sim = createFakeTimelineContainer({
      turnCount: 40,
      initialScrollTop: 7_200,
      shareSelectMode: false
    });

    // 找到当前视口内可见的中段消息（第 22 轮附近）
    const initialSnapshot = captureShareSelectScrollAnchor(sim.container);
    expect(initialSnapshot).not.toBeNull();
    const anchorSectionId = initialSnapshot!.sectionId!;
    expect(anchorSectionId).toBeTruthy();

    const topBeforeEnter = sim.getSectionTop(anchorSectionId);
    const scrollTopBeforeEnter = sim.container.scrollTop;

    // 1. 进入时间线多选模式（每轮插入勾选栏 + 每条高度增加 + DOM 包装重建）
    sim.setShareSelectMode(true);
    // 补偿前因为上方历史轮次累计增高，目标消息已严重向下偏移
    const rawDriftedTop = sim.getSectionTop(anchorSectionId);
    expect(rawDriftedTop - topBeforeEnter).toBeGreaterThan(1_000);

    const enterComp = compensateShareSelectScrollAnchor(sim.container, initialSnapshot!);
    expect(enterComp.applied).toBe(true);
    expect(sim.container.scrollTop).toBeGreaterThan(scrollTopBeforeEnter + 1_000);
    // 补偿后视觉位置偏移严格为 0px
    expect(Math.abs(sim.getSectionTop(anchorSectionId) - topBeforeEnter)).toBeLessThan(0.5);

    // 2. 退出时间线多选模式（勾选栏移除 + 高度收缩 + DOM 包装重建）
    const exitSnapshot = captureShareSelectScrollAnchor(sim.container, {
      preferredItemIds: [anchorSectionId]
    });
    expect(exitSnapshot?.sectionId).toBe(anchorSectionId);
    const topBeforeExit = sim.getSectionTop(anchorSectionId);

    sim.setShareSelectMode(false);
    const rawExitDriftedTop = sim.getSectionTop(anchorSectionId);
    expect(topBeforeExit - rawExitDriftedTop).toBeGreaterThan(1_000);

    const exitComp = compensateShareSelectScrollAnchor(sim.container, exitSnapshot!);
    expect(exitComp.applied).toBe(true);
    // 退出补偿后回到精确原位，视觉偏移严格为 0px
    expect(Math.abs(sim.getSectionTop(anchorSectionId) - topBeforeExit)).toBeLessThan(0.5);
    expect(Math.abs(sim.container.scrollTop - scrollTopBeforeEnter)).toBeLessThan(0.5);
  });

  it('anchors to the explicitly triggered visible message first, and brings offscreen dialog anchors into view when requested', () => {
    const sim = createFakeTimelineContainer({
      turnCount: 30,
      initialScrollTop: 4_500,
      shareSelectMode: false
    });

    // 找到视口中第二条可见消息，验证显式 anchorItemId 优先于首条可见消息
    const allSections = [...sim.container.querySelectorAll<HTMLElement>('[data-share-section-id]')];
    const containerRect = sim.container.getBoundingClientRect();
    const visibleSections = allSections.filter(el => {
      const r = el.getBoundingClientRect();
      return r.bottom > containerRect.top + 4 && r.top < containerRect.bottom - 4;
    });
    expect(visibleSections.length).toBeGreaterThanOrEqual(2);
    const secondVisibleId = visibleSections[1]!.getAttribute('data-share-section-id')!;

    const explicitSnap = captureShareSelectScrollAnchor(sim.container, {
      anchorItemId: secondVisibleId
    });
    expect(explicitSnap?.sectionId).toBe(secondVisibleId);
    const secondTopBefore = sim.getSectionTop(secondVisibleId);
    sim.setShareSelectMode(true);
    compensateShareSelectScrollAnchor(sim.container, explicitSnap!);
    expect(Math.abs(sim.getSectionTop(secondVisibleId) - secondTopBefore)).toBeLessThan(0.5);

    // 若从导出弹窗返回重新勾选且目标锚点（第 3 轮）不在当前视口内，scrollToOffscreenAnchor=true 会将其定位至视口中上部
    const offscreenSnap = captureShareSelectScrollAnchor(sim.container, {
      anchorItemId: 'event:a_3',
      scrollToOffscreenAnchor: true
    });
    expect(offscreenSnap?.sectionId).toBe('event:a_3');
    expect(offscreenSnap?.offsetFromContainerTop).toBe(Math.round(sim.container.clientHeight * 0.25));
    compensateShareSelectScrollAnchor(sim.container, offscreenSnap!);
    const broughtTop = sim.getSectionTop('event:a_3') - containerRect.top;
    expect(Math.abs(broughtTop - offscreenSnap!.offsetFromContainerTop)).toBeLessThan(0.5);
  });

  it('passes { preventScroll: true } when useModalFocusTrap focuses initial control and restores focus on unmount', () => {
    const triggerBtn = doc.createElement('button');
    doc.body.appendChild(triggerBtn);
    doc.activeElement = triggerBtn;

    let initialEl: MiniElement | null = null;
    function ModalHarness() {
      const panelRef = useRef<HTMLDivElement>(null);
      const initialRef = useRef<HTMLButtonElement>(null);
      useModalFocusTrap({
        panel: panelRef,
        initial: initialRef,
        dismissible: true,
        onDismiss: () => undefined
      });
      return createElement(
        'div',
        { ref: panelRef },
        createElement('button', {
          ref: (el: HTMLButtonElement | null) => {
            initialRef.current = el;
            initialEl = el as unknown as MiniElement | null;
          }
        }, 'Copy')
      );
    }

    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(createElement(ModalHarness));
    });

    // 挂载后的 rAF 初始聚焦必须带 preventScroll: true
    expect(rafQueue.length).toBeGreaterThan(0);
    act(() => {
      for (const cb of rafQueue.splice(0)) cb(16);
    });
    expect(initialEl).not.toBeNull();
    expect(initialEl!.focusCalls).toEqual([{ preventScroll: true }]);

    // 卸载还原焦点给触发按钮时必须带 preventScroll: true，防止拉动背后滚动容器
    act(() => {
      root!.unmount();
      root = null;
    });
    expect(triggerBtn.focusCalls).toEqual([{ preventScroll: true }]);
  });

  it('resolves anchor index priority cleanly and enforces SessionPane & ContextMenuProvider scroll-safety guards', () => {
    const items = buildSelectableItems(5);
    expect(resolveSelectableListAnchorIndex({ items: [] })).toBe(-1);
    expect(resolveSelectableListAnchorIndex({
      items,
      anchorItemId: 'event:a_4',
      selectedIds: new Set(['event:u_2']),
      anchorTurnId: items[0]!.turnId
    })).toBe(items.findIndex(i => i.id === 'event:a_4'));
    expect(resolveSelectableListAnchorIndex({
      items,
      anchorItemId: 'event:missing',
      selectedIds: ['event:u_3', 'event:a_5'],
      anchorTurnId: items[0]!.turnId
    })).toBe(items.findIndex(i => i.id === 'event:u_3'));
    expect(resolveSelectableListAnchorIndex({
      items,
      selectedIds: [],
      anchorTurnId: items.find(i => i.id === 'event:u_5')!.turnId
    })).toBe(items.findIndex(i => i.id === 'event:u_5'));
    expect(resolveSelectableListAnchorIndex({ items, anchorTurnId: 'turn-missing' })).toBe(0);

    const sessionPaneSrc = readFileSync(join(here, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).toContain('data-share-section-id={selectionId}');
    expect(sessionPaneSrc).toContain('captureShareSelectScrollAnchor');
    expect(sessionPaneSrc).toContain('compensateShareSelectScrollAnchor');
    expect(sessionPaneSrc).toContain('timelineScroll.pauseFollowing({ lockUntilUserScroll: true })');
    expect(sessionPaneSrc).toContain('const containOffscreen = turn.terminal && !isLastTurn && !isTurnSearchActive && !hasAnyInlineAnnotations;');

    const focusTrapSrc = readFileSync(join(here, 'useModalFocusTrap.ts'), 'utf8');
    expect(focusTrapSrc).toContain('restore.current?.focus({ preventScroll: true })');

    const contextMenuSrc = readFileSync(join(here, 'context-menu/ContextMenuProvider.tsx'), 'utf8');
    expect(contextMenuSrc).toContain('anchor.focus({ preventScroll: true })');
  });
});
