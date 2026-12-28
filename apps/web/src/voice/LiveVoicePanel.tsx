import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowRight,
  Check,
  Download,
  Mic,
  PhoneOff,
  SendHorizontal,
  Settings2,
  Sparkles,
  Square,
  VolumeX,
  X
} from 'lucide-react';
import {
  buildDiscussHandoffPrompt,
  synthesizeDiscussBrief,
  VOICE_PROGRESS_CUE_MESSAGE_ID,
  type LocalVoiceModelsSnapshot,
  type PublicVoiceConfig,
  type VoiceConversationMode,
  type VoiceDiscussionTurn
} from '@agent-dock/agent-dock-shared';
import { api, type Session } from '../api';
import { CompactSelect } from '../CompactSelect';
import { HoverTooltip } from '../HoverTooltip';
import { useBi, useLocale } from '../i18n';
import { Spinner } from '../Loaders';
import { useVoicePlaybackState, voicePlaybackController } from './playback-controller';
import { VoiceProgressReassuranceController, type VoiceProgressStage } from './progress-reassurance';
import { useVoiceInput } from './useVoiceInput';

export interface LiveVoicePanelProps {
  open: boolean;
  session: Session;
  sessions: readonly Session[];
  voiceConfig: PublicVoiceConfig;
  localModels?: LocalVoiceModelsSnapshot;
  mode: VoiceConversationMode;
  onModeChange(mode: VoiceConversationMode): void;
  sessionBusy: boolean;
  /** True when the agent is currently thinking or executing tools. */
  thinkingOrToolActive: boolean;
  /** Optional fine-grained stage when thinking/running a tool. */
  agentStage?: VoiceProgressStage | null;
  /** Optional count of queued tasks waiting behind the active run. */
  queuedCount?: number;
  /** Recent turns collected during Discuss mode for live Brief synthesis. */
  discussionTurns: readonly VoiceDiscussionTurn[];
  onSendVoiceMessage(prompt: string, options: { mode: VoiceConversationMode; interruptAgent: boolean }): void;
  onHandoffBrief(targetSessionId: string, handoffPrompt: string): Promise<void> | void;
  onInterruptAgent(): void;
  onOpenVoiceSettings(): void;
  onClose(): void;
}

interface SentNoticeState {
  text: string;
  action: 'sent' | 'interrupted' | 'queued';
}

function formatTransferSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

function HairlineWave({ active }: { active: boolean }) {
  return (
    <span className="ui-voice-bars" data-active={active ? 'true' : 'false'} aria-hidden="true">
      <i/><i/><i/>
    </span>
  );
}

/**
 * Slim, hands-free Live Voice control bar sitting cleanly above AgentDock's Composer.
 * - Keeps mic & VAD continuously online across turns when hands-free is enabled.
 * - Provides explicit "Send now", instant sent/queued/interrupted confirmation,
 *   natural thinking/tool progress reassurance, and balanced button alignment on desktop & mobile.
 */
export function LiveVoicePanel({
  open,
  session,
  sessions,
  voiceConfig,
  localModels: initialLocalModels,
  mode,
  onModeChange,
  sessionBusy,
  thinkingOrToolActive,
  agentStage = null,
  queuedCount = 0,
  discussionTurns,
  onSendVoiceMessage,
  onHandoffBrief,
  onInterruptAgent,
  onOpenVoiceSettings,
  onClose
}: LiveVoicePanelProps) {
  const L = useBi();
  const locale = useLocale();
  const queryClient = useQueryClient();
  const playback = useVoicePlaybackState();

  const [targetSessionId, setTargetSessionId] = useState(session.id);
  const [briefEdited, setBriefEdited] = useState(false);
  const [briefMarkdown, setBriefMarkdown] = useState('');
  const [handingOff, setHandingOff] = useState(false);
  const [handoffMessage, setHandoffMessage] = useState<string | null>(null);
  const [sentNotice, setSentNotice] = useState<SentNoticeState | null>(null);
  const [progressCueText, setProgressCueText] = useState<string | null>(null);
  const [thinkingElapsedSec, setThinkingElapsedSec] = useState(0);
  const [liveModels, setLiveModels] = useState<LocalVoiceModelsSnapshot | null>(initialLocalModels ?? null);
  const [startingDownload, setStartingDownload] = useState(false);
  const [enablingVoice, setEnablingVoice] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [readyNotice, setReadyNotice] = useState<string | null>(null);

  const sentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoEnableAfterDownloadRef = useRef(false);
  const progressControllerRef = useRef<VoiceProgressReassuranceController | null>(null);

  const effectiveLocalModels = liveModels ?? initialLocalModels ?? null;
  const usesLocalVoice = voiceConfig.ttsProvider === 'local' || voiceConfig.stt.provider === 'local';
  const activeDownloadingModel = effectiveLocalModels?.models.find(
    m => m.status === 'downloading' || m.status === 'extracting'
  ) ?? null;
  const hasActiveLocalDownload = Boolean(
    activeDownloadingModel || effectiveLocalModels?.runtime.installing
  );
  const localModelsMissing = usesLocalVoice && (
    effectiveLocalModels
      ? !effectiveLocalModels.allRecommendedReady
      : !voiceConfig.ttsConfigured
  );
  const localReadyButDisabled = usesLocalVoice && !localModelsMissing && !voiceConfig.enabled;

  useEffect(() => {
    if (initialLocalModels && !hasActiveLocalDownload) {
      setLiveModels(initialLocalModels);
    }
  }, [initialLocalModels, hasActiveLocalDownload]);

  useEffect(() => {
    if (!open || !usesLocalVoice) return;
    let cancelled = false;
    void api.voiceLocalModels().then(snap => {
      if (!cancelled) setLiveModels(snap);
    }).catch(() => { /* fallback to voiceConfig flags */ });
    return () => { cancelled = true; };
  }, [open, usesLocalVoice]);

  const enableLocalVoiceIfNeeded = useCallback(async () => {
    if (voiceConfigRef.current.enabled) {
      await queryClient.invalidateQueries({ queryKey: ['voice-config'] });
      return;
    }
    setEnablingVoice(true);
    try {
      await api.saveVoiceConfig({
        enabled: true,
        ttsProvider: 'local',
        stt: { provider: 'local' }
      });
      await queryClient.invalidateQueries({ queryKey: ['voice-config'] });
      setReadyNotice(L('内置语音模型已就绪，可直接点击「通话」或开口说话', 'Built-in voice models ready — tap Talk to begin'));
      if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
      readyTimerRef.current = setTimeout(() => setReadyNotice(null), 4000);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnablingVoice(false);
    }
  }, [L, queryClient]);

  useEffect(() => {
    if (!open || !hasActiveLocalDownload) return;
    const unsubscribe = api.subscribeVoiceLocalModels(snapshot => {
      setLiveModels(snapshot);
      const stillRunning = snapshot.models.some(m => m.status === 'downloading' || m.status === 'extracting')
        || snapshot.runtime.installing;
      if (!stillRunning) {
        const failed = snapshot.models.find(m => m.status === 'error');
        if (failed?.error) {
          setDownloadError(failed.error);
          autoEnableAfterDownloadRef.current = false;
        } else if (snapshot.runtime.error) {
          setDownloadError(snapshot.runtime.error);
          autoEnableAfterDownloadRef.current = false;
        } else if (snapshot.allRecommendedReady) {
          setDownloadError(null);
          if (autoEnableAfterDownloadRef.current || !voiceConfigRef.current.enabled) {
            autoEnableAfterDownloadRef.current = false;
            void enableLocalVoiceIfNeeded();
          } else {
            void queryClient.invalidateQueries({ queryKey: ['voice-config'] });
            setReadyNotice(L('内置语音模型已就绪，可直接点击「通话」', 'Built-in voice models ready — tap Talk'));
            if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
            readyTimerRef.current = setTimeout(() => setReadyNotice(null), 4000);
          }
        } else {
          void queryClient.invalidateQueries({ queryKey: ['voice-config'] });
        }
      }
    });
    return unsubscribe;
  }, [open, hasActiveLocalDownload, enableLocalVoiceIfNeeded, queryClient, L]);

  const handleQuickDownloadModels = useCallback(async () => {
    setDownloadError(null);
    setReadyNotice(null);
    if (!localModelsMissing && localReadyButDisabled) {
      await enableLocalVoiceIfNeeded();
      return;
    }
    setStartingDownload(true);
    autoEnableAfterDownloadRef.current = true;
    try {
      const snap = await api.downloadVoiceLocalModels({
        mirror: voiceConfig.local?.downloadMirror || 'auto'
      });
      setLiveModels(snap);
      const stillRunning = snap.models.some(m => m.status === 'downloading' || m.status === 'extracting')
        || snap.runtime.installing;
      if (!stillRunning && snap.allRecommendedReady) {
        autoEnableAfterDownloadRef.current = false;
        await enableLocalVoiceIfNeeded();
      }
    } catch (err) {
      autoEnableAfterDownloadRef.current = false;
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingDownload(false);
    }
  }, [enableLocalVoiceIfNeeded, localModelsMissing, localReadyButDisabled, voiceConfig.local?.downloadMirror]);

  const handleCancelLocalDownload = useCallback(async () => {
    const modelId = activeDownloadingModel?.id;
    autoEnableAfterDownloadRef.current = false;
    if (!modelId) return;
    try {
      const snap = await api.cancelVoiceLocalModelDownload(modelId);
      setLiveModels(snap);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    }
  }, [activeDownloadingModel?.id]);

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
  const isSpeakingRealProse = isAudioActive && playback.activeMessageId !== VOICE_PROGRESS_CUE_MESSAGE_ID;

  const handleBargeIn = useCallback((alsoInterruptAgent = false) => {
    voicePlaybackController.interrupt();
    setProgressCueText(null);
    if (alsoInterruptAgent && sessionBusy) {
      onInterruptAgent();
    }
  }, [sessionBusy, onInterruptAgent]);

  const handleTranscriptReady = useCallback((rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    voicePlaybackController.interrupt();
    setProgressCueText(null);
    const shouldInterrupt = sessionBusy && voiceConfig.interruptPolicy === 'interrupt';
    onSendVoiceMessage(trimmed, { mode, interruptAgent: shouldInterrupt });
    setHandoffMessage(null);

    if (sentTimerRef.current) clearTimeout(sentTimerRef.current);
    setSentNotice({
      text: trimmed,
      action: !sessionBusy ? 'sent' : shouldInterrupt ? 'interrupted' : 'queued'
    });
    sentTimerRef.current = setTimeout(() => {
      setSentNotice(null);
      sentTimerRef.current = null;
    }, 3200);
  }, [mode, onSendVoiceMessage, sessionBusy, voiceConfig.interruptPolicy]);

  useEffect(() => () => {
    if (sentTimerRef.current) clearTimeout(sentTimerRef.current);
    if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
  }, []);

  const voiceInput = useVoiceInput({
    locale,
    serverSttConfigured: voiceConfig.sttConfigured,
    sttProvider: voiceConfig.stt.provider,
    handsFree: voiceConfig.handsFree,
    silenceCommitMs: voiceConfig.silenceCommitMs,
    bargeInSensitivity: voiceConfig.bargeInSensitivity,
    isAssistantSpeaking: isAudioActive,
    onBargeIn: () => handleBargeIn(false),
    onTranscript: handleTranscriptReady
  });

  const userSpeakingRef = useRef(false);
  userSpeakingRef.current = voiceInput.status === 'speaking' || voiceInput.hasCapturedSpeech;
  const speakingRealProseRef = useRef(false);
  speakingRealProseRef.current = isSpeakingRealProse;
  const voiceConfigRef = useRef(voiceConfig);
  voiceConfigRef.current = voiceConfig;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  // Progress reassurance scheduler while Agent is thinking / running tools
  useEffect(() => {
    if (!progressControllerRef.current) {
      progressControllerRef.current = new VoiceProgressReassuranceController({
        initialDelayMs: 2500,
        followUpDelayMs: 12000,
        maxCuesPerTurn: 3,
        shouldSuppressAudio: () => userSpeakingRef.current || speakingRealProseRef.current,
        onEmitCue: cue => {
          setProgressCueText(cue);
          const cfg = voiceConfigRef.current;
          if (cfg.enabled && cfg.ttsConfigured && cfg.autoSpeak && cfg.progressFeedback) {
            voicePlaybackController.enqueue([cue], {
              locale: localeRef.current,
              messageId: VOICE_PROGRESS_CUE_MESSAGE_ID
            });
          }
        }
      });
    }
    return () => {
      progressControllerRef.current?.stop();
    };
  }, []);

  const resolvedStage: VoiceProgressStage = agentStage
    ?? (session.state === 'running_tool' ? 'tool' : 'thinking');

  useEffect(() => {
    const controller = progressControllerRef.current;
    if (!controller) return;
    if (open && voiceConfig.enabled && voiceConfig.progressFeedback && thinkingOrToolActive && !isSpeakingRealProse) {
      controller.updateContext(resolvedStage, locale);
      if (!controller.isActive()) {
        controller.start(resolvedStage, locale);
      }
      return;
    }
    controller.stop();
    if (!thinkingOrToolActive) {
      setProgressCueText(null);
    }
  }, [open, voiceConfig.enabled, voiceConfig.progressFeedback, thinkingOrToolActive, isSpeakingRealProse, resolvedStage, locale]);

  // Isolated 1-second elapsed timer solely while thinking/tool stage is active and panel is open
  useEffect(() => {
    if (!open || !thinkingOrToolActive) {
      setThinkingElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setThinkingElapsedSec(0);
    const id = setInterval(() => {
      setThinkingElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [open, thinkingOrToolActive]);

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
      progressControllerRef.current?.stop();
      setProgressCueText(null);
      setSentNotice(null);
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

  const canCommitNow = voiceInput.callActive && (voiceInput.hasCapturedSpeech || Boolean(voiceInput.interimText.trim()));
  const waveActive = playback.status === 'speaking' || voiceInput.status === 'speaking' || voiceInput.status === 'listening';

  const dotClass = playback.status === 'speaking'
    ? 'bg-emerald-500'
    : voiceInput.status === 'speaking'
      ? 'bg-red-500 animate-pulse'
      : voiceInput.callActive
        ? 'bg-emerald-500'
        : thinkingOrToolActive
          ? 'bg-amber-500'
          : 'bg-zinc-300';

  const sentLabel = sentNotice
    ? (sentNotice.action === 'interrupted'
      ? L(`已插队发送：${sentNotice.text}`, `Interrupted & sent: ${sentNotice.text}`)
      : sentNotice.action === 'queued'
        ? L(`已加入队列：${sentNotice.text}`, `Queued: ${sentNotice.text}`)
        : L(`已发送：${sentNotice.text}`, `Sent: ${sentNotice.text}`))
    : null;

  const thinkingLabel = !voiceConfig.progressFeedback
    ? L('思考中（已静音 Thinking）', 'Thinking (muted)')
    : progressCueText
      ? `${progressCueText}${thinkingElapsedSec >= 2 ? ` · ${thinkingElapsedSec}s` : ''}`
      : resolvedStage === 'tool'
        ? (thinkingElapsedSec >= 1
          ? L(`正在执行工具 · ${thinkingElapsedSec}s`, `Running tool · ${thinkingElapsedSec}s`)
          : L('正在执行工具…', 'Running tool…'))
        : (thinkingElapsedSec >= 1
          ? L(`正在思考中 · ${thinkingElapsedSec}s`, `Thinking · ${thinkingElapsedSec}s`)
          : L('正在思考中…', 'Thinking…'));

  const statusLabel = playback.status === 'speaking'
    ? L('播报中', 'Speaking')
    : playback.status === 'loading'
      ? L('合成中…', 'Synthesizing…')
      : voiceInput.status === 'transcribing'
        ? L('转写中…', 'Transcribing…')
        : voiceInput.status === 'speaking'
          ? (voiceInput.pausing
            ? L('停顿思考中… 可继续说或点立即发送', 'Pausing… keep speaking or send now')
            : L('正在听你说…', 'Listening to you…'))
          : thinkingOrToolActive
            ? thinkingLabel
            : voiceInput.callActive
              ? (voiceConfig.handsFree
                ? L('连续通话中 · 直接开口即可', 'Hands-free live · just speak')
                : L('聆听中…', 'Listening…'))
              : L('语音待命', 'Voice ready');

  const inlineError = downloadError || playback.error || voiceInput.error || null;
  const downloadSummary = hasActiveLocalDownload
    ? (effectiveLocalModels?.runtime.installing && !activeDownloadingModel
      ? L('正在安装本地语音推理引擎（sherpa-onnx-node）…', 'Installing local voice runtime (sherpa-onnx-node)…')
      : activeDownloadingModel
        ? (() => {
            const name = locale === 'zh-CN' ? activeDownloadingModel.nameZh : activeDownloadingModel.nameEn;
            const speed = formatTransferSpeed(activeDownloadingModel.speedBytesPerSec);
            if (activeDownloadingModel.status === 'extracting') {
              return L(`正在解压 ${name}…`, `Extracting ${name}…`);
            }
            const pct = Math.max(0, Math.min(100, Math.round(activeDownloadingModel.percent)));
            return speed
              ? L(`正在下载 ${name} · ${pct}% · ${speed}`, `Downloading ${name} · ${pct}% · ${speed}`)
              : L(`正在下载 ${name} · ${pct}%`, `Downloading ${name} · ${pct}%`);
          })()
        : L('正在准备内置语音模型…', 'Preparing built-in voice models…'))
    : null;

  const inlineSummary = inlineError
    ? inlineError
    : downloadSummary
      ? downloadSummary
      : readyNotice
        ? readyNotice
        : voiceInput.interimText
          ? voiceInput.interimText
          : playback.status === 'speaking' && playback.activeSentence
            ? playback.activeSentence
            : sentLabel
              ? sentLabel
              : localModelsMissing
                ? L('内置离线语音模型尚未下载（SenseVoice + Kokoro）', 'Built-in voice models not downloaded (SenseVoice + Kokoro)')
                : localReadyButDisabled
                  ? L('内置语音模型已就绪，点击启用即可开始对话', 'Built-in voice models ready — enable to start')
                  : !voiceConfig.ttsConfigured
                    ? L('语音播报尚未配置完成', 'Voice output not configured')
                    : statusLabel;

  const inlineSummaryToneClass = inlineError
    ? 'text-red-600'
    : (readyNotice || (sentLabel && !voiceInput.interimText && playback.status !== 'speaking'))
      ? 'text-emerald-700'
      : hasActiveLocalDownload || playback.status === 'speaking' || voiceInput.status === 'speaking' || voiceInput.callActive
        ? 'text-zinc-800'
        : 'text-zinc-500';

  const setupActionLabel = L('去配置', 'Configure');

  const downloadProgressFraction = activeDownloadingModel
    ? Math.max(0.04, Math.min(1, activeDownloadingModel.percent / 100))
    : effectiveLocalModels?.runtime.installing
      ? 0.15
      : 0;
  const showPauseBar = voiceInput.callActive && voiceInput.pausing && voiceInput.silenceProgress > 0;
  const bottomScale = hasActiveLocalDownload
    ? downloadProgressFraction
    : showPauseBar
      ? Math.max(0.04, voiceInput.silenceProgress)
      : Math.max(0.04, voiceInput.level);

  return (
    <div className="relative z-10 -mb-1 px-3 pt-1.5 sm:-mb-5 sm:px-8 sm:pt-2">
      <div className="mx-auto w-full max-w-[760px]">
        <section
          data-testid="live-voice-panel"
          data-mode={mode}
          data-call-active={voiceInput.callActive ? 'true' : 'false'}
          aria-label={L('Live 语音条', 'Live Voice Bar')}
          className="ui-voice-dock ui-popover relative overflow-hidden rounded-xl border border-zinc-200/90 px-3 py-2 backdrop-blur-xl"
        >
          {/* Balanced single horizontal row: status | primary call & context action | divider | utilities */}
          <div className="flex min-h-[28px] items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className={`shrink-0 transition-colors ${waveActive ? 'text-zinc-800' : 'text-zinc-400'}`}>
                <HairlineWave active={waveActive}/>
              </span>

              <span
                data-testid="live-voice-status"
                className="flex min-w-0 flex-1 items-center gap-1.5"
                title={inlineSummary}
              >
                {hasActiveLocalDownload || startingDownload || enablingVoice || playback.status === 'loading' || voiceInput.status === 'transcribing' ? (
                  <Spinner size={11} label={L('处理中', 'Processing')} className="shrink-0 text-zinc-500"/>
                ) : inlineError ? (
                  <AlertCircle size={13} className="shrink-0 text-red-600"/>
                ) : (readyNotice || (sentLabel && !voiceInput.interimText && playback.status !== 'speaking')) ? (
                  <Check size={13} className="shrink-0 text-emerald-600"/>
                ) : thinkingOrToolActive && !isAudioActive && !voiceConfig.progressFeedback ? (
                  <VolumeX size={12} className="shrink-0 text-zinc-400"/>
                ) : (
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}/>
                )}

                <span
                  data-testid={
                    playback.status === 'speaking' && playback.activeSentence
                      ? 'live-voice-caption'
                      : sentLabel && !voiceInput.interimText
                        ? 'live-voice-sent-notice'
                        : undefined
                  }
                  className={`min-w-0 truncate text-[12px] leading-4 ${inlineSummaryToneClass}`}
                >
                  {inlineSummary}
                </span>

                {queuedCount > 0 && (
                  <span
                    data-testid="live-voice-queue-pill"
                    className="hidden shrink-0 rounded-full border border-zinc-200/85 bg-zinc-50 px-1.5 py-px text-[10.5px] font-medium text-zinc-600 tabular-nums sm:inline-flex"
                  >
                    {L(`排队 ${queuedCount}`, `${queuedCount} queued`)}
                  </span>
                )}
              </span>

              {hasActiveLocalDownload && activeDownloadingModel ? (
                <button
                  type="button"
                  data-testid="live-voice-cancel-download"
                  onClick={() => void handleCancelLocalDownload()}
                  className="shrink-0 rounded-md border border-zinc-200/90 bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                >
                  {L('取消', 'Cancel')}
                </button>
              ) : localModelsMissing ? (
                <button
                  type="button"
                  data-testid="live-voice-download-models-btn"
                  disabled={startingDownload}
                  onClick={() => void handleQuickDownloadModels()}
                  className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {startingDownload ? <Spinner size={11} label={L('下载中', 'Downloading')}/> : <Download size={12} className="shrink-0"/>}
                  <span>{downloadError ? L('重试下载', 'Retry download') : L('一键下载模型', 'Download models')}</span>
                </button>
              ) : localReadyButDisabled ? (
                <button
                  type="button"
                  data-testid="live-voice-enable-btn"
                  disabled={enablingVoice}
                  onClick={() => void enableLocalVoiceIfNeeded()}
                  className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  <span>{L('启用语音', 'Enable voice')}</span>
                </button>
              ) : !voiceConfig.ttsConfigured && !usesLocalVoice ? (
                <button
                  type="button"
                  data-testid="voice-setup-notice"
                  onClick={onOpenVoiceSettings}
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-accent transition-colors hover:bg-accent-soft"
                >
                  {setupActionLabel}
                </button>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {canCommitNow ? (
                <HoverTooltip content={L('立刻发送当前说完的话并继续聆听', 'Send current speech immediately and keep listening')} side="top">
                  <button
                    type="button"
                    data-testid="live-voice-commit-now"
                    onClick={voiceInput.commitNow}
                    className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-[12px] font-medium text-accent-fg transition-opacity hover:opacity-90"
                  >
                    <SendHorizontal size={12}/>
                    <span>{L('立即发送', 'Send')}</span>
                  </button>
                </HoverTooltip>
              ) : isAudioActive ? (
                <HoverTooltip content={L('停止当前播报（Esc 或直接开口也可打断）', 'Stop speaking (or press Esc / just speak)')} side="top">
                  <button
                    type="button"
                    data-testid="live-voice-barge-in"
                    onClick={() => handleBargeIn(false)}
                    aria-label={L('停止当前播报', 'Stop speaking')}
                    className="ui-press inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-red-200/80 bg-red-50/75 px-2.5 text-[12px] font-medium text-red-700 transition-colors hover:bg-red-100/80"
                  >
                    <Square size={10} fill="currentColor" className="shrink-0"/>
                    <span>{L('打断', 'Stop')}</span>
                  </button>
                </HoverTooltip>
              ) : null}

              <HoverTooltip
                content={
                  voiceInput.callActive
                    ? L('挂断并关闭麦克风', 'End call and release microphone')
                    : localModelsMissing
                      ? L('先一键下载内置本地语音模型（SenseVoice + Kokoro），完成后自动就绪', 'Download built-in voice models (SenseVoice + Kokoro) in one click')
                      : voiceConfig.handsFree
                        ? L('开启免手连续通话（说完自动发，播报中可直接开口打断）', 'Start hands-free call (auto-send & live voice barge-in)')
                        : L('开始单轮语音输入', 'Start single-turn voice input')
                }
                side="top"
              >
                <button
                  type="button"
                  data-testid="live-voice-mic-button"
                  disabled={hasActiveLocalDownload || startingDownload}
                  onClick={() => {
                    if (localModelsMissing || localReadyButDisabled) {
                      void handleQuickDownloadModels();
                      return;
                    }
                    void voiceInput.toggle();
                  }}
                  aria-label={voiceInput.callActive ? L('挂断连续通话', 'End voice call') : L('开始语音通话', 'Start voice call')}
                  className={`ui-press inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors ${
                    voiceInput.callActive
                      ? 'border-red-200/85 bg-red-50 text-red-700 hover:bg-red-100/80'
                      : 'border-zinc-200/90 bg-zinc-50 text-zinc-800 hover:bg-zinc-100'
                  }`}
                >
                  {voiceInput.status === 'transcribing' && !voiceInput.callActive ? (
                    <Spinner size={11} label={L('转写', 'Transcribing')}/>
                  ) : voiceInput.callActive ? (
                    <PhoneOff size={12.5} className="shrink-0"/>
                  ) : (
                    <Mic size={12.5} className="shrink-0"/>
                  )}
                  <span className="hidden sm:inline">
                    {voiceInput.callActive
                      ? L('挂断', 'End')
                      : voiceConfig.handsFree
                        ? L('通话', 'Talk')
                        : L('说话', 'Speak')}
                  </span>
                </button>
              </HoverTooltip>

              <span aria-hidden="true" className="h-4 w-px shrink-0 bg-zinc-200/80"/>

              <div className="flex shrink-0 items-center gap-0.5">
                {mode === 'discuss' ? (
                  <HoverTooltip content={L('退出「先聊需求」并收起摘要卡', 'Switch back to Direct voice mode')} side="top">
                    <button
                      type="button"
                      data-testid="voice-mode-direct"
                      onClick={() => onModeChange('direct')}
                      aria-label={L('切换回直接对话', 'Switch to Direct mode')}
                      className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent-soft px-2 text-[12px] font-medium text-accent transition-colors"
                    >
                      <Sparkles size={12} className="shrink-0"/>
                      <span className="hidden sm:inline">{L('先聊需求', 'Discuss')}</span>
                    </button>
                  </HoverTooltip>
                ) : (
                  <HoverTooltip content={L('切到「先聊需求」整理摘要并一键交给交付 Agent', 'Switch to Discuss mode to draft a brief and hand off')} side="top">
                    <button
                      type="button"
                      data-testid="voice-mode-discuss"
                      onClick={() => onModeChange('discuss')}
                      aria-label={L('切到先聊需求模式', 'Switch to Discuss mode')}
                      className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                    >
                      <Sparkles size={12} className="shrink-0"/>
                      <span className="hidden sm:inline">{L('先聊需求', 'Discuss')}</span>
                    </button>
                  </HoverTooltip>
                )}

                <HoverTooltip content={L('语音设置', 'Voice settings')} side="top">
                  <button
                    type="button"
                    onClick={onOpenVoiceSettings}
                    aria-label={L('打开语音设置', 'Open voice settings')}
                    className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <Settings2 size={13.5}/>
                  </button>
                </HoverTooltip>

                <HoverTooltip content={L('收起语音条', 'Hide voice bar')} side="top">
                  <button
                    type="button"
                    onClick={() => {
                      voiceInput.stop();
                      voicePlaybackController.interrupt();
                      onClose();
                    }}
                    aria-label={L('关闭语音面板', 'Close voice panel')}
                    className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <X size={13.5}/>
                  </button>
                </HoverTooltip>
              </div>
            </div>
          </div>

          {/* Razor-thin bottom hairline: model download progress, silence-commit countdown, or live mic energy */}
          {(voiceInput.callActive || hasActiveLocalDownload) && (
            <div
              data-testid={hasActiveLocalDownload ? 'live-voice-download-progress' : undefined}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2.5px] bg-zinc-200/60"
            >
              <div
                className={`h-full origin-left transition-transform duration-150 ${hasActiveLocalDownload || showPauseBar ? 'bg-accent' : 'bg-zinc-500'}`}
                style={{ transform: `scaleX(${bottomScale})` }}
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
                  <span className="text-[12px] font-medium text-zinc-700">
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
                  className="ui-press inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-zinc-200 disabled:text-zinc-400"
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
