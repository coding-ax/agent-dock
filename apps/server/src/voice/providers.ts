import { randomUUID } from 'node:crypto';
import {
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
  RuntimeError,
  type VoiceSttProvider,
  type VoiceTtsProvider,
  type VoiceVolcengineAuthMode
} from '@agent-dock/agent-dock-shared';
import { redactVoiceSecrets } from './secret-box.js';

export type VoiceFetch = typeof globalThis.fetch;

export interface ResolvedVolcengineTtsConfig {
  baseUrl: string;
  authMode: VoiceVolcengineAuthMode;
  appId: string;
  accessToken: string;
  resourceId: string;
  speaker: string;
}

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
  volcengineAppId: string;
  volcengineResourceId: string;
}

export interface SynthesizeTtsRequest {
  provider: VoiceTtsProvider;
  text: string;
  speed: number;
  volcengine: ResolvedVolcengineTtsConfig;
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

/**
 * Volcengine V3 `speech_rate` takes an integer in [-50, 100], where 0 = 1.0x, -50 = 0.5x, 100 = 2.0x.
 */
export function mapSpeedToVolcengineSpeechRate(speed: number): number {
  const clamped = clampSpeed(speed);
  return Math.max(-50, Math.min(100, Math.round((clamped - 1) * 100)));
}

function normalizeHttpUrl(raw: string, fallback: string): string {
  const trimmed = raw.trim() || fallback;
  return trimmed.replace(/\/+$/, '');
}

function formatVolcengineError(code: number | undefined, rawMessage: string | undefined, resourceId: string, speaker: string): string {
  const msg = rawMessage?.trim() || '未知上游错误';
  if (code === 55000000 || /resource id is mismatched|requested grant not found/i.test(msg)) {
    return `火山引擎音色与 Resource ID 不匹配（code=${code ?? 'mismatch'}，当前 speaker=${speaker}，resourceId=${resourceId}）。2.0 音色（*_uranus_bigtts）需使用 seed-tts-2.0，1.0 音色（*_moon_bigtts / *_mars_bigtts）需使用 seed-tts-1.0。`;
  }
  if (code === 45000000 || /unauthorized|auth|invalid token|invalid api key/i.test(msg)) {
    return `火山引擎鉴权失败（${msg}）。请核对 API Key 或 AppID + Access Token 是否正确且已开通语音合成服务。`;
  }
  return `火山引擎语音合成失败（code=${code ?? 'unknown'}）：${msg}`;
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
 * Volcengine Doubao BigModel TTS V3 HTTP Unidirectional Streaming adapter.
 *
 * Official protocol:
 * - Endpoint: POST https://openspeech.bytedance.com/api/v3/tts/unidirectional (or BytePlus SG)
 * - Headers:
 *   - api-key mode: X-Api-Key + X-Api-Resource-Id + X-Api-Request-Id
 *   - app-access mode: X-Api-App-Id + X-Api-Access-Key + X-Api-Resource-Id + X-Api-Request-Id
 * - Body: { user: { uid }, req_params: { text, speaker, audio_params: { format: 'mp3', sample_rate: 24000, speech_rate } } }
 * - Response: Chunked newline-delimited JSON objects with base64 audio in `data` and terminal `code: 20000000`
 *   (or raw audio/* bytes if served through a proxy).
 */
export async function synthesizeVolcengineTtsStream(
  req: {
    text: string;
    speed: number;
    config: ResolvedVolcengineTtsConfig;
    signal?: AbortSignal;
  },
  fetcher: VoiceFetch = globalThis.fetch
): Promise<SynthesizedAudioStream> {
  const endpoint = normalizeHttpUrl(req.config.baseUrl, DEFAULT_VOLCENGINE_TTS_URL);
  const resourceId = req.config.resourceId.trim() || DEFAULT_VOLCENGINE_RESOURCE_ID;
  const speaker = req.config.speaker.trim() || DEFAULT_VOLCENGINE_SPEAKER;
  const accessToken = req.config.accessToken.trim();
  const appId = req.config.appId.trim();

  if (!accessToken) {
    throw new RuntimeError('VOICE_TTS_NOT_CONFIGURED', '尚未配置火山引擎 Access Token / API Key', 409);
  }
  if (req.config.authMode === 'app-access' && !appId) {
    throw new RuntimeError('VOICE_TTS_NOT_CONFIGURED', 'AppID + Access Token 模式下请先填写 AppID', 400);
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Api-Resource-Id': resourceId,
    'X-Api-Request-Id': randomUUID()
  };
  if (req.config.authMode === 'api-key') {
    headers['X-Api-Key'] = accessToken;
    if (appId) headers['X-Api-App-Id'] = appId;
  } else {
    headers['X-Api-App-Id'] = appId;
    headers['X-Api-Access-Key'] = accessToken;
  }

  const payload = {
    user: { uid: 'agentdock-user' },
    req_params: {
      text: req.text,
      speaker,
      audio_params: {
        format: 'mp3',
        sample_rate: 24000,
        speech_rate: mapSpeedToVolcengineSpeechRate(req.speed)
      }
    }
  };

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: req.signal
    });
  } catch (error) {
    if (req.signal?.aborted) {
      throw new RuntimeError('VOICE_TTS_ABORTED', '语音合成已取消', 499);
    }
    const detail = redactVoiceSecrets(error instanceof Error ? error.message : String(error), [accessToken]);
    throw new RuntimeError('VOICE_TTS_NETWORK_ERROR', `无法连接火山引擎语音服务：${detail}`, 502);
  }

  if (!response.ok) {
    const bodyText = await readErrorBody(response, [accessToken]);
    let parsedCode: number | undefined;
    let parsedMsg = bodyText;
    try {
      const obj = JSON.parse(bodyText) as { code?: number; message?: string; header?: { message?: string } };
      parsedCode = typeof obj.code === 'number' ? obj.code : undefined;
      parsedMsg = obj.message ?? obj.header?.message ?? bodyText;
    } catch { /* raw text */ }
    const status = response.status === 401 || response.status === 403 ? 401 : 502;
    throw new RuntimeError(
      status === 401 ? 'VOICE_TTS_UNAUTHORIZED' : 'VOICE_TTS_UPSTREAM_ERROR',
      formatVolcengineError(parsedCode ?? response.status, parsedMsg, resourceId, speaker),
      status
    );
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!response.body) {
    throw new RuntimeError('VOICE_TTS_EMPTY_RESPONSE', '火山引擎未返回音频流', 502);
  }

  // Some compatible gateways return raw audio/mpeg directly
  if (contentType.startsWith('audio/')) {
    return { contentType: contentType.split(';')[0] || 'audio/mpeg', stream: response.body };
  }

  // Standard Volcengine V3 HTTP unidirectional stream: NDJSON / SSE lines carrying base64 MP3 chunks.
  // Eagerly validate the very first chunk before sending HTTP 200 headers so upstream JSON errors
  // (e.g. code 55000000 returned inside HTTP 200 body) turn into clean JSON errors for the client!
  const upstreamReader = response.body.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = '';
  const initialAudioChunks: Uint8Array[] = [];
  let finished = false;

  const parseLine = (rawLine: string): { audio?: Uint8Array; done?: boolean } => {
    let line = rawLine.trim();
    if (!line) return {};
    if (line.startsWith('data:')) line = line.slice(5).trim();
    if (!line || line === '[DONE]' || line.startsWith('event:') || line.startsWith('id:')) return {};
    let parsed: { code?: number; message?: string; data?: string | null };
    try {
      parsed = JSON.parse(line) as { code?: number; message?: string; data?: string | null };
    } catch {
      return {};
    }
    const code = parsed.code;
    const base64Audio = typeof parsed.data === 'string' && parsed.data.length > 0 ? parsed.data : undefined;
    const audio = base64Audio ? new Uint8Array(Buffer.from(base64Audio, 'base64')) : undefined;
    if (code === 20000000) {
      return { ...(audio ? { audio } : {}), done: true };
    }
    if (code !== undefined && code !== 0 && code !== 352 && code !== 3000) {
      throw new RuntimeError(
        'VOICE_TTS_UPSTREAM_ERROR',
        formatVolcengineError(code, redactVoiceSecrets(parsed.message ?? '', [accessToken]), resourceId, speaker),
        502
      );
    }
    return audio ? { audio } : {};
  };

  // Pull until we have at least 1 audio chunk or stream ends (so synchronous API errors surface cleanly!)
  try {
    while (initialAudioChunks.length === 0 && !finished) {
      const { value, done } = await upstreamReader.read();
      if (done) {
        if (lineBuffer.trim()) {
          const item = parseLine(lineBuffer);
          if (item.audio) initialAudioChunks.push(item.audio);
        }
        finished = true;
        break;
      }
      lineBuffer += decoder.decode(value, { stream: true });
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const item = parseLine(line);
        if (item.audio) initialAudioChunks.push(item.audio);
        if (item.done) {
          finished = true;
          break;
        }
      }
    }
  } catch (error) {
    await upstreamReader.cancel().catch(() => undefined);
    throw error;
  }

  if (initialAudioChunks.length === 0) {
    await upstreamReader.cancel().catch(() => undefined);
    throw new RuntimeError('VOICE_TTS_EMPTY_RESPONSE', '火山引擎未返回可播放的音频数据，请核对音色 ID 与资源包配置。', 502);
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of initialAudioChunks) {
        controller.enqueue(chunk);
      }
      if (finished) {
        controller.close();
        void upstreamReader.cancel().catch(() => undefined);
      }
    },
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      try {
        while (!finished) {
          if (req.signal?.aborted) {
            finished = true;
            await upstreamReader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          const { value, done } = await upstreamReader.read();
          if (done) {
            if (lineBuffer.trim()) {
              const item = parseLine(lineBuffer);
              if (item.audio) controller.enqueue(item.audio);
            }
            finished = true;
            controller.close();
            return;
          }
          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop() ?? '';
          let enqueued = false;
          for (const line of lines) {
            const item = parseLine(line);
            if (item.audio) {
              controller.enqueue(item.audio);
              enqueued = true;
            }
            if (item.done) {
              finished = true;
              await upstreamReader.cancel().catch(() => undefined);
              controller.close();
              return;
            }
          }
          if (enqueued) return;
        }
      } catch (error) {
        finished = true;
        await upstreamReader.cancel().catch(() => undefined);
        if (req.signal?.aborted) {
          controller.close();
        } else {
          controller.error(error);
        }
      }
    },
    async cancel() {
      finished = true;
      await upstreamReader.cancel().catch(() => undefined);
    }
  });

  return { contentType: 'audio/mpeg', stream };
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
  if (req.provider === 'openai') {
    return synthesizeOpenAiTtsStream(
      { text: req.text, speed: req.speed, config: req.openai, signal: req.signal },
      fetcher
    );
  }
  return synthesizeVolcengineTtsStream(
    { text: req.text, speed: req.speed, config: req.volcengine, signal: req.signal },
    fetcher
  );
}

/**
 * Optional commercial STT transcription (OpenAI Whisper compatible or Volcengine BigModel Flash ASR).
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

  if (config.provider === 'volcengine') {
    const endpoint = normalizeHttpUrl(config.baseUrl, DEFAULT_VOLCENGINE_STT_URL);
    const resourceId = config.volcengineResourceId.trim() || DEFAULT_VOLCENGINE_STT_RESOURCE_ID;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Api-Resource-Id': resourceId,
      'X-Api-Request-Id': randomUUID()
    };
    if (config.volcengineAppId.trim()) {
      headers['X-Api-App-Key'] = config.volcengineAppId.trim();
      headers['X-Api-Access-Key'] = apiKey;
    } else {
      headers['X-Api-Key'] = apiKey;
    }

    const format = mimeType.includes('wav') ? 'wav'
      : mimeType.includes('mp3') || mimeType.includes('mpeg') ? 'mp3'
        : mimeType.includes('ogg') ? 'ogg'
          : 'webm';

    let response: Response;
    try {
      response = await fetcher(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          user: { uid: 'agentdock-user' },
          audio: {
            format,
            data: audioBuffer.toString('base64')
          },
          request: {
            model_name: 'bigmodel',
            enable_itn: true,
            enable_punc: true
          }
        }),
        signal
      });
    } catch (error) {
      const detail = redactVoiceSecrets(error instanceof Error ? error.message : String(error), [apiKey]);
      throw new RuntimeError('VOICE_STT_NETWORK_ERROR', `无法连接火山引擎 ASR：${detail}`, 502);
    }
    if (!response.ok) {
      const detail = await readErrorBody(response, [apiKey]);
      throw new RuntimeError('VOICE_STT_UPSTREAM_ERROR', `火山引擎语音识别失败（HTTP ${response.status}）：${detail}`, response.status === 401 ? 401 : 502);
    }
    const payload = await response.json() as { result?: { text?: string }; text?: string; message?: string };
    const text = (payload.result?.text ?? payload.text ?? '').trim();
    return { text };
  }

  // OpenAI-compatible Whisper transcription (`POST {baseUrl}/audio/transcriptions`)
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
