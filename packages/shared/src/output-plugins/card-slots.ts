import { z } from 'zod';
import {
  buildViewerTemplateVariables,
  outputPluginDataSources,
  outputPluginIdentityModes,
  renderViewerSafeTemplate,
  resolveViewerIdentityMode,
  type OutputPluginDataSource,
  type OutputPluginResolvedViewerData
} from './viewer-context.js';
import type {
  OutputPluginAccentTone,
  OutputPluginChannel,
  OutputPluginMetadata
} from './types.js';

/** 支持插件挂载命名插槽的宿主卡片类型。 */
export const cardSlotHostKinds = [
  'standard-reply',
  'ask-user-question',
  'confirm-action',
  'declarative-card'
] as const;
export type CardSlotHostKind = (typeof cardSlotHostKinds)[number];

/** 内置与声明式卡片统一暴露的稳定命名插槽。 */
export const cardSlotNames = ['header-extra', 'metrics', 'footer'] as const;
export type CardSlotName = (typeof cardSlotNames)[number];

/** 只读插槽的受控渲染形态（v1 仅开放只读展示，禁止执行任意脚本或交互钩子）。 */
export const cardSlotDisplayKinds = ['badge', 'metrics', 'text'] as const;
export type CardSlotDisplayKind = (typeof cardSlotDisplayKinds)[number];

/**
 * 卡片被转发或由他人点击回调后，插槽数据绑定的查看者身份语义：
 * - `requester`（默认）：始终锚定该卡片所属轮次的原始提问者（跨流式刷新、终态与锁卡稳定一致）；
 * - `operator_or_requester`：在他人点击回调重绘锁定卡时，优先按实际操作者身份计算插槽数据。
 */
export const cardSlotViewerBindings = ['requester', 'operator_or_requester'] as const;
export type CardSlotViewerBinding = (typeof cardSlotViewerBindings)[number];

/** 多插件挂载同一命名插槽时的所有权策略（对齐具名 slot 的共享/独占所有权模型）。 */
export const cardSlotOwnershipModes = ['multi', 'exclusive'] as const;
export type CardSlotOwnershipMode = (typeof cardSlotOwnershipModes)[number];

/** 宿主卡片生命周期阶段（插槽按声明的阶段随卡片流式/终态/锁卡一起幂等重渲染）。 */
export const cardSlotLifecyclePhases = [
  'queued',
  'running',
  'completed',
  'failed',
  'interrupted',
  'pending',
  'answered'
] as const;
export type CardSlotLifecyclePhase = (typeof cardSlotLifecyclePhases)[number];

const cardSlotAccentTones = ['sky', 'emerald', 'amber', 'rose', 'violet', 'zinc'] as const;

export const DEFAULT_CARD_SLOT_HOSTS: readonly CardSlotHostKind[] = [
  'standard-reply',
  'ask-user-question',
  'confirm-action'
];

export const DEFAULT_CARD_SLOT_PHASES: readonly CardSlotLifecyclePhase[] = [
  'completed',
  'pending',
  'answered'
];

export interface CardSlotDefinition {
  readonly slot: CardSlotName;
  readonly supportedHosts: readonly CardSlotHostKind[];
  readonly readOnly: true;
  readonly ownershipMode: CardSlotOwnershipMode;
  /** 单个插槽允许挂载的最大插件条目数（硬上限，防止多插件撑爆卡片）。 */
  readonly maxEntries: number;
  /** 单个插件条目最多输出的子项数（如 metrics 指标格数）。 */
  readonly maxItemsPerEntry: number;
  /** 单个展示项文本字符预算上限（防止超长内容拉爆卡片高度与飞书 24KB 限额）。 */
  readonly maxCharsPerItem: number;
  /** 整个插槽跨插件累计最大字符预算。 */
  readonly maxTotalChars: number;
}

/**
 * 卡片插槽注册表（Single Source of Truth，Web 与飞书双端共用）：
 * 明确每个命名插槽的宿主范围、只读约束、所有权模式与数量/高度（字符）硬预算。
 */
export const CARD_SLOT_REGISTRY: Readonly<Record<CardSlotName, CardSlotDefinition>> = Object.freeze({
  'header-extra': Object.freeze({
    slot: 'header-extra',
    supportedHosts: cardSlotHostKinds,
    readOnly: true,
    ownershipMode: 'multi',
    maxEntries: 2,
    maxItemsPerEntry: 2,
    maxCharsPerItem: 48,
    maxTotalChars: 96
  }),
  metrics: Object.freeze({
    slot: 'metrics',
    supportedHosts: cardSlotHostKinds,
    readOnly: true,
    ownershipMode: 'multi',
    maxEntries: 3,
    maxItemsPerEntry: 4,
    maxCharsPerItem: 64,
    maxTotalChars: 240
  }),
  footer: Object.freeze({
    slot: 'footer',
    supportedHosts: cardSlotHostKinds,
    readOnly: true,
    ownershipMode: 'multi',
    maxEntries: 2,
    maxItemsPerEntry: 1,
    maxCharsPerItem: 160,
    maxTotalChars: 280
  })
});

export function getCardSlotDefinition(slot: CardSlotName): CardSlotDefinition {
  return CARD_SLOT_REGISTRY[slot];
}

export function listCardSlotsForHost(host: CardSlotHostKind): CardSlotDefinition[] {
  return cardSlotNames
    .map(name => CARD_SLOT_REGISTRY[name])
    .filter(def => def.supportedHosts.includes(host));
}

export const declarativeCardSlotMetricItemSchema = z.object({
  label: z.string().trim().min(1).max(40),
  /** 仅允许白名单占位符 `{{viewer.*}}` / `{{member.*}}` 的纯文本模板（单遍安全替换，零 eval）。 */
  template: z.string().trim().min(1).max(200),
  fallback: z.string().trim().max(80).optional()
});

export type DeclarativeCardSlotMetricItem = z.infer<typeof declarativeCardSlotMetricItemSchema>;

export const declarativeCardSlotContributionSchema = z.object({
  /** 插件内稳定的插槽条目 ID（用于确定性排序与幂等去重）。 */
  id: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'slot id 仅允许小写字母、数字及 . _ -'),
  /** 挂载目标命名插槽。 */
  slot: z.enum(cardSlotNames),
  /** 挂载目标宿主卡片列表（默认覆盖标准回复卡、询问卡与确认卡）。 */
  hosts: z.array(z.enum(cardSlotHostKinds)).min(1).max(cardSlotHostKinds.length)
    .default([...DEFAULT_CARD_SLOT_HOSTS]),
  /** 同槽排序优先级：数值越小越靠前（同值按 pluginId、id 稳定字典序）。 */
  priority: z.number().int().min(0).max(10_000).default(100),
  /** 卡片回调/转发场景的身份绑定语义：默认锚定原提问者 `requester`。 */
  viewerBinding: z.enum(cardSlotViewerBindings).default('requester'),
  /** 生效的宿主生命周期阶段（默认在终态回复与待操作/已响应交互卡渲染；可按需加入 `running` 随流式刷新）。 */
  phases: z.array(z.enum(cardSlotLifecyclePhases)).min(1).max(cardSlotLifecyclePhases.length)
    .default([...DEFAULT_CARD_SLOT_PHASES]),
  /** 依赖的受控服务端只读数据源白名单（默认 `['viewer_context', 'chat_member_stats']`）。 */
  requiredSources: z.array(z.enum(outputPluginDataSources)).min(1).max(outputPluginDataSources.length)
    .default(['viewer_context', 'chat_member_stats']),
  /** 可选：显式声明该插槽适用的身份模式（如仅 `['lark-bot']` 或 `['lark-bot', 'web']`，区分官方 bot 与个人号/Web 能力边界）。 */
  identityModes: z.array(z.enum(outputPluginIdentityModes)).min(1).max(outputPluginIdentityModes.length).optional(),
  /** 只读视觉形态：`badge`（紧凑胶囊）/ `metrics`（指标键值条）/ `text`（轻量注脚文本）。 */
  display: z.enum(cardSlotDisplayKinds).default('text'),
  tone: z.enum(cardSlotAccentTones).default('zinc'),
  /** `badge` 或 `text` 形态下的可选短标签前缀。 */
  label: z.string().trim().max(40).optional(),
  /** `badge` 或 `text` 形态下的单遍白名单模板（零 eval）。 */
  template: z.string().trim().min(1).max(320).optional(),
  /** 数据源缺失或占位符全为空时的展示兜底（省略时静默跳过，绝不输出空壳或原始 `{{...}}`）。 */
  fallback: z.string().trim().max(160).optional(),
  /** `metrics` 形态下的指标项列表（最多 4 项）。 */
  items: z.array(declarativeCardSlotMetricItemSchema).min(1).max(4).optional()
}).superRefine((val, ctx) => {
  if (val.display === 'metrics') {
    if (!val.items?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['items'],
        message: 'display="metrics" 时必须提供至少 1 项 items'
      });
    }
  } else if (!val.template?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['template'],
      message: `display="${val.display}" 时必须提供 template`
    });
  }
});

export type DeclarativeCardSlotContribution = z.infer<typeof declarativeCardSlotContributionSchema>;

export interface ResolvedCardSlotItem {
  label?: string;
  text: string;
}

export interface ResolvedCardSlotEntry {
  pluginId: string;
  pluginName: string;
  slotId: string;
  slot: CardSlotName;
  priority: number;
  display: CardSlotDisplayKind;
  tone: OutputPluginAccentTone;
  viewerBinding: CardSlotViewerBinding;
  items: ResolvedCardSlotItem[];
}

export interface ResolvedCardSlotError {
  pluginId: string;
  slotId: string;
  message: string;
}

export interface ResolvedCardSlotsBundle {
  host: CardSlotHostKind;
  phase: CardSlotLifecyclePhase;
  slots: Partial<Record<CardSlotName, ResolvedCardSlotEntry[]>>;
  /** 因超出插槽数量、独占模式或总字符预算被安全截断/省略的条目计数。 */
  truncated?: Partial<Record<CardSlotName, number>>;
  /** 单个插件插槽求值失败时的隔离错误记录（绝不抛出阻塞宿主卡片）。 */
  errors?: ResolvedCardSlotError[];
  resolvedAt: string;
}

export interface CardSlotPluginCandidate extends Pick<
  OutputPluginMetadata,
  'id' | 'name' | 'capabilities' | 'supportedChannels' | 'unsupportedChannels'
> {
  cardSlots?: ReadonlyArray<DeclarativeCardSlotContribution>;
  /** 可选自定义只读插槽求值钩子（仅限进程内可信代码/单测异常隔离验证，本地 JSON 插件永远只走声明式模板）。 */
  resolveCardSlotItems?: (
    contribution: DeclarativeCardSlotContribution,
    data: OutputPluginResolvedViewerData
  ) => ResolvedCardSlotItem[] | undefined;
}

export interface ResolveCardSlotsInput {
  plugins: ReadonlyArray<CardSlotPluginCandidate>;
  enabledPluginIds?: ReadonlySet<string>;
  host: CardSlotHostKind;
  phase: CardSlotLifecyclePhase;
  channel: OutputPluginChannel;
  requesterData: OutputPluginResolvedViewerData;
  operatorData?: OutputPluginResolvedViewerData;
  /** 可选注册表覆盖（用于测试或自定义所有权/预算策略，默认严格使用 `CARD_SLOT_REGISTRY`）。 */
  registryOverrides?: Partial<Record<CardSlotName, Partial<CardSlotDefinition>>>;
  /** 可选显式槽位独占归属配置（参照 OpenClaw `plugins.slots.<name>`：配置后仅允许指定 pluginId 挂载到该槽）。 */
  slotOwners?: Partial<Record<CardSlotName, string>>;
  /** 可选按插件粒度的高敏群统计授权判定（返回 false 时对该插件剥离 `memberStats`，严禁越权读取）。 */
  allowMemberStatsForPlugin?: (pluginId: string) => boolean;
  resolvedAt?: string;
}

function truncateSlotText(raw: string, maxChars: number): string {
  const compact = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  let cut = Math.max(1, maxChars - 1);
  const code = compact.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff && cut > 1) cut -= 1;
  return `${compact.slice(0, cut).trimEnd()}…`;
}

function supportsChannel(plugin: CardSlotPluginCandidate, channel: OutputPluginChannel): boolean {
  if (plugin.unsupportedChannels?.includes(channel)) return false;
  if (plugin.supportedChannels?.length) return plugin.supportedChannels.includes(channel);
  if (channel === 'lark') return Boolean(plugin.capabilities?.lark);
  return Boolean(plugin.capabilities?.web);
}

function renderTemplateOrFallback(
  template: string,
  fallback: string | undefined,
  vars: ReadonlyMap<string, string>
): string {
  const rendered = renderViewerSafeTemplate(template, vars);
  // 若模板依赖任何动态变量但缺失（例如群统计未命中或私聊/Web 无统计），安全回退 fallback 或跳过，避免残缺分隔符或空壳。
  if (rendered.hadPlaceholders && (rendered.resolvedCount === 0 || rendered.missingKeys.length > 0)) {
    return fallback?.trim() ?? '';
  }
  return rendered.text.trim() || (fallback?.trim() ?? '');
}

function renderContributionItems(
  contribution: DeclarativeCardSlotContribution,
  data: OutputPluginResolvedViewerData
): ResolvedCardSlotItem[] {
  const vars = buildViewerTemplateVariables(data, contribution.requiredSources);
  if (contribution.display === 'metrics') {
    const out: ResolvedCardSlotItem[] = [];
    for (const item of contribution.items ?? []) {
      const value = renderTemplateOrFallback(item.template, item.fallback, vars);
      if (!value) continue;
      out.push({ label: item.label.trim(), text: value });
    }
    return out;
  }
  const value = contribution.template
    ? renderTemplateOrFallback(contribution.template, contribution.fallback, vars)
    : '';
  if (!value) return [];
  const label = contribution.label?.trim();
  return [{ ...(label ? { label } : {}), text: value }];
}

function entryCharCost(entry: Pick<ResolvedCardSlotEntry, 'items'>): number {
  let total = 0;
  for (const item of entry.items) {
    total += (item.label?.length ?? 0) + item.text.length;
  }
  return total;
}

/**
 * 纯函数、确定性、强故障隔离的卡片插槽解析与预算裁决引擎：
 * 1. 按宿主卡片类型、生命周期阶段与通道能力过滤已启用插件的插槽声明；
 * 2. 单插件独立 `try/catch` 隔离，任一插件异常仅记入 `errors`，绝不阻塞宿主卡片；
 * 3. 严格依据 `viewerBinding` 选用服务端可信的 `requesterData` / `operatorData`，零 `eval`；
 * 4. 同槽按 `(priority ASC, pluginId ASC, slotId ASC)` 确定性排序，严格执行所有权模式（`multi`/`exclusive`）与数量/字符硬预算。
 */
export function resolveCardSlots(input: ResolveCardSlotsInput): ResolvedCardSlotsBundle {
  const resolvedAt = input.resolvedAt ?? input.requesterData.resolvedAt ?? new Date().toISOString();
  const candidatesBySlot = new Map<CardSlotName, ResolvedCardSlotEntry[]>();
  const errors: ResolvedCardSlotError[] = [];

  for (const plugin of input.plugins) {
    if (input.enabledPluginIds && !input.enabledPluginIds.has(plugin.id)) continue;
    if (!plugin.cardSlots?.length) continue;
    if (!supportsChannel(plugin, input.channel)) continue;

    for (const contribution of plugin.cardSlots) {
      const slotName = contribution.slot;
      const baseDef = CARD_SLOT_REGISTRY[slotName];
      if (!baseDef) continue;
      const slotDef: CardSlotDefinition = input.registryOverrides?.[slotName]
        ? { ...baseDef, ...input.registryOverrides[slotName], slot: slotName, readOnly: true }
        : baseDef;

      if (!slotDef.supportedHosts.includes(input.host)) continue;
      if (!contribution.hosts.includes(input.host)) continue;
      if (!contribution.phases.includes(input.phase)) continue;

      const rawSelectedData = contribution.viewerBinding === 'operator_or_requester'
        ? (input.operatorData ?? input.requesterData)
        : input.requesterData;
      if (contribution.identityModes?.length) {
        const mode = resolveViewerIdentityMode(rawSelectedData.context);
        if (!contribution.identityModes.includes(mode)) continue;
      }
      const allowMemberStats = input.allowMemberStatsForPlugin ? input.allowMemberStatsForPlugin(plugin.id) : true;
      const selectedData: OutputPluginResolvedViewerData = !allowMemberStats && rawSelectedData.memberStats
        ? { context: rawSelectedData.context, resolvedAt: rawSelectedData.resolvedAt }
        : rawSelectedData;

      try {
        const rawItems = typeof plugin.resolveCardSlotItems === 'function'
          ? (plugin.resolveCardSlotItems(contribution, selectedData) ?? [])
          : renderContributionItems(contribution, selectedData);
        const boundedItems: ResolvedCardSlotItem[] = [];
        for (const item of rawItems.slice(0, slotDef.maxItemsPerEntry)) {
          const text = truncateSlotText(String(item?.text ?? ''), slotDef.maxCharsPerItem);
          if (!text) continue;
          const label = item?.label ? truncateSlotText(String(item.label), 40) : undefined;
          boundedItems.push({ ...(label ? { label } : {}), text });
        }
        if (!boundedItems.length) continue;

        const list = candidatesBySlot.get(slotName) ?? [];
        list.push({
          pluginId: plugin.id,
          pluginName: plugin.name,
          slotId: contribution.id,
          slot: slotName,
          priority: contribution.priority,
          display: contribution.display,
          tone: contribution.tone,
          viewerBinding: contribution.viewerBinding,
          items: boundedItems
        });
        candidatesBySlot.set(slotName, list);
      } catch (error) {
        errors.push({
          pluginId: plugin.id,
          slotId: contribution.id,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  const slots: Partial<Record<CardSlotName, ResolvedCardSlotEntry[]>> = {};
  const truncated: Partial<Record<CardSlotName, number>> = {};

  for (const slotName of cardSlotNames) {
    const rawList = candidatesBySlot.get(slotName);
    if (!rawList?.length) continue;
    const baseDef = CARD_SLOT_REGISTRY[slotName];
    const slotDef: CardSlotDefinition = input.registryOverrides?.[slotName]
      ? { ...baseDef, ...input.registryOverrides[slotName], slot: slotName, readOnly: true }
      : baseDef;

    // 确定性排序：priority 升序 -> pluginId 字典序 -> slotId 字典序
    rawList.sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority;
      const byPlugin = left.pluginId.localeCompare(right.pluginId);
      if (byPlugin !== 0) return byPlugin;
      return left.slotId.localeCompare(right.slotId);
    });

    const maxAllowedEntries = slotDef.ownershipMode === 'exclusive' ? 1 : slotDef.maxEntries;
    const pinnedOwner = input.slotOwners?.[slotName]?.trim();
    const accepted: ResolvedCardSlotEntry[] = [];
    let usedChars = 0;
    let dropped = 0;

    for (const entry of rawList) {
      if (pinnedOwner && entry.pluginId !== pinnedOwner) {
        dropped += 1;
        continue;
      }
      if (accepted.length >= maxAllowedEntries) {
        dropped += 1;
        continue;
      }
      const cost = entryCharCost(entry);
      if (usedChars + cost > slotDef.maxTotalChars) {
        // 若已有条目，超出总字符预算的后续低优先级条目直接裁剪；若首条略超则进一步压缩单条文本
        if (accepted.length > 0) {
          dropped += 1;
          continue;
        }
        const remaining = Math.max(12, slotDef.maxTotalChars);
        const firstItem = entry.items[0]!;
        const trimmedLabel = firstItem.label ? truncateSlotText(firstItem.label, Math.min(20, Math.floor(remaining / 3))) : undefined;
        const textBudget = Math.max(8, remaining - (trimmedLabel?.length ?? 0));
        const clipped: ResolvedCardSlotEntry = {
          ...entry,
          items: [{
            ...(trimmedLabel ? { label: trimmedLabel } : {}),
            text: truncateSlotText(firstItem.text, textBudget)
          }]
        };
        accepted.push(clipped);
        usedChars += entryCharCost(clipped);
        continue;
      }
      accepted.push(entry);
      usedChars += cost;
    }

    if (accepted.length > 0) {
      slots[slotName] = accepted;
    }
    if (dropped > 0) {
      truncated[slotName] = dropped;
    }
  }

  return {
    host: input.host,
    phase: input.phase,
    slots,
    ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    resolvedAt
  };
}

export function hasCardSlotEntries(bundle: ResolvedCardSlotsBundle | undefined | null): boolean {
  if (!bundle?.slots) return false;
  return cardSlotNames.some(name => Boolean(bundle.slots[name]?.length));
}

export function countCardSlotEntries(bundle: ResolvedCardSlotsBundle | undefined | null): number {
  if (!bundle?.slots) return 0;
  let total = 0;
  for (const name of cardSlotNames) {
    total += bundle.slots[name]?.length ?? 0;
  }
  return total;
}
