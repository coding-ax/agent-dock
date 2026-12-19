import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Hand,
  MessageSquare,
  Mic,
  MicOff,
  Settings2,
  Sparkles,
  VolumeX,
  X
} from 'lucide-react';
import {
  buildDiscussHandoffPrompt,
  synthesizeDiscussBrief,
  type PublicVoiceConfig,
  type VoiceConversationMode,
  type VoiceDiscussionTurn
} from '@agent-dock/agent-dock-shared';
import type { Session } from '../api';
import { CompactSelect } from '../CompactSelect';
import { HoverTooltip } from '../HoverTooltip';
import { useBi, useLocale } from '../i18n';
import { Spinner } from '../Loaders';
import { SettingsStatusPill, type SettingsStatusTone } from '../settings/SettingsPrimitives';
import { useVoicePlaybackState, voicePlaybackController } from './playback-controller';
import { useVoiceInput } from './useVoiceInput';

export interface LiveVoicePanelProps {
  open: boolean;
  session: Session;
  sessions: readonly Session[];
  voiceConfig: PublicVoiceConfig;
  mode: VoiceConversationMode;
  onModeChange(mode: VoiceConversationMode): void;
  sessionBusy: boolean;
  /** True when the agent is currently thinking or executing tools (always muted). */
  thinkingOrToolActive: boolean;
  /** Recent turns collected during Discuss mode for live Brief synthesis. */
  discussionTurns: readonly VoiceDiscussionTurn[];
  onSendVoiceMessage(prompt: string, options: { mode: VoiceConversationMode; interruptAgent: boolean }): void;
  onHandoffBrief(targetSessionId: string, handoffPrompt: string): Promise<void> | void;
  onInterruptAgent(): void;
  onOpenVoiceSettings(): void;
  onClose(): void;
}

function HairlineWave({ active }: { active: boolean }) {
  return (
    <span className="ui-voice-bars" data-active={active ? 'true' : 'false'} aria-hidden="true">
      <i/><i/><i/><i/>
    </span>
  );
}

/**
 * Lightweight native-aesthetic Voice Dock sitting seamlessly above AgentDock's Composer.
 * Reuses the Composer below for text / system voice IME / G9N9N Remote Buddy input (no duplicate input box),
 * adds live mic (VAD barge-in + BYOK STT / browser SR fallback), hairline waveform cadence,
 * Thinking-muted indicator, instant Barge-in, and Discuss -> Handoff Requirement Brief.
 */
export function LiveVoicePanel({
  open,
  session,
  sessions,
  voiceConfig,
  mode,
  onModeChange,
  sessionBusy,
  thinkingOrToolActive,
  discussionTurns,
  onSendVoiceMessage,
  onHandoffBrief,
  onInterruptAgent,
  onOpenVoiceSettings,
  onClose
}: LiveVoicePanelProps) {
  const L = useBi();
  const locale = useLocale();
  const playback = useVoicePlaybackState();

  const [targetSessionId, setTargetSessionId] = useState(session.id);
  const [briefEdited, setBriefEdited] = useState(false);
  const [briefMarkdown, setBriefMarkdown] = useState('');
  const [handingOff, setHandingOff] = useState(false);
  const [handoffMessage, setHandoffMessage] = useState<string | null>(null);

  useEffect(() => {
    setTargetSessionId(current => {
      if (sessions.some(item => item.id === current && !item.archivedAt)) return current;
      return session.id;
    });
  }, [session.id, sessions]);

  const synthesizedBrief = useMemo(
    () => synthesizeDiscussBrief(discussionTurns, locale),
    [discussionTurns, locale]
  );

  useEffect(() => {
    if (!briefEdited) {
      setBriefMarkdown(synthesizedBrief.markdown);
    }
  }, [synthesizedBrief.markdown, briefEdited]);

  const isAudioActive = playback.status === 'speaking' || playback.status === 'loading';

  const handleBargeIn = useCallback((alsoInterruptAgent = false) => {
    voicePlaybackController.interrupt();
    if (alsoInterruptAgent && sessionBusy) {
      onInterruptAgent();
    }
  }, [sessionBusy, onInterruptAgent]);

  const handleTranscriptReady = useCallback((rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    voicePlaybackController.interrupt();
    onSendVoiceMessage(trimmed, { mode, interruptAgent: sessionBusy });
    setHandoffMessage(null);
  }, [mode, onSendVoiceMessage, sessionBusy]);

  const voiceInput = useVoiceInput({
    locale,
    serverSttConfigured: voiceConfig.sttConfigured,
    isAssistantSpeaking: isAudioActive,
    onBargeIn: () => handleBargeIn(false),
    onTranscript: handleTranscriptReady
  });

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isTextField = Boolean(
        target && (
          target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.isContentEditable
        )
      );
      if (event.key === 'Escape' && isAudioActive) {
        event.preventDefault();
        handleBargeIn(false);
      } else if (event.code === 'Space' && !isTextField && isAudioActive) {
        event.preventDefault();
        handleBargeIn(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, isAudioActive, handleBargeIn]);

  useEffect(() => {
    if (!open) {
      voiceInput.stop();
    }
  }, [open, voiceInput.stop]);

  const targetSessionOptions = useMemo(() => {
    const active = sessions.filter(item => !item.archivedAt);
    const list = active.some(item => item.id === session.id) ? active : [session, ...active];
    return list.map(item => ({
      value: item.id,
      label: item.id === session.id
        ? `${item.title || item.agentId} (${L('当前会话', 'Current')})`
        : (item.source === 'assistant-main'
          ? `${item.title || L('主会话小A', 'Main Assistant')} (${L('主会话', 'Main')})`
          : (item.title || item.agentId))
    }));
  }, [sessions, session, L]);

  const handleHandoff = async () => {
    const finalBrief = briefMarkdown.trim() || synthesizedBrief.markdown.trim();
    if (!finalBrief) return;
    const prompt = buildDiscussHandoffPrompt(finalBrief, locale);
    if (!prompt) return;
    setHandingOff(true);
    setHandoffMessage(null);
    voicePlaybackController.interrupt();
    try {
      await onHandoffBrief(targetSessionId || session.id, prompt);
      setHandoffMessage(L('已交给交付 Agent 执行，正在观察进展…', 'Handed off to delivery Agent — observing progress…'));
      setBriefEdited(false);
    } finally {
      setHandingOff(false);
    }
  };

  if (!open) return null;

  const statusTone: SettingsStatusTone = playback.status === 'speaking'
    ? 'ok'
    : playback.status === 'loading'
      ? 'accent'
      : thinkingOrToolActive
        ? 'warn'
        : voiceInput.status === 'listening'
          ? 'error'
          : 'neutral';

  const statusLabel = playback.status === 'speaking'
    ? L('正在播报正文', 'Speaking prose')
    : playback.status === 'loading'
      ? L('合成语音中…', 'Synthesizing…')
      : thinkingOrToolActive
        ? L('思考中（已静音 Thinking）', 'Thinking (muted)')
        : voiceInput.status === 'listening'
          ? L('聆听中…', 'Listening…')
          : voiceInput.status === 'transcribing'
            ? L('转写中…', 'Transcribing…')
            : L('语音待命', 'Voice ready');

  const waveActive = playback.status === 'speaking' || voiceInput.status === 'listening';

  return (
    <div className="relative z-10 -mb-1 px-3 pt-2 sm:-mb-5 sm:px-8 sm:pt-3">
      <div className="mx-auto w-full max-w-[760px]">
        <section
          data-testid="live-voice-panel"
          aria-label={L('Live 语音通话面板', 'Live Voice Conversation Panel')}
          className="ui-voice-dock ui-popover rounded-[18px] border border-zinc-200 px-3 py-2 backdrop-blur-xl sm:px-3.5 sm:py-2.5"
        >
          {/* Single sleek top bar: Wave + Title + Status pill | Segmented mode + Mic + Settings + Close */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`grid h-7 w-7 shrink-0 place-items-center rounded-lg border transition-colors ${
                  waveActive
                    ? 'border-accent/25 bg-accent-soft text-accent'
                    : 'border-zinc-200 bg-zinc-50 text-zinc-600'
                }`}
              >
                <HairlineWave active={waveActive}/>
              </span>
              <span className="truncate text-[13px] font-semibold tracking-tight text-zinc-900">
                {L('Live 语音', 'Live Voice')}
              </span>
              <span data-testid="live-voice-status" className="min-w-0">
                <SettingsStatusPill
                  tone={statusTone}
                  dot={playback.status !== 'loading' && !thinkingOrToolActive}
                  pulse={waveActive}
                  size="xs"
                >
                  {playback.status === 'loading' && <Spinner size={10} label={L('加载', 'Loading')}/>}
                  {thinkingOrToolActive && !isAudioActive && <VolumeX size={10} className="shrink-0"/>}
                  <span>{statusLabel}</span>
                </SettingsStatusPill>
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {/* Desktop mode segmented switcher (instant crisp active pill, zero frame-lag offset) */}
              <div
                role="tablist"
                aria-label={L('语音模式切换', 'Voice conversation mode')}
                className="hidden grid-cols-2 gap-0.5 rounded-lg bg-zinc-100 p-0.5 sm:grid dark:bg-canvas"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'direct'}
                  data-testid="voice-mode-direct"
                  onClick={() => onModeChange('direct')}
                  className={`flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-[11.5px] leading-none transition-colors ${
                    mode === 'direct'
                      ? 'bg-white font-medium text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.06)] ring-1 ring-zinc-200/90 dark:bg-elevated dark:ring-zinc-300/60'
                      : 'text-zinc-500 hover:text-zinc-800'
                  }`}
                >
                  <MessageSquare size={11.5} className="shrink-0"/>
                  <span>{L('直接对话', 'Direct Chat')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'discuss'}
                  data-testid="voice-mode-discuss"
                  onClick={() => onModeChange('discuss')}
                  className={`flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-[11.5px] leading-none transition-colors ${
                    mode === 'discuss'
                      ? 'bg-white font-medium text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.06)] ring-1 ring-zinc-200/90 dark:bg-elevated dark:ring-zinc-300/60'
                      : 'text-zinc-500 hover:text-zinc-800'
                  }`}
                >
                  <Sparkles size={11.5} className="shrink-0"/>
                  <span>{L('先聊需求', 'Discuss → Handoff')}</span>
                </button>
              </div>

              <span aria-hidden="true" className="mx-0.5 hidden h-4 w-px bg-zinc-200 sm:inline-block"/>

              <HoverTooltip
                content={
                  voiceInput.status === 'listening'
                    ? L('停止实时收音', 'Stop live microphone')
                    : voiceInput.mode === 'server-stt'
                      ? L('开启实时麦（VAD 开口打断 + 商业 STT）', 'Live mic (VAD barge-in + BYOK STT)')
                      : voiceInput.mode === 'browser-sr'
                        ? L('开启麦克风（浏览器识别 + 开口打断）', 'Live mic (Browser SR + Barge-in)')
                        : L('可在下方输入框配合系统语音输入法或遥控器直接说话', 'Use system voice IME or Bluetooth remote in the composer below')
                }
                side="top"
              >
                <button
                  type="button"
                  data-testid="live-voice-mic-button"
                  onClick={() => void voiceInput.toggle()}
                  aria-label={voiceInput.status === 'listening' ? L('停止录音', 'Stop microphone') : L('开始语音输入', 'Start voice input')}
                  className={`ui-press inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] font-medium transition-colors ${
                    voiceInput.status === 'listening'
                      ? 'border-red-200 bg-red-50 text-red-700 hover:bg-red-100'
                      : voiceInput.status === 'transcribing'
                        ? 'border-amber-200 bg-amber-50 text-amber-800'
                        : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900'
                  }`}
                >
                  {voiceInput.status === 'transcribing'
                    ? <Spinner size={11} label={L('转写', 'Transcribing')}/>
                    : voiceInput.status === 'listening'
                      ? <MicOff size={12.5}/>
                      : <Mic size={12.5}/>}
                  <span className="hidden sm:inline">
                    {voiceInput.status === 'listening'
                      ? L('收音中', 'Listening')
                      : L('说话', 'Speak')}
                  </span>
                </button>
              </HoverTooltip>

              <HoverTooltip content={L('语音设置', 'Voice settings')} side="top">
                <button
                  type="button"
                  onClick={onOpenVoiceSettings}
                  aria-label={L('打开语音设置', 'Open voice settings')}
                  className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                >
                  <Settings2 size={14}/>
                </button>
              </HoverTooltip>
              <HoverTooltip content={L('关闭语音面板', 'Close voice panel')} side="top">
                <button
                  type="button"
                  onClick={() => {
                    voicePlaybackController.interrupt();
                    onClose();
                  }}
                  aria-label={L('关闭语音面板', 'Close voice panel')}
                  className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                >
                  <X size={14}/>
                </button>
              </HoverTooltip>
            </div>
          </div>

          {/* Mobile mode segmented bar (<640px) */}
          <div
            role="tablist"
            aria-label={L('语音模式切换（移动）', 'Voice mode (mobile)')}
            className="mt-2 grid grid-cols-2 gap-0.5 rounded-lg bg-zinc-100 p-0.5 sm:hidden dark:bg-canvas"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'direct'}
              onClick={() => onModeChange('direct')}
              className={`flex h-7 items-center justify-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-[12px] transition-colors ${
                mode === 'direct'
                  ? 'bg-white font-medium text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.06)] ring-1 ring-zinc-200/90 dark:bg-elevated dark:ring-zinc-300/60'
                  : 'text-zinc-500'
              }`}
            >
              <MessageSquare size={12}/>
              <span className="truncate">{L('直接对话', 'Direct Chat')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'discuss'}
              onClick={() => onModeChange('discuss')}
              className={`flex h-7 items-center justify-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-[12px] transition-colors ${
                mode === 'discuss'
                  ? 'bg-white font-medium text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.06)] ring-1 ring-zinc-200/90 dark:bg-elevated dark:ring-zinc-300/60'
                  : 'text-zinc-500'
              }`}
            >
              <Sparkles size={12}/>
              <span className="truncate">{L('先聊需求 → 交付', 'Discuss → Handoff')}</span>
            </button>
          </div>

          {/* Setup notice when Voice is off or missing key */}
          {(!voiceConfig.enabled || !voiceConfig.ttsConfigured) && (
            <div
              data-testid="voice-setup-notice"
              className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/85 bg-amber-50/70 px-3 py-1.5 text-[12px] text-amber-800"
            >
              <span className="min-w-0 flex-1 leading-5">
                {L('尚未启用或未配置商业 TTS 密钥，请前往设置中心填写火山引擎 / OpenAI Key。', 'Enable Voice and configure a Volcengine or OpenAI TTS key in Settings first.')}
              </span>
              <button
                type="button"
                onClick={onOpenVoiceSettings}
                className="ui-press shrink-0 rounded-lg bg-accent px-2.5 py-1 text-[11.5px] font-medium text-accent-fg hover:opacity-90"
              >
                {L('去配置', 'Configure')}
              </button>
            </div>
          )}

          {/* Live mic interim transcript + hairline RMS meter */}
          {(voiceInput.status === 'listening' || voiceInput.interimText) && (
            <div className="mt-2 rounded-xl border border-zinc-200/90 bg-zinc-50/80 px-3 py-1.5">
              <div className="flex items-center justify-between gap-2 text-[12px] text-zinc-700">
                <span className="min-w-0 truncate">
                  {voiceInput.interimText || L('正在聆听，停顿后自动发送…', 'Listening — pauses automatically send…')}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-zinc-400">VAD</span>
              </div>
              <div className="mt-1.5 h-[2px] w-full overflow-hidden rounded-full bg-zinc-200">
                <div
                  className="h-full origin-left rounded-full bg-accent transition-transform duration-75"
                  style={{ transform: `scaleX(${Math.max(0.06, voiceInput.level)})` }}
                />
              </div>
            </div>
          )}

          {/* Live spoken caption + Restrained Barge-in bar */}
          {(isAudioActive || playback.error) && (
            <div className="mt-2 flex flex-col gap-2 rounded-xl border border-zinc-200/90 bg-zinc-50/80 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                {playback.activeSentence && (
                  <p className="line-clamp-2 text-[12.5px] leading-5 text-zinc-800" data-testid="live-voice-caption">
                    {playback.activeSentence}
                  </p>
                )}
                {playback.error && (
                  <div className="flex items-start gap-1.5 text-[12px] text-red-700">
                    <AlertCircle size={13} className="mt-0.5 shrink-0"/>
                    <span className="min-w-0 break-words">{playback.error}</span>
                  </div>
                )}
              </div>
              {isAudioActive && (
                <button
                  type="button"
                  data-testid="live-voice-barge-in"
                  onClick={() => handleBargeIn(false)}
                  className="ui-press inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 text-[12px] font-medium text-red-700 transition-colors hover:bg-red-100"
                >
                  <Hand size={12}/>
                  <span>{L('随时打断', 'Interrupt')}</span>
                  <kbd className="hidden rounded border border-red-200/80 bg-white/70 px-1 font-mono text-[10px] leading-4 text-red-600 sm:inline">Esc</kbd>
                </button>
              )}
            </div>
          )}

          {/* Discuss -> Handoff editable Requirement Brief */}
          {mode === 'discuss' && (
            <div
              data-testid="voice-discuss-brief-card"
              className="mt-2 space-y-2 rounded-xl border border-zinc-200/85 bg-zinc-50/65 p-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Sparkles size={12} className="text-zinc-500"/>
                  <span className="text-[12px] font-medium text-zinc-800">
                    {L('需求摘要 Brief', 'Requirement Brief')}
                  </span>
                  <span className="hidden text-[11px] text-zinc-400 sm:inline">
                    {L('先口语聊清，再一键交给交付 Agent', 'Brainstorm aloud first, then hand off in one click')}
                  </span>
                </div>
                {briefEdited && (
                  <button
                    type="button"
                    onClick={() => {
                      setBriefEdited(false);
                      setBriefMarkdown(synthesizedBrief.markdown);
                    }}
                    className="text-[11px] text-zinc-500 underline underline-offset-2 hover:text-zinc-900"
                  >
                    {L('重新同步', 'Re-sync')}
                  </button>
                )}
              </div>

              <textarea
                data-testid="voice-brief-textarea"
                rows={3}
                value={briefMarkdown}
                onChange={e => {
                  setBriefEdited(true);
                  setBriefMarkdown(e.target.value);
                }}
                placeholder={L(
                  '先用下方输入框或语音把模糊想法聊清楚，这里会自动提炼摘要；也可直接微调后一键交付…',
                  'Talk through rough ideas below — the brief updates live, or edit directly before handing off…'
                )}
                className="ui-field w-full resize-none rounded-lg border border-zinc-200 bg-white px-3 py-2 text-[12.5px] leading-5 text-zinc-800 placeholder:text-zinc-400"
              />

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <CompactSelect
                    value={targetSessionId}
                    options={targetSessionOptions}
                    placeholder={L('选择目标交付会话', 'Select delivery session')}
                    disabledText={L('暂无可选会话', 'No sessions available')}
                    size="sm"
                    onChange={setTargetSessionId}
                  />
                </div>
                <button
                  type="button"
                  data-testid="voice-handoff-button"
                  disabled={handingOff || !briefMarkdown.trim()}
                  onClick={() => void handleHandoff()}
                  className="ui-press inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.14)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400 disabled:shadow-none"
                >
                  {handingOff ? <Spinner size={12} label={L('交付中', 'Handing off')}/> : <ArrowRight size={13}/>}
                  <span>{L('交给交付 Agent 执行', 'Hand off to Delivery Agent')}</span>
                </button>
              </div>

              {handoffMessage && (
                <p className="text-[11.5px] text-emerald-700" data-testid="voice-handoff-status">{handoffMessage}</p>
              )}
            </div>
          )}

          {voiceInput.error && (
            <div className="mt-2 flex items-start gap-1.5 text-[11.5px] text-amber-800">
              <AlertCircle size={13} className="mt-0.5 shrink-0"/>
              <span className="min-w-0 break-words">{voiceInput.error}</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
