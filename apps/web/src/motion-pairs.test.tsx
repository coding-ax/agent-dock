import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExitGate } from './ExitGate';

const sourceDir = dirname(fileURLToPath(import.meta.url));

class MiniNode {
  nodeType: number;
  tagName = '';
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  textContent = '';
  ownerDocument: MiniDocument;

  constructor(nodeType: number, ownerDocument: MiniDocument, tagName = '') {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.tagName = tagName;
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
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

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

class MiniDocument {
  nodeType = 9;
  documentElement: MiniNode;
  body: MiniNode;
  activeElement: MiniNode | null = null;
  defaultView: unknown;

  constructor() {
    this.documentElement = new MiniNode(1, this, 'HTML');
    this.body = new MiniNode(1, this, 'BODY');
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniNode {
    return new MiniNode(1, this, tag.toUpperCase());
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, this);
    node.textContent = text;
    return node;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

function collectCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectCssFiles(full));
    else if (entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

function extractMediaBlock(css: string, needle: string): string {
  const blocks: string[] = [];
  let idx = css.indexOf(needle);
  while (idx >= 0) {
    const open = css.indexOf('{', idx);
    if (open < 0) break;
    let depth = 0;
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') {
        depth--;
        if (depth === 0) {
          blocks.push(css.slice(idx, i + 1));
          idx = css.indexOf(needle, i + 1);
          break;
        }
      }
    }
    if (depth !== 0) break;
  }
  return blocks.join('\n');
}

describe('G6: paired exit motion & reduced-motion coverage', () => {
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    vi.useFakeTimers();
    const doc = new MiniDocument();
    class FakeHTMLIFrameElement {}
    const win = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      document: doc,
      HTMLElement: MiniNode,
      Element: MiniNode,
      HTMLIFrameElement: FakeHTMLIFrameElement,
      Node: MiniNode
    };
    doc.defaultView = win;
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('HTMLElement', MiniNode);
    vi.stubGlobal('Element', MiniNode);
    vi.stubGlobal('HTMLIFrameElement', FakeHTMLIFrameElement);
    vi.stubGlobal('Node', MiniNode);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  });

  it('keeps ExitGate children mounted with data-closing for exact ms before unmounting (covering 135/180/220ms exit gates)', () => {
    for (const { label, ms } of [
      { label: 'DecisionInboxPanel', ms: 180 },
      { label: 'StewardInspector', ms: 180 },
      { label: 'tidyBanner', ms: 180 },
      { label: 'SheetHost', ms: 220 },
      { label: 'PhoneShellPush', ms: 180 },
      { label: 'ToastHost', ms: 135 }
    ]) {
      const container = (globalThis.document as unknown as MiniDocument).createElement('div');
      let root!: Root;
      act(() => {
        root = createRoot(container as unknown as Element);
        root.render(
          createElement(ExitGate, {
            open: true,
            ms,
            children: createElement('div', { 'data-testid': label }, label)
          })
        );
      });

      expect(container.childNodes.length).toBe(1);
      expect(container.childNodes[0]!.hasAttribute('data-closing')).toBe(false);

      // Transition open -> false: stays mounted with data-closing
      act(() => {
        root.render(
          createElement(ExitGate, {
            open: false,
            ms,
            children: null
          })
        );
      });

      expect(container.childNodes.length, `${label} must stay mounted during exit`).toBe(1);
      expect(container.childNodes[0]!.hasAttribute('data-closing'), `${label} must carry data-closing`).toBe(true);

      // Before ms expires: still mounted
      act(() => {
        vi.advanceTimersByTime(ms - 10);
      });
      expect(container.childNodes.length, `${label} must remain mounted before ${ms}ms`).toBe(1);

      // After ms expires: unmounted cleanly
      act(() => {
        vi.advanceTimersByTime(20);
      });
      expect(container.childNodes.length, `${label} must unmount after ${ms}ms`).toBe(0);

      act(() => root.unmount());
    }
  });

  it('wires ExitGate with paired [data-closing] animations on all 6 target surfaces', () => {
    const sessionPane = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPane).toMatch(/<ExitGate\s+open=\{!isPhoneShell && inboxEnabled && inboxOpen\}\s+ms=\{180\}>/);

    const workstreams = readFileSync(join(sourceDir, 'copilot-hub/WorkstreamsView.tsx'), 'utf8');
    expect(workstreams).toMatch(/<ExitGate\s+open=\{inspectorOpen\}\s+ms=\{180\}>/);

    const boardWs = readFileSync(join(sourceDir, 'board/BoardWorkspace.tsx'), 'utf8');
    expect(boardWs).toMatch(/<ExitGate\s+open=\{Boolean\(tidyBanner\)\}\s+ms=\{180\}>/);

    const sheetHost = readFileSync(join(sourceDir, 'mobile/SheetHost.tsx'), 'utf8');
    expect(sheetHost).toMatch(/<ExitGate\s+open=\{Boolean\(topFrame\)\}\s+ms=\{220\}>/);

    const phoneShell = readFileSync(join(sourceDir, 'mobile/PhoneShell.tsx'), 'utf8');
    expect(phoneShell).toMatch(/<ExitGate\s+open=\{Boolean\(topPush\)\}\s+ms=\{180\}>/);

    const toastTsx = readFileSync(join(sourceDir, 'Toast.tsx'), 'utf8');
    expect(toastTsx).toMatch(/<ExitGate\s+open=\{Boolean\(active\)\}\s+ms=\{TOAST_EXIT_MS\}>/);

    const hubCss = readFileSync(join(sourceDir, 'copilot-hub/copilot-hub.css'), 'utf8');
    expect(hubCss).toContain('[data-closing] .ui-inbox-dock');
    expect(hubCss).toContain('[data-closing] .ui-steward-drawer');

    const boardCss = readFileSync(join(sourceDir, 'board/board.css'), 'utf8');
    expect(boardCss).toContain('[data-closing] .ui-board-tidy-banner');

    const mobileCss = readFileSync(join(sourceDir, 'mobile/mobile-shell.css'), 'utf8');
    expect(mobileCss).toContain('[data-closing] .ui-phone-sheet');
    expect(mobileCss).toContain('[data-closing] .ui-phone-push-page');
  });

  it('covers all @keyframes ui-* names in motion.css reduced-motion block and bans box-shadow animations', () => {
    const motionCss = readFileSync(join(sourceDir, 'motion.css'), 'utf8');
    const reducedBlock = extractMediaBlock(motionCss, '@media (prefers-reduced-motion: reduce)');
    expect(reducedBlock.length).toBeGreaterThan(0);

    const keyframeNames = [...motionCss.matchAll(/@keyframes\s+(ui-[a-z0-9-]+)/g)].map(m => m[1]!);
    expect(keyframeNames.length).toBeGreaterThan(20);
    const uncovered = keyframeNames.filter(name => !reducedBlock.includes(name));
    expect(uncovered, `motion.css reduced-motion 块漏覆盖以下动画名：${uncovered.join(', ')}`).toEqual([]);

    // No box-shadow animation in ui-ai-flash-ring, ui-validation-flash-ring, or ui-note-highlight
    const aiBlock = extractMediaBlock(motionCss, '@keyframes ui-ai-flash-ring');
    const valBlock = extractMediaBlock(motionCss, '@keyframes ui-validation-flash-ring');
    expect(aiBlock).toContain('opacity');
    expect(aiBlock).not.toContain('box-shadow');
    expect(valBlock).toContain('opacity');
    expect(valBlock).not.toContain('box-shadow');
    const companionCss = readFileSync(join(sourceDir, 'companion/companion.css'), 'utf8');
    const noteBlock = extractMediaBlock(companionCss, '@keyframes ui-note-highlight');
    expect(noteBlock).toContain('opacity');
    expect(noteBlock).not.toContain('box-shadow');
  });

  it('forbids duplicate easing curve variables (--spring-*, --ease-out-quint, --m-ease/spring/swift) outside motion.css', () => {
    const forbiddenCurveDecl = /--(?:spring-[a-z0-9-]+|ease-out-quint|m-(?:ease|spring|swift))\s*:/g;
    const offenders: string[] = [];
    for (const file of collectCssFiles(sourceDir)) {
      const rel = relative(sourceDir, file);
      if (rel === 'motion.css') continue;
      const content = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of content.matchAll(forbiddenCurveDecl)) {
        const line = content.slice(0, m.index).split('\n').length;
        offenders.push(`${rel}:${line} (${m[0]})`);
      }
    }
    expect(offenders, `motion.css 之外不应再定义私有缓动变量：\n${offenders.join('\n')}`).toEqual([]);
  });
});
