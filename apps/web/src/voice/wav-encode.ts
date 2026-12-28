/**
 * Browser-side audio Blob -> 16kHz mono PCM16 WAV helper so built-in local SenseVoice STT
 * works zero-dependency across Chrome/Safari/Edge/Firefox without requiring ffmpeg on the server.
 */

export function encodeMonoPcm16WavBytes(samples: Float32Array, sampleRate = 16000): Uint8Array {
  const safeRate = Math.max(8000, Math.min(96000, Math.round(sampleRate)));
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

function resampleLinear(input: Float32Array, fromRate: number, targetRate: number): Float32Array {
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

function mixDownToMono(audioBuffer: AudioBuffer): Float32Array {
  const channels = audioBuffer.numberOfChannels;
  const len = audioBuffer.length;
  if (channels <= 1) {
    return audioBuffer.getChannelData(0).slice();
  }
  const out = new Float32Array(len);
  for (let ch = 0; ch < channels; ch += 1) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < len; i += 1) {
      out[i] = (out[i] ?? 0) + (data[i] ?? 0) / channels;
    }
  }
  return out;
}

/**
 * Transcodes a recorded browser audio Blob (WebM/Opus, MP4/AAC, Ogg) into a 16kHz mono PCM16 WAV Blob.
 * Falls back gracefully to the original Blob if Web Audio decoding is unavailable.
 */
export async function convertBlobToWav16k(
  blob: Blob,
  existingAudioCtx?: AudioContext | null
): Promise<{ blob: Blob; mimeType: string }> {
  if (blob.type.includes('wav')) {
    return { blob, mimeType: 'audio/wav' };
  }
  if (typeof window === 'undefined') {
    return { blob, mimeType: blob.type || 'audio/webm' };
  }
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx && !existingAudioCtx) {
    return { blob, mimeType: blob.type || 'audio/webm' };
  }

  let transientCtx: AudioContext | null = null;
  try {
    const ctx = existingAudioCtx && existingAudioCtx.state !== 'closed'
      ? existingAudioCtx
      : (transientCtx = new AudioCtx!());
    const arrayBuffer = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const mono = mixDownToMono(decoded);
    const samples16k = resampleLinear(mono, decoded.sampleRate, 16000);
    const wavBytes = encodeMonoPcm16WavBytes(samples16k, 16000);
    const wavBuffer = wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength) as ArrayBuffer;
    return {
      blob: new Blob([wavBuffer], { type: 'audio/wav' }),
      mimeType: 'audio/wav'
    };
  } catch {
    return { blob, mimeType: blob.type || 'audio/webm' };
  } finally {
    if (transientCtx) {
      void transientCtx.close().catch(() => undefined);
    }
  }
}
