import {
  pickVoiceProgressCue,
  type Locale
} from '@agent-dock/agent-dock-shared';

export type VoiceProgressStage = 'thinking' | 'tool';

export interface VoiceProgressReassuranceOptions {
  /** Initial quiet delay before the first spoken reassurance cue (ms, default 2500). */
  initialDelayMs?: number;
  /** Interval before optional second/third reassurance updates (ms, default 12000). */
  followUpDelayMs?: number;
  /** Maximum calm reassurance cues emitted in a single thinking/tool stretch (default 3). */
  maxCuesPerTurn?: number;
  /** Invoked when a calm spoken reassurance cue should be played. */
  onEmitCue(cue: string, stepIndex: number): void;
  /** Optional predicate; if true, defers/skips emitting audio cue while user is speaking or real prose is playing. */
  shouldSuppressAudio?: () => boolean;
}

/**
 * Pure deterministic scheduler that provides brief, natural spoken reassurance when an Agent
 * spends more than ~2.5s thinking or running tools so hands-free / driving users never wonder
 * whether the app froze or dropped their request.
 */
export class VoiceProgressReassuranceController {
  private readonly initialDelayMs: number;
  private readonly followUpDelayMs: number;
  private readonly maxCuesPerTurn: number;
  private readonly onEmitCue: (cue: string, stepIndex: number) => void;
  private readonly shouldSuppressAudio?: () => boolean;

  private active = false;
  private stage: VoiceProgressStage = 'thinking';
  private locale: Locale = 'zh-CN';
  private emittedCount = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: VoiceProgressReassuranceOptions) {
    this.initialDelayMs = options.initialDelayMs ?? 2500;
    this.followUpDelayMs = options.followUpDelayMs ?? 12000;
    this.maxCuesPerTurn = options.maxCuesPerTurn ?? 3;
    this.onEmitCue = options.onEmitCue;
    this.shouldSuppressAudio = options.shouldSuppressAudio;
  }

  start(stage: VoiceProgressStage, locale: Locale): void {
    this.stage = stage;
    this.locale = locale;
    if (this.active) return;
    this.active = true;
    this.emittedCount = 0;
    this.scheduleNext(this.initialDelayMs);
  }

  updateContext(stage: VoiceProgressStage, locale: Locale): void {
    this.stage = stage;
    this.locale = locale;
  }

  stop(): void {
    this.active = false;
    this.emittedCount = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  isActive(): boolean {
    return this.active;
  }

  private scheduleNext(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.active || this.emittedCount >= this.maxCuesPerTurn) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.active || this.emittedCount >= this.maxCuesPerTurn) return;
      if (this.shouldSuppressAudio?.()) {
        // Re-check calmly later without counting against maxCues
        this.scheduleNext(Math.min(4000, this.followUpDelayMs));
        return;
      }
      const stepIndex = this.emittedCount;
      this.emittedCount += 1;
      const cue = pickVoiceProgressCue(this.stage, stepIndex, this.locale);
      this.onEmitCue(cue, stepIndex);
      if (this.emittedCount < this.maxCuesPerTurn) {
        this.scheduleNext(this.followUpDelayMs);
      }
    }, delayMs);
  }
}
