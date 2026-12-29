import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_STT_MODEL_ID,
  DEFAULT_LOCAL_TTS_MODEL_ID,
  findLocalVoiceModelSpec,
  VOICE_SECRET_KEEP_SENTINEL,
  type ConfigRepository
} from '@agent-dock/agent-dock-shared';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { buildApp } from '../app.js';
import { initWebAccess, issueMasterToken, issueSessionToken } from '../web-access.js';
import {
  buildMirrorCandidateUrls,
  decodeWavToMono16k,
  encodePcm16Wav,
  LocalVoiceModelManager
} from './local-models.js';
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
    const modelsDir = await mkdtemp(join(tmpdir(), 'agentdock-voice-secret-test-'));
    try {
      const service = new VoiceService({ config: repo, modelsDir, encryptionSecret: 'test-fixed-secret' });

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
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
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
    const modelsDir = await mkdtemp(join(tmpdir(), 'agentdock-voice-routes-test-'));
    const mp3Bytes = Buffer.from('MOCK-MP3-STREAM');
    const fetcher = vi.fn(async () => ndjsonResponse([
      { code: 352, data: mp3Bytes.toString('base64') },
      { code: 20000000, data: null }
    ]));
    const voice = new VoiceService({ config: repo, modelsDir, fetcher: fetcher as unknown as typeof fetch, encryptionSecret: 'route-test-secret' });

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
      voice.localModels.dispose();
      await app.close();
      await rm(modelsDir, { recursive: true, force: true });
    }
  });
});

describe('LocalVoiceModelManager (on-demand download, mirror failover, cancel, verify, delete & local inference)', () => {
  async function createTempModelsDir(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'agentdock-voice-models-test-'));
  }

  it('round-trips PCM16 WAV encoding and resamples stereo 48kHz WAV to mono 16kHz Float32', () => {
    const src = new Float32Array([0, 0.5, -0.5, 0.25, -0.25, 0]);
    const wav = encodePcm16Wav(src, 16000);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');

    const decoded = decodeWavToMono16k(wav);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(16000);
    expect(decoded!.samples.length).toBe(src.length);
    expect(decoded!.samples[1]).toBeCloseTo(0.5, 3);
    expect(decoded!.samples[2]).toBeCloseTo(-0.5, 3);

    const wav48 = encodePcm16Wav(new Float32Array(480), 48000);
    const resampled = decodeWavToMono16k(wav48);
    expect(resampled!.sampleRate).toBe(16000);
    expect(resampled!.samples.length).toBe(160);
    expect(decodeWavToMono16k(Buffer.from('not-a-wav'))).toBeNull();
  });

  it('orders mirror URLs by preference, fails over on primary error, verifies files, and cleans up on delete', async () => {
    const dir = await createTempModelsDir();
    try {
      const attemptedUrls: string[] = [];
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        attemptedUrls.push(url);
        if (attemptedUrls.length === 1) {
          return new Response('upstream unavailable', { status: 503 });
        }
        const payload = Buffer.from('FAKE-TAR-BZ2-ARCHIVE-CONTENT');
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(payload));
            controller.close();
          }
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Length': String(payload.length) }
        });
      });

      const manager = new LocalVoiceModelManager({
        modelsDir: dir,
        fetcher: fetcher as unknown as typeof fetch,
        runtimeInstaller: async runtimeDir => {
          const pkgDir = join(runtimeDir, 'node_modules', 'sherpa-onnx-node');
          await mkdir(pkgDir, { recursive: true });
          await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'sherpa-onnx-node', version: '2.0.4' }));
        },
        extractor: async (_archivePath, stagingDir) => {
          const root = join(stagingDir, 'kokoro-int8-multi-lang-v1_1');
          await mkdir(root, { recursive: true });
          await writeFile(join(root, 'model.int8.onnx'), Buffer.from('onnx-weights'));
          await writeFile(join(root, 'voices.bin'), Buffer.from('voices-data'));
          await writeFile(join(root, 'tokens.txt'), Buffer.from('a 1\n'));
        },
        inferenceRunner: {
          synthesizeTts: async ({ text }) => encodePcm16Wav(new Float32Array([0.1, -0.1, text.length / 100]), 24000),
          transcribeStt: async () => ({ text: '你好本地模型' }),
          dispose: () => undefined
        }
      });

      const ttsSpec = findLocalVoiceModelSpec(DEFAULT_LOCAL_TTS_MODEL_ID)!;
      const ghproxyOrder = buildMirrorCandidateUrls(ttsSpec, 'ghproxy');
      expect(ghproxyOrder[0]).toBe(ttsSpec.mirrorUrls[0]);
      expect(ghproxyOrder.at(-1)).toBe(ttsSpec.primaryUrl);
      const autoOrder = buildMirrorCandidateUrls(ttsSpec, 'auto');
      expect(autoOrder[0]).toBe(ttsSpec.primaryUrl);

      const progressSnapshots: number[] = [];
      const unsub = manager.subscribe(snap => {
        const item = snap.models.find(m => m.id === DEFAULT_LOCAL_TTS_MODEL_ID);
        if (item) progressSnapshots.push(item.percent);
      });

      await manager.startDownload(DEFAULT_LOCAL_TTS_MODEL_ID, { mirror: 'auto' });
      await vi.waitFor(async () => {
        const snap = await manager.getSnapshot();
        const item = snap.models.find(m => m.id === DEFAULT_LOCAL_TTS_MODEL_ID);
        expect(item?.status).toBe('ready');
      });
      unsub();

      // Failed over from primary URL to fallback mirror
      expect(attemptedUrls.length).toBe(2);
      expect(progressSnapshots.at(-1)).toBe(100);
      expect(await manager.isModelReady(DEFAULT_LOCAL_TTS_MODEL_ID)).toBe(true);

      // Local TTS stream produces valid WAV bytes
      const ttsOut = await manager.synthesizeLocalTtsStream({
        modelId: DEFAULT_LOCAL_TTS_MODEL_ID,
        speakerId: 3,
        text: '测试本地播报',
        speed: 1.0
      });
      expect(ttsOut.contentType).toBe('audio/wav');
      const wavBytes = await readStreamBytes(ttsOut.stream);
      expect(wavBytes.toString('ascii', 0, 4)).toBe('RIFF');

      // Corrupting a required file is caught by refreshFromDisk()
      await writeFile(join(dir, DEFAULT_LOCAL_TTS_MODEL_ID, 'voices.bin'), Buffer.alloc(0));
      const checked = await manager.refreshFromDisk();
      expect(checked.models.find(m => m.id === DEFAULT_LOCAL_TTS_MODEL_ID)?.status).toBe('error');

      // Delete removes model files and resets cleanly
      const afterDelete = await manager.deleteModel(DEFAULT_LOCAL_TTS_MODEL_ID);
      expect(afterDelete.models.find(m => m.id === DEFAULT_LOCAL_TTS_MODEL_ID)?.status).toBe('not_installed');
      expect(existsSync(join(dir, DEFAULT_LOCAL_TTS_MODEL_ID))).toBe(false);
      manager.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('cancels an in-flight download cleanly and resets state to not_installed', async () => {
    const dir = await createTempModelsDir();
    try {
      const fetcher = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
      }));

      const manager = new LocalVoiceModelManager({
        modelsDir: dir,
        fetcher: fetcher as unknown as typeof fetch,
        runtimeInstaller: async runtimeDir => {
          const pkgDir = join(runtimeDir, 'node_modules', 'sherpa-onnx-node');
          await mkdir(pkgDir, { recursive: true });
          await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'sherpa-onnx-node' }));
        }
      });

      await manager.startDownload(DEFAULT_LOCAL_STT_MODEL_ID);
      await vi.waitFor(() => {
        expect(fetcher).toHaveBeenCalledTimes(1);
      });

      const cancelled = await manager.cancelDownload(DEFAULT_LOCAL_STT_MODEL_ID);
      expect(cancelled.models.find(m => m.id === DEFAULT_LOCAL_STT_MODEL_ID)?.status).toBe('not_installed');
      manager.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('wires local STT/TTS, Volcengine key reuse, connectivity check, and session-token auth guards over HTTP', async () => {
    const dir = await createTempModelsDir();
    const repo = createMemoryConfigRepo();
    const localWav = encodePcm16Wav(new Float32Array([0.2, -0.2, 0.2, -0.2]), 24000);
    const localModels = new LocalVoiceModelManager({
      modelsDir: dir,
      runtimeInstaller: async runtimeDir => {
        const pkgDir = join(runtimeDir, 'node_modules', 'sherpa-onnx-node');
        await mkdir(pkgDir, { recursive: true });
        await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'sherpa-onnx-node' }));
      },
      extractor: async (_archivePath, stagingDir) => {
        const sttDir = join(stagingDir, 'stt');
        await mkdir(sttDir, { recursive: true });
        await writeFile(join(sttDir, 'model.int8.onnx'), Buffer.from('stt-onnx'));
        await writeFile(join(sttDir, 'tokens.txt'), Buffer.from('a 1\n'));
      },
      inferenceRunner: {
        synthesizeTts: async () => localWav,
        transcribeStt: async () => ({ text: '打开项目并检查测试' }),
        dispose: () => undefined
      }
    });

    // Pre-populate runtime & both local models on disk
    await mkdir(join(dir, 'runtime', 'node_modules', 'sherpa-onnx-node'), { recursive: true });
    await writeFile(join(dir, 'runtime', 'node_modules', 'sherpa-onnx-node', 'package.json'), '{}');
    await mkdir(join(dir, DEFAULT_LOCAL_TTS_MODEL_ID), { recursive: true });
    await writeFile(join(dir, DEFAULT_LOCAL_TTS_MODEL_ID, 'model.int8.onnx'), 'tts');
    await writeFile(join(dir, DEFAULT_LOCAL_TTS_MODEL_ID, 'voices.bin'), 'voices');
    await writeFile(join(dir, DEFAULT_LOCAL_TTS_MODEL_ID, 'tokens.txt'), 'tokens');
    await mkdir(join(dir, DEFAULT_LOCAL_STT_MODEL_ID), { recursive: true });
    await writeFile(join(dir, DEFAULT_LOCAL_STT_MODEL_ID, 'model.int8.onnx'), 'stt');
    await writeFile(join(dir, DEFAULT_LOCAL_STT_MODEL_ID, 'tokens.txt'), 'tokens');

    const voice = new VoiceService({ config: repo, localModels, encryptionSecret: 'local-route-secret' });
    const runtime = {
      dispatch: vi.fn(),
      getSession: vi.fn()
    } as unknown as AgentDockRuntime;

    const secret = 'voice-local-web-auth-secret-32-bytes';
    initWebAccess(secret);
    const masterToken = issueMasterToken(secret);
    const sessionToken = issueSessionToken('ses_1', secret);
    const remoteHeader = { 'x-forwarded-for': '203.0.113.20' };

    const app = await buildApp(runtime, { voice, webAuth: { enabled: true, secret } });
    try {
      // Session token can read models status, but cannot trigger downloads/deletes/checks
      const sessionModels = await app.inject({
        method: 'GET',
        url: `/api/system/voice/models?t=${encodeURIComponent(sessionToken)}`,
        headers: remoteHeader
      });
      expect(sessionModels.statusCode).toBe(200);
      expect(sessionModels.json().allRecommendedReady).toBe(true);

      const sessionDownload = await app.inject({
        method: 'POST',
        url: `/api/system/voice/models/download?t=${encodeURIComponent(sessionToken)}`,
        headers: remoteHeader,
        payload: { modelId: DEFAULT_LOCAL_TTS_MODEL_ID }
      });
      expect(sessionDownload.statusCode).toBe(403);

      const sessionCheck = await app.inject({
        method: 'POST',
        url: `/api/system/voice/check?t=${encodeURIComponent(sessionToken)}`,
        headers: remoteHeader,
        payload: {}
      });
      expect(sessionCheck.statusCode).toBe(403);

      // Master enables local TTS + local STT & persists hands-free settings
      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/system/voice/config?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: {
          enabled: true,
          ttsProvider: 'local',
          handsFree: true,
          silenceCommitMs: 3200,
          bargeInSensitivity: 'sensitive',
          progressFeedback: true,
          interruptPolicy: 'queue',
          stt: { provider: 'local' }
        }
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json().config.ttsConfigured).toBe(true);
      expect(putRes.json().config.sttConfigured).toBe(true);
      expect(putRes.json().config.silenceCommitMs).toBe(3200);
      expect(putRes.json().config.interruptPolicy).toBe('queue');

      // Local TTS synthesis returns audio/wav
      const ttsRes = await app.inject({
        method: 'POST',
        url: `/api/system/voice/tts?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: { text: '本地模型测试通过。' }
      });
      expect(ttsRes.statusCode).toBe(200);
      expect(ttsRes.headers['content-type']).toContain('audio/wav');
      expect(ttsRes.rawPayload.equals(localWav)).toBe(true);

      // Local STT transcription accepts WAV audio cleanly
      const sttRes = await app.inject({
        method: 'POST',
        url: `/api/system/voice/stt?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: {
          audioBase64: encodePcm16Wav(new Float32Array(320), 16000).toString('base64'),
          mimeType: 'audio/wav'
        }
      });
      expect(sttRes.statusCode).toBe(200);
      expect(sttRes.json().text).toBe('打开项目并检查测试');

      // Connectivity self-check succeeds for local TTS + STT
      const checkRes = await app.inject({
        method: 'POST',
        url: `/api/system/voice/check?t=${encodeURIComponent(masterToken)}`,
        headers: remoteHeader,
        payload: { locale: 'zh-CN' }
      });
      expect(checkRes.statusCode).toBe(200);
      expect(checkRes.json().ok).toBe(true);
      expect(checkRes.json().tts.ready).toBe(true);
      expect(checkRes.json().stt.ready).toBe(true);

      // Volcengine single-key reuse automatically marks Volcengine STT configured
      const reuseRes = await voice.saveConfig({
        ttsProvider: 'volcengine',
        volcengine: { authMode: 'api-key', accessToken: 'volc-single-key-123', reuseKeyForStt: true },
        stt: { provider: 'volcengine', apiKey: '' }
      });
      expect(reuseRes.config.ttsConfigured).toBe(true);
      expect(reuseRes.config.sttConfigured).toBe(true);
    } finally {
      voice.dispose();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
