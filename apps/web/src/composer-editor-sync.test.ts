import { describe, expect, it, vi } from 'vitest';
import {
  createControlledValueSync,
  extractSlashCaretContext,
  hasDocContent,
  LONG_DOC_SYNC_DEBOUNCE_MS,
  MEDIUM_DOC_SYNC_DEBOUNCE_MS,
  resolveMarkdownSyncDelayMs,
  SHORT_DOC_SYNC_DEBOUNCE_MS,
  type ProseNodeLike,
  type TextblockParentLike
} from './composer-editor-sync';

function makeDoc(nodes: ProseNodeLike[]): ProseNodeLike {
  return {
    type: { name: 'doc' },
    descendants(cb) {
      for (const node of nodes) {
        const keep = cb(node);
        if (keep === false) break;
      }
    }
  };
}

function makeTextblock(content: string) {
  const spy = vi.fn((from: number, to: number) => content.slice(from, to));
  const parent: TextblockParentLike = {
    isTextblock: true,
    textBetween: spy
  };
  return { parent, spy };
}

describe('hasDocContent (#44)', () => {
  it('short-circuits on the first non-whitespace text node without traversing the rest of a huge document', () => {
    let visited = 0;
    const hugeDoc: ProseNodeLike = {
      type: { name: 'doc' },
      descendants(cb) {
        const children: ProseNodeLike[] = [
          { type: { name: 'paragraph' }, descendants() {} },
          { isText: true, text: 'SELECT * FROM orders', type: { name: 'text' }, descendants() {} },
          ...Array.from({ length: 1_000 }, () => ({
            isText: true,
            text: 'x'.repeat(100),
            type: { name: 'text' },
            descendants() {}
          }))
        ];
        for (const node of children) {
          visited += 1;
          const keep = cb(node);
          if (keep === false && visited > 1) break;
        }
      }
    };

    expect(hasDocContent(hugeDoc)).toBe(true);
    expect(visited).toBe(2);
  });

  it('returns false for whitespace-only docs and hardbreaks, and true for non-text atoms like images', () => {
    const whitespaceDoc = makeDoc([
      { isText: true, text: '   \n\t  ', type: { name: 'text' }, descendants() {} },
      { isAtom: true, type: { name: 'hardbreak' }, descendants() {} }
    ]);
    expect(hasDocContent(whitespaceDoc)).toBe(false);

    const imageDoc = makeDoc([
      { isAtom: true, type: { name: 'image' }, descendants() {} }
    ]);
    expect(hasDocContent(imageDoc)).toBe(true);
  });
});

describe('extractSlashCaretContext (#44)', () => {
  it('reads only a bounded tail window on 100k single-paragraph text and returns empty string when no slash query is active', () => {
    const longSql = `${'SELECT a, b FROM table_name WHERE x = 1; '.repeat(2_500)}中文追加需求`;
    expect(longSql.length).toBeGreaterThan(100_000);
    const { parent, spy } = makeTextblock(longSql);

    expect(extractSlashCaretContext(parent, longSql.length)).toBe('');
    expect(spy).toHaveBeenCalledTimes(1);
    const [from, to] = spy.mock.calls[0]!;
    expect(to - from).toBeLessThanOrEqual(129);
  });

  it('detects active slash command at start or after whitespace, and ignores mid-word slashes like URLs/paths', () => {
    const longPrefix = 'SELECT 1 FROM logs WHERE path = "/api/v1/items"; '.repeat(500);
    const withCommand = `${longPrefix} /plan`;
    const { parent: p1 } = makeTextblock(withCommand);
    expect(extractSlashCaretContext(p1, withCommand.length)).toBe('/plan');

    const withMidWordSlash = `${longPrefix}https://example.com/plan`;
    const { parent: p2 } = makeTextblock(withMidWordSlash);
    expect(extractSlashCaretContext(p2, withMidWordSlash.length)).toBe('');

    const bareSlash = '/';
    const { parent: p3 } = makeTextblock(bareSlash);
    expect(extractSlashCaretContext(p3, bareSlash.length)).toBe('/');
  });
});

describe('resolveMarkdownSyncDelayMs (#44)', () => {
  it('keeps 200ms debounce for short drafts and widens debounce for long drafts', () => {
    expect(resolveMarkdownSyncDelayMs(100)).toBe(SHORT_DOC_SYNC_DEBOUNCE_MS);
    expect(resolveMarkdownSyncDelayMs(4_000)).toBe(SHORT_DOC_SYNC_DEBOUNCE_MS);
    expect(resolveMarkdownSyncDelayMs(10_000)).toBe(MEDIUM_DOC_SYNC_DEBOUNCE_MS);
    expect(resolveMarkdownSyncDelayMs(20_000)).toBe(MEDIUM_DOC_SYNC_DEBOUNCE_MS);
    expect(resolveMarkdownSyncDelayMs(25_000)).toBe(LONG_DOC_SYNC_DEBOUNCE_MS);
    expect(resolveMarkdownSyncDelayMs(100_000)).toBe(LONG_DOC_SYNC_DEBOUNCE_MS);
  });
});

describe('createControlledValueSync (#44)', () => {
  it('skips stale internal onChange echoes even while user keeps typing or composing with Chinese IME', () => {
    const sync = createControlledValueSync('');
    const v1 = `${'SELECT 1;\n'.repeat(2_500)}第一句`;
    const v2 = `${v1}第二句`;

    // 编辑器在停顿后发出 v1；但 React commit 之前用户已经在中文 IME 组合输入下一词
    sync.recordInternalEmit(v1);
    expect(sync.resolvePropSync(v1, true)).toEqual({ action: 'skip' });

    // 连续两次内部 emit 被 React 合并为最后一次 v2，同样直接跳过不触发 replaceAll
    sync.recordInternalEmit(v1);
    sync.recordInternalEmit(v2);
    expect(sync.resolvePropSync(v2, false)).toEqual({ action: 'skip' });
  });

  it('defers genuine external non-empty updates during active IME composition and flushes on compositionend', () => {
    const sync = createControlledValueSync('草稿');
    expect(sync.resolvePropSync('外部退回的排队消息', true)).toEqual({ action: 'defer' });
    expect(sync.flushPendingExternal()).toBe('外部退回的排队消息');
    expect(sync.flushPendingExternal()).toBeUndefined();
  });

  it('applies genuine external clears (empty string) immediately and resets cleanly after imperative setValue', () => {
    const sync = createControlledValueSync('old');
    sync.recordInternalEmit('draft-in-flight');
    // 提交后外部直接清成空串：即使有未消费的内部 emit，空串不在队列里 -> 立即应用清空
    expect(sync.resolvePropSync('', false)).toEqual({ action: 'apply', value: '' });

    // 命令式 setValue('new') 后父级回传同值 -> 直接跳过
    sync.reset('new');
    expect(sync.resolvePropSync('new', false)).toEqual({ action: 'skip' });
    expect(sync.resolvePropSync('newer-external', false)).toEqual({ action: 'apply', value: 'newer-external' });
  });
});
