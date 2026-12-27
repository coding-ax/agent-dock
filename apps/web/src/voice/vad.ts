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
  /** Consecutive milliseconds above threshold before confirming user speech (triggers Barge-in). */
  minSpeechMs?: number;
  /** Consecutive milliseconds below threshold after speech before committing utterance. */
  silenceCommitMs?: number;
}

export interface EnergyVadStepResult {
  speaking: boolean;
  bargeInTriggered: boolean;
  utteranceEnded: boolean;
}

/**
 * Pure deterministic state machine for microphone RMS energy detection.
 */
export class EnergyVadTracker {
  private readonly speechThreshold: number;
  private readonly minSpeechMs: number;
  private readonly silenceCommitMs: number;

  private speechAccumMs = 0;
  private silenceAccumMs = 0;
  private isSpeaking = false;
  private bargeInEmittedForUtterance = false;

  constructor(options: EnergyVadOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.045;
    this.minSpeechMs = options.minSpeechMs ?? 180;
    this.silenceCommitMs = options.silenceCommitMs ?? 1250;
  }

  step(rms: number, deltaMs: number, isAssistantSpeaking: boolean): EnergyVadStepResult {
    const dt = Math.max(0, deltaMs);
    let bargeInTriggered = false;
    let utteranceEnded = false;

    // Require slightly higher threshold while TTS speaker is active to reduce echo false-triggers
    const effectiveThreshold = isAssistantSpeaking ? this.speechThreshold * 1.45 : this.speechThreshold;

    if (rms >= effectiveThreshold) {
      this.silenceAccumMs = 0;
      this.speechAccumMs += dt;
      if (!this.isSpeaking && this.speechAccumMs >= this.minSpeechMs) {
        this.isSpeaking = true;
        if (isAssistantSpeaking && !this.bargeInEmittedForUtterance) {
          this.bargeInEmittedForUtterance = true;
          bargeInTriggered = true;
        }
      }
    } else {
      if (!this.isSpeaking) {
        this.speechAccumMs = Math.max(0, this.speechAccumMs - dt);
      } else {
        this.silenceAccumMs += dt;
        if (this.silenceAccumMs >= this.silenceCommitMs) {
          this.isSpeaking = false;
          this.speechAccumMs = 0;
          this.silenceAccumMs = 0;
          this.bargeInEmittedForUtterance = false;
          utteranceEnded = true;
        }
      }
    }

    return {
      speaking: this.isSpeaking,
      bargeInTriggered,
      utteranceEnded
    };
  }

  reset(): void {
    this.speechAccumMs = 0;
    this.silenceAccumMs = 0;
    this.isSpeaking = false;
    this.bargeInEmittedForUtterance = false;
  }
}
