import type { ChannelMappingRepository } from '@agent-dock/agent-dock-shared';
import type { HandoverCatLike } from './kitten-handover.js';
import { parseLarkSessionSourceBinding } from './handover-binding.js';
import type { LarkCardService } from './service.js';
import type { LarkTurnTracker } from './turn-tracker.js';

/** 飞书卡片 Schema 2.0 统一 @提及元素 ID（单卡至多 1 个，防流式更新重复堆叠）。 */
export const LARK_CARD_MENTION_ELEMENT_ID = 'task_mention';

/** 判断卡片状态是否属于过程态（排队中 / 执行中）。 */
export function isLarkProgressCardState(state: string | undefined): boolean {
  return state === 'queued' || state === 'running';
}

/**
 * 判断一张飞书卡片是否应注入 `@用户`：
 * - 开启 `mentionOnProgressCard` 时，过程态与终态均 @；
 * - 需用户确认的卡片（如执行中遇到权限拦截确认）无论开关如何始终 @；
 * - 默认（`mentionOnProgressCard: false`）仅在非过程态（completed / failed / interrupted / steered 等终态）才 @，避免运行期间反复弹窗打扰。
 */
export function shouldMentionLarkCard(options: {
  state?: string;
  mentionOnProgressCard?: boolean;
  needsConfirmation?: boolean;
}): boolean {
  if (options.mentionOnProgressCard === true) return true;
  if (options.needsConfirmation === true) return true;
  return !isLarkProgressCardState(options.state);
}

/** 持久化会话最近一次飞书人类发起人 open_id 的 channel_mappings 通道名（externalId 为 sessionId）。 */
export const LARK_SESSION_INITIATOR_CHANNEL = 'lark-session-initiator';

const LARK_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/;
const LARK_AT_MENTION_RE = /<at\s+id=["']?ou_[A-Za-z0-9_-]+["']?\s*><\/at>/i;

const CHAT_MENTION_CACHE_TTL_MS = 60_000;
const CHAT_MENTION_CACHE_MAX = 500;
const CHAT_MENTION_LOOKUP_TIMEOUT_MS = 1_500;

const chatMentionCache = new Map<string, { openId?: string; fetchedAt: number }>();

/** 仅供测试重置群成员兜底缓存。 */
export function clearLarkMentionCacheForTest(): void {
  chatMentionCache.clear();
}

/**
 * 严格校验并规范化飞书人类用户 `open_id`：
 * - 必须以 `ou_` 开头且仅含安全标识字符；
 * - 严禁 `cli_` appId、`oc_` chatId、`om_` messageId、`all` 或空值；
 * - 若传入 `excludeOpenId`（例如机器人自身 open_id），自动剔除防误 @ 机器人。
 */
export function normalizeLarkMentionOpenId(
  value: string | null | undefined,
  options: { excludeOpenId?: string | null } = {}
): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || !LARK_OPEN_ID_RE.test(trimmed)) return undefined;
  const exclude = options.excludeOpenId?.trim();
  if (exclude && trimmed === exclude) return undefined;
  return trimmed;
}

/** 生成飞书 Card 2.0 合法 Markdown `@` 标签：`<at id=ou_xxx></at>`。 */
export function formatLarkAtTag(
  openId: string | null | undefined,
  options: { excludeOpenId?: string | null } = {}
): string | undefined {
  const normalized = normalizeLarkMentionOpenId(openId, options);
  return normalized ? `<at id=${normalized}></at>` : undefined;
}

/**
 * 构造飞书 Card 2.0 轻巧克制的顶部 `@用户` Markdown 组件（`tag: 'markdown'` 确保客户端触发真实 @ 提醒）。
 */
export function buildLarkMentionElement(
  openId: string | null | undefined,
  options: { margin?: string; elementId?: string; excludeOpenId?: string | null } = {}
): Record<string, unknown> | undefined {
  const atTag = formatLarkAtTag(openId, { excludeOpenId: options.excludeOpenId });
  if (!atTag) return undefined;
  return {
    tag: 'markdown',
    element_id: options.elementId ?? LARK_CARD_MENTION_ELEMENT_ID,
    content: atTag,
    text_size: 'notation',
    margin: options.margin ?? '0px'
  };
}

function nodeContainsMention(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(nodeContainsMention);
  if (!node || typeof node !== 'object') return false;
  const rec = node as Record<string, unknown>;
  if (rec.element_id === LARK_CARD_MENTION_ELEMENT_ID) return true;
  if (typeof rec.content === 'string' && LARK_AT_MENTION_RE.test(rec.content)) return true;
  if (rec.text && typeof rec.text === 'object') {
    const textRec = rec.text as Record<string, unknown>;
    if (typeof textRec.content === 'string' && LARK_AT_MENTION_RE.test(textRec.content)) return true;
  }
  for (const key of ['elements', 'columns'] as const) {
    if (Array.isArray(rec[key]) && nodeContainsMention(rec[key])) return true;
  }
  return false;
}

/** 判断一张飞书 Schema 2.0 卡片正文中是否已经包含合法的用户 `@` 元素。 */
export function cardHasLarkMention(card: Record<string, unknown>): boolean {
  const body = card.body as { elements?: unknown } | undefined;
  if (!body || !Array.isArray(body.elements)) return false;
  return nodeContainsMention(body.elements);
}

/**
 * 将 `<at id=ou_xxx></at>` 幂等注入任意 Schema 2.0 卡片顶部（紧随 `task_source_badge` 或 `task_action_row` 之后）：
 * - 非法/空 `openId`（如 `cli_*`、空串）时原样返回；
 * - 若卡片已包含 `task_mention` 或任意合法 `<at id=ou_...></at>`，原样返回，绝不重复堆叠多个 @。
 */
export function withLarkCardMention(
  card: Record<string, unknown>,
  mentionOpenId: string | null | undefined,
  options: { excludeOpenId?: string | null } = {}
): Record<string, unknown> {
  const openId = normalizeLarkMentionOpenId(mentionOpenId, options);
  if (!openId) return card;
  const body = card.body as { elements?: Array<Record<string, unknown>> } | undefined;
  if (!body || !Array.isArray(body.elements)) return card;
  if (cardHasLarkMention(card)) return card;

  const mentionEl = buildLarkMentionElement(openId, { margin: '0px' });
  if (!mentionEl) return card;

  const nextElements = [...body.elements];
  const firstId = nextElements[0]?.element_id;
  const insertIdx = firstId === 'task_source_badge' || firstId === 'task_action_row' ? 1 : 0;
  nextElements.splice(insertIdx, 0, mentionEl);

  return {
    ...card,
    body: {
      ...body,
      elements: nextElements
    }
  };
}

export interface PersistedLarkSessionInitiator {
  openId: string;
  appId?: string;
  chatId?: string;
  updatedAt: string;
}

function parsePersistedInitiator(raw?: string | null): PersistedLarkSessionInitiator | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedLarkSessionInitiator>;
    const openId = normalizeLarkMentionOpenId(parsed.openId);
    if (!openId) return undefined;
    return {
      openId,
      ...(typeof parsed.appId === 'string' && parsed.appId.trim() ? { appId: parsed.appId.trim() } : {}),
      ...(typeof parsed.chatId === 'string' && parsed.chatId.trim() ? { chatId: parsed.chatId.trim() } : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return undefined;
  }
}

/** 记录会话最近一次飞书人类发起人 open_id（同时写入内存追踪器与持久化 channel_mappings）。 */
export async function recordLarkSessionInitiator(input: {
  sessionId?: string | null;
  openId?: string | null;
  appId?: string;
  chatId?: string;
  botOpenId?: string | null;
  turnTracker?: Pick<LarkTurnTracker, 'recordSessionInitiator'>;
  cardMappings?: ChannelMappingRepository;
}): Promise<void> {
  const sessionId = input.sessionId?.trim();
  const openId = normalizeLarkMentionOpenId(input.openId, { excludeOpenId: input.botOpenId });
  if (!sessionId || !openId) return;
  input.turnTracker?.recordSessionInitiator(sessionId, openId);
  if (!input.cardMappings || typeof input.cardMappings.save !== 'function') return;
  const updatedAt = new Date().toISOString();
  const record: PersistedLarkSessionInitiator = {
    openId,
    ...(input.appId?.trim() ? { appId: input.appId.trim() } : {}),
    ...(input.chatId?.trim() ? { chatId: input.chatId.trim() } : {}),
    updatedAt
  };
  try {
    await input.cardMappings.save({
      id: `${LARK_SESSION_INITIATOR_CHANNEL}:${sessionId}`,
      channel: LARK_SESSION_INITIATOR_CHANNEL,
      externalId: sessionId,
      sessionId,
      extra: JSON.stringify(record),
      createdAt: updatedAt
    });
  } catch {
    // 持久化最近发起人失败不影响主消息发送流程
  }
}

/** 读取会话最近一次飞书人类发起人 open_id（支持主会话换代沿同家族血缘向前继承）。 */
export async function readLarkSessionInitiator(input: {
  sessionId?: string | null;
  botOpenId?: string | null;
  turnTracker?: Partial<Pick<LarkTurnTracker, 'getSessionInitiator' | 'recordSessionInitiator'>>;
  cardMappings?: ChannelMappingRepository;
  lineage?: readonly HandoverCatLike[];
}): Promise<string | undefined> {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) return undefined;

  const candidateIds: string[] = [sessionId];
  const cats = input.lineage ?? [];
  const currentCat = cats.find(item => item.sessionId === sessionId);
  if (currentCat) {
    const siblings = cats
      .filter(item => item.familyId === currentCat.familyId && item.sessionId !== sessionId && item.state !== 'aborted')
      .sort((a, b) => b.generation - a.generation);
    for (const sibling of siblings) {
      if (sibling.sessionId && !candidateIds.includes(sibling.sessionId)) {
        candidateIds.push(sibling.sessionId);
      }
    }
  }

  for (const sid of candidateIds) {
    const fromMem = normalizeLarkMentionOpenId(input.turnTracker?.getSessionInitiator?.(sid), { excludeOpenId: input.botOpenId });
    if (fromMem) return fromMem;
    if (input.cardMappings && typeof input.cardMappings.get === 'function') {
      let mapping: Awaited<ReturnType<ChannelMappingRepository['get']>> | undefined;
      try {
        mapping = await input.cardMappings.get(LARK_SESSION_INITIATOR_CHANNEL, sid);
      } catch {
        mapping = undefined;
      }
      const persisted = parsePersistedInitiator(mapping?.extra);
      const openId = normalizeLarkMentionOpenId(persisted?.openId, { excludeOpenId: input.botOpenId });
      if (openId) {
        if (sid === sessionId) input.turnTracker?.recordSessionInitiator?.(sessionId, openId);
        return openId;
      }
    }
  }
  return undefined;
}

function extractUserScopeOpenId(scope: string | null | undefined, excludeOpenId?: string | null): string | undefined {
  const trimmed = scope?.trim();
  if (!trimmed || !trimmed.startsWith('user:')) return undefined;
  return normalizeLarkMentionOpenId(trimmed.slice('user:'.length), { excludeOpenId });
}

function withShortTimeout<T>(promise: Promise<T> | T, timeoutMs = CHAT_MENTION_LOOKUP_TIMEOUT_MS): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    Promise.resolve(promise).catch(() => undefined),
    new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function writeChatMentionCache(key: string, openId: string | undefined): void {
  chatMentionCache.set(key, { ...(openId ? { openId } : {}), fetchedAt: Date.now() });
  if (chatMentionCache.size > CHAT_MENTION_CACHE_MAX) {
    const oldest = chatMentionCache.keys().next().value;
    if (oldest) chatMentionCache.delete(oldest);
  }
}

export interface ResolveLarkMentionInput {
  /** 飞书发起轮次/卡片操作的明确发起人 open_id（最高优先级）。 */
  explicitOpenId?: string | null;
  /** 机器人自身 open_id（用于剔除防误 @ 机器人）。 */
  botOpenId?: string | null;
  /** 可选 runtime taskId（从 turnTracker 查飞书发起轮次登记的发起人）。 */
  taskId?: string | null;
  sessionId?: string | null;
  sessionSource?: string | null;
  sessionSourceId?: string | null;
  binding?: {
    appId?: string;
    chatId?: string;
    receiveIdType?: 'chat_id' | 'open_id';
    chatType?: 'group' | 'p2p';
    scope?: string;
    ownerOpenId?: string;
    memberOpenIds?: readonly string[];
  };
  appId?: string | null;
  chatId?: string | null;
  receiveIdType?: 'chat_id' | 'open_id';
  chatType?: 'group' | 'p2p' | string;
  turnTracker?: Partial<Pick<LarkTurnTracker, 'getSessionInitiator' | 'recordSessionInitiator' | 'getTaskInitiator'>>;
  cardMappings?: ChannelMappingRepository;
  lineage?: readonly HandoverCatLike[];
  service?: Partial<Pick<LarkCardService, 'listChatMembers' | 'listChatMessages'>>;
}

/**
 * 统一解析飞书出站卡片的 `@用户` 目标 `open_id`（严格返回合法 `ou_*`，绝不回退 `@all` 或 `cli_*`）：
 * 1. 明确发起人（飞书入站消息发送人 / 卡片点击操作人 / 同任务登记发起人）；
 * 2. 明确绑定归属（私聊 `open_id` 目标、托管群 `ownerOpenId`、托管群唯一人类邀请成员、按人隔离群作用域 `user:ou_*`）；
 * 3. 会话最近一次飞书人类发起人（内存 + `channel_mappings` 持久化，支持主会话血缘继承）；
 * 4. 单人人类群兜底（`listChatMembers` 严格仅 1 名未截断人类成员时使用；多人或失败则安全省略）；
 * 5. 私聊群 ID（`p2p` + `oc_*`）下最近一条人类发送消息的 `open_id`；
 * 6. 若全部缺失，返回 `undefined` 安全省略（绝不盲目 `@all`）。
 */
export async function resolveLarkMentionOpenId(input: ResolveLarkMentionInput): Promise<string | undefined> {
  const excludeOpenId = input.botOpenId;

  // 1) 明确指定的发起人 / 任务发起人
  const explicit = normalizeLarkMentionOpenId(input.explicitOpenId, { excludeOpenId });
  if (explicit) return explicit;
  if (input.taskId?.trim()) {
    const taskInitiator = normalizeLarkMentionOpenId(
      input.turnTracker?.getTaskInitiator?.(input.taskId.trim()),
      { excludeOpenId }
    );
    if (taskInitiator) return taskInitiator;
  }

  // 2) 明确绑定 owner / 私聊 open_id / user:ou_* 作用域
  const effectiveReceiveType = input.receiveIdType ?? input.binding?.receiveIdType;
  const effectiveChatId = (input.chatId ?? input.binding?.chatId)?.trim();
  if (effectiveReceiveType === 'open_id') {
    const directUser = normalizeLarkMentionOpenId(effectiveChatId, { excludeOpenId });
    if (directUser) return directUser;
  }

  const bindingOwner = normalizeLarkMentionOpenId(input.binding?.ownerOpenId, { excludeOpenId });
  if (bindingOwner) return bindingOwner;

  if (Array.isArray(input.binding?.memberOpenIds) && input.binding.memberOpenIds.length > 0) {
    const validMembers = [...new Set(
      input.binding.memberOpenIds
        .map(id => normalizeLarkMentionOpenId(id, { excludeOpenId }))
        .filter((id): id is string => Boolean(id))
    )];
    if (validMembers.length === 1) return validMembers[0];
  }

  const bindingScopeUser = extractUserScopeOpenId(input.binding?.scope, excludeOpenId);
  if (bindingScopeUser) return bindingScopeUser;

  const parsedSource = parseLarkSessionSourceBinding(input.sessionSource, input.sessionSourceId);
  if (parsedSource) {
    if (parsedSource.receiveIdType === 'open_id') {
      const sourceOpenId = normalizeLarkMentionOpenId(parsedSource.chatId, { excludeOpenId });
      if (sourceOpenId) return sourceOpenId;
    }
    const sourceScopeUser = extractUserScopeOpenId(parsedSource.scope, excludeOpenId);
    if (sourceScopeUser) return sourceScopeUser;
  }

  // 3) 会话最近一次飞书人类发起人（含主会话多代血缘继承）
  const lastInitiator = await readLarkSessionInitiator({
    sessionId: input.sessionId,
    botOpenId: excludeOpenId,
    turnTracker: input.turnTracker,
    cardMappings: input.cardMappings,
    lineage: input.lineage
  });
  if (lastInitiator) return lastInitiator;

  // 4) 仅剩群内唯一人类成员兜底（或私聊 oc_* 最近人类消息发送人）
  const appId = (input.appId ?? input.binding?.appId ?? parsedSource?.appId ?? '').trim();
  const chatType = input.chatType ?? input.binding?.chatType ?? parsedSource?.chatType;
  if (!effectiveChatId || !effectiveChatId.startsWith('oc_') || !input.service) {
    return undefined;
  }

  const cacheKey = `${appId}:${effectiveChatId}:${chatType ?? 'unknown'}`;
  const cached = chatMentionCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CHAT_MENTION_CACHE_TTL_MS) {
    return normalizeLarkMentionOpenId(cached.openId, { excludeOpenId });
  }

  if (typeof input.service.listChatMembers === 'function') {
    const membersRes = await withShortTimeout(
      input.service.listChatMembers({ chatId: effectiveChatId, memberTypes: ['user'], pageSize: 10 })
    );
    if (membersRes) {
      if (!membersRes.hasMore && !membersRes.securityLimited && (membersRes.memberTotal === undefined || membersRes.memberTotal === 1)) {
        const humans = [...new Set(
          (membersRes.items ?? [])
            .filter(item => item.memberType === 'user')
            .map(item => normalizeLarkMentionOpenId(item.openId ?? item.memberId, { excludeOpenId }))
            .filter((id): id is string => Boolean(id))
        )];
        if (humans.length === 1) {
          writeChatMentionCache(cacheKey, humans[0]);
          return humans[0];
        }
      }
      writeChatMentionCache(cacheKey, undefined);
      return undefined;
    }
  }

  if (chatType === 'p2p' && typeof input.service.listChatMessages === 'function') {
    const msgsRes = await withShortTimeout(
      input.service.listChatMessages({ chatId: effectiveChatId, order: 'desc', pageSize: 20 })
    );
    if (msgsRes) {
      const humanMsg = (msgsRes.items ?? []).find(item =>
        !item.deleted
        && item.sender?.type === 'user'
        && Boolean(normalizeLarkMentionOpenId(item.sender?.id, { excludeOpenId }))
      );
      const found = normalizeLarkMentionOpenId(humanMsg?.sender?.id, { excludeOpenId });
      writeChatMentionCache(cacheKey, found);
      return found;
    }
  }

  return undefined;
}
