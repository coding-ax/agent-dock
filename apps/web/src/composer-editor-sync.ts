import { slashQuery } from './composer-utils';

/**
 * ComposerEditor 的长文本性能与受控值/输入法同步辅助模块（#44）。
 *
 * 把「非空短路检测」「有界斜杠查询提取」「自适应防抖延迟」「受控 value 回声去重与 IME 延后」
 * 拆成纯函数 / 轻量状态机，既便于精确单测覆盖，也彻底隔离高频按键与全文 Markdown 序列化。
 */

export const SHORT_DOC_SYNC_THRESHOLD = 4_000;
export const LONG_DOC_SYNC_THRESHOLD = 20_000;
export const SHORT_DOC_SYNC_DEBOUNCE_MS = 200;
export const MEDIUM_DOC_SYNC_DEBOUNCE_MS = 500;
export const LONG_DOC_SYNC_DEBOUNCE_MS = 1_000;
export const SLASH_CONTEXT_LOOKBACK_CHARS = 128;

export interface ProseNodeLike {
  readonly isText?: boolean;
  readonly isAtom?: boolean;
  readonly text?: string;
  readonly type: { readonly name: string };
  descendants(callback: (node: ProseNodeLike) => boolean | void): void;
}

/**
 * O(1) 短路判断文档是否包含可发送内容（非空白文本或非换行原子节点，如图片/水平线）。
 * 替代 `doc.textContent.trim().length > 0`，避免每次按键把 20k~100k 全文拼接成新字符串。
 */
export function hasDocContent(doc: ProseNodeLike): boolean {
  let found = false;
  doc.descendants(node => {
    if (found) return false;
    if (node.isText) {
      if (node.text && /\S/.test(node.text)) {
        found = true;
        return false;
      }
      return false;
    }
    if (node.isAtom && node.type.name !== 'hardbreak') {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

export interface TextblockParentLike {
  readonly isTextblock: boolean;
  textBetween(from: number, to: number, blockSeparator?: string, leafText?: string): string;
}

/**
 * 仅向光标前回看有界窗口（默认 128 字符）提取 `/命令` 上下文，
 * 避免长单段文本/SQL 中每次光标移动或按键拷贝整段数万字符并触发父组件重渲染。
 *
 * 返回值与 `Composer.tsx` 的 `slashQuery(before, before.length)` 协议完全兼容：
 * - 无活跃斜杠查询时恒返回空串 `''`（稳定引用，连续输入普通文字零 state 变更）；
 * - 命中 `/query` 时返回 `'/' + query`（例如 `'/'`、`'/plan'`）。
 */
export function extractSlashCaretContext(
  parent: TextblockParentLike,
  parentOffset: number,
  lookbackChars = SLASH_CONTEXT_LOOKBACK_CHARS
): string {
  if (!parent.isTextblock || parentOffset <= 0) return '';
  const windowStart = Math.max(0, parentOffset - lookbackChars);
  // 若从段落中间截断，向前多看 1 个字符判断前驱是否是空白；非空白时加哨兵字符避免 `^` 误命中词中 `/`。
  const probeStart = windowStart > 0 ? windowStart - 1 : 0;
  const rawSlice = parent.textBetween(probeStart, parentOffset, undefined, '\n');
  const candidate = windowStart > 0 ? `x${rawSlice}` : rawSlice;
  const query = slashQuery(candidate, candidate.length);
  return query === undefined ? '' : `/${query}`;
}

/**
 * 按文档体积自适应选择 Markdown 序列化防抖延迟：
 * - 短文档保持 200ms 灵敏响应；
 * - 中长文档放宽至 500ms / 1000ms，把全文 remark 序列化推迟到输入停顿或失焦时执行，
 *   发送时仍通过 `editor.getValue()` 同步读取实时文档。
 */
export function resolveMarkdownSyncDelayMs(docSize: number): number {
  if (docSize <= SHORT_DOC_SYNC_THRESHOLD) return SHORT_DOC_SYNC_DEBOUNCE_MS;
  if (docSize <= LONG_DOC_SYNC_THRESHOLD) return MEDIUM_DOC_SYNC_DEBOUNCE_MS;
  return LONG_DOC_SYNC_DEBOUNCE_MS;
}

export type PropSyncResolution =
  | { action: 'skip' }
  | { action: 'defer' }
  | { action: 'apply'; value: string };

export interface ControlledValueSync {
  /** 编辑器内部触发 `onChange(value)`（或 `setValue(value)` 主动回灌）前登记，用于识别回声。 */
  recordInternalEmit(value: string): void;
  /**
   * 裁决外部 `props.value` 变化是否需要写入编辑器：
   * - 命中内部回声队列：消费并跳过（绝不触发 `getMarkdown()` / `replaceAll()` / 光标跳动）；
   * - 外部真正写入且当前正在 IME 组合（且非清空）：暂存到 `compositionend` 后再应用；
   * - 其余外部写入（清空、退回队列、模板插入等）：立即应用。
   */
  resolvePropSync(nextValue: string, isComposing: boolean): PropSyncResolution;
  /** IME 组合结束后取出被延后的外部写入值（如有）。 */
  flushPendingExternal(): string | undefined;
  /** 外部强制重置或 `setValue` 后清空历史回声队列与挂起值。 */
  reset(currentValue: string): void;
}

const MAX_EMITTED_QUEUE = 32;

export function createControlledValueSync(initialValue = ''): ControlledValueSync {
  const emittedQueue: string[] = [];
  let lastSyncedValue = initialValue;
  let pendingExternalValue: string | undefined;

  return {
    recordInternalEmit(value: string) {
      emittedQueue.push(value);
      if (emittedQueue.length > MAX_EMITTED_QUEUE) {
        emittedQueue.splice(0, emittedQueue.length - MAX_EMITTED_QUEUE);
      }
    },

    resolvePropSync(nextValue: string, isComposing: boolean): PropSyncResolution {
      const echoIndex = emittedQueue.indexOf(nextValue);
      if (echoIndex >= 0) {
        emittedQueue.splice(0, echoIndex + 1);
        lastSyncedValue = nextValue;
        return { action: 'skip' };
      }
      if (nextValue === lastSyncedValue && pendingExternalValue === undefined) {
        return { action: 'skip' };
      }
      emittedQueue.length = 0;
      lastSyncedValue = nextValue;
      if (isComposing && nextValue !== '') {
        pendingExternalValue = nextValue;
        return { action: 'defer' };
      }
      pendingExternalValue = undefined;
      return { action: 'apply', value: nextValue };
    },

    flushPendingExternal(): string | undefined {
      const next = pendingExternalValue;
      pendingExternalValue = undefined;
      return next;
    },

    reset(currentValue: string) {
      emittedQueue.length = 0;
      pendingExternalValue = undefined;
      lastSyncedValue = currentValue;
    }
  };
}
