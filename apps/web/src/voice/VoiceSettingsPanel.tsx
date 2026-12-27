import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Mic, Play, Square, Trash2, Volume2 } from 'lucide-react';
import { Input, Slider, Switch } from 'antd';
import {
  DEFAULT_OPENAI_STT_BASE_URL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_PUBLIC_VOICE_CONFIG,
  DEFAULT_VOLCENGINE_RESOURCE_ID,
  DEFAULT_VOLCENGINE_SPEAKER,
  DEFAULT_VOLCENGINE_STT_RESOURCE_ID,
  DEFAULT_VOLCENGINE_STT_URL,
  DEFAULT_VOLCENGINE_TTS_URL,
  OPENAI_VOICE_PRESETS,
  VOICE_SECRET_KEEP_SENTINEL,
  VOLCENGINE_SPEAKER_PRESETS,
  type PublicVoiceConfig,
  type VoiceCodeBlockMode,
  type VoiceSttProvider,
  type VoiceTtsProvider,
  type VoiceVolcengineAuthMode
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { CompactSelect } from '../CompactSelect';
import { useBi, useLocale } from '../i18n';
import { Spinner } from '../Loaders';
import { useSettingsDirtyGuard } from '../settings/settings-context';
import {
  SettingsCard,
  SettingsDirtyBar,
  SettingsDisclosureSection,
  SettingsStatusPill
} from '../settings/SettingsPrimitives';
import { voicePlaybackController } from './playback-controller';

const labelClass = 'text-[12px] font-medium text-zinc-700';
const hintClass = 'mt-1 text-[12px] leading-4 text-zinc-400';

interface VoiceDraft {
  enabled: boolean;
  ttsProvider: VoiceTtsProvider;
  autoSpeak: boolean;
  speed: number;
  codeBlockMode: VoiceCodeBlockMode;
  injectVoiceStyleHint: boolean;
  volcBaseUrl: string;
  volcAuthMode: VoiceVolcengineAuthMode;
  volcAppId: string;
  /** Empty means unchanged unless clearVolcToken is true. */
  volcAccessToken: string;
  clearVolcToken: boolean;
  volcResourceId: string;
  volcSpeaker: string;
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

function toDraft(cfg: PublicVoiceConfig): VoiceDraft {
  return {
    enabled: cfg.enabled,
    ttsProvider: cfg.ttsProvider,
    autoSpeak: cfg.autoSpeak,
    speed: cfg.speed,
    codeBlockMode: cfg.codeBlockMode,
    injectVoiceStyleHint: cfg.injectVoiceStyleHint,
    volcBaseUrl: cfg.volcengine.baseUrl || DEFAULT_VOLCENGINE_TTS_URL,
    volcAuthMode: cfg.volcengine.authMode || 'app-access',
    volcAppId: cfg.volcengine.appId || '',
    volcAccessToken: '',
    clearVolcToken: false,
    volcResourceId: cfg.volcengine.resourceId || DEFAULT_VOLCENGINE_RESOURCE_ID,
    volcSpeaker: cfg.volcengine.speaker || DEFAULT_VOLCENGINE_SPEAKER,
    openaiBaseUrl: cfg.openai.baseUrl || DEFAULT_OPENAI_TTS_BASE_URL,
    openaiApiKey: '',
    clearOpenaiKey: false,
    openaiModel: cfg.openai.model || DEFAULT_OPENAI_TTS_MODEL,
    openaiVoice: cfg.openai.voice || DEFAULT_OPENAI_TTS_VOICE,
    sttProvider: cfg.stt.provider || 'none',
    sttBaseUrl: cfg.stt.baseUrl || DEFAULT_OPENAI_STT_BASE_URL,
    sttApiKey: '',
    clearSttKey: false,
    sttModel: cfg.stt.model || DEFAULT_OPENAI_STT_MODEL,
    sttLanguage: cfg.stt.language || 'zh',
    sttVolcAppId: cfg.stt.volcengineAppId || '',
    sttVolcResourceId: cfg.stt.volcengineResourceId || DEFAULT_VOLCENGINE_STT_RESOURCE_ID
  };
}

export function VoiceSettingsPanel({ flat = false }: { flat?: boolean }) {
  const L = useBi();
  const locale = useLocale();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['voice-config'],
    queryFn: api.voiceConfig,
    refetchOnWindowFocus: false
  });

  const saved = query.data?.config ?? DEFAULT_PUBLIC_VOICE_CONFIG;
  const presets = query.data?.presets;
  const volcPresets = presets?.volcengine ?? VOLCENGINE_SPEAKER_PRESETS;
  const openaiPresets = presets?.openai ?? OPENAI_VOICE_PRESETS;
  const volcEndpoints = presets?.volcengineEndpoints ?? [];

  const [draft, setDraft] = useState<VoiceDraft>(() => toDraft(saved));
  const [hydrated, setHydrated] = useState(false);
  const userTouchedRef = useRef(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [testing, setTesting] = useState(false);
  const testAbortRef = useRef<AbortController | null>(null);
  const testAudioRef = useRef<HTMLAudioElement | null>(null);
  const testUrlRef = useRef<string | null>(null);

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
    || Math.abs(draft.speed - baseline.speed) > 0.001
    || draft.codeBlockMode !== baseline.codeBlockMode
    || draft.injectVoiceStyleHint !== baseline.injectVoiceStyleHint
    || draft.volcBaseUrl.trim() !== baseline.volcBaseUrl.trim()
    || draft.volcAuthMode !== baseline.volcAuthMode
    || draft.volcAppId.trim() !== baseline.volcAppId.trim()
    || draft.volcAccessToken.trim().length > 0
    || draft.clearVolcToken
    || draft.volcResourceId.trim() !== baseline.volcResourceId.trim()
    || draft.volcSpeaker.trim() !== baseline.volcSpeaker.trim()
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

  const patch = (partial: Partial<VoiceDraft>) => {
    userTouchedRef.current = true;
    setDraft(current => ({ ...current, ...partial }));
    setFeedback(undefined);
  };

  const buildSavePayload = useCallback(() => ({
    enabled: draft.enabled,
    ttsProvider: draft.ttsProvider,
    autoSpeak: draft.autoSpeak,
    speed: draft.speed,
    codeBlockMode: draft.codeBlockMode,
    injectVoiceStyleHint: draft.injectVoiceStyleHint,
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
      speaker: draft.volcSpeaker.trim() || DEFAULT_VOLCENGINE_SPEAKER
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

  const saveMutation = useMutation({
    mutationFn: () => api.saveVoiceConfig(buildSavePayload()),
    onSuccess: result => {
      queryClient.setQueryData(['voice-config'], result);
      userTouchedRef.current = false;
      setDraft(toDraft(result.config));
      setHydrated(true);
      voicePlaybackController.setVoiceProfileFingerprint(
        `${result.config.ttsProvider}:${result.config.volcengine.speaker}:${result.config.openai.voice}:${result.config.speed}`
      );
      setFeedback({
        ok: true,
        message: L('语音配置已加密保存并立即生效。', 'Voice settings encrypted, saved, and active.')
      });
    },
    onError: error => {
      setFeedback({
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  const handleReset = useCallback(() => {
    userTouchedRef.current = false;
    setDraft(baseline);
    setFeedback(undefined);
  }, [baseline]);

  useSettingsDirtyGuard('voice-settings', {
    dirty,
    saving: saveMutation.isPending,
    label: L('语音对话设置', 'Voice Settings'),
    onSave: async () => { await saveMutation.mutateAsync(); },
    onDiscard: handleReset
  });

  const handleTestVoice = async () => {
    if (testing) {
      stopTestAudio();
      return;
    }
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
        setFeedback({ ok: false, message: L('试听音频播放失败，请检查浏览器播放权限。', 'Audio playback failed. Check browser audio permissions.') });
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

  const providerOptions = useMemo(() => [
    { value: 'volcengine', label: L('火山引擎豆包语音大模型（推荐）', 'Volcengine Doubao BigModel TTS (Recommended)') },
    { value: 'openai', label: L('OpenAI 兼容 TTS', 'OpenAI-Compatible TTS') }
  ], [L]);

  const volcAuthOptions = useMemo(() => [
    { value: 'app-access', label: L('AppID + Access Token（语音控制台经典鉴权）', 'AppID + Access Token (Standard Console)') },
    { value: 'api-key', label: L('单 API Key（新版豆包控制台 X-Api-Key）', 'Single API Key (X-Api-Key)') }
  ], [L]);

  const volcSpeakerOptions = useMemo(() => [
    ...volcPresets.map(p => ({
      value: p.id,
      label: locale === 'en-US' ? p.labelEn : p.labelZh,
      meta: p.resourceId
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

  const codeBlockOptions = useMemo(() => [
    { value: 'brief', label: L('简短提示（播报「代码已输出在屏幕上」）', 'Brief cue ("Code shown on screen")') },
    { value: 'skip', label: L('静默跳过代码块与表格', 'Skip code blocks & tables silently') }
  ], [L]);

  const sttProviderOptions = useMemo(() => [
    { value: 'none', label: L('关闭服务端 STT（自动回退浏览器识别 / 外部语音输入法）', 'Off (Browser SpeechRecognition / System IME fallback)') },
    { value: 'openai', label: L('OpenAI 兼容 Whisper / Transcribe', 'OpenAI-Compatible Whisper / Transcribe') },
    { value: 'volcengine', label: L('火山引擎大模型语音识别（Flash ASR）', 'Volcengine BigModel Flash ASR') }
  ], [L]);

  const canTest = draft.ttsProvider === 'volcengine'
    ? Boolean(
      (draft.volcAccessToken.trim() || (saved.volcengine.hasAccessToken && !draft.clearVolcToken))
      && (draft.volcAuthMode === 'api-key' || draft.volcAppId.trim())
    )
    : Boolean(draft.openaiApiKey.trim() || (saved.openai.hasApiKey && !draft.clearOpenaiKey));

  return (
    <div className={flat ? 'space-y-4' : 'mx-auto max-w-2xl space-y-4'} data-testid="voice-settings-panel">
      <SettingsCard className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Volume2 size={15} className="shrink-0 text-zinc-600"/>
              <span className="text-[13.5px] font-semibold text-zinc-900">
                {L('启用轻量级语音对话', 'Enable Lightweight Voice Conversation')}
              </span>
              <SettingsStatusPill tone={saved.enabled ? (saved.ttsConfigured ? 'ok' : 'warn') : 'neutral'} size="xs">
                {saved.enabled
                  ? (saved.ttsConfigured ? L('已就绪', 'Ready') : L('待配密钥', 'Key Needed'))
                  : L('默认关闭', 'Off')}
              </SettingsStatusPill>
            </div>
            <p className="mt-1 text-[12px] leading-5 text-zinc-500">
              {L(
                '只播报 Agent 正文结论，彻底静音 Thinking 与工具调用噪音；密钥经服务端 AES-256-GCM 加密存储，绝不下发浏览器。',
                'Speaks only assistant prose while silencing Thinking and tool calls. Keys stay encrypted on the server (AES-256-GCM) and never reach the browser.'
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

        <div className="grid grid-cols-1 gap-3.5 border-t border-zinc-100 pt-3.5 sm:grid-cols-2">
          <div data-settings-field="voice-tts-provider">
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('商业 TTS 服务商', 'Commercial TTS Provider')}</label>
            </div>
            <div className="mt-1.5">
              <CompactSelect
                size="sm"
                value={draft.ttsProvider}
                options={providerOptions}
                placeholder={L('选择 TTS 服务商', 'Select TTS provider')}
                disabledText={L('暂无可用服务商', 'No provider available')}
                onChange={value => patch({ ttsProvider: value as VoiceTtsProvider })}
              />
            </div>
          </div>

          <div data-settings-field="voice-speed">
            <div className="flex h-5 items-center justify-between gap-2">
              <label className={labelClass}>{L('播报语速', 'Speech Speed')}</label>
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
            </div>
            <div className="mt-1.5 flex h-8 flex-col justify-center">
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
              <div className="mt-0.5 flex justify-between font-mono text-[10px] leading-none text-zinc-400">
                <span>0.6x</span>
                <span>1.0x</span>
                <span>1.8x</span>
              </div>
            </div>
          </div>
        </div>

        {draft.ttsProvider === 'volcengine' ? (
          <div className="space-y-3.5 rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3.5">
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
                    placeholder={L('选择鉴权方式', 'Select auth mode')}
                    disabledText={L('不可用', 'Unavailable')}
                    onChange={value => patch({ volcAuthMode: value as VoiceVolcengineAuthMode })}
                  />
                </div>
              </div>
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('Resource ID（模型资源包）', 'Resource ID')}</label>
                </div>
                <Input
                  className="mt-1.5"
                  value={draft.volcResourceId}
                  onChange={e => patch({ volcResourceId: e.target.value })}
                  placeholder="seed-tts-2.0"
                />
                <p className={hintClass}>
                  {L('2.0 音色（*_uranus_bigtts）配 seed-tts-2.0；1.0 音色配 seed-tts-1.0。', 'Use seed-tts-2.0 for *_uranus_bigtts voices, seed-tts-1.0 for 1.0 voices.')}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>
                    {draft.volcAuthMode === 'app-access'
                      ? L('AppID（必填）', 'AppID (Required)')
                      : L('AppID（可选）', 'AppID (Optional)')}
                  </label>
                </div>
                <Input
                  className="mt-1.5"
                  value={draft.volcAppId}
                  onChange={e => patch({ volcAppId: e.target.value })}
                  placeholder="1234567890"
                />
              </div>

              <div data-settings-field="voice-api-key">
                <div className="flex h-5 items-center justify-between">
                  <label className={labelClass}>
                    {draft.volcAuthMode === 'api-key' ? L('API Key（X-Api-Key）', 'API Key (X-Api-Key)') : L('Access Token', 'Access Token')}
                  </label>
                  {saved.volcengine.hasAccessToken && !draft.clearVolcToken && (
                    <button
                      type="button"
                      onClick={() => patch({ volcAccessToken: '', clearVolcToken: true })}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-red-600"
                    >
                      <Trash2 size={11}/>
                      {L('清除已存密钥', 'Clear saved')}
                    </button>
                  )}
                </div>
                <Input.Password
                  className="mt-1.5"
                  value={draft.volcAccessToken}
                  onChange={e => patch({ volcAccessToken: e.target.value, clearVolcToken: false })}
                  placeholder={
                    saved.volcengine.hasAccessToken && !draft.clearVolcToken
                      ? L(`已加密保存（${saved.volcengine.maskedAccessToken ?? '••••'}），留空沿用`, `Encrypted (${saved.volcengine.maskedAccessToken ?? '••••'}), leave blank to keep`)
                      : L('粘贴火山引擎语音凭证', 'Paste Volcengine speech credential')
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('常用豆包音色预设', 'Doubao Voice Preset')}</label>
                </div>
                <div className="mt-1.5">
                  <CompactSelect
                    size="sm"
                    value={draft.volcSpeaker}
                    options={volcSpeakerOptions}
                    placeholder={L('选择豆包音色预设', 'Select Doubao voice preset')}
                    disabledText={L('暂无音色预设', 'No voice presets')}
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
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('自定义音色 ID（Speaker）', 'Custom Speaker ID')}</label>
                </div>
                <Input
                  className="mt-1.5"
                  value={draft.volcSpeaker}
                  onChange={e => patch({ volcSpeaker: e.target.value })}
                  placeholder={DEFAULT_VOLCENGINE_SPEAKER}
                />
              </div>
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className={labelClass}>{L('服务端点（支持国内 / 新加坡 BytePlus）', 'Endpoint URL (China / BytePlus Singapore)')}</label>
                {volcEndpoints.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {volcEndpoints.map(ep => (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() => patch({ volcBaseUrl: ep.url })}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          draft.volcBaseUrl.trim() === ep.url
                            ? 'border-accent bg-accent text-accent-fg'
                            : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:text-zinc-900'
                        }`}
                      >
                        {ep.id === 'sg' ? L('新加坡节点', 'Singapore') : L('中国区节点', 'China')}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <Input
                className="mt-1.5"
                value={draft.volcBaseUrl}
                onChange={e => patch({ volcBaseUrl: e.target.value })}
                placeholder={DEFAULT_VOLCENGINE_TTS_URL}
              />
            </div>
          </div>
        ) : (
          <div className="space-y-3.5 rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('Base URL', 'Base URL')}</label>
                </div>
                <Input
                  className="mt-1.5"
                  value={draft.openaiBaseUrl}
                  onChange={e => patch({ openaiBaseUrl: e.target.value })}
                  placeholder={DEFAULT_OPENAI_TTS_BASE_URL}
                />
              </div>
              <div data-settings-field="voice-api-key">
                <div className="flex h-5 items-center justify-between">
                  <label className={labelClass}>{L('API Key', 'API Key')}</label>
                  {saved.openai.hasApiKey && !draft.clearOpenaiKey && (
                    <button
                      type="button"
                      onClick={() => patch({ openaiApiKey: '', clearOpenaiKey: true })}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-red-600"
                    >
                      <Trash2 size={11}/>
                      {L('清除', 'Clear')}
                    </button>
                  )}
                </div>
                <Input.Password
                  className="mt-1.5"
                  value={draft.openaiApiKey}
                  onChange={e => patch({ openaiApiKey: e.target.value, clearOpenaiKey: false })}
                  placeholder={
                    saved.openai.hasApiKey && !draft.clearOpenaiKey
                      ? L(`已加密保存（${saved.openai.maskedApiKey ?? '••••'}），留空沿用`, `Encrypted (${saved.openai.maskedApiKey ?? '••••'}), leave blank to keep`)
                      : 'sk-...'
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('模型（Model）', 'Model')}</label>
                </div>
                <Input
                  className="mt-1.5"
                  value={draft.openaiModel}
                  onChange={e => patch({ openaiModel: e.target.value })}
                  placeholder={DEFAULT_OPENAI_TTS_MODEL}
                />
              </div>
              <div>
                <div className="flex h-5 items-center">
                  <label className={labelClass}>{L('音色（Voice）', 'Voice')}</label>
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
          </div>
        )}

        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <div>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('代码块与表格朗读策略', 'Code Block & Table Handling')}</label>
            </div>
            <div className="mt-1.5">
              <CompactSelect
                size="sm"
                value={draft.codeBlockMode}
                options={codeBlockOptions}
                placeholder={L('选择代码块策略', 'Select code block handling')}
                disabledText={L('不可用', 'Unavailable')}
                onChange={value => patch({ codeBlockMode: value as VoiceCodeBlockMode })}
              />
            </div>
          </div>

          <div className="flex flex-col justify-center gap-2.5 pt-1">
            <label className="flex items-center justify-between gap-3 text-[12.5px] text-zinc-700">
              <span>{L('Live 面板自动流式播报正文', 'Auto-speak prose in Live panel')}</span>
              <Switch size="small" className="shrink-0" checked={draft.autoSpeak} onChange={checked => patch({ autoSpeak: checked })}/>
            </label>
            <label className="flex items-center justify-between gap-3 text-[12.5px] text-zinc-700">
              <span>{L('语音模式静默注入简短口语提示', 'Inject hidden concise voice style hint')}</span>
              <Switch size="small" className="shrink-0" checked={draft.injectVoiceStyleHint} onChange={checked => patch({ injectVoiceStyleHint: checked })}/>
            </label>
          </div>
        </div>

        <SettingsDisclosureSection
          groupId="voice-stt-advanced"
          title={L('可选语音输入（STT）配置', 'Optional Speech-to-Text (STT) Settings')}
          description={L('仅配 TTS 即可用浏览器识别、系统语音输入法或遥控器；配商业 STT 可获更稳转写', 'Works with browser speech / system IME / remote without STT key; add BYOK STT for higher accuracy')}
          customizedCount={draft.sttProvider !== 'none' ? 1 : 0}
        >
          <div className="space-y-3 pt-1">
            <div>
              <div className="flex h-5 items-center">
                <label className={labelClass}>{L('STT 服务商', 'STT Provider')}</label>
              </div>
              <div className="mt-1.5">
                <CompactSelect
                  size="sm"
                  value={draft.sttProvider}
                  options={sttProviderOptions}
                  placeholder={L('选择 STT 服务商', 'Select STT provider')}
                  disabledText={L('不可用', 'Unavailable')}
                  onChange={value => {
                    const next = value as VoiceSttProvider;
                    patch({
                      sttProvider: next,
                      sttBaseUrl: next === 'volcengine' ? DEFAULT_VOLCENGINE_STT_URL : DEFAULT_OPENAI_STT_BASE_URL
                    });
                  }}
                />
              </div>
            </div>

            {draft.sttProvider !== 'none' && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="flex h-5 items-center">
                    <label className={labelClass}>{L('STT 端点 URL', 'STT Endpoint URL')}</label>
                  </div>
                  <Input
                    className="mt-1.5"
                    value={draft.sttBaseUrl}
                    onChange={e => patch({ sttBaseUrl: e.target.value })}
                    placeholder={draft.sttProvider === 'volcengine' ? DEFAULT_VOLCENGINE_STT_URL : DEFAULT_OPENAI_STT_BASE_URL}
                  />
                </div>
                <div>
                  <div className="flex h-5 items-center justify-between">
                    <label className={labelClass}>{L('STT API Key / Token', 'STT API Key / Token')}</label>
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
                        ? L(`已加密保存（${saved.stt.maskedApiKey ?? '••••'}）`, `Encrypted (${saved.stt.maskedApiKey ?? '••••'})`)
                        : L('粘贴 STT 凭证', 'Paste STT credential')
                    }
                  />
                </div>

                {draft.sttProvider === 'volcengine' ? (
                  <>
                    <div>
                      <div className="flex h-5 items-center">
                        <label className={labelClass}>{L('火山 ASR AppID（可选）', 'Volcengine ASR AppID (Optional)')}</label>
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
                        <label className={labelClass}>{L('ASR Resource ID', 'ASR Resource ID')}</label>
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
                        <label className={labelClass}>{L('识别语言（可选）', 'Language Hint (Optional)')}</label>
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
          </div>
        </SettingsDisclosureSection>

        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-zinc-100 pt-3">
          <div className="flex items-center gap-1.5 text-[12px] text-zinc-500">
            <Mic size={13} className="shrink-0 text-zinc-400"/>
            <span>{L('原生兼容系统语音输入法与蓝牙遥控器（Remote Buddy）', 'Works seamlessly with system voice IME & Bluetooth remotes')}</span>
          </div>
          <button
            type="button"
            data-testid="voice-test-button"
            disabled={!canTest && !testing}
            onClick={() => void handleTestVoice()}
            className={`ui-press inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              testing
                ? 'border-accent/30 bg-accent-soft text-accent'
                : 'border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-50'
            }`}
          >
            {testing ? <Square size={11} fill="currentColor"/> : <Play size={11} fill="currentColor"/>}
            <span>{testing ? L('停止试听', 'Stop Preview') : L('试听声音', 'Test Voice')}</span>
          </button>
        </div>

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

      {saveMutation.isPending && (
        <div className="flex items-center gap-2 text-[12px] text-zinc-500">
          <Spinner size={12} label={L('保存中', 'Saving')}/>
          <span>{L('正在加密保存语音配置…', 'Encrypting and saving voice settings…')}</span>
        </div>
      )}

      <SettingsDirtyBar
        dirty={dirty}
        saving={saveMutation.isPending}
        onSave={() => saveMutation.mutate()}
        onDiscard={handleReset}
      />
    </div>
  );
}
