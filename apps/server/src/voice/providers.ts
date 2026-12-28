import {
  DEFAULT_OPENAI_STT_BASE_URL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  RuntimeError,
  type VoiceSttProvider,
  type VoiceTtsProvider
} from '@agent-dock/agent-dock-shared';
import { redactVoiceSecrets } from './secret-box.js';

export type VoiceFetch = typeof globalThis.fetch;

export interface ResolvedOpenAiTtsConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
}

export interface ResolvedVoiceSttConfig {
  provider: VoiceSttProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  language: string;
}

export interface SynthesizeTtsRequest {
  provider: VoiceTtsProvider;
  text: string;
  speed: number;
  openai: ResolvedOpenAiTtsConfig;
  signal?: AbortSignal;
}

export interface SynthesizedAudioStream {
  contentType: string;
  stream: ReadableStream<Uint8Array>;
}

export interface TranscribeSttRequest {
  config: ResolvedVoiceSttConfig;
  audioBuffer: Buffer;
  mimeType: string;
  language?: string;
  signal?: AbortSignal;
}

function clampSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1.0;
  return Math.max(0.5, Math.min(2.0, speed));
}

function normalizeHttpUrl(raw: string, fallback: string): string {
  const trimmed = raw.trim() || fallback;
  return trimmed.replace(/\/+$/, '');
}

async function readErrorBody(response: Response, secrets: ReadonlyArray<string | undefined>): Promise<string> {
  try {
    const raw = await response.text();
    const compact = raw.trim().slice(0, 400);
    return redactVoiceSecrets(compact, secrets);
  } catch {
    return '';
  }
}

/**
 * OpenAI-compatible TTS adapter (`POST {baseUrl}/audio/speech`).
 */
export async function synthesizeOpenAiTtsStream(
  req: {
    text: string;
    speed: number;
    config: ResolvedOpenAiTtsConfig;
    signal?: AbortSignal;
  },
  fetcher: VoiceFetch = globalThis.fetch
): Promise<SynthesizedAudioStream> {
  const apiKey = req.config.apiKey.trim();
  if (!apiKey) {
    throw new RuntimeError('VOICE_TTS_NOT_CONFIGURED', '尚未配置 OpenAI 兼容 TTS 的 API Key', 409);
  }
  const baseUrl = normalizeHttpUrl(req.config.baseUrl, DEFAULT_OPENAI_TTS_BASE_URL);
  const url = baseUrl.endsWith('/audio/speech') ? baseUrl : `${baseUrl}/audio/speech`;
  const model = req.config.model.trim() || DEFAULT_OPENAI_TTS_MODEL;
  const voice = req.config.voice.trim() || DEFAULT_OPENAI_TTS_VOICE;

  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        voice,
        input: req.text,
        speed: clampSpeed(req.speed),
        response_format: 'mp3'
      }),
      signal: req.signal
    });
  } catch (error) {
    if (req.signal?.aborted) {
      throw new RuntimeError('VOICE_TTS_ABORTED', '语音合成已取消', 499);
    }
    const detail = redactVoiceSecrets(error instanceof Error ? error.message : String(error), [apiKey]);
    throw new RuntimeError('VOICE_TTS_NETWORK_ERROR', `无法连接 TTS 服务：${detail}`, 502);
  }

  if (!response.ok) {
    const detail = await readErrorBody(response, [apiKey]);
    const status = response.status === 401 || response.status === 403 ? 401 : 502;
    throw new RuntimeError(
      status === 401 ? 'VOICE_TTS_UNAUTHORIZED' : 'VOICE_TTS_UPSTREAM_ERROR',
      `TTS 合成请求失败（HTTP ${response.status}）：${detail || response.statusText}`,
      status
    );
  }
  if (!response.body) {
    throw new RuntimeError('VOICE_TTS_EMPTY_RESPONSE', 'TTS 服务未返回音频流', 502);
  }
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'audio/mpeg';
  return { contentType, stream: response.body };
}

export async function synthesizeTtsStream(
  req: SynthesizeTtsRequest,
  fetcher: VoiceFetch = globalThis.fetch
): Promise<SynthesizedAudioStream> {
  if (req.provider === 'local') {
    throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_READY', '内置本地语音合成需由本地模型引擎处理。', 409);
  }
  return synthesizeOpenAiTtsStream(
    { text: req.text, speed: req.speed, config: req.openai, signal: req.signal },
    fetcher
  );
}

/**
 * OpenAI-compatible Whisper transcription (`POST {baseUrl}/audio/transcriptions`).
 */
export async function transcribeVoiceAudio(
  req: TranscribeSttRequest,
  fetcher: VoiceFetch = globalThis.fetch
): Promise<{ text: string }> {
  const { config, audioBuffer, mimeType, language, signal } = req;
  if (config.provider === 'none') {
    throw new RuntimeError('VOICE_STT_NOT_CONFIGURED', '未启用服务端语音转文字（STT），可直接使用浏览器语音识别或系统语音输入法。', 409);
  }
  if (config.provider === 'local') {
    throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_READY', '内置本地语音识别需由本地模型引擎处理。', 409);
  }
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new RuntimeError('VOICE_STT_NOT_CONFIGURED', '尚未配置语音转文字（STT）API Key。', 409);
  }

  const baseUrl = normalizeHttpUrl(config.baseUrl, DEFAULT_OPENAI_STT_BASE_URL);
  const url = baseUrl.endsWith('/audio/transcriptions') ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const ext = mimeType.includes('wav') ? 'wav'
    : mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a'
      : mimeType.includes('ogg') ? 'ogg'
        : 'webm';

  const form = new FormData();
  const bytes = new Uint8Array(audioBuffer);
  form.append('file', new Blob([bytes], { type: mimeType || 'audio/webm' }), `speech.${ext}`);
  form.append('model', config.model.trim() || DEFAULT_OPENAI_STT_MODEL);
  const lang = (language ?? config.language)?.trim();
  if (lang) form.append('language', lang);

  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal
    });
  } catch (error) {
    const detail = redactVoiceSecrets(error instanceof Error ? error.message : String(error), [apiKey]);
    throw new RuntimeError('VOICE_STT_NETWORK_ERROR', `无法连接语音识别服务：${detail}`, 502);
  }
  if (!response.ok) {
    const detail = await readErrorBody(response, [apiKey]);
    throw new RuntimeError('VOICE_STT_UPSTREAM_ERROR', `语音识别请求失败（HTTP ${response.status}）：${detail}`, response.status === 401 ? 401 : 502);
  }
  const payload = await response.json() as { text?: string };
  return { text: (payload.text ?? '').trim() };
}
