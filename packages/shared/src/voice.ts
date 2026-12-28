import { defaultOutputPluginRegistry } from './output-plugins/registry.js';
import type { Locale } from './i18n/index.js';
import { isAgentStreamErrorText, isAgentWarningText } from './turn-outcome.js';

export const voiceTtsProviders = ['local', 'volcengine', 'openai'] as const;
export type VoiceTtsProvider = (typeof voiceTtsProviders)[number];

export const voiceSttProviders = ['none', 'local', 'openai', 'volcengine'] as const;
export type VoiceSttProvider = (typeof voiceSttProviders)[number];

export const voiceVolcengineAuthModes = ['api-key', 'app-access'] as const;
export type VoiceVolcengineAuthMode = (typeof voiceVolcengineAuthModes)[number];

export const voiceCodeBlockModes = ['brief', 'skip'] as const;
export type VoiceCodeBlockMode = (typeof voiceCodeBlockModes)[number];

export const voiceConversationModes = ['direct', 'discuss'] as const;
export type VoiceConversationMode = (typeof voiceConversationModes)[number];

export const voiceBargeInSensitivities = ['sensitive', 'balanced', 'conservative'] as const;
export type VoiceBargeInSensitivity = (typeof voiceBargeInSensitivities)[number];

export const voiceInterruptPolicies = ['interrupt', 'queue'] as const;
export type VoiceInterruptPolicy = (typeof voiceInterruptPolicies)[number];

export const voiceLocalDownloadMirrors = ['auto', 'github', 'ghproxy'] as const;
export type VoiceLocalDownloadMirror = (typeof voiceLocalDownloadMirrors)[number];

export const VOICE_SECRET_KEEP_SENTINEL = '__AGENTDOCK_KEEP_VOICE_SECRET__';

export const DEFAULT_VOICE_SILENCE_COMMIT_MS = 2400;
export const MIN_VOICE_SILENCE_COMMIT_MS = 1000;
export const MAX_VOICE_SILENCE_COMMIT_MS = 6000;

export const DEFAULT_LOCAL_TTS_MODEL_ID = 'kokoro-int8-multi-lang-v1_1';
export const DEFAULT_LOCAL_STT_MODEL_ID = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
export const DEFAULT_LOCAL_TTS_SPEAKER_ID = 3;

export const DEFAULT_VOLCENGINE_TTS_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
export const BYTEPLUS_SG_VOLCENGINE_TTS_URL = 'https://voice.ap-southeast-1.bytepluses.com/api/v3/tts/unidirectional';
export const DEFAULT_VOLCENGINE_RESOURCE_ID = 'seed-tts-2.0';
export const DEFAULT_VOLCENGINE_SPEAKER = 'zh_female_vv_uranus_bigtts';

export const DEFAULT_OPENAI_TTS_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_TTS_MODEL = 'gpt-4o-mini-tts';
export const DEFAULT_OPENAI_TTS_VOICE = 'coral';

export const DEFAULT_VOLCENGINE_STT_URL = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash';
export const DEFAULT_VOLCENGINE_STT_RESOURCE_ID = 'volc.bigasr.auc_turbo';
export const DEFAULT_OPENAI_STT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_STT_MODEL = 'gpt-4o-mini-transcribe';

export const VOLCENGINE_CONSOLE_LINKS = {
  appList: 'https://console.volcengine.com/speech/app',
  ttsService: 'https://console.volcengine.com/speech/service/10007',
  asrService: 'https://console.volcengine.com/speech/service/10011'
} as const;

export interface VoiceSilencePreset {
  ms: number;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
}

export const VOICE_SILENCE_PRESETS: readonly VoiceSilencePreset[] = [
  {
    ms: 1800,
    labelZh: '紧凑 · 1.8 秒',
    labelEn: 'Snappy · 1.8s',
    descriptionZh: '语速较快、很少中途停顿时使用',
    descriptionEn: 'For brisk, continuous speech with short pauses'
  },
  {
    ms: 2400,
    labelZh: '自然 · 2.4 秒',
    labelEn: 'Natural · 2.4s',
    descriptionZh: '日常交流与开车盲操均衡推荐',
    descriptionEn: 'Balanced for natural hands-free conversation'
  },
  {
    ms: 3200,
    labelZh: '从容 · 3.2 秒',
    labelEn: 'Relaxed · 3.2s',
    descriptionZh: '适合边想边说，不易被换气打断',
    descriptionEn: 'Extra breathing room while thinking mid-sentence'
  },
  {
    ms: 4200,
    labelZh: '深度思考 · 4.2 秒',
    labelEn: 'Deep Thought · 4.2s',
    descriptionZh: '长停顿组织复杂思路时不提前发送',
    descriptionEn: 'Long pause tolerance for complex requirements'
  }
];

export type LocalVoiceModelKind = 'tts' | 'stt';

export interface LocalVoiceModelSpec {
  id: string;
  kind: LocalVoiceModelKind;
  nameZh: string;
  nameEn: string;
  descriptionZh: string;
  descriptionEn: string;
  languages: readonly string[];
  approxBytes: number;
  archiveExt: '.tar.bz2';
  extractedDirName: string;
  primaryUrl: string;
  mirrorUrls: readonly string[];
  requiredFiles: readonly string[];
  recommended: boolean;
}

export const LOCAL_VOICE_MODEL_CATALOG: readonly LocalVoiceModelSpec[] = [
  {
    id: DEFAULT_LOCAL_STT_MODEL_ID,
    kind: 'stt',
    nameZh: 'SenseVoice Small（中英多语识别）',
    nameEn: 'SenseVoice Small (Multilingual STT)',
    descriptionZh: '轻量高准度本地语音转文字，支持中英混说与自动标点',
    descriptionEn: 'Fast local speech recognition supporting Chinese/English code-switching with punctuation',
    languages: ['zh', 'en', 'yue', 'ja', 'ko'],
    approxBytes: 163_002_883,
    archiveExt: '.tar.bz2',
    extractedDirName: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17',
    primaryUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
    mirrorUrls: [
      'https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
      'https://ghfast.top/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2'
    ],
    requiredFiles: ['model.int8.onnx', 'tokens.txt'],
    recommended: true
  },
  {
    id: DEFAULT_LOCAL_TTS_MODEL_ID,
    kind: 'tts',
    nameZh: 'Kokoro v1.1（中英自然音色）',
    nameEn: 'Kokoro v1.1 (Bilingual Natural TTS)',
    descriptionZh: '轻量离线中英双语语音合成，内置多款自然男女声',
    descriptionEn: 'Compact offline Chinese & English neural speech synthesis with multiple natural voices',
    languages: ['zh', 'en'],
    approxBytes: 147_082_503,
    archiveExt: '.tar.bz2',
    extractedDirName: 'kokoro-int8-multi-lang-v1_1',
    primaryUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2',
    mirrorUrls: [
      'https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2',
      'https://ghfast.top/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2'
    ],
    requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt'],
    recommended: true
  }
];

export interface LocalTtsSpeakerPreset {
  id: number;
  code: string;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
}

export const LOCAL_TTS_SPEAKER_PRESETS: readonly LocalTtsSpeakerPreset[] = [
  { id: 3, code: 'zf_001', labelZh: '小晴（自然中文女声）', labelEn: 'Xiaoqing (Natural Chinese Female)', descriptionZh: '清晰温和，适合日常中文与中英混读', descriptionEn: 'Clear and warm bilingual female voice' },
  { id: 14, code: 'zf_021', labelZh: '知夏（柔润中文女声）', labelEn: 'Zhixia (Gentle Chinese Female)', descriptionZh: '语气柔和舒缓，久听不累', descriptionEn: 'Soft, soothing female tone' },
  { id: 25, code: 'zf_040', labelZh: '思语（明快中文女声）', labelEn: 'Siyu (Crisp Chinese Female)', descriptionZh: '节奏利落，适合快速沟通进度', descriptionEn: 'Crisp and upbeat pacing' },
  { id: 58, code: 'zm_009', labelZh: '沉舟（稳重中文男声）', labelEn: 'Chenzhou (Steady Chinese Male)', descriptionZh: '沉稳低缓，适合播报结论与建议', descriptionEn: 'Steady, composed male voice' },
  { id: 70, code: 'zm_027', labelZh: '明远（清爽中文男声）', labelEn: 'Mingyuan (Clear Chinese Male)', descriptionZh: '干净清晰的青年男声', descriptionEn: 'Clean, articulate male voice' },
  { id: 0, code: 'af_maple', labelZh: 'Maple（自然美式女声）', labelEn: 'Maple (US English Female)', descriptionZh: '自然流畅的美式英语女声', descriptionEn: 'Natural US English female voice' },
  { id: 2, code: 'bf_vale', labelZh: 'Vale（优雅英式女声）', labelEn: 'Vale (UK English Female)', descriptionZh: '温和清晰的英式英语女声', descriptionEn: 'Warm UK English female voice' }
];

export type LocalVoiceModelDownloadStatus = 'not_installed' | 'downloading' | 'extracting' | 'ready' | 'error';

export type LocalVoiceModelPhase = 'idle' | 'runtime' | 'downloading' | 'extracting' | 'verifying' | 'ready' | 'error';

export interface LocalVoiceModelState {
  id: string;
  kind: LocalVoiceModelKind;
  nameZh: string;
  nameEn: string;
  descriptionZh: string;
  descriptionEn: string;
  languages: readonly string[];
  approxBytes: number;
  recommended: boolean;
  status: LocalVoiceModelDownloadStatus;
  phase: LocalVoiceModelPhase;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  installedBytes: number;
  installedAt?: string;
  sourceUrl?: string;
  attempt?: number;
  maxAttempts?: number;
  error?: string;
}

export interface LocalVoiceRuntimeState {
  ready: boolean;
  installing: boolean;
  packageName: string;
  error?: string;
}

export interface LocalVoiceModelsSnapshot {
  modelsDir: string;
  runtime: LocalVoiceRuntimeState;
  models: readonly LocalVoiceModelState[];
  totalInstalledBytes: number;
  allRecommendedReady: boolean;
}

export interface VoiceConnectivityCheckItem {
  ready: boolean;
  provider: string;
  latencyMs?: number;
  messageZh: string;
  messageEn: string;
}

export interface VoiceConnectivityCheckResult {
  ok: boolean;
  tts: VoiceConnectivityCheckItem;
  stt: VoiceConnectivityCheckItem;
}

export interface VoiceSpeakerPreset {
  id: string;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
  /** Volcengine speaker generation requires matching X-Api-Resource-Id (2.0 vs 1.0). */
  resourceId?: string;
}

export const VOLCENGINE_SPEAKER_PRESETS: readonly VoiceSpeakerPreset[] = [
  {
    id: 'zh_female_vv_uranus_bigtts',
    labelZh: 'Vivi 2.0（自然女声）',
    labelEn: 'Vivi 2.0 (Natural Female)',
    descriptionZh: '豆包 2.0 通用中英混读，语气自然亲切',
    descriptionEn: 'Doubao 2.0 bilingual voice with natural cadence',
    resourceId: 'seed-tts-2.0'
  },
  {
    id: 'zh_female_xiaohe_uranus_bigtts',
    labelZh: '小何 2.0（知性女声）',
    labelEn: 'Xiaohe 2.0 (Calm Female)',
    descriptionZh: '豆包 2.0 温润知性，适合日常沟通汇报',
    descriptionEn: 'Doubao 2.0 warm & steady tone for briefings',
    resourceId: 'seed-tts-2.0'
  },
  {
    id: 'zh_female_shuangkuaisisi_uranus_bigtts',
    labelZh: '爽快思思 2.0（干练女声）',
    labelEn: 'Sisi 2.0 (Crisp Female)',
    descriptionZh: '豆包 2.0 明快利落，适合快速讨论需求',
    descriptionEn: 'Doubao 2.0 crisp & upbeat for fast brainstorming',
    resourceId: 'seed-tts-2.0'
  },
  {
    id: 'zh_female_cancan_mars_bigtts',
    labelZh: '灿灿 1.0（通用女声）',
    labelEn: 'Cancan 1.0 (General Female)',
    descriptionZh: '豆包 1.0 经典音色（需 seed-tts-1.0）',
    descriptionEn: 'Doubao 1.0 classic timbre (uses seed-tts-1.0)',
    resourceId: 'seed-tts-1.0'
  },
  {
    id: 'zh_male_wennuanahu_moon_bigtts',
    labelZh: '温暖阿虎 1.0（沉稳男声）',
    labelEn: 'Warm Ahu 1.0 (Calm Male)',
    descriptionZh: '豆包 1.0 亲和沉稳男声（需 seed-tts-1.0）',
    descriptionEn: 'Doubao 1.0 warm male voice (uses seed-tts-1.0)',
    resourceId: 'seed-tts-1.0'
  }
];

export const OPENAI_VOICE_PRESETS: readonly VoiceSpeakerPreset[] = [
  { id: 'coral', labelZh: 'Coral（自然明亮）', labelEn: 'Coral (Bright & Natural)', descriptionZh: '自然对话女声', descriptionEn: 'Natural conversational voice' },
  { id: 'alloy', labelZh: 'Alloy（均衡中性）', labelEn: 'Alloy (Balanced)', descriptionZh: '均衡清晰中性声', descriptionEn: 'Clear balanced timbre' },
  { id: 'ash', labelZh: 'Ash（沉稳男声）', labelEn: 'Ash (Calm Male)', descriptionZh: '沉稳低缓男声', descriptionEn: 'Steady calm male voice' },
  { id: 'nova', labelZh: 'Nova（清脆清晰）', labelEn: 'Nova (Crisp)', descriptionZh: '清晰流畅女声', descriptionEn: 'Crisp articulate voice' },
  { id: 'sage', labelZh: 'Sage（温和从容）', labelEn: 'Sage (Gentle)', descriptionZh: '温和叙事声', descriptionEn: 'Gentle reflective tone' },
  { id: 'echo', labelZh: 'Echo（柔和男声）', labelEn: 'Echo (Soft Male)', descriptionZh: '柔和男声', descriptionEn: 'Soft male timbre' },
  { id: 'shimmer', labelZh: 'Shimmer（轻快女声）', labelEn: 'Shimmer (Light)', descriptionZh: '轻快清晰', descriptionEn: 'Light expressive tone' }
];

export interface PublicVoiceConfig {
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
  volcengine: {
    baseUrl: string;
    authMode: VoiceVolcengineAuthMode;
    appId: string;
    resourceId: string;
    speaker: string;
    reuseKeyForStt: boolean;
    hasAccessToken: boolean;
    maskedAccessToken?: string;
  };
  openai: {
    baseUrl: string;
    model: string;
    voice: string;
    hasApiKey: boolean;
    maskedApiKey?: string;
  };
  stt: {
    provider: VoiceSttProvider;
    baseUrl: string;
    model: string;
    language: string;
    volcengineAppId: string;
    volcengineResourceId: string;
    hasApiKey: boolean;
    maskedApiKey?: string;
  };
  ttsConfigured: boolean;
  sttConfigured: boolean;
}

export const DEFAULT_PUBLIC_VOICE_CONFIG: PublicVoiceConfig = {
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
  volcengine: {
    baseUrl: DEFAULT_VOLCENGINE_TTS_URL,
    authMode: 'api-key',
    appId: '',
    resourceId: DEFAULT_VOLCENGINE_RESOURCE_ID,
    speaker: DEFAULT_VOLCENGINE_SPEAKER,
    reuseKeyForStt: true,
    hasAccessToken: false
  },
  openai: {
    baseUrl: DEFAULT_OPENAI_TTS_BASE_URL,
    model: DEFAULT_OPENAI_TTS_MODEL,
    voice: DEFAULT_OPENAI_TTS_VOICE,
    hasApiKey: false
  },
  stt: {
    provider: 'local',
    baseUrl: DEFAULT_OPENAI_STT_BASE_URL,
    model: DEFAULT_OPENAI_STT_MODEL,
    language: 'zh',
    volcengineAppId: '',
    volcengineResourceId: DEFAULT_VOLCENGINE_STT_RESOURCE_ID,
    hasApiKey: false
  },
  ttsConfigured: false,
  sttConfigured: false
};

export function findLocalVoiceModelSpec(modelId: string): LocalVoiceModelSpec | undefined {
  return LOCAL_VOICE_MODEL_CATALOG.find(item => item.id === modelId);
}

export const VOICE_PROGRESS_CUE_MESSAGE_ID = '__agentdock_voice_progress_cue__';

const PROGRESS_CUES_ZH = {
  thinking: [
    '好，我想一下。',
    '还在分析中，稍等一下。',
    '这个问题有点细节，我继续梳理一下。'
  ],
  tool: [
    '好，我查一下。',
    '正在处理中，马上就好。',
    '工具还在执行，请稍等片刻。'
  ]
} as const;

const PROGRESS_CUES_EN = {
  thinking: [
    'Got it, let me think for a moment.',
    'Still working through the details, one second.',
    'Almost there, wrapping up my thoughts.'
  ],
  tool: [
    'Sure, checking that now.',
    'Still running the task, hang on a moment.',
    'Taking a bit longer, continuing to process.'
  ]
} as const;

export function pickVoiceProgressCue(
  stage: 'thinking' | 'tool',
  stepIndex: number,
  locale: Locale = 'zh-CN'
): string {
  const pool = locale === 'en-US' ? PROGRESS_CUES_EN[stage] : PROGRESS_CUES_ZH[stage];
  const clamped = Math.max(0, Math.min(pool.length - 1, Math.floor(stepIndex)));
  return pool[clamped]!;
}

export interface SpeakableEventLike {
  type?: string;
  data?: Record<string, unknown> | null;
}

/**
 * Strictly allowlist assistant prose text events only.
 * Thinking, tool calls, tool results, permission prompts, status updates, and terminal streams are never spoken.
 */
export function isSpeakableAssistantEvent(event: SpeakableEventLike | null | undefined): event is { type: 'text'; data: Record<string, unknown> & { text: string } } {
  if (!event || event.type !== 'text') return false;
  const data = event.data;
  if (!data || typeof data !== 'object') return false;
  if (data.role === 'user') return false;
  if (typeof data.text !== 'string' || !data.text.length) return false;
  if (isAgentWarningText(data.text) || isAgentStreamErrorText(data.text)) return false;
  return true;
}

export interface SpokenFilterOptions {
  locale?: Locale;
  codeBlockMode?: VoiceCodeBlockMode;
  streaming?: boolean;
}

export interface SpokenFilterResult {
  text: string;
  hadCodeBlock: boolean;
  hadTable: boolean;
  hadInteractiveCard: boolean;
  cardTitle?: string;
}

const CODE_BLOCK_CUE: Record<Locale, string> = {
  'zh-CN': '代码已输出在屏幕上。',
  'en-US': 'Code shown on screen.'
};

const TABLE_CUE: Record<Locale, string> = {
  'zh-CN': '表格详情已在屏幕上展示。',
  'en-US': 'Table details are shown on screen.'
};

const CARD_CUE: Record<Locale, string> = {
  'zh-CN': '界面上发出了一个交互卡片，请直接点选确认。',
  'en-US': 'An interactive card is ready on screen for your selection.'
};

/** Strip any `<agentdock-...>` XML tags (complete or unclosed streaming tails). */
function stripAgentDockXml(raw: string, streaming: boolean): { text: string; hadInteractiveCard: boolean; cardTitle?: string } {
  let working = raw;
  let hadInteractiveCard = false;
  let cardTitle: string | undefined;

  const split = defaultOutputPluginRegistry.splitStreamingOutput(working, streaming);
  if (split.kind === 'complete') {
    hadInteractiveCard = true;
    const plugin = defaultOutputPluginRegistry.get(split.pluginId);
    const title = plugin?.getTitle?.(split.spec);
    if (title?.trim()) cardTitle = title.trim();
    working = split.proseText;
  } else if (split.kind === 'pending') {
    hadInteractiveCard = true;
    if (split.partialTitle?.trim()) cardTitle = split.partialTitle.trim();
    working = split.proseText;
  }

  // Fallback sweep for any remaining `<agentdock-*>` blocks or trailing unclosed prefixes.
  const fullTagRe = /<agentdock-[a-z0-9-]+(?:\s[^>]*)?>[\s\S]*?<\/agentdock-[a-z0-9-]+>/gi;
  if (fullTagRe.test(working)) {
    hadInteractiveCard = true;
    working = working.replace(fullTagRe, '');
  }
  const openTailRe = /<agentdock-[a-z0-9-]*(?:\s[\s\S]*)?$/i;
  if (openTailRe.test(working)) {
    hadInteractiveCard = true;
    working = working.replace(openTailRe, '');
  }

  return { text: working, hadInteractiveCard, cardTitle };
}

function collapsePathLikeToken(token: string): string {
  const cleaned = token.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  if (segments.length <= 1) return cleaned;
  const base = segments.at(-1) ?? '';
  // Skip noisy opaque hashes or deeply nested paths without readable file names.
  if (!base || base.length > 48) return '';
  return base;
}

function stripMarkdownTables(input: string, locale: Locale, codeBlockMode: VoiceCodeBlockMode): { text: string; hadTable: boolean } {
  const lines = input.split('\n');
  const out: string[] = [];
  let hadTable = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const next = lines[i + 1] ?? '';
    const isTableHeader = /^\s*\|?.+\|.+\|?\s*$/.test(line) && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(next);
    if (isTableHeader) {
      hadTable = true;
      i += 2;
      while (i < lines.length && /^\s*\|?.+\|.*$/.test(lines[i] ?? '') && (lines[i] ?? '').trim().length > 0) {
        i += 1;
      }
      if (codeBlockMode === 'brief') {
        out.push(TABLE_CUE[locale]);
      }
      continue;
    }
    out.push(line);
    i += 1;
  }
  return { text: out.join('\n'), hadTable };
}

function stripFencedCodeBlocks(input: string, locale: Locale, codeBlockMode: VoiceCodeBlockMode): { text: string; hadCodeBlock: boolean } {
  const lines = input.split('\n');
  const out: string[] = [];
  let hadCodeBlock = false;
  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;
  let emittedCueForAdjacent = false;

  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (match) {
      const token = match[1]!;
      const char = token[0]!;
      if (!activeFenceChar) {
        activeFenceChar = char;
        activeFenceLen = token.length;
        hadCodeBlock = true;
        continue;
      }
      if (char === activeFenceChar && token.length >= activeFenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
        if (codeBlockMode === 'brief' && !emittedCueForAdjacent) {
          out.push(CODE_BLOCK_CUE[locale]);
          emittedCueForAdjacent = true;
        }
        continue;
      }
    }
    if (!activeFenceChar) {
      if (line.trim().length > 0) emittedCueForAdjacent = false;
      out.push(line);
    }
  }

  return { text: out.join('\n'), hadCodeBlock };
}

/**
 * Pure SpokenFilter: cleans coding-agent Markdown, code fences, tables, URLs, long file paths,
 * and `<agentdock-*>` XML blocks into natural spoken prose.
 */
export function filterSpokenText(rawText: string, options: SpokenFilterOptions = {}): SpokenFilterResult {
  const locale: Locale = options.locale ?? 'zh-CN';
  const codeBlockMode: VoiceCodeBlockMode = options.codeBlockMode ?? 'brief';
  const streaming = options.streaming ?? false;

  if (!rawText || !rawText.trim()) {
    return { text: '', hadCodeBlock: false, hadTable: false, hadInteractiveCard: false };
  }

  const normalized = rawText.replace(/\r\n/g, '\n');
  const xmlStripped = stripAgentDockXml(normalized, streaming);
  const codeStripped = stripFencedCodeBlocks(xmlStripped.text, locale, codeBlockMode);
  const tableStripped = stripMarkdownTables(codeStripped.text, locale, codeBlockMode);

  let text = tableStripped.text;

  // Markdown images: drop completely (alt text is rarely natural when reading code replies)
  text = text.replace(/!\[[^\]]*]\([^)]*\)/g, ' ');

  // Markdown links: keep readable label, collapse file paths to basename, skip raw URL labels
  text = text.replace(/\[([^\]]+)]\(([^)]+)\)/g, (_m, rawLabel: string) => {
    const label = rawLabel.trim();
    if (!label || /^https?:\/\//i.test(label) || /^file:\/\//i.test(label)) return '';
    if (/(?:^|\/)(?:Users|home|var|tmp|etc|opt|src|apps|packages)\//i.test(label) || /^[A-Za-z]:\\/.test(label)) {
      return collapsePathLikeToken(label);
    }
    return label;
  });

  // Raw URLs (http/https/file)
  text = text.replace(/\b(?:https?|file):\/\/[^\s)\]>'"`]+/gi, ' ');

  // Long Unix/macOS/Windows file paths (3+ segments or deep absolute path)
  text = text.replace(/(?:~\/|\/(?:Users|home|var|tmp|opt|etc|Volumes|private)\/|[A-Za-z]:\\)[^\s,，。！？;；)\]`'"]+/g, match => {
    const collapsed = collapsePathLikeToken(match);
    return collapsed ? ` ${collapsed} ` : ' ';
  });
  text = text.replace(/\b(?:[a-zA-Z0-9_.-]+\/){3,}[a-zA-Z0-9_.-]+(?:#L\d+(?:-L?\d+)?)?\b/g, match => {
    const collapsed = collapsePathLikeToken(match);
    return collapsed ? ` ${collapsed} ` : ' ';
  });

  // Inline code spans: keep short readable token, collapse paths or noisy snippets
  text = text.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return '';
    if (trimmed.length > 48 || /[{};<>]/.test(trimmed)) return '';
    if (trimmed.includes('/') || trimmed.includes('\\')) return collapsePathLikeToken(trimmed);
    return trimmed;
  });

  // Strip Markdown structural syntax line-by-line
  text = text
    .split('\n')
    .map(line => {
      let cleaned = line.trim();
      if (!cleaned) return '';
      // Horizontal rules
      if (/^(?:[-*_]\s*){3,}$/.test(cleaned)) return '';
      // Headings, blockquotes, list bullets/numbers
      cleaned = cleaned.replace(/^#{1,6}\s+/, '');
      cleaned = cleaned.replace(/^>+\s*/, '');
      cleaned = cleaned.replace(/^(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
      // Emphasis & strikethrough
      cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, '$1');
      cleaned = cleaned.replace(/__([^_]+)__/g, '$1');
      cleaned = cleaned.replace(/~~([^~]+)~~/g, '$1');
      cleaned = cleaned.replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,!?;:，。！？；：])/g, '$1$2');
      // Residual HTML tags
      cleaned = cleaned.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>/g, '');
      return cleaned.trim();
    })
    .filter(Boolean)
    .join('\n');

  // Collapse excess horizontal spaces and repeated blank lines
  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .replace(/\s+([，。！？；：,.!?;:])/g, '$1')
    .trim();

  return {
    text,
    hadCodeBlock: codeStripped.hadCodeBlock,
    hadTable: tableStripped.hadTable,
    hadInteractiveCard: xmlStripped.hadInteractiveCard,
    ...(xmlStripped.cardTitle ? { cardTitle: xmlStripped.cardTitle } : {})
  };
}

export interface SentenceChunkerOptions {
  locale?: Locale;
  codeBlockMode?: VoiceCodeBlockMode;
  /** Emit first sentence sooner on clause boundary if no terminal punctuation yet. */
  firstSentenceSoftMaxChars?: number;
  /** Maximum chars before splitting on a soft clause boundary for subsequent sentences. */
  maxSentenceChars?: number;
  /** Minimum chars for an eager sentence split (prevents single-char hiccups). */
  minSentenceChars?: number;
  /** Announce a brief spoken cue when a trailing interactive XML card finishes. */
  announceInteractiveCard?: boolean;
}

const STRONG_BREAK_RE = /[。！？!?\n]/;
const SOFT_BREAK_RE = /[，；,;：:]/;

/**
 * Stateful streaming SentenceChunker.
 *
 * Accepts raw assistant_text deltas as they arrive from SSE, tracks cross-chunk code fences
 * and `<agentdock-*>` XML blocks so neither ever leaks into speech, filters Markdown/URLs/paths,
 * and emits complete spoken sentences as early as possible for sub-second first-audio latency.
 */
export class SentenceChunker {
  private readonly locale: Locale;
  private readonly codeBlockMode: VoiceCodeBlockMode;
  private readonly firstSentenceSoftMaxChars: number;
  private readonly maxSentenceChars: number;
  private readonly minSentenceChars: number;
  private readonly announceInteractiveCard: boolean;

  private rawAccumulated = '';
  private emittedCleanOffset = 0;
  private pendingBuffer = '';
  private emittedSentenceCount = 0;
  private emittedCardCue = false;

  constructor(options: SentenceChunkerOptions = {}) {
    this.locale = options.locale ?? 'zh-CN';
    this.codeBlockMode = options.codeBlockMode ?? 'brief';
    this.firstSentenceSoftMaxChars = options.firstSentenceSoftMaxChars ?? 36;
    this.maxSentenceChars = options.maxSentenceChars ?? 120;
    this.minSentenceChars = options.minSentenceChars ?? 4;
    this.announceInteractiveCard = options.announceInteractiveCard ?? true;
  }

  /** Push a raw `assistant_text` delta; returns 0..N ready-to-speak sentences. */
  push(delta: string): string[] {
    if (!delta) return [];
    this.rawAccumulated += delta;
    return this.drain(false);
  }

  /** Flush remaining buffered text at turn end (`completed` / stream close). */
  flush(): string[] {
    return this.drain(true);
  }

  reset(): void {
    this.rawAccumulated = '';
    this.emittedCleanOffset = 0;
    this.pendingBuffer = '';
    this.emittedSentenceCount = 0;
    this.emittedCardCue = false;
  }

  /** Check whether the raw stream currently ends inside an unclosed fenced block or partial `<agentdock-` tag. */
  private hasUnsettledTail(): boolean {
    const lines = this.rawAccumulated.replace(/\r\n/g, '\n').split('\n');
    let fenceChar: string | null = null;
    let fenceLen = 0;
    for (const line of lines) {
      const m = /^\s*(`{3,}|~{3,})/.exec(line);
      if (m) {
        const tok = m[1]!;
        if (!fenceChar) {
          fenceChar = tok[0]!;
          fenceLen = tok.length;
        } else if (tok[0] === fenceChar && tok.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
    }
    if (fenceChar) return true;
    // Partial tag prefix at tail like `<`, `<a`, `<agentdock`
    const tail = this.rawAccumulated.slice(-32);
    if (/<[a-z0-9-]*$/i.test(tail)) return true;
    // Partial backtick fence opener like `` or `~` on last line
    const lastLine = lines.at(-1) ?? '';
    if (/^\s*(?:`{1,2}|~{1,2})$/.test(lastLine)) return true;
    return false;
  }

  private drain(final: boolean): string[] {
    const filtered = filterSpokenText(this.rawAccumulated, {
      locale: this.locale,
      codeBlockMode: this.codeBlockMode,
      streaming: !final
    });

    // Only advance clean offset into settled prefix when streaming
    let stableClean = filtered.text;
    if (!final && this.hasUnsettledTail()) {
      // Hold back the final line in case it is being transformed (e.g., heading/link/fence)
      const lastNewline = stableClean.lastIndexOf('\n');
      stableClean = lastNewline >= 0 ? stableClean.slice(0, lastNewline + 1) : '';
    } else if (!final) {
      // Hold back incomplete Markdown link `[foo](ht...` or trailing inline code `` `foo ``
      const openLinkIdx = stableClean.lastIndexOf('[');
      if (openLinkIdx >= 0 && !stableClean.slice(openLinkIdx).includes(')')) {
        stableClean = stableClean.slice(0, openLinkIdx);
      }
    }

    if (stableClean.length > this.emittedCleanOffset) {
      const fresh = stableClean.slice(this.emittedCleanOffset);
      this.emittedCleanOffset = stableClean.length;
      this.pendingBuffer += fresh;
    }

    const sentences: string[] = [];
    while (this.pendingBuffer.length > 0) {
      const splitIdx = this.findSplitIndex(this.pendingBuffer, final);
      if (splitIdx < 0) break;
      const piece = this.pendingBuffer.slice(0, splitIdx).replace(/\s+/g, ' ').trim();
      this.pendingBuffer = this.pendingBuffer.slice(splitIdx).replace(/^[\s\n]+/, '');
      if (piece && hasSpeakableContent(piece)) {
        sentences.push(piece);
        this.emittedSentenceCount += 1;
      }
    }

    if (final) {
      const tail = this.pendingBuffer.replace(/\s+/g, ' ').trim();
      this.pendingBuffer = '';
      if (tail && hasSpeakableContent(tail)) {
        sentences.push(tail);
        this.emittedSentenceCount += 1;
      }
      if (filtered.hadInteractiveCard && this.announceInteractiveCard && !this.emittedCardCue) {
        this.emittedCardCue = true;
        const cardCue = filtered.cardTitle
          ? (this.locale === 'en-US'
            ? `An interactive card "${filtered.cardTitle}" is ready on screen.`
            : `界面上发出了「${filtered.cardTitle}」交互卡片，请直接点选。`)
          : CARD_CUE[this.locale];
        sentences.push(cardCue);
        this.emittedSentenceCount += 1;
      }
    }

    return sentences;
  }

  private findSplitIndex(buf: string, final: boolean): number {
    // 1. Strong sentence boundary (`。！？!?\n`)
    for (let i = 0; i < buf.length; i += 1) {
      const ch = buf[i]!;
      if (!STRONG_BREAK_RE.test(ch)) continue;
      // Avoid splitting decimal numbers like "1.5" or abbreviations where '.' isn't even in STRONG_BREAK_RE
      // Include trailing closing quotes/brackets with the sentence
      let end = i + 1;
      while (end < buf.length && /[”’"」』）】)]/.test(buf[end]!)) end += 1;
      const candidateLen = buf.slice(0, end).trim().length;
      if (candidateLen >= this.minSentenceChars || final) {
        return end;
      }
    }

    // Also handle English period followed by whitespace (avoid breaking `v1.0`, `foo.ts`, `3.14`)
    for (let i = 0; i < buf.length - 1; i += 1) {
      if (buf[i] === '.' && /\s/.test(buf[i + 1]!)) {
        const prev = i > 0 ? buf[i - 1]! : '';
        if (!/\d/.test(prev)) {
          const end = i + 1;
          if (buf.slice(0, end).trim().length >= Math.max(this.minSentenceChars, 10)) {
            return end;
          }
        }
      }
    }

    // 2. Soft clause boundary for snappy first-sentence startup or very long sentences
    const softThreshold = this.emittedSentenceCount === 0
      ? this.firstSentenceSoftMaxChars
      : this.maxSentenceChars;
    if (buf.length >= softThreshold) {
      // Prefer the earliest soft break past minSentenceChars for first sentence, or latest soft break within softThreshold
      let chosen = -1;
      for (let i = Math.min(buf.length - 1, softThreshold + 24); i >= this.minSentenceChars; i -= 1) {
        if (SOFT_BREAK_RE.test(buf[i]!)) {
          chosen = i + 1;
          break;
        }
      }
      if (chosen > 0) return chosen;
      // Hard wrap if way too long with no punctuation
      if (buf.length >= this.maxSentenceChars + 40) {
        const spaceIdx = buf.lastIndexOf(' ', this.maxSentenceChars + 20);
        return spaceIdx >= this.minSentenceChars ? spaceIdx + 1 : this.maxSentenceChars;
      }
    }

    return -1;
  }
}

function hasSpeakableContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Hidden turn-level style guidance injected into `sentPrompt` (never shown in user chat bubble).
 */
export function buildVoiceTurnStyleHint(mode: VoiceConversationMode, locale: Locale = 'zh-CN'): string {
  if (mode === 'discuss') {
    return locale === 'en-US'
      ? '[AgentDock Voice · Brainstorm Mode] The user is speaking with you live to clarify requirements before handing off to a delivery agent. Reply in 2–4 concise, natural spoken sentences, ask at most one clarifying question at a time, avoid long code blocks/tables/file paths, and do NOT modify files or run heavy tasks yet.'
      : '[AgentDock 语音讨论模式] 用户正在和你口头讨论需求、还没正式派活交付。请用 2～4 句自然口语回复，每次最多追问 1 个关键问题，不要输出大段代码/表格/长文件路径，也先不要直接改代码或跑重任务；等需求聊清楚后由用户一键交给交付 Agent 执行。';
  }
  return locale === 'en-US'
    ? '[AgentDock Voice Mode] Your reply will be spoken aloud. Lead with a brief, natural spoken takeaway (2–4 sentences); keep code blocks, diffs, or long paths concise for screen reading instead of spelling them out.'
    : '[AgentDock 语音对话模式] 你的正文回复将实时转为语音播报。请先用 2～4 句自然口语直说结论与下一步，避免念长路径、原始符号或铺陈过多排版，必要的代码细节留在屏幕上展示即可。';
}

export interface VoiceDiscussionTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface SynthesizedDiscussBrief {
  title: string;
  summary: string;
  userPoints: string[];
  agentClarifications: string[];
  markdown: string;
}

/**
 * Deterministic instant brief builder from live voice discussion turns so Discuss -> Handoff works
 * even when no extra platform LLM endpoint is configured.
 */
export function synthesizeDiscussBrief(
  turns: readonly VoiceDiscussionTurn[],
  locale: Locale = 'zh-CN'
): SynthesizedDiscussBrief {
  const userPoints = turns
    .filter(turn => turn.role === 'user')
    .map(turn => turn.text.trim())
    .filter(Boolean);
  const agentClarifications = turns
    .filter(turn => turn.role === 'assistant')
    .map(turn => filterSpokenText(turn.text, { locale, codeBlockMode: 'skip' }).text.trim())
    .filter(Boolean);

  const firstUser = userPoints[0] ?? '';
  const title = firstUser
    ? (firstUser.length > 36 ? `${firstUser.slice(0, 36)}…` : firstUser)
    : (locale === 'en-US' ? 'Voice Discussion Task' : '语音讨论需求');

  const latestAlignment = agentClarifications.at(-1) ?? '';
  const summary = userPoints.length > 0
    ? userPoints.slice(-3).join(locale === 'en-US' ? ' ' : '；')
    : latestAlignment;

  const lines: string[] = [];
  if (locale === 'en-US') {
    lines.push(`## Goal\n${title}`);
    if (userPoints.length > 0) {
      lines.push(`\n## Key Requirements\n${userPoints.map(item => `- ${item}`).join('\n')}`);
    }
    if (latestAlignment) {
      lines.push(`\n## Confirmed Direction\n${latestAlignment}`);
    }
  } else {
    lines.push(`## 目标\n${title}`);
    if (userPoints.length > 0) {
      lines.push(`\n## 核心诉求\n${userPoints.map(item => `- ${item}`).join('\n')}`);
    }
    if (latestAlignment) {
      lines.push(`\n## 已对齐思路\n${latestAlignment}`);
    }
  }

  return {
    title,
    summary,
    userPoints,
    agentClarifications,
    markdown: lines.join('\n').trim()
  };
}

/** Format a finalized Brief into the execution prompt sent to the delivery Agent session. */
export function buildDiscussHandoffPrompt(briefMarkdown: string, locale: Locale = 'zh-CN'): string {
  const trimmed = briefMarkdown.trim();
  if (!trimmed) return '';
  return locale === 'en-US'
    ? `Please execute the following requirement brief finalized from our voice discussion:\n\n${trimmed}\n\nProceed directly with implementation and verification.`
    : `请按以下语音讨论对齐的需求摘要直接落地执行：\n\n${trimmed}\n\n请直接推进实现并完成自验汇报。`;
}
