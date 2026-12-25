import {
  isValidLarkOpenId,
  makeId,
  tShared,
  type ConfigRepository,
  type Locale,
  type SharedMessageKey
} from '@agent-dock/agent-dock-shared';
import { getActiveServerLocale } from '../locale-service.js';
import {
  isLarkOperatorAllowed,
  readLarkAccessConfig,
  resolveLarkAccessConfig,
  type LarkAccessResolveService
} from '../lark/access-config.js';
import {
  buildLarkCompactCardBody,
  buildLarkCompactCardHeader,
  buildLarkCompactFooterElements
} from '../lark/card-layout.js';
import { webAccessSessionToken } from '../web-access.js';
import type { StoredLarkConfig } from '../lark/config.js';
import {
  buildInteractionSourceLarkBadge,
  buildLarkMentionElement,
  buildLarkSourceBadgeElement,
  type LarkCardService,
  type LarkCardSourceBadge
} from '../lark/service.js';
import {
  DEFAULT_ELDER_NAG_SNOOZE_TURNS,
  formatCompactTokenCount,
  STAGE_POLICY,
  type CatRecord,
  type HandoffRecord,
  type LifeStage,
  type LifecycleMetricKey,
  type LifecycleMetrics,
  type MetricReason
} from './lifecycle.js';

export const LARK_LIFECYCLE_HANDOFF_ACTION = 'lifecycle_handoff_action';

export type LifecycleHandoffCardDecision = 'confirm' | 'cancel' | 'skip' | 'snooze_10';
export type LifecycleHandoffDecisionSource = 'lark' | 'web' | 'cli' | 'auto';

export interface ParsedLifecycleHandoffCardAction {
  handoffId?: string;
  catId?: string;
  cardId?: string;
  decision: LifecycleHandoffCardDecision;
}

export function createLifecycleHandoffLarkCardId(): string {
  return makeId('hcard');
}

function parseRawActionValue(value: unknown): Record<string, unknown> | undefined {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return undefined; }
  }
  if (!raw || typeof raw !== 'object') return undefined;
  return raw as Record<string, unknown>;
}

export function isLifecycleHandoffCardAction(value: unknown): boolean {
  const parsed = parseRawActionValue(value);
  return parsed?.action === LARK_LIFECYCLE_HANDOFF_ACTION;
}

export function parseLifecycleHandoffCardAction(value: unknown): ParsedLifecycleHandoffCardAction | undefined {
  const parsed = parseRawActionValue(value);
  if (!parsed || parsed.action !== LARK_LIFECYCLE_HANDOFF_ACTION) return undefined;
  const handoffId = typeof parsed.handoff_id === 'string'
    ? parsed.handoff_id.trim()
    : typeof parsed.handoffId === 'string'
      ? parsed.handoffId.trim()
      : '';
  const catId = typeof parsed.cat_id === 'string'
    ? parsed.cat_id.trim()
    : typeof parsed.catId === 'string'
      ? parsed.catId.trim()
      : '';
  const decision = parsed.decision === 'confirm'
    || parsed.decision === 'cancel'
    || parsed.decision === 'skip'
    || parsed.decision === 'snooze_10'
    ? parsed.decision
    : undefined;
  if ((!handoffId && !catId) || !decision) return undefined;
  const cardId = typeof parsed.card_id === 'string' && parsed.card_id.trim()
    ? parsed.card_id.trim()
    : undefined;
  return {
    ...(handoffId ? { handoffId } : {}),
    ...(catId ? { catId } : {}),
    ...(cardId ? { cardId } : {}),
    decision
  };
}

function truncatePlain(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(1, maxLength - 1))}…`;
}

function escapeLarkInlineMd(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\`*_[\]<>~|])/g, '\\$1')
    .trim();
}

function formatMetricValueForLocale(metric: LifecycleMetricKey, value: number, locale: Locale): string {
  if (metric === 'contextPercent') return `${Math.round(value)}%`;
  if (metric === 'uptimeDays') {
    const days = Math.round(value * 10) / 10;
    return locale === 'en-US' ? `${days}d` : `${days} 天`;
  }
  if (metric === 'compactions') {
    const count = Math.round(value);
    return locale === 'en-US' ? `${count}x` : `${count} 次`;
  }
  if (metric === 'totalTokens') return formatCompactTokenCount(value);
  return String(Math.round(value));
}

function localizedMetricLabel(metric: LifecycleMetricKey, locale: Locale): string {
  const key = `lark.handoff.metricLabel.${metric}` as SharedMessageKey;
  return tShared(locale, key);
}

function localizedStageLabel(stage: LifeStage, locale: Locale): string {
  const key = `lark.handoff.stage.${stage}` as SharedMessageKey;
  return tShared(locale, key);
}

export function formatLifecycleReasonForLocale(reason: MetricReason, locale: Locale): string {
  return `${localizedMetricLabel(reason.metric, locale)} ${formatMetricValueForLocale(reason.metric, reason.value, locale)}/${formatMetricValueForLocale(reason.metric, reason.threshold, locale)}`;
}

function formatTimestamp(iso: string | null | undefined, locale: Locale): string {
  if (!iso) return locale === 'en-US' ? 'just now' : '刚刚';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatActor(locale: Locale, source: LifecycleHandoffDecisionSource, actor?: string): string {
  const trimmed = actor?.trim();
  if (source === 'lark') {
    const label = tShared(locale, 'source.lark');
    return trimmed ? tShared(locale, 'lark.handoff.actorFormat', { source: label, actor: trimmed }) : label;
  }
  if (source === 'web') {
    const label = tShared(locale, 'source.web');
    return trimmed ? tShared(locale, 'lark.handoff.actorFormat', { source: label, actor: trimmed }) : label;
  }
  if (source === 'cli') {
    return trimmed ? `CLI · ${trimmed}` : 'CLI';
  }
  return tShared(locale, 'source.auto');
}

function buildMetricsHighlights(metrics: Partial<LifecycleMetrics>, locale: Locale): string {
  const parts: string[] = [];
  if (typeof metrics.rounds === 'number' && Number.isFinite(metrics.rounds)) {
    parts.push(tShared(locale, 'lark.handoff.metric.rounds', { value: Math.round(metrics.rounds) }));
  }
  if (
    typeof metrics.totalTurns === 'number'
    && Number.isFinite(metrics.totalTurns)
    && metrics.totalTurns > (metrics.rounds ?? 0)
  ) {
    parts.push(tShared(locale, 'lark.handoff.metric.totalTurns', { value: Math.round(metrics.totalTurns) }));
  }
  if (typeof metrics.contextPercent === 'number' && Number.isFinite(metrics.contextPercent)) {
    parts.push(tShared(locale, 'lark.handoff.metric.contextPercent', { value: `${Math.round(metrics.contextPercent)}%` }));
  }
  if (typeof metrics.compactions === 'number' && Number.isFinite(metrics.compactions) && metrics.compactions > 0) {
    parts.push(tShared(locale, 'lark.handoff.metric.compactions', { value: formatMetricValueForLocale('compactions', metrics.compactions, locale) }));
  }
  if (typeof metrics.totalTokens === 'number' && Number.isFinite(metrics.totalTokens) && metrics.totalTokens > 0) {
    parts.push(tShared(locale, 'lark.handoff.metric.totalTokens', { value: formatCompactTokenCount(metrics.totalTokens) }));
  }
  if (typeof metrics.totalCostUsd === 'number' && Number.isFinite(metrics.totalCostUsd) && metrics.totalCostUsd >= 0.01) {
    parts.push(tShared(locale, 'lark.handoff.metric.totalCost', { value: `$${metrics.totalCostUsd.toFixed(2)}` }));
  }
  if (typeof metrics.uptimeDays === 'number' && Number.isFinite(metrics.uptimeDays)) {
    parts.push(tShared(locale, 'lark.handoff.metric.uptimeDays', { value: formatMetricValueForLocale('uptimeDays', metrics.uptimeDays, locale) }));
  }
  return parts.join(' · ');
}

function remindDaysForStage(stage: LifeStage): number | undefined {
  const hours = STAGE_POLICY[stage].handoffRemindHours;
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return undefined;
  return Math.max(1, Math.round(hours / 24));
}

function buildDetailUrl(webBaseUrl: string | undefined, sessionId: string): string | undefined {
  const base = webBaseUrl?.trim().replace(/\/$/, '');
  if (!base || !sessionId) return undefined;
  const token = webAccessSessionToken(sessionId);
  const path = `/sessions/${encodeURIComponent(sessionId)}`;
  return token ? `${base}${path}?t=${encodeURIComponent(token)}` : `${base}${path}`;
}

/**
 * 构建主会话达到退休/交接档时的飞书 Schema 2.0 可操作交互卡片：
 * - 展示关键指标（轮次 / 总轮次 / 上下文占用 / 累计用量 / 连续运行天数 / 越过阈值）；
 * - 提供「立即交接」「再陪一阵」回调按钮及底部「查看详情」直达链接；
 * - 回调复用交接状态机并原地锁定，避免重复操作。
 */
export function buildLifecycleHandoffConfirmCard(input: {
  handoff: HandoffRecord;
  cat?: Pick<CatRecord, 'name' | 'generation' | 'lifeStage'> | null;
  cardId: string;
  remind?: boolean;
  webBaseUrl?: string;
  sourceBadge?: LarkCardSourceBadge;
  mentionOpenId?: string;
  locale?: Locale;
}): Record<string, unknown> {
  const locale = input.locale ?? getActiveServerLocale();
  const catName = input.cat?.name?.trim() || input.handoff.successorName?.trim() || (locale === 'en-US' ? 'Main Session' : '主会话');
  const generation = input.cat?.generation ?? 1;
  const stage: LifeStage = input.cat?.lifeStage ?? 'elder';
  const stageText = localizedStageLabel(stage, locale);
  const colon = locale === 'en-US' ? ': ' : '：';
  const reasonsText = input.handoff.reasons.length
    ? input.handoff.reasons.slice(0, 4).map(item => formatLifecycleReasonForLocale(item, locale)).join(' · ')
    : (input.handoff.reason?.trim() || localizedStageLabel(stage, locale));
  const metricsText = buildMetricsHighlights(input.handoff.metrics ?? {}, locale);
  const remindDays = remindDaysForStage(stage);
  const detailUrl = buildDetailUrl(input.webBaseUrl, input.handoff.fromSessionId);

  const badgeEl = buildLarkSourceBadgeElement(
    input.sourceBadge ?? { label: tShared(locale, 'lark.handoff.badge.reminder'), color: 'orange' },
    { margin: '0px' }
  );
  const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });

  const elements: Array<Record<string, unknown>> = [
    ...(badgeEl ? [badgeEl] : []),
    ...(mentionEl ? [mentionEl] : []),
    {
      tag: 'markdown',
      content: `<text_tag color='orange'>${tShared(locale, input.remind ? 'lark.handoff.tagRemind' : 'lark.handoff.tagDue')}</text_tag>  ${tShared(locale, input.remind ? 'lark.handoff.bodyLeadRemind' : 'lark.handoff.bodyLead', {
        generation,
        name: escapeLarkInlineMd(catName),
        stage: escapeLarkInlineMd(stageText)
      })}`,
      text_size: 'normal_v2',
      margin: '2px 0px 0px 0px'
    },
    {
      tag: 'markdown',
      content: `> **${tShared(locale, 'lark.handoff.crossedThresholds')}**${colon}${escapeLarkInlineMd(reasonsText)}`,
      text_size: 'notation',
      margin: '2px 0px 0px 0px'
    },
    ...(metricsText
      ? [{
          tag: 'markdown',
          content: `**${tShared(locale, 'lark.handoff.metricsSummary')}**${colon}${escapeLarkInlineMd(metricsText)}`,
          text_size: 'notation',
          margin: '2px 0px 0px 0px'
        }]
      : []),
    {
      tag: 'markdown',
      content: `${tShared(locale, 'lark.handoff.memoryHint')}`,
      text_size: 'notation',
      margin: '2px 0px 0px 0px'
    },
    {
      tag: 'markdown',
      content: `<font color='grey'>${tShared(locale, 'lark.handoff.guardrailHint')}</font>`,
      text_size: 'x-small',
      margin: '2px 0px 0px 0px'
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_confirm',
      text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnConfirm') },
      type: 'primary',
      size: 'small',
      width: 'fill',
      margin: '4px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: {
          action: LARK_LIFECYCLE_HANDOFF_ACTION,
          handoff_id: input.handoff.id,
          cat_id: input.handoff.fromCatId,
          card_id: input.cardId,
          decision: 'confirm'
        }
      }]
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_skip',
      text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnSkip') },
      type: 'default',
      size: 'small',
      width: 'fill',
      margin: '2px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: {
          action: LARK_LIFECYCLE_HANDOFF_ACTION,
          handoff_id: input.handoff.id,
          cat_id: input.handoff.fromCatId,
          card_id: input.cardId,
          decision: 'skip'
        }
      }]
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_snooze_10',
      text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnSnooze10', { turns: DEFAULT_ELDER_NAG_SNOOZE_TURNS }) },
      type: 'default',
      size: 'small',
      width: 'fill',
      margin: '2px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: {
          action: LARK_LIFECYCLE_HANDOFF_ACTION,
          handoff_id: input.handoff.id,
          cat_id: input.handoff.fromCatId,
          card_id: input.cardId,
          decision: 'snooze_10'
        }
      }]
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_cancel',
      text: {
        tag: 'plain_text',
        content: remindDays
          ? tShared(locale, 'lark.handoff.btnCancelRemind', { days: remindDays })
          : tShared(locale, 'lark.handoff.btnCancel')
      },
      type: 'default',
      size: 'small',
      width: 'fill',
      margin: '2px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: {
          action: LARK_LIFECYCLE_HANDOFF_ACTION,
          handoff_id: input.handoff.id,
          cat_id: input.handoff.fromCatId,
          card_id: input.cardId,
          decision: 'cancel'
        }
      }]
    },
    ...(detailUrl
      ? [{
          tag: 'button',
          element_id: 'lifecycle_handoff_details',
          text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnViewDetails') },
          type: 'default',
          size: 'small',
          width: 'fill',
          margin: '2px 0px 0px 0px',
          behaviors: [{ type: 'open_url', default_url: detailUrl }]
        }]
      : [])
  ];

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: truncatePlain(
          tShared(locale, 'lark.handoff.summaryConfirm', { name: catName, reasons: reasonsText }),
          110
        )
      }
    },
    header: buildLarkCompactCardHeader({
      template: 'orange',
      title: tShared(locale, input.remind ? 'lark.handoff.headerTitleRemind' : 'lark.handoff.headerTitle', { name: catName })
    }),
    body: buildLarkCompactCardBody(elements)
  };
}

/** 飞书、Web 或 CLI 任一端确认/暂缓/完成后，原地锁定为只读结果卡。 */
export function buildLifecycleHandoffResolvedCard(input: {
  handoff: HandoffRecord;
  cat?: Pick<CatRecord, 'name' | 'generation' | 'lifeStage'> | null;
  toCat?: Pick<CatRecord, 'name' | 'generation'> | null;
  source?: LifecycleHandoffDecisionSource;
  actor?: string;
  webBaseUrl?: string;
  sourceBadge?: LarkCardSourceBadge;
  mentionOpenId?: string;
  locale?: Locale;
}): Record<string, unknown> {
  const locale = input.locale ?? getActiveServerLocale();
  const state = input.handoff.state;
  const source = input.source ?? 'web';
  const stage: LifeStage = input.cat?.lifeStage ?? 'elder';
  const remindDays = remindDaysForStage(stage);
  const actorText = formatActor(locale, source, input.actor);
  const handledAt = formatTimestamp(input.handoff.completedAt ?? input.handoff.confirmedAt ?? input.handoff.updatedAt, locale);
  const colon = locale === 'en-US' ? ': ' : '：';
  const reasonsText = input.handoff.reasons.length
    ? input.handoff.reasons.slice(0, 3).map(item => formatLifecycleReasonForLocale(item, locale)).join(' · ')
    : '';
  const targetSessionId = state === 'done' && input.handoff.toSessionId
    ? input.handoff.toSessionId
    : input.handoff.fromSessionId;

  const badgeSource: 'lark' | 'web' | 'auto' = source === 'lark' ? 'lark' : source === 'web' ? 'web' : 'auto';
  const badgeEl = buildLarkSourceBadgeElement(
    input.sourceBadge ?? buildInteractionSourceLarkBadge(badgeSource, locale),
    { note: input.actor?.trim() || undefined, margin: '0px' }
  );
  const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });

  let template: 'green' | 'blue' | 'grey' | 'red' = 'blue';
  let headerTitle: string;
  let tagColor: 'green' | 'blue' | 'neutral' | 'red' = 'blue';
  let tagText: string;
  let bodyContent: string;

  if (state === 'done') {
    template = 'green';
    tagColor = 'green';
    headerTitle = tShared(locale, 'lark.handoff.resolvedTitleDone');
    tagText = tShared(locale, 'lark.handoff.tagDone');
    const nextGeneration = input.toCat?.generation ?? ((input.cat?.generation ?? 1) + 1);
    const nextName = input.toCat?.name?.trim() || input.handoff.successorName?.trim() || input.cat?.name?.trim() || (locale === 'en-US' ? 'Successor' : '新一代');
    bodyContent = tShared(locale, 'lark.handoff.bodyDone', {
      nextGeneration,
      nextName: escapeLarkInlineMd(nextName)
    });
  } else if (state === 'cancelled') {
    template = 'grey';
    tagColor = 'neutral';
    headerTitle = tShared(locale, 'lark.handoff.resolvedTitleCancelled');
    tagText = tShared(locale, 'lark.handoff.tagCancelled');
    bodyContent = remindDays
      ? tShared(locale, 'lark.handoff.bodyCancelledRemind', { actor: escapeLarkInlineMd(actorText), days: remindDays })
      : tShared(locale, 'lark.handoff.bodyCancelled', { actor: escapeLarkInlineMd(actorText) });
  } else if (state === 'rolled_back' || state === 'rolling_back') {
    template = 'red';
    tagColor = 'red';
    headerTitle = tShared(locale, 'lark.handoff.resolvedTitleRolledBack');
    tagText = tShared(locale, 'lark.handoff.tagRolledBack');
    bodyContent = tShared(locale, 'lark.handoff.bodyRolledBack', {
      error: escapeLarkInlineMd(truncatePlain(input.handoff.error || 'unknown', 140))
    });
  } else {
    template = 'blue';
    tagColor = 'blue';
    headerTitle = tShared(locale, 'lark.handoff.resolvedTitleConfirmed');
    tagText = tShared(locale, 'lark.handoff.tagConfirmed');
    bodyContent = tShared(locale, 'lark.handoff.bodyConfirmed', { actor: escapeLarkInlineMd(actorText) });
  }

  const elements: Array<Record<string, unknown>> = [
    ...(badgeEl ? [badgeEl] : []),
    ...(mentionEl ? [mentionEl] : []),
    {
      tag: 'markdown',
      content: `<text_tag color='${tagColor}'>${tagText}</text_tag>  ${bodyContent}`,
      text_size: 'normal_v2',
      margin: '2px 0px 0px 0px'
    },
    ...(reasonsText
      ? [{
          tag: 'markdown',
          content: `> **${tShared(locale, 'lark.handoff.crossedThresholds')}**${colon}${escapeLarkInlineMd(reasonsText)}`,
          text_size: 'notation',
          margin: '2px 0px 0px 0px'
        }]
      : []),
    ...buildLarkCompactFooterElements({
      locale,
      statusText: tShared(locale, 'lark.handoff.handledAt', { time: escapeLarkInlineMd(handledAt) }),
      sessionId: targetSessionId,
      webBaseUrl: input.webBaseUrl
    })
  ];

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: truncatePlain(`${tagText}${colon}${headerTitle}`, 110) }
    },
    header: buildLarkCompactCardHeader({
      template,
      title: headerTitle
    }),
    body: buildLarkCompactCardBody(elements)
  };
}

/**
 * 构建主会话进入老年阶段后的「每轮主人发起」飞书交互提醒卡片：
 * - 展示老年判定依据、关键指标与记忆保留/提炼定心丸文案；
 * - 提供「立即交接」「这次跳过」「最近 10 轮不再提醒」回调按钮及底部「查看详情」链接。
 */
export function buildLifecycleElderNagCard(input: {
  cat: Pick<CatRecord, 'id' | 'sessionId' | 'name' | 'generation' | 'lifeStage' | 'peakAgeScore'>;
  metrics: Partial<LifecycleMetrics>;
  reasons: MetricReason[];
  handoffId?: string;
  cardId: string;
  windowTurns?: number;
  webBaseUrl?: string;
  sourceBadge?: LarkCardSourceBadge;
  mentionOpenId?: string;
  locale?: Locale;
}): Record<string, unknown> {
  const locale = input.locale ?? getActiveServerLocale();
  const catName = input.cat.name?.trim() || (locale === 'en-US' ? 'Main Session' : '主会话');
  const generation = input.cat.generation ?? 1;
  const agePercent = Math.min(100, Math.max(0, Math.round((input.cat.peakAgeScore ?? 0.8) * 100)));
  const windowTurns = Math.max(1, Math.round(input.windowTurns ?? DEFAULT_ELDER_NAG_SNOOZE_TURNS));
  const colon = locale === 'en-US' ? ': ' : '：';
  const reasonsText = input.reasons.length
    ? input.reasons.slice(0, 4).map(item => formatLifecycleReasonForLocale(item, locale)).join(' · ')
    : '';
  const metricsText = buildMetricsHighlights(input.metrics ?? {}, locale);
  const detailUrl = buildDetailUrl(input.webBaseUrl, input.cat.sessionId);

  const badgeEl = buildLarkSourceBadgeElement(
    input.sourceBadge ?? { label: tShared(locale, 'lark.handoff.badge.reminder'), color: 'orange' },
    { margin: '0px' }
  );
  const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });

  const basePayload = {
    action: LARK_LIFECYCLE_HANDOFF_ACTION,
    cat_id: input.cat.id,
    ...(input.handoffId ? { handoff_id: input.handoffId } : {}),
    card_id: input.cardId
  };

  const elements: Array<Record<string, unknown>> = [
    ...(badgeEl ? [badgeEl] : []),
    ...(mentionEl ? [mentionEl] : []),
    {
      tag: 'markdown',
      content: `<text_tag color='orange'>${tShared(locale, 'lark.handoff.tagElderTurn')}</text_tag>  ${tShared(locale, 'lark.handoff.bodyLeadElderTurn', {
        generation,
        name: escapeLarkInlineMd(catName),
        agePercent
      })}`,
      text_size: 'normal_v2',
      margin: '2px 0px 0px 0px'
    },
    ...(reasonsText
      ? [{
          tag: 'markdown',
          content: `> **${tShared(locale, 'lark.handoff.crossedThresholds')}**${colon}${escapeLarkInlineMd(reasonsText)}`,
          text_size: 'notation',
          margin: '2px 0px 0px 0px'
        }]
      : []),
    ...(metricsText
      ? [{
          tag: 'markdown',
          content: `**${tShared(locale, 'lark.handoff.metricsSummary')}**${colon}${escapeLarkInlineMd(metricsText)}`,
          text_size: 'notation',
          margin: '2px 0px 0px 0px'
        }]
      : []),
    {
      tag: 'markdown',
      content: `${tShared(locale, 'lark.handoff.memoryHint')}`,
      text_size: 'notation',
      margin: '2px 0px 0px 0px'
    },
    {
      tag: 'markdown',
      content: `<font color='grey'>${tShared(locale, 'lark.handoff.guardrailHint')}</font>`,
      text_size: 'x-small',
      margin: '2px 0px 0px 0px'
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_confirm',
      text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnConfirm') },
      type: 'primary',
      size: 'small',
      width: 'fill',
      margin: '4px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: { ...basePayload, decision: 'confirm' }
      }]
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_skip',
      text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnSkip') },
      type: 'default',
      size: 'small',
      width: 'fill',
      margin: '2px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: { ...basePayload, decision: 'skip' }
      }]
    },
    {
      tag: 'button',
      element_id: 'lifecycle_handoff_snooze_10',
      text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnSnooze10', { turns: windowTurns }) },
      type: 'default',
      size: 'small',
      width: 'fill',
      margin: '2px 0px 0px 0px',
      behaviors: [{
        type: 'callback',
        value: { ...basePayload, decision: 'snooze_10' }
      }]
    },
    ...(detailUrl
      ? [{
          tag: 'button',
          element_id: 'lifecycle_handoff_details',
          text: { tag: 'plain_text', content: tShared(locale, 'lark.handoff.btnViewDetails') },
          type: 'default',
          size: 'small',
          width: 'fill',
          margin: '2px 0px 0px 0px',
          behaviors: [{ type: 'open_url', default_url: detailUrl }]
        }]
      : [])
  ];

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: truncatePlain(
          tShared(locale, 'lark.handoff.summaryElderTurn', { name: catName, turns: windowTurns }),
          110
        )
      }
    },
    header: buildLarkCompactCardHeader({
      template: 'orange',
      title: tShared(locale, 'lark.handoff.elderTurnHeaderTitle', { name: catName })
    }),
    body: buildLarkCompactCardBody(elements)
  };
}

/** 飞书卡片选择「这次跳过」或「最近 10 轮不再提醒」后的只读锁定态结果卡。 */
export function buildLifecycleElderNagResolvedCard(input: {
  outcome: 'skipped' | 'snoozed';
  sessionId: string;
  windowTurns?: number;
  source?: LifecycleHandoffDecisionSource;
  actor?: string;
  reasons?: MetricReason[];
  handledAt?: string;
  webBaseUrl?: string;
  sourceBadge?: LarkCardSourceBadge;
  mentionOpenId?: string;
  locale?: Locale;
}): Record<string, unknown> {
  const locale = input.locale ?? getActiveServerLocale();
  const source = input.source ?? 'lark';
  const turns = Math.max(1, Math.round(input.windowTurns ?? DEFAULT_ELDER_NAG_SNOOZE_TURNS));
  const actorText = formatActor(locale, source, input.actor);
  const handledAt = formatTimestamp(input.handledAt ?? new Date().toISOString(), locale);
  const colon = locale === 'en-US' ? ': ' : '：';
  const reasonsText = input.reasons?.length
    ? input.reasons.slice(0, 3).map(item => formatLifecycleReasonForLocale(item, locale)).join(' · ')
    : '';
  const badgeSource: 'lark' | 'web' | 'auto' = source === 'lark' ? 'lark' : source === 'web' ? 'web' : 'auto';
  const badgeEl = buildLarkSourceBadgeElement(
    input.sourceBadge ?? buildInteractionSourceLarkBadge(badgeSource, locale),
    { note: input.actor?.trim() || undefined, margin: '0px' }
  );
  const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });

  const headerTitle = input.outcome === 'snoozed'
    ? tShared(locale, 'lark.handoff.resolvedTitleSnoozed', { turns })
    : tShared(locale, 'lark.handoff.resolvedTitleSkipped');
  const tagText = input.outcome === 'snoozed'
    ? tShared(locale, 'lark.handoff.tagSnoozed')
    : tShared(locale, 'lark.handoff.tagSkipped');
  const bodyContent = input.outcome === 'snoozed'
    ? tShared(locale, 'lark.handoff.bodySnoozed', {
        actor: escapeLarkInlineMd(actorText),
        turns,
        nextTurn: turns + 1
      })
    : tShared(locale, 'lark.handoff.bodySkipped', { actor: escapeLarkInlineMd(actorText) });

  const elements: Array<Record<string, unknown>> = [
    ...(badgeEl ? [badgeEl] : []),
    ...(mentionEl ? [mentionEl] : []),
    {
      tag: 'markdown',
      content: `<text_tag color='neutral'>${tagText}</text_tag>  ${bodyContent}`,
      text_size: 'normal_v2',
      margin: '2px 0px 0px 0px'
    },
    ...(reasonsText
      ? [{
          tag: 'markdown',
          content: `> **${tShared(locale, 'lark.handoff.crossedThresholds')}**${colon}${escapeLarkInlineMd(reasonsText)}`,
          text_size: 'notation',
          margin: '2px 0px 0px 0px'
        }]
      : []),
    ...buildLarkCompactFooterElements({
      locale,
      statusText: tShared(locale, 'lark.handoff.handledAt', { time: escapeLarkInlineMd(handledAt) }),
      sessionId: input.sessionId,
      webBaseUrl: input.webBaseUrl
    })
  ];

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: truncatePlain(`${tagText}${colon}${headerTitle}`, 110) }
    },
    header: buildLarkCompactCardHeader({
      template: 'grey',
      title: headerTitle
    }),
    body: buildLarkCompactCardBody(elements)
  };
}

export interface LifecycleHandoffCardAuthInput {
  config: StoredLarkConfig;
  operatorOpenId?: string;
  /** 托管群归属人（来自 lark-handover 映射的 extra.ownerOpenId）。 */
  handoverOwnerOpenId?: string;
  service: Pick<LarkCardService, 'getUserEmails' | 'getAppOwner'> & LarkAccessResolveService;
  repository?: ConfigRepository;
  log?: { warn(details: unknown, message?: string): void };
}

export interface LifecycleHandoffCardAuthResult {
  allowed: boolean;
  reason: 'high_risk_allowlist' | 'handover_owner' | 'app_owner' | 'missing_operator' | 'config_error' | 'not_in_allowlist' | 'not_high_risk_member' | 'not_owner';
  operatorName?: string;
}

/**
 * 主会话退休交接卡片的高影响操作鉴权（严格 fail-closed）：
 * 1. 操作人必须携带合法 `ou_*` open_id；
 * 2. 若机器人配置了基础成员白名单，必须先通过基础访问校验；
 * 3. 若配置了高权限白名单（highRiskAllowedUsers / highRiskAllowedUserNames / highRiskAllowedEmails），
 *    仅高权限白名单成员放行，普通白名单成员明确拒绝；
 * 4. 未配置高权限白名单时，仅项目托管群 Owner 或飞书应用创建者（App Owner）放行，绝不放行群内任意成员。
 */
export async function authorizeLifecycleHandoffCardOperator(
  input: LifecycleHandoffCardAuthInput
): Promise<LifecycleHandoffCardAuthResult> {
  const operatorOpenId = input.operatorOpenId?.trim();
  if (!operatorOpenId || !isValidLarkOpenId(operatorOpenId)) {
    return { allowed: false, reason: 'missing_operator' };
  }

  let config: StoredLarkConfig;
  try {
    config = await readLarkAccessConfig(input.config, input.repository);
  } catch (error) {
    input.log?.warn({ error, operatorOpenId }, '读取退休交接卡片操作权限配置失败，已 fail-closed 拒绝');
    return { allowed: false, reason: 'config_error' };
  }

  const baseRestricted = Boolean(
    config.allowedUsers?.length || config.allowedEmails?.length || config.allowedUserNames?.length
  );
  if (baseRestricted) {
    const baseAllowed = await isLarkOperatorAllowed({
      config,
      operatorOpenId,
      operatorType: 'user',
      operatorIdentity: 'open_id',
      service: input.service,
      ...(input.repository ? { repository: input.repository } : {}),
      ...(input.log ? { log: input.log } : {})
    });
    if (!baseAllowed) {
      return { allowed: false, reason: 'not_in_allowlist' };
    }
    try {
      config = await readLarkAccessConfig(config, input.repository);
    } catch {
      /* 保留快照 */
    }
  }

  const operatorNameFromConfig = (cfg: StoredLarkConfig): string | undefined =>
    cfg.highRiskAllowedUsers?.find(user => user.openId === operatorOpenId)?.name
    ?? cfg.allowedUsers?.find(user => user.openId === operatorOpenId)?.name;

  const hasHighRiskConfig = Boolean(
    config.highRiskAllowedUsers?.length
    || config.highRiskAllowedUserNames?.length
    || config.highRiskAllowedEmails?.length
  );

  if (hasHighRiskConfig) {
    if (config.highRiskAllowedUsers?.some(user => user.openId === operatorOpenId)) {
      return { allowed: true, reason: 'high_risk_allowlist', operatorName: operatorNameFromConfig(config) };
    }

    // 若高权限名单中存在尚未解析的姓名（或直填 ou_），尝试按既有解析链路原子解析
    if (config.highRiskAllowedUserNames?.length) {
      if (config.highRiskAllowedUserNames.some(entry => entry.trim() === operatorOpenId)) {
        return { allowed: true, reason: 'high_risk_allowlist', operatorName: operatorNameFromConfig(config) };
      }
      if (config.gateEnabled) {
        try {
          config = await resolveLarkAccessConfig(config, input.service, 'user', input.repository, {
            actorOpenId: operatorOpenId,
            ...(input.log ? { log: input.log } : {})
          });
          if (config.highRiskAllowedUsers?.some(user => user.openId === operatorOpenId)) {
            return { allowed: true, reason: 'high_risk_allowlist', operatorName: operatorNameFromConfig(config) };
          }
        } catch (error) {
          input.log?.warn({ error, operatorOpenId }, '解析退休交接卡片高权限姓名白名单失败');
        }
      } else {
        try {
          const names = config.highRiskAllowedUserNames.filter(entry => !isValidLarkOpenId(entry.trim()));
          if (names.length) {
            const resolved = typeof input.service.resolveChatUsersByNamesDetailed === 'function'
              ? (await input.service.resolveChatUsersByNamesDetailed(names, ['user'])).resolved
              : await input.service.resolveChatUsersByNames(names, ['user']);
            const matched = resolved.find(user => user.openId === operatorOpenId);
            if (matched) {
              return { allowed: true, reason: 'high_risk_allowlist', operatorName: matched.name };
            }
          }
        } catch (error) {
          input.log?.warn({ error, operatorOpenId }, '按姓名反查退休交接卡片高权限成员失败');
        }
      }
    }

    if (config.highRiskAllowedEmails?.length) {
      try {
        const emails = await input.service.getUserEmails(operatorOpenId);
        if (emails.some(email => config.highRiskAllowedEmails.includes(email))) {
          return { allowed: true, reason: 'high_risk_allowlist', operatorName: operatorNameFromConfig(config) };
        }
      } catch (error) {
        input.log?.warn({ error, operatorOpenId }, '校验退休交接卡片高权限邮箱失败，已 fail-closed 拒绝');
      }
    }

    return { allowed: false, reason: 'not_high_risk_member' };
  }

  // 未配置独立高权限白名单：仅托管群 Owner 或飞书应用创建者允许操作，严禁放行群内普通成员
  const cleanHandoverOwner = input.handoverOwnerOpenId?.trim();
  if (cleanHandoverOwner && isValidLarkOpenId(cleanHandoverOwner) && cleanHandoverOwner === operatorOpenId) {
    return { allowed: true, reason: 'handover_owner', operatorName: operatorNameFromConfig(config) };
  }

  try {
    const appOwner = await input.service.getAppOwner();
    const appOwnerOpenId = appOwner?.openId?.trim();
    if (appOwnerOpenId && isValidLarkOpenId(appOwnerOpenId) && appOwnerOpenId === operatorOpenId) {
      return { allowed: true, reason: 'app_owner', operatorName: operatorNameFromConfig(config) };
    }
  } catch (error) {
    input.log?.warn({ error, operatorOpenId }, '查询飞书应用创建者失败，已 fail-closed 拒绝退休交接操作');
  }

  return { allowed: false, reason: 'not_owner' };
}
