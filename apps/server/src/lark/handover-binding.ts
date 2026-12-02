import type { ChannelMapping, ChannelMappingRepository, ConfigRepository, Session } from '@agent-dock/agent-dock-shared';
import { readLarkConfigs, type LarkTurnSyncConfigInput } from './config.js';
import type { HandoverCatLike } from './kitten-handover.js';

/** 「托管给机器人」的绑定通道前缀。 */
export const LARK_HANDOVER_CHANNEL_PREFIX = 'lark-handover:';

/** 「托管给机器人」的绑定通道：externalId 是群 chatId，sessionId 是被接管的会话。 */
export const larkHandoverChannel = (appId: string) => `${LARK_HANDOVER_CHANNEL_PREFIX}${appId}`;

/** 从 `lark-handover:<appId>` 通道名反解出 appId。 */
export function parseHandoverAppIdFromChannel(channel: string): string | undefined {
  if (!channel.startsWith(LARK_HANDOVER_CHANNEL_PREFIX)) return undefined;
  const appId = channel.slice(LARK_HANDOVER_CHANNEL_PREFIX.length).trim();
  return appId || undefined;
}

/** 原生飞书会话（普通飞书群聊 / 飞书私聊）的会话级全轮次同步覆盖策略通道：externalId 为 sessionId。 */
export const LARK_SESSION_TURN_SYNC_CHANNEL = 'lark-turn-sync';

export interface LarkHandoverExtra {
  appId?: string;
  chatId?: string;
  sessionId?: string;
  name?: string;
  /** 托管群明确归属人 open_id（ou_*），供非飞书轮次同步回群时精确 @。 */
  ownerOpenId?: string;
  /** 建群时邀请的人类成员 open_id 列表（ou_*）。 */
  memberOpenIds?: string[];
  /** 托管群级别的全轮次同步覆盖策略；缺省时继承所属机器人的 turnSync 配置。 */
  turnSync?: LarkTurnSyncConfigInput;
}

export interface LarkHandoverBinding {
  appId: string;
  chatId: string;
  name?: string;
  ownerOpenId?: string;
  memberOpenIds?: string[];
  turnSync?: LarkTurnSyncConfigInput;
  /** 原始映射记录（用于按需更新 extra，如修改群同步开关）。 */
  mapping?: ChannelMapping;
}

export type LarkSessionBindingKind = 'handover' | 'lark-group' | 'lark-p2p';

export interface ParsedLarkSourceBinding {
  appId: string;
  chatId: string;
  receiveIdType: 'chat_id' | 'open_id';
  chatType: 'group' | 'p2p';
  scope: string;
}

export interface LarkSessionBinding {
  kind: LarkSessionBindingKind;
  appId: string;
  chatId: string;
  receiveIdType: 'chat_id' | 'open_id';
  chatType: 'group' | 'p2p';
  name?: string;
  scope?: string;
  ownerOpenId?: string;
  memberOpenIds?: string[];
  turnSync?: LarkTurnSyncConfigInput;
  /** 托管群映射记录（仅 kind === 'handover' 时存在）。 */
  mapping?: ChannelMapping;
}

export function parseHandoverMappingExtra(raw?: string | null): LarkHandoverExtra {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as LarkHandoverExtra;
  } catch {
    return {};
  }
}

/**
 * 解析原生飞书会话（`source === 'lark'`）的 `sourceId`：
 * - 普通飞书群聊：`<appId>:<oc_chatId>:group[:<scope>]`
 * - 飞书私聊（标准格式）：`<appId>:<oc_chatId>:p2p`
 * - 飞书私聊（历史 2 段格式）：`<appId>:<oc_chatId>`
 * - 飞书私聊（open_id 变体）：`<appId>:<ou_openId>:p2p`
 */
export function parseLarkSessionSourceBinding(
  source: string | undefined | null,
  sourceId: string | undefined | null
): ParsedLarkSourceBinding | undefined {
  if (source !== 'lark' || !sourceId) return undefined;
  const parts = sourceId.split(':');
  const appId = parts[0]?.trim();
  const chatId = parts[1]?.trim();
  if (!appId || !chatId) return undefined;

  // 兼容早期 2 段私聊格式：<appId>:<oc_chatId>
  if (parts.length === 2) {
    if (chatId.startsWith('oc_')) {
      return { appId, chatId, receiveIdType: 'chat_id', chatType: 'p2p', scope: '' };
    }
    if (chatId.startsWith('ou_')) {
      return { appId, chatId, receiveIdType: 'open_id', chatType: 'p2p', scope: '' };
    }
    return undefined;
  }

  const chatType = parts[2]?.trim();
  const scope = parts.slice(3).join(':');
  if (chatType === 'group') {
    if (!chatId.startsWith('oc_')) return undefined;
    return { appId, chatId, receiveIdType: 'chat_id', chatType: 'group', scope };
  }
  if (chatType === 'p2p') {
    if (chatId.startsWith('oc_')) {
      return { appId, chatId, receiveIdType: 'chat_id', chatType: 'p2p', scope: '' };
    }
    if (chatId.startsWith('ou_')) {
      return { appId, chatId, receiveIdType: 'open_id', chatType: 'p2p', scope: '' };
    }
  }
  return undefined;
}

export async function readSessionTurnSyncOverride(
  mappings: ChannelMappingRepository,
  sessionId: string
): Promise<LarkTurnSyncConfigInput | undefined> {
  const mapping = await mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, sessionId).catch(() => undefined);
  if (!mapping?.extra) return undefined;
  const extra = parseHandoverMappingExtra(mapping.extra);
  return extra.turnSync && typeof extra.turnSync === 'object' ? extra.turnSync : undefined;
}

export async function saveSessionTurnSyncOverride(
  mappings: ChannelMappingRepository,
  sessionId: string,
  turnSync: LarkTurnSyncConfigInput | null
): Promise<void> {
  const existing = await mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, sessionId).catch(() => undefined);
  const extra = parseHandoverMappingExtra(existing?.extra);
  if (turnSync === null) {
    delete extra.turnSync;
  } else {
    extra.turnSync = turnSync;
  }
  await mappings.save({
    id: existing?.id ?? `${LARK_SESSION_TURN_SYNC_CHANNEL}:${sessionId}`,
    channel: LARK_SESSION_TURN_SYNC_CHANNEL,
    externalId: sessionId,
    sessionId,
    extra: JSON.stringify(extra),
    createdAt: existing?.createdAt ?? new Date().toISOString()
  });
}

function normalizeHandoverOpenIds(raw?: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids = [...new Set(
    raw
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(id => id.startsWith('ou_'))
  )];
  return ids.length ? ids : undefined;
}

function toHandoverBinding(appId: string, mapping: ChannelMapping): LarkHandoverBinding {
  const extra = parseHandoverMappingExtra(mapping.extra);
  const ownerOpenId = typeof extra.ownerOpenId === 'string' && extra.ownerOpenId.trim().startsWith('ou_')
    ? extra.ownerOpenId.trim()
    : undefined;
  const memberOpenIds = normalizeHandoverOpenIds(extra.memberOpenIds);
  return {
    appId,
    chatId: mapping.externalId,
    ...(extra.name?.trim() ? { name: extra.name.trim() } : {}),
    ...(ownerOpenId ? { ownerOpenId } : {}),
    ...(memberOpenIds ? { memberOpenIds } : {}),
    ...(extra.turnSync && typeof extra.turnSync === 'object' ? { turnSync: extra.turnSync } : {}),
    mapping
  };
}

/**
 * 按会话 ID 找它被托管到的飞书群。
 *
 * 托管会话的 `source` 不是 lark（多数是桌面端建的），群绑定只记在 channel_mappings 里，
 * 所以不能靠 sourceId 解析，必须反查映射表。一个会话最多托管到一个群（routes 侧保证）。
 *
 * 当传入 `getLineage` 且目标会话为当前在岗主小猫（如第 2 代交接接班后），
 * 若精确映射仍在同家族的上一代主会话上，会自动沿血缘 family 解析到该托管群，
 * 避免交接后出现同步与群工具断层。
 */
export function createHandoverLookup(
  configs: ConfigRepository,
  mappings: ChannelMappingRepository,
  getLineage?: () => HandoverCatLike[]
) {
  return async (sessionId: string): Promise<LarkHandoverBinding | undefined> => {
    const bots = await readLarkConfigs(configs);
    const byBot: Array<{ appId: string; items: ChannelMapping[] }> = [];
    for (const config of bots) {
      const items = await mappings.list(larkHandoverChannel(config.appId));
      const exact = items.find(item => item.sessionId === sessionId && item.externalId.startsWith('oc_'));
      if (exact) return toHandoverBinding(config.appId, exact);
      byBot.push({ appId: config.appId, items });
    }
    const cats = getLineage?.() ?? [];
    const activeCat = cats.find(item => item.sessionId === sessionId && item.state === 'active');
    if (!activeCat) return undefined;
    const familySessionIds = new Set(
      cats
        .filter(item => item.familyId === activeCat.familyId && item.state !== 'aborted')
        .map(item => item.sessionId)
    );
    for (const { appId, items } of byBot) {
      const sibling = items.find(item => familySessionIds.has(item.sessionId) && item.externalId.startsWith('oc_'));
      if (sibling) return toHandoverBinding(appId, sibling);
    }
    return undefined;
  };
}

export interface HandoverBindingLogger {
  info?(details: unknown, message?: string): void;
  warn?(details: unknown, message?: string): void;
}

export interface MigratedHandoverBinding {
  appId: string;
  chatId: string;
  name?: string;
  fromSessionId: string;
  toSessionId: string;
  previousMapping: ChannelMapping;
  nextMapping: ChannelMapping;
}

export interface PlannedTurnSyncMigration {
  fromSessionId: string;
  toSessionId: string;
  nextMapping: ChannelMapping;
  previousTargetMapping?: ChannelMapping;
}

export interface PlannedHandoverMigration {
  bindings: MigratedHandoverBinding[];
  turnSyncMigration?: PlannedTurnSyncMigration;
}

export interface InboundHandoverResolution {
  appId: string;
  chatId: string;
  sessionId: string;
  name?: string;
  migratedFromSessionId?: string;
  mapping: ChannelMapping;
}

function parseExtraObject(raw?: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return { ...(parsed as Record<string, unknown>) };
  } catch {
    return {};
  }
}

/**
 * 重写单条托管群映射的会话指向（同步更新 `sessionId` 列与 `extra.sessionId`），
 * 完整保留 `name`、`turnSync` 及任何其他既有字段。
 */
export function rewriteHandoverMappingSession(mapping: ChannelMapping, toSessionId: string): ChannelMapping {
  const extra = parseExtraObject(mapping.extra);
  const appId = parseHandoverAppIdFromChannel(mapping.channel);
  if (appId && !extra.appId) extra.appId = appId;
  if (mapping.externalId && !extra.chatId) extra.chatId = mapping.externalId;
  extra.sessionId = toSessionId;
  return {
    ...mapping,
    sessionId: toSessionId,
    extra: JSON.stringify(extra)
  };
}

/**
 * 仅针对明确属于 `assistant_lineage` 血缘且已退休（`retired`）的主会话，
 * 沿同一 `familyId` 解析出当前在岗（`active`）且代际更晚的继任主会话。
 *
 * 严格守卫：
 * - 不在 `assistant_lineage` 中的普通会话、侧边会话一律返回 `undefined`；
 * - 已解除（`released`）/ 已中止（`aborted`）或同家族已无在岗主会话（例如「让它休息」）一律返回 `undefined`；
 * - 已经在岗的主会话返回 `undefined`（无需迁移）。
 */
export function resolveLineageActiveMainSession(
  lineage: readonly HandoverCatLike[],
  sessionId: string
): { sourceCat: HandoverCatLike; activeCat: HandoverCatLike } | undefined {
  if (!sessionId || !lineage.length) return undefined;
  const sourceCat = lineage.find(item => item.sessionId === sessionId);
  if (!sourceCat || sourceCat.state !== 'retired') return undefined;
  const activeCat = lineage.find(item =>
    item.familyId === sourceCat.familyId
    && item.state === 'active'
    && item.generation > sourceCat.generation
    && item.sessionId !== sourceCat.sessionId
  );
  if (!activeCat) return undefined;
  return { sourceCat, activeCat };
}

/**
 * 列出全库所有 `lark-handover:*` 托管群映射。
 * 优先走存储层前缀扫描（不依赖机器人配置是否齐全），无前缀接口时退回按已配置机器人逐个 list。
 */
export async function listAllHandoverMappings(
  mappings: ChannelMappingRepository,
  configs?: ConfigRepository
): Promise<Array<{ appId: string; mapping: ChannelMapping }>> {
  const seen = new Set<string>();
  const results: Array<{ appId: string; mapping: ChannelMapping }> = [];
  const push = (appId: string, mapping: ChannelMapping) => {
    if (!appId || !mapping.externalId.startsWith('oc_') || seen.has(mapping.id)) return;
    seen.add(mapping.id);
    results.push({ appId, mapping });
  };
  if (typeof mappings.listByChannelPrefix === 'function') {
    const rows = await mappings.listByChannelPrefix(LARK_HANDOVER_CHANNEL_PREFIX);
    for (const row of rows) {
      const appId = parseHandoverAppIdFromChannel(row.channel);
      if (appId) push(appId, row);
    }
    return results;
  }
  const bots = await readLarkConfigs(configs);
  for (const bot of bots) {
    const rows = await mappings.list(larkHandoverChannel(bot.appId));
    for (const row of rows) push(bot.appId, row);
  }
  return results;
}

async function persistMappingsAtomically(mappings: ChannelMappingRepository, batch: readonly ChannelMapping[]): Promise<void> {
  if (!batch.length) return;
  if (typeof mappings.saveMany === 'function') {
    await mappings.saveMany([...batch]);
    return;
  }
  for (const item of batch) {
    await mappings.save(item);
  }
}

/**
 * 规划主会话交接需要迁移的飞书托管群映射与会话级 turn-sync 覆写（纯只读规划，不改库）。
 * 重复调用幂等：已经指向 `toSessionId`（且 `extra.sessionId` 一致）的条目不会重复写入。
 */
export async function planHandoverBindingMigrations(input: {
  mappings: ChannelMappingRepository;
  configs?: ConfigRepository;
  fromSessionId: string;
  toSessionId: string;
  /** 可选：同家族已退休祖先会话 ID，用于一并收口尚未自愈的跨代遗留绑定。 */
  sourceSessionIds?: readonly string[];
}): Promise<PlannedHandoverMigration> {
  if (!input.fromSessionId || !input.toSessionId || input.fromSessionId === input.toSessionId) {
    return { bindings: [] };
  }
  const sourceIds = new Set([input.fromSessionId, ...(input.sourceSessionIds ?? [])]);
  sourceIds.delete(input.toSessionId);

  const all = await listAllHandoverMappings(input.mappings, input.configs);
  const bindings: MigratedHandoverBinding[] = [];
  for (const { appId, mapping } of all) {
    if (!sourceIds.has(mapping.sessionId)) continue;
    const extra = parseHandoverMappingExtra(mapping.extra);
    const nextMapping = rewriteHandoverMappingSession(mapping, input.toSessionId);
    if (mapping.sessionId === nextMapping.sessionId && (mapping.extra ?? '') === (nextMapping.extra ?? '')) continue;
    bindings.push({
      appId,
      chatId: mapping.externalId,
      ...(extra.name?.trim() ? { name: extra.name.trim() } : {}),
      fromSessionId: mapping.sessionId,
      toSessionId: input.toSessionId,
      previousMapping: { ...mapping },
      nextMapping
    });
  }

  let turnSyncMigration: PlannedTurnSyncMigration | undefined;
  const targetTurnSync = await input.mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, input.toSessionId).catch(() => undefined);
  const targetHasOverride = Boolean(parseHandoverMappingExtra(targetTurnSync?.extra).turnSync);
  if (!targetHasOverride) {
    for (const sourceId of [input.fromSessionId, ...(input.sourceSessionIds ?? [])]) {
      if (!sourceId || sourceId === input.toSessionId) continue;
      const sourceTurnSync = await input.mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, sourceId).catch(() => undefined);
      const sourceOverride = parseHandoverMappingExtra(sourceTurnSync?.extra).turnSync;
      if (!sourceOverride || typeof sourceOverride !== 'object') continue;
      const nextExtra = { ...parseExtraObject(targetTurnSync?.extra), turnSync: sourceOverride };
      turnSyncMigration = {
        fromSessionId: sourceId,
        toSessionId: input.toSessionId,
        ...(targetTurnSync ? { previousTargetMapping: { ...targetTurnSync } } : {}),
        nextMapping: {
          id: targetTurnSync?.id ?? `${LARK_SESSION_TURN_SYNC_CHANNEL}:${input.toSessionId}`,
          channel: LARK_SESSION_TURN_SYNC_CHANNEL,
          externalId: input.toSessionId,
          sessionId: input.toSessionId,
          extra: JSON.stringify(nextExtra),
          createdAt: targetTurnSync?.createdAt ?? new Date().toISOString()
        }
      };
      break;
    }
  }

  return {
    bindings,
    ...(turnSyncMigration ? { turnSyncMigration } : {})
  };
}

/** 原子落库已规划的托管群与同步覆写迁移。 */
export async function applyHandoverBindingMigrations(
  mappings: ChannelMappingRepository,
  plan: PlannedHandoverMigration
): Promise<void> {
  const batch: ChannelMapping[] = plan.bindings.map(item => item.nextMapping);
  if (plan.turnSyncMigration) batch.push(plan.turnSyncMigration.nextMapping);
  await persistMappingsAtomically(mappings, batch);
}

/** 一步完成托管群绑定迁移（幂等、事务原子写入）。 */
export async function migrateHandoverBindingsForSession(input: {
  mappings: ChannelMappingRepository;
  configs?: ConfigRepository;
  fromSessionId: string;
  toSessionId: string;
  sourceSessionIds?: readonly string[];
}): Promise<PlannedHandoverMigration> {
  const plan = await planHandoverBindingMigrations(input);
  await applyHandoverBindingMigrations(input.mappings, plan);
  return plan;
}

/** 交接失败回滚：原子还原先前记录的 `channel_mappings` 快照与可选 `lark-turn-sync` 行。 */
export async function restoreHandoverBindings(
  mappings: ChannelMappingRepository,
  input: {
    previousMappings: readonly ChannelMapping[];
    revertTurnSync?: { toSessionId: string; previousTargetMapping?: ChannelMapping };
  }
): Promise<void> {
  const batch: ChannelMapping[] = [...input.previousMappings];
  if (input.revertTurnSync?.previousTargetMapping) {
    batch.push(input.revertTurnSync.previousTargetMapping);
  }
  await persistMappingsAtomically(mappings, batch);
  if (input.revertTurnSync && !input.revertTurnSync.previousTargetMapping) {
    if (typeof mappings.delete === 'function') {
      await mappings.delete(LARK_SESSION_TURN_SYNC_CHANNEL, input.revertTurnSync.toSessionId);
    } else {
      await saveSessionTurnSyncOverride(mappings, input.revertTurnSync.toSessionId, null);
    }
  }
}

/**
 * 启动期 / 按需存量自愈：
 * 扫描全库 `lark-handover:*` 映射，仅对明确指向 `assistant_lineage` 中已退休（`retired`）主会话、
 * 且同家族存在在岗（`active`）未归档继任主会话的托管群，原子迁移到在岗主会话；
 * 绝不触碰普通会话、普通飞书群或已解除主会话。
 */
export async function healRetiredMainHandoverBindings(input: {
  mappings: ChannelMappingRepository;
  configs?: ConfigRepository;
  lineage: readonly HandoverCatLike[];
  getSession?: (sessionId: string) => Promise<Pick<Session, 'id' | 'archivedAt'> | undefined>;
  log?: HandoverBindingLogger;
}): Promise<MigratedHandoverBinding[]> {
  if (!input.lineage.length) return [];
  const all = await listAllHandoverMappings(input.mappings, input.configs);
  if (!all.length) return [];

  // 记录当前每个活跃会话已经绑定的托管群 chatId，避免误造「一会话绑两群」。
  const chatsBySession = new Map<string, Set<string>>();
  for (const { mapping } of all) {
    const set = chatsBySession.get(mapping.sessionId) ?? new Set<string>();
    set.add(mapping.externalId);
    chatsBySession.set(mapping.sessionId, set);
  }

  const migrated: MigratedHandoverBinding[] = [];
  const batchToSave: ChannelMapping[] = [];
  const copiedTurnSyncTargets = new Set<string>();

  for (const { appId, mapping } of all) {
    const resolved = resolveLineageActiveMainSession(input.lineage, mapping.sessionId);
    if (!resolved) continue;
    const { sourceCat, activeCat } = resolved;

    if (input.getSession) {
      const targetSession = await input.getSession(activeCat.sessionId).catch(() => undefined);
      if (!targetSession || targetSession.archivedAt) continue;
    }

    const existingActiveChats = chatsBySession.get(activeCat.sessionId);
    if (existingActiveChats && ![...existingActiveChats].every(chatId => chatId === mapping.externalId)) {
      input.log?.warn?.(
        { appId, chatId: mapping.externalId, fromSessionId: sourceCat.sessionId, toSessionId: activeCat.sessionId },
        '跳过存量主会话托管群自愈：目标在岗主会话已绑定其他飞书托管群'
      );
      continue;
    }

    const extra = parseHandoverMappingExtra(mapping.extra);
    const nextMapping = rewriteHandoverMappingSession(mapping, activeCat.sessionId);
    batchToSave.push(nextMapping);
    migrated.push({
      appId,
      chatId: mapping.externalId,
      ...(extra.name?.trim() ? { name: extra.name.trim() } : {}),
      fromSessionId: sourceCat.sessionId,
      toSessionId: activeCat.sessionId,
      previousMapping: { ...mapping },
      nextMapping
    });

    const targetChats = chatsBySession.get(activeCat.sessionId) ?? new Set<string>();
    targetChats.add(mapping.externalId);
    chatsBySession.set(activeCat.sessionId, targetChats);

    // 若旧主会话另有独立的 lark-turn-sync 覆写且新主会话尚未设置，一并迁移。
    if (!copiedTurnSyncTargets.has(activeCat.sessionId)) {
      const targetSync = await input.mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, activeCat.sessionId).catch(() => undefined);
      if (!parseHandoverMappingExtra(targetSync?.extra).turnSync) {
        const sourceSync = await input.mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, sourceCat.sessionId).catch(() => undefined);
        const sourceOverride = parseHandoverMappingExtra(sourceSync?.extra).turnSync;
        if (sourceOverride && typeof sourceOverride === 'object') {
          copiedTurnSyncTargets.add(activeCat.sessionId);
          batchToSave.push({
            id: targetSync?.id ?? `${LARK_SESSION_TURN_SYNC_CHANNEL}:${activeCat.sessionId}`,
            channel: LARK_SESSION_TURN_SYNC_CHANNEL,
            externalId: activeCat.sessionId,
            sessionId: activeCat.sessionId,
            extra: JSON.stringify({ ...parseExtraObject(targetSync?.extra), turnSync: sourceOverride }),
            createdAt: targetSync?.createdAt ?? new Date().toISOString()
          });
        }
      }
    }
  }

  if (!batchToSave.length) return [];
  await persistMappingsAtomically(input.mappings, batchToSave);
  for (const item of migrated) {
    input.log?.info?.(
      { appId: item.appId, chatId: item.chatId, name: item.name, fromSessionId: item.fromSessionId, toSessionId: item.toSessionId },
      '已自动自愈退休主会话的飞书托管群绑定至当前在岗主会话'
    );
  }
  return migrated;
}

/**
 * 入站消息单群托管解析与实时自愈：
 * 根据 `(appId, chatId)` 读取 `lark-handover:<appId>` 映射；若仍指向已退休主会话且同家族存在
 * 未归档的在岗继任主会话，则立即原子落库迁移并返回继任主会话 ID；普通会话原样返回不改写。
 */
export async function resolveInboundHandoverSession(input: {
  mappings: ChannelMappingRepository;
  appId: string;
  chatId: string;
  lineage?: readonly HandoverCatLike[];
  getSession?: (sessionId: string) => Promise<Pick<Session, 'id' | 'archivedAt'> | undefined>;
  log?: HandoverBindingLogger;
}): Promise<InboundHandoverResolution | undefined> {
  if (!input.appId || !input.chatId) return undefined;
  const mapping = await input.mappings.get(larkHandoverChannel(input.appId), input.chatId);
  if (!mapping?.sessionId) return undefined;
  const extra = parseHandoverMappingExtra(mapping.extra);
  const name = extra.name?.trim() || undefined;

  const resolved = resolveLineageActiveMainSession(input.lineage ?? [], mapping.sessionId);
  if (!resolved) {
    return {
      appId: input.appId,
      chatId: input.chatId,
      sessionId: mapping.sessionId,
      ...(name ? { name } : {}),
      mapping
    };
  }

  const { sourceCat, activeCat } = resolved;
  if (input.getSession) {
    const targetSession = await input.getSession(activeCat.sessionId).catch(() => undefined);
    if (!targetSession || targetSession.archivedAt) {
      return {
        appId: input.appId,
        chatId: input.chatId,
        sessionId: mapping.sessionId,
        ...(name ? { name } : {}),
        mapping
      };
    }
  }

  // 防护：目标在岗主会话若已显式绑定了另一个不同的托管群，避免静默劫持。
  try {
    const siblings = typeof input.mappings.listByChannelPrefix === 'function'
      ? await input.mappings.listByChannelPrefix(LARK_HANDOVER_CHANNEL_PREFIX)
      : await input.mappings.list(larkHandoverChannel(input.appId));
    const conflicting = siblings.find(item =>
      item.sessionId === activeCat.sessionId
      && item.externalId.startsWith('oc_')
      && item.externalId !== input.chatId
    );
    if (conflicting) {
      input.log?.warn?.(
        { appId: input.appId, chatId: input.chatId, conflictingChatId: conflicting.externalId, fromSessionId: sourceCat.sessionId, toSessionId: activeCat.sessionId },
        '跳过入站托管群自愈：目标在岗主会话已绑定其他托管群'
      );
      return {
        appId: input.appId,
        chatId: input.chatId,
        sessionId: mapping.sessionId,
        ...(name ? { name } : {}),
        mapping
      };
    }
  } catch { /* ignore conflict scan failure */ }

  const nextMapping = rewriteHandoverMappingSession(mapping, activeCat.sessionId);
  const batch: ChannelMapping[] = [nextMapping];
  try {
    const targetSync = await input.mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, activeCat.sessionId).catch(() => undefined);
    if (!parseHandoverMappingExtra(targetSync?.extra).turnSync) {
      const sourceSync = await input.mappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, sourceCat.sessionId).catch(() => undefined);
      const sourceOverride = parseHandoverMappingExtra(sourceSync?.extra).turnSync;
      if (sourceOverride && typeof sourceOverride === 'object') {
        batch.push({
          id: targetSync?.id ?? `${LARK_SESSION_TURN_SYNC_CHANNEL}:${activeCat.sessionId}`,
          channel: LARK_SESSION_TURN_SYNC_CHANNEL,
          externalId: activeCat.sessionId,
          sessionId: activeCat.sessionId,
          extra: JSON.stringify({ ...parseExtraObject(targetSync?.extra), turnSync: sourceOverride }),
          createdAt: targetSync?.createdAt ?? new Date().toISOString()
        });
      }
    }
    await persistMappingsAtomically(input.mappings, batch);
    input.log?.info?.(
      { appId: input.appId, chatId: input.chatId, name, fromSessionId: sourceCat.sessionId, toSessionId: activeCat.sessionId },
      '入站消息触发飞书托管群自愈迁移：已从已退休主会话切换至当前在岗主会话'
    );
  } catch (error) {
    input.log?.warn?.(
      { error, appId: input.appId, chatId: input.chatId, fromSessionId: sourceCat.sessionId, toSessionId: activeCat.sessionId },
      '入站自愈持久化托管群映射失败，本轮仍路由至当前在岗主会话'
    );
  }

  return {
    appId: input.appId,
    chatId: input.chatId,
    sessionId: activeCat.sessionId,
    ...(name ? { name } : {}),
    migratedFromSessionId: sourceCat.sessionId,
    mapping: nextMapping
  };
}

/**
 * 统一解析任意会话的飞书同步绑定（覆盖所有普通会话与主会话）：
 * 1. 「托管给机器人」的会话（普通托管群 + 主小猫及其多代交接继承）；
 * 2. 直接从飞书普通群聊发起的会话（`source === 'lark'`, `chatType === 'group'`）；
 * 3. 直接从飞书私聊发起的会话（`source === 'lark'`, `chatType === 'p2p'`，兼容 `oc_` 与 `ou_`）。
 */
export function createLarkSessionBindingLookup(
  configs: ConfigRepository,
  mappings: ChannelMappingRepository,
  getSession?: (sessionId: string) => Promise<Pick<Session, 'id' | 'source' | 'sourceId' | 'title' | 'customTitle'> | undefined>,
  getLineage?: () => HandoverCatLike[]
) {
  const handoverLookup = createHandoverLookup(configs, mappings, getLineage);
  return async (
    sessionId: string,
    hint?: { sessionSource?: string; sessionSourceId?: string }
  ): Promise<LarkSessionBinding | undefined> => {
    const handover = await handoverLookup(sessionId).catch(() => undefined);
    if (handover && handover.chatId.startsWith('oc_')) {
      return {
        kind: 'handover',
        appId: handover.appId,
        chatId: handover.chatId,
        receiveIdType: 'chat_id',
        chatType: 'group',
        ...(handover.name ? { name: handover.name } : {}),
        ...(handover.ownerOpenId ? { ownerOpenId: handover.ownerOpenId } : {}),
        ...(handover.memberOpenIds ? { memberOpenIds: handover.memberOpenIds } : {}),
        ...(handover.turnSync ? { turnSync: handover.turnSync } : {}),
        ...(handover.mapping ? { mapping: handover.mapping } : {})
      };
    }

    let source = hint?.sessionSource;
    let sourceId = hint?.sessionSourceId;
    let sessionName: string | undefined;
    if (!source || !sourceId) {
      const session = await getSession?.(sessionId).catch(() => undefined);
      source = source ?? session?.source;
      sourceId = sourceId ?? session?.sourceId;
      sessionName = session?.customTitle?.trim() || session?.title?.trim() || undefined;
    }
    const parsed = parseLarkSessionSourceBinding(source, sourceId);
    if (!parsed) return undefined;
    const override = await readSessionTurnSyncOverride(mappings, sessionId);
    return {
      kind: parsed.chatType === 'p2p' ? 'lark-p2p' : 'lark-group',
      appId: parsed.appId,
      chatId: parsed.chatId,
      receiveIdType: parsed.receiveIdType,
      chatType: parsed.chatType,
      ...(sessionName ? { name: sessionName } : {}),
      ...(parsed.scope ? { scope: parsed.scope } : {}),
      ...(override ? { turnSync: override } : {})
    };
  };
}
