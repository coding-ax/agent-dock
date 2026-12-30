export interface LarkAvatarReplySource {
  accountRef: string;
  chatId: string;
  chatType: string;
  messageId: string;
  threadKey: string;
  wakeCommandId?: string;
  forwardMode: 'all' | 'final_only' | 'none';
  replyTarget: { rootId?: string; quote?: boolean; threadChat?: boolean };
}

export interface LarkAvatarReplyContext {
  channel: 'lark-avatar';
  /** Null preserves the channel (and blocks bot fallback) for an invalid source. */
  source: LarkAvatarReplySource | null;
}

export type LarkAvatarTurnDelivery =
  | { kind: 'request' | 'review' | 'local'; context: LarkAvatarReplyContext }
  | { kind: 'invalid' };

export interface RuntimeDispatchOptions {
  avatarDelivery?: LarkAvatarTurnDelivery;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonempty = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());

export function parseLarkAvatarReplyContext(value: unknown): LarkAvatarReplyContext | undefined {
  const context = record(value);
  if (context?.channel !== 'lark-avatar') return undefined;
  const missing: LarkAvatarReplyContext = { channel: 'lark-avatar', source: null };
  const source = record(context.source);
  if (!source) return missing;
  const { accountRef, chatId, chatType, messageId, threadKey, wakeCommandId, forwardMode } = source;
  const target = record(source.replyTarget);
  if (!nonempty(accountRef) || !nonempty(chatId) || (chatType !== undefined && typeof chatType !== 'string') || !nonempty(messageId)
    || !nonempty(threadKey) || (wakeCommandId !== undefined && !nonempty(wakeCommandId))
    || (forwardMode !== 'all' && forwardMode !== 'final_only' && forwardMode !== 'none') || !target) return missing;
  const normalizedChatType = typeof chatType === 'string' && chatType.trim() ? chatType.trim() : 'unknown';
  const { rootId, quote, threadChat } = target;
  if ((rootId !== undefined && !nonempty(rootId)) || (quote !== undefined && typeof quote !== 'boolean')
    || (threadChat !== undefined && typeof threadChat !== 'boolean') || ((quote || threadChat) && !rootId)) return missing;
  return {
    channel: 'lark-avatar',
    source: {
      accountRef, chatId, chatType: normalizedChatType, messageId, threadKey, forwardMode,
      ...(wakeCommandId !== undefined ? { wakeCommandId } : {}),
      replyTarget: { ...(rootId ? { rootId } : {}), ...(quote ? { quote } : {}), ...(threadChat ? { threadChat } : {}) }
    }
  };
}

/** Non-null but unreadable metadata must not be interpreted as an ordinary bot-bound turn. */
export function decodeLarkAvatarTurnDelivery(raw: string): LarkAvatarTurnDelivery {
  try {
    const value = record(JSON.parse(raw));
    if (value && (value.kind === 'request' || value.kind === 'review' || value.kind === 'local')) {
      const context = parseLarkAvatarReplyContext(value.context);
      if (context) return { kind: value.kind, context };
    }
  } catch { /* Invalid metadata is a delivery failure, never a bot fallback. */ }
  return { kind: 'invalid' };
}
