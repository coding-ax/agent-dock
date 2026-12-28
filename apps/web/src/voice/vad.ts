import {
  DEFAULT_VOICE_SILENCE_COMMIT_MS,
  MAX_VOICE_SILENCE_COMMIT_MS,
  MIN_VOICE_SILENCE_COMMIT_MS,
  type VoiceBargeInSensitivity
} from '@agent-dock/agent-dock-shared';

/**
 * Lightweight AnalyserNode RMS energy VAD helpers for real-time Barge-in & hands-free silence commit.
 */

export function computeRmsLevel(samples: ArrayLike<number>): number {
  const len = samples.length;
  if (!len) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / len);
}

export interface EnergyVadOptions {
  /** Minimum RMS threshold (0..1) considered active speech. */
  speechThreshold?: number;
  /** Multiplier applied while assistant TTS is playing to reject mild speaker echo. */
  bargeInMultiplier?: number;
  /** Consecutive milliseconds above threshold before confirming user speech (triggers Barge-in). */
  minSpeechMs?: number;
  /** Consecutive milliseconds below threshold after speech before committing utterance. */
  silenceCommitMs?: number;
  /**
   * Extra hesitation buffer (ms) added when the user has only spoken briefly (e.g. "但是……", "其实我想……")
   * so normal mid-sentence thinking pauses are not cut off prematurely.
   */
  shortPauseGraceMs?: number;
  /** Voiced speech duration (ms) below which `shortPauseGraceMs` applies. */
  shortUtteranceThresholdMs?: number;
  /** Smoothly track ambient room/road noise floor when idle so background noise doesn't jam VAD. */
  adaptiveNoiseFloor?: boolean;
}

export interface EnergyVadStepResult {
  speaking: boolean;
  /** True while user has spoken and we are inside the silence grace window before auto-commit. */
  pausing: boolean;
  /** 0..1 progress across the silence commit window while pausing. */
  silenceProgress: number;
  bargeInTriggered: boolean;
  utteranceEnded: boolean;
  utteranceSpeechMs: number;
  effectiveSilenceCommitMs: number;
}

export function resolveVadOptionsForConfig(config: {
  silenceCommitMs?: number;
  bargeInSensitivity?: VoiceBargeInSensitivity;
}): EnergyVadOptions {
  const rawSilence = config.silenceCommitMs ?? DEFAULT_VOICE_SILENCE_COMMIT_MS;
  const silenceCommitMs = Math.max(
    MIN_VOICE_SILENCE_COMMIT_MS,
    Math.min(MAX_VOICE_SILENCE_COMMIT_MS, Math.round(rawSilence))
  );
  const sensitivity = config.bargeInSensitivity ?? 'balanced';

  if (sensitivity === 'sensitive') {
    return {
      speechThreshold: 0.022,
      bargeInMultiplier: 1.12,
      minSpeechMs: 100,
      silenceCommitMs,
      shortPauseGraceMs: 700,
      shortUtteranceThresholdMs: 950,
      adaptiveNoiseFloor: true
    };
  }
  if (sensitivity === 'conservative') {
    return {
      speechThreshold: 0.042,
      bargeInMultiplier: 1.35,
      minSpeechMs: 170,
      silenceCommitMs,
      shortPauseGraceMs: 600,
      shortUtteranceThresholdMs: 950,
      adaptiveNoiseFloor: true
    };
  }
  return {
    speechThreshold: 0.030,
    bargeInMultiplier: 1.22,
    minSpeechMs: 130,
    silenceCommitMs,
    shortPauseGraceMs: 700,
    shortUtteranceThresholdMs: 950,
    adaptiveNoiseFloor: true
  };
}

/**
 * Pure deterministic state machine for microphone RMS energy detection:
 * - Natural pause protection (default 2.4s + 0.7s hesitation grace for short opening phrases)
 * - Tail continuation (resuming speech during a pause seamlessly continues the same utterance)
 * - Reliable Barge-in (calibrated for echoCancellation-attenuated microphones)
 * - Optional adaptive noise floor tracking for driving / ambient environments
 */
export class EnergyVadTracker {
  private speechThreshold: number;
  private bargeInMultiplier: number;
  private minSpeechMs: number;
  private silenceCommitMs: number;
  private shortPauseGraceMs: number;
  private shortUtteranceThresholdMs: number;
  private adaptiveNoiseFloor: boolean;

  private speechAccumMs = 0;
  private silenceAccumMs = 0;
  private utteranceSpeechMs = 0;
  private isSpeaking = false;
  private bargeInEmittedForUtterance = false;
  private noiseFloorEma = 0.006;

  constructor(options: EnergyVadOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.030;
    this.bargeInMultiplier = options.bargeInMultiplier ?? 1.25;
    this.minSpeechMs = options.minSpeechMs ?? 130;
    this.silenceCommitMs = options.silenceCommitMs ?? DEFAULT_VOICE_SILENCE_COMMIT_MS;
    // Preserve exact deterministic silenceCommitMs when a caller explicitly specifies it without shortPauseGraceMs
    this.shortPauseGraceMs = options.shortPauseGraceMs ?? (options.silenceCommitMs === undefined ? 700 : 0);
    this.shortUtteranceThresholdMs = options.shortUtteranceThresholdMs ?? 950;
    this.adaptiveNoiseFloor = options.adaptiveNoiseFloor ?? false;
  }

  updateOptions(options: Partial<EnergyVadOptions>): void {
    if (options.speechThreshold !== undefined) this.speechThreshold = options.speechThreshold;
    if (options.bargeInMultiplier !== undefined) this.bargeInMultiplier = options.bargeInMultiplier;
    if (options.minSpeechMs !== undefined) this.minSpeechMs = options.minSpeechMs;
    if (options.silenceCommitMs !== undefined) this.silenceCommitMs = options.silenceCommitMs;
    if (options.shortPauseGraceMs !== undefined) this.shortPauseGraceMs = options.shortPauseGraceMs;
    if (options.shortUtteranceThresholdMs !== undefined) this.shortUtteranceThresholdMs = options.shortUtteranceThresholdMs;
    if (options.adaptiveNoiseFloor !== undefined) this.adaptiveNoiseFloor = options.adaptiveNoiseFloor;
  }

  private getEffectiveSilenceCommitMs(): number {
    if (this.shortPauseGraceMs > 0 && this.utteranceSpeechMs > 0 && this.utteranceSpeechMs < this.shortUtteranceThresholdMs) {
      return Math.min(MAX_VOICE_SILENCE_COMMIT_MS + 1000, this.silenceCommitMs + this.shortPauseGraceMs);
    }
    return this.silenceCommitMs;
  }

  step(rms: number, deltaMs: number, isAssistantSpeaking: boolean): EnergyVadStepResult {
    const dt = Math.max(0, deltaMs);
    let bargeInTriggered = false;
    let utteranceEnded = false;

    const baseThreshold = this.adaptiveNoiseFloor
      ? Math.min(this.speechThreshold * 1.9, Math.max(this.speechThreshold, this.noiseFloorEma * 2.2))
      : this.speechThreshold;

    // Slightly lower continuation threshold while already speaking so trailing soft syllables aren't dropped
    const activeThreshold = isAssistantSpeaking
      ? baseThreshold * this.bargeInMultiplier
      : this.isSpeaking
        ? baseThreshold * 0.85
        : baseThreshold;

    if (rms >= activeThreshold) {
      this.silenceAccumMs = 0;
      this.speechAccumMs += dt;
      if (this.isSpeaking) {
        this.utteranceSpeechMs += dt;
      } else if (this.speechAccumMs >= this.minSpeechMs) {
        this.isSpeaking = true;
        this.utteranceSpeechMs = this.speechAccumMs;
        if (isAssistantSpeaking && !this.bargeInEmittedForUtterance) {
          this.bargeInEmittedForUtterance = true;
          bargeInTriggered = true;
        }
      }
    } else {
      if (!this.isSpeaking) {
        this.speechAccumMs = Math.max(0, this.speechAccumMs - dt * 1.15);
        if (this.adaptiveNoiseFloor && !isAssistantSpeaking) {
          const alpha = Math.min(0.12, dt / 1500);
          const clampedSample = Math.max(0.002, Math.min(0.03, rms));
          this.noiseFloorEma = this.noiseFloorEma * (1 - alpha) + clampedSample * alpha;
        }
      } else {
        this.silenceAccumMs += dt;
        const targetSilenceMs = this.getEffectiveSilenceCommitMs();
        if (this.silenceAccumMs >= targetSilenceMs) {
          this.isSpeaking = false;
          this.speechAccumMs = 0;
          this.silenceAccumMs = 0;
          const committedSpeechMs = this.utteranceSpeechMs;
          this.utteranceSpeechMs = 0;
          this.bargeInEmittedForUtterance = false;
          utteranceEnded = true;
          return {
            speaking: false,
            pausing: false,
            silenceProgress: 1,
            bargeInTriggered,
            utteranceEnded,
            utteranceSpeechMs: committedSpeechMs,
            effectiveSilenceCommitMs: targetSilenceMs
          };
        }
      }
    }

    const targetSilenceMs = this.getEffectiveSilenceCommitMs();
    const pausing = this.isSpeaking && this.silenceAccumMs > 260;
    const silenceProgress = this.isSpeaking && targetSilenceMs > 0
      ? Math.max(0, Math.min(1, this.silenceAccumMs / targetSilenceMs))
      : 0;

    return {
      speaking: this.isSpeaking,
      pausing,
      silenceProgress,
      bargeInTriggered,
      utteranceEnded,
      utteranceSpeechMs: this.utteranceSpeechMs,
      effectiveSilenceCommitMs: targetSilenceMs
    };
  }

  /**
   * Manually commit any captured utterance (e.g. clicking "Send now") without tearing down noise floor.
   */
  commitPendingUtterance(): boolean {
    const hadSpeech = this.isSpeaking || this.utteranceSpeechMs > 0 || this.speechAccumMs >= this.minSpeechMs * 0.5;
    this.speechAccumMs = 0;
    this.silenceAccumMs = 0;
    this.utteranceSpeechMs = 0;
    this.isSpeaking = false;
    this.bargeInEmittedForUtterance = false;
    return hadSpeech;
  }

  reset(): void {
    this.speechAccumMs = 0;
    this.silenceAccumMs = 0;
    this.utteranceSpeechMs = 0;
    this.isSpeaking = false;
    this.bargeInEmittedForUtterance = false;
    this.noiseFloorEma = 0.006;
  }
}
