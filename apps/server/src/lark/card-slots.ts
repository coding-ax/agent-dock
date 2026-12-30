import {
  hasCardSlotEntries,
  type OutputPluginAccentTone,
  type ResolvedCardSlotEntry,
  type ResolvedCardSlotsBundle
} from '@agent-dock/agent-dock-shared';
import {
  LARK_COMPACT_FOOTER_ELEMENT_ID,
  LARK_COMPACT_STATUS_HEADER_ELEMENT_ID
} from './card-layout.js';
import { LARK_CARD_MENTION_ELEMENT_ID } from './mention.js';
import { LARK_RUNNING_TASKS_ELEMENT_ID } from './running-tasks.js';

export const LARK_CARD_SLOT_HEADER_EXTRA_ELEMENT_ID = 'plugin_slot_header_extra';
export const LARK_CARD_SLOT_METRICS_ELEMENT_ID = 'plugin_slot_metrics';
export const LARK_CARD_SLOT_FOOTER_ELEMENT_ID = 'plugin_slot_footer';

export const LARK_CARD_SLOT_ELEMENT_IDS: ReadonlySet<string> = new Set([
  LARK_CARD_SLOT_HEADER_EXTRA_ELEMENT_ID,
  LARK_CARD_SLOT_METRICS_ELEMENT_ID,
  LARK_CARD_SLOT_FOOTER_ELEMENT_ID
]);

const TOP_ANCHOR_ELEMENT_IDS: ReadonlySet<string> = new Set([
  'task_source_badge',
  'task_action_row',
  'task_summary',
  LARK_COMPACT_STATUS_HEADER_ELEMENT_ID,
  LARK_CARD_MENTION_ELEMENT_ID
]);

const BOTTOM_ANCHOR_ELEMENT_IDS: ReadonlySet<string> = new Set([
  LARK_RUNNING_TASKS_ELEMENT_ID,
  LARK_COMPACT_FOOTER_ELEMENT_ID
]);

function mapToneToLarkTagColor(tone: OutputPluginAccentTone): string {
  switch (tone) {
    case 'sky': return 'blue';
    case 'emerald': return 'green';
    case 'amber': return 'orange';
    case 'rose': return 'red';
    case 'violet': return 'purple';
    case 'zinc':
    default:
      return 'neutral';
  }
}

function escapeLarkSlotInline(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/([\\`*_[\]~|])/g, '\\$1');
}

function escapeLarkTagText(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[<>&'"]/g, '')
    .trim();
}

function isBottomFooterAnchor(element: Record<string, unknown> | undefined): boolean {
  if (!element) return false;
  if (typeof element.element_id === 'string' && BOTTOM_ANCHOR_ELEMENT_IDS.has(element.element_id)) {
    return true;
  }
  if (element.tag === 'markdown' && element.text_size === 'x-small') {
    return typeof element.content === 'string' && element.content.includes('/sessions');
  }
  if (element.tag === 'column_set' && Array.isArray(element.columns)) {
    return element.columns.some(col => {
      const colRec = col as { elements?: Array<Record<string, unknown>> } | undefined;
      return Array.isArray(colRec?.elements) && colRec.elements.some(isBottomFooterAnchor);
    });
  }
  return false;
}

function buildHeaderExtraElement(entries: readonly ResolvedCardSlotEntry[]): Record<string, unknown> | undefined {
  const tags: string[] = [];
  for (const entry of entries) {
    const color = mapToneToLarkTagColor(entry.tone);
    for (const item of entry.items) {
      const text = item.label ? `${item.label}: ${item.text}` : item.text;
      const safe = escapeLarkTagText(text);
      if (!safe) continue;
      tags.push(`<text_tag color='${color}'>${safe}</text_tag>`);
    }
  }
  if (!tags.length) return undefined;
  return {
    tag: 'markdown',
    element_id: LARK_CARD_SLOT_HEADER_EXTRA_ELEMENT_ID,
    content: tags.join(' '),
    text_size: 'notation',
    margin: '0px 0px 2px 0px'
  };
}

function buildMetricsElement(entries: readonly ResolvedCardSlotEntry[]): Record<string, unknown> | undefined {
  const segments: string[] = [];
  for (const entry of entries) {
    for (const item of entry.items) {
      const safeText = escapeLarkSlotInline(item.text);
      if (!safeText) continue;
      if (item.label) {
        const safeLabel = escapeLarkSlotInline(item.label);
        segments.push(`<font color='grey'>${safeLabel}</font> **${safeText}**`);
      } else {
        segments.push(`**${safeText}**`);
      }
    }
  }
  if (!segments.length) return undefined;
  return {
    tag: 'markdown',
    element_id: LARK_CARD_SLOT_METRICS_ELEMENT_ID,
    content: segments.join('　·　'),
    text_size: 'notation',
    margin: '2px 0px 4px 0px'
  };
}

function buildFooterElement(entries: readonly ResolvedCardSlotEntry[]): Record<string, unknown> | undefined {
  const lines: string[] = [];
  for (const entry of entries) {
    const parts: string[] = [];
    for (const item of entry.items) {
      const safeText = escapeLarkSlotInline(item.text);
      if (!safeText) continue;
      if (item.label) {
        parts.push(`${escapeLarkSlotInline(item.label)}：${safeText}`);
      } else {
        parts.push(safeText);
      }
    }
    if (parts.length) lines.push(parts.join(' · '));
  }
  if (!lines.length) return undefined;
  return {
    tag: 'markdown',
    element_id: LARK_CARD_SLOT_FOOTER_ELEMENT_ID,
    content: `<font color='grey'>${lines.join('\n')}</font>`,
    text_size: 'x-small',
    margin: '4px 0px 0px 0px'
  };
}

export interface LarkCardSlotElements {
  headerExtra?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  footer?: Record<string, unknown>;
}

/** 将共享层裁决后的只读插槽束渲染为紧凑的飞书 Schema 2.0 元素（零代码执行、全量转义）。 */
export function buildLarkCardSlotElements(
  bundle: ResolvedCardSlotsBundle | undefined | null
): LarkCardSlotElements {
  if (!bundle || !hasCardSlotEntries(bundle)) return {};
  try {
    const headerExtra = bundle.slots['header-extra']?.length
      ? buildHeaderExtraElement(bundle.slots['header-extra'])
      : undefined;
    const metrics = bundle.slots.metrics?.length
      ? buildMetricsElement(bundle.slots.metrics)
      : undefined;
    const footer = bundle.slots.footer?.length
      ? buildFooterElement(bundle.slots.footer)
      : undefined;
    return {
      ...(headerExtra ? { headerExtra } : {}),
      ...(metrics ? { metrics } : {}),
      ...(footer ? { footer } : {})
    };
  } catch {
    return {};
  }
}

/**
 * 将命名插槽元素幂等、故障隔离地挂载到任意飞书 Schema 2.0 卡片（标准回复卡 / AskUserQuestion / ConfirmAction / 声明式卡片）：
 * - 每次挂载先剥离旧的 `plugin_slot_*` 节点，流式刷新、终态更新或锁卡回调绝不重复叠加；
 * - `header-extra` 与 `metrics` 挂在顶部徽标/状态头之后，绝不破坏 `form` 容器与交互按钮；
 * - `footer` 挂在在途任务与底部会话链接之前，绝不进入 `form` 容器；
 * - 任何渲染异常静默兜底返回原卡片，绝不阻塞或炸掉主回复卡片。
 */
export function withLarkCardSlots(
  card: Record<string, unknown>,
  bundle: ResolvedCardSlotsBundle | undefined | null
): Record<string, unknown> {
  try {
    const body = card.body as { elements?: Array<Record<string, unknown>> } | undefined;
    if (!body || !Array.isArray(body.elements)) return card;

    const stripped = body.elements.filter(
      el => !(typeof el?.element_id === 'string' && LARK_CARD_SLOT_ELEMENT_IDS.has(el.element_id))
    );
    const hadExisting = stripped.length !== body.elements.length;
    const rendered = buildLarkCardSlotElements(bundle);
    const topElements = [rendered.headerExtra, rendered.metrics].filter(
      (el): el is Record<string, unknown> => Boolean(el)
    );
    const footerElement = rendered.footer;

    if (!topElements.length && !footerElement) {
      if (!hadExisting) return card;
      return { ...card, body: { ...body, elements: stripped } };
    }

    const nextElements = [...stripped];
    if (topElements.length) {
      let topInsertIndex = 0;
      while (
        topInsertIndex < nextElements.length
        && typeof nextElements[topInsertIndex]?.element_id === 'string'
        && TOP_ANCHOR_ELEMENT_IDS.has(nextElements[topInsertIndex]!.element_id as string)
      ) {
        topInsertIndex += 1;
      }
      nextElements.splice(topInsertIndex, 0, ...topElements);
    }

    if (footerElement) {
      let bottomInsertIndex = nextElements.length;
      while (bottomInsertIndex > 0 && isBottomFooterAnchor(nextElements[bottomInsertIndex - 1])) {
        bottomInsertIndex -= 1;
      }
      nextElements.splice(bottomInsertIndex, 0, footerElement);
    }

    return {
      ...card,
      body: {
        ...body,
        elements: nextElements
      }
    };
  } catch {
    return card;
  }
}

/** 带异常隔离与超时保护的飞书插槽安全解析包装器：任一错误或超时均静默返回 undefined，绝不阻塞主卡片发送。 */
export async function resolveLarkCardSlotsSafely(
  resolver: (() => Promise<ResolvedCardSlotsBundle | undefined>) | undefined,
  timeoutMs = 400
): Promise<ResolvedCardSlotsBundle | undefined> {
  if (!resolver) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(resolver).catch(() => undefined),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), Math.max(20, timeoutMs));
        timer.unref?.();
      })
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
