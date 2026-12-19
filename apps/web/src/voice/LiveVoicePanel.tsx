import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AudioLines,
  ArrowRight,
  Hand,
  MessageSquare,
  Mic,
  MicOff,
  Send,
  Settings,
  Sparkles,
  Volume2,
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
import { useBi, useLocale } from '../i18n';
import { Spinner } from '../Loaders';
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

/**
 * Lightweight floating Live Voice Call panel.
 * Supports:
 * 1) Direct Conversation: streams cleaned assistant_text sentences straight to commercial TTS (thinking silenced).
 * 2) Discuss -> Hand off to Delivery Agent: fast low-latency voice brainstorming with live editable Brief
 *    and 1-click handoff to any target delivery session.
 * 3) Full Barge-in: Interrupt button, Space/Esc shortcut, typing/sending, or live mic VAD immediately kills audio & aborts TTS.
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

  const [draftText, setDraftText] = useState('');
  const [targetSessionId, setTargetSessionId] = useState(session.id);
  const [briefEdited, setBriefEdited] = useState(false);
  const [briefMarkdown, setBriefMarkdown] = useState('');
  const [handingOff, setHandingOff] = useState(false);
  const [handoffMessage, setHandoffMessage] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Sync default delivery target when switching active session
  useEffect(() => {
    setTargetSessionId(current => {
      if (sessions.some(item => item.id === current && !item.archivedAt)) return current;
      return session.id;
    });
  }, [session.id, sessions]);

  // Auto-update Brief from discussion turns unless user manually edited it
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

  const handleSendText = useCallback((rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    // Instant Barge-in whenever the user sends a new spoken/typed turn
    voicePlaybackController.interrupt();
    onSendVoiceMessage(trimmed, { mode, interruptAgent: sessionBusy });
    setDraftText('');
    setHandoffMessage(null);
  }, [mode, onSendVoiceMessage, sessionBusy]);

  const voiceInput = useVoiceInput({
    locale,
    serverSttConfigured: voiceConfig.sttConfigured,
    isAssistantSpeaking: isAudioActive,
    onBargeIn: () => handleBargeIn(false),
    onTranscript: text => handleSendText(text)
  });

  // Global keyboard Barge-in when panel is open (Esc always interrupts; Space interrupts when not typing in an input)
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

  // Stop mic when panel closes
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

  const statusTone = isAudioActive
    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : thinkingOrToolActive
      ? 'bg-amber-50 text-amber-800 border-amber-200'
      : 'bg-zinc-100 text-zinc-600 border-zinc-200';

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

  return (
    <section
      data-testid="live-voice-panel"
      aria-label={L('Live 语音通话面板', 'Live Voice Conversation Panel')}
      className="pointer-events-auto mx-auto mb-2 w-full max-w-[calc(100vw-24px)] rounded-2xl border border-zinc-200/90 bg-white/95 p-3 shadow-[0_14px_40px_-10px_rgba(24,24,27,.18),0_2px_8px_rgba(24,24,27,.06)] backdrop-blur-xl sm:max-w-[540px]"
    >
      {/* Header row: Title + Status pill + Settings/Close */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`grid h-7 w-7 shrink-0 place-items-center rounded-full ${isAudioActive ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-white'}`}>
            <AudioLines size={14}/>
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-zinc-900">
                {L('Live 语音对话', 'Live Voice')}
              </span>
              <span
                data-testid="live-voice-status"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusTone}`}
              >
                {thinkingOrToolActive && !isAudioActive && <VolumeX size={11}/>}
                {playback.status === 'speaking' && <Volume2 size={11}/>}
                {playback.status === 'loading' && <Spinner size={10} label={L('加载', 'Loading')}/>}
                <span>{statusLabel}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenVoiceSettings}
            aria-label={L('打开语音设置', 'Open voice settings')}
            title={L('语音设置', 'Voice settings')}
            className="ui-press grid h-7 w-7 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
          >
            <Settings size={14}/>
          </button>
          <button
            type="button"
            onClick={() => {
              voicePlaybackController.interrupt();
              onClose();
            }}
            aria-label={L('关闭语音面板', 'Close voice panel')}
            className="ui-press grid h-7 w-7 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
          >
            <X size={14}/>
          </button>
        </div>
      </div>

      {/* Mode Switcher: Direct vs Discuss -> Handoff */}
      <div
        role="tablist"
        aria-label={L('语音模式切换', 'Voice conversation mode')}
        className="mt-2.5 grid grid-cols-2 gap-1 rounded-xl bg-zinc-100 p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'direct'}
          data-testid="voice-mode-direct"
          onClick={() => onModeChange('direct')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
            mode === 'direct'
              ? 'bg-white text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-800'
          }`}
        >
          <MessageSquare size={13}/>
          <span className="truncate">{L('直接对话', 'Direct Chat')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'discuss'}
          data-testid="voice-mode-discuss"
          onClick={() => onModeChange('discuss')}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
            mode === 'discuss'
              ? 'bg-white text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-800'
          }`}
        >
          <Sparkles size={13}/>
          <span className="truncate">{L('先聊需求 → 交交付', 'Discuss → Handoff')}</span>
        </button>
      </div>

      {/* Warning banner if TTS not yet configured */}
      {(!voiceConfig.enabled || !voiceConfig.ttsConfigured) && (
        <div
          data-testid="voice-setup-notice"
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-[12px] text-amber-900"
        >
          <span className="min-w-0 flex-1">
            {L('尚未启用或未配置商业 TTS 密钥，请先前往设置中心填写火山引擎 / OpenAI Key。', 'Enable Voice and configure a Volcengine or OpenAI TTS key in Settings first.')}
          </span>
          <button
            type="button"
            onClick={onOpenVoiceSettings}
            className="ui-press shrink-0 rounded-md bg-amber-900 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-amber-800"
          >
            {L('去配置', 'Configure')}
          </button>
        </div>
      )}

      {/* Live spoken sentence caption + Barge-in bar */}
      {(isAudioActive || playback.error) && (
        <div className="mt-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/90 px-3 py-2">
          {playback.activeSentence && (
            <p className="line-clamp-2 text-[12.5px] leading-5 text-zinc-700" data-testid="live-voice-caption">
              {playback.activeSentence}
            </p>
          )}
          {playback.error && (
            <div className="flex items-start gap-1.5 text-[12px] text-red-600">
              <AlertCircle size={13} className="mt-0.5 shrink-0"/>
              <span className="min-w-0 break-words">{playback.error}</span>
            </div>
          )}
          {isAudioActive && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-zinc-400">
                {L('按 Esc / Space、打字或直接开口均可随时打断', 'Press Esc / Space, type, or speak to interrupt anytime')}
              </span>
              <button
                type="button"
                data-testid="live-voice-barge-in"
                onClick={() => handleBargeIn(false)}
                className="ui-press inline-flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-red-500"
              >
                <Hand size={12}/>
                <span>{L('随时打断', 'Interrupt')}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Discuss -> Handoff Brief card */}
      {mode === 'discuss' && (
        <div
          data-testid="voice-discuss-brief-card"
          className="mt-2.5 space-y-2 rounded-xl border border-zinc-200/90 bg-zinc-50/70 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[12px] font-semibold text-zinc-800">
              {L('需求摘要 Brief（可随时微调）', 'Requirement Brief (Editable)')}
            </span>
            {briefEdited && (
              <button
                type="button"
                onClick={() => {
                  setBriefEdited(false);
                  setBriefMarkdown(synthesizedBrief.markdown);
                }}
                className="text-[11px] text-zinc-500 underline hover:text-zinc-800"
              >
                {L('重新同步讨论', 'Re-sync from chat')}
              </button>
            )}
          </div>

          <textarea
            data-testid="voice-brief-textarea"
            rows={4}
            value={briefMarkdown}
            onChange={e => {
              setBriefEdited(true);
              setBriefMarkdown(e.target.value);
            }}
            placeholder={L(
              '先随便聊聊你的想法，面板会自动整理出目标与核心诉求；也可以直接在此补充修改…',
              'Talk through your rough idea first — the brief updates automatically, or edit it directly here…'
            )}
            className="w-full resize-none rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-[12px] leading-5 text-zinc-800 focus:border-zinc-400 focus:outline-none"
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
              className="ui-press inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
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

      {/* Input Row: Mic button (VAD/STT/Browser SR) + IME/Remote-friendly text input + Send */}
      <div className="mt-2.5 flex items-center gap-1.5">
        <button
          type="button"
          data-testid="live-voice-mic-button"
          onClick={() => void voiceInput.toggle()}
          aria-label={voiceInput.status === 'listening' ? L('停止录音', 'Stop microphone') : L('开始语音输入', 'Start voice input')}
          title={
            voiceInput.mode === 'server-stt'
              ? L('实时麦克风（VAD 自动打断 + 商业 STT）', 'Live mic (VAD barge-in + BYOK STT)')
              : voiceInput.mode === 'browser-sr'
                ? L('麦克风语音输入（浏览器识别 + 开口打断）', 'Mic input (Browser SpeechRecognition + Barge-in)')
                : L('使用系统语音输入法或遥控器在右侧输入', 'Use system voice IME or Bluetooth remote in the input box')
          }
          className={`ui-press relative grid h-9 w-9 shrink-0 place-items-center rounded-full border transition-colors ${
            voiceInput.status === 'listening'
              ? 'border-red-500 bg-red-600 text-white'
              : voiceInput.status === 'transcribing'
                ? 'border-amber-300 bg-amber-50 text-amber-700'
                : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100'
          }`}
        >
          {voiceInput.status === 'transcribing'
            ? <Spinner size={13} label={L('转写', 'Transcribing')}/>
            : voiceInput.status === 'listening'
              ? <MicOff size={15}/>
              : <Mic size={15}/>}
        </button>

        <div className="relative min-w-0 flex-1">
          <input
            ref={inputRef}
            type="text"
            data-testid="live-voice-input"
            value={voiceInput.interimText ? `${draftText}${draftText ? ' ' : ''}${voiceInput.interimText}` : draftText}
            onChange={e => {
              if (isAudioActive) handleBargeIn(false);
              setDraftText(e.target.value);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSendText(draftText);
              }
            }}
            placeholder={
              mode === 'discuss'
                ? L('说说你的模糊想法，回车即发（支持语音输入法 / 遥控器）…', 'Speak or type your rough idea, Enter to send…')
                : L('说话或打字，回车立即发送并打断播报…', 'Speak or type, press Enter to send & interrupt…')
            }
            className="h-9 w-full rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] text-zinc-800 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none"
          />
          {voiceInput.status === 'listening' && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-3 bottom-0.5 h-0.5 origin-left rounded-full bg-red-500 transition-transform duration-75"
              style={{ transform: `scaleX(${Math.max(0.08, voiceInput.level)})` }}
            />
          )}
        </div>

        <button
          type="button"
          data-testid="live-voice-send"
          disabled={!draftText.trim()}
          onClick={() => handleSendText(draftText)}
          aria-label={L('发送语音消息', 'Send voice message')}
          className="ui-press grid h-9 w-9 shrink-0 place-items-center rounded-full bg-zinc-900 text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400"
        >
          <Send size={14}/>
        </button>
      </div>

      {voiceInput.error && (
        <div className="mt-2 flex items-start gap-1.5 text-[11.5px] text-amber-700">
          <AlertCircle size={13} className="mt-0.5 shrink-0"/>
          <span className="min-w-0 break-words">{voiceInput.error}</span>
        </div>
      )}
    </section>
  );
}
