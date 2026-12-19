import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Hand,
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
      <i/><i/><i/>
    </span>
  );
}

/**
 * Ultra-slim, low-intrusion Live Voice floating bar sitting quietly above AgentDock's Composer.
 * - Closed by default; never steals visual focus from the primary conversation.
 * - In "Direct" mode: collapses to a single ~38px hairline strip showing a 6px status dot,
 *   inline spoken caption / interim mic transcript, and ghost icon controls (no loud solid pills).
 * - Only expands smoothly into an editable Requirement Brief card when "Discuss" mode is selected.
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

  const waveActive = playback.status === 'speaking' || voiceInput.status === 'listening';
  const dotClass = playback.status === 'speaking'
    ? 'bg-emerald-500'
    : voiceInput.status === 'listening'
      ? 'bg-red-500 animate-pulse'
      : thinkingOrToolActive
        ? 'bg-zinc-400'
        : 'bg-zinc-300';

  const statusLabel = playback.status === 'speaking'
    ? L('播报中', 'Speaking')
    : playback.status === 'loading'
      ? L('合成中…', 'Synthesizing…')
      : thinkingOrToolActive
        ? L('思考中（已静音 Thinking）', 'Thinking (muted)')
        : voiceInput.status === 'listening'
          ? L('聆听中…', 'Listening…')
          : voiceInput.status === 'transcribing'
            ? L('转写中…', 'Transcribing…')
            : L('语音待命', 'Voice ready');

  const inlineError = playback.error || voiceInput.error || null;
  const inlineSummary = inlineError
    ? inlineError
    : voiceInput.status === 'listening' && voiceInput.interimText
      ? voiceInput.interimText
      : playback.status === 'speaking' && playback.activeSentence
        ? playback.activeSentence
        : !voiceConfig.ttsConfigured
          ? L('尚未配置商业 TTS 密钥', 'TTS key not configured')
          : statusLabel;

  const inlineSummaryToneClass = inlineError
    ? 'text-red-600'
    : playback.status === 'speaking' || voiceInput.status === 'listening'
      ? 'text-zinc-700'
      : 'text-zinc-500';

  return (
    <div className="relative z-10 -mb-1 px-3 pt-1.5 sm:-mb-5 sm:px-8 sm:pt-2">
      <div className="mx-auto w-full max-w-[760px]">
        <section
          data-testid="live-voice-panel"
          data-mode={mode}
          aria-label={L('Live 语音条', 'Live Voice Bar')}
          className="ui-voice-dock ui-popover relative overflow-hidden rounded-[14px] border border-zinc-200/90 px-2.5 py-1.5 backdrop-blur-xl sm:px-3"
        >
          {/* Single ultra-slim horizontal row (~38px) */}
          <div className="flex min-h-[26px] items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className={`shrink-0 transition-colors ${waveActive ? 'text-zinc-800' : 'text-zinc-400'}`}>
                <HairlineWave active={waveActive}/>
              </span>

              <span
                data-testid="live-voice-status"
                className="flex min-w-0 flex-1 items-center gap-1.5"
                title={inlineSummary}
              >
                {playback.status === 'loading' || voiceInput.status === 'transcribing' ? (
                  <Spinner size={10} label={L('处理中', 'Processing')} className="shrink-0 text-zinc-500"/>
                ) : inlineError ? (
                  <AlertCircle size={12} className="shrink-0 text-red-600"/>
                ) : thinkingOrToolActive && !isAudioActive ? (
                  <VolumeX size={11.5} className="shrink-0 text-zinc-400"/>
                ) : (
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}/>
                )}

                <span
                  data-testid={playback.status === 'speaking' && playback.activeSentence ? 'live-voice-caption' : undefined}
                  className={`min-w-0 truncate text-[12px] leading-4 ${inlineSummaryToneClass}`}
                >
                  {inlineSummary}
                </span>
              </span>

              {!voiceConfig.ttsConfigured && (
                <button
                  type="button"
                  data-testid="voice-setup-notice"
                  onClick={onOpenVoiceSettings}
                  className="shrink-0 text-[11.5px] font-medium text-zinc-700 underline decoration-zinc-300 underline-offset-2 hover:text-zinc-900"
                >
                  {L('去配置', 'Configure')}
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
              {isAudioActive && (
                <button
                  type="button"
                  data-testid="live-voice-barge-in"
                  onClick={() => handleBargeIn(false)}
                  className="ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-zinc-200/90 bg-transparent px-1.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:border-red-200 hover:bg-red-50/70 hover:text-red-700 sm:px-2"
                >
                  <Hand size={11}/>
                  <span>{L('打断', 'Stop')}</span>
                  <span className="hidden font-mono text-[10px] text-zinc-400 sm:inline">Esc</span>
                </button>
              )}

              {mode === 'discuss' ? (
                <button
                  type="button"
                  data-testid="voice-mode-direct"
                  onClick={() => onModeChange('direct')}
                  className="ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-zinc-100 px-2 text-[11.5px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                >
                  <Sparkles size={11} className="shrink-0"/>
                  <span>{L('先聊需求', 'Discuss')}</span>
                </button>
              ) : (
                <HoverTooltip content={L('切到「先聊需求」整理摘要并一键交给交付 Agent', 'Switch to Discuss mode to draft a brief and hand off')} side="top">
                  <button
                    type="button"
                    data-testid="voice-mode-discuss"
                    onClick={() => onModeChange('discuss')}
                    className="ui-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:px-2"
                  >
                    <Sparkles size={11} className="shrink-0"/>
                    <span>{L('先聊需求', 'Discuss')}</span>
                  </button>
                </HoverTooltip>
              )}

              <HoverTooltip
                content={
                  voiceInput.status === 'listening'
                    ? L('停止实时收音', 'Stop microphone')
                    : voiceInput.mode === 'server-stt'
                      ? L('开启麦克风（VAD 打断 + 商业 STT）', 'Live mic (VAD barge-in + BYOK STT)')
                      : voiceInput.mode === 'browser-sr'
                        ? L('开启麦克风（浏览器识别 + 开口打断）', 'Live mic (Browser SR + Barge-in)')
                        : L('可直接在下方输入框使用系统语音输入法或遥控器', 'Use system voice IME or remote in the composer below')
                }
                side="top"
              >
                <button
                  type="button"
                  data-testid="live-voice-mic-button"
                  onClick={() => void voiceInput.toggle()}
                  aria-label={voiceInput.status === 'listening' ? L('停止录音', 'Stop microphone') : L('开始语音输入', 'Start voice input')}
                  className={`ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors ${
                    voiceInput.status === 'listening'
                      ? 'bg-red-50 text-red-600 ring-1 ring-inset ring-red-200/80'
                      : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800'
                  }`}
                >
                  {voiceInput.status === 'transcribing'
                    ? <Spinner size={11} label={L('转写', 'Transcribing')}/>
                    : voiceInput.status === 'listening'
                      ? <MicOff size={13}/>
                      : <Mic size={13}/>}
                </button>
              </HoverTooltip>

              <HoverTooltip content={L('语音设置', 'Voice settings')} side="top">
                <button
                  type="button"
                  onClick={onOpenVoiceSettings}
                  aria-label={L('打开语音设置', 'Open voice settings')}
                  className="ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
                >
                  <Settings2 size={13}/>
                </button>
              </HoverTooltip>

              <HoverTooltip content={L('收起语音条', 'Hide voice bar')} side="top">
                <button
                  type="button"
                  onClick={() => {
                    voicePlaybackController.interrupt();
                    onClose();
                  }}
                  aria-label={L('关闭语音面板', 'Close voice panel')}
                  className="ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
                >
                  <X size={13}/>
                </button>
              </HoverTooltip>
            </div>
          </div>

          {/* Razor-thin bottom VAD energy hairline while listening (zero extra box height) */}
          {voiceInput.status === 'listening' && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] bg-zinc-200/60">
              <div
                className="h-full origin-left bg-zinc-600 transition-transform duration-75"
                style={{ transform: `scaleX(${Math.max(0.05, voiceInput.level)})` }}
              />
            </div>
          )}

          {/* Discuss -> Handoff: expands cleanly ONLY when user explicitly opens Discuss mode */}
          {mode === 'discuss' && (
            <div
              data-testid="voice-discuss-brief-card"
              className="mt-2 space-y-2 border-t border-zinc-200/75 pt-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11.5px] font-medium text-zinc-700">
                    {L('需求摘要 Brief', 'Requirement Brief')}
                  </span>
                  <span className="hidden text-[11px] text-zinc-400 sm:inline">
                    {L('先口语聊清，再一键交给交付 Agent', 'Brainstorm aloud, then hand off in one click')}
                  </span>
                </div>
                <div className="flex items-center gap-2.5">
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
                  <button
                    type="button"
                    onClick={() => onModeChange('direct')}
                    className="text-[11px] text-zinc-400 hover:text-zinc-700"
                  >
                    {L('收起回单行', 'Collapse')}
                  </button>
                </div>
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
                className="ui-field w-full resize-none rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-[12px] leading-5 text-zinc-800 placeholder:text-zinc-400"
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
                  className="ui-press inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.12)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400 disabled:shadow-none"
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
        </section>
      </div>
    </div>
  );
}
