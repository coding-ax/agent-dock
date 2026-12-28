import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isUploadAbortError, uploadSessionFile, type ComposerReference } from './composer-utils';
import { I18nProvider, resetLocaleForTest, setLocalePreference } from './i18n';
import { ShellModeContext } from './mobile/shell-mode';

vi.mock('./HoverTooltip', () => ({
  TooltipProvider: ({ children }: { children: unknown }) => children,
  HoverTooltip: ({ content, children }: { content?: unknown; children: unknown }) =>
    createElement('span', { 'data-hover-tooltip': typeof content === 'string' ? content : '' }, children as never)
}));

import { TooltipProvider } from './HoverTooltip';

let latestEditorProps: {
  onKeydown?: (event: KeyboardEvent) => boolean;
  onFiles?: (files: File[]) => void;
  value?: string;
} = {};

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: (props: {
    onKeydown?: (event: KeyboardEvent) => boolean;
    onFiles?: (files: File[]) => void;
    value?: string;
  }) => {
    latestEditorProps = props;
    return createElement('div', { 'data-testid': 'composer-editor-mock' });
  }
}));

vi.mock('./AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import { Composer } from './Composer';
import { InlineAnnotationEditor } from './InlineAnnotationEditor';

// ---- Minimal DOM harness so React 19 createRoot + click/keyboard events run deterministically in Node ----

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
    if (!event.target) event.target = this;
    if (typeof event.preventDefault !== 'function') {
      event.preventDefault = () => { event.defaultPrevented = true; };
    }
    if (typeof event.stopPropagation !== 'function') {
      event.stopPropagation = () => { event.cancelBubble = true; };
    }
    let cur: MiniEventTarget | null = this;
    const bubbles = event.bubbles ?? true;
    while (cur) {
      const set = cur.listeners.get(event.type);
      if (set) {
        event.currentTarget = cur;
        for (const listener of [...set]) {
          listener(event);
        }
      }
      if (!bubbles || event.cancelBubble) break;
      if (cur instanceof MiniNode) {
        cur = cur.parentNode ?? (cur === cur.ownerDocument.documentElement ? cur.ownerDocument : null);
      } else {
        break;
      }
    }
    return !event.defaultPrevented;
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

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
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

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  set textContent(value: string) {
    this.childNodes = value ? [this.ownerDocument.createTextNode(value)] : [];
  }

  get textContent(): string {
    return this.childNodes.map(c => c.textContent).join('');
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.data = text;
  }
  get nodeValue(): string { return this.data; }
  set nodeValue(val: string) { this.data = val; }
  override get textContent(): string { return this.data; }
  override set textContent(val: string) { this.data = val; }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  disabled = false;
  value = '';
  scrollHeight = 40;
  selectionStart = 0;

  constructor(tag: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tag.toUpperCase();
  }

  get className(): string { return this.attrs.get('class') ?? ''; }
  set className(val: string) { this.attrs.set('class', val); }
  get nodeName(): string { return this.tagName; }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent({ type: 'focusin', bubbles: true });
  }

  attachEvent(): void {}
  detachEvent(): void {}

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }

  setSelectionRange(start: number): void {
    this.selectionStart = start;
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 };
  }

  closest(): null { return null; }

  click(): void {
    if (this.disabled || this.hasAttribute('disabled')) return;
    this.dispatchEvent({ type: 'click', bubbles: true });
  }
}

class MiniDocument extends MiniEventTarget {
  nodeType = 9;
  documentElement: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;
  defaultView: unknown = null;
  oninput: unknown = null;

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
}

function findAll(root: MiniNode, predicate: (el: MiniElement) => boolean): MiniElement[] {
  const result: MiniElement[] = [];
  const walk = (node: MiniNode) => {
    if (node instanceof MiniElement && predicate(node)) result.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return result;
}

function findByTestId(root: MiniNode, testId: string): MiniElement | undefined {
  return findAll(root, el => el.getAttribute('data-testid') === testId)[0];
}

function findAllByTestId(root: MiniNode, testId: string): MiniElement[] {
  return findAll(root, el => el.getAttribute('data-testid') === testId);
}

interface DeferredUpload {
  signal?: AbortSignal;
  filename: string;
  resolve(payload: { path: string; url: string; filename: string; originalName?: string }): void;
  reject(error: unknown): void;
  resolveHttpError(status: number, message: string): void;
}

function createMockFetchQueue() {
  const queue: DeferredUpload[] = [];
  const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    const headers = init?.headers as Record<string, string> | undefined;
    const filename = headers?.['X-Upload-Filename']
      ? decodeURIComponent(headers['X-Upload-Filename'])
      : 'unknown';

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      queue.push({
        signal,
        filename,
        resolve: payload => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve({
            ok: true,
            status: 200,
            json: async () => payload
          } as Response);
        },
        reject: error => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
        resolveHttpError: (status, message) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve({
            ok: false,
            status,
            json: async () => ({ error: { message } })
          } as Response);
        }
      });
    });
  });

  return { queue, fetchMock };
}

function makeFakeFile(name: string, type = 'image/png'): File {
  const blob = new Blob(['fake-image-bytes'], { type });
  return Object.assign(blob, { name, lastModified: Date.now() }) as unknown as File;
}

const CJK_RE = /[\u4e00-\u9fff]/;

describe('uploadSessionFile & isUploadAbortError', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forwards AbortSignal to fetch and rejects with AbortError when aborted', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    const promise = uploadSessionFile('ses_abort', makeFakeFile('demo.png'), { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queue).toHaveLength(1);
    expect(queue[0]!.signal).toBe(controller.signal);

    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(isUploadAbortError(new DOMException('Aborted', 'AbortError'))).toBe(true);
    expect(isUploadAbortError(new Error('network down'), controller.signal)).toBe(true);
    expect(isUploadAbortError(new Error('network down'))).toBe(false);
  });

  it('aborts immediately without calling fetch if signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();

    await expect(
      uploadSessionFile('ses_preaborted', makeFakeFile('demo.png'), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Composer upload cancellation & send guard (Issue #210)', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;

  beforeEach(() => {
    latestEditorProps = {};
    doc = new MiniDocument();
    const win = new MiniEventTarget() as MiniEventTarget & Record<string, unknown>;
    win.document = doc;
    win.innerWidth = 1280;
    win.innerHeight = 800;
    win.HTMLIFrameElement = class HTMLIFrameElement {};
    win.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    win.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
    win.cancelAnimationFrame = (id: number) => clearTimeout(id);
    win.setTimeout = setTimeout;
    win.clearTimeout = clearTimeout;
    win.navigator = { userAgent: 'Mac OS X', platform: 'MacIntel' };
    doc.defaultView = win;

    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('HTMLIFrameElement', win.HTMLIFrameElement);
    vi.stubGlobal('Node', MiniNode);
    vi.stubGlobal('Element', MiniElement);
    vi.stubGlobal('HTMLElement', MiniElement);
    vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

    container = doc.createElement('div');
    doc.body.appendChild(container);
    setLocalePreference('zh-CN', { syncServer: false });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.unstubAllGlobals();
    resetLocaleForTest('system', 'zh-CN');
  });

  function mountStatefulComposer(options: {
    sessionId?: string;
    state?: string;
    mode?: 'queue' | 'interrupt';
    initialValue?: string;
    initialReferences?: ComposerReference[];
    locale?: 'zh-CN' | 'en-US';
    shellMode?: 'desktop' | 'phone';
    onSubmit?: (value: string, refs: ComposerReference[]) => void;
    onAttachFile?: (file: File | Blob, opts?: { signal?: AbortSignal }) => Promise<ComposerReference | void>;
    onUploadingChange?: (uploading: boolean) => void;
  } = {}) {
    const submitted: Array<{ value: string; references: ComposerReference[] }> = [];
    let latestRefs: ComposerReference[] = options.initialReferences ?? [];
    let setExternalSessionId: ((id: string) => void) | undefined;
    let setExternalState: ((state: string) => void) | undefined;

    function Harness() {
      const [sessionId, setSessionId] = useState(options.sessionId ?? 'ses_upload_1');
      const [state, setState] = useState(options.state ?? 'idle');
      const [value, setValue] = useState(options.initialValue ?? '朋友，mac 的长这样');
      const [references, setReferences] = useState<ComposerReference[]>(options.initialReferences ?? []);
      const [mode, setMode] = useState<'queue' | 'interrupt'>(options.mode ?? 'queue');
      setExternalSessionId = setSessionId;
      setExternalState = setState;
      latestRefs = references;

      return createElement(
        I18nProvider,
        { locale: options.locale ?? 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(
            ShellModeContext.Provider,
            { value: options.shellMode ?? 'desktop' },
            createElement(Composer, {
              sessionId,
              state,
              value,
              references,
              sending: false,
              mode,
              queuedTasks: [],
              skills: [],
              models: [],
              reasoningEfforts: [],
              advertisedCommands: [],
              modelReadiness: { kind: 'ready' },
              switchingModel: false,
              switchingReasoningEffort: false,
              refreshingModels: false,
              onAttachFile: options.onAttachFile,
              onUploadingChange: options.onUploadingChange,
              onChange: setValue,
              onReferencesChange: next => {
                setReferences(curr => {
                  const resolved = typeof next === 'function' ? next(curr) : next;
                  latestRefs = resolved;
                  return resolved;
                });
              },
              onModeChange: setMode,
              onSubmit: val => {
                submitted.push({ value: val, references: latestRefs });
                options.onSubmit?.(val, latestRefs);
              },
              onInterrupt: () => undefined,
              onCancelQueued: () => undefined,
              onSteerQueued: () => undefined,
              onEditQueued: () => undefined,
              onModelChange: () => undefined,
              onReasoningEffortChange: () => undefined,
              onRefreshModels: () => undefined
            })
          )
        )
      );
    }

    if (options.locale) setLocalePreference(options.locale, { syncServer: false });

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(createElement(Harness));
    });

    return {
      submitted,
      getReferences: () => latestRefs,
      setSessionId: async (next: string) => {
        await act(async () => {
          setExternalSessionId?.(next);
        });
      },
      setState: async (next: string) => {
        await act(async () => {
          setExternalState?.(next);
        });
      }
    };
  }

  it('blocks send button and Enter while uploading, cancels cleanly with AbortSignal without error or orphan chip, and restores send immediately', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);
    const uploadingStates: boolean[] = [];

    const harness = mountStatefulComposer({
      initialValue: '朋友，mac 的长这样',
      onUploadingChange: active => uploadingStates.push(active)
    });

    // Before upload: send button is enabled
    const sendBtnBefore = findByTestId(container, 'composer-send-trigger')!;
    expect(sendBtnBefore.disabled).toBe(false);
    expect(sendBtnBefore.getAttribute('aria-label')).toBe('发送消息');

    // Start upload
    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('image.png')]);
    });

    expect(queue).toHaveLength(1);
    expect(queue[0]!.signal?.aborted).toBe(false);
    expect(uploadingStates.at(-1)).toBe(true);

    // Upload status row with cancel button is visible
    const items = findAllByTestId(container, 'composer-uploading-item');
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain('正在上传 image.png…');

    const cancelBtn = findByTestId(container, 'composer-upload-cancel')!;
    expect(cancelBtn.getAttribute('aria-label')).toBe('取消上传 image.png');
    expect((cancelBtn.parentNode as MiniElement | null)?.getAttribute('data-hover-tooltip')).toBe('取消上传');

    // Send button is disabled with clear reason; clicking and Enter both blocked
    const sendBtnUploading = findByTestId(container, 'composer-send-trigger')!;
    expect(sendBtnUploading.disabled).toBe(true);
    expect(sendBtnUploading.getAttribute('data-blocked-reason')).toBe('uploading');
    expect(sendBtnUploading.getAttribute('aria-label')).toBe('附件上传中，完成后可发送');
    expect(((sendBtnUploading.parentNode as MiniElement | null)?.parentNode as MiniElement | null)?.getAttribute('data-hover-tooltip'))
      .toBe('附件上传中，完成后可发送');

    await act(async () => {
      sendBtnUploading.click();
      const handled = latestEditorProps.onKeydown?.({ key: 'Enter' } as KeyboardEvent);
      expect(handled).toBe(true);
    });
    expect(harness.submitted).toHaveLength(0);

    // Click cancel -> aborts fetch signal, clears uploading row, no error banner, no orphan chip
    await act(async () => {
      cancelBtn.click();
    });

    expect(queue[0]!.signal?.aborted).toBe(true);
    expect(findAllByTestId(container, 'composer-uploading-item')).toHaveLength(0);
    expect(findByTestId(container, 'composer-uploading-list')).toBeUndefined();
    expect(container.textContent).not.toContain('文件上传失败');
    expect(harness.getReferences()).toEqual([]);
    expect(uploadingStates.at(-1)).toBe(false);

    // Even if server somehow tried to resolve late, no orphan chip is ever added
    await act(async () => {
      queue[0]!.resolve({
        path: '/tmp/.agentdock/uploads/ses_upload_1/late.png',
        url: '/api/sessions/ses_upload_1/uploads/late.png',
        filename: 'late.png',
        originalName: 'image.png'
      });
    });
    expect(harness.getReferences()).toEqual([]);

    // Send button immediately restores and Enter submits normally
    const sendBtnAfter = findByTestId(container, 'composer-send-trigger')!;
    expect(sendBtnAfter.disabled).toBe(false);
    expect(sendBtnAfter.getAttribute('aria-label')).toBe('发送消息');

    await act(async () => {
      latestEditorProps.onKeydown?.({ key: 'Enter' } as KeyboardEvent);
    });
    expect(harness.submitted).toEqual([{ value: '朋友，mac 的长这样', references: [] }]);
  });

  it('tracks duplicate concurrent filenames independently: cancelling one keeps the other alive and submits with the completed attachment', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);

    const harness = mountStatefulComposer({ initialValue: '帮我对比两张图' });

    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('image.png'), makeFakeFile('image.png')]);
    });

    expect(queue).toHaveLength(2);
    const items = findAllByTestId(container, 'composer-uploading-item');
    expect(items).toHaveLength(2);
    const id1 = items[0]!.getAttribute('data-upload-id');
    const id2 = items[1]!.getAttribute('data-upload-id');
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);

    // Cancel ONLY the first duplicate image.png
    const cancelButtons = findAllByTestId(container, 'composer-upload-cancel');
    expect(cancelButtons).toHaveLength(2);
    await act(async () => {
      cancelButtons[0]!.click();
    });

    expect(queue[0]!.signal?.aborted).toBe(true);
    expect(queue[1]!.signal?.aborted).toBe(false);

    // Second upload is still running, so Send MUST stay disabled
    const remainingItems = findAllByTestId(container, 'composer-uploading-item');
    expect(remainingItems).toHaveLength(1);
    expect(remainingItems[0]!.getAttribute('data-upload-id')).toBe(id2);
    expect(findByTestId(container, 'composer-send-trigger')!.disabled).toBe(true);

    await act(async () => {
      latestEditorProps.onKeydown?.({ key: 'Enter' } as KeyboardEvent);
    });
    expect(harness.submitted).toHaveLength(0);

    // Resolve the second upload -> chip added, uploading cleared, send unlocked with completed attachment
    await act(async () => {
      queue[1]!.resolve({
        path: '/tmp/.agentdock/uploads/ses_upload_1/second-image.png',
        url: '/api/sessions/ses_upload_1/uploads/second-image.png',
        filename: 'second-image.png',
        originalName: 'image.png'
      });
    });

    expect(findAllByTestId(container, 'composer-uploading-item')).toHaveLength(0);
    expect(container.textContent).not.toContain('文件上传失败');
    expect(harness.getReferences()).toHaveLength(1);
    expect(harness.getReferences()[0]!.value).toBe('/tmp/.agentdock/uploads/ses_upload_1/second-image.png');

    const sendBtn = findByTestId(container, 'composer-send-trigger')!;
    expect(sendBtn.disabled).toBe(false);

    await act(async () => {
      sendBtn.click();
    });
    expect(harness.submitted).toHaveLength(1);
    expect(harness.submitted[0]!.value).toBe('帮我对比两张图');
    expect(harness.submitted[0]!.references.map(r => r.value)).toEqual([
      '/tmp/.agentdock/uploads/ses_upload_1/second-image.png'
    ]);
  });

  it('blocks busy session queue and interrupt send branches while uploading and unlocks immediately once finished', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);

    const harness = mountStatefulComposer({
      state: 'thinking',
      mode: 'queue',
      initialValue: '排队附上截图'
    });

    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('busy.png')]);
    });

    expect(findByTestId(container, 'composer-send-mode-toggle')).toBeTruthy();
    expect(findByTestId(container, 'composer-send-trigger')!.disabled).toBe(true);

    await act(async () => {
      latestEditorProps.onKeydown?.({ key: 'Enter' } as KeyboardEvent);
    });
    expect(harness.submitted).toHaveLength(0);

    await act(async () => {
      queue[0]!.resolve({
        path: '/tmp/.agentdock/uploads/ses_upload_1/busy.png',
        url: '/api/sessions/ses_upload_1/uploads/busy.png',
        filename: 'busy.png',
        originalName: 'busy.png'
      });
    });

    expect(findByTestId(container, 'composer-send-trigger')!.disabled).toBe(false);
    await act(async () => {
      latestEditorProps.onKeydown?.({ key: 'Enter' } as KeyboardEvent);
    });
    expect(harness.submitted).toHaveLength(1);
    expect(harness.submitted[0]!.references).toHaveLength(1);
  });

  it('aborts in-flight uploads on sessionId switch and on unmount without leaking orphan chips', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);
    const uploadingStates: boolean[] = [];

    const harness = mountStatefulComposer({
      sessionId: 'ses_a',
      onUploadingChange: active => uploadingStates.push(active)
    });

    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('a.png')]);
    });
    expect(queue).toHaveLength(1);
    expect(queue[0]!.signal?.aborted).toBe(false);

    // Switch sessionId -> aborts ses_a upload and clears state
    await harness.setSessionId('ses_b');
    expect(queue[0]!.signal?.aborted).toBe(true);
    expect(findAllByTestId(container, 'composer-uploading-item')).toHaveLength(0);
    expect(harness.getReferences()).toEqual([]);

    // Start upload in ses_b, then unmount -> aborts ses_b upload
    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('b.png')]);
    });
    expect(queue).toHaveLength(2);
    expect(queue[1]!.signal?.aborted).toBe(false);

    await act(async () => {
      root!.unmount();
      root = null;
    });
    expect(queue[1]!.signal?.aborted).toBe(true);
    expect(uploadingStates.at(-1)).toBe(false);
  });

  it('prevents orphan chip even when custom onAttachFile ignores AbortSignal and resolves late', async () => {
    let resolveAttach: ((ref: ComposerReference) => void) | undefined;
    let receivedSignal: AbortSignal | undefined;

    const harness = mountStatefulComposer({
      onAttachFile: (_file, opts) => {
        receivedSignal = opts?.signal;
        return new Promise<ComposerReference>(resolve => {
          resolveAttach = resolve;
        });
      }
    });

    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('draft.png')]);
    });
    expect(receivedSignal?.aborted).toBe(false);
    expect(findByTestId(container, 'composer-send-trigger')!.disabled).toBe(true);

    // Cancel while custom uploader is in flight
    await act(async () => {
      findByTestId(container, 'composer-upload-cancel')!.click();
    });
    expect(receivedSignal?.aborted).toBe(true);
    expect(findAllByTestId(container, 'composer-uploading-item')).toHaveLength(0);

    // Custom uploader resolves anyway after cancellation -> must NOT add orphan chip
    await act(async () => {
      resolveAttach?.({ id: 'draft-1', kind: 'image', label: 'draft.png', value: 'draft-1' });
    });
    expect(harness.getReferences()).toEqual([]);
    expect(container.textContent).not.toContain('文件上传失败');
  });

  it('still shows upload error banner for real server errors (distinct from silent cancellation)', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      mountStatefulComposer({ initialValue: '测试错误' });

      await act(async () => {
        latestEditorProps.onFiles?.([makeFakeFile('too-large.png')]);
      });

      await act(async () => {
        queue[0]!.resolveHttpError(413, '文件过大');
      });

      expect(findAllByTestId(container, 'composer-uploading-item')).toHaveLength(0);
      expect(container.textContent).toContain('文件上传失败：文件过大');
      expect(findByTestId(container, 'composer-send-trigger')!.disabled).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('supports cancel button and send guard in Phone Shell (390px) and en-US locale with zero CJK leaks', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);

    mountStatefulComposer({
      shellMode: 'phone',
      locale: 'en-US',
      initialValue: 'Check this screenshot'
    });

    await act(async () => {
      latestEditorProps.onFiles?.([makeFakeFile('mobile.png')]);
    });

    const list = findByTestId(container, 'composer-uploading-list')!;
    expect(list.textContent).toContain('Uploading mobile.png…');
    expect(CJK_RE.test(list.textContent)).toBe(false);

    const cancelBtn = findByTestId(container, 'composer-upload-cancel')!;
    expect(cancelBtn.getAttribute('aria-label')).toBe('Cancel upload mobile.png');
    expect(CJK_RE.test(cancelBtn.getAttribute('aria-label') ?? '')).toBe(false);

    const phoneSendBtn = findByTestId(container, 'phone-composer-send-btn')!;
    expect(phoneSendBtn.disabled).toBe(true);
    expect(phoneSendBtn.getAttribute('data-blocked-reason')).toBe('uploading');
    expect(phoneSendBtn.getAttribute('aria-label')).toBe('Uploading attachments — wait until finished to send');
    expect(CJK_RE.test(phoneSendBtn.getAttribute('aria-label') ?? '')).toBe(false);

    await act(async () => {
      cancelBtn.click();
    });

    expect(queue[0]!.signal?.aborted).toBe(true);
    expect(findByTestId(container, 'composer-uploading-list')).toBeUndefined();
    expect(findByTestId(container, 'phone-composer-send-btn')!.disabled).toBe(false);
  });

  it('supports upload cancellation and guards Done / Cmd+Enter in InlineAnnotationEditor', async () => {
    const { queue, fetchMock } = createMockFetchQueue();
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient();
    const onDone = vi.fn();
    const onSubmitAll = vi.fn();
    const onAddReference = vi.fn();

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            I18nProvider,
            { locale: 'zh-CN' },
            createElement(
              TooltipProvider,
              null,
              createElement(InlineAnnotationEditor, {
                sessionId: 'ses_annot',
                draft: { id: 'q1', excerpt: 'quoted snippet', reply: '批注内容', references: [] },
                index: 0,
                total: 1,
                variant: 'inline',
                autoFocus: false,
                skills: [],
                advertisedCommands: [],
                workstreams: [],
                onUpdateDraft: () => undefined,
                onAddReference,
                onRemoveReference: () => undefined,
                onDone,
                onDelete: () => undefined,
                onJumpToComposer: () => undefined,
                onSubmitAll
              })
            )
          )
        )
      );
    });

    const textarea = findByTestId(container, 'inline-annotation-input')!;
    const file = makeFakeFile('annot.png');

    await act(async () => {
      textarea.dispatchEvent({
        type: 'paste',
        bubbles: true,
        clipboardData: {
          items: [{ kind: 'file', getAsFile: () => file }]
        }
      });
    });

    expect(queue).toHaveLength(1);
    const uploadingItems = findAllByTestId(container, 'inline-annotation-uploading-item');
    expect(uploadingItems).toHaveLength(1);
    expect(uploadingItems[0]!.textContent).toContain('正在上传 annot.png…');

    // Done button disabled while uploading, Cmd+Enter blocked
    const doneBtn = findByTestId(container, 'inline-annotation-done')!;
    expect(doneBtn.disabled).toBe(true);

    textarea.focus();
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true });
    });
    expect(onDone).not.toHaveBeenCalled();
    expect(onSubmitAll).not.toHaveBeenCalled();

    // Cancel upload -> aborts signal, no orphan reference, Done and Cmd+Enter re-enabled
    const cancelBtn = findByTestId(container, 'inline-annotation-upload-cancel')!;
    await act(async () => {
      cancelBtn.click();
    });

    expect(queue[0]!.signal?.aborted).toBe(true);
    expect(findAllByTestId(container, 'inline-annotation-uploading-item')).toHaveLength(0);
    expect(onAddReference).not.toHaveBeenCalled();
    expect(findByTestId(container, 'inline-annotation-done')!.disabled).toBe(false);

    textarea.focus();
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true });
    });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onSubmitAll).toHaveBeenCalledTimes(1);
  });
});
