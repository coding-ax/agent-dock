import {
  DEFAULT_LARK_ACK_REACTION_EMOJI,
  DEFAULT_LARK_EXPRESSIVE_CONFIG,
  DEFAULT_LARK_SUPERAGENT_CONFIG,
  MAX_LARK_REACTION_EMOJI_RULES,
  MAX_LARK_REACTION_EMOJI_RULE_COMMAND_LENGTH,
  MAX_LARK_REACTION_EMOJI_RULE_EMOJIS,
  MAX_LARK_REACTION_EMOJI_RULE_LABEL_LENGTH,
  MAX_LARK_REACTION_EMOJI_RULE_PROMPT_LENGTH,
  defaultLarkGroupToolsAllowSend,
  defaultLarkGroupToolsEnabled,
  defaultLarkMentionOnProgressCard,
  detectExclusiveReactionEmojiConflicts,
  findLarkReactionEmoji,
  formatModelDisplayId,
  normalizeLarkExpressiveConfig,
  normalizeLarkReactionEmoji,
  normalizeLarkSuperagentConfig,
  resolveLarkReactionTriggerEmojis,
  type Locale
} from '@agent-dock/agent-dock-shared';
import type {
  LarkAssertionProviderType,
  LarkAuthMode,
  LarkAvatarConfigRecord,
  LarkBotConfig,
  LarkBotReactionEmojiRule,
  LarkBotReactionEmojiRuleInput,
  LarkBotReactionTriggerConfig,
  LarkBotReactionTriggerConfigInput,
  LarkClientAssertionConfigInput,
  LarkExpressiveConfig,
  LarkExpressiveConfigInput,
  LarkGroupMainReplyMode,
  LarkGroupSessionScope,
  LarkGroupToolsMigrationNotice,
  LarkJwtAlgorithm,
  LarkMainRouteFallback,
  LarkReactionConfirmationConfig,
  LarkReactionConfirmationConfigInput,
  LarkSessionRoute,
  LarkSuperagentConfig,
  LarkSuperagentConfigInput,
  LarkTurnSyncConfig,
  LarkTurnSyncConfigInput
} from './api';
import { bi, getCurrentLocale } from './i18n';

export function normalizeLarkAckEmojiForm(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_LARK_ACK_REACTION_EMOJI;
  return normalizeLarkReactionEmoji(value) || DEFAULT_LARK_ACK_REACTION_EMOJI;
}

export const DEFAULT_LARK_SUPERAGENT: LarkSuperagentConfig = {
  ...DEFAULT_LARK_SUPERAGENT_CONFIG
};

export function normalizeLarkSuperagentForm(
  input?: LarkSuperagentConfigInput | null,
  fallback: LarkSuperagentConfig = DEFAULT_LARK_SUPERAGENT
): LarkSuperagentConfig {
  return normalizeLarkSuperagentConfig(input, fallback);
}

export const DEFAULT_LARK_EXPRESSIVE: LarkExpressiveConfig = {
  ...DEFAULT_LARK_EXPRESSIVE_CONFIG,
  allowedReactionEmojis: [...DEFAULT_LARK_EXPRESSIVE_CONFIG.allowedReactionEmojis],
  disabledChatIds: [...DEFAULT_LARK_EXPRESSIVE_CONFIG.disabledChatIds]
};

export function normalizeLarkExpressiveForm(
  input?: LarkExpressiveConfigInput | null,
  fallback: LarkExpressiveConfig = DEFAULT_LARK_EXPRESSIVE
): LarkExpressiveConfig {
  return normalizeLarkExpressiveConfig(input, fallback);
}

export function parseExpressiveDisabledChatIdsText(text: string): { chatIds: string[]; invalid: string[] } {
  const parts = text
    .split(/[\s,，、;\n]+/)
    .map(item => item.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const chatIds: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    if (!/^oc_[A-Za-z0-9_-]+$/.test(part)) {
      invalid.push(part);
      continue;
    }
    if (seen.has(part)) continue;
    seen.add(part);
    chatIds.push(part);
  }
  return { chatIds, invalid };
}

export const DEFAULT_LARK_TURN_SYNC: LarkTurnSyncConfig = {
  enabled: true,
  sources: {
    supervision: true,
    web: true,
    schedule: true,
    maintenance: false
  },
  filterSilentSchedule: true
};

export function normalizeLarkTurnSyncForm(
  input?: LarkTurnSyncConfigInput | null,
  fallback: LarkTurnSyncConfig = DEFAULT_LARK_TURN_SYNC
): LarkTurnSyncConfig {
  const base: LarkTurnSyncConfig = {
    enabled: typeof fallback.enabled === 'boolean' ? fallback.enabled : DEFAULT_LARK_TURN_SYNC.enabled,
    sources: {
      supervision: typeof fallback.sources?.supervision === 'boolean' ? fallback.sources.supervision : DEFAULT_LARK_TURN_SYNC.sources.supervision,
      web: typeof fallback.sources?.web === 'boolean' ? fallback.sources.web : DEFAULT_LARK_TURN_SYNC.sources.web,
      schedule: typeof fallback.sources?.schedule === 'boolean' ? fallback.sources.schedule : DEFAULT_LARK_TURN_SYNC.sources.schedule,
      maintenance: typeof fallback.sources?.maintenance === 'boolean' ? fallback.sources.maintenance : DEFAULT_LARK_TURN_SYNC.sources.maintenance
    },
    filterSilentSchedule: typeof fallback.filterSilentSchedule === 'boolean' ? fallback.filterSilentSchedule : DEFAULT_LARK_TURN_SYNC.filterSilentSchedule
  };
  if (!input || typeof input !== 'object') return base;
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    sources: {
      supervision: typeof input.sources?.supervision === 'boolean' ? input.sources.supervision : base.sources.supervision,
      web: typeof input.sources?.web === 'boolean' ? input.sources.web : base.sources.web,
      schedule: typeof input.sources?.schedule === 'boolean' ? input.sources.schedule : base.sources.schedule,
      maintenance: typeof input.sources?.maintenance === 'boolean' ? input.sources.maintenance : base.sources.maintenance
    },
    filterSilentSchedule: typeof input.filterSilentSchedule === 'boolean' ? input.filterSilentSchedule : base.filterSilentSchedule
  };
}

/**
 * 新建飞书机器人表单的推荐默认值（仅作用于新建草稿；已保存的机器人始终按远端配置回填）。
 *
 * - `listening: true`：填完凭证并完成配置后直接上线接收消息，避免保存后无响应再折返开开关。
 * - `groupToolsEnabled / groupToolsAllowSend: true`：默认支持群内多 Agent 协作与 @ 交接。
 * - `groupSessionScope: 'chat'`：普通群主流消息默认全群共享上下文（话题内仍按话题隔离）。
 * - `turnSync`：默认开启系统督办 + Web 对话 + 定时任务（静默过滤）同步，关闭整理维护避免刷屏。
 */
export const DEFAULT_LARK_REACTION_CONFIRMATION: LarkReactionConfirmationConfig = {
  enabled: true,
  confirmEmojis: ['THUMBSUP', 'DONE', 'OK', 'CheckMark'],
  rejectEmojis: ['THUMBSDOWN', 'CROSS', 'NO', 'CrossMark'],
  targetScope: 'bot_messages',
  ackReply: true
};

export function normalizeLarkReactionConfirmationForm(
  input?: LarkReactionConfirmationConfigInput | null,
  fallback: LarkReactionConfirmationConfig = DEFAULT_LARK_REACTION_CONFIRMATION
): LarkReactionConfirmationConfig {
  return {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : fallback.enabled,
    confirmEmojis: Array.isArray(input?.confirmEmojis) && input.confirmEmojis.length > 0
      ? [...input.confirmEmojis]
      : [...fallback.confirmEmojis],
    rejectEmojis: Array.isArray(input?.rejectEmojis) && input.rejectEmojis.length > 0
      ? [...input.rejectEmojis]
      : [...fallback.rejectEmojis],
    targetScope: input?.targetScope === 'pending_only' ? 'pending_only' : input?.targetScope === 'bot_messages' ? 'bot_messages' : fallback.targetScope,
    ackReply: typeof input?.ackReply === 'boolean' ? input.ackReply : fallback.ackReply
  };
}

export const DEFAULT_LARK_BOT_REACTION_TRIGGER: LarkBotReactionTriggerConfig = {
  enabled: false,
  emojis: [],
  route: 'main',
  replyEnabled: false,
  replyMode: 'reply',
  ignoreBots: true,
  targetScope: 'all_messages',
  directed: true,
  multiBotMode: 'ask',
  sessionScope: 'chat'
};

export function cloneLarkBotReactionEmojiRule(rule: LarkBotReactionEmojiRule): LarkBotReactionEmojiRule {
  return {
    id: rule.id,
    enabled: rule.enabled !== false,
    ...(rule.label?.trim() ? { label: rule.label.trim() } : {}),
    emojis: [...rule.emojis],
    ...(rule.command?.trim() ? { command: rule.command.trim() } : {}),
    ...(rule.prompt?.trim() ? { prompt: rule.prompt.trim() } : {}),
    ...(rule.route !== undefined ? { route: rule.route } : {}),
    ...(rule.replyEnabled !== undefined ? { replyEnabled: rule.replyEnabled } : {}),
    ...(rule.replyMode !== undefined ? { replyMode: rule.replyMode } : {})
  };
}

export function normalizeLarkBotReactionEmojiRulesForm(
  raw: readonly LarkBotReactionEmojiRuleInput[] | undefined | null
): LarkBotReactionEmojiRule[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seenIds = new Set<string>();
  const out: LarkBotReactionEmojiRule[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `rule_${i + 1}`;
    while (seenIds.has(id)) id = `${id}_${i + 1}`;
    seenIds.add(id);
    const emojis = resolveLarkReactionTriggerEmojis(
      { reactionTriggerEmojis: item.emojis ?? [] },
      MAX_LARK_REACTION_EMOJI_RULE_EMOJIS
    );
    const label = typeof item.label === 'string' && item.label.trim()
      ? item.label.trim().slice(0, MAX_LARK_REACTION_EMOJI_RULE_LABEL_LENGTH)
      : undefined;
    const command = typeof item.command === 'string' && item.command.trim()
      ? item.command.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_LARK_REACTION_EMOJI_RULE_COMMAND_LENGTH)
      : undefined;
    const prompt = typeof item.prompt === 'string' && item.prompt.trim()
      ? item.prompt.trim().slice(0, MAX_LARK_REACTION_EMOJI_RULE_PROMPT_LENGTH)
      : undefined;
    const route = item.route === 'ask' || item.route === 'independent' || item.route === 'main'
      ? item.route
      : undefined;
    const replyEnabled = typeof item.replyEnabled === 'boolean' ? item.replyEnabled : undefined;
    const replyMode = item.replyMode === 'thread' || item.replyMode === 'reply'
      ? item.replyMode
      : undefined;
    out.push({
      id,
      enabled: item.enabled !== false,
      ...(label ? { label } : {}),
      emojis,
      ...(command ? { command } : {}),
      ...(prompt ? { prompt } : {}),
      ...(route !== undefined ? { route } : {}),
      ...(replyEnabled !== undefined ? { replyEnabled } : {}),
      ...(replyMode !== undefined ? { replyMode } : {})
    });
    if (out.length >= MAX_LARK_REACTION_EMOJI_RULES) break;
  }
  return out;
}

export function createLarkBotReactionEmojiRule(
  existingRules: readonly LarkBotReactionEmojiRule[]
): LarkBotReactionEmojiRule {
  const usedIds = new Set(existingRules.map(item => item.id));
  let seq = existingRules.length + 1;
  while (usedIds.has(`rule_${seq}`)) seq += 1;
  return {
    id: `rule_${seq}`,
    enabled: true,
    emojis: [],
    command: '',
    prompt: ''
  };
}

export function formatLarkBotReactionEmojiRuleLabel(
  rule: Pick<LarkBotReactionEmojiRule, 'label' | 'command'>,
  index: number,
  locale: Locale = getCurrentLocale()
): string {
  if (rule.label?.trim()) return rule.label.trim();
  if (rule.command?.trim()) return rule.command.trim();
  return bi(`规则 ${index + 1}`, `Rule ${index + 1}`, locale);
}

export interface LarkBotReactionEmojiRulesValidation {
  errorsById: Record<string, { emojis?: string; action?: string }>;
  firstError?: string;
  firstErrorFieldId?: string;
}

export function validateLarkBotReactionEmojiRules(
  rules: readonly LarkBotReactionEmojiRule[],
  locale: Locale = getCurrentLocale()
): LarkBotReactionEmojiRulesValidation {
  const errorsById: Record<string, { emojis?: string; action?: string }> = {};
  let firstError: string | undefined;
  let firstErrorFieldId: string | undefined;

  const setErr = (ruleId: string, kind: 'emojis' | 'action', message: string) => {
    const entry = errorsById[ruleId] ?? {};
    if (!entry[kind]) entry[kind] = message;
    errorsById[ruleId] = entry;
    if (!firstError) {
      firstError = message;
      firstErrorFieldId = kind === 'emojis'
        ? `reaction-emoji-rule-emojis-${ruleId}`
        : `reaction-emoji-rule-action-${ruleId}`;
    }
  };

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    const name = formatLarkBotReactionEmojiRuleLabel(rule, i, locale);
    if (!rule.emojis || rule.emojis.length === 0) {
      setErr(
        rule.id,
        'emojis',
        bi(`规则「${name}」请至少选择 1 个触发表情`, `Rule "${name}": select at least 1 trigger emoji`, locale)
      );
    } else if (rule.emojis.length > MAX_LARK_REACTION_EMOJI_RULE_EMOJIS) {
      setErr(
        rule.id,
        'emojis',
        bi(
          `规则「${name}」最多绑定 ${MAX_LARK_REACTION_EMOJI_RULE_EMOJIS} 个表情`,
          `Rule "${name}": at most ${MAX_LARK_REACTION_EMOJI_RULE_EMOJIS} emojis allowed`,
          locale
        )
      );
    } else {
      const invalid = rule.emojis.find(code => normalizeLarkReactionEmoji(code) === undefined);
      if (invalid !== undefined) {
        setErr(
          rule.id,
          'emojis',
          bi(`规则「${name}」包含无效表情「${invalid}」`, `Rule "${name}": invalid emoji "${invalid}"`, locale)
        );
      }
    }

    const cmd = (rule.command ?? '').trim();
    const prompt = (rule.prompt ?? '').trim();
    if (!cmd && !prompt) {
      setErr(
        rule.id,
        'action',
        bi(
          `规则「${name}」请填写 /指令 或 专属提示词（至少填一项）`,
          `Rule "${name}": enter a /command or prompt instruction (at least one required)`,
          locale
        )
      );
    } else if (/[\r\n]/.test(cmd)) {
      setErr(
        rule.id,
        'action',
        bi(`规则「${name}」的 /指令不能包含换行`, `Rule "${name}": /command cannot contain line breaks`, locale)
      );
    } else if (cmd.length > MAX_LARK_REACTION_EMOJI_RULE_COMMAND_LENGTH) {
      setErr(
        rule.id,
        'action',
        bi(
          `规则「${name}」的 /指令不能超过 ${MAX_LARK_REACTION_EMOJI_RULE_COMMAND_LENGTH} 字符`,
          `Rule "${name}": /command must be ${MAX_LARK_REACTION_EMOJI_RULE_COMMAND_LENGTH} chars or fewer`,
          locale
        )
      );
    } else if (prompt.length > MAX_LARK_REACTION_EMOJI_RULE_PROMPT_LENGTH) {
      setErr(
        rule.id,
        'action',
        bi(
          `规则「${name}」的提示词不能超过 ${MAX_LARK_REACTION_EMOJI_RULE_PROMPT_LENGTH} 字符`,
          `Rule "${name}": prompt must be ${MAX_LARK_REACTION_EMOJI_RULE_PROMPT_LENGTH} chars or fewer`,
          locale
        )
      );
    }
  }

  const { conflicts } = detectExclusiveReactionEmojiConflicts(
    rules.map((rule, index) => ({
      id: rule.id,
      label: formatLarkBotReactionEmojiRuleLabel(rule, index, locale),
      emojis: rule.emojis
    }))
  );
  for (const conflict of conflicts) {
    const found = findLarkReactionEmoji(conflict.emoji);
    const emojiText = found ? `${found.emoji} ${conflict.emoji}` : conflict.emoji;
    setErr(
      conflict.otherId,
      'emojis',
      bi(
        `表情「${emojiText}」已被「${conflict.ownerLabel}」占用，不能重复绑定`,
        `Emoji "${emojiText}" is already used by "${conflict.ownerLabel}" and cannot be duplicated`,
        locale
      )
    );
    if (!errorsById[conflict.ownerId]?.emojis) {
      setErr(
        conflict.ownerId,
        'emojis',
        bi(
          `表情「${emojiText}」与「${conflict.otherLabel}」冲突，请保留一处绑定`,
          `Emoji "${emojiText}" conflicts with "${conflict.otherLabel}"; keep only one binding`,
          locale
        )
      );
    }
  }

  return {
    errorsById,
    firstError,
    ...(firstErrorFieldId ? { firstErrorFieldId } : {})
  };
}

export function normalizeLarkBotReactionTriggerForm(
  input?: LarkBotReactionTriggerConfigInput | null,
  fallback: LarkBotReactionTriggerConfig = DEFAULT_LARK_BOT_REACTION_TRIGGER
): LarkBotReactionTriggerConfig {
  const emojis = input?.emojis !== undefined
    ? resolveLarkReactionTriggerEmojis({ reactionTriggerEmojis: input.emojis })
    : input?.emoji !== undefined
      ? resolveLarkReactionTriggerEmojis({ reactionTriggerEmoji: input.emoji })
      : [...fallback.emojis];
  const emojiRules = input?.emojiRules !== undefined
    ? normalizeLarkBotReactionEmojiRulesForm(input.emojiRules)
    : normalizeLarkBotReactionEmojiRulesForm(fallback.emojiRules);
  return {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : fallback.enabled,
    emojis,
    ...(emojiRules.length > 0 ? { emojiRules } : {}),
    route: input?.route === 'ask' || input?.route === 'independent' || input?.route === 'main' ? input.route : fallback.route,
    replyEnabled: typeof input?.replyEnabled === 'boolean' ? input.replyEnabled : fallback.replyEnabled,
    replyMode: input?.replyMode === 'thread' ? 'thread' : input?.replyMode === 'reply' ? 'reply' : fallback.replyMode,
    ignoreBots: typeof input?.ignoreBots === 'boolean' ? input.ignoreBots : fallback.ignoreBots,
    targetScope: input?.targetScope === 'own_bot_messages'
      ? 'own_bot_messages'
      : input?.targetScope === 'all_messages'
        ? 'all_messages'
        : fallback.targetScope,
    directed: typeof input?.directed === 'boolean' ? input.directed : fallback.directed,
    multiBotMode: input?.multiBotMode === 'first'
      ? 'first'
      : input?.multiBotMode === 'ask'
        ? 'ask'
        : fallback.multiBotMode,
    sessionScope: input?.sessionScope === 'thread' || input?.sessionScope === 'message' || input?.sessionScope === 'chat'
      ? input.sessionScope
      : fallback.sessionScope
  };
}

/**
 * 读取某个飞书机器人最终生效的表情触发配置：
 * 优先采用服务端返回的机器人维度 `bot.reactionTrigger`；仅在旧版测试夹具/未迁移快照缺少该字段时回退旧全局 `avatarConfig`。
 */
export function resolveBotReactionTriggerConfig(
  bot: Pick<LarkBotConfig, 'appId' | 'listening' | 'reactionTrigger'> | undefined,
  legacyAvatarConfig?: LarkAvatarConfigRecord['config'] | null
): LarkBotReactionTriggerConfig {
  if (!bot) return { ...DEFAULT_LARK_BOT_REACTION_TRIGGER, emojis: [] };
  if (bot.reactionTrigger) {
    return normalizeLarkBotReactionTriggerForm(bot.reactionTrigger);
  }
  if (legacyAvatarConfig?.reactionTriggerEnabled) {
    const bound = legacyAvatarConfig.reactionTriggerBotAppIds ?? [];
    const applies = bound.length > 0 ? bound.includes(bot.appId) : bot.listening;
    if (applies) {
      return normalizeLarkBotReactionTriggerForm({
        enabled: true,
        emojis: resolveLarkReactionTriggerEmojis(legacyAvatarConfig),
        route: legacyAvatarConfig.reactionTriggerRoute,
        replyEnabled: legacyAvatarConfig.reactionReplyEnabled ?? false,
        replyMode: legacyAvatarConfig.reactionReplyMode ?? 'reply',
        ignoreBots: legacyAvatarConfig.reactionTriggerIgnoreBots ?? true,
        targetScope: legacyAvatarConfig.reactionTriggerTargetScope ?? 'all_messages',
        directed: legacyAvatarConfig.reactionTriggerDirected !== false,
        multiBotMode: legacyAvatarConfig.reactionTriggerMultiBotMode ?? 'ask',
        sessionScope: legacyAvatarConfig.reactionSessionScope ?? 'chat'
      });
    }
  }
  return { ...DEFAULT_LARK_BOT_REACTION_TRIGGER, emojis: [] };
}

export function normalizeLarkGroupSessionScope(value: unknown, fallback: LarkGroupSessionScope = 'chat'): LarkGroupSessionScope {
  return value === 'user' || value === 'chat' || value === 'per_turn' ? value : fallback;
}

export function normalizeLarkGroupMainReplyMode(value: unknown): LarkGroupMainReplyMode {
  return value === 'thread' ? 'thread' : 'direct';
}

export function normalizeLarkSessionRoute(value: unknown): LarkSessionRoute {
  return value === 'main' ? 'main' : 'isolated';
}

export function normalizeLarkMainRouteFallback(value: unknown): LarkMainRouteFallback {
  return value === 'reject' ? 'reject' : 'isolated';
}

export const DEFAULT_NEW_LARK_BOT_FORM = {
  listening: true,
  groupToolsEnabled: defaultLarkGroupToolsEnabled,
  groupToolsAllowSend: defaultLarkGroupToolsAllowSend,
  groupSessionScope: 'chat' as LarkGroupSessionScope,
  groupMainReplyMode: 'direct' as LarkGroupMainReplyMode,
  sessionRoute: 'isolated' as LarkSessionRoute,
  mainRouteFallback: 'isolated' as LarkMainRouteFallback,
  peerBotsAllowed: true,
  quietReply: false,
  reactionResponseEnabled: true,
  ackReactionEnabled: true,
  ackReactionEmoji: DEFAULT_LARK_ACK_REACTION_EMOJI,
  reactionConfirmation: DEFAULT_LARK_REACTION_CONFIRMATION,
  showQueuedCard: true,
  mentionOnProgressCard: defaultLarkMentionOnProgressCard,
  queuedSteerMode: 'mid-turn' as const,
  queuedSteerFallbackToInterrupt: false,
  pushIntervalMs: 1_000,
  gateEnabled: false,
  turnSync: DEFAULT_LARK_TURN_SYNC,
  superagent: DEFAULT_LARK_SUPERAGENT,
  expressive: DEFAULT_LARK_EXPRESSIVE
} as const;

export function formatLarkGroupToolsMigrationNotice(
  notice: Pick<LarkGroupToolsMigrationNotice, 'migratedAppIds' | 'migratedNames'>,
  locale: Locale = getCurrentLocale()
): string {
  const count = notice.migratedAppIds.length;
  const names = notice.migratedNames.length > 0 ? notice.migratedNames.join('、') : notice.migratedAppIds.join('、');
  const namesEn = notice.migratedNames.length > 0 ? notice.migratedNames.join(', ') : notice.migratedAppIds.join(', ');
  const suffixZh = count === 1 ? `（${names}）` : `（共 ${count} 个机器人：${names}）`;
  const suffixEn = count === 1 ? ` (${namesEn})` : ` (${count} bots: ${namesEn})`;
  return bi(
    `已为你开启「Agent 群协作工具」${suffixZh}。开启后，Agent 可以直接读取群内最新消息与上下文、发现同群的其他 Agent 并 @ 交接任务，无需手动转发或复制粘贴；谁能指挥机器人仍由白名单决定，不会因为开启群协作而放宽。`,
    `Enabled Group Collaboration Tools${suffixEn}. Agents can now read incremental group messages and context, discover peer Agents in the same chat, and hand off tasks via @mentions without manual copy-paste. Allowlists and high-risk confirmations remain unchanged.`,
    locale
  );
}

export type HardGateFormState = {
  enabled: boolean;
  persisted: boolean;
  agentSelectionSaved: boolean;
  hookInstalled: boolean;
};

export function canSaveHardGate(state: HardGateFormState): boolean {
  if (!state.enabled) return true;
  if (!state.agentSelectionSaved) return false;
  return state.persisted || state.hookInstalled;
}

export function canToggleHardGate(state: HardGateFormState): boolean {
  return state.enabled || (state.agentSelectionSaved && state.hookInstalled);
}

/**
 * 已选推理强度在当前 Agent / 模型下是否仍然有效，无效时回落到「使用默认」。
 *
 * 做成渲染期派生而不是用 Effect 纠正 state：Effect 版本会先渲染一帧非法值再改写，
 * 既多一次渲染，也让「表单当前值」在这一帧里是不可提交的。
 * 列表还在加载时保持原值，避免请求途中把用户的选择清掉。
 */
export function resolveReasoningEffort(
  selected: string,
  options: { reasoningEfforts: Array<{ id: string }> } | undefined,
  loading: boolean
): string {
  if (!selected || loading || !options || !options.reasoningEfforts.length) return selected;
  return options.reasoningEfforts.some(option => option.id === selected) ? selected : '';
}

/** 保留已保存但暂未发现的选项，避免加载/降级时显示空白或静默清空。 */
export function withSavedOption<T extends { id: string; name: string; displayId?: string }>(
  options: T[],
  selected: string,
  locale: Locale = getCurrentLocale()
): Array<T | { id: string; name: string; displayId?: string }> {
  if (!selected || options.some(option => option.id === selected)) return options;
  const displayId = formatModelDisplayId(selected);
  return [
    {
      id: selected,
      name: bi(`${displayId}（已保存）`, `${displayId} (Saved)`, locale),
      ...(displayId !== selected ? { displayId } : {})
    },
    ...options
  ];
}

export type LarkPrivateKeySource = 'path' | 'pem';

export interface LarkAuthFormState {
  authMode: LarkAuthMode;
  appSecret: string;
  clearAppSecret: boolean;
  assertionProviderType: LarkAssertionProviderType;
  privateKeySource: LarkPrivateKeySource;
  privateKeyPath: string;
  privateKeyPem: string;
  keyId: string;
  algorithm: '' | LarkJwtAlgorithm;
  ttlSeconds: number;
  execCommand: string;
  execArgsText: string;
  execTimeoutMs: number;
  domain: string;
  oauthBaseUrl: string;
}

export const DEFAULT_LARK_AUTH_FORM: LarkAuthFormState = {
  authMode: 'app_secret',
  appSecret: '',
  clearAppSecret: false,
  assertionProviderType: 'private_key',
  privateKeySource: 'path',
  privateKeyPath: '',
  privateKeyPem: '',
  keyId: '',
  algorithm: '',
  ttlSeconds: 120,
  execCommand: '',
  execArgsText: '',
  execTimeoutMs: 10_000,
  domain: '',
  oauthBaseUrl: ''
};

export function hydrateLarkAuthForm(bot?: LarkBotConfig): LarkAuthFormState {
  if (!bot) return { ...DEFAULT_LARK_AUTH_FORM };
  const authMode: LarkAuthMode = bot.authMode === 'client_assertion' ? 'client_assertion' : 'app_secret';
  const assertion = bot.clientAssertion;
  const isExec = assertion?.type === 'exec';
  const isPk = assertion?.type === 'private_key';
  return {
    authMode,
    appSecret: '',
    clearAppSecret: false,
    assertionProviderType: isExec ? 'exec' : 'private_key',
    privateKeySource: isPk && assertion.hasPrivateKeyPem && !assertion.privateKeyPath ? 'pem' : 'path',
    privateKeyPath: isPk ? (assertion.privateKeyPath ?? '') : '',
    privateKeyPem: '',
    keyId: isPk ? (assertion.keyId ?? '') : '',
    algorithm: isPk ? (assertion.algorithm ?? '') : '',
    ttlSeconds: isPk ? (assertion.ttlSeconds ?? 120) : 120,
    execCommand: isExec ? assertion.command : '',
    execArgsText: isExec && assertion.args?.length ? assertion.args.join('\n') : '',
    execTimeoutMs: isExec ? (assertion.timeoutMs ?? 10_000) : 10_000,
    domain: bot.domain ?? '',
    oauthBaseUrl: bot.oauthBaseUrl ?? ''
  };
}

export function parseExecArgsLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

export function hasSavedAppSecret(bot?: LarkBotConfig): boolean {
  if (!bot) return false;
  if (typeof bot.hasAppSecret === 'boolean') return bot.hasAppSecret;
  return bot.authMode !== 'client_assertion';
}

export function hasSavedPrivateKeyPem(bot?: LarkBotConfig): boolean {
  return bot?.clientAssertion?.type === 'private_key' && bot.clientAssertion.hasPrivateKeyPem === true;
}

export function isLarkAuthFormReady(state: LarkAuthFormState, appId: string, current?: LarkBotConfig): boolean {
  if (!appId.trim()) return false;
  if (state.authMode === 'app_secret') {
    return Boolean(state.appSecret.trim() || hasSavedAppSecret(current));
  }
  if (state.assertionProviderType === 'exec') {
    return Boolean(
      state.execCommand.trim()
      && Number.isInteger(state.execTimeoutMs)
      && state.execTimeoutMs >= 500
      && state.execTimeoutMs <= 60_000
    );
  }
  const hasKey = state.privateKeySource === 'path'
    ? Boolean(state.privateKeyPath.trim())
    : Boolean(state.privateKeyPem.trim() || hasSavedPrivateKeyPem(current));
  return Boolean(
    hasKey
    && Number.isInteger(state.ttlSeconds)
    && state.ttlSeconds >= 30
    && state.ttlSeconds <= 300
  );
}

export function buildLarkAuthPayload(
  state: LarkAuthFormState,
  appId: string,
  current?: LarkBotConfig
): {
  originalAppId?: string;
  appId: string;
  authMode: LarkAuthMode;
  appSecret?: string;
  clearAppSecret?: boolean;
  clientAssertion?: LarkClientAssertionConfigInput;
  domain?: string | null;
  oauthBaseUrl?: string | null;
} {
  const domainTrimmed = state.domain.trim();
  const oauthTrimmed = state.oauthBaseUrl.trim();
  const domainField = domainTrimmed ? domainTrimmed : (current?.domain ? null : undefined);
  const oauthField = oauthTrimmed ? oauthTrimmed : (current?.oauthBaseUrl ? null : undefined);

  if (state.authMode === 'app_secret') {
    return {
      ...(current ? { originalAppId: current.appId } : {}),
      appId: appId.trim(),
      authMode: 'app_secret',
      ...(state.appSecret.trim() ? { appSecret: state.appSecret.trim() } : {}),
      ...(domainField !== undefined ? { domain: domainField } : {}),
      ...(oauthField !== undefined ? { oauthBaseUrl: oauthField } : {})
    };
  }

  const clientAssertion: LarkClientAssertionConfigInput = state.assertionProviderType === 'exec'
    ? {
        type: 'exec',
        command: state.execCommand.trim(),
        args: parseExecArgsLines(state.execArgsText),
        timeoutMs: state.execTimeoutMs
      }
    : {
        type: 'private_key',
        ...(state.privateKeySource === 'path'
          ? { privateKeyPath: state.privateKeyPath.trim(), privateKeyPem: '' }
          : { privateKeyPath: '', ...(state.privateKeyPem.trim() ? { privateKeyPem: state.privateKeyPem.trim() } : {}) }),
        keyId: state.keyId.trim() || null,
        algorithm: state.algorithm || null,
        ttlSeconds: state.ttlSeconds
      };

  return {
    ...(current ? { originalAppId: current.appId } : {}),
    appId: appId.trim(),
    authMode: 'client_assertion',
    ...(state.clearAppSecret && hasSavedAppSecret(current) ? { clearAppSecret: true } : {}),
    clientAssertion,
    ...(domainField !== undefined ? { domain: domainField } : {}),
    ...(oauthField !== undefined ? { oauthBaseUrl: oauthField } : {})
  };
}
