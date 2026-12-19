import { z } from 'zod';
import {
  BYTEPLUS_SG_VOLCENGINE_TTS_URL,
  DEFAULT_OPENAI_STT_BASE_URL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_VOLCENGINE_RESOURCE_ID,
  DEFAULT_VOLCENGINE_SPEAKER,
  DEFAULT_VOLCENGINE_STT_RESOURCE_ID,
  DEFAULT_VOLCENGINE_STT_URL,
  DEFAULT_VOLCENGINE_TTS_URL,
  filterSpokenText,
  OPENAI_VOICE_PRESETS,
  RuntimeError,
  VOICE_SECRET_KEEP_SENTINEL,
  VOLCENGINE_SPEAKER_PRESETS,
  voiceCodeBlockModes,
  voiceSttProviders,
  voiceTtsProviders,
  voiceVolcengineAuthModes,
  type ConfigRepository,
  type Locale,
  type PublicVoiceConfig,
  type VoiceCodeBlockMode,
  type VoiceSttProvider,
  type VoiceTtsProvider,
  type VoiceVolcengineAuthMode
} from '@agent-dock/agent-dock-shared';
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
  speed: z.number().min(0.5).max(2.0).optional(),
  codeBlockMode: z.enum(voiceCodeBlockModes).optional(),
  injectVoiceStyleHint: z.boolean().optional(),
  volcengine: z.object({
    baseUrl: httpUrlField(DEFAULT_VOLCENGINE_TTS_URL).optional(),
    authMode: z.enum(voiceVolcengineAuthModes).optional(),
    appId: z.string().trim().max(128).optional(),
    accessToken: z.string().max(1024).optional(),
    resourceId: z.string().trim().max(128).optional(),
    speaker: z.string().trim().max(200).optional()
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
    language: z.string().trim().max(32).optional(),
    volcengineAppId: z.string().trim().max(128).optional(),
    volcengineResourceId: z.string().trim().max(128).optional()
  }).optional()
});

export type VoiceConfigInput = z.infer<typeof voiceConfigInputSchema>;

interface StoredVoiceConfig {
  enabled: boolean;
  ttsProvider: VoiceTtsProvider;
  autoSpeak: boolean;
  speed: number;
  codeBlockMode: VoiceCodeBlockMode;
  injectVoiceStyleHint: boolean;
  volcengine: {
    baseUrl: string;
    authMode: VoiceVolcengineAuthMode;
    appId: string;
    accessTokenEnc: string;
    resourceId: string;
    speaker: string;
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
    volcengineAppId: string;
    volcengineResourceId: string;
  };
}

interface DecryptedVoiceConfig {
  enabled: boolean;
  ttsProvider: VoiceTtsProvider;
  autoSpeak: boolean;
  speed: number;
  codeBlockMode: VoiceCodeBlockMode;
  injectVoiceStyleHint: boolean;
  volcengine: {
    baseUrl: string;
    authMode: VoiceVolcengineAuthMode;
    appId: string;
    accessToken: string;
    resourceId: string;
    speaker: string;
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
    volcengineAppId: string;
    volcengineResourceId: string;
  };
}

export interface VoiceConfigResponse {
  config: PublicVoiceConfig;
  presets: {
    volcengine: typeof VOLCENGINE_SPEAKER_PRESETS;
    openai: typeof OPENAI_VOICE_PRESETS;
    volcengineEndpoints: ReadonlyArray<{ id: string; url: string; labelZh: string; labelEn: string }>;
  };
}

const VOLCENGINE_ENDPOINTS = [
  {
    id: 'cn',
    url: DEFAULT_VOLCENGINE_TTS_URL,
    labelZh: '火山引擎中国区（openspeech.bytedance.com）',
    labelEn: 'Volcengine China (openspeech.bytedance.com)'
  },
  {
    id: 'sg',
    url: BYTEPLUS_SG_VOLCENGINE_TTS_URL,
    labelZh: 'BytePlus 新加坡节点（ap-southeast-1）',
    labelEn: 'BytePlus Singapore (ap-southeast-1)'
  }
] as const;

function defaultStoredConfig(): StoredVoiceConfig {
  return {
    enabled: false,
    ttsProvider: 'volcengine',
    autoSpeak: true,
    speed: 1.05,
    codeBlockMode: 'brief',
    injectVoiceStyleHint: true,
    volcengine: {
      baseUrl: DEFAULT_VOLCENGINE_TTS_URL,
      authMode: 'app-access',
      appId: '',
      accessTokenEnc: '',
      resourceId: DEFAULT_VOLCENGINE_RESOURCE_ID,
      speaker: DEFAULT_VOLCENGINE_SPEAKER
    },
    openai: {
      baseUrl: DEFAULT_OPENAI_TTS_BASE_URL,
      apiKeyEnc: '',
      model: DEFAULT_OPENAI_TTS_MODEL,
      voice: DEFAULT_OPENAI_TTS_VOICE
    },
    stt: {
      provider: 'none',
      baseUrl: DEFAULT_OPENAI_STT_BASE_URL,
      apiKeyEnc: '',
      model: DEFAULT_OPENAI_STT_MODEL,
      language: 'zh',
      volcengineAppId: '',
      volcengineResourceId: DEFAULT_VOLCENGINE_STT_RESOURCE_ID
    }
  };
}

export interface VoiceServiceOptions {
  config: ConfigRepository;
  fetcher?: VoiceFetch;
  /** Optional deterministic secret for tests; defaults to per-instance random key material. */
  encryptionSecret?: string;
}

export class VoiceService {
  private readonly secretBox: VoiceSecretBox;
  private readonly fetcher: VoiceFetch;

  constructor(private readonly options: VoiceServiceOptions) {
    this.secretBox = new VoiceSecretBox(options.config, options.encryptionSecret);
    this.fetcher = options.fetcher ?? globalThis.fetch;
  }

  private async readStored(): Promise<StoredVoiceConfig> {
    const base = defaultStoredConfig();
    const raw = await this.options.config.get(voiceConfigStorageKey);
    if (!raw || !raw.trim()) return base;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredVoiceConfig>;
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : base.enabled,
        ttsProvider: parsed.ttsProvider === 'openai' ? 'openai' : 'volcengine',
        autoSpeak: typeof parsed.autoSpeak === 'boolean' ? parsed.autoSpeak : base.autoSpeak,
        speed: typeof parsed.speed === 'number' && Number.isFinite(parsed.speed)
          ? Math.max(0.5, Math.min(2.0, parsed.speed))
          : base.speed,
        codeBlockMode: parsed.codeBlockMode === 'skip' ? 'skip' : 'brief',
        injectVoiceStyleHint: typeof parsed.injectVoiceStyleHint === 'boolean' ? parsed.injectVoiceStyleHint : base.injectVoiceStyleHint,
        volcengine: {
          baseUrl: typeof parsed.volcengine?.baseUrl === 'string' && isValidHttpUrl(parsed.volcengine.baseUrl)
            ? parsed.volcengine.baseUrl
            : base.volcengine.baseUrl,
          authMode: parsed.volcengine?.authMode === 'api-key' ? 'api-key' : 'app-access',
          appId: typeof parsed.volcengine?.appId === 'string' ? parsed.volcengine.appId : base.volcengine.appId,
          accessTokenEnc: typeof parsed.volcengine?.accessTokenEnc === 'string' ? parsed.volcengine.accessTokenEnc : '',
          resourceId: typeof parsed.volcengine?.resourceId === 'string' && parsed.volcengine.resourceId.trim()
            ? parsed.volcengine.resourceId.trim()
            : base.volcengine.resourceId,
          speaker: typeof parsed.volcengine?.speaker === 'string' && parsed.volcengine.speaker.trim()
            ? parsed.volcengine.speaker.trim()
            : base.volcengine.speaker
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
          provider: parsed.stt?.provider === 'openai' || parsed.stt?.provider === 'volcengine' ? parsed.stt.provider : 'none',
          baseUrl: typeof parsed.stt?.baseUrl === 'string' && isValidHttpUrl(parsed.stt.baseUrl)
            ? parsed.stt.baseUrl
            : base.stt.baseUrl,
          apiKeyEnc: typeof parsed.stt?.apiKeyEnc === 'string' ? parsed.stt.apiKeyEnc : '',
          model: typeof parsed.stt?.model === 'string' && parsed.stt.model.trim()
            ? parsed.stt.model.trim()
            : base.stt.model,
          language: typeof parsed.stt?.language === 'string' ? parsed.stt.language.trim() : base.stt.language,
          volcengineAppId: typeof parsed.stt?.volcengineAppId === 'string' ? parsed.stt.volcengineAppId : '',
          volcengineResourceId: typeof parsed.stt?.volcengineResourceId === 'string' && parsed.stt.volcengineResourceId.trim()
            ? parsed.stt.volcengineResourceId.trim()
            : base.stt.volcengineResourceId
        }
      };
    } catch {
      return base;
    }
  }

  private async readDecrypted(): Promise<DecryptedVoiceConfig> {
    const stored = await this.readStored();
    const [volcToken, openaiKey, sttKey] = await Promise.all([
      this.secretBox.decrypt(stored.volcengine.accessTokenEnc),
      this.secretBox.decrypt(stored.openai.apiKeyEnc),
      this.secretBox.decrypt(stored.stt.apiKeyEnc)
    ]);
    return {
      enabled: stored.enabled,
      ttsProvider: stored.ttsProvider,
      autoSpeak: stored.autoSpeak,
      speed: stored.speed,
      codeBlockMode: stored.codeBlockMode,
      injectVoiceStyleHint: stored.injectVoiceStyleHint,
      volcengine: {
        baseUrl: stored.volcengine.baseUrl,
        authMode: stored.volcengine.authMode,
        appId: stored.volcengine.appId,
        accessToken: volcToken,
        resourceId: stored.volcengine.resourceId,
        speaker: stored.volcengine.speaker
      },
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
        language: stored.stt.language,
        volcengineAppId: stored.stt.volcengineAppId,
        volcengineResourceId: stored.stt.volcengineResourceId
      }
    };
  }

  /**
   * Strictly explicit field projection — never spreads stored config and never emits raw API keys/tokens.
   */
  private toPublic(config: DecryptedVoiceConfig): PublicVoiceConfig {
    const volcConfigured = Boolean(
      config.volcengine.accessToken.trim()
      && (config.volcengine.authMode === 'api-key' || config.volcengine.appId.trim())
    );
    const openaiConfigured = Boolean(config.openai.apiKey.trim());
    const ttsConfigured = config.ttsProvider === 'openai' ? openaiConfigured : volcConfigured;
    const sttConfigured = config.stt.provider !== 'none' && Boolean(config.stt.apiKey.trim());

    const maskedVolc = maskVoiceSecret(config.volcengine.accessToken);
    const maskedOpenai = maskVoiceSecret(config.openai.apiKey);
    const maskedStt = maskVoiceSecret(config.stt.apiKey);

    return {
      enabled: config.enabled,
      ttsProvider: config.ttsProvider,
      autoSpeak: config.autoSpeak,
      speed: config.speed,
      codeBlockMode: config.codeBlockMode,
      injectVoiceStyleHint: config.injectVoiceStyleHint,
      volcengine: {
        baseUrl: config.volcengine.baseUrl,
        authMode: config.volcengine.authMode,
        appId: config.volcengine.appId,
        resourceId: config.volcengine.resourceId,
        speaker: config.volcengine.speaker,
        hasAccessToken: Boolean(config.volcengine.accessToken.trim()),
        ...(maskedVolc ? { maskedAccessToken: maskedVolc } : {})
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
        volcengineAppId: config.stt.volcengineAppId,
        volcengineResourceId: config.stt.volcengineResourceId,
        hasApiKey: Boolean(config.stt.apiKey.trim()),
        ...(maskedStt ? { maskedApiKey: maskedStt } : {})
      },
      ttsConfigured,
      sttConfigured
    };
  }

  async getPublicState(): Promise<VoiceConfigResponse> {
    const decrypted = await this.readDecrypted();
    return {
      config: this.toPublic(decrypted),
      presets: {
        volcengine: VOLCENGINE_SPEAKER_PRESETS,
        openai: OPENAI_VOICE_PRESETS,
        volcengineEndpoints: VOLCENGINE_ENDPOINTS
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
    if (nextSttProvider === 'volcengine' && !input.stt?.baseUrl?.trim() && prev.stt.provider !== 'volcengine') {
      nextSttBaseUrl = DEFAULT_VOLCENGINE_STT_URL;
    } else if (nextSttProvider === 'openai' && !input.stt?.baseUrl?.trim() && prev.stt.provider !== 'openai') {
      nextSttBaseUrl = DEFAULT_OPENAI_STT_BASE_URL;
    }
    if (nextSttProvider !== 'none' && !isValidHttpUrl(nextSttBaseUrl)) {
      throw new RuntimeError('INVALID_VOICE_CONFIG', 'STT Base URL 必须是合法的 http:// 或 https:// 地址', 400);
    }

    const [volcTokenEnc, openaiKeyEnc, sttKeyEnc] = await Promise.all([
      this.mergeSecret(input.volcengine?.accessToken, prev.volcengine.accessTokenEnc),
      this.mergeSecret(input.openai?.apiKey, prev.openai.apiKeyEnc),
      this.mergeSecret(input.stt?.apiKey, prev.stt.apiKeyEnc)
    ]);

    const nextStored: StoredVoiceConfig = {
      enabled: input.enabled ?? prev.enabled,
      ttsProvider: input.ttsProvider ?? prev.ttsProvider,
      autoSpeak: input.autoSpeak ?? prev.autoSpeak,
      speed: input.speed ?? prev.speed,
      codeBlockMode: input.codeBlockMode ?? prev.codeBlockMode,
      injectVoiceStyleHint: input.injectVoiceStyleHint ?? prev.injectVoiceStyleHint,
      volcengine: {
        baseUrl: input.volcengine?.baseUrl ?? prev.volcengine.baseUrl,
        authMode: input.volcengine?.authMode ?? prev.volcengine.authMode,
        appId: input.volcengine?.appId ?? prev.volcengine.appId,
        accessTokenEnc: volcTokenEnc,
        resourceId: input.volcengine?.resourceId || prev.volcengine.resourceId,
        speaker: input.volcengine?.speaker || prev.volcengine.speaker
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
        language: input.stt?.language ?? prev.stt.language,
        volcengineAppId: input.stt?.volcengineAppId ?? prev.stt.volcengineAppId,
        volcengineResourceId: input.stt?.volcengineResourceId || prev.stt.volcengineResourceId
      }
    };

    await this.options.config.set(voiceConfigStorageKey, JSON.stringify(nextStored));
    return this.getPublicState();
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

    return synthesizeTtsStream(
      {
        provider: config.ttsProvider,
        text: bounded,
        speed: input.speed ?? config.speed,
        volcengine: config.volcengine,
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
    let effective = saved;
    if (input.draft) {
      const parsed = voiceConfigInputSchema.safeParse(input.draft);
      if (!parsed.success) {
        throw new RuntimeError('INVALID_VOICE_CONFIG', '试听参数不合法', 400);
      }
      const d = parsed.data;
      const resolveDraftSecret = (candidate: string | undefined, fallback: string) => {
        if (candidate === undefined || candidate === VOICE_SECRET_KEEP_SENTINEL) return fallback;
        return candidate.trim();
      };
      effective = {
        ...saved,
        ttsProvider: d.ttsProvider ?? saved.ttsProvider,
        speed: d.speed ?? saved.speed,
        volcengine: {
          baseUrl: d.volcengine?.baseUrl ?? saved.volcengine.baseUrl,
          authMode: d.volcengine?.authMode ?? saved.volcengine.authMode,
          appId: d.volcengine?.appId ?? saved.volcengine.appId,
          accessToken: resolveDraftSecret(d.volcengine?.accessToken, saved.volcengine.accessToken),
          resourceId: d.volcengine?.resourceId || saved.volcengine.resourceId,
          speaker: d.volcengine?.speaker || saved.volcengine.speaker
        },
        openai: {
          baseUrl: d.openai?.baseUrl ?? saved.openai.baseUrl,
          apiKey: resolveDraftSecret(d.openai?.apiKey, saved.openai.apiKey),
          model: d.openai?.model || saved.openai.model,
          voice: d.openai?.voice || saved.openai.voice
        }
      };
    }

    const locale: Locale = input.locale ?? 'zh-CN';
    const sampleText = (input.text?.trim() || (
      locale === 'en-US'
        ? 'Hello! AgentDock voice conversation is ready. You can interrupt me anytime.'
        : '你好，我是 AgentDock 语音助手，只播报正文结论，你可以随时打断我。'
    )).slice(0, 300);

    return synthesizeTtsStream(
      {
        provider: effective.ttsProvider,
        text: sampleText,
        speed: effective.speed,
        volcengine: effective.volcengine,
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
    return transcribeVoiceAudio(
      {
        config: config.stt,
        audioBuffer,
        mimeType: input.mimeType?.trim() || 'audio/webm',
        language: input.language,
        signal
      },
      this.fetcher
    );
  }
}
