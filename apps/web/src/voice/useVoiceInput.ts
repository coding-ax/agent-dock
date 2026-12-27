import { useCallback, useEffect, useRef, useState } from 'react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { computeRmsLevel, EnergyVadTracker } from './vad';

export type VoiceInputStatus = 'idle' | 'listening' | 'transcribing';

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  0?: { transcript?: string };
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechRecognitionResult>;
}

interface BrowserSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognitionLike;

function resolveSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to encode audio'));
    reader.readAsDataURL(blob);
  });
}

export interface UseVoiceInputOptions {
  locale: Locale;
  serverSttConfigured: boolean;
  isAssistantSpeaking: boolean;
  onBargeIn(): void;
  onTranscript(text: string): void;
}

export interface VoiceInputHandle {
  status: VoiceInputStatus;
  level: number;
  interimText: string;
  error: string | null;
  mode: 'server-stt' | 'browser-sr' | 'ime-only';
  start(): Promise<void>;
  stop(): void;
  toggle(): Promise<void>;
  clearError(): void;
}

/**
 * Unified lightweight voice input hook:
 * - When server STT key is configured: captures mic via MediaRecorder + AnalyserNode RMS VAD
 *   (triggers instant Barge-in on speech detection & auto-commits on silence -> POST /api/system/voice/stt).
 * - When no server STT key is configured: gracefully uses browser SpeechRecognition + optional AnalyserNode VAD,
 *   while remaining 100% compatible with external voice IMEs and G9N9N Remote Buddy.
 */
export function useVoiceInput(options: UseVoiceInputOptions): VoiceInputHandle {
  const { locale, serverSttConfigured, isAssistantSpeaking, onBargeIn, onTranscript } = options;
  const [status, setStatus] = useState<VoiceInputStatus>('idle');
  const [level, setLevel] = useState(0);
  const [interimText, setInterimText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const speakingRef = useRef(isAssistantSpeaking);
  speakingRef.current = isAssistantSpeaking;
  const onBargeInRef = useRef(onBargeIn);
  onBargeInRef.current = onBargeIn;
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number>(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recognitionRef = useRef<BrowserSpeechRecognitionLike | null>(null);
  const vadRef = useRef<EnergyVadTracker>(new EnergyVadTracker());
  const sttAbortRef = useRef<AbortController | null>(null);

  const hasBrowserSr = resolveSpeechRecognitionCtor() !== null;
  const mode: VoiceInputHandle['mode'] = serverSttConfigured
    ? 'server-stt'
    : hasBrowserSr
      ? 'browser-sr'
      : 'ime-only';

  const teardownMic = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (recorderRef.current) {
      try {
        if (recorderRef.current.state !== 'inactive') recorderRef.current.stop();
      } catch { /* ignore */ }
      recorderRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch { /* ignore */ }
      recognitionRef.current = null;
    }
    vadRef.current.reset();
    setLevel(0);
  }, []);

  const stop = useCallback(() => {
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      // Allow MediaRecorder onstop to flush final server STT transcription cleanly
      try {
        recorderRef.current.stop();
        return;
      } catch { /* fallback teardown */ }
    }
    sttAbortRef.current?.abort();
    sttAbortRef.current = null;
    teardownMic();
    setInterimText('');
    setStatus('idle');
  }, [teardownMic]);

  useEffect(() => () => {
    sttAbortRef.current?.abort();
    teardownMic();
  }, [teardownMic]);

  const startVadMonitor = useCallback((stream: MediaStream, onUtteranceEnd?: () => void) => {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    audioCtxRef.current = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);

    const timeData = new Float32Array(analyser.fftSize);
    vadRef.current.reset();
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = now - lastTs;
      lastTs = now;
      analyser.getFloatTimeDomainData(timeData);
      const rms = computeRmsLevel(timeData);
      setLevel(Math.min(1, rms * 8));
      const res = vadRef.current.step(rms, dt, speakingRef.current);
      if (res.bargeInTriggered) {
        onBargeInRef.current();
      }
      if (res.utteranceEnded && onUtteranceEnd) {
        onUtteranceEnd();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  const start = useCallback(async () => {
    setError(null);
    setInterimText('');

    if (serverSttConfigured) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        setError(locale === 'en-US'
          ? 'Microphone recording is unavailable in this browser context. You can still type or use your system voice IME / remote.'
          : '当前浏览器环境不支持麦克风录音，你仍可直接输入或使用系统语音输入法 / 遥控器。');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        streamRef.current = stream;
        chunksRef.current = [];
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : '';
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        recorderRef.current = recorder;

        recorder.ondataavailable = event => {
          if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
        };

        recorder.onstop = () => {
          const blobs = chunksRef.current.splice(0);
          const actualMime = recorder.mimeType || mimeType || 'audio/webm';
          teardownMic();
          const merged = new Blob(blobs, { type: actualMime });
          if (merged.size < 400) {
            setStatus('idle');
            return;
          }
          setStatus('transcribing');
          const abort = new AbortController();
          sttAbortRef.current = abort;
          void blobToBase64(merged)
            .then(audioBase64 => api.transcribeVoiceStt({
              audioBase64,
              mimeType: actualMime,
              language: locale === 'en-US' ? 'en' : 'zh'
            }, abort.signal))
            .then(res => {
              const text = res.text?.trim();
              if (text) onTranscriptRef.current(text);
            })
            .catch(err => {
              if (!abort.signal.aborted) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })
            .finally(() => {
              if (sttAbortRef.current === abort) sttAbortRef.current = null;
              setStatus('idle');
            });
        };

        recorder.start(250);
        setStatus('listening');
        startVadMonitor(stream, () => {
          if (recorderRef.current && recorderRef.current.state === 'recording') {
            recorderRef.current.stop();
          }
        });
      } catch (err) {
        teardownMic();
        setStatus('idle');
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // Fallback to browser SpeechRecognition when no server STT Key is configured
    const SrCtor = resolveSpeechRecognitionCtor();
    if (!SrCtor) {
      setError(locale === 'en-US'
        ? 'No STT API key configured and browser SpeechRecognition is unavailable. Use your system voice IME / Remote Buddy in the text box below.'
        : '未配置服务端 STT Key 且当前浏览器不支持原生语音识别；可直接在下方输入框配合系统语音输入法或 G9N9N 遥控器说话。');
      return;
    }

    try {
      const recognition = new SrCtor();
      recognition.lang = locale === 'en-US' ? 'en-US' : 'zh-CN';
      recognition.continuous = false;
      recognition.interimResults = true;
      recognitionRef.current = recognition;

      let committed = '';
      recognition.onresult = event => {
        if (speakingRef.current) onBargeInRef.current();
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          const text = item?.[0]?.transcript ?? '';
          if (item?.isFinal) committed += text;
          else interim += text;
        }
        setInterimText((committed + interim).trim());
      };
      recognition.onerror = event => {
        if (event.error && event.error !== 'no-speech' && event.error !== 'aborted') {
          setError(locale === 'en-US' ? `Speech recognition error: ${event.error}` : `浏览器语音识别失败：${event.error}`);
        }
      };
      recognition.onend = () => {
        const finalText = committed.trim();
        teardownMic();
        setInterimText('');
        setStatus('idle');
        if (finalText) onTranscriptRef.current(finalText);
      };

      // Also attach lightweight mic VAD if permission available so speaking triggers instant Barge-in
      if (navigator.mediaDevices?.getUserMedia) {
        navigator.mediaDevices.getUserMedia({ audio: true })
          .then(stream => {
            if (!recognitionRef.current) {
              for (const t of stream.getTracks()) t.stop();
              return;
            }
            streamRef.current = stream;
            startVadMonitor(stream);
          })
          .catch(() => undefined);
      }

      setStatus('listening');
      recognition.start();
    } catch (err) {
      teardownMic();
      setStatus('idle');
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [locale, serverSttConfigured, startVadMonitor, teardownMic]);

  const toggle = useCallback(async () => {
    if (status !== 'idle') {
      stop();
      return;
    }
    await start();
  }, [start, status, stop]);

  return {
    status,
    level,
    interimText,
    error,
    mode,
    start,
    stop,
    toggle,
    clearError: () => setError(null)
  };
}
