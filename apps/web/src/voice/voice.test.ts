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
import { computeRmsLevel, EnergyVadTracker } from './vad';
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
    const zhHits = searchSettingsItems('火山引擎', { locale: 'en-US' });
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
    expect(html).toContain('Volcengine Doubao');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('renders LiveVoicePanel in Direct & Discuss->Handoff modes with Thinking-muted badge and zero CJK in en-US', () => {
    const qc = new QueryClient();
    const renderPanel = (locale: 'zh-CN' | 'en-US', mode: 'direct' | 'discuss') => renderToStaticMarkup(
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
              voiceConfig: { ...DEFAULT_PUBLIC_VOICE_CONFIG, enabled: true, ttsConfigured: true },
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

    const enDiscuss = renderPanel('en-US', 'discuss');
    expect(enDiscuss).toContain('Thinking (muted)');
    expect(enDiscuss).toContain('Hand off to Delivery Agent');
    expect(enDiscuss).toContain('voice-discuss-brief-card');
    expect(CJK_RE.test(enDiscuss)).toBe(false);

    const zhDirect = renderPanel('zh-CN', 'direct');
    expect(zhDirect).toContain('data-mode="direct"');
    expect(zhDirect).toContain('思考中（已静音 Thinking）');
    expect(zhDirect).toContain('先聊需求');
    expect(zhDirect).not.toContain('voice-discuss-brief-card');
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
