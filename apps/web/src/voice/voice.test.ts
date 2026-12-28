import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PUBLIC_VOICE_CONFIG } from '@agent-dock/agent-dock-shared';
import type { Session } from '../api';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { AntdScope } from '../AntdScope';
import { TooltipProvider } from '../HoverTooltip';
import { TimelineTurn } from '../SendTimeHint';
import { searchSettingsItems } from '../settings/settings-registry';
import { VoicePlaybackController, type AudioPlayerLike } from './playback-controller';
import { VoiceProgressReassuranceController } from './progress-reassurance';
import { computeRmsLevel, EnergyVadTracker, resolveVadOptionsForConfig } from './vad';
import { encodeMonoPcm16WavBytes } from './wav-encode';
import { VoiceSettingsPanel } from './VoiceSettingsPanel';
import { LiveVoicePanel } from './LiveVoicePanel';

const CJK_RE = /[\u4e00-\u9fff]/;

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

class FakeAudioPlayer implements AudioPlayerLike {
  src = '';
  currentTime = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  paused = false;
  playCalled = false;

  async play(): Promise<void> {
    this.playCalled = true;
  }

  pause(): void {
    this.paused = true;
  }

  finish(): void {
    this.onended?.();
  }
}

describe('VoicePlaybackController (prefetch, cache & millisecond Barge-in)', () => {
  it('prefetches the next sentence while playing the current one and caches short sentences', async () => {
    const players: FakeAudioPlayer[] = [];
    const fetchedTexts: string[] = [];

    const controller = new VoicePlaybackController({
      fetchAudio: async ({ text }) => {
        fetchedTexts.push(text);
        return new Blob([`audio:${text}`], { type: 'audio/mpeg' });
      },
      createAudio: () => {
        const p = new FakeAudioPlayer();
        players.push(p);
        return p;
      },
      createObjectUrl: () => `blob:test-${players.length}`,
      revokeObjectUrl: () => undefined
    });

    controller.enqueue(['第一句。', '第二句。'], { locale: 'zh-CN', messageId: 'msg_1' });

    // Wait microtasks so first fetch resolves & second prefetches
    await vi.waitFor(() => {
      expect(controller.getSnapshot().status).toBe('speaking');
    });

    expect(controller.getSnapshot().activeSentence).toBe('第一句。');
    // Second sentence was already prefetched while first is playing!
    expect(fetchedTexts).toEqual(['第一句。', '第二句。']);

    // Finish first audio -> plays second
    players[0]!.finish();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().activeSentence).toBe('第二句。');
    });
    players[1]!.finish();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().status).toBe('idle');
    });

    // Replaying first sentence hits LRU cache (no extra fetch!)
    controller.enqueue(['第一句。'], { locale: 'zh-CN', messageId: 'msg_1' });
    await vi.waitFor(() => {
      expect(controller.getSnapshot().status).toBe('speaking');
    });
    expect(fetchedTexts).toEqual(['第一句。', '第二句。']);
    controller.dispose();
  });

  it('aborts active and prefetched TTS requests immediately on Barge-in interrupt()', async () => {
    const signals: AbortSignal[] = [];
    const players: FakeAudioPlayer[] = [];
    let revokedCount = 0;

    const controller = new VoicePlaybackController({
      fetchAudio: ({ text, signal }) => {
        signals.push(signal);
        if (text === '第一句。') {
          return Promise.resolve(new Blob(['a1'], { type: 'audio/mpeg' }));
        }
        // Keep second prefetched request pending until aborted
        return new Promise<Blob>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      },
      createAudio: () => {
        const p = new FakeAudioPlayer();
        players.push(p);
        return p;
      },
      createObjectUrl: () => 'blob:barge-in',
      revokeObjectUrl: () => { revokedCount += 1; }
    });

    controller.enqueue(['第一句。', '第二句待预取。', '第三句排队。'], { locale: 'zh-CN', messageId: 'msg_2' });
    await vi.waitFor(() => {
      expect(controller.getSnapshot().status).toBe('speaking');
    });
    expect(signals).toHaveLength(2);
    expect(signals[1]!.aborted).toBe(false);

    // Millisecond Barge-in!
    controller.interrupt();

    expect(controller.getSnapshot().status).toBe('idle');
    expect(controller.getSnapshot().queueLength).toBe(0);
    expect(players[0]!.paused).toBe(true);
    expect(revokedCount).toBe(1);
    expect(signals[1]!.aborted).toBe(true);
    controller.dispose();
  });
});

describe('EnergyVadTracker & RMS computation', () => {
  it('triggers Barge-in only after sustained speech energy and emits utteranceEnded on silence', () => {
    expect(computeRmsLevel([0, 0, 0, 0])).toBe(0);
    expect(computeRmsLevel([0.5, -0.5, 0.5, -0.5])).toBeCloseTo(0.5, 5);

    const vad = new EnergyVadTracker({ speechThreshold: 0.05, minSpeechMs: 180, silenceCommitMs: 1000 });
    // Brief noise spike does not trigger Barge-in
    expect(vad.step(0.1, 60, true).bargeInTriggered).toBe(false);
    // Low echo below elevated threshold (0.05 * 1.45 = 0.0725) decays rather than triggering
    expect(vad.step(0.06, 100, true).bargeInTriggered).toBe(false);
    // Real user speech sustained >= 180ms triggers Barge-in
    expect(vad.step(0.12, 100, true).bargeInTriggered).toBe(false);
    expect(vad.step(0.12, 100, true).bargeInTriggered).toBe(true);

    // After silence >= 1000ms, commits utterance
    expect(vad.step(0.01, 600, false).utteranceEnded).toBe(false);
    expect(vad.step(0.01, 500, false).utteranceEnded).toBe(true);
  });

  it('protects natural mid-sentence thinking pauses with >=2.4s default window, hesitation grace, and tail continuation', () => {
    const vad = new EnergyVadTracker();
    // Brief opening phrase like "但是……" (~260ms of speech)
    expect(vad.step(0.06, 130, false).speaking).toBe(true);
    expect(vad.step(0.06, 130, false).speaking).toBe(true);

    // 1.8s thinking pause must NOT cut the user off (previously 1.25s truncated here!)
    const midPause = vad.step(0.005, 1800, false);
    expect(midPause.utteranceEnded).toBe(false);
    expect(midPause.speaking).toBe(true);
    expect(midPause.pausing).toBe(true);
    expect(midPause.silenceProgress).toBeGreaterThan(0);
    expect(midPause.silenceProgress).toBeLessThan(1);

    // Resuming speech extends the same utterance seamlessly (tail continuation)
    const resumed = vad.step(0.06, 400, false);
    expect(resumed.speaking).toBe(true);
    expect(resumed.pausing).toBe(false);
    expect(resumed.silenceProgress).toBe(0);

    // Even after 2.4s of silence on a short (<950ms) utterance, hesitation grace (+700ms) keeps listening
    expect(vad.step(0.005, 2500, false).utteranceEnded).toBe(false);
    // Commits cleanly once full silence + hesitation grace (3.1s) elapses
    expect(vad.step(0.005, 700, false).utteranceEnded).toBe(true);
  });

  it('supports manual commitPendingUtterance and calibrated barge-in sensitivity profiles', () => {
    const sensitive = resolveVadOptionsForConfig({ silenceCommitMs: 2400, bargeInSensitivity: 'sensitive' });
    const balanced = resolveVadOptionsForConfig({ silenceCommitMs: 2400, bargeInSensitivity: 'balanced' });
    const conservative = resolveVadOptionsForConfig({ silenceCommitMs: 2400, bargeInSensitivity: 'conservative' });
    expect(sensitive.speechThreshold!).toBeLessThan(balanced.speechThreshold!);
    expect(balanced.speechThreshold!).toBeLessThan(conservative.speechThreshold!);

    // Normal speaking volume (rms = 0.045) cleanly interrupts TTS on balanced profile
    const vad = new EnergyVadTracker(balanced);
    expect(vad.step(0.045, 80, true).bargeInTriggered).toBe(false);
    expect(vad.step(0.045, 70, true).bargeInTriggered).toBe(true);
    expect(vad.commitPendingUtterance()).toBe(true);
    expect(vad.commitPendingUtterance()).toBe(false);
  });
});

describe('VoiceProgressReassuranceController & browser WAV encoder', () => {
  it('emits calm reassurance cues only when thinking/tool exceeds 2.5s and suppresses while user speaks', () => {
    vi.useFakeTimers();
    try {
      const emitted: string[] = [];
      let userSpeaking = false;
      const ctrl = new VoiceProgressReassuranceController({
        initialDelayMs: 2500,
        followUpDelayMs: 12000,
        maxCuesPerTurn: 2,
        shouldSuppressAudio: () => userSpeaking,
        onEmitCue: cue => emitted.push(cue)
      });

      // Fast response (<2.5s) never emits filler
      ctrl.start('tool', 'zh-CN');
      vi.advanceTimersByTime(2000);
      ctrl.stop();
      expect(emitted).toEqual([]);

      // Slow tool run emits initial cue at 2.5s and calm follow-up at 14.5s, capped at 2
      ctrl.start('tool', 'zh-CN');
      vi.advanceTimersByTime(2500);
      expect(emitted).toEqual(['好，我查一下。']);

      userSpeaking = true;
      vi.advanceTimersByTime(12000);
      // Suppressed while user is speaking
      expect(emitted).toHaveLength(1);

      userSpeaking = false;
      vi.advanceTimersByTime(4000);
      expect(emitted).toEqual(['好，我查一下。', '正在处理中，马上就好。']);

      // Capped at maxCuesPerTurn
      vi.advanceTimersByTime(30000);
      expect(emitted).toHaveLength(2);
      ctrl.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('encodes valid 16kHz mono PCM16 WAV headers for built-in local STT', () => {
    const bytes = encodeMonoPcm16WavBytes(new Float32Array([0, 0.5, -0.5, 1]), 16000);
    expect(bytes.byteLength).toBe(44 + 8);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE');
  });
});

describe('Voice Settings & LiveVoicePanel bilingual rendering (zero CJK leak in en-US)', () => {
  const sampleSession: Session = {
    id: 'ses_demo',
    agentId: 'claude',
    state: 'thinking',
    cwd: '/tmp/demo',
    title: 'Demo Session',
    runId: 'run_1',
    createdAt: '2026-12-19T00:00:00Z',
    updatedAt: '2026-12-19T00:00:00Z'
  };

  it('finds Voice settings in bilingual Settings Center search', () => {
    const zhHits = searchSettingsItems('本地模型', { locale: 'en-US' });
    expect(zhHits.some(item => item.id === 'voice')).toBe(true);
    expect(CJK_RE.test(zhHits[0]!.title)).toBe(false);

    const enHits = searchSettingsItems('voice', { locale: 'zh-CN' });
    expect(enHits.some(item => item.id === 'voice')).toBe(true);
  });

  it('renders VoiceSettingsPanel cleanly in en-US with zero CJK characters', () => {
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(AntdScope, null, createElement(TooltipProvider, null, createElement(VoiceSettingsPanel, { flat: true })))
        )
      )
    );
    expect(html).toContain('data-testid="voice-settings-panel"');
    expect(html).toContain('Test Voice');
    expect(html).toContain('Built-in Local');
    expect(html).toContain('OpenAI-Compatible');
    expect(html).not.toContain('Volcengine');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('renders LiveVoicePanel in Direct & Discuss->Handoff modes with Thinking-muted badge and zero CJK in en-US', () => {
    const qc = new QueryClient();
    const renderPanel = (
      locale: 'zh-CN' | 'en-US',
      mode: 'direct' | 'discuss',
      progressFeedback = false
    ) => renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale },
          createElement(
            AntdScope,
            null,
            createElement(
              TooltipProvider,
              null,
              createElement(LiveVoicePanel, {
              open: true,
              session: sampleSession,
              sessions: [sampleSession],
              voiceConfig: { ...DEFAULT_PUBLIC_VOICE_CONFIG, enabled: true, ttsConfigured: true, progressFeedback },
              mode,
              onModeChange: () => undefined,
              sessionBusy: true,
              thinkingOrToolActive: true,
              discussionTurns: [
                { role: 'user', text: 'Build a voice mode that only speaks final prose' },
                { role: 'assistant', text: 'Got it, we will mute Thinking and support instant barge-in.' }
              ],
              onSendVoiceMessage: () => undefined,
              onHandoffBrief: () => undefined,
              onInterruptAgent: () => undefined,
              onOpenVoiceSettings: () => undefined,
              onClose: () => undefined
            }))
          )
        )
      )
    );

    const enDiscuss = renderPanel('en-US', 'discuss', false);
    expect(enDiscuss).toContain('Thinking (muted)');
    expect(enDiscuss).toContain('Hand off to Delivery Agent');
    expect(enDiscuss).toContain('voice-discuss-brief-card');
    expect(CJK_RE.test(enDiscuss)).toBe(false);

    const enProgress = renderPanel('en-US', 'direct', true);
    expect(enProgress).toContain('Thinking…');
    expect(CJK_RE.test(enProgress)).toBe(false);

    const zhDirect = renderPanel('zh-CN', 'direct', false);
    expect(zhDirect).toContain('data-mode="direct"');
    expect(zhDirect).toContain('思考中（已静音 Thinking）');
    expect(zhDirect).toContain('先聊需求');
    expect(zhDirect).not.toContain('voice-discuss-brief-card');

    const zhProgress = renderPanel('zh-CN', 'direct', true);
    expect(zhProgress).toContain('正在思考中…');
    expect(zhProgress).toContain('通话');

    // In-place 1-click local model download button & live progress bar when models are missing / downloading
    const renderLocalDownloadState = (
      locale: 'zh-CN' | 'en-US',
      downloading: boolean
    ) => renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale },
          createElement(
            AntdScope,
            null,
            createElement(
              TooltipProvider,
              null,
              createElement(LiveVoicePanel, {
                open: true,
                session: sampleSession,
                sessions: [sampleSession],
                voiceConfig: {
                  ...DEFAULT_PUBLIC_VOICE_CONFIG,
                  enabled: false,
                  ttsProvider: 'local',
                  ttsConfigured: false,
                  sttConfigured: false
                },
                localModels: {
                  modelsDir: '/tmp/voice-models',
                  runtime: { ready: false, installing: false, packageName: 'sherpa-onnx-node' },
                  models: [
                    {
                      id: 'sensevoice-small-int8',
                      kind: 'stt',
                      nameZh: 'SenseVoice Small',
                      nameEn: 'SenseVoice Small',
                      descriptionZh: 'STT',
                      descriptionEn: 'STT',
                      languages: ['zh', 'en'],
                      approxBytes: 228 * 1024 * 1024,
                      recommended: true,
                      status: downloading ? 'downloading' : 'not_installed',
                      phase: downloading ? 'downloading' : 'idle',
                      downloadedBytes: downloading ? 95 * 1024 * 1024 : 0,
                      totalBytes: 228 * 1024 * 1024,
                      percent: downloading ? 42 : 0,
                      speedBytesPerSec: downloading ? 8.4 * 1024 * 1024 : 0,
                      installedBytes: 0
                    }
                  ],
                  totalInstalledBytes: 0,
                  allRecommendedReady: false
                },
                mode: 'direct',
                onModeChange: () => undefined,
                sessionBusy: false,
                thinkingOrToolActive: false,
                discussionTurns: [],
                onSendVoiceMessage: () => undefined,
                onHandoffBrief: () => undefined,
                onInterruptAgent: () => undefined,
                onOpenVoiceSettings: () => undefined,
                onClose: () => undefined
              })
            )
          )
        )
      )
    );

    const zhDownloadBtn = renderLocalDownloadState('zh-CN', false);
    expect(zhDownloadBtn).toContain('data-testid="live-voice-download-models-btn"');
    expect(zhDownloadBtn).toContain('一键下载模型');

    const zhDownloading = renderLocalDownloadState('zh-CN', true);
    expect(zhDownloading).toContain('data-testid="live-voice-download-progress"');
    expect(zhDownloading).toContain('data-testid="live-voice-cancel-download"');
    expect(zhDownloading).toContain('42%');
    expect(zhDownloading).toContain('8.4 MB/s');

    const enDownloadBtn = renderLocalDownloadState('en-US', false);
    expect(enDownloadBtn).toContain('data-testid="live-voice-download-models-btn"');
    expect(enDownloadBtn).toContain('Download models');
    expect(CJK_RE.test(enDownloadBtn)).toBe(false);
  });

  it('guards continuous hands-free hook source: never tears down mic on turn commit and exposes commitNow()', () => {
    const hookSrc = readFileSync(new URL('./useVoiceInput.ts', import.meta.url), 'utf8');
    expect(hookSrc).toContain('startRecorderSegment(streamRef.current)');
    expect(hookSrc).toContain('commitNow');
    expect(hookSrc).toContain('callActiveRef.current && handsFreeRef.current');
    expect(hookSrc).toContain('convertBlobToWav16k');

    const settingsSrc = readFileSync(new URL('./VoiceSettingsPanel.tsx', import.meta.url), 'utf8');
    expect(settingsSrc).toContain('RequiredMark');
    expect(settingsSrc).toContain('InlineFieldError');
    expect(settingsSrc).toContain('focusInvalidField');
    expect(settingsSrc).toContain('voice-local-models-section');
    expect(settingsSrc).toContain('voice-check-button');
  });

  it('enforces low-intrusion hover-reveal CSS for turn speak action without occupying extra layout rows', () => {
    const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
    expect(css).toContain('.ui-voice-turn-action');
    expect(css).toContain('.ui-send-time-row:hover .ui-voice-turn-action');
    expect(css).toContain('.ui-send-time-row:focus-within .ui-voice-turn-action');
    expect(css).toContain('.ui-voice-turn-action[data-speaking="true"]');

    const ts = new Date(2026, 10, 12, 21, 50).toISOString();
    const htmlWithVoice = renderToStaticMarkup(createElement(TimelineTurn, {
      turnId: 'turn-voice',
      time: { timestamp: ts, kind: '完成' },
      voiceAction: createElement('button', {
        type: 'button',
        'data-testid': 'message-speak-button',
        'data-speaking': 'false',
        className: 'ui-voice-turn-action'
      }, 'Speak'),
      children: createElement('p', null, 'Done')
    }));
    expect(htmlWithVoice).toContain('ui-send-time-row');
    expect(htmlWithVoice).toContain('ui-voice-turn-action');
    expect(htmlWithVoice).toContain('data-testid="message-speak-button"');
  });
});
