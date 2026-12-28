import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_VOICE_SILENCE_COMMIT_MS,
  type Locale,
  type VoiceBargeInSensitivity,
  type VoiceSttProvider
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { computeRmsLevel, EnergyVadTracker, resolveVadOptionsForConfig } from './vad';
import { convertBlobToWav16k } from './wav-encode';

export type VoiceInputStatus = 'idle' | 'listening' | 'speaking' | 'transcribing';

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

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) return 'audio/webm;codecs=opus';
  if (MediaRecorder.isTypeSupported('audio/webm')) return 'audio/webm';
  if (MediaRecorder.isTypeSupported('audio/mp4')) return 'audio/mp4';
  return '';
}

const IDLE_BUFFER_ROTATE_MS = 18_000;
const MIN_AUDIO_BLOB_BYTES = 450;

export interface UseVoiceInputOptions {
  locale: Locale;
  serverSttConfigured: boolean;
  sttProvider?: VoiceSttProvider;
  /** Keep microphone, AudioContext, and VAD alive continuously across turns until explicit stop(). */
  handsFree?: boolean;
  /** Silence window (ms) after speech before auto-committing utterance. */
  silenceCommitMs?: number;
  /** Barge-in sensitivity profile during TTS playback. */
  bargeInSensitivity?: VoiceBargeInSensitivity;
  isAssistantSpeaking: boolean;
  onBargeIn(): void;
  onTranscript(text: string): void;
}

export interface VoiceInputHandle {
  status: VoiceInputStatus;
  /** True while hands-free call session is active (mic stays open across turns). */
  callActive: boolean;
  /** True when user has spoken in the current turn and can manually click "Send now". */
  hasCapturedSpeech: boolean;
  /** True while user is pausing mid-thought inside the silence window. */
  pausing: boolean;
  /** 0..1 visual progress through the silence commit window. */
  silenceProgress: number;
  level: number;
  interimText: string;
  error: string | null;
  mode: 'server-stt' | 'browser-sr' | 'ime-only';
  start(): Promise<void>;
  /** Flush current captured speech immediately while keeping hands-free call alive. */
  commitNow(): void;
  /** Explicitly end voice call and release microphone + AudioContext + VAD. */
  stop(): void;
  toggle(): Promise<void>;
  clearError(): void;
}

/**
 * Hands-free continuous voice input hook:
 * - Keeps MediaStream, AudioContext, and EnergyVadTracker continuously alive across turns when
 *   `handsFree` is enabled — never tears down the microphone after a turn ends.
 * - Rotates lightweight per-utterance MediaRecorder segments on the same open MediaStream so
 *   sending + TTS playback + Barge-in + next turn happen seamlessly without re-clicking Mic.
 * - Transcodes recordings to 16kHz mono WAV when targeting built-in local SenseVoice STT.
 * - Supports explicit `commitNow()` ("Send now") and clean `stop()` ("Hang up").
 */
export function useVoiceInput(options: UseVoiceInputOptions): VoiceInputHandle {
  const {
    locale,
    serverSttConfigured,
    sttProvider = 'none',
    handsFree = true,
    silenceCommitMs = DEFAULT_VOICE_SILENCE_COMMIT_MS,
    bargeInSensitivity = 'balanced',
    isAssistantSpeaking,
    onBargeIn,
    onTranscript
  } = options;

  const [status, setStatus] = useState<VoiceInputStatus>('idle');
  const [callActive, setCallActive] = useState(false);
  const [hasCapturedSpeech, setHasCapturedSpeech] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [silenceProgress, setSilenceProgress] = useState(0);
  const [level, setLevel] = useState(0);
  const [interimText, setInterimText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const speakingRef = useRef(isAssistantSpeaking);
  speakingRef.current = isAssistantSpeaking;
  const handsFreeRef = useRef(handsFree);
  handsFreeRef.current = handsFree;
  const sttProviderRef = useRef(sttProvider);
  sttProviderRef.current = sttProvider;
  const silenceCommitMsRef = useRef(silenceCommitMs);
  silenceCommitMsRef.current = silenceCommitMs;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const onBargeInRef = useRef(onBargeIn);
  onBargeInRef.current = onBargeIn;
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const callActiveRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number>(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recorderMetaRef = useRef<WeakMap<MediaRecorder, { discard: boolean; hadSpeech: boolean }>>(new WeakMap());
  const recorderStartedAtRef = useRef<number>(0);
  const chunksRef = useRef<Blob[]>([]);
  const speechSeenInSegmentRef = useRef(false);
  const inFlightTranscriptionsRef = useRef(0);
  const sttAbortsRef = useRef<Set<AbortController>>(new Set());

  const recognitionRef = useRef<BrowserSpeechRecognitionLike | null>(null);
  const srCommittedRef = useRef('');
  const srInterimRef = useRef('');
  const srSilenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const srRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const vadRef = useRef<EnergyVadTracker>(
    new EnergyVadTracker(resolveVadOptionsForConfig({ silenceCommitMs, bargeInSensitivity }))
  );

  // Sync live VAD tuning without interrupting an active hands-free session
  useEffect(() => {
    vadRef.current.updateOptions(resolveVadOptionsForConfig({ silenceCommitMs, bargeInSensitivity }));
  }, [silenceCommitMs, bargeInSensitivity]);

  const hasBrowserSr = resolveSpeechRecognitionCtor() !== null;
  const mode: VoiceInputHandle['mode'] = serverSttConfigured
    ? 'server-stt'
    : hasBrowserSr
      ? 'browser-sr'
      : 'ime-only';

  const clearSrTimers = useCallback(() => {
    if (srSilenceTimerRef.current) {
      clearTimeout(srSilenceTimerRef.current);
      srSilenceTimerRef.current = null;
    }
    if (srRestartTimerRef.current) {
      clearTimeout(srRestartTimerRef.current);
      srRestartTimerRef.current = null;
    }
  }, []);

  const teardownMic = useCallback(() => {
    clearSrTimers();
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (recorderRef.current) {
      const rec = recorderRef.current;
      recorderRef.current = null;
      const meta = recorderMetaRef.current.get(rec);
      if (meta) meta.discard = true;
      rec.ondataavailable = null;
      rec.onstop = null;
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch { /* ignore */ }
    }
    chunksRef.current = [];
    speechSeenInSegmentRef.current = false;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.stop();
      } catch { /* ignore */ }
    }
    srCommittedRef.current = '';
    srInterimRef.current = '';
    vadRef.current.reset();
    setLevel(0);
    setHasCapturedSpeech(false);
    setPausing(false);
    setSilenceProgress(0);
  }, [clearSrTimers]);

  const transcribeSegmentBlob = useCallback((blob: Blob, rawMime: string) => {
    if (blob.size < MIN_AUDIO_BLOB_BYTES) return;
    inFlightTranscriptionsRef.current += 1;
    setStatus('transcribing');

    const abort = new AbortController();
    sttAbortsRef.current.add(abort);

    void (async () => {
      try {
        const prepared = sttProviderRef.current === 'local'
          ? await convertBlobToWav16k(blob, audioCtxRef.current)
          : { blob, mimeType: rawMime };
        if (abort.signal.aborted) return;
        const audioBase64 = await blobToBase64(prepared.blob);
        if (abort.signal.aborted) return;
        const res = await api.transcribeVoiceStt({
          audioBase64,
          mimeType: prepared.mimeType,
          language: localeRef.current === 'en-US' ? 'en' : 'zh'
        }, abort.signal);
        const text = res.text?.trim();
        if (text && !abort.signal.aborted) {
          onTranscriptRef.current(text);
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        sttAbortsRef.current.delete(abort);
        inFlightTranscriptionsRef.current = Math.max(0, inFlightTranscriptionsRef.current - 1);
        if (callActiveRef.current && handsFreeRef.current) {
          if (inFlightTranscriptionsRef.current === 0) {
            setStatus(speechSeenInSegmentRef.current ? 'speaking' : 'listening');
          }
        } else if (!callActiveRef.current && inFlightTranscriptionsRef.current === 0) {
          setStatus('idle');
        }
      }
    })();
  }, []);

  /**
   * Starts (or cleanly rotates) a lightweight MediaRecorder segment on the ALREADY-OPEN MediaStream.
   * Never closes the mic, AudioContext, or VAD loop!
   */
  const startRecorderSegment = useCallback((stream: MediaStream) => {
    if (!callActiveRef.current) return;
    const mimeType = pickRecorderMimeType();
    const segmentChunks: Blob[] = [];
    chunksRef.current = segmentChunks;
    speechSeenInSegmentRef.current = false;
    setHasCapturedSpeech(false);
    setPausing(false);
    setSilenceProgress(0);

    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    const segmentMeta = { discard: false, hadSpeech: false };
    recorderMetaRef.current.set(recorder, segmentMeta);
    recorderRef.current = recorder;
    recorderStartedAtRef.current = performance.now();

    recorder.ondataavailable = event => {
      if (event.data && event.data.size > 0) segmentChunks.push(event.data);
    };

    recorder.onstop = () => {
      const shouldDiscard = segmentMeta.discard;
      const hadSpeech = segmentMeta.hadSpeech || speechSeenInSegmentRef.current;
      const actualMime = recorder.mimeType || mimeType || 'audio/webm';
      const blobs = segmentChunks.splice(0);
      if (recorderRef.current === recorder) {
        recorderRef.current = null;
      }

      // Immediately spin up next segment on the SAME live stream when hands-free call is active!
      const keepGoing = callActiveRef.current && handsFreeRef.current;
      if (keepGoing && streamRef.current) {
        startRecorderSegment(streamRef.current);
      } else if (!keepGoing) {
        callActiveRef.current = false;
        setCallActive(false);
        teardownMic();
      }

      if (!shouldDiscard && hadSpeech && blobs.length > 0) {
        const merged = new Blob(blobs, { type: actualMime });
        transcribeSegmentBlob(merged, actualMime);
      } else if (!keepGoing && inFlightTranscriptionsRef.current === 0) {
        setStatus('idle');
      }
    };

    recorder.start(200);
  }, [teardownMic, transcribeSegmentBlob]);

  const flushRecorderSegment = useCallback((discard = false) => {
    const rec = recorderRef.current;
    if (!rec || rec.state !== 'recording') return;
    const meta = recorderMetaRef.current.get(rec);
    if (meta) {
      meta.discard = discard;
      if (!discard) meta.hadSpeech = true;
    }
    if (!discard) {
      speechSeenInSegmentRef.current = true;
    }
    try {
      rec.stop();
    } catch { /* ignore */ }
  }, []);

  const flushBrowserSrUtterance = useCallback(() => {
    clearSrTimers();
    const combined = `${srCommittedRef.current}${srInterimRef.current}`.trim();
    srCommittedRef.current = '';
    srInterimRef.current = '';
    setInterimText('');
    setHasCapturedSpeech(false);
    setPausing(false);
    setSilenceProgress(0);
    if (combined) {
      onTranscriptRef.current(combined);
    }
    if (!handsFreeRef.current) {
      callActiveRef.current = false;
      setCallActive(false);
      teardownMic();
      setStatus('idle');
    } else if (callActiveRef.current) {
      setStatus('listening');
    }
  }, [clearSrTimers, teardownMic]);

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
    let lastUiUpdateTs = 0;

    const tick = (now: number) => {
      if (!callActiveRef.current) return;
      const dt = Math.min(250, Math.max(0, now - lastTs));
      lastTs = now;
      analyser.getFloatTimeDomainData(timeData);
      const rms = computeRmsLevel(timeData);
      const res = vadRef.current.step(rms, dt, speakingRef.current);

      if (res.bargeInTriggered) {
        onBargeInRef.current();
      }
      if (res.speaking && !speechSeenInSegmentRef.current) {
        speechSeenInSegmentRef.current = true;
        setHasCapturedSpeech(true);
        if (inFlightTranscriptionsRef.current === 0) {
          setStatus('speaking');
        }
      }

      // Throttle visual meter & pause progress updates (~20fps) to keep React renders light
      if (now - lastUiUpdateTs >= 50) {
        lastUiUpdateTs = now;
        setLevel(Math.min(1, rms * 9));
        setPausing(res.pausing);
        setSilenceProgress(res.silenceProgress);
      }

      if (res.utteranceEnded && onUtteranceEnd) {
        onUtteranceEnd();
      } else if (
        onUtteranceEnd
        && !res.speaking
        && !speechSeenInSegmentRef.current
        && recorderRef.current?.state === 'recording'
        && now - recorderStartedAtRef.current >= IDLE_BUFFER_ROTATE_MS
      ) {
        // Silently recycle idle silent buffer so long hands-free sessions never bloat memory
        flushRecorderSegment(true);
      }

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [flushRecorderSegment]);

  const stop = useCallback(() => {
    callActiveRef.current = false;
    setCallActive(false);
    for (const abort of sttAbortsRef.current) {
      abort.abort();
    }
    sttAbortsRef.current.clear();
    inFlightTranscriptionsRef.current = 0;
    teardownMic();
    setInterimText('');
    setStatus('idle');
  }, [teardownMic]);

  const commitNow = useCallback(() => {
    if (!callActiveRef.current) return;
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      vadRef.current.commitPendingUtterance();
      flushRecorderSegment(false);
      return;
    }
    if (recognitionRef.current) {
      vadRef.current.commitPendingUtterance();
      flushBrowserSrUtterance();
    }
  }, [flushBrowserSrUtterance, flushRecorderSegment]);

  useEffect(() => () => {
    callActiveRef.current = false;
    for (const abort of sttAbortsRef.current) {
      abort.abort();
    }
    sttAbortsRef.current.clear();
    teardownMic();
  }, [teardownMic]);

  const startBrowserSrSession = useCallback((SrCtor: BrowserSpeechRecognitionCtor) => {
    if (!callActiveRef.current) return;
    const recognition = new SrCtor();
    recognition.lang = localeRef.current === 'en-US' ? 'en-US' : 'zh-CN';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognitionRef.current = recognition;

    const armSilenceCommit = () => {
      if (srSilenceTimerRef.current) clearTimeout(srSilenceTimerRef.current);
      srSilenceTimerRef.current = setTimeout(() => {
        flushBrowserSrUtterance();
      }, silenceCommitMsRef.current);
    };

    recognition.onresult = event => {
      if (!callActiveRef.current) return;
      if (speakingRef.current) onBargeInRef.current();
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const item = event.results[i];
        const text = item?.[0]?.transcript ?? '';
        if (item?.isFinal) srCommittedRef.current += text;
        else interim += text;
      }
      srInterimRef.current = interim;
      const combined = `${srCommittedRef.current}${srInterimRef.current}`.trim();
      setInterimText(combined);
      if (combined) {
        setHasCapturedSpeech(true);
        setStatus('speaking');
        armSilenceCommit();
      }
    };

    recognition.onerror = event => {
      if (!callActiveRef.current) return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setError(localeRef.current === 'en-US'
          ? 'Microphone permission was denied. Please allow microphone access in your browser.'
          : '麦克风权限被拒绝，请在浏览器地址栏允许访问麦克风。');
        stop();
        return;
      }
      if (event.error && event.error !== 'no-speech' && event.error !== 'aborted') {
        setError(localeRef.current === 'en-US' ? `Speech recognition error: ${event.error}` : `浏览器语音识别失败：${event.error}`);
      }
    };

    recognition.onend = () => {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }
      if (srCommittedRef.current.trim() || srInterimRef.current.trim()) {
        flushBrowserSrUtterance();
      }
      if (callActiveRef.current && handsFreeRef.current) {
        // Keep hands-free listening alive across browser SpeechRecognition session timeouts
        srRestartTimerRef.current = setTimeout(() => {
          if (!callActiveRef.current) return;
          try {
            startBrowserSrSession(SrCtor);
          } catch { /* ignore restart error */ }
        }, 160);
      } else if (!callActiveRef.current) {
        teardownMic();
        setStatus('idle');
      }
    };

    recognition.start();
  }, [flushBrowserSrUtterance, stop, teardownMic]);

  const start = useCallback(async () => {
    if (callActiveRef.current) return;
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
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        streamRef.current = stream;
        callActiveRef.current = true;
        setCallActive(true);
        setStatus('listening');
        startRecorderSegment(stream);
        startVadMonitor(stream, () => {
          flushRecorderSegment(false);
        });
      } catch (err) {
        callActiveRef.current = false;
        setCallActive(false);
        teardownMic();
        setStatus('idle');
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const SrCtor = resolveSpeechRecognitionCtor();
    if (!SrCtor) {
      setError(locale === 'en-US'
        ? 'Local or cloud STT is not ready yet and browser SpeechRecognition is unavailable. Download Built-in Local STT in Voice Settings or use your system voice IME.'
        : '语音识别尚未就绪且当前浏览器不支持原生识别；可在语音设置一键下载内置识别模型，或直接使用系统语音输入法。');
      return;
    }

    try {
      callActiveRef.current = true;
      setCallActive(true);
      setStatus('listening');
      startBrowserSrSession(SrCtor);

      if (navigator.mediaDevices?.getUserMedia) {
        navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        })
          .then(stream => {
            if (!callActiveRef.current) {
              for (const t of stream.getTracks()) t.stop();
              return;
            }
            streamRef.current = stream;
            startVadMonitor(stream);
          })
          .catch(() => undefined);
      }
    } catch (err) {
      callActiveRef.current = false;
      setCallActive(false);
      teardownMic();
      setStatus('idle');
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [flushRecorderSegment, locale, serverSttConfigured, startBrowserSrSession, startRecorderSegment, startVadMonitor, teardownMic]);

  const toggle = useCallback(async () => {
    if (callActiveRef.current || status !== 'idle') {
      stop();
      return;
    }
    await start();
  }, [start, status, stop]);

  return {
    status,
    callActive,
    hasCapturedSpeech,
    pausing,
    silenceProgress,
    level,
    interimText,
    error,
    mode,
    start,
    commitNow,
    stop,
    toggle,
    clearError: () => setError(null)
  };
}
