/**
 * Desktop auto-takeover policy for Herdr blocked states.
 *
 * Rules:
 * - Only auto-opens the right-hand Live Terminal (`Agent PTY`) on desktop viewports (>= 1024px)
 *   so mobile/tablet chats are never covered unexpectedly.
 * - Fires at most once per distinct blocked episode (`sessionId` + `blockedEventId`, or one
 *   continuous blocked stretch when metadata arrives slightly ahead of the timeline event).
 * - If the user dismisses/closes the right pane for the current blocked prompt, or switches away
 *   and returns while the same prompt is still pending, it does NOT forcibly re-pop.
 * - When the CLI unblocks, we do NOT forcibly close the terminal — we only clear the active
 *   stretch marker so a subsequent new blocked prompt in the same session can auto-open cleanly.
 */

export const DESKTOP_TAKEOVER_MIN_WIDTH = 1024;

export interface HerderAutoTakeoverState {
  /**
   * Tracks whether the session is currently in an already-handled blocked stretch:
   * - `undefined`: session is not in an active handled stretch
   * - `null`: handled via `engineMeta.blocked` before `permission_request.id` arrived
   * - `string`: handled for this specific `blockedEventId`
   */
  activeBySession: Map<string, string | null>;
  /** Set of `${sessionId}:${blockedEventId}` already auto-opened so dismissal persists across remounts. */
  handledEventKeys: Set<string>;
}

export function createHerderAutoTakeoverState(): HerderAutoTakeoverState {
  return {
    activeBySession: new Map(),
    handledEventKeys: new Set()
  };
}

/** Module-level singleton so dismissing the terminal survives switching sessions and returning. */
export const herderAutoTakeoverState = createHerderAutoTakeoverState();

export function isDesktopViewport(win?: Pick<Window, 'innerWidth' | 'matchMedia'> | null): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return false;
  if (typeof target.matchMedia === 'function') {
    return target.matchMedia(`(min-width: ${DESKTOP_TAKEOVER_MIN_WIDTH}px)`).matches;
  }
  return target.innerWidth >= DESKTOP_TAKEOVER_MIN_WIDTH;
}

export interface EvaluateHerderAutoTakeoverInput {
  sessionId: string;
  blocked: boolean;
  blockedEventId?: string;
  /** Only `'terminal'` (Tier B) auto-opens the right Live Terminal; `'semantic'` (Tier A) stays inline. */
  tier?: 'semantic' | 'terminal';
  isDesktop: boolean;
}

export type HerderAutoTakeoverDecision = 'open' | 'noop';

export function evaluateHerderAutoTakeover(
  state: HerderAutoTakeoverState,
  input: EvaluateHerderAutoTakeoverInput
): HerderAutoTakeoverDecision {
  const { sessionId, blocked, blockedEventId, tier, isDesktop } = input;
  if (!blocked) {
    state.activeBySession.delete(sessionId);
    return 'noop';
  }

  if (tier === 'semantic') {
    return 'noop';
  }

  const eventKey = blockedEventId ? `${sessionId}:${blockedEventId}` : undefined;
  if (eventKey && state.handledEventKeys.has(eventKey)) {
    state.activeBySession.set(sessionId, blockedEventId!);
    return 'noop';
  }

  const active = state.activeBySession.get(sessionId);
  if (active === null) {
    // Already auto-opened for this continuous blocked period via metadata; bind the arriving event ID without re-opening.
    if (blockedEventId && eventKey) {
      state.activeBySession.set(sessionId, blockedEventId);
      state.handledEventKeys.add(eventKey);
    }
    return 'noop';
  }

  if (typeof active === 'string') {
    // Still the same blocked prompt (or event ID temporarily unavailable during refetch).
    if (!blockedEventId || active === blockedEventId) {
      return 'noop';
    }
    // Otherwise a strictly new back-to-back blockedEventId arrived — fall through to evaluate opening.
  }

  if (!isDesktop) {
    return 'noop';
  }

  state.activeBySession.set(sessionId, blockedEventId ?? null);
  if (eventKey) {
    state.handledEventKeys.add(eventKey);
  }
  return 'open';
}
