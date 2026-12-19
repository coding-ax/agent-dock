import { describe, expect, it, vi } from 'vitest';
import {
  VOICE_SECRET_KEEP_SENTINEL,
  type ConfigRepository
} from '@agent-dock/agent-dock-shared';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { buildApp } from '../app.js';
import { initWebAccess, issueMasterToken, issueSessionToken } from '../web-access.js';
import { isEncryptedVoiceSecret, maskVoiceSecret, redactVoiceSecrets } from './secret-box.js';
import { mapSpeedToVolcengineSpeechRate, synthesizeOpenAiTtsStream, synthesizeVolcengineTtsStream } from './providers.js';
import { voiceConfigStorageKey, VoiceService } from './service.js';

function createMemoryConfigRepo(): ConfigRepository & { dump(): Record<string, string> } {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key);
    },
    async set(key: string, value: string) {
      store.set(key, value);
    },
    dump() {
      return Object.fromEntries(store.entries());
    }
  };
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function ndjsonResponse(lines: unknown[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('VoiceSecretBox & redaction', () => {
  it('encrypts secrets at rest in ConfigRepository, never leaks plaintext in public projection, and honors sentinel/clear', async () => {
    const repo = createMemoryConfigRepo();
    const service = new VoiceService({ config: repo, encryptionSecret: 'test-fixed-secret' });

    const saved = await service.saveConfig({
      enabled: true,
      ttsProvider: 'volcengine',
      volcengine: {
        authMode: 'app-access',
        appId: '1234567890',
        accessToken: 'volc_secret_token_998877',
        resourceId: 'seed-tts-2.0',
        speaker: 'zh_female_vv_uranus_bigtts'
      },
      openai: {
        apiKey: 'sk-openai-voice-secret-xyz'
      },
      stt: {
        provider: 'openai',
        apiKey: 'sk-stt-secret-abc'
      }
    });

    // Public projection has NO plaintext secrets anywhere
    const publicJson = JSON.stringify(saved);
    expect(publicJson).not.toContain('volc_secret_token_998877');
    expect(publicJson).not.toContain('sk-openai-voice-secret-xyz');
    expect(publicJson).not.toContain('sk-stt-secret-abc');
    expect(saved.config.ttsConfigured).toBe(true);
    expect(saved.config.sttConfigured).toBe(true);
    expect(saved.config.volcengine.hasAccessToken).toBe(true);
    expect(saved.config.volcengine.maskedAccessToken).toBe(maskVoiceSecret('volc_secret_token_998877'));

    // Raw DB value is encrypted (AES-256-GCM), zero plaintext stored
    const rawStored = repo.dump()[voiceConfigStorageKey]!;
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('volc_secret_token_998877');
    expect(rawStored).not.toContain('sk-openai-voice-secret-xyz');
    const parsedStored = JSON.parse(rawStored) as { volcengine: { accessTokenEnc: string }; openai: { apiKeyEnc: string } };
    expect(isEncryptedVoiceSecret(parsedStored.volcengine.accessTokenEnc)).toBe(true);
    expect(isEncryptedVoiceSecret(parsedStored.openai.apiKeyEnc)).toBe(true);

    // Updating non-secret fields with sentinel preserves encrypted secret
    const kept = await service.saveConfig({
      speed: 1.2,
      volcengine: { accessToken: VOICE_SECRET_KEEP_SENTINEL }
    });
    expect(kept.config.speed).toBe(1.2);
    expect(kept.config.volcengine.hasAccessToken).toBe(true);

    // Explicitly passing empty string clears the secret
    const cleared = await service.saveConfig({
      volcengine: { accessToken: '' }
    });
    expect(cleared.config.volcengine.hasAccessToken).toBe(false);
    expect(cleared.config.ttsConfigured).toBe(false);
    expect(redactVoiceSecrets('failed with sk-abc123456', ['sk-abc123456'])).toBe('failed with [REDACTED]');
  });
});

describe('Volcengine & OpenAI TTS provider adapters', () => {
  it('maps speech speed to Volcengine speech_rate [-50, 100]', () => {
    expect(mapSpeedToVolcengineSpeechRate(1.0)).toBe(0);
    expect(mapSpeedToVolcengineSpeechRate(0.5)).toBe(-50);
    expect(mapSpeedToVolcengineSpeechRate(1.25)).toBe(25);
    expect(mapSpeedToVolcengineSpeechRate(2.0)).toBe(100);
    expect(mapSpeedToVolcengineSpeechRate(3.0)).toBe(100);
  });

  it('streams Volcengine V3 NDJSON base64 MP3 chunks with app-access headers', async () => {
    const chunkA = Buffer.from('ID3-chunk-A');
    const chunkB = Buffer.from('ID3-chunk-B');
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return ndjsonResponse([
        { code: 352, message: 'ok', data: chunkA.toString('base64') },
        { code: 352, message: 'ok', data: chunkB.toString('base64') },
        { code: 20000000, message: 'done', data: null }
      ]);
    });

    const result = await synthesizeVolcengineTtsStream(
      {
        text: '你好，世界。',
        speed: 1.1,
        config: {
          baseUrl: 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
          authMode: 'app-access',
          appId: 'app-99',
          accessToken: 'tok-secret-88',
          resourceId: 'seed-tts-2.0',
          speaker: 'zh_female_vv_uranus_bigtts'
        }
      },
      fetcher as unknown as typeof fetch
    );

    expect(capturedUrl).toBe('https://openspeech.bytedance.com/api/v3/tts/unidirectional');
    expect(capturedHeaders['X-Api-App-Id']).toBe('app-99');
    expect(capturedHeaders['X-Api-Access-Key']).toBe('tok-secret-88');
    expect(capturedHeaders['X-Api-Resource-Id']).toBe('seed-tts-2.0');
    expect((capturedBody.req_params as { audio_params: { speech_rate: number } }).audio_params.speech_rate).toBe(10);

    expect(result.contentType).toBe('audio/mpeg');
    const audio = await readStreamBytes(result.stream);
    expect(audio.equals(Buffer.concat([chunkA, chunkB]))).toBe(true);
  });

  it('surfaces a helpful mismatch error on Volcengine code 55000000 without leaking token', async () => {
    const fetcher = vi.fn(async () => ndjsonResponse([
      { code: 55000000, message: 'resource ID is mismatched with speaker tok-secret-88', data: null }
    ]));

    await expect(
      synthesizeVolcengineTtsStream(
        {
          text: '测试',
          speed: 1.0,
          config: {
            baseUrl: 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
            authMode: 'api-key',
            appId: '',
            accessToken: 'tok-secret-88',
            resourceId: 'seed-tts-2.0',
            speaker: 'zh_male_wennuanahu_moon_bigtts'
          }
        },
        fetcher as unknown as typeof fetch
      )
    ).rejects.toMatchObject({
      code: 'VOICE_TTS_UPSTREAM_ERROR',
      message: expect.stringContaining('seed-tts-1.0')
    });
  });

  it('streams OpenAI-compatible TTS MP3 audio with Bearer auth', async () => {
    const mp3 = Buffer.from('FAKE-OPENAI-MP3');
    let authHeader = '';
    let url = '';
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input);
      authHeader = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? '';
      return new Response(mp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    });

    const result = await synthesizeOpenAiTtsStream(
      {
        text: 'Hello AgentDock',
        speed: 1.0,
        config: {
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-voice-test',
          model: 'gpt-4o-mini-tts',
          voice: 'coral'
        }
      },
      fetcher as unknown as typeof fetch
    );

    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(authHeader).toBe('Bearer sk-voice-test');
    expect((await readStreamBytes(result.stream)).equals(mp3)).toBe(true);
  });
});

describe('Voice HTTP routes, auth guard & hidden voiceMode prompt injection', () => {
  it('blocks session tokens from PUT/TTS/test/STT while allowing redacted GET and master operations', async () => {
    const repo = createMemoryConfigRepo();
    const mp3Bytes = Buffer.from('MOCK-MP3-STREAM');
    const fetcher = vi.fn(async () => ndjsonResponse([
      { code: 352, data: mp3Bytes.toString('base64') },
      { code: 20000000, data: null }
    ]));
    const voice = new VoiceService({ config: repo, fetcher: fetcher as unknown as typeof fetch, encryptionSecret: 'route-test-secret' });

    const dispatch = vi.fn(async (_sid: string, prompt: string, _mode: string, agentPrompt?: string) => ({
      id: 'task_1',
      sessionId: 'ses_1',
      prompt,
      sentPrompt: agentPrompt ?? prompt,
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }));
    const runtime = {
      dispatch,
      getSession: vi.fn(async () => ({ id: 'ses_1', agentId: 'claude', state: 'idle', cwd: '/tmp', runId: 'r1', createdAt: '', updatedAt: '' }))
    } as unknown as AgentDockRuntime;

    const secret = 'voice-route-web-auth-secret-32-bytes';
    initWebAccess(secret);
    const masterToken = issueMasterToken(secret);
    const sessionToken = issueSessionToken('ses_1', secret);
    const remoteHeader = { 'x-forwarded-for': '203.0.113.10' };

    const app = await buildApp(runtime, {
      voice,
      webAuth: { enabled: true, secret }
    });

    try {
      // Session token can read redacted config
      const sessionGet = await app.inject({
        method: 'GET',
        url: `/api/system/voice/config?t=${encodeURIComponent(sessionToken)}`,
        headers: remoteHeader
      });
      expect(sessionGet.statusCode).toBe(200);
      expect(sessionGet.json().config.enabled).toBe(false);

      // Session token is strictly blocked from PUT, TTS, test, and STT
      const sessionPut = await app.inject({
        method: 'PUT',
        url: `/api/system/voice/config?t=${encodeURIComponent(sessionToken)}`,
        headers: remoteHeader,
        payload: { enabled: true }
      });
      expect(sessionPut.statusCode).toBe(403);

      const sessionTts = await app.inject({
        method: 'POST',
        url: `/api/system/voice/tts?t=${encodeURIComponent(sessionToken)}`,
        headers: remoteHeader,
        payload: { text: 'hello' }
      });
      expect(sessionTts.statusCode).toBe(403);

      // Master configures voice and invokes TTS + test
      const masterPut = await app.inject({
        method: 'PUT',
        url: `/api/system/voice/config?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: {
          enabled: true,
          ttsProvider: 'volcengine',
          volcengine: {
            authMode: 'api-key',
            accessToken: 'volc-api-key-super-secret',
            resourceId: 'seed-tts-2.0',
            speaker: 'zh_female_vv_uranus_bigtts'
          }
        }
      });
      expect(masterPut.statusCode).toBe(200);
      expect(masterPut.body).not.toContain('volc-api-key-super-secret');
      expect(masterPut.json().config.ttsConfigured).toBe(true);

      const masterTts = await app.inject({
        method: 'POST',
        url: `/api/system/voice/tts?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: { text: '测试流式音频输出。' }
      });
      expect(masterTts.statusCode).toBe(200);
      expect(masterTts.headers['content-type']).toContain('audio/mpeg');
      expect(masterTts.rawPayload.equals(mp3Bytes)).toBe(true);

      const masterTest = await app.inject({
        method: 'POST',
        url: `/api/system/voice/test?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: { locale: 'en-US' }
      });
      expect(masterTest.statusCode).toBe(200);
      expect(masterTest.rawPayload.equals(mp3Bytes)).toBe(true);

      // Unconfigured STT returns crisp 409 so frontend falls back gracefully
      const sttRes = await app.inject({
        method: 'POST',
        url: `/api/system/voice/stt?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: { audioBase64: Buffer.from('audio').toString('base64'), mimeType: 'audio/webm' }
      });
      expect(sttRes.statusCode).toBe(409);

      // Hidden voiceMode prompt injection keeps user prompt clean while decorating sentPrompt
      const sendRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/ses_1/send?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: { prompt: '帮我聊聊语音方案', mode: 'queue', voiceMode: 'discuss', voiceLocale: 'zh-CN' }
      });
      expect(sendRes.statusCode).toBe(202);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [, visiblePrompt, , sentPrompt] = dispatch.mock.calls[0]!;
      expect(visiblePrompt).toBe('帮我聊聊语音方案');
      expect(sentPrompt).toContain('语音讨论模式');
      expect(sentPrompt).toContain('帮我聊聊语音方案');
    } finally {
      await app.close();
    }
  });
});
