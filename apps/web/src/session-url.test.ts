import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  appRouteUrl,
  LAST_ROUTE_STORAGE_KEY,
  MAIN_ROUTE_PATH,
  mainSessionUrl,
  NEW_CHAT_ROUTE_PATH,
  parseAppRoute,
  parseRightParam,
  readPersistedRoute,
  resolveRootLandingRoute,
  resolveRouteTransition,
  sanitizePersistedRoute,
  sessionUrl,
  syncBrowserHistory,
  toPersistableRoute,
  writePersistedRoute,
  type BrowserHistoryLike,
  type StorageLike
} from './session-url.js';
import type { PaneTab } from './store.js';

const tab = (partial: Partial<PaneTab> & Pick<PaneTab, 'kind'>): PaneTab => ({ id: 'x', ...partial });

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem: key => (Object.prototype.hasOwnProperty.call(data, key) ? data[key]! : null),
    setItem: (key, value) => { data[key] = value; },
    removeItem: key => { delete data[key]; }
  };
}

function createFakeHistory(initialUrl: string) {
  const stack: string[] = [initialUrl];
  let index = 0;
  const api: BrowserHistoryLike = {
    pushState: (_data, _unused, url) => {
      const next = String(url ?? '/');
      stack.splice(index + 1);
      stack.push(next);
      index = stack.length - 1;
    },
    replaceState: (_data, _unused, url) => {
      stack[index] = String(url ?? '/');
    }
  };
  return {
    api,
    stack,
    current: () => stack[index]!,
    back: () => { if (index > 0) index -= 1; return stack[index]!; },
    forward: () => { if (index < stack.length - 1) index += 1; return stack[index]!; },
    index: () => index
  };
}

describe('sessionUrl', () => {
  it('没有主会话时是根路径（右栏标签无处可挂）', () => {
    expect(sessionUrl()).toBe('/');
    expect(sessionUrl(undefined, tab({ kind: 'terminal' }))).toBe('/');
  });

  it('没有右栏标签时是干净的主会话路径', () => {
    expect(sessionUrl('ses_main')).toBe('/sessions/ses_main');
  });

  it('会话标签写成 ?pane=——与改造前的格式一致', () => {
    // 旧链接的格式必须保持，否则分享出去的链接会失效。
    expect(sessionUrl('ses_main', tab({ kind: 'session', sessionId: 'ses_side' }))).toBe('/sessions/ses_main?pane=ses_side');
  });

  it('侧边聊天也是会话，同样写 ?pane=', () => {
    expect(sessionUrl('ses_main', tab({ kind: 'side-chat', sessionId: 'ses_sc' }))).toBe('/sessions/ses_main?pane=ses_sc');
  });

  it('右栏就是主会话时不写参数', () => {
    expect(sessionUrl('ses_main', tab({ kind: 'session', sessionId: 'ses_main' }))).toBe('/sessions/ses_main');
  });

  it('终端 / 文件 / 原始日志写 ?right=，不带 id（它们锚定主会话）', () => {
    expect(sessionUrl('ses_main', tab({ kind: 'terminal', anchorSessionId: 'ses_main' }))).toBe('/sessions/ses_main?right=terminal');
    expect(sessionUrl('ses_main', tab({ kind: 'files', anchorSessionId: 'ses_main' }))).toBe('/sessions/ses_main?right=files');
    expect(sessionUrl('ses_main', tab({ kind: 'raw', anchorSessionId: 'ses_main' }))).toBe('/sessions/ses_main?right=raw');
  });

  it('会话 id 会被转义', () => {
    expect(sessionUrl('a b', tab({ kind: 'session', sessionId: 'c/d' }))).toBe('/sessions/a%20b?pane=c%2Fd');
  });
});

describe('parseRightParam', () => {
  it('认出改造前的 ?pane= 旧链接', () => {
    expect(parseRightParam('?pane=ses_side', 'ses_main')).toEqual({ kind: 'session', sessionId: 'ses_side' });
  });

  it('?pane= 指向主会话本身时忽略（右栏不重复显示主会话）', () => {
    expect(parseRightParam('?pane=ses_main', 'ses_main')).toBeUndefined();
  });

  it('认出 ?right=terminal / files / raw', () => {
    expect(parseRightParam('?right=terminal', 'ses_main')).toEqual({ kind: 'terminal' });
    expect(parseRightParam('?right=files', 'ses_main')).toEqual({ kind: 'files' });
    expect(parseRightParam('?right=raw', 'ses_main')).toEqual({ kind: 'raw' });
  });

  it('认不出的 right 值忽略，不猜', () => {
    expect(parseRightParam('?right=browser', 'ses_main')).toBeUndefined();
    expect(parseRightParam('', 'ses_main')).toBeUndefined();
  });

  it('往返一致：终端/文件/原始日志与会话各自回到同类', () => {
    // 注意 side-chat 不在这一组：它在 URL 里就是「一个会话」，刷新后回来的是会话标签。
    // 这不是 bug——侧边聊天本来就是一个普通会话（种子已经进了它的 systemPrompt），
    // 标签上少了「侧边聊天」这个叫法不影响任何行为，所以 URL 不为它单独编一种形态。
    for (const item of [tab({ kind: 'session', sessionId: 'ses_side' }), tab({ kind: 'terminal' }), tab({ kind: 'files' }), tab({ kind: 'raw' })]) {
      const url = sessionUrl('ses_main', item);
      const parsed = parseRightParam(url.slice(url.indexOf('?')), 'ses_main');
      expect(parsed).toBeDefined();
      if (item.kind === 'terminal' || item.kind === 'files' || item.kind === 'raw') expect(parsed!.kind).toBe(item.kind);
      else expect(parsed).toEqual({ kind: 'session', sessionId: item.sessionId });
    }
  });

  it('侧边聊天的链接刷新后回来是一个普通会话标签（行为等价）', () => {
    const url = sessionUrl('ses_main', tab({ kind: 'side-chat', sessionId: 'ses_sc' }));
    expect(parseRightParam(url.slice(url.indexOf('?')), 'ses_main')).toEqual({ kind: 'session', sessionId: 'ses_sc' });
  });
});

describe('mainSessionUrl 与 parseAppRoute', () => {
  it('固定主会话路径始终为 /main，不绑定具体代次 sessionId', () => {
    expect(mainSessionUrl()).toBe('/main');
    expect(mainSessionUrl(undefined, 'ses_gen1')).toBe('/main');
    expect(mainSessionUrl(undefined, 'ses_gen2')).toBe('/main');
  });

  it('固定主路由完整兼容右栏 ?pane= 与 ?right= 参数，且不重复显示主会话', () => {
    expect(mainSessionUrl(tab({ kind: 'session', sessionId: 'ses_side' }), 'ses_gen2')).toBe('/main?pane=ses_side');
    expect(mainSessionUrl(tab({ kind: 'side-chat', sessionId: 'ses_sc' }), 'ses_gen2')).toBe('/main?pane=ses_sc');
    expect(mainSessionUrl(tab({ kind: 'session', sessionId: 'ses_gen2' }), 'ses_gen2')).toBe('/main');
    expect(mainSessionUrl(tab({ kind: 'terminal', anchorSessionId: 'ses_gen2' }), 'ses_gen2')).toBe('/main?right=terminal');
    expect(mainSessionUrl(tab({ kind: 'files', anchorSessionId: 'ses_gen2' }), 'ses_gen2')).toBe('/main?right=files');
    expect(mainSessionUrl(tab({ kind: 'raw', anchorSessionId: 'ses_gen2' }), 'ses_gen2')).toBe('/main?right=raw');
    expect(mainSessionUrl(tab({ kind: 'session', sessionId: 'c/d' }), 'ses_gen2')).toBe('/main?pane=c%2Fd');
  });

  it('准确解析 /、/main、/new、/sessions/:id、/boards 及异常路径', () => {
    expect(parseAppRoute('/')).toEqual({ kind: 'root' });
    expect(parseAppRoute('')).toEqual({ kind: 'root' });
    expect(parseAppRoute('/main')).toEqual({ kind: 'main' });
    expect(parseAppRoute('/main/')).toEqual({ kind: 'main' });
    expect(parseAppRoute('/new')).toEqual({ kind: 'home' });
    expect(parseAppRoute('/new/')).toEqual({ kind: 'home' });
    expect(parseAppRoute('/home')).toEqual({ kind: 'home' });
    expect(parseAppRoute('/sessions/ses_gen1')).toEqual({ kind: 'session', sessionId: 'ses_gen1' });
    expect(parseAppRoute('/sessions/ses_gen1/')).toEqual({ kind: 'session', sessionId: 'ses_gen1' });
    expect(parseAppRoute('/sessions/a%20b')).toEqual({ kind: 'session', sessionId: 'a b' });
    expect(parseAppRoute('/sessions/%E0%A4%A')).toEqual({ kind: 'root' });
    expect(parseAppRoute('/boards')).toEqual({ kind: 'board' });
    expect(parseAppRoute('/boards/default')).toEqual({ kind: 'board', boardId: 'default' });
    expect(parseAppRoute('/unknown/path')).toEqual({ kind: 'root' });
  });

  it('appRouteUrl 与 parseAppRoute 往返一致', () => {
    expect(appRouteUrl({ kind: 'root' })).toBe('/');
    expect(appRouteUrl({ kind: 'home' })).toBe(NEW_CHAT_ROUTE_PATH);
    expect(appRouteUrl({ kind: 'main' })).toBe(MAIN_ROUTE_PATH);
    expect(appRouteUrl({ kind: 'main' }, { tab: tab({ kind: 'terminal' }), mainSessionId: 'ses_gen2' })).toBe('/main?right=terminal');
    expect(appRouteUrl({ kind: 'session', sessionId: 'ses_gen1' })).toBe('/sessions/ses_gen1');
    expect(appRouteUrl({ kind: 'session', sessionId: 'ses_gen1' }, { tab: tab({ kind: 'raw' }) })).toBe('/sessions/ses_gen1?right=raw');
    expect(appRouteUrl({ kind: 'board', boardId: 'b1' })).toBe('/boards/b1');
  });
});

describe('resolveRouteTransition（换代自动指向新主会话 & 保留历史会话路径）', () => {
  it('默认根路径 / 在已认领主会话时通过 replaceState 自动落到 /main', () => {
    expect(resolveRouteTransition({
      routeMode: 'root',
      boardActive: false,
      primarySessionId: undefined,
      mainSessionId: 'ses_gen1',
      assistantLoaded: true
    })).toEqual({ action: 'enter_main', sessionId: 'ses_gen1', history: 'replace' });
  });

  it('未认领时 / 停留在首页不跳走', () => {
    expect(resolveRouteTransition({
      routeMode: 'root',
      boardActive: false,
      primarySessionId: undefined,
      mainSessionId: undefined,
      assistantLoaded: true
    })).toEqual({ action: 'noop' });
  });

  it('/main 首次加载绑定当前主会话，换代交接（gen1 → gen2）后自动切到新猫且 URL 保持 /main', () => {
    expect(resolveRouteTransition({
      routeMode: 'main',
      boardActive: false,
      primarySessionId: undefined,
      mainSessionId: 'ses_gen1',
      assistantLoaded: true
    })).toEqual({ action: 'bind_main', sessionId: 'ses_gen1', history: 'replace' });

    expect(resolveRouteTransition({
      routeMode: 'main',
      boardActive: false,
      primarySessionId: 'ses_gen1',
      mainSessionId: 'ses_gen1',
      assistantLoaded: true
    })).toEqual({ action: 'noop' });

    // 换代交接完成：mainSessionId 变为 ses_gen2
    expect(resolveRouteTransition({
      routeMode: 'main',
      boardActive: false,
      primarySessionId: 'ses_gen1',
      mainSessionId: 'ses_gen2',
      assistantLoaded: true
    })).toEqual({ action: 'bind_main', sessionId: 'ses_gen2', history: 'replace' });
  });

  it('/main 在解除主会话（让它休息）后解绑，加载中不误清', () => {
    expect(resolveRouteTransition({
      routeMode: 'main',
      boardActive: false,
      primarySessionId: 'ses_gen1',
      mainSessionId: undefined,
      assistantLoaded: false
    })).toEqual({ action: 'noop' });

    expect(resolveRouteTransition({
      routeMode: 'main',
      boardActive: false,
      primarySessionId: 'ses_gen1',
      mainSessionId: undefined,
      assistantLoaded: true
    })).toEqual({ action: 'unbind_main', history: 'replace' });
  });

  it('显式访问已退休前任主会话或普通会话路径时完整保留，绝不强行重定向', () => {
    // ses_gen1 已退休，当前主会话已是 ses_gen2
    expect(resolveRouteTransition({
      routeMode: 'session',
      boardActive: false,
      primarySessionId: 'ses_gen1',
      mainSessionId: 'ses_gen2',
      assistantLoaded: true
    })).toEqual({ action: 'noop' });

    // 普通会话
    expect(resolveRouteTransition({
      routeMode: 'session',
      boardActive: false,
      primarySessionId: 'ses_normal',
      mainSessionId: 'ses_gen2',
      assistantLoaded: true
    })).toEqual({ action: 'noop' });

    // 会话级访问令牌拿不到 mainSessionId 时也不重定向
    expect(resolveRouteTransition({
      routeMode: 'session',
      boardActive: false,
      primarySessionId: 'ses_gen2',
      mainSessionId: undefined,
      assistantLoaded: false
    })).toEqual({ action: 'noop' });
  });

  it('直接打开当前活跃主会话的旧 ID 链接时规范化到固定主路由 /main', () => {
    expect(resolveRouteTransition({
      routeMode: 'session',
      boardActive: false,
      primarySessionId: 'ses_gen2',
      mainSessionId: 'ses_gen2',
      assistantLoaded: true
    })).toEqual({ action: 'promote_to_main', sessionId: 'ses_gen2', history: 'replace' });
  });

  it('显式 /new（新建对话）和看板视图不被自动劫持到 /main', () => {
    expect(resolveRouteTransition({
      routeMode: 'home',
      boardActive: false,
      primarySessionId: undefined,
      mainSessionId: 'ses_gen2',
      assistantLoaded: true
    })).toEqual({ action: 'noop' });

    expect(resolveRouteTransition({
      routeMode: 'root',
      boardActive: true,
      primarySessionId: undefined,
      mainSessionId: 'ses_gen2',
      assistantLoaded: true
    })).toEqual({ action: 'noop' });
  });
});

describe('syncBrowserHistory（pushState / replaceState / popstate 前进后退）', () => {
  it('显式导航 pushState、自动收口与右栏切换 replaceState、popstate 还原不破坏前进栈', () => {
    const hist = createFakeHistory('/');
    // 1. 打开 / 自动收口到 /main（replaceState，不留后退陷阱）
    expect(syncBrowserHistory(hist.api, hist.current(), '/main', 'replace')).toBe('replaced');
    expect(hist.stack).toEqual(['/main']);

    // 2. 换代后仍在 /main，相同 URL 是 noop
    expect(syncBrowserHistory(hist.api, hist.current(), '/main', 'replace')).toBe('noop');
    expect(hist.stack).toEqual(['/main']);

    // 3. 点开前任主会话历史路径（pushState）
    expect(syncBrowserHistory(hist.api, hist.current(), '/sessions/ses_gen1', 'push')).toBe('pushed');
    expect(hist.stack).toEqual(['/main', '/sessions/ses_gen1']);

    // 4. 在历史会话里打开右栏终端（replaceState，不污染历史栈）
    expect(syncBrowserHistory(hist.api, hist.current(), '/sessions/ses_gen1?right=terminal', 'replace')).toBe('replaced');
    expect(hist.stack).toEqual(['/main', '/sessions/ses_gen1?right=terminal']);

    // 5. 浏览器后退回到 /main（popstate 同步用 none，保留前进栈）
    expect(hist.back()).toBe('/main');
    expect(syncBrowserHistory(hist.api, hist.current(), '/main', 'none')).toBe('noop');
    expect(hist.stack).toEqual(['/main', '/sessions/ses_gen1?right=terminal']);

    // 6. 浏览器前进回到历史会话（含右栏参数）
    expect(hist.forward()).toBe('/sessions/ses_gen1?right=terminal');
    expect(parseAppRoute('/sessions/ses_gen1')).toEqual({ kind: 'session', sessionId: 'ses_gen1' });
    expect(parseRightParam('?right=terminal', 'ses_gen1')).toEqual({ kind: 'terminal' });
  });
});

describe('localStorage 路由持久化与旧代主会话自愈', () => {
  it('主会话始终持久化为语义 { kind: "main" }，绝不写死具体 ses_xxx，且跳过已退休前任主会话', () => {
    const archived = new Set(['ses_gen1', 'ses_archived']);
    expect(toPersistableRoute({ kind: 'main' }, { mainSessionId: 'ses_gen2' })).toEqual({ kind: 'main' });
    expect(toPersistableRoute({ kind: 'session', sessionId: 'ses_gen2' }, { mainSessionId: 'ses_gen2' })).toEqual({ kind: 'main' });
    expect(toPersistableRoute({ kind: 'session', sessionId: 'ses_gen1' }, { mainSessionId: 'ses_gen2', ancestorSessionIds: ['ses_gen1'] })).toBeNull();
    expect(toPersistableRoute({ kind: 'session', sessionId: 'ses_archived' }, { mainSessionId: 'ses_gen2', archivedSessionIds: archived })).toBeNull();
    expect(toPersistableRoute({ kind: 'session', sessionId: 'ses_normal' }, { mainSessionId: 'ses_gen2', ancestorSessionIds: ['ses_gen1'], archivedSessionIds: archived })).toEqual({ kind: 'session', sessionId: 'ses_normal' });
  });

  it('读写与损坏数据安全降级，不抛异常', () => {
    const storage = createMemoryStorage();
    writePersistedRoute({ kind: 'main' }, storage);
    expect(readPersistedRoute(storage)).toEqual({ kind: 'main' });

    storage.data[LAST_ROUTE_STORAGE_KEY] = '{invalid json';
    expect(readPersistedRoute(storage)).toBeNull();

    storage.data[LAST_ROUTE_STORAGE_KEY] = JSON.stringify({ kind: 'session', sessionId: '   ' });
    expect(readPersistedRoute(storage)).toBeNull();

    const throwingStorage: StorageLike = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('blocked'); }
    };
    expect(() => writePersistedRoute({ kind: 'main' }, throwingStorage)).not.toThrow();
    expect(readPersistedRoute(throwingStorage)).toBeNull();
  });

  it('发现上次记的是已退休前任主会话 / 已归档会话 / 当前主会话 ID 时，自愈为 main，绝不恢复旧代主会话', () => {
    const sessions = [
      { id: 'ses_gen1', archivedAt: '2026-11-29T00:00:00.000Z' },
      { id: 'ses_gen2', archivedAt: null },
      { id: 'ses_normal', archivedAt: null }
    ];
    expect(sanitizePersistedRoute({ kind: 'session', sessionId: 'ses_gen1' }, { mainSessionId: 'ses_gen2', ancestorSessionIds: ['ses_gen1'], sessions })).toEqual({ kind: 'main' });
    expect(sanitizePersistedRoute({ kind: 'session', sessionId: 'ses_gen2' }, { mainSessionId: 'ses_gen2', ancestorSessionIds: ['ses_gen1'], sessions })).toEqual({ kind: 'main' });
    expect(sanitizePersistedRoute({ kind: 'session', sessionId: 'ses_deleted' }, { mainSessionId: 'ses_gen2', ancestorSessionIds: ['ses_gen1'], sessions })).toEqual({ kind: 'main' });
    expect(sanitizePersistedRoute({ kind: 'session', sessionId: 'ses_normal' }, { mainSessionId: 'ses_gen2', ancestorSessionIds: ['ses_gen1'], sessions })).toEqual({ kind: 'session', sessionId: 'ses_normal' });
    expect(sanitizePersistedRoute({ kind: 'main' }, { mainSessionId: undefined, sessions })).toBeNull();
  });

  it('默认根入口 / 在已认领主会话时始终落到固定主路由 /main，未认领时停留 /', () => {
    expect(resolveRootLandingRoute({
      mainSessionId: 'ses_gen2',
      persisted: { kind: 'session', sessionId: 'ses_gen1' },
      ancestorSessionIds: ['ses_gen1']
    })).toEqual({ kind: 'main' });

    expect(resolveRootLandingRoute({
      mainSessionId: 'ses_gen2',
      persisted: { kind: 'session', sessionId: 'ses_normal' }
    })).toEqual({ kind: 'main' });

    expect(resolveRootLandingRoute({
      mainSessionId: undefined,
      persisted: { kind: 'main' }
    })).toEqual({ kind: 'root' });
  });

  it('PWA manifest start_url 指向固定主路由 /main 且保持 id 与 scope 为 /', () => {
    const manifestPath = fileURLToPath(new URL('../public/manifest.webmanifest', import.meta.url));
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id?: string; scope?: string; start_url?: string };
    expect(manifest.id).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.start_url).toBe('/main');
  });
});
