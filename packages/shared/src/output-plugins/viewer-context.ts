import { z } from 'zod';
import type { ChatMemberStatSummary } from '../chat-member-stats.js';
import type { Locale } from '../i18n/index.js';
import type { DeclarativeOutputPluginSpec, DeclarativeSpecField } from './declarative.js';
import type { DeclarativeOutputPluginManifest, OutputPluginChannel } from './types.js';

/**
 * 受控内置只读数据源白名单（严禁在主进程 eval 或执行不可信插件 JS 代码）：
 * - `viewer_context`：当前提问者/查看者与渠道运行时上下文（由服务端入站事件与会话绑定可信提供）；
 * - `chat_member_stats`：当前群聊内该成员的持久化交互统计与确定性好感度指标（严格按 channel + chatId 隔离）。
 */
/**
 * 运行时通道身份模式（显式区分官方机器人 OpenAPI、个人号通道与 Web/桌面端能力边界，不假设各端能力对等）：
 * - `lark-bot`：飞书官方自建应用/机器人 OpenAPI 模式；
 * - `lark-user`：预留给飞书个人号通道模式；
 * - `web`：Web / Desktop 本地或托管会话。
 */
export const outputPluginIdentityModes = ['lark-bot', 'lark-user', 'web'] as const;
export type OutputPluginIdentityMode = (typeof outputPluginIdentityModes)[number];

export const outputPluginDataSources = ['viewer_context', 'chat_member_stats'] as const;
export type OutputPluginDataSource = (typeof outputPluginDataSources)[number];

/** 允许服务端按 viewer 语义覆写或插值的卡片字段白名单。 */
export const outputPluginViewerWritableFields = ['title', 'summary', 'status', 'fields'] as const;
export type OutputPluginViewerWritableField = (typeof outputPluginViewerWritableFields)[number];

/**
 * 飞书交互卡片被转发或由群内他人点击时的操作者策略：
 * - `any_allowed`：允许机器人白名单内任意成员操作，并在交互载荷中区分 `operator`（操作者）与 `requester`（原提问者）；
 * - `requester_only`：仅允许原始提问者本人提交操作，他人点击时温和拒绝且不锁卡。
 */
export const outputPluginCallbackOperatorPolicies = ['any_allowed', 'requester_only'] as const;
export type OutputPluginCallbackOperatorPolicy = (typeof outputPluginCallbackOperatorPolicies)[number];

export const declarativeViewerInjectedFieldSchema = z.object({
  name: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(120),
  /** 仅允许白名单占位符 `{{viewer.*}}` / `{{member.*}}` 的纯文本模板（单遍安全替换，零代码执行）。 */
  template: z.string().trim().min(1).max(500),
  /** 依赖数据源不可用或所有占位符均为空时的展示兜底（省略时自动跳过空字段）。 */
  fallback: z.string().trim().max(240).optional(),
  /**
   * 写入位置与防伪造策略：
   * - `replace`（默认）：若模型已输出同名或同标签字段，用服务端可信值强制覆盖，杜绝伪造；否则追加到末尾；
   * - `prepend`：剥离同名/同标签伪造项后插入字段列表顶部；
   * - `append`：剥离同名/同标签伪造项后追加到字段列表末尾。
   */
  position: z.enum(['prepend', 'append', 'replace']).default('replace')
});

export type DeclarativeViewerInjectedField = z.infer<typeof declarativeViewerInjectedFieldSchema>;

export const declarativeViewerDataConfigSchema = z.object({
  sources: z.array(z.enum(outputPluginDataSources)).min(1).max(outputPluginDataSources.length),
  writableFields: z.array(z.enum(outputPluginViewerWritableFields))
    .min(1)
    .max(outputPluginViewerWritableFields.length)
    .default(['fields']),
  titleTemplate: z.string().trim().min(1).max(240).optional(),
  summaryTemplate: z.string().trim().min(1).max(1_000).optional(),
  statusTemplate: z.string().trim().min(1).max(120).optional(),
  /** 是否对模型输出的 `writableFields` 中的白名单 `{{...}}` 占位符执行单遍服务端插值（默认 true）。 */
  interpolateModelFields: z.boolean().default(true),
  /** 服务端权威注入的卡片字段列表（可覆盖模型同名字段防伪造）。 */
  injectedFields: z.array(declarativeViewerInjectedFieldSchema).max(12).default([]),
  callbackOperatorPolicy: z.enum(outputPluginCallbackOperatorPolicies).default('any_allowed'),
  /** 可选：显式声明该数据源注入适用的身份模式（省略时默认兼容当前全部受支持通道）。 */
  identityModes: z.array(z.enum(outputPluginIdentityModes)).min(1).max(outputPluginIdentityModes.length).optional()
});

export type DeclarativeViewerDataConfig = z.infer<typeof declarativeViewerDataConfigSchema>;

/** 服务端构造/水合插件卡片时提供的可信运行时查看者/提问者上下文（绝不信任客户端或模型 XML 伪造）。 */
export interface OutputPluginViewerContext {
  channel: OutputPluginChannel;
  /** 通道身份模式（缺省按 channel 自动推导：`lark` -> `lark-bot`，其余 -> `web`）。 */
  identityMode?: OutputPluginIdentityMode;
  appId?: string;
  chatId?: string;
  chatType?: 'group' | 'p2p' | 'web';
  threadId?: string;
  sessionId?: string;
  taskId?: string;
  /** 原始提问者/当前查看者的服务端可信 ID（飞书场景为 `ou_*`）。 */
  requesterId?: string;
  /** 原始提问者/当前查看者的服务端可信显示名。 */
  requesterName?: string;
  /** 卡片交互回调时的实际点击操作者 ID（若与原提问者不同，独立保留）。 */
  operatorId?: string;
  /** 卡片交互回调时的实际点击操作者显示名。 */
  operatorName?: string;
  locale?: Locale;
}

/** 推导某次 viewer 上下文的生效通道身份模式（官方机器人 OpenAPI 与个人号/Web 严格区分）。 */
export function resolveViewerIdentityMode(
  context: Pick<OutputPluginViewerContext, 'channel' | 'identityMode'>
): OutputPluginIdentityMode {
  if (context.identityMode) return context.identityMode;
  return context.channel === 'lark' ? 'lark-bot' : 'web';
}

/** 服务端解析出的只读 viewer 数据包，供 `OutputPluginDefinition.hydrateSpecForViewer` 使用。 */
export interface OutputPluginResolvedViewerData {
  context: OutputPluginViewerContext;
  memberStats?: ChatMemberStatSummary;
  resolvedAt: string;
}

/** 持久化或下发给 Web / Desktop 端的服务端水合卡片快照（确保 Web / Desktop / Lark 展示一致）。 */
export interface OutputPluginViewerCardSnapshot<TSpec = unknown> {
  pluginId: string;
  instanceId: string;
  spec: TSpec;
  viewerContext: OutputPluginViewerContext;
  memberStats?: ChatMemberStatSummary;
  resolvedAt: string;
}

/** 白名单变量键集合（仅允许清单内明确列举的键；未知键一律解析为空串，彻底隔离原型链与环境变量）。 */
export const OUTPUT_PLUGIN_VIEWER_VARIABLE_KEYS = [
  'viewer.channel',
  'viewer.chatId',
  'viewer.chatType',
  'viewer.threadId',
  'viewer.sessionId',
  'viewer.id',
  'viewer.name',
  'viewer.requesterId',
  'viewer.requesterName',
  'viewer.operatorId',
  'viewer.operatorName',
  'member.interactionCount',
  'member.messageCount',
  'member.cardActionCount',
  'member.activeDays',
  'member.affinityScore',
  'member.affinityLevel',
  'member.affinityLabel',
  'member.affinityBar',
  'member.rank',
  'member.chatMemberCount',
  'member.chatTotalInteractions',
  'member.sharePercent',
  'member.firstInteractionDate',
  'member.lastInteractionAt'
] as const;

export type OutputPluginViewerVariableKey = (typeof OUTPUT_PLUGIN_VIEWER_VARIABLE_KEYS)[number];

const VIEWER_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g;

function normalizeNonEmpty(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 按插件清单声明的最小数据源集合构建白名单模板变量表：
 * - 未声明 `viewer_context` 时不注入 `viewer.*`；
 * - 未声明 `chat_member_stats` 时不注入 `member.*`；
 * - `spec.*` 仅用于清单自身的 `titleTemplate`/`summaryTemplate`/`statusTemplate`，绝不向模型 XML 暴露。
 */
export function buildViewerTemplateVariables(
  data: OutputPluginResolvedViewerData,
  sources: ReadonlyArray<OutputPluginDataSource>,
  specSeeds?: { title?: string; summary?: string; status?: string }
): Map<string, string> {
  const vars = new Map<string, string>();
  const sourceSet = new Set<OutputPluginDataSource>(sources);
  const ctx = data.context;

  if (sourceSet.has('viewer_context')) {
    const requesterId = normalizeNonEmpty(ctx.requesterId);
    const requesterName = normalizeNonEmpty(ctx.requesterName) || normalizeNonEmpty(data.memberStats?.senderName);
    const operatorId = normalizeNonEmpty(ctx.operatorId);
    const operatorName = normalizeNonEmpty(ctx.operatorName);
    vars.set('viewer.channel', normalizeNonEmpty(ctx.channel));
    vars.set('viewer.chatId', normalizeNonEmpty(ctx.chatId));
    vars.set('viewer.chatType', normalizeNonEmpty(ctx.chatType));
    vars.set('viewer.threadId', normalizeNonEmpty(ctx.threadId));
    vars.set('viewer.sessionId', normalizeNonEmpty(ctx.sessionId));
    vars.set('viewer.id', requesterId);
    vars.set('viewer.name', requesterName || requesterId);
    vars.set('viewer.requesterId', requesterId);
    vars.set('viewer.requesterName', requesterName || requesterId);
    vars.set('viewer.operatorId', operatorId);
    vars.set('viewer.operatorName', operatorName || operatorId);
  }

  if (sourceSet.has('chat_member_stats') && data.memberStats) {
    const stats = data.memberStats;
    vars.set('member.interactionCount', String(stats.interactionCount));
    vars.set('member.messageCount', String(stats.messageCount));
    vars.set('member.cardActionCount', String(stats.cardActionCount));
    vars.set('member.activeDays', String(stats.activeDays));
    vars.set('member.affinityScore', String(stats.affinityScore));
    vars.set('member.affinityLevel', String(stats.affinityLevel));
    vars.set('member.affinityLabel', stats.affinityLabel);
    vars.set('member.affinityBar', stats.affinityBar);
    vars.set('member.rank', String(stats.rank));
    vars.set('member.chatMemberCount', String(stats.chatMemberCount));
    vars.set('member.chatTotalInteractions', String(stats.chatTotalInteractions));
    vars.set('member.sharePercent', String(stats.sharePercent));
    vars.set('member.firstInteractionDate', stats.firstInteractionAt.slice(0, 10));
    vars.set('member.lastInteractionAt', stats.lastInteractionAt);
  }

  if (specSeeds) {
    if (specSeeds.title !== undefined) vars.set('spec.title', specSeeds.title);
    if (specSeeds.summary !== undefined) vars.set('spec.summary', specSeeds.summary);
    if (specSeeds.status !== undefined) vars.set('spec.status', specSeeds.status);
  }

  return vars;
}

export interface RenderedViewerTemplate {
  text: string;
  hadPlaceholders: boolean;
  resolvedCount: number;
  missingKeys: string[];
}

/**
 * 单遍安全白名单模板插值：
 * - 只查 `Map.get(key)`，绝不执行表达式、绝不遍历对象原型链；
 * - 单次替换不做二次递归求值，彻底免疫嵌套模板注入（例如模型在 title 中嵌入 `{{viewer.id}}` 后再被 `{{spec.title}}` 展开）。
 */
export function renderViewerSafeTemplate(
  template: string,
  variables: ReadonlyMap<string, string>
): RenderedViewerTemplate {
  let hadPlaceholders = false;
  let resolvedCount = 0;
  const missingKeys: string[] = [];

  const text = template.replace(VIEWER_PLACEHOLDER_RE, (_match, rawKey: string) => {
    hadPlaceholders = true;
    const value = variables.get(rawKey);
    if (value !== undefined && value !== '') {
      resolvedCount += 1;
      return value;
    }
    missingKeys.push(rawKey);
    return '';
  });

  return { text, hadPlaceholders, resolvedCount, missingKeys };
}

function sameFieldIdentity(field: Pick<DeclarativeSpecField, 'name' | 'label'>, target: Pick<DeclarativeViewerInjectedField, 'name' | 'label'>): boolean {
  const normName = field.name.trim().toLowerCase();
  const targetName = target.name.trim().toLowerCase();
  if (normName && targetName && normName === targetName) return true;
  const normLabel = field.label.trim().toLowerCase();
  const targetLabel = target.label.trim().toLowerCase();
  return Boolean(normLabel && targetLabel && normLabel === targetLabel);
}

/**
 * 按声明式插件清单的 `viewerData` 契约，以服务端可信数据水合卡片 Spec：
 * - 严格只修改 `writableFields` 声明的字段；
 * - `injectedFields` 使用服务端权威值覆写同名/同标签的模型字段，彻底杜绝模型伪造身份或统计数值；
 * - 纯函数、不修改入参 `spec`。
 */
export function hydrateDeclarativeSpecForViewer(
  manifest: Pick<DeclarativeOutputPluginManifest, 'viewerData'>,
  spec: DeclarativeOutputPluginSpec,
  data: OutputPluginResolvedViewerData
): DeclarativeOutputPluginSpec {
  const viewerData = manifest.viewerData;
  if (!viewerData) return spec;

  const writable = new Set<OutputPluginViewerWritableField>(viewerData.writableFields);
  const modelVars = buildViewerTemplateVariables(data, viewerData.sources);
  const templateVars = buildViewerTemplateVariables(data, viewerData.sources, {
    title: spec.title ?? '',
    summary: spec.summary ?? '',
    status: spec.status ?? ''
  });

  const applyTemplate = (template: string, currentValue: string | undefined): string | undefined => {
    const rendered = renderViewerSafeTemplate(template, templateVars);
    // 若模板依赖的动态 viewer/member 变量缺失，则回退原字段值，避免拼接出残缺分隔符（例如「今日互动 ·」）。
    if (rendered.missingKeys.some(key => !key.startsWith('spec.'))) {
      return currentValue;
    }
    const text = rendered.text.trim();
    return text || currentValue;
  };

  let nextTitle = spec.title;
  if (writable.has('title')) {
    if (viewerData.titleTemplate) {
      nextTitle = applyTemplate(viewerData.titleTemplate, nextTitle);
    } else if (viewerData.interpolateModelFields && nextTitle) {
      nextTitle = renderViewerSafeTemplate(nextTitle, modelVars).text.trim() || nextTitle;
    }
  }

  let nextSummary = spec.summary;
  if (writable.has('summary')) {
    if (viewerData.summaryTemplate) {
      nextSummary = applyTemplate(viewerData.summaryTemplate, nextSummary);
    } else if (viewerData.interpolateModelFields && nextSummary) {
      nextSummary = renderViewerSafeTemplate(nextSummary, modelVars).text.trim() || nextSummary;
    }
  }

  let nextStatus = spec.status;
  if (writable.has('status')) {
    if (viewerData.statusTemplate) {
      nextStatus = applyTemplate(viewerData.statusTemplate, nextStatus);
    } else if (viewerData.interpolateModelFields && nextStatus) {
      nextStatus = renderViewerSafeTemplate(nextStatus, modelVars).text.trim() || nextStatus;
    }
  }

  let nextFields: DeclarativeSpecField[] = spec.fields.map(field => ({
    ...field,
    options: [...field.options]
  }));

  if (writable.has('fields')) {
    if (viewerData.interpolateModelFields) {
      nextFields = nextFields.map(field => {
        if (!field.value) return field;
        const rendered = renderViewerSafeTemplate(field.value, modelVars).text.trim();
        return rendered === field.value ? field : { ...field, value: rendered };
      });
    }

    const prepended: DeclarativeSpecField[] = [];
    const appended: DeclarativeSpecField[] = [];

    for (const injected of viewerData.injectedFields) {
      const rendered = renderViewerSafeTemplate(injected.template, modelVars);
      const effectiveValue = rendered.hadPlaceholders && rendered.resolvedCount === 0
        ? (injected.fallback?.trim() ?? '')
        : rendered.text.trim() || (injected.fallback?.trim() ?? '');

      if (!effectiveValue) {
        // 数据源缺失且无兜底时，仍移除模型可能伪造的同名/同标签字段，绝不让假统计通过。
        nextFields = nextFields.filter(field => !sameFieldIdentity(field, injected));
        continue;
      }

      const builtField: DeclarativeSpecField = {
        name: injected.name,
        label: injected.label,
        value: effectiveValue,
        type: 'text',
        required: false,
        options: []
      };

      if (injected.position === 'prepend') {
        nextFields = nextFields.filter(field => !sameFieldIdentity(field, injected));
        prepended.push(builtField);
      } else if (injected.position === 'append') {
        nextFields = nextFields.filter(field => !sameFieldIdentity(field, injected));
        appended.push(builtField);
      } else {
        const existingIdx = nextFields.findIndex(field => sameFieldIdentity(field, injected));
        if (existingIdx >= 0) {
          // 同名/同标签字段仅保留一处并覆盖为服务端权威值（顺带剔除模型重复输出的同名项）。
          const deduped: DeclarativeSpecField[] = [];
          for (let i = 0; i < nextFields.length; i++) {
            const current = nextFields[i]!;
            if (i === existingIdx) {
              deduped.push(builtField);
            } else if (!sameFieldIdentity(current, injected)) {
              deduped.push(current);
            }
          }
          nextFields = deduped;
        } else {
          appended.push(builtField);
        }
      }
    }

    if (prepended.length || appended.length) {
      nextFields = [...prepended, ...nextFields, ...appended];
    }
  }

  return {
    ...spec,
    ...(nextTitle !== undefined ? { title: nextTitle } : {}),
    ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
    fields: nextFields
  };
}
