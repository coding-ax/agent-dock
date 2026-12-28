import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  findLocalVoiceModelSpec,
  LOCAL_VOICE_MODEL_CATALOG,
  RuntimeError,
  type LocalVoiceModelsSnapshot,
  type LocalVoiceModelSpec,
  type LocalVoiceModelState,
  type LocalVoiceRuntimeState,
  type VoiceLocalDownloadMirror
} from '@agent-dock/agent-dock-shared';
import type { SynthesizedAudioStream, VoiceFetch } from './providers.js';

const RUNTIME_PACKAGE_NAME = 'sherpa-onnx-node';
const READY_MANIFEST_FILE = '.agentdock-ready.json';
const WORKER_FILE_NAME = 'voice-worker.cjs';
const DEFAULT_WORKER_IDLE_MS = 5 * 60 * 1000;
const DEFAULT_INFERENCE_TIMEOUT_MS = 60_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 45_000;

interface ReadyManifest {
  modelId: string;
  installedAt: string;
  installedBytes: number;
  sourceUrl?: string;
  verifiedFiles: string[];
}

export interface LocalTtsInferenceInput {
  modelId: string;
  modelDir: string;
  speakerId: number;
  text: string;
  speed: number;
  signal?: AbortSignal;
}

export interface LocalSttInferenceInput {
  modelId: string;
  modelDir: string;
  samples: Float32Array;
  sampleRate: number;
  language?: string;
  signal?: AbortSignal;
}

export interface LocalVoiceInferenceRunner {
  synthesizeTts(input: LocalTtsInferenceInput): Promise<Buffer>;
  transcribeStt(input: LocalSttInferenceInput): Promise<{ text: string }>;
  ping?(runtimeDir: string): Promise<boolean>;
  dispose(): void;
}

export interface LocalVoiceModelManagerOptions {
  modelsDir: string;
  fetcher?: VoiceFetch;
  /** Optional custom runtime installer for tests. */
  runtimeInstaller?: (runtimeDir: string, signal: AbortSignal) => Promise<void>;
  /** Optional custom archive extractor for tests. */
  extractor?: (archivePath: string, stagingDir: string, signal: AbortSignal) => Promise<void>;
  /** Optional custom inference runner for tests. */
  inferenceRunner?: LocalVoiceInferenceRunner;
  /** Idle worker shutdown timeout in ms. */
  workerIdleTimeoutMs?: number;
}

/**
 * Build ordered download candidate URLs according to user mirror preference.
 */
export function buildMirrorCandidateUrls(
  spec: LocalVoiceModelSpec,
  mirror: VoiceLocalDownloadMirror = 'auto'
): string[] {
  const ordered = mirror === 'ghproxy'
    ? [...spec.mirrorUrls, spec.primaryUrl]
    : [spec.primaryUrl, ...spec.mirrorUrls];
  return Array.from(new Set(ordered.filter(Boolean)));
}

/**
 * Pure-TS 16-bit mono PCM WAV encoder (44-byte RIFF header + little-endian int16 samples).
 */
export function encodePcm16Wav(samples: Float32Array, sampleRate: number): Buffer {
  const safeRate = Math.max(8000, Math.min(96000, Math.round(sampleRate || 24000)));
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk length
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(safeRate, 24);
  buf.writeUInt32LE(safeRate * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), offset);
    offset += 2;
  }
  return buf;
}

/**
 * Linear mono resampler to target sample rate (e.g. 16000 Hz for SenseVoice ASR).
 */
export function resampleMonoFloat32(
  input: Float32Array,
  fromRate: number,
  targetRate = 16000
): Float32Array {
  if (!input.length || fromRate <= 0 || fromRate === targetRate) return input;
  const ratio = fromRate / targetRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/**
 * Pure-TS RIFF/WAVE decoder supporting PCM16 and IEEE Float32 (mono or multi-channel downmix).
 * Returns null if buffer is not a WAV file.
 */
export function decodeWavToMono16k(wavBuffer: Buffer): { sampleRate: number; samples: Float32Array } | null {
  if (wavBuffer.length < 44) return null;
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= wavBuffer.length) {
      audioFormat = wavBuffer.readUInt16LE(bodyStart);
      numChannels = wavBuffer.readUInt16LE(bodyStart + 2);
      sampleRate = wavBuffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, wavBuffer.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || !numChannels || !sampleRate || dataSize <= 0) {
    throw new RuntimeError('VOICE_STT_INVALID_AUDIO', 'WAV 音频头不完整或缺少采样数据。', 400);
  }

  const bytesPerSample = bitsPerSample / 8;
  if ((audioFormat !== 1 && audioFormat !== 3) || (bytesPerSample !== 2 && bytesPerSample !== 4)) {
    throw new RuntimeError('VOICE_STT_INVALID_AUDIO', `暂不支持该 WAV 编码格式（format=${audioFormat}, bits=${bitsPerSample}）。`, 400);
  }

  const frameBytes = bytesPerSample * numChannels;
  const frameCount = Math.floor(dataSize / frameBytes);
  const mono = new Float32Array(frameCount);

  for (let f = 0; f < frameCount; f += 1) {
    let acc = 0;
    const frameOffset = dataStart + f * frameBytes;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const sampleOffset = frameOffset + ch * bytesPerSample;
      if (audioFormat === 3 && bytesPerSample === 4) {
        acc += wavBuffer.readFloatLE(sampleOffset);
      } else if (bytesPerSample === 2) {
        acc += wavBuffer.readInt16LE(sampleOffset) / 32768;
      } else {
        acc += wavBuffer.readInt32LE(sampleOffset) / 2147483648;
      }
    }
    mono[f] = acc / numChannels;
  }

  const samples = sampleRate === 16000 ? mono : resampleMonoFloat32(mono, sampleRate, 16000);
  return { sampleRate: 16000, samples };
}

/**
 * Fallback decoder using system `ffmpeg` when a client posts WebM/MP3/Ogg instead of WAV.
 */
async function decodeAudioViaFfmpeg(
  audioBuffer: Buffer,
  signal?: AbortSignal
): Promise<{ sampleRate: number; samples: Float32Array }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-ar',
      '16000',
      '-ac',
      '1',
      '-f',
      'f32le',
      'pipe:1'
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      fail(new RuntimeError('VOICE_STT_ABORTED', '语音识别已取消', 499));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        fail(new RuntimeError(
          'VOICE_STT_FFMPEG_REQUIRED',
          '内置语音识别收到非 WAV 音频，且本机未安装 ffmpeg。请在网页端重试（浏览器会自动转码 WAV）或安装 ffmpeg。',
          400
        ));
        return;
      }
      fail(new RuntimeError('VOICE_STT_DECODE_FAILED', `音频解码失败：${err.message}`, 400));
    });
    child.on('close', exitCode => {
      if (settled) return;
      settled = true;
      cleanup();
      if (exitCode !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 240);
        fail(new RuntimeError('VOICE_STT_DECODE_FAILED', `音频解码失败：${stderr || `exit ${exitCode}`}`, 400));
        return;
      }
      const raw = Buffer.concat(outChunks);
      const count = Math.floor(raw.byteLength / 4);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        samples[i] = raw.readFloatLE(i * 4);
      }
      resolvePromise({ sampleRate: 16000, samples });
    });

    child.stdin.on('error', () => undefined);
    child.stdin.end(audioBuffer);
  });
}

async function computeDirectoryBytes(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await computeDirectoryBytes(full);
    } else if (entry.isFile()) {
      const st = await stat(full).catch(() => null);
      if (st) total += st.size;
    }
  }
  return total;
}

function buildWorkerScriptSource(): string {
  return `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { createRequire } = require('node:module');

const runtimeDir = process.env.AGENTDOCK_VOICE_RUNTIME_DIR || __dirname;
const localRequire = createRequire(path.join(runtimeDir, 'package.json'));
const sherpaOnnx = localRequire('sherpa-onnx-node');
const cpuCount = Array.isArray(os.cpus()) ? os.cpus().length : 4;
const numThreads = Math.max(2, Math.min(6, Math.floor(cpuCount / 2) || 2));

const ttsCache = new Map();
const sttCache = new Map();

function encodeWav(samples, sampleRate) {
  const rate = Math.max(8000, Math.min(96000, Math.round(sampleRate || 24000)));
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    buf.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), offset);
    offset += 2;
  }
  return buf;
}

function resolveModelFile(modelDir, candidates) {
  for (const name of candidates) {
    const p = path.join(modelDir, name);
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function getOrCreateTts(modelDir) {
  if (ttsCache.has(modelDir)) return ttsCache.get(modelDir);
  const modelPath = resolveModelFile(modelDir, ['model.int8.onnx', 'model.onnx']);
  const voicesPath = resolveModelFile(modelDir, ['voices.bin']);
  const tokensPath = resolveModelFile(modelDir, ['tokens.txt']);
  const dataDir = resolveModelFile(modelDir, ['espeak-ng-data']);
  const dictDir = resolveModelFile(modelDir, ['dict']);
  const lexicons = ['lexicon-us-en.txt', 'lexicon-zh.txt']
    .map(name => path.join(modelDir, name))
    .filter(p => fs.existsSync(p));
  const fsts = ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
    .map(name => path.join(modelDir, name))
    .filter(p => fs.existsSync(p));

  const config = {
    model: {
      kokoro: {
        model: modelPath,
        voices: voicesPath,
        tokens: tokensPath,
        ...(dataDir ? { dataDir } : {}),
        ...(dictDir ? { dictDir } : {}),
        ...(lexicons.length ? { lexicon: lexicons.join(',') } : {}),
        lengthScale: 1.0
      },
      debug: 0,
      numThreads,
      provider: 'cpu'
    },
    ...(fsts.length ? { ruleFsts: fsts.join(',') } : {}),
    maxNumSentences: 1
  };
  const tts = new sherpaOnnx.OfflineTts(config);
  ttsCache.set(modelDir, tts);
  return tts;
}

function getOrCreateStt(modelDir, language) {
  const key = modelDir + '::' + (language || 'auto');
  if (sttCache.has(key)) return sttCache.get(key);
  const modelPath = resolveModelFile(modelDir, ['model.int8.onnx', 'model.onnx']);
  const tokensPath = resolveModelFile(modelDir, ['tokens.txt']);
  const config = {
    featConfig: {
      sampleRate: 16000,
      featureDim: 80
    },
    modelConfig: {
      senseVoice: {
        model: modelPath,
        language: language || 'auto',
        useItn: 1
      },
      tokens: tokensPath,
      numThreads,
      provider: 'cpu',
      debug: 0
    },
    decodingMethod: 'greedy_search'
  };
  const recognizer = new sherpaOnnx.OfflineRecognizer(config);
  sttCache.set(key, recognizer);
  return recognizer;
}

function cleanSenseVoiceText(raw) {
  return String(raw || '')
    .replace(/<\\|[^|]+\\|>/g, '')
    .replace(/\\s+/g, ' ')
    .trim();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const send = payload => {
    process.stdout.write(JSON.stringify({ id: req.id, ...payload }) + '\\n');
  };
  try {
    if (req.op === 'ping') {
      send({ ok: true, pong: true });
      return;
    }
    if (req.op === 'shutdown') {
      send({ ok: true });
      process.exit(0);
    }
    if (req.op === 'tts') {
      const tts = getOrCreateTts(req.modelDir);
      const sid = Number.isInteger(req.speakerId) && req.speakerId >= 0 ? req.speakerId : 3;
      const speed = typeof req.speed === 'number' && Number.isFinite(req.speed)
        ? Math.max(0.5, Math.min(2.0, req.speed))
        : 1.0;
      const audio = tts.generate({ text: String(req.text || ''), sid, speed });
      const samples = audio && audio.samples ? audio.samples : new Float32Array(0);
      const sampleRate = (audio && audio.sampleRate) || tts.sampleRate || 24000;
      const wav = encodeWav(samples, sampleRate);
      send({ ok: true, wavBase64: wav.toString('base64'), sampleRate });
      return;
    }
    if (req.op === 'stt') {
      const lang = req.language && ['zh', 'en', 'ja', 'ko', 'yue', 'auto'].includes(req.language)
        ? req.language
        : 'auto';
      const recognizer = getOrCreateStt(req.modelDir, lang);
      const rawBuf = Buffer.from(String(req.pcmFloat32Base64 || ''), 'base64');
      const count = Math.floor(rawBuf.byteLength / 4);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        samples[i] = rawBuf.readFloatLE(i * 4);
      }
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: req.sampleRate || 16000, samples });
      recognizer.decode(stream);
      const result = recognizer.getResult(stream);
      send({ ok: true, text: cleanSenseVoiceText(result && result.text) });
      return;
    }
    send({ ok: false, error: 'Unsupported op: ' + String(req.op) });
  } catch (err) {
    send({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
`;
}

function buildWorkerEnv(runtimeDir: string): NodeJS.ProcessEnv {
  const platformPkg = `sherpa-onnx-${process.platform}-${process.arch}`;
  const nativeDir = join(runtimeDir, 'node_modules', platformPkg);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTDOCK_VOICE_RUNTIME_DIR: runtimeDir
  };
  if (existsSync(nativeDir)) {
    if (process.platform === 'darwin') {
      env.DYLD_LIBRARY_PATH = env.DYLD_LIBRARY_PATH
        ? `${nativeDir}:${env.DYLD_LIBRARY_PATH}`
        : nativeDir;
    } else if (process.platform === 'linux') {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH
        ? `${nativeDir}:${env.LD_LIBRARY_PATH}`
        : nativeDir;
    } else if (process.platform === 'win32') {
      env.PATH = env.PATH ? `${nativeDir};${env.PATH}` : nativeDir;
    }
  }
  return env;
}

interface PendingWorkerRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Isolated warm child Node process running `sherpa-onnx-node` so CPU inference never blocks
 * the Fastify event loop and native shared library search paths work reliably across OSes.
 */
class SubprocessLocalVoiceRunner implements LocalVoiceInferenceRunner {
  private child: ChildProcess | null = null;
  private pending = new Map<number, PendingWorkerRequest>();
  private nextId = 1;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly runtimeDir: string,
    private readonly idleTimeoutMs: number = DEFAULT_WORKER_IDLE_MS
  ) {}

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.child) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.dispose();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async ensureWorker(): Promise<ChildProcess> {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const workerPath = join(this.runtimeDir, WORKER_FILE_NAME);
    await writeFile(workerPath, buildWorkerScriptSource(), 'utf8');

    const child = spawn(process.execPath, [workerPath], {
      cwd: this.runtimeDir,
      env: buildWorkerEnv(this.runtimeDir),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const errBuf: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      errBuf.push(chunk.toString('utf8'));
      if (errBuf.length > 16) errBuf.shift();
    });

    const rl = createInterface({ input: child.stdout! });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as { id?: number; ok?: boolean; error?: string; [k: string]: unknown };
        if (typeof msg.id !== 'number') return;
        const req = this.pending.get(msg.id);
        if (!req) return;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.ok) {
          req.resolve(msg);
        } else {
          req.reject(new RuntimeError('VOICE_LOCAL_INFERENCE_ERROR', msg.error || '本地语音推理失败', 502));
        }
        this.resetIdleTimer();
      } catch { /* ignore non-JSON debug lines */ }
    });

    const onTermination = (reason: string) => {
      if (this.child === child) {
        this.child = null;
      }
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      const stderrTail = errBuf.join('').trim().slice(0, 300);
      const err = new RuntimeError(
        'VOICE_LOCAL_WORKER_EXITED',
        `本地语音引擎进程退出（${reason}${stderrTail ? `：${stderrTail}` : ''}）`,
        502
      );
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer);
        this.pending.delete(id);
        req.reject(err);
      }
    };

    child.on('error', err => onTermination(err.message));
    child.on('exit', (code, sig) => onTermination(sig ? `signal ${sig}` : `code ${code ?? 0}`));

    this.child = child;
    this.resetIdleTimer();
    return child;
  }

  private async request(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_INFERENCE_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      throw new RuntimeError('VOICE_LOCAL_ABORTED', '语音处理已取消', 499);
    }
    const child = await this.ensureWorker();
    const id = this.nextId++;

    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const req = this.pending.get(id);
        if (!req) return;
        this.pending.delete(id);
        clearTimeout(req.timer);
        rejectPromise(new RuntimeError('VOICE_LOCAL_ABORTED', '语音处理已取消', 499));
      };
      const timer = setTimeout(() => {
        const req = this.pending.get(id);
        if (!req) return;
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        rejectPromise(new RuntimeError('VOICE_LOCAL_TIMEOUT', '本地语音模型推理超时，请稍后重试。', 504));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: val => {
          signal?.removeEventListener('abort', onAbort);
          resolvePromise(val);
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort);
          rejectPromise(err);
        },
        timer
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        child.stdin!.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        rejectPromise(new RuntimeError('VOICE_LOCAL_WORKER_WRITE', err instanceof Error ? err.message : String(err), 502));
      }
    });
  }

  async ping(): Promise<boolean> {
    const res = await this.request({ op: 'ping' }, undefined, 10_000);
    return Boolean(res.pong);
  }

  async synthesizeTts(input: LocalTtsInferenceInput): Promise<Buffer> {
    const res = await this.request(
      {
        op: 'tts',
        modelDir: input.modelDir,
        speakerId: input.speakerId,
        text: input.text,
        speed: input.speed
      },
      input.signal
    );
    const wavBase64 = typeof res.wavBase64 === 'string' ? res.wavBase64 : '';
    if (!wavBase64) {
      throw new RuntimeError('VOICE_LOCAL_EMPTY_AUDIO', '本地语音合成未返回音频数据', 502);
    }
    return Buffer.from(wavBase64, 'base64');
  }

  async transcribeStt(input: LocalSttInferenceInput): Promise<{ text: string }> {
    const pcmBuf = Buffer.allocUnsafe(input.samples.length * 4);
    for (let i = 0; i < input.samples.length; i += 1) {
      pcmBuf.writeFloatLE(input.samples[i] ?? 0, i * 4);
    }
    const res = await this.request(
      {
        op: 'stt',
        modelDir: input.modelDir,
        sampleRate: input.sampleRate,
        language: input.language,
        pcmFloat32Base64: pcmBuf.toString('base64')
      },
      input.signal
    );
    return { text: typeof res.text === 'string' ? res.text.trim() : '' };
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.child) {
      const proc = this.child;
      this.child = null;
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      this.pending.delete(id);
      req.reject(new RuntimeError('VOICE_LOCAL_ABORTED', '本地语音引擎已关闭', 499));
    }
  }
}

function runSubprocessCommand(
  cmd: string,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal } = {}
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      fail(new DOMException('Aborted', 'AbortError'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (stderrChunks.length > 32) stderrChunks.shift();
    });
    child.on('error', err => fail(err));
    child.on('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolvePromise();
      } else {
        const msg = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 320);
        rejectPromise(new Error(msg || `${cmd} exited with code ${code ?? -1}`));
      }
    });
  });
}

async function defaultInstallRuntime(runtimeDir: string, signal: AbortSignal): Promise<void> {
  await mkdir(runtimeDir, { recursive: true });
  const pkgJsonPath = join(runtimeDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    await writeFile(
      pkgJsonPath,
      JSON.stringify({ name: 'agentdock-local-voice-runtime', private: true }, null, 2),
      'utf8'
    );
  }
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const registries = [undefined, 'https://registry.npmmirror.com'];
  let lastError: unknown;
  for (const registry of registries) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const args = [
      'install',
      '--no-save',
      '--no-audit',
      '--no-fund',
      '--prefix',
      runtimeDir,
      RUNTIME_PACKAGE_NAME,
      ...(registry ? [`--registry=${registry}`] : [])
    ];
    try {
      await runSubprocessCommand(npmCmd, args, { cwd: runtimeDir, signal });
      return;
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
    }
  }
  throw new RuntimeError(
    'VOICE_LOCAL_RUNTIME_INSTALL_FAILED',
    `本地推理引擎（${RUNTIME_PACKAGE_NAME}）安装失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
    502
  );
}

async function defaultExtractTarBz2(archivePath: string, stagingDir: string, signal: AbortSignal): Promise<void> {
  await mkdir(stagingDir, { recursive: true });
  await runSubprocessCommand('tar', ['-xjf', archivePath, '-C', stagingDir], { signal });
}

/**
 * Locate the directory containing all required model files inside an extracted staging directory.
 */
async function locateExtractedModelRoot(
  stagingDir: string,
  requiredFiles: readonly string[]
): Promise<string | null> {
  const hasAll = (dir: string) => requiredFiles.every(rel => existsSync(join(dir, rel)));
  if (hasAll(stagingDir)) return stagingDir;
  const entries = await readdir(stagingDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(stagingDir, entry.name);
    if (hasAll(candidate)) return candidate;
  }
  return null;
}

export type LocalVoiceModelsListener = (snapshot: LocalVoiceModelsSnapshot) => void;

/**
 * Manages on-demand download, verification, disk cleanup, and local CPU inference
 * for built-in lightweight STT (SenseVoice) and TTS (Kokoro) models.
 *
 * Weights and native runtime binaries are NEVER bundled into `@agent-dock/cli` or git;
 * everything is provisioned lazily into `<modelsDir>` (default `~/.agentdock/models/voice`).
 */
export class LocalVoiceModelManager {
  readonly modelsDir: string;
  readonly runtimeDir: string;
  readonly downloadsDir: string;

  private readonly fetcher: VoiceFetch;
  private readonly useSegmentedIpv4Download: boolean;
  private readonly runtimeInstaller: (runtimeDir: string, signal: AbortSignal) => Promise<void>;
  private readonly extractor: (archivePath: string, stagingDir: string, signal: AbortSignal) => Promise<void>;
  private readonly runner: LocalVoiceInferenceRunner;

  private readonly states = new Map<string, LocalVoiceModelState>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly listeners = new Set<LocalVoiceModelsListener>();

  private runtimeState: LocalVoiceRuntimeState = {
    ready: false,
    installing: false,
    packageName: RUNTIME_PACKAGE_NAME
  };
  private runtimeInstallPromise: Promise<void> | null = null;
  private initialized = false;
  private lastEmitAt = 0;

  constructor(options: LocalVoiceModelManagerOptions) {
    this.modelsDir = resolve(options.modelsDir);
    this.runtimeDir = join(this.modelsDir, 'runtime');
    this.downloadsDir = join(this.modelsDir, 'downloads');
    this.fetcher = options.fetcher ?? globalThis.fetch;
    this.useSegmentedIpv4Download = !options.fetcher;
    this.runtimeInstaller = options.runtimeInstaller ?? defaultInstallRuntime;
    this.extractor = options.extractor ?? defaultExtractTarBz2;
    this.runner = options.inferenceRunner ?? new SubprocessLocalVoiceRunner(
      this.runtimeDir,
      options.workerIdleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS
    );

    for (const spec of LOCAL_VOICE_MODEL_CATALOG) {
      this.states.set(spec.id, this.createInitialState(spec));
    }
  }

  private createInitialState(spec: LocalVoiceModelSpec): LocalVoiceModelState {
    return {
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
    };
  }

  private getModelDir(modelId: string): string {
    const spec = findLocalVoiceModelSpec(modelId);
    if (!spec) {
      throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_FOUND', `未知的内置语音模型：${modelId}`, 404);
    }
    return join(this.modelsDir, spec.id);
  }

  private isRuntimeFilesPresent(): boolean {
    return existsSync(join(this.runtimeDir, 'node_modules', RUNTIME_PACKAGE_NAME, 'package.json'));
  }

  private async verifyModelDirOnDisk(spec: LocalVoiceModelSpec): Promise<{
    ready: boolean;
    installedBytes: number;
    installedAt?: string;
    sourceUrl?: string;
    error?: string;
  }> {
    const dir = join(this.modelsDir, spec.id);
    if (!existsSync(dir)) {
      return { ready: false, installedBytes: 0 };
    }
    const missing: string[] = [];
    for (const rel of spec.requiredFiles) {
      const full = join(dir, rel);
      if (!existsSync(full)) {
        missing.push(rel);
        continue;
      }
      const st = await stat(full).catch(() => null);
      if (!st || (st.isFile() && st.size <= 0)) {
        missing.push(rel);
      }
    }
    if (missing.length > 0) {
      return {
        ready: false,
        installedBytes: await computeDirectoryBytes(dir),
        error: `本地模型文件不完整（缺少 ${missing.join('、')}），请点击重新下载。`
      };
    }

    let manifest: ReadyManifest | null = null;
    const manifestPath = join(dir, READY_MANIFEST_FILE);
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ReadyManifest;
      } catch { /* fallback to computing size */ }
    }
    const installedBytes = manifest?.installedBytes && manifest.installedBytes > 0
      ? manifest.installedBytes
      : await computeDirectoryBytes(dir);
    return {
      ready: true,
      installedBytes,
      ...(manifest?.installedAt ? { installedAt: manifest.installedAt } : {}),
      ...(manifest?.sourceUrl ? { sourceUrl: manifest.sourceUrl } : {})
    };
  }

  async refreshFromDisk(): Promise<LocalVoiceModelsSnapshot> {
    this.runtimeState = {
      ...this.runtimeState,
      ready: this.isRuntimeFilesPresent(),
      ...(this.isRuntimeFilesPresent() ? { error: undefined } : {})
    };

    for (const spec of LOCAL_VOICE_MODEL_CATALOG) {
      if (this.activeControllers.has(spec.id)) continue;
      const check = await this.verifyModelDirOnDisk(spec);
      const base = this.createInitialState(spec);
      if (check.ready) {
        this.states.set(spec.id, {
          ...base,
          status: 'ready',
          phase: 'ready',
          downloadedBytes: check.installedBytes,
          totalBytes: check.installedBytes,
          percent: 100,
          installedBytes: check.installedBytes,
          ...(check.installedAt ? { installedAt: check.installedAt } : {}),
          ...(check.sourceUrl ? { sourceUrl: check.sourceUrl } : {})
        });
      } else if (check.error) {
        this.states.set(spec.id, {
          ...base,
          status: 'error',
          phase: 'error',
          installedBytes: check.installedBytes,
          error: check.error
        });
      } else {
        const prev = this.states.get(spec.id);
        this.states.set(spec.id, {
          ...base,
          ...(prev?.status === 'error' && prev.error ? { status: 'error', phase: 'error', error: prev.error } : {})
        });
      }
    }

    this.initialized = true;
    const snapshot = this.getSnapshotSync();
    this.emitSnapshot(true);
    return snapshot;
  }

  getSnapshotSync(): LocalVoiceModelsSnapshot {
    const models = LOCAL_VOICE_MODEL_CATALOG.map(spec => this.states.get(spec.id) ?? this.createInitialState(spec));
    const totalInstalledBytes = models.reduce((sum, m) => sum + (m.status === 'ready' ? m.installedBytes : 0), 0);
    const allRecommendedReady = this.runtimeState.ready
      && models.filter(m => m.recommended).every(m => m.status === 'ready');
    return {
      modelsDir: this.modelsDir,
      runtime: { ...this.runtimeState },
      models,
      totalInstalledBytes,
      allRecommendedReady
    };
  }

  async getSnapshot(): Promise<LocalVoiceModelsSnapshot> {
    if (!this.initialized) {
      return this.refreshFromDisk();
    }
    return this.getSnapshotSync();
  }

  async isModelReady(modelId: string): Promise<boolean> {
    if (!this.initialized) await this.refreshFromDisk();
    const state = this.states.get(modelId);
    return Boolean(this.runtimeState.ready && state?.status === 'ready');
  }

  subscribe(listener: LocalVoiceModelsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSnapshot(force = false): void {
    if (this.listeners.size === 0) return;
    const now = Date.now();
    if (!force && now - this.lastEmitAt < 180) return;
    this.lastEmitAt = now;
    const snap = this.getSnapshotSync();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch { /* ignore subscriber errors */ }
    }
  }

  private updateModelState(modelId: string, patch: Partial<LocalVoiceModelState>, forceEmit = false): void {
    const prev = this.states.get(modelId);
    if (!prev) return;
    this.states.set(modelId, { ...prev, ...patch });
    this.emitSnapshot(forceEmit);
  }

  private async ensureRuntime(signal: AbortSignal): Promise<void> {
    if (this.isRuntimeFilesPresent()) {
      this.runtimeState = { ready: true, installing: false, packageName: RUNTIME_PACKAGE_NAME };
      return;
    }
    if (this.runtimeInstallPromise) {
      await this.runtimeInstallPromise;
      return;
    }
    this.runtimeState = { ready: false, installing: true, packageName: RUNTIME_PACKAGE_NAME };
    this.emitSnapshot(true);

    const task = (async () => {
      try {
        await this.runtimeInstaller(this.runtimeDir, signal);
        this.runtimeState = {
          ready: this.isRuntimeFilesPresent(),
          installing: false,
          packageName: RUNTIME_PACKAGE_NAME,
          ...(this.isRuntimeFilesPresent() ? {} : { error: '推理引擎安装完成后未找到可执行入口' })
        };
        if (!this.runtimeState.ready) {
          throw new RuntimeError('VOICE_LOCAL_RUNTIME_INSTALL_FAILED', this.runtimeState.error!, 502);
        }
      } catch (error) {
        const aborted = signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
        this.runtimeState = {
          ready: false,
          installing: false,
          packageName: RUNTIME_PACKAGE_NAME,
          ...(aborted ? {} : { error: error instanceof Error ? error.message : String(error) })
        };
        throw error;
      } finally {
        this.runtimeInstallPromise = null;
        this.emitSnapshot(true);
      }
    })();

    this.runtimeInstallPromise = task;
    await task;
  }

  /**
   * Kick off on-demand download for a single model (idempotent if already downloading or ready).
   */
  async startDownload(
    modelId: string,
    options: { mirror?: VoiceLocalDownloadMirror; force?: boolean } = {}
  ): Promise<LocalVoiceModelsSnapshot> {
    if (!this.initialized) await this.refreshFromDisk();
    const spec = findLocalVoiceModelSpec(modelId);
    if (!spec) {
      throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_FOUND', `未知的内置语音模型：${modelId}`, 404);
    }

    const current = this.states.get(modelId);
    if (this.activeControllers.has(modelId)) {
      return this.getSnapshotSync();
    }
    if (!options.force && current?.status === 'ready' && this.runtimeState.ready) {
      return this.getSnapshotSync();
    }

    const controller = new AbortController();
    this.activeControllers.set(modelId, controller);

    const candidates = buildMirrorCandidateUrls(spec, options.mirror ?? 'auto');
    this.updateModelState(modelId, {
      status: 'downloading',
      phase: this.runtimeState.ready ? 'downloading' : 'runtime',
      downloadedBytes: 0,
      totalBytes: spec.approxBytes,
      percent: 0,
      speedBytesPerSec: 0,
      attempt: 1,
      maxAttempts: candidates.length,
      error: undefined
    }, true);

    void this.runDownloadPipeline(spec, candidates, controller);
    return this.getSnapshotSync();
  }

  /**
   * Convenience: start downloading multiple models (e.g. both STT + TTS recommended pack).
   */
  async startBundleDownload(
    modelIds: readonly string[],
    options: { mirror?: VoiceLocalDownloadMirror; force?: boolean } = {}
  ): Promise<LocalVoiceModelsSnapshot> {
    const targets = modelIds.length > 0
      ? modelIds
      : LOCAL_VOICE_MODEL_CATALOG.filter(m => m.recommended).map(m => m.id);
    for (const id of targets) {
      await this.startDownload(id, options);
    }
    return this.getSnapshotSync();
  }

  private async runDownloadPipeline(
    spec: LocalVoiceModelSpec,
    candidates: readonly string[],
    controller: AbortController
  ): Promise<void> {
    const { signal } = controller;
    const partPath = join(this.downloadsDir, `${spec.id}${spec.archiveExt}.part`);
    const stagingDir = join(this.downloadsDir, `${spec.id}.extracting`);
    const targetDir = join(this.modelsDir, spec.id);

    try {
      await mkdir(this.downloadsDir, { recursive: true });

      // Phase 1: Ensure on-demand inference runtime (`sherpa-onnx-node`) is installed
      this.updateModelState(spec.id, { phase: 'runtime' }, true);
      await this.ensureRuntime(signal);

      // Phase 2: Stream archive from primary source with automatic mirror failover
      let downloadedFrom = '';
      let lastError: unknown;
      for (let idx = 0; idx < candidates.length; idx += 1) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const url = candidates[idx]!;
        this.updateModelState(spec.id, {
          status: 'downloading',
          phase: 'downloading',
          sourceUrl: url,
          attempt: idx + 1,
          maxAttempts: candidates.length,
          downloadedBytes: 0,
          totalBytes: spec.approxBytes,
          percent: 0,
          speedBytesPerSec: 0,
          error: undefined
        }, true);

        try {
          await rm(partPath, { force: true }).catch(() => undefined);
          await this.streamUrlToFile(spec, url, partPath, signal);
          downloadedFrom = url;
          break;
        } catch (error) {
          if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
            throw error;
          }
          lastError = error;
        }
      }

      if (!downloadedFrom) {
        throw new RuntimeError(
          'VOICE_LOCAL_DOWNLOAD_FAILED',
          `模型下载失败（已尝试 ${candidates.length} 个下载源）：${lastError instanceof Error ? lastError.message : String(lastError)}`,
          502
        );
      }

      // Phase 3: Extract archive into staging directory
      this.updateModelState(spec.id, {
        status: 'extracting',
        phase: 'extracting',
        percent: 96,
        speedBytesPerSec: 0
      }, true);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await this.extractor(partPath, stagingDir, signal);

      // Phase 4: Verify extracted required files & move atomically into modelsDir
      this.updateModelState(spec.id, { phase: 'verifying', percent: 98 }, true);
      const extractedRoot = await locateExtractedModelRoot(stagingDir, spec.requiredFiles);
      if (!extractedRoot) {
        throw new RuntimeError(
          'VOICE_LOCAL_VERIFY_FAILED',
          `解压后未找到必需的模型文件（${spec.requiredFiles.join('、')}），请稍后重试。`,
          502
        );
      }

      this.runner.dispose();
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(dirname(targetDir), { recursive: true });
      await rename(extractedRoot, targetDir);

      const installedBytes = await computeDirectoryBytes(targetDir);
      const installedAt = new Date().toISOString();
      const manifest: ReadyManifest = {
        modelId: spec.id,
        installedAt,
        installedBytes,
        sourceUrl: downloadedFrom,
        verifiedFiles: [...spec.requiredFiles]
      };
      await writeFile(join(targetDir, READY_MANIFEST_FILE), JSON.stringify(manifest, null, 2), 'utf8');

      this.updateModelState(spec.id, {
        status: 'ready',
        phase: 'ready',
        downloadedBytes: installedBytes,
        totalBytes: installedBytes,
        percent: 100,
        speedBytesPerSec: 0,
        installedBytes,
        installedAt,
        sourceUrl: downloadedFrom,
        error: undefined
      }, true);
    } catch (error) {
      const aborted = signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
      if (aborted) {
        const diskCheck = await this.verifyModelDirOnDisk(spec);
        if (diskCheck.ready) {
          this.updateModelState(spec.id, {
            status: 'ready',
            phase: 'ready',
            percent: 100,
            installedBytes: diskCheck.installedBytes,
            speedBytesPerSec: 0,
            error: undefined
          }, true);
        } else {
          this.updateModelState(spec.id, {
            status: 'not_installed',
            phase: 'idle',
            downloadedBytes: 0,
            totalBytes: spec.approxBytes,
            percent: 0,
            speedBytesPerSec: 0,
            error: undefined
          }, true);
        }
      } else {
        this.updateModelState(spec.id, {
          status: 'error',
          phase: 'error',
          speedBytesPerSec: 0,
          error: error instanceof Error ? error.message : String(error)
        }, true);
      }
    } finally {
      if (this.activeControllers.get(spec.id) === controller) {
        this.activeControllers.delete(spec.id);
      }
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      this.emitSnapshot(true);
    }
  }

  private async probeIpv4RangeSupport(
    initialUrl: string,
    signal: AbortSignal
  ): Promise<{ finalUrl: string; totalBytes: number; acceptsRanges: boolean } | null> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop < 8; hop += 1) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const parsed = new URL(currentUrl);
      const reqFn = parsed.protocol === 'http:' ? httpRequest : httpsRequest;
      const res = await new Promise<IncomingMessage | null>(resolvePromise => {
        const req = reqFn(
          parsed,
          { method: 'HEAD', family: 4, headers: { 'user-agent': 'agent-dock-voice-downloader/1.0' } },
          incoming => {
            incoming.resume();
            resolvePromise(incoming);
          }
        );
        const onAbort = () => {
          req.destroy();
          resolvePromise(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        req.setTimeout(12_000, () => {
          req.destroy();
          resolvePromise(null);
        });
        req.on('error', () => {
          signal.removeEventListener('abort', onAbort);
          resolvePromise(null);
        });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
        req.end();
      });
      if (!res) return null;
      const status = res.statusCode ?? 0;
      const loc = res.headers.location;
      if (status >= 300 && status < 400 && typeof loc === 'string' && loc) {
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (status !== 200) return null;
      const totalBytes = Number(res.headers['content-length'] ?? '0');
      const acceptsRanges = String(res.headers['accept-ranges'] ?? '').toLowerCase().includes('bytes');
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
      return { finalUrl: currentUrl, totalBytes, acceptsRanges };
    }
    return null;
  }

  private async downloadSegmentedIpv4(
    spec: LocalVoiceModelSpec,
    finalUrl: string,
    totalBytes: number,
    destPath: string,
    parentSignal: AbortSignal
  ): Promise<void> {
    const segments = 8;
    const chunkSize = Math.ceil(totalBytes / segments);
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    parentSignal.addEventListener('abort', onParentAbort, { once: true });

    const fh = await open(destPath, 'w');
    const startedAt = Date.now();
    let downloadedBytes = 0;

    const downloadSlice = async (start: number, end: number): Promise<void> => {
      const expected = end - start + 1;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (localAbort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        let writtenInAttempt = 0;
        try {
          await new Promise<void>((resolveSlice, rejectSlice) => {
            const parsed = new URL(finalUrl);
            const reqFn = parsed.protocol === 'http:' ? httpRequest : httpsRequest;
            const req = reqFn(
              parsed,
              {
                method: 'GET',
                family: 4,
                headers: {
                  Range: `bytes=${start}-${end}`,
                  'user-agent': 'agent-dock-voice-downloader/1.0'
                }
              },
              incoming => {
                const status = incoming.statusCode ?? 0;
                if (status !== 206 && status !== 200) {
                  incoming.resume();
                  rejectSlice(new Error(`HTTP ${status}`));
                  return;
                }
                let writeOffset = start;
                let chain: Promise<void> = Promise.resolve();
                let failed = false;
                let stallTimer: ReturnType<typeof setTimeout> | null = null;
                const resetStall = () => {
                  if (stallTimer) clearTimeout(stallTimer);
                  stallTimer = setTimeout(() => {
                    failed = true;
                    req.destroy(new Error('segment stall timeout'));
                  }, DOWNLOAD_STALL_TIMEOUT_MS);
                  stallTimer.unref?.();
                };
                resetStall();

                incoming.on('data', (buf: Buffer) => {
                  if (failed || localAbort.signal.aborted) return;
                  resetStall();
                  const offset = writeOffset;
                  writeOffset += buf.length;
                  writtenInAttempt += buf.length;
                  downloadedBytes += buf.length;
                  const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
                  const speedBytesPerSec = Math.round(downloadedBytes / elapsedSec);
                  const percent = Math.min(95, Math.round((downloadedBytes / totalBytes) * 95));
                  this.updateModelState(spec.id, {
                    downloadedBytes: Math.min(downloadedBytes, totalBytes),
                    totalBytes,
                    percent,
                    speedBytesPerSec
                  });
                  chain = chain.then(async () => {
                    if (failed || localAbort.signal.aborted) return;
                    await fh.write(buf, 0, buf.length, offset);
                  }).catch(err => {
                    failed = true;
                    req.destroy();
                    rejectSlice(err instanceof Error ? err : new Error(String(err)));
                  });
                });

                incoming.on('end', () => {
                  if (stallTimer) clearTimeout(stallTimer);
                  if (failed) return;
                  void chain.then(() => {
                    if (writtenInAttempt !== expected) {
                      rejectSlice(new Error(`segment size mismatch (${writtenInAttempt} != ${expected})`));
                    } else {
                      resolveSlice();
                    }
                  });
                });

                incoming.on('error', err => {
                  if (stallTimer) clearTimeout(stallTimer);
                  failed = true;
                  rejectSlice(err);
                });
              }
            );
            const onLocalAbort = () => {
              req.destroy();
              rejectSlice(new DOMException('Aborted', 'AbortError'));
            };
            localAbort.signal.addEventListener('abort', onLocalAbort, { once: true });
            req.on('error', err => {
              localAbort.signal.removeEventListener('abort', onLocalAbort);
              rejectSlice(err);
            });
            req.on('close', () => localAbort.signal.removeEventListener('abort', onLocalAbort));
            req.end();
          });
          return;
        } catch (err) {
          downloadedBytes = Math.max(0, downloadedBytes - writtenInAttempt);
          if (parentSignal.aborted || localAbort.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          if (attempt === 3) {
            localAbort.abort();
            throw err;
          }
          await new Promise(r => setTimeout(r, 800 * attempt));
        }
      }
    };

    try {
      const sliceTasks: Promise<void>[] = [];
      for (let i = 0; i < segments; i += 1) {
        const s = i * chunkSize;
        const e = Math.min(totalBytes - 1, (i + 1) * chunkSize - 1);
        if (s <= e) sliceTasks.push(downloadSlice(s, e));
      }
      await Promise.all(sliceTasks);
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
      await fh.close().catch(() => undefined);
    }
  }

  private async streamUrlToFile(
    spec: LocalVoiceModelSpec,
    url: string,
    destPath: string,
    parentSignal: AbortSignal
  ): Promise<void> {
    // Prefer IPv4 + parallel HTTP Range streams for large model archives when using the default
    // production transport (avoids IPv6 / single-stream HTTP/1.1 throttling on GitHub Releases).
    if (this.useSegmentedIpv4Download) {
      const probe = await this.probeIpv4RangeSupport(url, parentSignal).catch(() => null);
      if (probe && probe.acceptsRanges && probe.totalBytes >= 8 * 1024 * 1024) {
        try {
          await this.downloadSegmentedIpv4(spec, probe.finalUrl, probe.totalBytes, destPath, parentSignal);
          return;
        } catch (err) {
          if (parentSignal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            throw err;
          }
          // Fall back gracefully to standard single-stream fetch below
          await rm(destPath, { force: true }).catch(() => undefined);
        }
      }
    }

    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    parentSignal.addEventListener('abort', onParentAbort, { once: true });

    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => localAbort.abort(), DOWNLOAD_STALL_TIMEOUT_MS);
      stallTimer.unref?.();
    };

    try {
      armStallTimer();
      const response = await this.fetcher(url, {
        method: 'GET',
        redirect: 'follow',
        signal: localAbort.signal
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      }
      if (!response.body) {
        throw new Error('下载响应体为空');
      }

      const contentLenHeader = Number(response.headers.get('content-length') ?? '0');
      const totalBytes = Number.isFinite(contentLenHeader) && contentLenHeader > 0
        ? contentLenHeader
        : spec.approxBytes;

      const reader = response.body.getReader();
      const writer = createWriteStream(destPath);
      const startedAt = Date.now();
      let downloadedBytes = 0;

      const finishWrite = () => new Promise<void>((res, rej) => {
        writer.once('finish', () => res());
        writer.once('error', err => rej(err));
        writer.end();
      });

      try {
        while (true) {
          armStallTimer();
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downloadedBytes += value.byteLength;
          if (!writer.write(value)) {
            await new Promise<void>((res, rej) => {
              writer.once('drain', () => res());
              writer.once('error', err => rej(err));
            });
          }
          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          const speedBytesPerSec = Math.round(downloadedBytes / elapsedSec);
          const percent = totalBytes > 0
            ? Math.min(95, Math.round((downloadedBytes / totalBytes) * 95))
            : 0;
          this.updateModelState(spec.id, {
            downloadedBytes,
            totalBytes,
            percent,
            speedBytesPerSec
          });
        }
        await finishWrite();
      } catch (err) {
        writer.destroy();
        await reader.cancel().catch(() => undefined);
        if (parentSignal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (localAbort.signal.aborted) throw new Error('下载连接超时，自动切换下一源');
        throw err;
      }

      if (downloadedBytes <= 0) {
        throw new Error('下载文件为空');
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  async cancelDownload(modelId: string): Promise<LocalVoiceModelsSnapshot> {
    const spec = findLocalVoiceModelSpec(modelId);
    if (!spec) {
      throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_FOUND', `未知的内置语音模型：${modelId}`, 404);
    }
    const controller = this.activeControllers.get(modelId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(modelId);
    }
    const diskCheck = await this.verifyModelDirOnDisk(spec);
    if (!diskCheck.ready) {
      this.updateModelState(modelId, {
        status: 'not_installed',
        phase: 'idle',
        downloadedBytes: 0,
        totalBytes: spec.approxBytes,
        percent: 0,
        speedBytesPerSec: 0,
        error: undefined
      }, true);
    }
    return this.getSnapshotSync();
  }

  async deleteModel(modelId: string): Promise<LocalVoiceModelsSnapshot> {
    const spec = findLocalVoiceModelSpec(modelId);
    if (!spec) {
      throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_FOUND', `未知的内置语音模型：${modelId}`, 404);
    }
    await this.cancelDownload(modelId);
    this.runner.dispose();
    const targetDir = this.getModelDir(modelId);
    await rm(targetDir, { recursive: true, force: true });
    this.states.set(modelId, this.createInitialState(spec));
    this.emitSnapshot(true);
    return this.getSnapshotSync();
  }

  async synthesizeLocalTtsStream(input: {
    modelId: string;
    speakerId: number;
    text: string;
    speed: number;
    signal?: AbortSignal;
  }): Promise<SynthesizedAudioStream> {
    const spec = findLocalVoiceModelSpec(input.modelId);
    if (!spec || spec.kind !== 'tts') {
      throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_FOUND', '未找到指定的内置语音播报模型。', 404);
    }
    if (!await this.isModelReady(spec.id)) {
      throw new RuntimeError(
        'VOICE_LOCAL_MODEL_NOT_READY',
        '内置语音播报模型尚未下载，请先在「语音设置」中一键下载。',
        409
      );
    }
    const wavBuffer = await this.runner.synthesizeTts({
      modelId: spec.id,
      modelDir: join(this.modelsDir, spec.id),
      speakerId: input.speakerId,
      text: input.text,
      speed: input.speed,
      signal: input.signal
    });

    const bytes = new Uint8Array(wavBuffer);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      }
    });
    return { contentType: 'audio/wav', stream };
  }

  async transcribeLocalStt(input: {
    modelId: string;
    audioBuffer: Buffer;
    mimeType: string;
    language?: string;
    signal?: AbortSignal;
  }): Promise<{ text: string }> {
    const spec = findLocalVoiceModelSpec(input.modelId);
    if (!spec || spec.kind !== 'stt') {
      throw new RuntimeError('VOICE_LOCAL_MODEL_NOT_FOUND', '未找到指定的内置语音识别模型。', 404);
    }
    if (!await this.isModelReady(spec.id)) {
      throw new RuntimeError(
        'VOICE_LOCAL_MODEL_NOT_READY',
        '内置语音识别模型尚未下载，请先在「语音设置」中一键下载。',
        409
      );
    }

    const decoded = decodeWavToMono16k(input.audioBuffer)
      ?? await decodeAudioViaFfmpeg(input.audioBuffer, input.signal);
    if (decoded.samples.length === 0) {
      return { text: '' };
    }
    return this.runner.transcribeStt({
      modelId: spec.id,
      modelDir: join(this.modelsDir, spec.id),
      samples: decoded.samples,
      sampleRate: decoded.sampleRate,
      language: input.language,
      signal: input.signal
    });
  }

  dispose(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.runner.dispose();
    this.listeners.clear();
  }
}
