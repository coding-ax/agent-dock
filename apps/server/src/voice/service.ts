import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_LOCAL_STT_MODEL_ID,
  DEFAULT_LOCAL_TTS_MODEL_ID,
  DEFAULT_LOCAL_TTS_SPEAKER_ID,
  DEFAULT_OPENAI_STT_BASE_URL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_VOICE_SILENCE_COMMIT_MS,
  filterSpokenText,
  findLocalVoiceModelSpec,
  LOCAL_TTS_SPEAKER_PRESETS,
  MAX_VOICE_SILENCE_COMMIT_MS,
  MIN_VOICE_SILENCE_COMMIT_MS,
  OPENAI_VOICE_PRESETS,
  RuntimeError,
  VOICE_SECRET_KEEP_SENTINEL,
  VOICE_SILENCE_PRESETS,
  voiceBargeInSensitivities,
  voiceCodeBlockModes,
  voiceInterruptPolicies,
  voiceLocalDownloadMirrors,
  voiceSttProviders,
  voiceTtsProviders,
  type ConfigRepository,
  type Locale,
  type LocalVoiceModelsSnapshot,
  type PublicVoiceConfig,
  type VoiceBargeInSensitivity,
  type VoiceCodeBlockMode,
  type VoiceConnectivityCheckResult,
  type VoiceInterruptPolicy,
  type VoiceLocalDownloadMirror,
  type VoiceSttProvider,
  type VoiceTtsProvider
} from '@agent-dock/agent-dock-shared';
import {
  LocalVoiceModelManager,
  type LocalVoiceModelManagerOptions,
  type LocalVoiceModelsListener
} from './local-models.js';
import {
  synthesizeTtsStream,
  transcribeVoiceAudio,
  type SynthesizedAudioStream,
  type VoiceFetch
} from './providers.js';
import { maskVoiceSecret, VoiceSecretBox } from './secret-box.js';

export const voiceConfigStorageKey = 'system.voice';

const MAX_TTS_CHARS = 2_000;
const MAX_STT_BASE64_LEN = 12 * 1024 * 1024; // ~9 MB raw audio

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const httpUrlField = (fallback: string) => z.string().trim().max(2048).transform(v => v || fallback).refine(isValidHttpUrl, '地址必须是合法的 http:// 或 https:// URL');

const voiceConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  ttsProvider: z.enum(voiceTtsProviders).optional(),
  autoSpeak: z.boolean().optional(),
  handsFree: z.boolean().optional(),
  silenceCommitMs: z.number().int().min(MIN_VOICE_SILENCE_COMMIT_MS).max(MAX_VOICE_SILENCE_COMMIT_MS).optional(),
  bargeInSensitivity: z.enum(voiceBargeInSensitivities).optional(),
  progressFeedback: z.boolean().optional(),
  interruptPolicy: z.enum(voiceInterruptPolicies).optional(),
  speed: z.number().min(0.5).max(2.0).optional(),
  codeBlockMode: z.enum(voiceCodeBlockModes).optional(),
  injectVoiceStyleHint: z.boolean().optional(),
  local: z.object({
    ttsModelId: z.string().trim().max(128).optional(),
    ttsSpeakerId: z.number().int().min(0).max(200).optional(),
    sttModelId: z.string().trim().max(128).optional(),
    downloadMirror: z.enum(voiceLocalDownloadMirrors).optional()
  }).optional(),
  openai: z.object({
    baseUrl: httpUrlField(DEFAULT_OPENAI_TTS_BASE_URL).optional(),
    apiKey: z.string().max(1024).optional(),
    model: z.string().trim().max(128).optional(),
    voice: z.string().trim().max(128).optional()
  }).optional(),
  stt: z.object({
    provider: z.enum(voiceSttProviders).optional(),
    baseUrl: z.string().trim().max(2048).optional(),
    apiKey: z.string().max(1024).optional(),
    model: z.string().trim().max(128).optional(),
    language: z.string().trim().max(32).optional()
  }).optional()
});

export type VoiceConfigInput = z.infer<typeof voiceConfigInputSchema>;

interface StoredVoiceConfig {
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
  local: {
    ttsModelId: string;
    ttsSpeakerId: number;
    sttModelId: string;
    downloadMirror: VoiceLocalDownloadMirror;
  };
  openai: {
    baseUrl: string;
    apiKeyEnc: string;
    model: string;
    voice: string;
  };
  stt: {
    provider: VoiceSttProvider;
    baseUrl: string;
    apiKeyEnc: string;
    model: string;
    language: string;
  };
}

interface DecryptedVoiceConfig {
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
  local: {
    ttsModelId: string;
    ttsSpeakerId: number;
    sttModelId: string;
    downloadMirror: VoiceLocalDownloadMirror;
  };
  openai: {
    baseUrl: string;
    apiKey: string;
    model: string;
    voice: string;
  };
  stt: {
    provider: VoiceSttProvider;
    baseUrl: string;
    apiKey: string;
    model: string;
    language: string;
  };
}

export interface VoiceConfigResponse {
  config: PublicVoiceConfig;
  localModels: LocalVoiceModelsSnapshot;
  presets: {
    localTtsSpeakers: typeof LOCAL_TTS_SPEAKER_PRESETS;
    openai: typeof OPENAI_VOICE_PRESETS;
    silencePresets: typeof VOICE_SILENCE_PRESETS;
  };
}

function defaultStoredConfig(): StoredVoiceConfig {
  return {
    enabled: false,
    ttsProvider: 'local',
    autoSpeak: true,
    handsFree: true,
    silenceCommitMs: DEFAULT_VOICE_SILENCE_COMMIT_MS,
    bargeInSensitivity: 'balanced',
    progressFeedback: true,
    interruptPolicy: 'interrupt',
    speed: 1.05,
    codeBlockMode: 'brief',
    injectVoiceStyleHint: true,
    local: {
      ttsModelId: DEFAULT_LOCAL_TTS_MODEL_ID,
      ttsSpeakerId: DEFAULT_LOCAL_TTS_SPEAKER_ID,
      sttModelId: DEFAULT_LOCAL_STT_MODEL_ID,
      downloadMirror: 'auto'
    },
    openai: {
      baseUrl: DEFAULT_OPENAI_TTS_BASE_URL,
      apiKeyEnc: '',
      model: DEFAULT_OPENAI_TTS_MODEL,
      voice: DEFAULT_OPENAI_TTS_VOICE
    },
    stt: {
      provider: 'local',
      baseUrl: DEFAULT_OPENAI_STT_BASE_URL,
      apiKeyEnc: '',
      model: DEFAULT_OPENAI_STT_MODEL,
      language: 'zh'
    }
  };
}

export interface VoiceServiceOptions {
  config: ConfigRepository;
  fetcher?: VoiceFetch;
  /** Optional deterministic secret for tests; defaults to per-instance random key material. */
  encryptionSecret?: string;
  /** Directory for on-demand downloaded local STT/TTS models (default: ~/.agentdock/models/voice). */
  modelsDir?: string;
  /** Optional custom LocalVoiceModelManager (or partial manager options) for tests. */
  localModels?: LocalVoiceModelManager | Omit<LocalVoiceModelManagerOptions, 'modelsDir'>;
}

function clampSilenceCommitMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(MIN_VOICE_SILENCE_COMMIT_MS, Math.min(MAX_VOICE_SILENCE_COMMIT_MS, Math.round(value)));
}

export class VoiceService {
  private readonly secretBox: VoiceSecretBox;
  private readonly fetcher: VoiceFetch;
  readonly localModels: LocalVoiceModelManager;

  constructor(private readonly options: VoiceServiceOptions) {
    this.secretBox = new VoiceSecretBox(options.config, options.encryptionSecret);
    this.fetcher = options.fetcher ?? globalThis.fetch;
    const modelsDir = options.modelsDir ?? join(homedir(), '.agentdock', 'models', 'voice');
    if (options.localModels instanceof LocalVoiceModelManager) {
      this.localModels = options.localModels;
    } else {
      this.localModels = new LocalVoiceModelManager({
        modelsDir,
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
        ...(options.localModels ?? {})
      });
    }
  }

  private async readStored(): Promise<StoredVoiceConfig> {
    const base = defaultStoredConfig();
    const raw = await this.options.config.get(voiceConfigStorageKey);
    if (!raw || !raw.trim()) return base;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredVoiceConfig> & { ttsProvider?: string; stt?: { provider?: string; baseUrl?: string; apiKeyEnc?: string; model?: string; language?: string } };
      // Silently migrate removed legacy providers (e.g. legacy cloud providers) safely back to built-in local.
      const ttsProvider: VoiceTtsProvider =
        parsed.ttsProvider === 'openai' ? 'openai' : 'local';
      const sttProvider: VoiceSttProvider =
        parsed.stt?.provider === 'local'
        || parsed.stt?.provider === 'openai'
        || parsed.stt?.provider === 'none'
          ? parsed.stt.provider
          : 'local';
      const bargeInSensitivity: VoiceBargeInSensitivity =
        parsed.bargeInSensitivity === 'sensitive'
        || parsed.bargeInSensitivity === 'conservative'
        || parsed.bargeInSensitivity === 'balanced'
          ? parsed.bargeInSensitivity
          : base.bargeInSensitivity;
      const interruptPolicy: VoiceInterruptPolicy =
        parsed.interruptPolicy === 'queue' ? 'queue' : 'interrupt';
      const downloadMirror: VoiceLocalDownloadMirror =
        parsed.local?.downloadMirror === 'github' || parsed.local?.downloadMirror === 'ghproxy'
          ? parsed.local.downloadMirror
          : 'auto';

      const localTtsModelId = typeof parsed.local?.ttsModelId === 'string' && findLocalVoiceModelSpec(parsed.local.ttsModelId)?.kind === 'tts'
        ? parsed.local.ttsModelId
        : base.local.ttsModelId;
      const localSttModelId = typeof parsed.local?.sttModelId === 'string' && findLocalVoiceModelSpec(parsed.local.sttModelId)?.kind === 'stt'
        ? parsed.local.sttModelId
        : base.local.sttModelId;

      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : base.enabled,
        ttsProvider,
        autoSpeak: typeof parsed.autoSpeak === 'boolean' ? parsed.autoSpeak : base.autoSpeak,
        handsFree: typeof parsed.handsFree === 'boolean' ? parsed.handsFree : base.handsFree,
        silenceCommitMs: clampSilenceCommitMs(parsed.silenceCommitMs, base.silenceCommitMs),
        bargeInSensitivity,
        progressFeedback: typeof parsed.progressFeedback === 'boolean' ? parsed.progressFeedback : base.progressFeedback,
        interruptPolicy,
        speed: typeof parsed.speed === 'number' && Number.isFinite(parsed.speed)
          ? Math.max(0.5, Math.min(2.0, parsed.speed))
          : base.speed,
        codeBlockMode: parsed.codeBlockMode === 'skip' ? 'skip' : 'brief',
        injectVoiceStyleHint: typeof parsed.injectVoiceStyleHint === 'boolean' ? parsed.injectVoiceStyleHint : base.injectVoiceStyleHint,
        local: {
          ttsModelId: localTtsModelId,
          ttsSpeakerId: typeof parsed.local?.ttsSpeakerId === 'number' && Number.isInteger(parsed.local.ttsSpeakerId) && parsed.local.ttsSpeakerId >= 0
            ? parsed.local.ttsSpeakerId
            : base.local.ttsSpeakerId,
          sttModelId: localSttModelId,
          downloadMirror
        },
        openai: {
          baseUrl: typeof parsed.openai?.baseUrl === 'string' && isValidHttpUrl(parsed.openai.baseUrl)
            ? parsed.openai.baseUrl
            : base.openai.baseUrl,
          apiKeyEnc: typeof parsed.openai?.apiKeyEnc === 'string' ? parsed.openai.apiKeyEnc : '',
          model: typeof parsed.openai?.model === 'string' && parsed.openai.model.trim()
            ? parsed.openai.model.trim()
            : base.openai.model,
          voice: typeof parsed.openai?.voice === 'string' && parsed.openai.voice.trim()
            ? parsed.openai.voice.trim()
            : base.openai.voice
        },
        stt: {
          provider: sttProvider,
          baseUrl: typeof parsed.stt?.baseUrl === 'string' && isValidHttpUrl(parsed.stt.baseUrl)
            ? parsed.stt.baseUrl
            : base.stt.baseUrl,
          apiKeyEnc: typeof parsed.stt?.apiKeyEnc === 'string' ? parsed.stt.apiKeyEnc : '',
          model: typeof parsed.stt?.model === 'string' && parsed.stt.model.trim()
            ? parsed.stt.model.trim()
            : base.stt.model,
          language: typeof parsed.stt?.language === 'string' ? parsed.stt.language.trim() : base.stt.language
        }
      };
    } catch {
      return base;
    }
  }

  private async readDecrypted(): Promise<DecryptedVoiceConfig> {
    const stored = await this.readStored();
    const [openaiKey, sttKey] = await Promise.all([
      this.secretBox.decrypt(stored.openai.apiKeyEnc),
      this.secretBox.decrypt(stored.stt.apiKeyEnc)
    ]);
    return {
      enabled: stored.enabled,
      ttsProvider: stored.ttsProvider,
      autoSpeak: stored.autoSpeak,
      handsFree: stored.handsFree,
      silenceCommitMs: stored.silenceCommitMs,
      bargeInSensitivity: stored.bargeInSensitivity,
      progressFeedback: stored.progressFeedback,
      interruptPolicy: stored.interruptPolicy,
      speed: stored.speed,
      codeBlockMode: stored.codeBlockMode,
      injectVoiceStyleHint: stored.injectVoiceStyleHint,
      local: { ...stored.local },
      openai: {
        baseUrl: stored.openai.baseUrl,
        apiKey: openaiKey,
        model: stored.openai.model,
        voice: stored.openai.voice
      },
      stt: {
        provider: stored.stt.provider,
        baseUrl: stored.stt.baseUrl,
        apiKey: sttKey,
        model: stored.stt.model,
        language: stored.stt.language
      }
    };
  }

  private resolveEffectiveSttConfig(config: DecryptedVoiceConfig): DecryptedVoiceConfig['stt'] {
    if (config.stt.provider === 'openai' && !config.stt.apiKey.trim() && config.openai.apiKey.trim()) {
      return {
        ...config.stt,
        apiKey: config.openai.apiKey.trim()
      };
    }
    return config.stt;
  }

  /**
   * Strictly explicit field projection — never spreads stored config and never emits raw API keys/tokens.
   */
  private toPublic(config: DecryptedVoiceConfig, localModels: LocalVoiceModelsSnapshot): PublicVoiceConfig {
    const localTtsReady = localModels.runtime.ready
      && localModels.models.some(m => m.id === config.local.ttsModelId && m.status === 'ready');
    const localSttReady = localModels.runtime.ready
      && localModels.models.some(m => m.id === config.local.sttModelId && m.status === 'ready');

    const openaiConfigured = Boolean(config.openai.apiKey.trim());
    const ttsConfigured = config.ttsProvider === 'local'
      ? localTtsReady
      : openaiConfigured;

    const effectiveStt = this.resolveEffectiveSttConfig(config);
    const sttConfigured = config.stt.provider === 'local'
      ? localSttReady
      : config.stt.provider !== 'none' && Boolean(effectiveStt.apiKey.trim());

    const maskedOpenai = maskVoiceSecret(config.openai.apiKey);
    const maskedStt = maskVoiceSecret(config.stt.apiKey);

    return {
      enabled: config.enabled,
      ttsProvider: config.ttsProvider,
      autoSpeak: config.autoSpeak,
      handsFree: config.handsFree,
      silenceCommitMs: config.silenceCommitMs,
      bargeInSensitivity: config.bargeInSensitivity,
      progressFeedback: config.progressFeedback,
      interruptPolicy: config.interruptPolicy,
      speed: config.speed,
      codeBlockMode: config.codeBlockMode,
      injectVoiceStyleHint: config.injectVoiceStyleHint,
      local: {
        ttsModelId: config.local.ttsModelId,
        ttsSpeakerId: config.local.ttsSpeakerId,
        sttModelId: config.local.sttModelId,
        downloadMirror: config.local.downloadMirror
      },
      openai: {
        baseUrl: config.openai.baseUrl,
        model: config.openai.model,
        voice: config.openai.voice,
        hasApiKey: Boolean(config.openai.apiKey.trim()),
        ...(maskedOpenai ? { maskedApiKey: maskedOpenai } : {})
      },
      stt: {
        provider: config.stt.provider,
        baseUrl: config.stt.baseUrl,
        model: config.stt.model,
        language: config.stt.language,
        hasApiKey: Boolean(config.stt.apiKey.trim()),
        ...(maskedStt ? { maskedApiKey: maskedStt } : {})
      },
      ttsConfigured,
      sttConfigured
    };
  }

  async getPublicState(): Promise<VoiceConfigResponse> {
    const [decrypted, localModels] = await Promise.all([
      this.readDecrypted(),
      this.localModels.getSnapshot()
    ]);
    return {
      config: this.toPublic(decrypted, localModels),
      localModels,
      presets: {
        localTtsSpeakers: LOCAL_TTS_SPEAKER_PRESETS,
        openai: OPENAI_VOICE_PRESETS,
        silencePresets: VOICE_SILENCE_PRESETS
      }
    };
  }

  private async mergeSecret(incoming: string | undefined, existingEnc: string): Promise<string> {
    if (incoming === undefined || incoming === VOICE_SECRET_KEEP_SENTINEL) {
      return existingEnc;
    }
    const trimmed = incoming.trim();
    if (!trimmed) return '';
    return this.secretBox.encrypt(trimmed);
  }

  async saveConfig(rawInput: unknown): Promise<VoiceConfigResponse> {
    const parsed = voiceConfigInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new RuntimeError(
        'INVALID_VOICE_CONFIG',
        `语音配置不合法：${parsed.error.issues.map(i => `${i.path.join('.') || 'body'} ${i.message}`).join('；')}`,
        400
      );
    }
    const input = parsed.data;
    const prev = await this.readStored();

    const nextSttProvider = input.stt?.provider ?? prev.stt.provider;
    let nextSttBaseUrl = input.stt?.baseUrl?.trim() || prev.stt.baseUrl;
    if (nextSttProvider === 'openai' && !input.stt?.baseUrl?.trim() && prev.stt.provider !== 'openai') {
      nextSttBaseUrl = DEFAULT_OPENAI_STT_BASE_URL;
    }
    if (nextSttProvider === 'openai' && !isValidHttpUrl(nextSttBaseUrl)) {
      throw new RuntimeError('INVALID_VOICE_CONFIG', 'STT 接口地址必须是合法的 http:// 或 https:// URL', 400);
    }

    const nextLocalTtsId = input.local?.ttsModelId && findLocalVoiceModelSpec(input.local.ttsModelId)?.kind === 'tts'
      ? input.local.ttsModelId
      : prev.local.ttsModelId;
    const nextLocalSttId = input.local?.sttModelId && findLocalVoiceModelSpec(input.local.sttModelId)?.kind === 'stt'
      ? input.local.sttModelId
      : prev.local.sttModelId;

    const [openaiKeyEnc, sttKeyEnc] = await Promise.all([
      this.mergeSecret(input.openai?.apiKey, prev.openai.apiKeyEnc),
      this.mergeSecret(input.stt?.apiKey, prev.stt.apiKeyEnc)
    ]);

    const nextStored: StoredVoiceConfig = {
      enabled: input.enabled ?? prev.enabled,
      ttsProvider: input.ttsProvider ?? prev.ttsProvider,
      autoSpeak: input.autoSpeak ?? prev.autoSpeak,
      handsFree: input.handsFree ?? prev.handsFree,
      silenceCommitMs: input.silenceCommitMs ?? prev.silenceCommitMs,
      bargeInSensitivity: input.bargeInSensitivity ?? prev.bargeInSensitivity,
      progressFeedback: input.progressFeedback ?? prev.progressFeedback,
      interruptPolicy: input.interruptPolicy ?? prev.interruptPolicy,
      speed: input.speed ?? prev.speed,
      codeBlockMode: input.codeBlockMode ?? prev.codeBlockMode,
      injectVoiceStyleHint: input.injectVoiceStyleHint ?? prev.injectVoiceStyleHint,
      local: {
        ttsModelId: nextLocalTtsId,
        ttsSpeakerId: input.local?.ttsSpeakerId ?? prev.local.ttsSpeakerId,
        sttModelId: nextLocalSttId,
        downloadMirror: input.local?.downloadMirror ?? prev.local.downloadMirror
      },
      openai: {
        baseUrl: input.openai?.baseUrl ?? prev.openai.baseUrl,
        apiKeyEnc: openaiKeyEnc,
        model: input.openai?.model || prev.openai.model,
        voice: input.openai?.voice || prev.openai.voice
      },
      stt: {
        provider: nextSttProvider,
        baseUrl: nextSttBaseUrl,
        apiKeyEnc: sttKeyEnc,
        model: input.stt?.model || prev.stt.model,
        language: input.stt?.language ?? prev.stt.language
      }
    };

    await this.options.config.set(voiceConfigStorageKey, JSON.stringify(nextStored));
    return this.getPublicState();
  }

  private resolveDraftConfig(saved: DecryptedVoiceConfig, draft?: VoiceConfigInput): DecryptedVoiceConfig {
    if (!draft) return saved;
    const parsed = voiceConfigInputSchema.safeParse(draft);
    if (!parsed.success) {
      throw new RuntimeError('INVALID_VOICE_CONFIG', '配置参数不合法', 400);
    }
    const d = parsed.data;
    const resolveDraftSecret = (candidate: string | undefined, fallback: string) => {
      if (candidate === undefined || candidate === VOICE_SECRET_KEEP_SENTINEL) return fallback;
      return candidate.trim();
    };
    return {
      ...saved,
      ttsProvider: d.ttsProvider ?? saved.ttsProvider,
      speed: d.speed ?? saved.speed,
      local: {
        ttsModelId: d.local?.ttsModelId || saved.local.ttsModelId,
        ttsSpeakerId: d.local?.ttsSpeakerId ?? saved.local.ttsSpeakerId,
        sttModelId: d.local?.sttModelId || saved.local.sttModelId,
        downloadMirror: d.local?.downloadMirror ?? saved.local.downloadMirror
      },
      openai: {
        baseUrl: d.openai?.baseUrl ?? saved.openai.baseUrl,
        apiKey: resolveDraftSecret(d.openai?.apiKey, saved.openai.apiKey),
        model: d.openai?.model || saved.openai.model,
        voice: d.openai?.voice || saved.openai.voice
      },
      stt: {
        provider: d.stt?.provider ?? saved.stt.provider,
        baseUrl: d.stt?.baseUrl?.trim() || saved.stt.baseUrl,
        apiKey: resolveDraftSecret(d.stt?.apiKey, saved.stt.apiKey),
        model: d.stt?.model || saved.stt.model,
        language: d.stt?.language ?? saved.stt.language
      }
    };
  }

  async synthesizeTts(
    input: { text?: string; locale?: Locale; speed?: number; filter?: boolean },
    signal?: AbortSignal
  ): Promise<SynthesizedAudioStream> {
    const config = await this.readDecrypted();
    if (!config.enabled) {
      throw new RuntimeError('VOICE_DISABLED', '语音对话尚未启用，请先在设置中心开启语音对话。', 409);
    }
    const rawText = typeof input.text === 'string' ? input.text.trim() : '';
    if (!rawText) {
      throw new RuntimeError('INVALID_TTS_TEXT', '播报文本不能为空', 400);
    }
    const cleanText = input.filter
      ? filterSpokenText(rawText, { locale: input.locale ?? 'zh-CN', codeBlockMode: config.codeBlockMode }).text
      : rawText;
    const bounded = cleanText.trim().slice(0, MAX_TTS_CHARS);
    if (!bounded) {
      throw new RuntimeError('INVALID_TTS_TEXT', '清洗后的可播报正文为空', 400);
    }

    const speed = input.speed ?? config.speed;
    if (config.ttsProvider === 'local') {
      return this.localModels.synthesizeLocalTtsStream({
        modelId: config.local.ttsModelId,
        speakerId: config.local.ttsSpeakerId,
        text: bounded,
        speed,
        signal
      });
    }

    return synthesizeTtsStream(
      {
        provider: config.ttsProvider,
        text: bounded,
        speed,
        openai: config.openai,
        signal
      },
      this.fetcher
    );
  }

  /**
   * Test TTS voice synthesis from Settings Center (works even before `enabled` is flipped on,
   * and accepts optional draft overrides while safely reusing saved encrypted secrets when omitted).
   */
  async testTts(
    input: { text?: string; locale?: Locale; draft?: VoiceConfigInput } = {},
    signal?: AbortSignal
  ): Promise<SynthesizedAudioStream> {
    const saved = await this.readDecrypted();
    const effective = this.resolveDraftConfig(saved, input.draft);

    const locale: Locale = input.locale ?? 'zh-CN';
    const sampleText = (input.text?.trim() || (
      locale === 'en-US'
        ? 'Hello! AgentDock voice conversation is ready. You can interrupt me anytime.'
        : '你好，我是 AgentDock 语音助手，你可以随时打断我，说完直接发给助手执行。'
    )).slice(0, 300);

    if (effective.ttsProvider === 'local') {
      return this.localModels.synthesizeLocalTtsStream({
        modelId: effective.local.ttsModelId,
        speakerId: effective.local.ttsSpeakerId,
        text: sampleText,
        speed: effective.speed,
        signal
      });
    }

    return synthesizeTtsStream(
      {
        provider: effective.ttsProvider,
        text: sampleText,
        speed: effective.speed,
        openai: effective.openai,
        signal
      },
      this.fetcher
    );
  }

  async transcribeStt(
    input: { audioBase64?: string; mimeType?: string; language?: string },
    signal?: AbortSignal
  ): Promise<{ text: string }> {
    const config = await this.readDecrypted();
    const base64 = typeof input.audioBase64 === 'string' ? input.audioBase64.trim() : '';
    if (!base64) {
      throw new RuntimeError('INVALID_STT_AUDIO', '音频数据不能为空', 400);
    }
    if (base64.length > MAX_STT_BASE64_LEN) {
      throw new RuntimeError('STT_AUDIO_TOO_LARGE', '单次录音片段过大，请控制在 60 秒以内。', 413);
    }
    const stripped = base64.replace(/^data:[^;]+;base64,/, '');
    const audioBuffer = Buffer.from(stripped, 'base64');
    if (audioBuffer.length === 0) {
      throw new RuntimeError('INVALID_STT_AUDIO', '音频数据解码为空', 400);
    }

    if (config.stt.provider === 'local') {
      return this.localModels.transcribeLocalStt({
        modelId: config.local.sttModelId,
        audioBuffer,
        mimeType: input.mimeType?.trim() || 'audio/wav',
        language: input.language ?? config.stt.language,
        signal
      });
    }

    const effectiveStt = this.resolveEffectiveSttConfig(config);
    return transcribeVoiceAudio(
      {
        config: effectiveStt,
        audioBuffer,
        mimeType: input.mimeType?.trim() || 'audio/webm',
        language: input.language,
        signal
      },
      this.fetcher
    );
  }

  /**
   * One-click connectivity & readiness self-check for both TTS and STT.
   */
  async checkConnectivity(
    input: { locale?: Locale; draft?: VoiceConfigInput } = {},
    signal?: AbortSignal
  ): Promise<VoiceConnectivityCheckResult> {
    const saved = await this.readDecrypted();
    const effective = this.resolveDraftConfig(saved, input.draft);
    const localSnap = await this.localModels.refreshFromDisk();

    // 1. Check TTS
    const ttsStart = Date.now();
    let ttsResult: VoiceConnectivityCheckResult['tts'];
    if (effective.ttsProvider === 'local') {
      const ready = localSnap.runtime.ready
        && localSnap.models.some(m => m.id === effective.local.ttsModelId && m.status === 'ready');
      ttsResult = ready
        ? {
            ready: true,
            provider: 'local',
            latencyMs: Date.now() - ttsStart,
            messageZh: '内置本地播报模型（Kokoro）已就绪，离线可用。',
            messageEn: 'Built-in local TTS model (Kokoro) is ready offline.'
          }
        : {
            ready: false,
            provider: 'local',
            messageZh: '尚未下载内置语音播报模型，点击上方「下载」即可开箱使用。',
            messageEn: 'Built-in local TTS model is not downloaded yet. Click Download above to install.'
          };
    } else {
      try {
        const probe = await synthesizeTtsStream(
          {
            provider: effective.ttsProvider,
            text: input.locale === 'en-US' ? 'Ready.' : '你好。',
            speed: effective.speed,
            openai: effective.openai,
            signal
          },
          this.fetcher
        );
        const reader = probe.stream.getReader();
        const first = await reader.read();
        await reader.cancel().catch(() => undefined);
        const latencyMs = Date.now() - ttsStart;
        if (!first.value || first.value.byteLength === 0) {
          ttsResult = {
            ready: false,
            provider: effective.ttsProvider,
            latencyMs,
            messageZh: '服务已响应但未返回音频，请核对音色与模型配置。',
            messageEn: 'Service responded without audio bytes. Check voice and model settings.'
          };
        } else {
          ttsResult = {
            ready: true,
            provider: effective.ttsProvider,
            latencyMs,
            messageZh: `语音播报已连通（首包 ${latencyMs}ms）。`,
            messageEn: `Speech output connected (first chunk ${latencyMs}ms).`
          };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        ttsResult = {
          ready: false,
          provider: effective.ttsProvider,
          latencyMs: Date.now() - ttsStart,
          messageZh: msg,
          messageEn: msg
        };
      }
    }

    // 2. Check STT
    let sttResult: VoiceConnectivityCheckResult['stt'];
    if (effective.stt.provider === 'none') {
      sttResult = {
        ready: true,
        provider: 'none',
        messageZh: '将使用浏览器内置识别或系统语音输入法。',
        messageEn: 'Uses browser speech recognition or system voice IME.'
      };
    } else if (effective.stt.provider === 'local') {
      const ready = localSnap.runtime.ready
        && localSnap.models.some(m => m.id === effective.local.sttModelId && m.status === 'ready');
      sttResult = ready
        ? {
            ready: true,
            provider: 'local',
            messageZh: '内置本地语音识别模型（SenseVoice）已就绪，支持离线免手连续通话。',
            messageEn: 'Built-in local STT model (SenseVoice) is ready for offline hands-free calls.'
          }
        : {
            ready: false,
            provider: 'local',
            messageZh: '尚未下载内置语音识别模型，点击上方「下载」后即可免手连续对话。',
            messageEn: 'Built-in local STT model is not downloaded yet. Click Download above to enable hands-free STT.'
          };
    } else {
      const effectiveStt = this.resolveEffectiveSttConfig(effective);
      const hasKey = Boolean(effectiveStt.apiKey.trim());
      sttResult = hasKey
        ? {
            ready: true,
            provider: effective.stt.provider,
            messageZh: !effective.stt.apiKey.trim() && effective.openai.apiKey.trim()
              ? '已复用 OpenAI 兼容 API Key，云端语音识别就绪。'
              : '云端语音识别凭据已配置。',
            messageEn: !effective.stt.apiKey.trim() && effective.openai.apiKey.trim()
              ? 'Reusing OpenAI-compatible API key for speech recognition.'
              : 'Cloud speech recognition credentials are configured.'
          }
        : {
            ready: false,
            provider: effective.stt.provider,
            messageZh: '尚未填写语音识别 API Key，可填密钥或改用「内置本地识别」。',
            messageEn: 'Speech recognition API key is missing. Add a key or switch to Built-in Local STT.'
          };
    }

    return {
      ok: ttsResult.ready && sttResult.ready,
      tts: ttsResult,
      stt: sttResult
    };
  }

  getLocalModelsState(): Promise<LocalVoiceModelsSnapshot> {
    return this.localModels.getSnapshot();
  }

  checkLocalModels(): Promise<LocalVoiceModelsSnapshot> {
    return this.localModels.refreshFromDisk();
  }

  async startLocalModelDownload(input: {
    modelId?: string;
    modelIds?: readonly string[];
    mirror?: VoiceLocalDownloadMirror;
    force?: boolean;
  }): Promise<LocalVoiceModelsSnapshot> {
    const stored = await this.readStored();
    const mirror = input.mirror ?? stored.local.downloadMirror;
    if (input.modelIds && input.modelIds.length > 0) {
      return this.localModels.startBundleDownload(input.modelIds, { mirror, force: input.force });
    }
    if (input.modelId) {
      return this.localModels.startDownload(input.modelId, { mirror, force: input.force });
    }
    return this.localModels.startBundleDownload([], { mirror, force: input.force });
  }

  cancelLocalModelDownload(modelId: string): Promise<LocalVoiceModelsSnapshot> {
    return this.localModels.cancelDownload(modelId);
  }

  deleteLocalModel(modelId: string): Promise<LocalVoiceModelsSnapshot> {
    return this.localModels.deleteModel(modelId);
  }

  subscribeLocalModels(listener: LocalVoiceModelsListener): () => void {
    return this.localModels.subscribe(listener);
  }

  dispose(): void {
    this.localModels.dispose();
  }
}
