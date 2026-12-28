import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cloud,
  Cpu,
  Download,
  ExternalLink,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  Volume2,
  X
} from 'lucide-react';
import { Input, Slider, Switch } from 'antd';
import {
  DEFAULT_LOCAL_STT_MODEL_ID,
  DEFAULT_LOCAL_TTS_MODEL_ID,
  DEFAULT_LOCAL_TTS_SPEAKER_ID,
  DEFAULT_OPENAI_STT_BASE_URL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_PUBLIC_VOICE_CONFIG,
  DEFAULT_VOICE_SILENCE_COMMIT_MS,
  DEFAULT_VOLCENGINE_RESOURCE_ID,
  DEFAULT_VOLCENGINE_SPEAKER,
  DEFAULT_VOLCENGINE_STT_RESOURCE_ID,
  DEFAULT_VOLCENGINE_STT_URL,
  DEFAULT_VOLCENGINE_TTS_URL,
  LOCAL_TTS_SPEAKER_PRESETS,
  LOCAL_VOICE_MODEL_CATALOG,
  OPENAI_VOICE_PRESETS,
  VOICE_SECRET_KEEP_SENTINEL,
  VOICE_SILENCE_PRESETS,
  VOLCENGINE_CONSOLE_LINKS,
  VOLCENGINE_SPEAKER_PRESETS,
  type LocalVoiceModelsSnapshot,
  type LocalVoiceModelState,
  type PublicVoiceConfig,
  type VoiceBargeInSensitivity,
  type VoiceCodeBlockMode,
  type VoiceConnectivityCheckResult,
  type VoiceInterruptPolicy,
  type VoiceLocalDownloadMirror,
  type VoiceSttProvider,
  type VoiceTtsProvider,
  type VoiceVolcengineAuthMode
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { CompactSelect } from '../CompactSelect';
import { useBi, useLocale } from '../i18n';
import { Spinner } from '../Loaders';
import { focusInvalidField } from '../settings/form-validation';
import { useSettingsDirtyGuard } from '../settings/settings-context';
import {
  InlineFieldError,
  RequiredMark,
  SettingsCard,
  SettingsDirtyBar,
  SettingsDisclosureSection,
  SettingsGroup,
  SettingsRow,
  SettingsStatusPill
} from '../settings/SettingsPrimitives';
import { SlidingSegmented } from '../ui-controls';
import { voicePlaybackController } from './playback-controller';

const labelClass = 'text-[12px] font-medium text-zinc-700';

function formatBytesMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

interface VoiceDraft {
  enabled: boolean;
  ttsProvider: VoiceTtsProvider;
  autoSpeak: boolean;
  handsFree: boolean;
  silenceCommitMs: number;
  bargeInSensitivity: VoiceBargeInSensitivity;
  progressFeedback: boolean;
  interruptPolicy: VoiceInterruptPolicy;
  speed: number;
  codeBlockMode: VoiceCodeBlockMode;
  injectVoiceStyleHint: boolean;
  localTtsModelId: string;
  localTtsSpeakerId: number;
  localSttModelId: string;
  localDownloadMirror: VoiceLocalDownloadMirror;
  volcBaseUrl: string;
  volcAuthMode: VoiceVolcengineAuthMode;
  volcAppId: string;
  volcAccessToken: string;
  clearVolcToken: boolean;
  volcResourceId: string;
  volcSpeaker: string;
  volcReuseKeyForStt: boolean;
  openaiBaseUrl: string;
  openaiApiKey: string;
  clearOpenaiKey: boolean;
  openaiModel: string;
  openaiVoice: string;
  sttProvider: VoiceSttProvider;
  sttBaseUrl: string;
  sttApiKey: string;
  clearSttKey: boolean;
  sttModel: string;
  sttLanguage: string;
  sttVolcAppId: string;
  sttVolcResourceId: string;
}

type VoiceFieldErrorKey =
  | 'voice-volc-key'
  | 'voice-volc-appid'
  | 'voice-volc-url'
  | 'voice-openai-key'
  | 'voice-openai-url'
  | 'voice-stt-url';

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function toDraft(cfg: PublicVoiceConfig): VoiceDraft {
  return {
    enabled: cfg.enabled,
    ttsProvider: cfg.ttsProvider,
    autoSpeak: cfg.autoSpeak,
    handsFree: cfg.handsFree ?? true,
    silenceCommitMs: cfg.silenceCommitMs ?? DEFAULT_VOICE_SILENCE_COMMIT_MS,
    bargeInSensitivity: cfg.bargeInSensitivity ?? 'balanced',
    progressFeedback: cfg.progressFeedback ?? true,
    interruptPolicy: cfg.interruptPolicy ?? 'interrupt',
    speed: cfg.speed,
    codeBlockMode: cfg.codeBlockMode,
    injectVoiceStyleHint: cfg.injectVoiceStyleHint,
    localTtsModelId: cfg.local?.ttsModelId || DEFAULT_LOCAL_TTS_MODEL_ID,
    localTtsSpeakerId: cfg.local?.ttsSpeakerId ?? DEFAULT_LOCAL_TTS_SPEAKER_ID,
    localSttModelId: cfg.local?.sttModelId || DEFAULT_LOCAL_STT_MODEL_ID,
    localDownloadMirror: cfg.local?.downloadMirror || 'auto',
    volcBaseUrl: cfg.volcengine.baseUrl || DEFAULT_VOLCENGINE_TTS_URL,
    volcAuthMode: cfg.volcengine.authMode || 'api-key',
    volcAppId: cfg.volcengine.appId || '',
    volcAccessToken: '',
    clearVolcToken: false,
    volcResourceId: cfg.volcengine.resourceId || DEFAULT_VOLCENGINE_RESOURCE_ID,
    volcSpeaker: cfg.volcengine.speaker || DEFAULT_VOLCENGINE_SPEAKER,
    volcReuseKeyForStt: cfg.volcengine.reuseKeyForStt ?? true,
    openaiBaseUrl: cfg.openai.baseUrl || DEFAULT_OPENAI_TTS_BASE_URL,
    openaiApiKey: '',
    clearOpenaiKey: false,
    openaiModel: cfg.openai.model || DEFAULT_OPENAI_TTS_MODEL,
    openaiVoice: cfg.openai.voice || DEFAULT_OPENAI_TTS_VOICE,
    sttProvider: cfg.stt.provider || 'local',
    sttBaseUrl: cfg.stt.baseUrl || DEFAULT_OPENAI_STT_BASE_URL,
    sttApiKey: '',
    clearSttKey: false,
    sttModel: cfg.stt.model || DEFAULT_OPENAI_STT_MODEL,
    sttLanguage: cfg.stt.language || 'zh',
    sttVolcAppId: cfg.stt.volcengineAppId || '',
    sttVolcResourceId: cfg.stt.volcengineResourceId || DEFAULT_VOLCENGINE_STT_RESOURCE_ID
  };
}

function defaultLocalModelsSnapshot(): LocalVoiceModelsSnapshot {
  return {
    modelsDir: '~/.agentdock/models/voice',
    runtime: {
      ready: false,
      installing: false,
      packageName: 'sherpa-onnx-node'
    },
    models: LOCAL_VOICE_MODEL_CATALOG.map(spec => ({
      id: spec.id,
      kind: spec.kind,
      nameZh: spec.nameZh,
      nameEn: spec.nameEn,
      descriptionZh: spec.descriptionZh,
      descriptionEn: spec.descriptionEn,
      languages: spec.languages,
      approxBytes: spec.approxBytes,
      recommended: spec.recommended,
      status: 'not_installed',
      phase: 'idle',
      downloadedBytes: 0,
      totalBytes: spec.approxBytes,
      percent: 0,
      speedBytesPerSec: 0,
      installedBytes: 0
    })),
    totalInstalledBytes: 0,
    allRecommendedReady: false
  };
}

export function VoiceSettingsPanel({ flat = false }: { flat?: boolean }) {
  const L = useBi();
  const locale = useLocale();
  const queryClient = useQueryClient();
  const rootRef = useRef<HTMLDivElement | null>(null);

  const query = useQuery({
    queryKey: ['voice-config'],
    queryFn: api.voiceConfig,
    refetchOnWindowFocus: false
  });

  const saved = query.data?.config ?? DEFAULT_PUBLIC_VOICE_CONFIG;
  const presets = query.data?.presets;
  const localSpeakerPresets = presets?.localTtsSpeakers ?? LOCAL_TTS_SPEAKER_PRESETS;
  const volcPresets = presets?.volcengine ?? VOLCENGINE_SPEAKER_PRESETS;
  const openaiPresets = presets?.openai ?? OPENAI_VOICE_PRESETS;
  const volcEndpoints = presets?.volcengineEndpoints ?? [];
  const silencePresets = presets?.silencePresets ?? VOICE_SILENCE_PRESETS;

  const [draft, setDraft] = useState<VoiceDraft>(() => toDraft(saved));
  const [hydrated, setHydrated] = useState(false);
  const userTouchedRef = useRef(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<VoiceFieldErrorKey, string>>>({});
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [checkResult, setCheckResult] = useState<VoiceConnectivityCheckResult | null>(null);
  const [checkingConn, setCheckingConn] = useState(false);
  const [checkingModels, setCheckingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [volcAdvancedOpen, setVolcAdvancedOpen] = useState(false);
  const [openaiAdvancedOpen, setOpenaiAdvancedOpen] = useState(false);
  const [sttAdvancedOpen, setSttAdvancedOpen] = useState(false);
  const [liveLocalModels, setLiveLocalModels] = useState<LocalVoiceModelsSnapshot | null>(null);
  const [busyModelAction, setBusyModelAction] = useState<string | null>(null);

  const testAbortRef = useRef<AbortController | null>(null);
  const testAudioRef = useRef<HTMLAudioElement | null>(null);
  const testUrlRef = useRef<string | null>(null);

  const localModels = liveLocalModels ?? query.data?.localModels ?? defaultLocalModelsSnapshot();
  const hasActiveDownloads = localModels.models.some(m => m.status === 'downloading' || m.status === 'extracting')
    || localModels.runtime.installing;

  // Keep SSE progress stream open only while local model downloads/installs are active
  useEffect(() => {
    if (!hasActiveDownloads) return;
    const unsubscribe = api.subscribeVoiceLocalModels(snapshot => {
      setLiveLocalModels(snapshot);
      const stillRunning = snapshot.models.some(m => m.status === 'downloading' || m.status === 'extracting')
        || snapshot.runtime.installing;
      if (!stillRunning) {
        void queryClient.invalidateQueries({ queryKey: ['voice-config'] });
      }
    });
    return unsubscribe;
  }, [hasActiveDownloads, queryClient]);

  useEffect(() => {
    if (query.data?.localModels && !hasActiveDownloads) {
      setLiveLocalModels(query.data.localModels);
    }
  }, [query.data?.localModels, hasActiveDownloads]);

  const baseline = useMemo(() => toDraft(saved), [saved]);

  useEffect(() => {
    if (!query.data || hydrated) return;
    if (!userTouchedRef.current) {
      setDraft(toDraft(query.data.config));
    }
    setHydrated(true);
  }, [query.data, hydrated]);

  const stopTestAudio = useCallback(() => {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    if (testAudioRef.current) {
      try {
        testAudioRef.current.pause();
        testAudioRef.current.src = '';
      } catch { /* ignore */ }
      testAudioRef.current = null;
    }
    if (testUrlRef.current) {
      try { URL.revokeObjectURL(testUrlRef.current); } catch { /* ignore */ }
      testUrlRef.current = null;
    }
    setTesting(false);
  }, []);

  useEffect(() => () => stopTestAudio(), [stopTestAudio]);

  const dirty = useMemo(() => (
    draft.enabled !== baseline.enabled
    || draft.ttsProvider !== baseline.ttsProvider
    || draft.autoSpeak !== baseline.autoSpeak
    || draft.handsFree !== baseline.handsFree
    || draft.silenceCommitMs !== baseline.silenceCommitMs
    || draft.bargeInSensitivity !== baseline.bargeInSensitivity
    || draft.progressFeedback !== baseline.progressFeedback
    || draft.interruptPolicy !== baseline.interruptPolicy
    || Math.abs(draft.speed - baseline.speed) > 0.001
    || draft.codeBlockMode !== baseline.codeBlockMode
    || draft.injectVoiceStyleHint !== baseline.injectVoiceStyleHint
    || draft.localTtsModelId !== baseline.localTtsModelId
    || draft.localTtsSpeakerId !== baseline.localTtsSpeakerId
    || draft.localSttModelId !== baseline.localSttModelId
    || draft.localDownloadMirror !== baseline.localDownloadMirror
    || draft.volcBaseUrl.trim() !== baseline.volcBaseUrl.trim()
    || draft.volcAuthMode !== baseline.volcAuthMode
    || draft.volcAppId.trim() !== baseline.volcAppId.trim()
    || draft.volcAccessToken.trim().length > 0
    || draft.clearVolcToken
    || draft.volcResourceId.trim() !== baseline.volcResourceId.trim()
    || draft.volcSpeaker.trim() !== baseline.volcSpeaker.trim()
    || draft.volcReuseKeyForStt !== baseline.volcReuseKeyForStt
    || draft.openaiBaseUrl.trim() !== baseline.openaiBaseUrl.trim()
    || draft.openaiApiKey.trim().length > 0
    || draft.clearOpenaiKey
    || draft.openaiModel.trim() !== baseline.openaiModel.trim()
    || draft.openaiVoice.trim() !== baseline.openaiVoice.trim()
    || draft.sttProvider !== baseline.sttProvider
    || draft.sttBaseUrl.trim() !== baseline.sttBaseUrl.trim()
    || draft.sttApiKey.trim().length > 0
    || draft.clearSttKey
    || draft.sttModel.trim() !== baseline.sttModel.trim()
    || draft.sttLanguage.trim() !== baseline.sttLanguage.trim()
    || draft.sttVolcAppId.trim() !== baseline.sttVolcAppId.trim()
    || draft.sttVolcResourceId.trim() !== baseline.sttVolcResourceId.trim()
  ), [draft, baseline]);

  const patch = (partial: Partial<VoiceDraft>, clearErrorKey?: VoiceFieldErrorKey) => {
    userTouchedRef.current = true;
    setDraft(current => ({ ...current, ...partial }));
    setFeedback(undefined);
    setCheckResult(null);
    if (clearErrorKey) {
      setFieldErrors(prev => {
        if (!prev[clearErrorKey]) return prev;
        const next = { ...prev };
        delete next[clearErrorKey];
        return next;
      });
    }
  };

  const buildSavePayload = useCallback(() => ({
    enabled: draft.enabled,
    ttsProvider: draft.ttsProvider,
    autoSpeak: draft.autoSpeak,
    handsFree: draft.handsFree,
    silenceCommitMs: draft.silenceCommitMs,
    bargeInSensitivity: draft.bargeInSensitivity,
    progressFeedback: draft.progressFeedback,
    interruptPolicy: draft.interruptPolicy,
    speed: draft.speed,
    codeBlockMode: draft.codeBlockMode,
    injectVoiceStyleHint: draft.injectVoiceStyleHint,
    local: {
      ttsModelId: draft.localTtsModelId || DEFAULT_LOCAL_TTS_MODEL_ID,
      ttsSpeakerId: draft.localTtsSpeakerId,
      sttModelId: draft.localSttModelId || DEFAULT_LOCAL_STT_MODEL_ID,
      downloadMirror: draft.localDownloadMirror
    },
    volcengine: {
      baseUrl: draft.volcBaseUrl.trim() || DEFAULT_VOLCENGINE_TTS_URL,
      authMode: draft.volcAuthMode,
      appId: draft.volcAppId.trim(),
      accessToken: draft.clearVolcToken
        ? ''
        : draft.volcAccessToken.trim()
          ? draft.volcAccessToken.trim()
          : VOICE_SECRET_KEEP_SENTINEL,
      resourceId: draft.volcResourceId.trim() || DEFAULT_VOLCENGINE_RESOURCE_ID,
      speaker: draft.volcSpeaker.trim() || DEFAULT_VOLCENGINE_SPEAKER,
      reuseKeyForStt: draft.volcReuseKeyForStt
    },
    openai: {
      baseUrl: draft.openaiBaseUrl.trim() || DEFAULT_OPENAI_TTS_BASE_URL,
      apiKey: draft.clearOpenaiKey
        ? ''
        : draft.openaiApiKey.trim()
          ? draft.openaiApiKey.trim()
          : VOICE_SECRET_KEEP_SENTINEL,
      model: draft.openaiModel.trim() || DEFAULT_OPENAI_TTS_MODEL,
      voice: draft.openaiVoice.trim() || DEFAULT_OPENAI_TTS_VOICE
    },
    stt: {
      provider: draft.sttProvider,
      baseUrl: draft.sttBaseUrl.trim() || (draft.sttProvider === 'volcengine' ? DEFAULT_VOLCENGINE_STT_URL : DEFAULT_OPENAI_STT_BASE_URL),
      apiKey: draft.clearSttKey
        ? ''
        : draft.sttApiKey.trim()
          ? draft.sttApiKey.trim()
          : VOICE_SECRET_KEEP_SENTINEL,
      model: draft.sttModel.trim() || DEFAULT_OPENAI_STT_MODEL,
      language: draft.sttLanguage.trim() || 'zh',
      volcengineAppId: draft.sttVolcAppId.trim(),
      volcengineResourceId: draft.sttVolcResourceId.trim() || DEFAULT_VOLCENGINE_STT_RESOURCE_ID
    }
  }), [draft]);

  const validateDraft = useCallback((): VoiceFieldErrorKey | null => {
    const errors: Partial<Record<VoiceFieldErrorKey, string>> = {};
    const hasVolcKey = Boolean(draft.volcAccessToken.trim() || (saved.volcengine.hasAccessToken && !draft.clearVolcToken));
    const hasOpenaiKey = Boolean(draft.openaiApiKey.trim() || (saved.openai.hasApiKey && !draft.clearOpenaiKey));

    if (draft.enabled && draft.ttsProvider === 'volcengine') {
      if (draft.volcAuthMode === 'app-access' && !draft.volcAppId.trim()) {
        errors['voice-volc-appid'] = L('请填写火山引擎 AppID', 'Please enter your Volcengine AppID');
      }
      if (!hasVolcKey) {
        errors['voice-volc-key'] = draft.volcAuthMode === 'api-key'
          ? L('请填写火山引擎 API Key', 'Please enter your Volcengine API Key')
          : L('请填写火山引擎 Access Token', 'Please enter your Volcengine Access Token');
      }
    }
    if (draft.ttsProvider === 'volcengine' && draft.volcBaseUrl.trim() && !isValidHttpUrl(draft.volcBaseUrl)) {
      errors['voice-volc-url'] = L('请输入合法的 http:// 或 https:// 地址', 'Enter a valid http:// or https:// URL');
      setVolcAdvancedOpen(true);
    }

    if (draft.enabled && draft.ttsProvider === 'openai' && !hasOpenaiKey) {
      errors['voice-openai-key'] = L('请填写 OpenAI 兼容接口的 API Key', 'Please enter your OpenAI-compatible API Key');
    }
    if (draft.ttsProvider === 'openai' && draft.openaiBaseUrl.trim() && !isValidHttpUrl(draft.openaiBaseUrl)) {
      errors['voice-openai-url'] = L('请输入合法的 http:// 或 https:// 地址', 'Enter a valid http:// or https:// URL');
      setOpenaiAdvancedOpen(true);
    }

    if ((draft.sttProvider === 'openai' || draft.sttProvider === 'volcengine') && draft.sttBaseUrl.trim() && !isValidHttpUrl(draft.sttBaseUrl)) {
      errors['voice-stt-url'] = L('请输入合法的 http:// 或 https:// 地址', 'Enter a valid http:// or https:// URL');
      setSttAdvancedOpen(true);
    }

    setFieldErrors(errors);
    const firstKey = (Object.keys(errors) as VoiceFieldErrorKey[])[0] ?? null;
    if (firstKey) {
      focusInvalidField({ fieldId: firstKey, root: rootRef.current });
      setFeedback({ ok: false, message: errors[firstKey]! });
    }
    return firstKey;
  }, [draft, saved.openai.hasApiKey, saved.volcengine.hasAccessToken, L]);

  const saveMutation = useMutation({
    mutationFn: () => api.saveVoiceConfig(buildSavePayload()),
    onSuccess: result => {
      queryClient.setQueryData(['voice-config'], result);
      setLiveLocalModels(result.localModels);
      userTouchedRef.current = false;
      setFieldErrors({});
      setDraft(toDraft(result.config));
      setHydrated(true);
      voicePlaybackController.setVoiceProfileFingerprint(
        `${result.config.ttsProvider}:${result.config.local.ttsModelId}:${result.config.local.ttsSpeakerId}:${result.config.volcengine.speaker}:${result.config.openai.voice}:${result.config.speed}`
      );
      setFeedback({
        ok: true,
        message: L('语音设置已保存并立即生效。', 'Voice settings saved and active.')
      });
    },
    onError: error => {
      setFeedback({
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  const handleSave = useCallback(async () => {
    if (validateDraft()) return;
    await saveMutation.mutateAsync();
  }, [saveMutation, validateDraft]);

  const handleReset = useCallback(() => {
    userTouchedRef.current = false;
    setFieldErrors({});
    setDraft(baseline);
    setFeedback(undefined);
    setCheckResult(null);
  }, [baseline]);

  useSettingsDirtyGuard('voice-settings', {
    dirty,
    saving: saveMutation.isPending,
    label: L('语音对话设置', 'Voice Settings'),
    onSave: handleSave,
    onDiscard: handleReset
  });

  const handleDownloadModels = async (modelIds?: string[]) => {
    const key = modelIds?.join(',') || 'bundle';
    setBusyModelAction(key);
    setFeedback(undefined);
    try {
      const snap = await api.downloadVoiceLocalModels({
        ...(modelIds && modelIds.length === 1 ? { modelId: modelIds[0] } : { modelIds }),
        mirror: draft.localDownloadMirror
      });
      setLiveLocalModels(snap);
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusyModelAction(null);
    }
  };

  const handleCancelDownload = async (modelId: string) => {
    setBusyModelAction(`cancel:${modelId}`);
    try {
      const snap = await api.cancelVoiceLocalModelDownload(modelId);
      setLiveLocalModels(snap);
      void queryClient.invalidateQueries({ queryKey: ['voice-config'] });
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusyModelAction(null);
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setBusyModelAction(`delete:${modelId}`);
    try {
      const snap = await api.deleteVoiceLocalModel(modelId);
      setLiveLocalModels(snap);
      void queryClient.invalidateQueries({ queryKey: ['voice-config'] });
      setFeedback({ ok: true, message: L('已清理本地模型文件。', 'Local model files removed.') });
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusyModelAction(null);
    }
  };

  const handleCheckLocalModels = async () => {
    setCheckingModels(true);
    setFeedback(undefined);
    try {
      const snap = await api.checkVoiceLocalModels();
      setLiveLocalModels(snap);
      void queryClient.invalidateQueries({ queryKey: ['voice-config'] });
      setFeedback({
        ok: snap.allRecommendedReady,
        message: snap.allRecommendedReady
          ? L('内置语音识别与播报模型均已检测就绪，可离线使用。', 'Built-in STT and TTS models are verified and ready offline.')
          : L('已刷新本地模型状态，未就绪的模型可一键下载。', 'Refreshed local model status. Download any missing model below.')
      });
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setCheckingModels(false);
    }
  };

  const handleConnectivityCheck = async () => {
    if (draft.enabled && validateDraft()) return;
    setCheckingConn(true);
    setFeedback(undefined);
    setCheckResult(null);
    try {
      const res = await api.checkVoiceConnectivity({
        locale,
        draft: buildSavePayload()
      });
      setCheckResult(res);
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setCheckingConn(false);
    }
  };

  const handleTestVoice = async () => {
    if (testing) {
      stopTestAudio();
      return;
    }
    if (draft.ttsProvider !== 'local' && validateDraft()) return;
    setFeedback(undefined);
    setTesting(true);
    const controller = new AbortController();
    testAbortRef.current = controller;
    try {
      const blob = await api.testVoiceTts({
        locale,
        draft: buildSavePayload()
      }, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      testUrlRef.current = url;
      const audio = new Audio(url);
      testAudioRef.current = audio;
      audio.onended = () => stopTestAudio();
      audio.onerror = () => {
        stopTestAudio();
        setFeedback({ ok: false, message: L('试听播放失败，请检查浏览器音频权限。', 'Preview playback failed. Check browser audio permissions.') });
      };
      await audio.play();
      setFeedback({ ok: true, message: L('正在试听当前音色…', 'Playing voice preview…') });
    } catch (error) {
      if (!controller.signal.aborted) {
        stopTestAudio();
        setFeedback({
          ok: false,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };

  const serviceModeOptions = useMemo(() => [
    { value: 'local' as const, label: L('内置本地', 'Built-in Local'), icon: <Cpu size={13}/> },
    { value: 'volcengine' as const, label: L('火山引擎豆包', 'Volcengine Doubao'), icon: <Cloud size={13}/> },
    { value: 'openai' as const, label: L('OpenAI 兼容', 'OpenAI-Compatible'), icon: <Cloud size={13}/> }
  ], [L]);

  const handleProviderSwitch = (nextProvider: VoiceTtsProvider) => {
    if (nextProvider === 'local') {
      patch({
        ttsProvider: 'local',
        sttProvider: draft.sttProvider === 'none' ? 'local' : draft.sttProvider
      });
      return;
    }
    if (nextProvider === 'volcengine') {
      patch({
        ttsProvider: 'volcengine',
        ...(draft.volcReuseKeyForStt && draft.sttProvider === 'none'
          ? { sttProvider: 'volcengine', sttBaseUrl: DEFAULT_VOLCENGINE_STT_URL }
          : {})
      });
      return;
    }
    patch({ ttsProvider: 'openai' });
  };

  const localSpeakerOptions = useMemo(() => localSpeakerPresets.map(p => ({
    value: String(p.id),
    label: locale === 'en-US' ? p.labelEn : p.labelZh
  })), [localSpeakerPresets, locale]);

  const volcSpeakerOptions = useMemo(() => [
    ...volcPresets.map(p => ({
      value: p.id,
      label: locale === 'en-US' ? p.labelEn : p.labelZh
    })),
    ...(volcPresets.some(p => p.id === draft.volcSpeaker)
      ? []
      : [{ value: draft.volcSpeaker, label: `${L('自定义', 'Custom')} · ${draft.volcSpeaker}` }])
  ], [volcPresets, locale, draft.volcSpeaker, L]);

  const openaiVoiceOptions = useMemo(() => [
    ...openaiPresets.map(p => ({
      value: p.id,
      label: locale === 'en-US' ? p.labelEn : p.labelZh
    })),
    ...(openaiPresets.some(p => p.id === draft.openaiVoice)
      ? []
      : [{ value: draft.openaiVoice, label: `${L('自定义', 'Custom')} · ${draft.openaiVoice}` }])
  ], [openaiPresets, locale, draft.openaiVoice, L]);

  const silenceOptions = useMemo(() => {
    const base = silencePresets.map(p => ({
      value: String(p.ms),
      label: locale === 'en-US' ? p.labelEn : p.labelZh
    }));
    if (!silencePresets.some(p => p.ms === draft.silenceCommitMs)) {
      base.push({
        value: String(draft.silenceCommitMs),
        label: L(`${(draft.silenceCommitMs / 1000).toFixed(1)} 秒`, `${(draft.silenceCommitMs / 1000).toFixed(1)}s`)
      });
    }
    return base;
  }, [silencePresets, locale, draft.silenceCommitMs, L]);

  const sensitivityOptions = useMemo(() => [
    { value: 'sensitive' as const, label: L('灵敏', 'Sensitive') },
    { value: 'balanced' as const, label: L('均衡', 'Balanced') },
    { value: 'conservative' as const, label: L('防误触', 'Strict') }
  ], [L]);

  const interruptPolicyOptions = useMemo(() => [
    { value: 'interrupt' as const, label: L('打断当前', 'Interrupt') },
    { value: 'queue' as const, label: L('排队等待', 'Queue') }
  ], [L]);

  const volcAuthOptions = useMemo(() => [
    { value: 'api-key' as const, label: L('单 API Key（新版推荐）', 'Single API Key (Recommended)') },
    { value: 'app-access' as const, label: L('AppID + Access Token（旧版）', 'AppID + Access Token (Legacy)') }
  ], [L]);

  const codeBlockOptions = useMemo(() => [
    { value: 'brief' as const, label: L('简短提示（播报「代码已输出在屏幕上」）', 'Brief cue ("Code shown on screen")') },
    { value: 'skip' as const, label: L('静默跳过代码块与表格', 'Skip code blocks & tables silently') }
  ], [L]);

  const sttProviderOptions = useMemo(() => [
    { value: 'local' as const, label: L('内置本地 SenseVoice（离线免费）', 'Built-in Local SenseVoice (Offline Free)') },
    { value: 'volcengine' as const, label: L('火山引擎极速语音识别', 'Volcengine Flash ASR') },
    { value: 'openai' as const, label: L('OpenAI 兼容语音识别', 'OpenAI-Compatible Transcription') },
    { value: 'none' as const, label: L('仅浏览器识别 / 系统语音输入法', 'Browser Speech / System Voice IME Only') }
  ], [L]);

  const mirrorOptions = useMemo(() => [
    { value: 'auto' as const, label: L('自动容错（优先直连，失败切镜像）', 'Auto failover (Direct then mirror)') },
    { value: 'github' as const, label: L('GitHub 直连优先', 'GitHub direct first') },
    { value: 'ghproxy' as const, label: L('加速镜像优先', 'Mirror proxy first') }
  ], [L]);

  const localTtsReady = localModels.runtime.ready
    && localModels.models.some(m => m.id === draft.localTtsModelId && m.status === 'ready');

  const statusTone = saved.enabled ? (saved.ttsConfigured ? 'ok' : 'warn') : 'neutral';
  const statusText = saved.enabled
    ? (saved.ttsConfigured
      ? L('已就绪', 'Ready')
      : saved.ttsProvider === 'local'
        ? L('待下载模型', 'Model Needed')
        : L('待填密钥', 'Key Needed'))
    : L('未启用', 'Off');

  const renderLocalModelRow = (model: LocalVoiceModelState) => {
    const isWorking = model.status === 'downloading' || model.status === 'extracting';
    const isReady = model.status === 'ready' && localModels.runtime.ready;
    const isBusy = busyModelAction === model.id || busyModelAction === `cancel:${model.id}` || busyModelAction === `delete:${model.id}`;
    const speedLabel = formatSpeed(model.speedBytesPerSec);

    const phaseText = model.phase === 'runtime'
      ? L('正在准备本地推理引擎…', 'Installing local voice engine…')
      : model.phase === 'extracting'
        ? L('正在解压模型…', 'Extracting model…')
        : model.phase === 'verifying'
          ? L('正在校验文件…', 'Verifying files…')
          : model.status === 'downloading'
            ? `${model.percent}% · ${formatBytesMb(model.downloadedBytes)} / ${formatBytesMb(model.totalBytes)}${speedLabel ? ` · ${speedLabel}` : ''}`
            : model.status === 'error'
              ? (model.error || L('下载失败，可点击重试', 'Download failed — retry below'))
              : isReady
                ? L(`已就绪 · ${formatBytesMb(model.installedBytes)}`, `Ready · ${formatBytesMb(model.installedBytes)}`)
                : L(`未下载 · 约 ${formatBytesMb(model.approxBytes)}`, `Not installed · ~${formatBytesMb(model.approxBytes)}`);

    return (
      <div
        key={model.id}
        data-testid={`voice-local-model-${model.kind}`}
        className="space-y-2 py-3 first:pt-1 last:pb-1"
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[12.5px] font-medium text-zinc-900">
                {locale === 'en-US' ? model.nameEn : model.nameZh}
              </span>
              <SettingsStatusPill
                tone={isReady ? 'ok' : isWorking ? 'info' : model.status === 'error' ? 'error' : 'neutral'}
                size="xs"
              >
                {model.kind === 'stt' ? L('语音识别', 'STT') : L('语音播报', 'TTS')}
                {' · '}
                {isReady
                  ? L('已就绪', 'Ready')
                  : isWorking
                    ? L('下载中', 'Installing')
                    : model.status === 'error'
                      ? L('失败', 'Error')
                      : L('未下载', 'Not installed')}
              </SettingsStatusPill>
            </div>
            <p className={`mt-0.5 text-[11.5px] leading-4 ${model.status === 'error' ? 'text-red-600' : 'text-zinc-500'}`}>
              {phaseText}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isWorking ? (
              <button
                type="button"
                data-testid={`voice-model-cancel-${model.kind}`}
                disabled={isBusy}
                onClick={() => void handleCancelDownload(model.id)}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
              >
                <X size={12}/>
                <span>{L('取消', 'Cancel')}</span>
              </button>
            ) : isReady ? (
              <button
                type="button"
                data-testid={`voice-model-delete-${model.kind}`}
                disabled={isBusy}
                onClick={() => void handleDeleteModel(model.id)}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-600 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
              >
                <Trash2 size={11.5}/>
                <span>{L('清理', 'Remove')}</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid={`voice-model-download-${model.kind}`}
                disabled={isBusy}
                onClick={() => void handleDownloadModels([model.id])}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {model.status === 'error' ? <RefreshCw size={11.5}/> : <Download size={11.5}/>}
                <span>{model.status === 'error' ? L('重试', 'Retry') : L('下载', 'Download')}</span>
              </button>
            )}
          </div>
        </div>

        {isWorking && (
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={model.percent}
            className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/80"
          >
            <div
              className="h-full origin-left bg-accent transition-transform duration-150"
              style={{ transform: `scaleX(${Math.max(0.03, model.percent / 100)})` }}
            />
          </div>
        )}
      </div>
    );
  };

  const totalPackBytes = localModels.models.reduce((sum, m) => sum + m.approxBytes, 0);

  return (
    <div ref={rootRef} className={flat ? 'space-y-4' : 'mx-auto max-w-2xl space-y-4'} data-testid="voice-settings-panel">
      {/* 1. Master enable + Service Mode Picker + Focused Provider Setup */}
      <SettingsCard className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Volume2 size={15} className="shrink-0 text-zinc-600"/>
              <span className="text-[13.5px] font-semibold text-zinc-900">
                {L('启用语音对话', 'Enable Voice Conversation')}
              </span>
              <SettingsStatusPill tone={statusTone} size="xs">
                {statusText}
              </SettingsStatusPill>
            </div>
            <p className="mt-1 text-[12px] leading-5 text-zinc-500">
              {L(
                '全程免手连续收音与流式播报，随时开口打断；支持离线本地模型或云端语音服务。',
                'Hands-free continuous listening and spoken replies with natural barge-in. Works offline with local models or with cloud providers.'
              )}
            </p>
          </div>
          <div className="shrink-0 pt-0.5">
            <Switch
              checked={draft.enabled}
              onChange={checked => patch({ enabled: checked })}
              className="shrink-0"
              aria-label={L('启用语音对话开关', 'Toggle voice conversation')}
            />
          </div>
        </div>

        <div className="border-t border-zinc-100 pt-3.5" data-settings-field="voice-tts-provider">
          <div className="mb-2 flex items-center justify-between gap-2">
            <label className={labelClass}>{L('语音引擎来源', 'Voice Engine')}</label>
            <span className="text-[11.5px] text-zinc-400">
              {draft.ttsProvider === 'local'
                ? L('无需密钥，按需下载到本地', 'No API key — downloads on demand')
                : L('使用云端语音服务', 'Uses cloud voice service')}
            </span>
          </div>
          <SlidingSegmented<VoiceTtsProvider>
            value={draft.ttsProvider}
            options={serviceModeOptions}
            onChange={handleProviderSwitch}
            ariaLabel={L('选择语音引擎来源', 'Select voice engine')}
            size="sm"
            className="w-full"
          />
        </div>

        {/* Mode A: Built-in Local Models (On-Demand Download) */}
        {draft.ttsProvider === 'local' && (
          <div className="space-y-3 border-t border-zinc-100 pt-3.5" data-testid="voice-local-models-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-zinc-800">
                  {L('内置轻量语音包（按需下载）', 'Built-in Compact Voice Pack (On-Demand)')}
                </p>
                <p className="mt-0.5 text-[11.5px] text-zinc-500">
                  {localModels.allRecommendedReady
                    ? L(`模型已全部就绪，占用 ${formatBytesMb(localModels.totalInstalledBytes)}`, `All models ready · ${formatBytesMb(localModels.totalInstalledBytes)} on disk`)
                    : L(`模型仅缓存在本地用户目录，不占安装包体积（合计约 ${formatBytesMb(totalPackBytes)}）`, `Cached locally in your user folder (~${formatBytesMb(totalPackBytes)} total)`)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid="voice-local-check-button"
                  disabled={checkingModels || hasActiveDownloads}
                  onClick={() => void handleCheckLocalModels()}
                  className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50"
                >
                  {checkingModels ? <Spinner size={11} label={L('检测中', 'Checking')}/> : <ShieldCheck size={12}/>}
                  <span>{L('检测就绪', 'Verify')}</span>
                </button>
                {!localModels.allRecommendedReady && !hasActiveDownloads && (
                  <button
                    type="button"
                    data-testid="voice-local-download-all"
                    disabled={busyModelAction !== null}
                    onClick={() => void handleDownloadModels()}
                    className="ui-press inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <Download size={12}/>
                    <span>{L('一键下载全部', 'Download All')}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="divide-y divide-zinc-100 rounded-xl border border-zinc-200/80 bg-zinc-50/45 px-3 py-1">
              {localModels.models.map(renderLocalModelRow)}
            </div>

            {localModels.runtime.error && (
              <p className="flex items-start gap-1.5 text-[11.5px] text-red-600">
                <AlertTriangle size={12} className="mt-0.5 shrink-0"/>
                <span>{localModels.runtime.error}</span>
              </p>
            )}

            <div className="max-w-sm">
              <div className="flex h-5 items-center">
                <label className={labelClass}>{L('本地播报音色', 'Local Voice')}</label>
              </div>
              <div className="mt-1.5">
                <CompactSelect
                  size="sm"
                  value={String(draft.localTtsSpeakerId)}
                  options={localSpeakerOptions}
                  placeholder={L('选择本地音色', 'Select local voice')}
                  disabledText={L('暂无音色', 'No voices')}
                  onChange={value => patch({ localTtsSpeakerId: Number(value) })}
                />
              </div>
            </div>
          </div>
        )}

        {/* Mode B: Volcengine Doubao (1-Step Simplified Guide) */}
        {draft.ttsProvider === 'volcengine' && (
          <div className="space-y-3.5 border-t border-zinc-100 pt-3.5" data-testid="voice-volcengine-section">
            <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-zinc-800">
                  {L('快速上手：只需一个 API Key 即可跑通', 'Quick Setup: Just One API Key')}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={VOLCENGINE_CONSOLE_LINKS.ttsService}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium text-accent hover:underline"
                  >
                    <span>{L('开通语音合成 2.0', 'Enable TTS 2.0')}</span>
                    <ExternalLink size={11}/>
                  </a>
                  <a
                    href={VOLCENGINE_CONSOLE_LINKS.appList}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium text-accent hover:underline"
                  >
                    <span>{L('获取 API Key', 'Get API Key')}</span>
                    <ExternalLink size={11}/>
                  </a>
                </div>
              </div>
              <p className="mt-1 text-[11.5px] leading-5 text-zinc-500">
                {L(
                  '打开火山引擎控制台开通「豆包语音合成 2.0」，复制新版 API Key 粘贴到下方即可，无需手填地址或资源 ID。',
                  'Enable Doubao TTS 2.0 in Volcengine Console and paste a single API Key below. Endpoint and resource defaults are preconfigured.'
                )}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {draft.volcAuthMode === 'app-access' && (
                <div data-validation-field="voice-volc-appid">
                  <div className="flex h-5 items-center">
                    <label className={labelClass}>
                      {L('AppID', 'AppID')}
                      {draft.enabled && <RequiredMark/>}
                    </label>
                  </div>
                  <Input
                    className="mt-1.5"
                    status={fieldErrors['voice-volc-appid'] ? 'error' : undefined}
                    value={draft.volcAppId}
                    onChange={e => patch({ volcAppId: e.target.value }, 'voice-volc-appid')}
                    placeholder="1234567890"
                  />
                  <InlineFieldError message={fieldErrors['voice-volc-appid']}/>
                </div>
              )}

              <div data-settings-field="voice-api-key" data-validation-field="voice-volc-key">
                <div className="flex h-5 items-center justify-between gap-2">
                  <label className={labelClass}>
                    {draft.volcAuthMode === 'api-key' ? L('火山引擎 API Key', 'Volcengine API Key') : L('Access Token', 'Access Token')}
                    {draft.enabled && <RequiredMark/>}
                  </label>
                  {saved.volcengine.hasAccessToken && !draft.clearVolcToken && (
                    <button
                      type="button"
                      onClick={() => patch({ volcAccessToken: '', clearVolcToken: true }, 'voice-volc-key')}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-red-600"
                    >
                      <Trash2 size={11}/>
                      {L('清除', 'Clear')}
                    </button>
                  )}
                </div>
                <Input.Password
                  className="mt-1.5"
                  status={fieldErrors['voice-volc-key'] ? 'error' : undefined}
                  value={draft.volcAccessToken}
                  onChange={e => patch({ volcAccessToken: e.target.value, clearVolcToken: false }, 'voice-volc-key')}
                  placeholder={
                    saved.volcengine.hasAccessToken && !draft.clearVolcToken
                      ? L(`已保存（${saved.volcengine.maskedAccessToken ?? '••••'}），留空沿用`, `Saved (${saved.volcengine.maskedAccessToken ?? '••••'}), leave blank to keep`)
                      : L('粘贴火山引擎 API Key', 'Paste Volcengine API Key')
                  }
                />
                <InlineFieldError message={fieldErrors['voice-volc-key']}/>
              </div>

              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('豆包音色', 'Doubao Voice')}</label>
                </div>
                <div className="mt-1.5">
                  <CompactSelect
                    size="sm"
                    value={draft.volcSpeaker}
                    options={volcSpeakerOptions}
                    placeholder={L('选择豆包音色', 'Select Doubao voice')}
                    disabledText={L('暂无音色', 'No voices')}
                    onChange={value => {
                      const matched = volcPresets.find(p => p.id === value);
                      patch({
                        volcSpeaker: value,
                        ...(matched?.resourceId ? { volcResourceId: matched.resourceId } : {})
                      });
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-0.5">
              <div className="min-w-0">
                <p className="text-[12.5px] text-zinc-700">{L('同时使用此 Key 进行语音识别', 'Also use this Key for speech recognition')}</p>
                <p className="text-[11.5px] text-zinc-400">{L('免去重复粘贴，开启后自动接入火山极速识别', 'Skip pasting a second key for Volcengine Flash ASR')}</p>
              </div>
              <Switch
                size="small"
                className="shrink-0"
                checked={draft.volcReuseKeyForStt && draft.sttProvider === 'volcengine'}
                onChange={checked => patch({
                  volcReuseKeyForStt: checked,
                  sttProvider: checked ? 'volcengine' : 'local',
                  ...(checked ? { sttBaseUrl: DEFAULT_VOLCENGINE_STT_URL } : {})
                })}
                aria-label={L('同时使用此 Key 进行语音识别', 'Reuse key for speech recognition')}
              />
            </div>

            <SettingsDisclosureSection
              groupId="voice-volc-advanced"
              open={volcAdvancedOpen}
              onOpenChange={setVolcAdvancedOpen}
              title={L('高级连接与旧版鉴权', 'Advanced Connection & Legacy Auth')}
              description={L('仅在需要切换新加坡节点、旧版 AppID+Token 或自定义音色 ID 时展开', 'Expand only for Singapore endpoint, legacy AppID+Token, or custom speaker IDs')}
              summaryChips={[
                draft.volcAuthMode === 'api-key' ? L('单 Key', 'Single Key') : 'AppID+Token',
                draft.volcBaseUrl.includes('bytepluses') ? L('新加坡节点', 'Singapore') : L('中国区节点', 'China')
              ]}
            >
              <div className="space-y-3 pt-1">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('鉴权模式', 'Auth Mode')}</label>
                    </div>
                    <div className="mt-1.5">
                      <CompactSelect
                        size="sm"
                        value={draft.volcAuthMode}
                        options={volcAuthOptions}
                        placeholder={L('选择鉴权模式', 'Select auth mode')}
                        disabledText={L('不可用', 'Unavailable')}
                        onChange={value => patch({ volcAuthMode: value as VoiceVolcengineAuthMode })}
                      />
                    </div>
                  </div>
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('Resource ID', 'Resource ID')}</label>
                    </div>
                    <Input
                      className="mt-1.5"
                      value={draft.volcResourceId}
                      onChange={e => patch({ volcResourceId: e.target.value })}
                      placeholder="seed-tts-2.0"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('自定义音色 ID', 'Custom Speaker ID')}</label>
                    </div>
                    <Input
                      className="mt-1.5"
                      value={draft.volcSpeaker}
                      onChange={e => patch({ volcSpeaker: e.target.value })}
                      placeholder={DEFAULT_VOLCENGINE_SPEAKER}
                    />
                  </div>
                  <div data-validation-field="voice-volc-url">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <label className={labelClass}>{L('服务端点', 'Endpoint URL')}</label>
                      {volcEndpoints.length > 0 && (
                        <div className="flex gap-1">
                          {volcEndpoints.map(ep => (
                            <button
                              key={ep.id}
                              type="button"
                              onClick={() => patch({ volcBaseUrl: ep.url }, 'voice-volc-url')}
                              className={`rounded-md border px-1.5 py-px text-[10.5px] font-medium transition-colors ${
                                draft.volcBaseUrl.trim() === ep.url
                                  ? 'border-accent bg-accent text-accent-fg'
                                  : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300'
                              }`}
                            >
                              {ep.id === 'sg' ? L('新加坡', 'Singapore') : L('中国区', 'China')}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <Input
                      className="mt-1.5"
                      status={fieldErrors['voice-volc-url'] ? 'error' : undefined}
                      value={draft.volcBaseUrl}
                      onChange={e => patch({ volcBaseUrl: e.target.value }, 'voice-volc-url')}
                      placeholder={DEFAULT_VOLCENGINE_TTS_URL}
                    />
                    <InlineFieldError message={fieldErrors['voice-volc-url']}/>
                  </div>
                </div>
              </div>
            </SettingsDisclosureSection>
          </div>
        )}

        {/* Mode C: OpenAI-Compatible */}
        {draft.ttsProvider === 'openai' && (
          <div className="space-y-3.5 border-t border-zinc-100 pt-3.5" data-testid="voice-openai-section">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div data-settings-field="voice-api-key" data-validation-field="voice-openai-key">
                <div className="flex h-5 items-center justify-between">
                  <label className={labelClass}>
                    {L('API Key', 'API Key')}
                    {draft.enabled && <RequiredMark/>}
                  </label>
                  {saved.openai.hasApiKey && !draft.clearOpenaiKey && (
                    <button
                      type="button"
                      onClick={() => patch({ openaiApiKey: '', clearOpenaiKey: true }, 'voice-openai-key')}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-red-600"
                    >
                      <Trash2 size={11}/>
                      {L('清除', 'Clear')}
                    </button>
                  )}
                </div>
                <Input.Password
                  className="mt-1.5"
                  status={fieldErrors['voice-openai-key'] ? 'error' : undefined}
                  value={draft.openaiApiKey}
                  onChange={e => patch({ openaiApiKey: e.target.value, clearOpenaiKey: false }, 'voice-openai-key')}
                  placeholder={
                    saved.openai.hasApiKey && !draft.clearOpenaiKey
                      ? L(`已保存（${saved.openai.maskedApiKey ?? '••••'}），留空沿用`, `Saved (${saved.openai.maskedApiKey ?? '••••'}), leave blank to keep`)
                      : 'sk-...'
                  }
                />
                <InlineFieldError message={fieldErrors['voice-openai-key']}/>
              </div>

              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('音色', 'Voice')}</label>
                </div>
                <div className="mt-1.5">
                  <CompactSelect
                    size="sm"
                    value={draft.openaiVoice}
                    options={openaiVoiceOptions}
                    placeholder={L('选择音色', 'Select voice')}
                    disabledText={L('暂无音色', 'No voices')}
                    onChange={value => patch({ openaiVoice: value })}
                  />
                </div>
              </div>
            </div>

            <SettingsDisclosureSection
              groupId="voice-openai-advanced"
              open={openaiAdvancedOpen}
              onOpenChange={setOpenaiAdvancedOpen}
              title={L('自定义接口地址与模型名', 'Custom Base URL & Model')}
              description={L('对接中转站或自建兼容服务时展开修改', 'Expand to point at a proxy or custom OpenAI-compatible server')}
              summaryChips={[draft.openaiModel || DEFAULT_OPENAI_TTS_MODEL]}
            >
              <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                <div data-validation-field="voice-openai-url">
                  <div className="flex h-5 items-center">
                    <label className={labelClass}>{L('接口地址（Base URL）', 'Base URL')}</label>
                  </div>
                  <Input
                    className="mt-1.5"
                    status={fieldErrors['voice-openai-url'] ? 'error' : undefined}
                    value={draft.openaiBaseUrl}
                    onChange={e => patch({ openaiBaseUrl: e.target.value }, 'voice-openai-url')}
                    placeholder={DEFAULT_OPENAI_TTS_BASE_URL}
                  />
                  <InlineFieldError message={fieldErrors['voice-openai-url']}/>
                </div>
                <div>
                  <div className="flex h-5 items-center">
                    <label className={labelClass}>{L('模型名', 'Model')}</label>
                  </div>
                  <Input
                    className="mt-1.5"
                    value={draft.openaiModel}
                    onChange={e => patch({ openaiModel: e.target.value })}
                    placeholder={DEFAULT_OPENAI_TTS_MODEL}
                  />
                </div>
              </div>
            </SettingsDisclosureSection>
          </div>
        )}

        {/* Action Strip: Connectivity Check + Preview Voice */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-zinc-100 pt-3">
          <button
            type="button"
            data-testid="voice-check-button"
            disabled={checkingConn}
            onClick={() => void handleConnectivityCheck()}
            className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50"
          >
            {checkingConn ? <Spinner size={11} label={L('检测中', 'Checking')}/> : <ShieldCheck size={13}/>}
            <span>{L('连通性自检', 'Check Connection')}</span>
          </button>

          <button
            type="button"
            data-testid="voice-test-button"
            disabled={draft.ttsProvider === 'local' && !localTtsReady && !testing}
            onClick={() => void handleTestVoice()}
            className={`ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              testing
                ? 'border-accent/30 bg-accent-soft text-accent'
                : 'border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-50'
            }`}
          >
            {testing ? <Square size={10} fill="currentColor"/> : <Play size={10} fill="currentColor"/>}
            <span>{testing ? L('停止试听', 'Stop Preview') : L('试听声音', 'Test Voice')}</span>
          </button>
        </div>

        {checkResult && (
          <div
            role="status"
            data-testid="voice-check-result"
            className={`space-y-1 rounded-lg border px-3 py-2 text-[12px] ${
              checkResult.ok
                ? 'border-emerald-200/85 bg-emerald-50 text-emerald-700'
                : 'border-amber-200/85 bg-amber-50 text-amber-800'
            }`}
          >
            <div className="flex items-start gap-1.5">
              {checkResult.tts.ready ? <CheckCircle2 size={13.5} className="mt-0.5 shrink-0"/> : <AlertTriangle size={13.5} className="mt-0.5 shrink-0"/>}
              <span>
                <strong>{L('语音播报：', 'Output: ')}</strong>
                {locale === 'en-US' ? checkResult.tts.messageEn : checkResult.tts.messageZh}
              </span>
            </div>
            <div className="flex items-start gap-1.5">
              {checkResult.stt.ready ? <CheckCircle2 size={13.5} className="mt-0.5 shrink-0"/> : <AlertTriangle size={13.5} className="mt-0.5 shrink-0"/>}
              <span>
                <strong>{L('语音识别：', 'Input: ')}</strong>
                {locale === 'en-US' ? checkResult.stt.messageEn : checkResult.stt.messageZh}
              </span>
            </div>
          </div>
        )}

        {feedback && (
          <div
            role="status"
            className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] ${
              feedback.ok
                ? 'border-emerald-200/85 bg-emerald-50 text-emerald-700'
                : 'border-red-200/85 bg-red-50 text-red-700'
            }`}
          >
            {feedback.ok ? <Check size={14} className="mt-0.5 shrink-0"/> : <AlertTriangle size={14} className="mt-0.5 shrink-0"/>}
            <span className="min-w-0 break-words">{feedback.message}</span>
          </div>
        )}
      </SettingsCard>

      {/* 2. Hands-Free Call Rhythm & Playback (Clean macOS-style SettingsGroup, zero nested cards) */}
      <SettingsGroup title={L('通话节奏与听感', 'Call Rhythm & Playback')}>
        <SettingsRow
          title={L('免手连续通话', 'Hands-free Continuous Call')}
          description={L('说完自动发出并保持持续收音，播报时直接开口就能打断，挂断前无需反复点按钮', 'Stay listening across turns with live barge-in until you explicitly hang up')}
          control={(
            <Switch
              size="small"
              className="shrink-0"
              checked={draft.handsFree}
              onChange={checked => patch({ handsFree: checked })}
              aria-label={L('免手连续通话开关', 'Toggle hands-free continuous call')}
            />
          )}
        />

        <SettingsRow
          title={L('停顿防截断等待', 'Pause Tolerance Before Sending')}
          description={L('思考换气时的静音等待窗口，拉长后边想边说不易被拦腰截断', 'Wait longer during brief thinking pauses before auto-sending')}
          control={(
            <div className="w-48">
              <CompactSelect
                size="sm"
                value={String(draft.silenceCommitMs)}
                options={silenceOptions}
                placeholder={L('选择停顿时长', 'Select pause window')}
                disabledText={L('不可用', 'Unavailable')}
                onChange={value => patch({ silenceCommitMs: Number(value) })}
              />
            </div>
          )}
        />

        <SettingsRow
          title={L('开口打断灵敏度', 'Voice Barge-in Sensitivity')}
          description={L('播报中途开口插话的触发难易度', 'How easily speaking interrupts active playback')}
          control={(
            <SlidingSegmented<VoiceBargeInSensitivity>
              size="xs"
              value={draft.bargeInSensitivity}
              options={sensitivityOptions}
              onChange={val => patch({ bargeInSensitivity: val })}
              ariaLabel={L('开口打断灵敏度', 'Barge-in sensitivity')}
            />
          )}
        />

        <SettingsRow
          title={L('思考与执行时播报进度提示', 'Spoken Progress Updates')}
          description={L('思考或调用工具超过 2.5 秒时轻声提示「好，我查一下」「还在处理中」', 'Play brief reassuring updates when thinking or running tools takes over 2.5s')}
          control={(
            <Switch
              size="small"
              className="shrink-0"
              checked={draft.progressFeedback}
              onChange={checked => patch({ progressFeedback: checked })}
              aria-label={L('进度语音提示开关', 'Toggle spoken progress updates')}
            />
          )}
        />

        <SettingsRow
          title={L('忙碌时开口插话方式', 'When Speaking While Busy')}
          description={L('助手仍在处理上一轮任务时，新说的话是直接打断还是排队等待', 'Choose whether new speech interrupts the running task or queues behind it')}
          control={(
            <SlidingSegmented<VoiceInterruptPolicy>
              size="xs"
              value={draft.interruptPolicy}
              options={interruptPolicyOptions}
              onChange={val => patch({ interruptPolicy: val })}
              ariaLabel={L('忙碌时插话方式', 'Interrupt policy when busy')}
            />
          )}
        />

        <SettingsRow
          fieldId="voice-speed"
          title={L('播报语速', 'Speech Speed')}
          control={(
            <div className="flex items-center gap-0.5">
              {[0.9, 1.0, 1.15, 1.3].map(preset => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => patch({ speed: preset })}
                  className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums transition-colors ${
                    Math.abs(draft.speed - preset) < 0.03
                      ? 'bg-accent font-medium text-accent-fg'
                      : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'
                  }`}
                >
                  {preset.toFixed(preset === 1.15 ? 2 : 1)}x
                </button>
              ))}
              <span className="ml-1 font-mono text-[11.5px] font-medium text-zinc-700 tabular-nums">{draft.speed.toFixed(2)}x</span>
            </div>
          )}
        >
          <div className="pt-1">
            <Slider
              min={0.6}
              max={1.8}
              step={0.05}
              value={draft.speed}
              tooltip={{ formatter: val => `${(val ?? 1).toFixed(2)}x` }}
              ariaLabelForHandle={L('播报语速', 'Speech Speed')}
              onChange={val => patch({ speed: val })}
              className="my-0.5"
            />
          </div>
        </SettingsRow>
      </SettingsGroup>

      {/* 3. Collapsed Advanced Options (Every field carries a real working default) */}
      <SettingsDisclosureSection
        groupId="voice-stt-advanced"
        open={sttAdvancedOpen}
        onOpenChange={setSttAdvancedOpen}
        title={L('语音识别来源与播报细节', 'Speech Input Source & Playback Details')}
        description={L('自由混搭本地/云端识别，调整代码块朗读、流式播报与模型下载源', 'Mix local or cloud speech recognition, adjust code-block reading, and choose download mirror')}
        summaryChips={[
          draft.sttProvider === 'local'
            ? L('本地识别', 'Local STT')
            : draft.sttProvider === 'volcengine'
              ? L('火山识别', 'Volcengine STT')
              : draft.sttProvider === 'openai'
                ? L('OpenAI 识别', 'OpenAI STT')
                : L('浏览器识别', 'Browser SR')
        ]}
      >
        <div className="space-y-3.5 pt-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="flex h-5 items-center">
                <label className={labelClass}>{L('语音识别来源', 'Speech Input Source')}</label>
              </div>
              <div className="mt-1.5">
                <CompactSelect
                  size="sm"
                  value={draft.sttProvider}
                  options={sttProviderOptions}
                  placeholder={L('选择语音识别来源', 'Select speech input source')}
                  disabledText={L('不可用', 'Unavailable')}
                  onChange={value => {
                    const next = value as VoiceSttProvider;
                    patch({
                      sttProvider: next,
                      ...(next === 'volcengine'
                        ? { sttBaseUrl: DEFAULT_VOLCENGINE_STT_URL }
                        : next === 'openai'
                          ? { sttBaseUrl: DEFAULT_OPENAI_STT_BASE_URL }
                          : {})
                    });
                  }}
                />
              </div>
            </div>

            <div>
              <div className="flex h-5 items-center">
                <label className={labelClass}>{L('代码块与表格朗读', 'Code Block & Table Reading')}</label>
              </div>
              <div className="mt-1.5">
                <CompactSelect
                  size="sm"
                  value={draft.codeBlockMode}
                  options={codeBlockOptions}
                  placeholder={L('选择朗读方式', 'Select reading strategy')}
                  disabledText={L('不可用', 'Unavailable')}
                  onChange={value => patch({ codeBlockMode: value as VoiceCodeBlockMode })}
                />
              </div>
            </div>
          </div>

          {(draft.sttProvider === 'openai' || draft.sttProvider === 'volcengine') && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div data-validation-field="voice-stt-url">
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('识别接口地址', 'Recognition Endpoint')}</label>
                </div>
                <Input
                  className="mt-1.5"
                  status={fieldErrors['voice-stt-url'] ? 'error' : undefined}
                  value={draft.sttBaseUrl}
                  onChange={e => patch({ sttBaseUrl: e.target.value }, 'voice-stt-url')}
                  placeholder={draft.sttProvider === 'volcengine' ? DEFAULT_VOLCENGINE_STT_URL : DEFAULT_OPENAI_STT_BASE_URL}
                />
                <InlineFieldError message={fieldErrors['voice-stt-url']}/>
              </div>
              <div>
                <div className="flex h-5 items-center justify-between">
                  <label className={labelClass}>{L('独立识别 API Key（可选）', 'Dedicated STT Key (Optional)')}</label>
                  {saved.stt.hasApiKey && !draft.clearSttKey && (
                    <button
                      type="button"
                      onClick={() => patch({ sttApiKey: '', clearSttKey: true })}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-red-600"
                    >
                      <Trash2 size={11}/>
                      {L('清除', 'Clear')}
                    </button>
                  )}
                </div>
                <Input.Password
                  className="mt-1.5"
                  value={draft.sttApiKey}
                  onChange={e => patch({ sttApiKey: e.target.value, clearSttKey: false })}
                  placeholder={
                    saved.stt.hasApiKey && !draft.clearSttKey
                      ? L(`已保存（${saved.stt.maskedApiKey ?? '••••'}）`, `Saved (${saved.stt.maskedApiKey ?? '••••'})`)
                      : draft.sttProvider === 'volcengine' && draft.volcReuseKeyForStt
                        ? L('留空将自动复用火山 API Key', 'Leave blank to reuse Volcengine API Key')
                        : L('粘贴识别 API Key', 'Paste STT API Key')
                  }
                />
              </div>

              {draft.sttProvider === 'volcengine' ? (
                <>
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('火山识别 AppID（可选）', 'Volcengine ASR AppID (Optional)')}</label>
                    </div>
                    <Input
                      className="mt-1.5"
                      value={draft.sttVolcAppId}
                      onChange={e => patch({ sttVolcAppId: e.target.value })}
                      placeholder="1234567890"
                    />
                  </div>
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('识别 Resource ID', 'ASR Resource ID')}</label>
                    </div>
                    <Input
                      className="mt-1.5"
                      value={draft.sttVolcResourceId}
                      onChange={e => patch({ sttVolcResourceId: e.target.value })}
                      placeholder={DEFAULT_VOLCENGINE_STT_RESOURCE_ID}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('识别模型', 'Transcription Model')}</label>
                    </div>
                    <Input
                      className="mt-1.5"
                      value={draft.sttModel}
                      onChange={e => patch({ sttModel: e.target.value })}
                      placeholder={DEFAULT_OPENAI_STT_MODEL}
                    />
                  </div>
                  <div>
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L('识别语言提示', 'Language Hint')}</label>
                    </div>
                    <Input
                      className="mt-1.5"
                      value={draft.sttLanguage}
                      onChange={e => patch({ sttLanguage: e.target.value })}
                      placeholder="zh"
                    />
                  </div>
                </>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="flex h-5 items-center">
                <label className={labelClass}>{L('本地模型下载源', 'Model Download Source')}</label>
              </div>
              <div className="mt-1.5">
                <CompactSelect
                  size="sm"
                  value={draft.localDownloadMirror}
                  options={mirrorOptions}
                  placeholder={L('选择下载源', 'Select download source')}
                  disabledText={L('不可用', 'Unavailable')}
                  onChange={value => patch({ localDownloadMirror: value as VoiceLocalDownloadMirror })}
                />
              </div>
            </div>

            <div className="flex flex-col justify-center gap-2.5 pt-1">
              <label className="flex items-center justify-between gap-3 text-[12px] text-zinc-700">
                <span>{L('收到正文时自动流式播报', 'Auto-speak incoming replies')}</span>
                <Switch size="small" className="shrink-0" checked={draft.autoSpeak} onChange={checked => patch({ autoSpeak: checked })}/>
              </label>
              <label className="flex items-center justify-between gap-3 text-[12px] text-zinc-700">
                <span>{L('提示助手用简短口语回复', 'Ask assistant for concise spoken replies')}</span>
                <Switch size="small" className="shrink-0" checked={draft.injectVoiceStyleHint} onChange={checked => patch({ injectVoiceStyleHint: checked })}/>
              </label>
            </div>
          </div>
        </div>
      </SettingsDisclosureSection>

      {saveMutation.isPending && (
        <div className="flex items-center gap-2 text-[12px] text-zinc-500">
          <Spinner size={12} label={L('保存中', 'Saving')}/>
          <span>{L('正在保存语音设置…', 'Saving voice settings…')}</span>
        </div>
      )}

      <SettingsDirtyBar
        dirty={dirty}
        saving={saveMutation.isPending}
        onSave={() => void handleSave()}
        onDiscard={handleReset}
      />
    </div>
  );
}
