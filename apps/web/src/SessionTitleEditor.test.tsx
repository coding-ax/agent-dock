import { act, createElement, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from './api';

const setSessionTitleMock = vi.fn<
  (id: string, title: string | null) => Promise<Session>
>();
const setQueryDataMock = vi.fn();

type InputMockProps = {
  autoFocus?: boolean;
  value?: string;
  placeholder?: string;
  maxLength?: number;
  disabled?: boolean;
  status?: 'error';
  'aria-label'?: string;
  className?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onKeyDown?: (event: { key: string; preventDefault(): void; stopPropagation(): void }) => void;
  onBlur?: () => void;
};

let lastInputProps: InputMockProps | null = null;
let inputFocusCalls = 0;

vi.mock('./api', () => ({
  api: {
    setSessionTitle: (id: string, title: string | null) => setSessionTitleMock(id, title)
  }
}));

vi.mock('./i18n', () => ({
  useBi: () => (zh: string) => zh
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    setQueryData: setQueryDataMock
  }),
  useMutation: ({
    mutationFn,
    onSuccess,
    onError
  }: {
    mutationFn: (title: string | null) => Promise<Session>;
    onSuccess?: (result: Session) => void;
    onError?: () => void;
  }) => {
    const [state, setState] = useState<{ isPending: boolean; error: unknown }>({
      isPending: false,
      error: undefined
    });
    return {
      isPending: state.isPending,
      error: state.error,
      reset: () => setState({ isPending: false, error: undefined }),
      mutate: (value: string | null) => {
        setState({ isPending: true, error: undefined });
        void mutationFn(value).then(
          result => {
            setState({ isPending: false, error: undefined });
            onSuccess?.(result);
          },
          error => {
            setState({ isPending: false, error });
            onError?.();
          }
        );
      }
    };
  }
}));

vi.mock('antd', () => ({
  Input: (props: InputMockProps) => {
    lastInputProps = props;
    useEffect(() => {
      if (props.autoFocus) inputFocusCalls += 1;
    }, []);
    return createElement('input', {
      'data-testid': 'rename-input',
      'aria-label': props['aria-label'],
      'data-autofocus': props.autoFocus ? 'true' : 'false',
      'data-status': props.status ?? '',
      value: props.value ?? '',
      disabled: props.disabled,
      onChange: props.onChange,
      onKeyDown: props.onKeyDown,
      onBlur: props.onBlur
    });
  }
}));

import { SessionTitleEditor } from './SessionTitleEditor';

type MiniListener = (event: unknown) => void;

class MiniNode {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument | null = null;
  private listeners = new Map<string, Set<MiniListener>>();

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, before: MiniNode | null): MiniNode {
    if (!before) return this.appendChild(child);
    const idx = this.childNodes.indexOf(before);
    if (idx === -1) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type: string, listener: MiniListener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: MiniListener) {
    this.listeners.get(type)?.delete(listener);
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string) {
    super(3);
    this.nodeValue = text;
  }
  get textContent(): string {
    return this.nodeValue;
  }
  set textContent(value: string) {
    this.nodeValue = value;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  attributes = new Map<string, string>();
  value = '';
  disabled = false;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  style: Record<string, string> = {};

  constructor(tagName: string) {
    super(1);
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this.childNodes
      .map(child => (child instanceof MiniText ? child.nodeValue : (child as MiniElement).textContent ?? ''))
      .join('');
  }

  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(new MiniText(value));
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'value') this.value = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  querySelector(selector: string): MiniElement | null {
    for (const child of this.childNodes) {
      if (!(child instanceof MiniElement)) continue;
      if (selector === 'input' && child.tagName === 'INPUT') return child;
      if (selector === 'span' && child.tagName === 'SPAN') return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  focus() {}
  blur() {}
}

class MiniDocument extends MiniNode {
  documentElement = new MiniElement('html');
  body = new MiniElement('body');
  defaultView: Record<string, unknown> = {};
  activeElement: MiniElement | null = null;

  constructor() {
    super(9);
    this.ownerDocument = this;
    this.documentElement.ownerDocument = this;
    this.body.ownerDocument = this;
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement {
    const el = new MiniElement(tag);
    el.ownerDocument = this;
    return el;
  }

  createElementNS(_ns: string, tag: string): MiniElement {
    return this.createElement(tag);
  }

  createTextNode(text: string): MiniText {
    const node = new MiniText(text);
    node.ownerDocument = this;
    return node;
  }
}

const baseSession: Session = {
  id: 'ses_rename_1',
  agentId: 'codex',
  state: 'idle',
  cwd: '/Users/me/repo',
  title: '原始标题',
  customTitle: '原始标题',
  runId: 'run_1',
  createdAt: '2026-12-28T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z'
};

describe('SessionTitleEditor renameRequest lifecycle (Issue #208)', () => {
  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setSessionTitleMock.mockReset();
    setQueryDataMock.mockReset();
    lastInputProps = null;
    inputFocusCalls = 0;

    doc = new MiniDocument();
    container = doc.createElement('div');
    doc.body.appendChild(container);
    const fakeWindow: Record<string, unknown> = {
      document: doc,
      HTMLIFrameElement: class HTMLIFrameElement {},
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    doc.defaultView = fakeWindow;

    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('HTMLElement', MiniElement);
    vi.stubGlobal('Element', MiniElement);
    vi.stubGlobal('Node', MiniElement);
    vi.stubGlobal('Text', MiniText);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function flushMicrotasks() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function mountAppHarness(initialSession: Session = baseSession) {
    let controls!: {
      triggerRename(sessionId: string): void;
      switchView(next: 'time' | 'project'): void;
      updateSession(next: Session): void;
      getState(): { view: 'time' | 'project'; renameRequest?: { sessionId: string; nonce: number } };
    };

    function Harness() {
      const [view, setView] = useState<'time' | 'project'>('time');
      const [session, setSession] = useState<Session>(initialSession);
      const [renameRequest, setRenameRequest] = useState<{ sessionId: string; nonce: number }>();
      const nonceRef = useRef(0);

      controls = {
        triggerRename: (sessionId: string) => {
          setRenameRequest({ sessionId, nonce: (nonceRef.current += 1) });
        },
        switchView: (next: 'time' | 'project') => setView(next),
        updateSession: (next: Session) => setSession(next),
        getState: () => ({ view, renameRequest })
      };

      const handleEditRequestHandled = (nonce: number) => {
        setRenameRequest(current => (
          current?.sessionId === session.id && current.nonce === nonce
            ? undefined
            : current
        ));
      };

      // key={view} 模拟时间视图 / 项目视图切换触发 SessionRow / SessionTitleEditor 重新挂载。
      return createElement(SessionTitleEditor, {
        key: `${view}:${session.id}`,
        session,
        label: session.title ?? session.agentId,
        nameClassName: 'title',
        editRequest: renameRequest?.sessionId === session.id ? renameRequest.nonce : undefined,
        onEditRequestHandled: handleEditRequestHandled
      });
    }

    root = createRoot(container as unknown as HTMLElement);
    return {
      render: async () => {
        await act(async () => {
          root!.render(createElement(Harness));
        });
      },
      getControls: () => controls
    };
  }

  it('Enter 保存后切换时间/项目视图不再自动弹出输入框，且支持连续第二次右键重命名', async () => {
    setSessionTitleMock.mockImplementation(async (id, title) => ({
      ...baseSession,
      id,
      title: title ?? undefined,
      customTitle: title ?? undefined
    }));

    const harness = mountAppHarness();
    await harness.render();
    expect(container.querySelector('input')).toBeNull();

    // 第一次右键重命名
    await act(async () => {
      harness.getControls().triggerRename(baseSession.id);
    });
    expect(container.querySelector('input')).not.toBeNull();
    expect(lastInputProps?.autoFocus).toBe(true);
    expect(inputFocusCalls).toBe(1);
    // 请求一旦消费，外层 renameRequest 立即清空，避免滞留 nonce
    expect(harness.getControls().getState().renameRequest).toBeUndefined();

    // 修改标题并按 Enter 保存
    await act(async () => {
      lastInputProps?.onChange?.({ target: { value: '新标题 A' } });
    });
    await act(async () => {
      lastInputProps?.onKeyDown?.({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    });
    await flushMicrotasks();
    expect(setSessionTitleMock).toHaveBeenCalledWith(baseSession.id, '新标题 A');
    expect(container.querySelector('input')).toBeNull();

    // 在时间视图与项目视图之间来回切换（强制重挂载）
    await act(async () => {
      harness.getControls().switchView('project');
    });
    expect(container.querySelector('input')).toBeNull();
    await act(async () => {
      harness.getControls().switchView('time');
    });
    expect(container.querySelector('input')).toBeNull();

    // 同一会话再次右键「重命名会话」应正常重新打开并聚焦
    await act(async () => {
      harness.getControls().triggerRename(baseSession.id);
    });
    expect(container.querySelector('input')).not.toBeNull();
    expect(lastInputProps?.autoFocus).toBe(true);
    expect(inputFocusCalls).toBe(2);
    expect(harness.getControls().getState().renameRequest).toBeUndefined();
  });

  it('Esc 取消与无改动 blur 退出后切换视图均不会重新弹出输入框', async () => {
    const harness = mountAppHarness();
    await harness.render();

    // Esc 取消
    await act(async () => {
      harness.getControls().triggerRename(baseSession.id);
    });
    expect(container.querySelector('input')).not.toBeNull();
    await act(async () => {
      lastInputProps?.onKeyDown?.({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    });
    expect(container.querySelector('input')).toBeNull();
    await act(async () => {
      harness.getControls().switchView('project');
    });
    expect(container.querySelector('input')).toBeNull();

    // 无改动 blur 退出
    await act(async () => {
      harness.getControls().triggerRename(baseSession.id);
    });
    expect(container.querySelector('input')).not.toBeNull();
    await act(async () => {
      lastInputProps?.onBlur?.();
    });
    expect(setSessionTitleMock).not.toHaveBeenCalled();
    expect(container.querySelector('input')).toBeNull();
    await act(async () => {
      harness.getControls().switchView('time');
    });
    expect(container.querySelector('input')).toBeNull();
  });

  it('即使外层未清空 editRequest，退出编辑后 customTitle 更新也不会重新进入编辑态', async () => {
    root = createRoot(container as unknown as HTMLElement);
    const renderEditor = async (session: Session, editRequest?: number) => {
      await act(async () => {
        root!.render(createElement(SessionTitleEditor, {
          session,
          label: session.title ?? session.agentId,
          nameClassName: 'title',
          editRequest
        }));
      });
    };

    await renderEditor(baseSession, 1);
    expect(container.querySelector('input')).not.toBeNull();
    expect(lastInputProps?.value).toBe('原始标题');

    // 编辑中收到外部 customTitle 更新，不应覆盖草稿
    await act(async () => {
      lastInputProps?.onChange?.({ target: { value: '输入中的草稿' } });
    });
    await renderEditor({ ...baseSession, customTitle: 'SSE 推送标题', title: 'SSE 推送标题' }, 1);
    expect(lastInputProps?.value).toBe('输入中的草稿');

    // 按 Esc 退出编辑态
    await act(async () => {
      lastInputProps?.onKeyDown?.({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    });
    expect(container.querySelector('input')).toBeNull();

    // 即使 editRequest 仍为 1，customTitle 再次更新也不会拉回编辑态
    await renderEditor({ ...baseSession, customTitle: '再次更新标题', title: '再次更新标题' }, 1);
    expect(container.querySelector('input')).toBeNull();
  });

  it('异步保存尚未返回时立即切换视图，不会在新视图中重新弹出输入框', async () => {
    let resolveSave!: (value: Session) => void;
    setSessionTitleMock.mockImplementation(() => new Promise(resolve => {
      resolveSave = resolve;
    }));

    const harness = mountAppHarness();
    await harness.render();

    await act(async () => {
      harness.getControls().triggerRename(baseSession.id);
    });
    await act(async () => {
      lastInputProps?.onChange?.({ target: { value: '异步保存标题' } });
    });
    await act(async () => {
      lastInputProps?.onBlur?.();
    });
    // 请求还在飞时立即切换视图
    await act(async () => {
      harness.getControls().switchView('project');
    });
    expect(container.querySelector('input')).toBeNull();

    await act(async () => {
      resolveSave({ ...baseSession, customTitle: '异步保存标题', title: '异步保存标题' });
    });
    await flushMicrotasks();
    expect(container.querySelector('input')).toBeNull();
  });

  it('保存失败留在编辑态时切换视图，新视图不会因残留请求自动弹出输入框', async () => {
    setSessionTitleMock.mockRejectedValue(new Error('network error'));

    const harness = mountAppHarness();
    await harness.render();

    await act(async () => {
      harness.getControls().triggerRename(baseSession.id);
    });
    await act(async () => {
      lastInputProps?.onChange?.({ target: { value: '失败标题' } });
    });
    await act(async () => {
      lastInputProps?.onKeyDown?.({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    });
    await flushMicrotasks();
    expect(container.querySelector('input')).not.toBeNull();
    expect(lastInputProps?.status).toBe('error');

    await act(async () => {
      harness.getControls().switchView('project');
    });
    expect(container.querySelector('input')).toBeNull();
  });
});
