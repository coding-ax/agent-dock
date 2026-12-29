import { createHash } from 'node:crypto';
import {
  DEFAULT_LARK_ACK_REACTION_EMOJI,
  MAX_WAKE_COMMAND_REACTION_EMOJIS,
  RuntimeError,
  matchesLarkReactionEmoji,
  normalizeLarkReactionEmoji,
  validateLarkReactionEmojiList
} from '@agent-dock/agent-dock-shared';
import type { LarkIncomingMessage } from './protocol/proto.js';
import {
  BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
  BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
  WAKE_COMMANDS_SCHEMA_VERSION,
  type EffectiveLarkAvatarWakeConfig,
  type LarkAvatarConfig,
  type LarkAvatarContextScope,
  type LarkAvatarMessageRoute,
  type LarkAvatarReplyForwardMode,
  type LarkAvatarReplyMode,
  type LarkAvatarWakeCommand,
  type LarkAvatarWakeCommandKind,
  type LarkAvatarWakeCommandMatch,
  type LarkAvatarWakeCommandMatchMode,
  type LarkAvatarWakeReactionMatch,
  type LarkAvatarWakeSessionScope
} from './types.js';

export const DEFAULT_WAKE_TRIGGER_PREFIX = '/ai';
export const MENTION_SELF_TOKEN = '@self';
export const MAX_WAKE_COMMANDS = 30;
export const MAX_WAKE_PREFIX_LENGTH = 32;
export const MAX_WAKE_LABEL_LENGTH = 40;
export const MAX_WAKE_SIGNATURE_LENGTH = 100;
export const MAX_WAKE_PROMPT_TEMPLATE_LENGTH = 2_000;

const WAKE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type LarkAvatarWakeBaseDefaults = Pick<
  LarkAvatarConfig,
  | 'agentId'
  | 'model'
  | 'reasoningEffort'
  | 'workspace'
  | 'agentTimeoutSeconds'
  | 'contextMessages'
  | 'contextScope'
  | 'messageRoute'
  | 'replyMode'
  | 'replyInTopic'
  | 'replyForwardMode'
  | 'replySignature'
  | 'emojiReactions'
  | 'ackReactionEmoji'
>;

export function normalizeWakeAckReactionEmoji(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_LARK_ACK_REACTION_EMOJI;
  const normalized = normalizeLarkReactionEmoji(value);
  return normalized || DEFAULT_LARK_ACK_REACTION_EMOJI;
}

export interface NormalizeWakeCommandsOptions {
  fallbackTriggerPrefix?: string;
  schemaVersion?: number;
  materializeFrom?: LarkAvatarWakeBaseDefaults;
}

export function normalizeTriggerPrefix(value: string | undefined): string {
  const prefix = (value ?? '').trim();
  return prefix || DEFAULT_WAKE_TRIGGER_PREFIX;
}

export function defaultWakeCommands(triggerPrefix?: string): LarkAvatarWakeCommand[] {
  return [
    {
      id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
      kind: 'prefix',
      token: normalizeTriggerPrefix(triggerPrefix),
      enabled: true
    },
    {
      id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
      kind: 'mention',
      token: MENTION_SELF_TOKEN,
      enabled: true
    }
  ];
}

/**
 * 将单条唤醒规则的未显式设置字段按当前生效规则物化为具体配置值（Issue #171）。
 * - 升级迁移时保留历史 `sessionScope: undefined` 语义，避免旧独立替身会话哈希发生静默漂移；
 * - 跨 Agent 切换且未显式指定 model / reasoningEffort 时不泄漏全局 Agent 的模型配置。
 */
export function materializeWakeCommand(
  command: LarkAvatarWakeCommand,
  baseConfig: LarkAvatarWakeBaseDefaults,
  runtimeFallback?: { agentId?: string; workspace?: string }
): LarkAvatarWakeCommand {
  const effective = resolveEffectiveWakeConfig(baseConfig, command, runtimeFallback);
  return {
    id: command.id,
    kind: command.kind,
    token: command.token,
    ...(command.kind === 'prefix' && parseOptionalMatchMode(command.matchMode)
      ? { matchMode: parseOptionalMatchMode(command.matchMode)! }
      : {}),
    ...(command.label?.trim() ? { label: command.label.trim() } : {}),
    enabled: command.enabled !== false,
    ...(command.reactionEmojis?.length ? { reactionEmojis: [...command.reactionEmojis] } : {}),
    ...(command.promptTemplate?.trim() ? { promptTemplate: command.promptTemplate.trim() } : {}),
    agentId: effective.agentId,
    model: effective.model,
    reasoningEffort: effective.reasoningEffort,
    workspace: effective.workspace,
    agentTimeoutSeconds: effective.agentTimeoutSeconds,
    contextMessages: effective.contextMessages,
    contextScope: effective.contextScope,
    messageRoute: effective.messageRoute,
    ...(effective.sessionScope !== undefined ? { sessionScope: effective.sessionScope } : {}),
    replyMode: effective.replyMode,
    replyInTopic: effective.replyInTopic,
    replyForwardMode: effective.replyForwardMode,
    replySignature: effective.replySignature,
    emojiReactions: effective.emojiReactions,
    ackReactionEmoji: effective.ackReactionEmoji
  };
}

/**
 * 将 v2 存量唤醒规则平滑补齐命令级确认表情配置（v2 → v3 迁移）：
 * 仅对缺少 `emojiReactions` / `ackReactionEmoji` 的规则回填旧全局具体生效值，
 * 绝不覆写已独立定制的字段，也不复活已删除的内置规则。
 */
export function backfillWakeCommandAckReaction(
  command: LarkAvatarWakeCommand,
  baseConfig: Pick<LarkAvatarWakeBaseDefaults, 'emojiReactions' | 'ackReactionEmoji'>
): LarkAvatarWakeCommand {
  const cloned = cloneWakeCommand(command);
  return {
    ...cloned,
    emojiReactions: cloned.emojiReactions !== undefined ? cloned.emojiReactions : baseConfig.emojiReactions !== false,
    ackReactionEmoji: cloned.ackReactionEmoji !== undefined
      ? normalizeWakeAckReactionEmoji(cloned.ackReactionEmoji)
      : normalizeWakeAckReactionEmoji(baseConfig.ackReactionEmoji)
  };
}

export function defaultMaterializedWakeCommands(
  baseConfig: LarkAvatarWakeBaseDefaults,
  triggerPrefix?: string,
  runtimeFallback?: { agentId?: string; workspace?: string }
): LarkAvatarWakeCommand[] {
  return defaultWakeCommands(triggerPrefix).map(command =>
    materializeWakeCommand(command, baseConfig, runtimeFallback)
  );
}

export function cloneWakeCommand(command: LarkAvatarWakeCommand): LarkAvatarWakeCommand {
  return {
    id: command.id,
    kind: command.kind,
    token: command.token,
    ...(command.matchMode !== undefined ? { matchMode: command.matchMode } : {}),
    ...(command.label ? { label: command.label } : {}),
    enabled: command.enabled,
    ...(command.reactionEmojis?.length ? { reactionEmojis: [...command.reactionEmojis] } : {}),
    ...(command.promptTemplate ? { promptTemplate: command.promptTemplate } : {}),
    ...(command.agentId !== undefined ? { agentId: command.agentId } : {}),
    ...(command.model !== undefined ? { model: command.model } : {}),
    ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {}),
    ...(command.workspace !== undefined ? { workspace: command.workspace } : {}),
    ...(command.agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds: command.agentTimeoutSeconds } : {}),
    ...(command.contextMessages !== undefined ? { contextMessages: command.contextMessages } : {}),
    ...(command.contextScope !== undefined ? { contextScope: command.contextScope } : {}),
    ...(command.messageRoute !== undefined ? { messageRoute: command.messageRoute } : {}),
    ...(command.sessionScope !== undefined ? { sessionScope: command.sessionScope } : {}),
    ...(command.replyMode !== undefined ? { replyMode: command.replyMode } : {}),
    ...(command.replyInTopic !== undefined ? { replyInTopic: command.replyInTopic } : {}),
    ...(command.replyForwardMode !== undefined ? { replyForwardMode: command.replyForwardMode } : {}),
    ...(command.replySignature !== undefined ? { replySignature: command.replySignature } : {}),
    ...(command.emojiReactions !== undefined ? { emojiReactions: command.emojiReactions } : {}),
    ...(command.ackReactionEmoji !== undefined ? { ackReactionEmoji: command.ackReactionEmoji } : {})
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOptionalOverrideText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  return value.trim();
}

function normalizeOptionalNonEmptyText(value: unknown): string | undefined {
  const text = normalizeOptionalOverrideText(value);
  return text ? text : undefined;
}

function parseOptionalMatchMode(value: unknown): LarkAvatarWakeCommandMatchMode | undefined {
  return value === 'prefix' || value === 'suffix' || value === 'contains' ? value : undefined;
}

export function resolveWakeCommandMatchMode(
  command: Pick<LarkAvatarWakeCommand, 'kind' | 'matchMode'>
): LarkAvatarWakeCommandMatchMode {
  if (command.kind === 'mention') return 'prefix';
  return parseOptionalMatchMode(command.matchMode) ?? 'prefix';
}

function parseOptionalContextScope(value: unknown): LarkAvatarContextScope | undefined {
  return value === 'anchor' || value === 'chat' ? value : undefined;
}

function parseOptionalMessageRoute(value: unknown): LarkAvatarMessageRoute | undefined {
  return value === 'avatar' || value === 'main' ? value : undefined;
}

function parseOptionalSessionScope(value: unknown): LarkAvatarWakeSessionScope | undefined {
  return value === 'chat' || value === 'thread' || value === 'message' ? value : undefined;
}

function parseOptionalReplyMode(value: unknown): LarkAvatarReplyMode | undefined {
  return value === 'direct' || value === 'quote' || value === 'thread' ? value : undefined;
}

function parseOptionalReplyForwardMode(value: unknown): LarkAvatarReplyForwardMode | undefined {
  return value === 'all' || value === 'final_only' || value === 'none' ? value : undefined;
}

function ensureBuiltinWakeCommands(
  commands: LarkAvatarWakeCommand[],
  fallbackTriggerPrefix?: string,
  existing?: readonly LarkAvatarWakeCommand[]
): LarkAvatarWakeCommand[] {
  const result = commands.map(cloneWakeCommand);
  const existingPrefix = existing?.find(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID);
  const existingMention = existing?.find(item => item.id === BUILTIN_WAKE_COMMAND_MENTION_SELF_ID);

  if (!result.some(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID)) {
    const fallbackPrefix = existingPrefix
      ? cloneWakeCommand(existingPrefix)
      : {
          id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
          kind: 'prefix' as const,
          token: normalizeTriggerPrefix(fallbackTriggerPrefix),
          enabled: true
        };
    // 避免与已有自定义前缀指令的 token 冲突；若已有同名 token 则退回默认 /ai
    const tokenTaken = result.some(item => item.kind === 'prefix' && item.token === fallbackPrefix.token);
    if (tokenTaken) {
      fallbackPrefix.token = result.some(item => item.kind === 'prefix' && item.token === DEFAULT_WAKE_TRIGGER_PREFIX)
        ? `${DEFAULT_WAKE_TRIGGER_PREFIX}-default`
        : DEFAULT_WAKE_TRIGGER_PREFIX;
    }
    result.unshift(fallbackPrefix);
  }

  if (!result.some(item => item.id === BUILTIN_WAKE_COMMAND_MENTION_SELF_ID || item.kind === 'mention')) {
    const mentionIndex = result.findIndex(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID);
    const fallbackMention = existingMention
      ? cloneWakeCommand(existingMention)
      : {
          id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
          kind: 'mention' as const,
          token: MENTION_SELF_TOKEN,
          enabled: true
        };
    if (mentionIndex >= 0) result.splice(mentionIndex + 1, 0, fallbackMention);
    else result.unshift(fallbackMention);
  }

  return result;
}

/**
 * 读库 / 向后兼容宽容归一化：
 * - v0（无 wakeCommands）自动生成 `/ai` + `@我`，并在提供 `materializeFrom` 时物化所有具体字段（含确认表情）；
 * - v1（#167 继承层格式）保留已有规则，并在提供 `materializeFrom` 时把空覆盖字段物化为当前生效值（含确认表情）；
 * - v2（#171 自由增删格式）严格尊重用户保存的数组（允许删掉内置 `/ai` / `@我` 或保存为空数组 `[]`），并在提供 `materializeFrom` 时将旧全局确认表情平滑回填至各规则；
 * - v3：每条规则自洽持有完整的具体配置与命令级确认表情。
 */
export function normalizeWakeCommandsForRead(
  raw: unknown,
  optionsOrFallback?: string | NormalizeWakeCommandsOptions
): LarkAvatarWakeCommand[] {
  const options: NormalizeWakeCommandsOptions = typeof optionsOrFallback === 'string'
    ? { fallbackTriggerPrefix: optionsOrFallback }
    : (optionsOrFallback ?? {});
  const fallbackTriggerPrefix = options.fallbackTriggerPrefix;
  const schemaVersion = typeof options.schemaVersion === 'number' ? options.schemaVersion : 0;
  const isFreeList = schemaVersion >= 2;
  const materialize = (commands: LarkAvatarWakeCommand[]) => {
    if (!options.materializeFrom) return commands;
    if (schemaVersion < 2) {
      return commands.map(cmd => materializeWakeCommand(cmd, options.materializeFrom!));
    }
    if (schemaVersion < WAKE_COMMANDS_SCHEMA_VERSION) {
      return commands.map(cmd => backfillWakeCommandAckReaction(cmd, options.materializeFrom!));
    }
    return commands;
  };

  if (!Array.isArray(raw)) {
    return materialize(defaultWakeCommands(fallbackTriggerPrefix));
  }
  if (raw.length === 0) {
    return isFreeList ? [] : materialize(defaultWakeCommands(fallbackTriggerPrefix));
  }
  const seenIds = new Set<string>();
  const seenPrefixes = new Set<string>();
  const seenReactionEmojis = new Set<string>();
  let hasMention = false;
  const parsed: LarkAvatarWakeCommand[] = [];

  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const rawKind = entry.kind;
    const kind: LarkAvatarWakeCommandKind | undefined = rawKind === 'prefix' || rawKind === 'mention'
      ? rawKind
      : undefined;
    if (!kind) continue;

    let id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (kind === 'mention' && !id) id = BUILTIN_WAKE_COMMAND_MENTION_SELF_ID;
    if (!id || !WAKE_ID_RE.test(id) || seenIds.has(id)) continue;

    let token: string;
    if (kind === 'mention') {
      if (hasMention) continue;
      token = MENTION_SELF_TOKEN;
      hasMention = true;
    } else {
      const rawToken = typeof entry.token === 'string' ? entry.token.trim() : '';
      if (!rawToken || /\s/.test(rawToken) || rawToken.startsWith('@') || rawToken.length > MAX_WAKE_PREFIX_LENGTH) {
        if (id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID) {
          token = normalizeTriggerPrefix(fallbackTriggerPrefix);
        } else {
          continue;
        }
      } else {
        token = rawToken;
      }
      if (seenPrefixes.has(token)) continue;
      seenPrefixes.add(token);
    }

    seenIds.add(id);
    const matchMode = kind === 'prefix' ? parseOptionalMatchMode(entry.matchMode) : undefined;
    const label = typeof entry.label === 'string' && entry.label.trim()
      ? entry.label.trim().slice(0, MAX_WAKE_LABEL_LENGTH)
      : undefined;
    const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;

    let reactionEmojis: string[] | undefined;
    if (Array.isArray(entry.reactionEmojis)) {
      const normalizedEmojis: string[] = [];
      for (const rawEmoji of entry.reactionEmojis) {
        const normalized = normalizeLarkReactionEmoji(rawEmoji);
        if (!normalized) continue;
        const key = normalized.toLowerCase();
        if (seenReactionEmojis.has(key)) continue;
        seenReactionEmojis.add(key);
        normalizedEmojis.push(normalized);
        if (normalizedEmojis.length >= MAX_WAKE_COMMAND_REACTION_EMOJIS) break;
      }
      if (normalizedEmojis.length > 0) reactionEmojis = normalizedEmojis;
    }

    const promptTemplate = typeof entry.promptTemplate === 'string' && entry.promptTemplate.trim()
      ? entry.promptTemplate.trim().slice(0, MAX_WAKE_PROMPT_TEMPLATE_LENGTH)
      : undefined;

    const agentId = normalizeOptionalNonEmptyText(entry.agentId);
    const model = normalizeOptionalOverrideText(entry.model);
    const reasoningEffort = normalizeOptionalOverrideText(entry.reasoningEffort);
    const workspace = normalizeOptionalOverrideText(entry.workspace);
    const agentTimeoutSeconds = entry.agentTimeoutSeconds !== undefined && entry.agentTimeoutSeconds !== null
      && Number.isFinite(Number(entry.agentTimeoutSeconds))
      ? Math.min(86_400, Math.max(0, Math.floor(Number(entry.agentTimeoutSeconds))))
      : undefined;
    const contextMessages = entry.contextMessages !== undefined && entry.contextMessages !== null
      && Number.isFinite(Number(entry.contextMessages))
      ? Math.min(50, Math.max(1, Math.floor(Number(entry.contextMessages))))
      : undefined;
    const contextScope = parseOptionalContextScope(entry.contextScope);
    const messageRoute = parseOptionalMessageRoute(entry.messageRoute);
    const sessionScope = parseOptionalSessionScope(entry.sessionScope);
    const replyMode = parseOptionalReplyMode(entry.replyMode);
    const replyInTopic = typeof entry.replyInTopic === 'boolean' ? entry.replyInTopic : undefined;
    const replyForwardMode = parseOptionalReplyForwardMode(entry.replyForwardMode);
    const replySignature = normalizeOptionalOverrideText(entry.replySignature)?.slice(0, MAX_WAKE_SIGNATURE_LENGTH);
    const emojiReactions = typeof entry.emojiReactions === 'boolean' ? entry.emojiReactions : undefined;
    const rawAckReaction = typeof entry.ackReactionEmoji === 'string'
      ? normalizeLarkReactionEmoji(entry.ackReactionEmoji)
      : undefined;
    const ackReactionEmoji = rawAckReaction ? rawAckReaction : undefined;

    parsed.push({
      id,
      kind,
      token,
      ...(matchMode !== undefined ? { matchMode } : {}),
      ...(label ? { label } : {}),
      enabled,
      ...(reactionEmojis ? { reactionEmojis } : {}),
      ...(promptTemplate ? { promptTemplate } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds } : {}),
      ...(contextMessages !== undefined ? { contextMessages } : {}),
      ...(contextScope !== undefined ? { contextScope } : {}),
      ...(messageRoute !== undefined ? { messageRoute } : {}),
      ...(sessionScope !== undefined ? { sessionScope } : {}),
      ...(replyMode !== undefined ? { replyMode } : {}),
      ...(replyInTopic !== undefined ? { replyInTopic } : {}),
      ...(replyForwardMode !== undefined ? { replyForwardMode } : {}),
      ...(replySignature !== undefined ? { replySignature } : {}),
      ...(emojiReactions !== undefined ? { emojiReactions } : {}),
      ...(ackReactionEmoji !== undefined ? { ackReactionEmoji } : {})
    });
  }

  if (isFreeList) {
    return materialize(parsed);
  }
  return materialize(ensureBuiltinWakeCommands(parsed, fallbackTriggerPrefix));
}

/**
 * 写库严格校验（PUT /api/lark-avatar/config）：
 * - 校验结构合法性、ID/前缀唯一性、字段值域；
 * - 允许传 `null` 显式清除某可选字段；
 * - v2（#171）不再强行补回内置 `prefix-ai` 或 `mention-self`，允许用户自由删除任意规则甚至清空列表。
 */
export function parseWakeCommandsForSave(
  raw: unknown,
  _existing?: readonly LarkAvatarWakeCommand[],
  _fallbackTriggerPrefix?: string
): LarkAvatarWakeCommand[] {
  if (!Array.isArray(raw)) {
    throw new RuntimeError('INVALID_WAKE_COMMANDS', 'wakeCommands 必须是数组', 400);
  }
  if (raw.length > MAX_WAKE_COMMANDS) {
    throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令最多配置 ${MAX_WAKE_COMMANDS} 条`, 400);
  }

  const seenIds = new Set<string>();
  const seenPrefixes = new Set<string>();
  const seenReactionEmojis = new Map<string, { id: string; display: string }>();
  let hasMention = false;
  const parsed: LarkAvatarWakeCommand[] = [];

  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isPlainObject(entry)) {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `wakeCommands[${index}] 必须是对象`, 400);
    }
    const rawKind = entry.kind;
    if (rawKind !== 'prefix' && rawKind !== 'mention') {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `wakeCommands[${index}].kind 只能是 prefix 或 mention`, 400);
    }
    const kind: LarkAvatarWakeCommandKind = rawKind;

    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || !WAKE_ID_RE.test(id)) {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `wakeCommands[${index}].id 必须由 1-64 位字母、数字、下划线或短横线组成`, 400);
    }
    if (seenIds.has(id)) {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 id 重复：${id}`, 400);
    }
    seenIds.add(id);

    let token: string;
    if (kind === 'mention') {
      if (hasMention) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', '最多只能配置一个 @提及 唤醒指令', 400);
      }
      hasMention = true;
      token = MENTION_SELF_TOKEN;
    } else {
      if (typeof entry.token !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 缺少有效的 token`, 400);
      }
      token = entry.token.trim();
      if (!token) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀不能为空`, 400);
      }
      if (/\s/.test(token)) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀不能包含空格或换行`, 400);
      }
      if (token.startsWith('@')) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀不能以 @ 开头`, 400);
      }
      if (token.length > MAX_WAKE_PREFIX_LENGTH) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀长度不能超过 ${MAX_WAKE_PREFIX_LENGTH} 字符`, 400);
      }
      if (seenPrefixes.has(token)) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `触发前缀重复：${token}`, 400);
      }
      seenPrefixes.add(token);
    }

    let matchMode: LarkAvatarWakeCommandMatchMode | undefined;
    if (entry.matchMode !== undefined && entry.matchMode !== null) {
      const parsedMode = parseOptionalMatchMode(entry.matchMode);
      if (!parsedMode) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 matchMode 只能是 prefix、suffix 或 contains`, 400);
      }
      if (kind === 'prefix') {
        matchMode = parsedMode;
      }
    }

    let label: string | undefined;
    if (entry.label !== undefined && entry.label !== null) {
      if (typeof entry.label !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 label 必须是字符串`, 400);
      }
      const trimmedLabel = entry.label.trim();
      if (trimmedLabel) label = trimmedLabel.slice(0, MAX_WAKE_LABEL_LENGTH);
    }

    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 enabled 必须是布尔值`, 400);
    }
    const enabled = entry.enabled !== false;

    const commandDisplay = label || (kind === 'mention' ? '@我' : token);
    let reactionEmojis: string[] | undefined;
    if (entry.reactionEmojis !== undefined && entry.reactionEmojis !== null) {
      const checked = validateLarkReactionEmojiList(entry.reactionEmojis, MAX_WAKE_COMMAND_REACTION_EMOJIS);
      if (!checked.ok) {
        if (checked.reason === 'not_array') {
          throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令「${commandDisplay}」的专属触发表情必须是字符串数组`, 400);
        }
        if (checked.reason === 'too_many') {
          throw new RuntimeError(
            'INVALID_WAKE_COMMANDS',
            `唤醒指令「${commandDisplay}」的专属触发表情最多配置 ${MAX_WAKE_COMMAND_REACTION_EMOJIS} 个`,
            400
          );
        }
        throw new RuntimeError(
          'INVALID_WAKE_COMMANDS',
          `唤醒指令「${commandDisplay}」包含无效的飞书表情代码，请输入常见表情或飞书 emoji_type（如 OK / Fire / THUMBSUP）`,
          400
        );
      }
      for (const emoji of checked.emojis) {
        const key = emoji.toLowerCase();
        const owner = seenReactionEmojis.get(key);
        if (owner) {
          throw new RuntimeError(
            'INVALID_WAKE_COMMANDS',
            `专属触发表情「${emoji}」已被唤醒指令「${owner.display}」占用，不能重复绑定到「${commandDisplay}」`,
            400
          );
        }
        seenReactionEmojis.set(key, { id, display: commandDisplay });
      }
      if (checked.emojis.length > 0) {
        reactionEmojis = checked.emojis;
      }
    }

    let promptTemplate: string | undefined;
    if (entry.promptTemplate !== undefined && entry.promptTemplate !== null) {
      if (typeof entry.promptTemplate !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令「${commandDisplay}」的提示词模板必须是字符串`, 400);
      }
      const trimmedTemplate = entry.promptTemplate.trim();
      if (trimmedTemplate.length > MAX_WAKE_PROMPT_TEMPLATE_LENGTH) {
        throw new RuntimeError(
          'INVALID_WAKE_COMMANDS',
          `唤醒指令「${commandDisplay}」的提示词模板不能超过 ${MAX_WAKE_PROMPT_TEMPLATE_LENGTH} 字符`,
          400
        );
      }
      if (trimmedTemplate) promptTemplate = trimmedTemplate;
    }

    let agentId: string | undefined;
    if (entry.agentId !== undefined && entry.agentId !== null) {
      if (typeof entry.agentId !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 agentId 必须是字符串`, 400);
      }
      const trimmed = entry.agentId.trim();
      if (trimmed) agentId = trimmed;
    }

    let model: string | undefined;
    if (entry.model !== undefined && entry.model !== null) {
      if (typeof entry.model !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 model 必须是字符串`, 400);
      }
      model = entry.model.trim();
    }

    let reasoningEffort: string | undefined;
    if (entry.reasoningEffort !== undefined && entry.reasoningEffort !== null) {
      if (typeof entry.reasoningEffort !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 reasoningEffort 必须是字符串`, 400);
      }
      reasoningEffort = entry.reasoningEffort.trim();
    }

    let workspace: string | undefined;
    if (entry.workspace !== undefined && entry.workspace !== null) {
      if (typeof entry.workspace !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 workspace 必须是字符串`, 400);
      }
      workspace = entry.workspace.trim();
    }

    let agentTimeoutSeconds: number | undefined;
    if (entry.agentTimeoutSeconds !== undefined && entry.agentTimeoutSeconds !== null) {
      if (typeof entry.agentTimeoutSeconds !== 'number' || !Number.isFinite(entry.agentTimeoutSeconds) || entry.agentTimeoutSeconds < 0 || entry.agentTimeoutSeconds > 86_400) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 agentTimeoutSeconds 必须是 0 到 86400 之间的数字`, 400);
      }
      agentTimeoutSeconds = Math.floor(entry.agentTimeoutSeconds);
    }

    let contextMessages: number | undefined;
    if (entry.contextMessages !== undefined && entry.contextMessages !== null) {
      if (typeof entry.contextMessages !== 'number' || !Number.isFinite(entry.contextMessages) || entry.contextMessages < 1 || entry.contextMessages > 50) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 contextMessages 必须是 1 到 50 之间的整数`, 400);
      }
      contextMessages = Math.floor(entry.contextMessages);
    }

    let contextScope: LarkAvatarContextScope | undefined;
    if (entry.contextScope !== undefined && entry.contextScope !== null) {
      contextScope = parseOptionalContextScope(entry.contextScope);
      if (!contextScope) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 contextScope 只能是 anchor 或 chat`, 400);
      }
    }

    let messageRoute: LarkAvatarMessageRoute | undefined;
    if (entry.messageRoute !== undefined && entry.messageRoute !== null) {
      messageRoute = parseOptionalMessageRoute(entry.messageRoute);
      if (!messageRoute) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 messageRoute 只能是 avatar 或 main`, 400);
      }
    }

    let sessionScope: LarkAvatarWakeSessionScope | undefined;
    if (entry.sessionScope !== undefined && entry.sessionScope !== null) {
      sessionScope = parseOptionalSessionScope(entry.sessionScope);
      if (!sessionScope) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 sessionScope 只能是 chat、thread 或 message`, 400);
      }
    }

    let replyMode: LarkAvatarReplyMode | undefined;
    if (entry.replyMode !== undefined && entry.replyMode !== null) {
      replyMode = parseOptionalReplyMode(entry.replyMode);
      if (!replyMode) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replyMode 只能是 direct、quote 或 thread`, 400);
      }
    }

    let replyInTopic: boolean | undefined;
    if (entry.replyInTopic !== undefined && entry.replyInTopic !== null) {
      if (typeof entry.replyInTopic !== 'boolean') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replyInTopic 必须是布尔值`, 400);
      }
      replyInTopic = entry.replyInTopic;
    }

    let replyForwardMode: LarkAvatarReplyForwardMode | undefined;
    if (entry.replyForwardMode !== undefined && entry.replyForwardMode !== null) {
      replyForwardMode = parseOptionalReplyForwardMode(entry.replyForwardMode);
      if (!replyForwardMode) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replyForwardMode 只能是 all、final_only 或 none`, 400);
      }
    }

    let replySignature: string | undefined;
    if (entry.replySignature !== undefined && entry.replySignature !== null) {
      if (typeof entry.replySignature !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replySignature 必须是字符串`, 400);
      }
      replySignature = entry.replySignature.trim().slice(0, MAX_WAKE_SIGNATURE_LENGTH);
    }

    let emojiReactions: boolean | undefined;
    if (entry.emojiReactions !== undefined && entry.emojiReactions !== null) {
      if (typeof entry.emojiReactions !== 'boolean') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 emojiReactions 必须是布尔值`, 400);
      }
      emojiReactions = entry.emojiReactions;
    }

    let ackReactionEmoji: string | undefined;
    if (entry.ackReactionEmoji !== undefined && entry.ackReactionEmoji !== null) {
      if (typeof entry.ackReactionEmoji !== 'string') {
        throw new RuntimeError(
          'INVALID_WAKE_COMMANDS',
          `唤醒指令「${commandDisplay}」的确认表情必须是飞书表情代码（如 OnIt / OK / THUMBSUP）或常见 emoji`,
          400
        );
      }
      const normalizedAck = normalizeLarkReactionEmoji(entry.ackReactionEmoji);
      if (normalizedAck === undefined) {
        throw new RuntimeError(
          'INVALID_WAKE_COMMANDS',
          `唤醒指令「${commandDisplay}」的确认表情必须是飞书表情代码（如 OnIt / OK / THUMBSUP）或常见 emoji`,
          400
        );
      }
      ackReactionEmoji = normalizedAck || DEFAULT_LARK_ACK_REACTION_EMOJI;
    }

    parsed.push({
      id,
      kind,
      token,
      ...(matchMode !== undefined ? { matchMode } : {}),
      ...(label ? { label } : {}),
      enabled,
      ...(reactionEmojis ? { reactionEmojis } : {}),
      ...(promptTemplate ? { promptTemplate } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds } : {}),
      ...(contextMessages !== undefined ? { contextMessages } : {}),
      ...(contextScope !== undefined ? { contextScope } : {}),
      ...(messageRoute !== undefined ? { messageRoute } : {}),
      ...(sessionScope !== undefined ? { sessionScope } : {}),
      ...(replyMode !== undefined ? { replyMode } : {}),
      ...(replyInTopic !== undefined ? { replyInTopic } : {}),
      ...(replyForwardMode !== undefined ? { replyForwardMode } : {}),
      ...(replySignature !== undefined ? { replySignature } : {}),
      ...(emojiReactions !== undefined ? { emojiReactions } : {}),
      ...(ackReactionEmoji !== undefined ? { ackReactionEmoji } : {})
    });
  }

  return parsed;
}

/** 同步扁平 triggerPrefix 到主前缀指令（优先 prefix-ai，否则首条前缀规则），兼容旧客户端/CLI 局部写入。 */
export function syncPrimaryPrefixToken(
  commands: readonly LarkAvatarWakeCommand[],
  nextTriggerPrefix: string
): LarkAvatarWakeCommand[] {
  const normalized = normalizeTriggerPrefix(nextTriggerPrefix);
  const cloned = commands.map(cloneWakeCommand);
  const primary = cloned.find(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID && item.kind === 'prefix')
    ?? cloned.find(item => item.kind === 'prefix');
  const conflict = cloned.find(item => item.kind === 'prefix' && item !== primary && item.token === normalized);
  if (conflict) {
    throw new RuntimeError('INVALID_WAKE_COMMANDS', `触发前缀「${normalized}」已被其他唤醒指令（${conflict.id}）占用`, 400);
  }
  if (primary) {
    primary.token = normalized;
    return cloned;
  }
  cloned.unshift({
    id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
    kind: 'prefix',
    token: normalized,
    enabled: true
  });
  return cloned;
}

/**
 * 兼容旧版扁平字段局部写入（未传 wakeCommands 时）：
 * 仅把本次显式修改的扁平字段同步给仍与旧扁平基线一致（或未覆盖）的唤醒规则，
 * 不覆盖已针对单条规则独立定制过的配置（如单独切了 Claude 的 @self 规则）。
 */
export function propagateLegacyFlatPatchToWakeCommands(
  commands: readonly LarkAvatarWakeCommand[],
  previousConfig: LarkAvatarWakeBaseDefaults,
  nextConfig: LarkAvatarWakeBaseDefaults,
  input: Partial<LarkAvatarWakeBaseDefaults>
): LarkAvatarWakeCommand[] {
  const prevDefaultSessionScope: LarkAvatarWakeSessionScope = previousConfig.contextScope === 'chat' ? 'chat' : 'thread';
  const nextDefaultSessionScope: LarkAvatarWakeSessionScope = nextConfig.contextScope === 'chat' ? 'chat' : 'thread';
  return commands.map(raw => {
    const cmd = cloneWakeCommand(raw);
    const followedGlobalAgent = cmd.agentId === undefined || cmd.agentId.trim() === previousConfig.agentId.trim();

    if (input.agentId !== undefined && input.agentId.trim() && followedGlobalAgent) {
      cmd.agentId = nextConfig.agentId;
    }
    const nextEffectiveAgent = cmd.agentId?.trim() || nextConfig.agentId.trim();
    const matchesNextAgent = nextEffectiveAgent === nextConfig.agentId.trim();

    if (input.model !== undefined && matchesNextAgent && (cmd.model === undefined || cmd.model === previousConfig.model)) {
      cmd.model = nextConfig.model;
    }
    if (
      input.reasoningEffort !== undefined
      && matchesNextAgent
      && (cmd.reasoningEffort === undefined || cmd.reasoningEffort === previousConfig.reasoningEffort)
    ) {
      cmd.reasoningEffort = nextConfig.reasoningEffort;
    }
    if (input.workspace !== undefined && (cmd.workspace === undefined || cmd.workspace === previousConfig.workspace)) {
      cmd.workspace = nextConfig.workspace;
    }
    if (
      input.agentTimeoutSeconds !== undefined
      && (cmd.agentTimeoutSeconds === undefined || cmd.agentTimeoutSeconds === previousConfig.agentTimeoutSeconds)
    ) {
      cmd.agentTimeoutSeconds = nextConfig.agentTimeoutSeconds;
    }
    if (
      input.contextMessages !== undefined
      && (cmd.contextMessages === undefined || cmd.contextMessages === previousConfig.contextMessages)
    ) {
      cmd.contextMessages = nextConfig.contextMessages;
    }
    if (
      input.contextScope !== undefined
      && (cmd.contextScope === undefined || cmd.contextScope === previousConfig.contextScope)
    ) {
      cmd.contextScope = nextConfig.contextScope;
      if (cmd.sessionScope === prevDefaultSessionScope) {
        cmd.sessionScope = nextDefaultSessionScope;
      }
    }
    if (
      input.messageRoute !== undefined
      && (cmd.messageRoute === undefined || cmd.messageRoute === previousConfig.messageRoute)
    ) {
      cmd.messageRoute = nextConfig.messageRoute;
    }
    if (input.replyMode !== undefined && (cmd.replyMode === undefined || cmd.replyMode === previousConfig.replyMode)) {
      cmd.replyMode = nextConfig.replyMode;
    }
    if (
      input.replyInTopic !== undefined
      && (cmd.replyInTopic === undefined || cmd.replyInTopic === previousConfig.replyInTopic)
    ) {
      cmd.replyInTopic = nextConfig.replyInTopic;
    }
    if (
      input.replyForwardMode !== undefined
      && (cmd.replyForwardMode === undefined || cmd.replyForwardMode === previousConfig.replyForwardMode)
    ) {
      cmd.replyForwardMode = nextConfig.replyForwardMode;
    }
    if (
      input.replySignature !== undefined
      && (cmd.replySignature === undefined || cmd.replySignature === previousConfig.replySignature)
    ) {
      cmd.replySignature = nextConfig.replySignature;
    }
    if (
      input.emojiReactions !== undefined
      && (cmd.emojiReactions === undefined || cmd.emojiReactions === previousConfig.emojiReactions)
    ) {
      cmd.emojiReactions = nextConfig.emojiReactions;
    }
    const prevAckEmoji = normalizeWakeAckReactionEmoji(previousConfig.ackReactionEmoji);
    const nextAckEmoji = normalizeWakeAckReactionEmoji(nextConfig.ackReactionEmoji);
    if (
      input.ackReactionEmoji !== undefined
      && (cmd.ackReactionEmoji === undefined || normalizeWakeAckReactionEmoji(cmd.ackReactionEmoji) === prevAckEmoji)
    ) {
      cmd.ackReactionEmoji = nextAckEmoji;
    }
    return cmd;
  });
}

/** 从 wakeCommands 中提取主前缀（优先第一条启用中的前缀规则）用于保持只读兼容的扁平 triggerPrefix 一致。 */
export function extractPrimaryTriggerPrefix(
  commands: readonly LarkAvatarWakeCommand[],
  fallback?: string
): string {
  const primary = commands.find(item => item.enabled && item.kind === 'prefix' && Boolean(item.token.trim()))
    ?? commands.find(item => item.kind === 'prefix' && Boolean(item.token.trim()));
  if (primary) return primary.token.trim();
  return fallback !== undefined ? fallback.trim() : '';
}

export function formatWakeCommandDisplay(command: Pick<LarkAvatarWakeCommand, 'kind' | 'token' | 'label'>): string {
  if (command.label?.trim()) return command.label.trim();
  return command.kind === 'mention' ? '@我' : command.token;
}

/**
 * 按「全局默认 → 指令画像覆盖」两层解析最终生效配置。
 * 当指令覆盖了不同于全局默认的 agentId 且未显式指定 model / reasoningEffort 时，
 * 不继承全局 Agent 的 model / reasoningEffort，避免跨 Agent 传递不兼容模型名。
 */
export function resolveEffectiveWakeConfig(
  config: LarkAvatarWakeBaseDefaults,
  command?: LarkAvatarWakeCommand,
  runtimeFallback?: { agentId?: string; workspace?: string }
): EffectiveLarkAvatarWakeConfig {
  const globalAgentId = config.agentId.trim() || runtimeFallback?.agentId?.trim() || 'codex';
  const overriddenAgentId = command?.agentId?.trim();
  const agentId = overriddenAgentId || globalAgentId;
  const agentChanged = Boolean(overriddenAgentId && overriddenAgentId !== globalAgentId);

  const model = command?.model !== undefined
    ? command.model.trim()
    : agentChanged
      ? ''
      : config.model.trim();
  const reasoningEffort = command?.reasoningEffort !== undefined
    ? command.reasoningEffort.trim()
    : agentChanged
      ? ''
      : config.reasoningEffort.trim();
  const workspace = command?.workspace !== undefined
    ? command.workspace.trim()
    : config.workspace.trim();

  return {
    ...(command
      ? {
          wakeCommandId: command.id,
          wakeCommandKind: command.kind,
          wakeCommandToken: command.token,
          wakeCommandLabel: formatWakeCommandDisplay(command),
          ...(command.reactionEmojis?.length ? { reactionEmojis: [...command.reactionEmojis] } : {}),
          ...(command.promptTemplate?.trim() ? { promptTemplate: command.promptTemplate.trim() } : {})
        }
      : {}),
    agentId,
    model,
    reasoningEffort,
    workspace,
    agentTimeoutSeconds: command?.agentTimeoutSeconds !== undefined
      ? command.agentTimeoutSeconds
      : config.agentTimeoutSeconds,
    contextMessages: command?.contextMessages !== undefined
      ? command.contextMessages
      : config.contextMessages,
    contextScope: command?.contextScope !== undefined
      ? command.contextScope
      : config.contextScope,
    messageRoute: command?.messageRoute !== undefined
      ? command.messageRoute
      : config.messageRoute,
    ...(command?.sessionScope !== undefined ? { sessionScope: command.sessionScope } : {}),
    replyMode: command?.replyMode !== undefined
      ? command.replyMode
      : config.replyMode,
    replyInTopic: command?.replyInTopic !== undefined
      ? command.replyInTopic
      : config.replyInTopic,
    replyForwardMode: command?.replyForwardMode !== undefined
      ? command.replyForwardMode
      : config.replyForwardMode,
    replySignature: command?.replySignature !== undefined
      ? command.replySignature.trim()
      : config.replySignature.trim(),
    emojiReactions: command?.emojiReactions !== undefined
      ? command.emojiReactions
      : config.emojiReactions !== false,
    ackReactionEmoji: command?.ackReactionEmoji !== undefined
      ? normalizeWakeAckReactionEmoji(command.ackReactionEmoji)
      : normalizeWakeAckReactionEmoji(config.ackReactionEmoji)
  };
}

const WAKE_WORD_CHAR_RE = /[A-Za-z0-9_-]/;
const WAKE_URL_LEFT_CHAR_RE = /[A-Za-z0-9_\\/?&#=-]/;
const WAKE_CJK_CHAR_RE = /[\u3400-\u9fff]/;
const WAKE_CLOSING_PUNCT_RE = /^[.。!！?？;；、)）\]】」』]/;
const WAKE_OPENING_PUNCT_RE = /[(\[【「『（]$/;

const WAKE_MATCH_MODE_PRIORITY: Record<LarkAvatarWakeCommandMatchMode, number> = {
  prefix: 0,
  suffix: 1,
  contains: 2
};

function hasValidWakeLeftBoundary(text: string, startIndex: number, token: string): boolean {
  if (startIndex <= 0) return true;
  const prev = text[startIndex - 1]!;
  if (WAKE_WORD_CHAR_RE.test(prev)) return false;
  if (token.startsWith('/') && WAKE_URL_LEFT_CHAR_RE.test(prev)) return false;
  if (token.startsWith('/') && (prev === ':' || prev === '.')) {
    const beforePrev = startIndex >= 2 ? text[startIndex - 2]! : '';
    if (/[A-Za-z0-9]/.test(beforePrev)) return false;
  }
  return true;
}

function hasValidWakeRightBoundary(text: string, endIndex: number, token: string): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  if (WAKE_WORD_CHAR_RE.test(next)) return false;
  if (token.startsWith('/') && next === '/') return false;
  if (token.startsWith('/') && next === '.') {
    const afterNext = endIndex + 1 < text.length ? text[endIndex + 1]! : '';
    if (/[A-Za-z0-9]/.test(afterNext)) return false;
  }
  return true;
}

function findWakeTokenMatchIndex(
  text: string,
  token: string,
  matchMode: LarkAvatarWakeCommandMatchMode
): number {
  if (matchMode === 'prefix') {
    if (!text.startsWith(token)) return -1;
    const rest = text.slice(token.length);
    if (rest && !/^\s/.test(rest) && /^[A-Za-z0-9_-]/.test(rest)) return -1;
    return 0;
  }
  if (matchMode === 'suffix') {
    if (!text.endsWith(token)) return -1;
    const startIndex = text.length - token.length;
    return hasValidWakeLeftBoundary(text, startIndex, token) ? startIndex : -1;
  }
  let fromIndex = 0;
  while (fromIndex <= text.length - token.length) {
    const found = text.indexOf(token, fromIndex);
    if (found < 0) return -1;
    if (
      hasValidWakeLeftBoundary(text, found, token)
      && hasValidWakeRightBoundary(text, found + token.length, token)
    ) {
      return found;
    }
    fromIndex = found + 1;
  }
  return -1;
}

function stripMatchedWakeToken(text: string, startIndex: number, tokenLength: number): string {
  const endIndex = startIndex + tokenLength;
  if (startIndex === 0) {
    return text.slice(endIndex).replace(/^[\s:：,，]+/, '').trim();
  }
  if (endIndex >= text.length) {
    return text.slice(0, startIndex).replace(/[\s:：,，]+$/, '').trim();
  }
  const rawBefore = text.slice(0, startIndex);
  const rawAfter = text.slice(endIndex);
  const before = rawBefore.replace(/[\s:：,，]+$/, '');
  const after = rawAfter.replace(/^[\s:：,，]+/, '');
  if (!before) return after.trim();
  if (!after) return before.trim();

  const removed = `${rawBefore.slice(before.length)}${rawAfter.slice(0, rawAfter.length - after.length)}`;
  if (/[\r\n]/.test(removed)) {
    return `${before}\n${after}`.trim();
  }
  if (WAKE_OPENING_PUNCT_RE.test(before) || WAKE_CLOSING_PUNCT_RE.test(after)) {
    return `${before}${after}`.trim();
  }
  if (!removed && WAKE_CJK_CHAR_RE.test(before[before.length - 1]!) && WAKE_CJK_CHAR_RE.test(after[0]!)) {
    return `${before}${after}`.trim();
  }
  return `${before} ${after}`.trim();
}

/**
 * 确定性多指令唤醒匹配（Issue #167 / #216）：
 * 1. 仅匹配 `enabled === true` 的指令；
 * 2. 优先级：**更长 token 优先 > 同长度按 prefix / suffix / contains > 同模式按配置顺序 > @提及**；
 *    - `prefix`（默认）：保留现有前缀与词边界判断，避免 `/ai` 吞掉 `/ai-fast` 或 `/ai2`；
 *    - `suffix`：消息以目标 token 结尾且满足前置边界（避免 URL 路径或单词结尾误触）；
 *    - `contains`：消息任意位置出现目标 token 且满足前后边界（避免 URL 路径片段、复合词或 `/ai-fast` 误触）；
 * 3. `@提及` 仅在协议确认提及当前登录用户本人（`atMe` 或 `atUserIds` 含 `selfId`）时生效。
 */
export function matchWakeCommand(
  message: Pick<LarkIncomingMessage, 'content' | 'atMe' | 'atUserIds'>,
  commands: readonly LarkAvatarWakeCommand[],
  selfId: string,
  selfName?: string
): LarkAvatarWakeCommandMatch | undefined {
  const text = message.content.trim();
  if (!text) return undefined;

  const enabledTextCommands = commands
    .map((command, index) => ({ command, index, matchMode: resolveWakeCommandMatchMode(command) }))
    .filter(({ command }) => command.enabled && command.kind === 'prefix' && Boolean(command.token.trim()))
    .sort((left, right) => (
      right.command.token.trim().length - left.command.token.trim().length
      || WAKE_MATCH_MODE_PRIORITY[left.matchMode] - WAKE_MATCH_MODE_PRIORITY[right.matchMode]
      || left.index - right.index
    ));

  for (const { command, matchMode } of enabledTextCommands) {
    const token = command.token.trim();
    const startIndex = findWakeTokenMatchIndex(text, token, matchMode);
    if (startIndex < 0) continue;
    const prompt = stripMatchedWakeToken(text, startIndex, token.length);
    return { command, prompt, matchedBy: 'prefix' };
  }

  const enabledMention = commands.find(command => command.enabled && command.kind === 'mention');
  if (!enabledMention || !text.startsWith('@')) return undefined;
  const id = selfId.trim();
  if (!message.atMe && !(id && message.atUserIds.includes(id))) return undefined;

  // 优先按本人在该会话里的显示名（含群备注）精确去掉首个 @；取不到名字时
  // 退回按空白/标点切分，避免把「@我：帮我总结」整段吞掉。
  const name = (selfName ?? '').trim();
  const mention = name ? `@${name}` : '';
  const rest = mention && text.startsWith(mention)
    ? text.slice(mention.length)
    : text.replace(/^@[^\s:：,，]+/, '');
  const prompt = rest.replace(/^[\s\u200b:：,，]+/, '').trim();
  return { command: enabledMention, prompt, matchedBy: 'mention' };
}

/**
 * 按专属触发表情匹配启用中的唤醒指令：
 * - 仅匹配 `enabled === true` 且配置了 `reactionEmojis` 的规则；
 * - 同一分身内各指令的 `reactionEmojis` 互斥，命中首个即唯一确定。
 */
export function matchWakeCommandByReactionEmoji(
  emojiType: unknown,
  commands: readonly LarkAvatarWakeCommand[]
): LarkAvatarWakeReactionMatch | undefined {
  for (const command of commands) {
    if (!command.enabled || !command.reactionEmojis?.length) continue;
    const emoji = matchesLarkReactionEmoji(emojiType, command.reactionEmojis);
    if (emoji) {
      return { command, emoji };
    }
  }
  return undefined;
}

/**
 * 渲染唤醒指令的提示词模板（支持常见占位符；若不含占位符则原样返回指令说明）。
 */
export function renderWakePromptTemplate(
  template: string,
  vars: {
    content: string;
    emoji?: string;
    command?: string;
    sender?: string;
    chat?: string;
  }
): { text: string; embeddedContent: boolean } {
  const trimmed = template.trim();
  if (!trimmed) return { text: '', embeddedContent: false };
  const embeddedContent = /\{\{\s*(?:content|message)\s*\}\}/i.test(trimmed);
  const text = trimmed.replace(/\{\{\s*(content|message|emoji|command|sender|chat)\s*\}\}/gi, (_match, rawKey: string) => {
    const key = rawKey.toLowerCase();
    if (key === 'content' || key === 'message') return vars.content;
    if (key === 'emoji') return vars.emoji ?? '';
    if (key === 'command') return vars.command ?? '';
    if (key === 'sender') return vars.sender ?? '';
    if (key === 'chat') return vars.chat ?? '';
    return '';
  });
  return { text, embeddedContent };
}

/**
 * 计算独立替身会话的 sourceId：
 * - 当 `sessionScope` 未显式设置且属于内置 `/ai` / `@self`（升级迁移默认态）时，
 *   保持与历史完全一致的哈希格式，确保现有替身会话归属不发生静默漂移；
 * - 当指令显式配置 `sessionScope`（chat / thread / message）或属于自定义唤醒指令时，
 *   将 `wakeCommandId` 纳入隔离键，保证不同命令互不污染上下文且可在同群并发执行。
 */
export function buildAvatarSessionSourceId(input: {
  chatId: string;
  threadKey: string;
  messageId: string;
  agentId: string;
  cwd: string;
  model: string;
  reasoningEffort: string;
  contextScope: LarkAvatarContextScope;
  sessionScope?: LarkAvatarWakeSessionScope;
  wakeCommandId?: string;
}): string {
  if (!input.sessionScope) {
    const scopeKey = input.contextScope === 'chat' ? `lark:${input.chatId}` : input.threadKey;
    const isCustomWakeCommand = Boolean(
      input.wakeCommandId
      && input.wakeCommandId !== BUILTIN_WAKE_COMMAND_PREFIX_AI_ID
      && input.wakeCommandId !== BUILTIN_WAKE_COMMAND_MENTION_SELF_ID
    );
    const configKey = createHash('sha256')
      .update([
        input.agentId,
        input.cwd,
        input.model,
        input.reasoningEffort,
        input.contextScope === 'anchor' ? '' : input.contextScope,
        ...(isCustomWakeCommand ? [`wake:${input.wakeCommandId}`] : [])
      ].join('\0'))
      .digest('hex')
      .slice(0, 16);
    return `${scopeKey}#${configKey}`;
  }

  const scopeKey = input.sessionScope === 'chat'
    ? `lark:${input.chatId}`
    : input.sessionScope === 'message'
      ? `lark:${input.chatId}:msg:${input.messageId}`
      : input.threadKey;
  const configKey = createHash('sha256')
    .update([
      input.agentId,
      input.cwd,
      input.model,
      input.reasoningEffort,
      `sessionScope:${input.sessionScope}`,
      `wake:${input.wakeCommandId || 'default'}`
    ].join('\0'))
    .digest('hex')
    .slice(0, 16);
  return `${scopeKey}#${configKey}`;
}

export function needsWakeCommandsMigration(rawConfig: Record<string, unknown>): boolean {
  const version = typeof rawConfig.wakeCommandsVersion === 'number' ? rawConfig.wakeCommandsVersion : 0;
  if (version >= WAKE_COMMANDS_SCHEMA_VERSION) {
    return !Array.isArray(rawConfig.wakeCommands);
  }
  return true;
}
