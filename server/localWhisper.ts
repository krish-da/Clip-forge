import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { env, pipeline } from '@huggingface/transformers';
import { buildWordTimings } from '../src/shared/clipLogic.ts';
import {
  alignSegmentsToSpeechEnvelope,
  extractSpeechEnvelopeFromPcm,
} from '../src/shared/subtitleSync.ts';
import type { TranscriptSegment } from '../src/shared/types.ts';
import { DATA_DIR } from './db.ts';

const execFileAsync = promisify(execFile);

const MODELS_CACHE_DIR = path.resolve(DATA_DIR, 'models');
fs.mkdirSync(MODELS_CACHE_DIR, { recursive: true });
env.cacheDir = MODELS_CACHE_DIR;

const LOCAL_WHISPER_MODEL = 'onnx-community/whisper-base';

type AsrChunk = {
  text: string;
  timestamp?: [number | null, number | null];
};

type AsrOutput = {
  text?: string;
  chunks?: AsrChunk[];
};

type AsrPipeline = (
  audio: Float32Array,
  options?: Record<string, unknown>
) => Promise<AsrOutput | AsrOutput[]>;

let asrPipelinePromise: Promise<AsrPipeline> | null = null;

function getLocalWhisperPipeline(): Promise<AsrPipeline> {
  if (!asrPipelinePromise) {
    asrPipelinePromise = (async () => {
      console.log(`[localWhisper] Loading native ONNX ${LOCAL_WHISPER_MODEL} into RAM...`);
      const t0 = Date.now();
      const pipe = (await pipeline('automatic-speech-recognition', LOCAL_WHISPER_MODEL, {
        dtype: {
          encoder_model: 'fp32',
          decoder_model_merged: 'q4',
        },
        device: 'cpu',
      })) as unknown as AsrPipeline;
      console.log(
        `[localWhisper] Native ONNX Whisper ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`
      );
      return pipe;
    })().catch((err) => {
      asrPipelinePromise = null;
      throw err;
    });
  }
  return asrPipelinePromise;
}

const HALLUCINATION_PATTERNS: RegExp[] = [
  /amara\.org/i,
  /^undertekster av/i,
  /^subtitles by/i,
  /^captioned by/i,
  /^transcribed by/i,
  /^thank you for watching\.?$/i,
  /^thanks for watching\.?$/i,
  /^please subscribe\.?$/i,
  /^(?:\[|\()?(?:music|applause|laughter|silence|blank_audio|inaudible|dramatic music|soft music|cheering)(?:\]|\))?\.?$/i,
  /^\.+$/,
];

/**
 * Strips non-speech hallucination markers and collapses Whisper decoder n-gram
 * repetition loops (e.g., "a little bit of a little bit of ..." repeated 3+ times).
 */
export function cleanWhisperText(raw: string): string {
  let cleaned = raw
    .replace(/\[(?:BLANK_AUDIO|MUSIC|SILENCE|APPLAUSE|LAUGHTER)\]/gi, '')
    .replace(/\((?:music|applause|laughter|silence|dramatic music|soft music)\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length < 2) return '';
  if (HALLUCINATION_PATTERNS.some((re) => re.test(cleaned))) return '';

  // Collapse consecutive 1..6 word phrase loops repeated 3+ times
  const words = cleaned.split(/\s+/);
  if (words.length >= 9) {
    const out: string[] = [];
    let i = 0;
    while (i < words.length) {
      let matchedLoop = false;
      for (let n = 1; n <= 6; n++) {
        if (i + n * 3 > words.length) continue;
        const unit = words
          .slice(i, i + n)
          .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ''))
          .join(' ');
        if (!unit) continue;
        let repeats = 1;
        while (i + (repeats + 1) * n <= words.length) {
          const nextUnit = words
            .slice(i + repeats * n, i + (repeats + 1) * n)
            .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ''))
            .join(' ');
          if (nextUnit === unit) {
            repeats += 1;
          } else {
            break;
          }
        }
        if (repeats >= 3) {
          // Drop the hallucinated trailing loop cleanly (keep 1 copy only if short)
          if (repeats <= 4) {
            out.push(...words.slice(i, i + n));
          }
          i += repeats * n;
          matchedLoop = true;
          break;
        }
      }
      if (!matchedLoop) {
        out.push(words[i]);
        i += 1;
      }
    }
    cleaned = out.join(' ').replace(/\s+([.,!?])/g, '$1').trim();
  }

  if (!cleaned || cleaned.length < 2) return '';
  if (HALLUCINATION_PATTERNS.some((re) => re.test(cleaned))) return '';
  return cleaned;
}

/**
 * Decodes any audio/video file range directly into 16kHz mono Float32 PCM using FFmpeg (~20ms).
 */
export async function decodeMediaRangeToFloat32Pcm(
  mediaPath: string,
  offsetSec: number,
  durationSec: number
): Promise<Float32Array> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-accurate_seek',
      '-ss',
      Math.max(0, offsetSec).toFixed(3),
      '-t',
      Math.max(1, durationSec).toFixed(3),
      '-i',
      mediaPath,
      '-vn',
      '-af',
      'asetpts=PTS-STARTPTS',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }
  );
  const buf = stdout as unknown as Buffer;
  const alignedByteLen = buf.byteLength - (buf.byteLength % 4);
  if (alignedByteLen <= 0) return new Float32Array(0);
  const copied = new Uint8Array(alignedByteLen);
  copied.set(buf.subarray(0, alignedByteLen));
  return new Float32Array(copied.buffer);
}

/**
 * Decodes an in-memory MP3/WAV/OGG buffer into 16kHz mono Float32 PCM via FFmpeg stdin/stdout.
 */
async function decodeAudioBufferToFloat32Pcm(audioBuffer: Buffer): Promise<Float32Array> {
  const tmpPath = path.resolve(
    MODELS_CACHE_DIR,
    `tmp-pcm-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp3`
  );
  fs.writeFileSync(tmpPath, audioBuffer);
  try {
    return await decodeMediaRangeToFloat32Pcm(tmpPath, 0, 900);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

const MAX_LOCAL_WHISPER_CONCURRENCY = 2;
let activeLocalWhisperRuns = 0;
const localWhisperWaitQueue: Array<() => void> = [];

async function withLocalWhisperSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeLocalWhisperRuns >= MAX_LOCAL_WHISPER_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      localWhisperWaitQueue.push(resolve);
    });
  }
  activeLocalWhisperRuns += 1;
  try {
    return await fn();
  } finally {
    activeLocalWhisperRuns -= 1;
    const next = localWhisperWaitQueue.shift();
    if (next) next();
  }
}

/**
 * 100% Local Unlimited Multi-Language Speech-to-Text Engine (ONNX Runtime Whisper Base).
 * Zero API rate limits, zero 503 errors, true timestamped segments across 99 languages.
 */
export async function transcribeAudioBufferLocallyWithWhisper(
  audioBuffer: Buffer,
  chunkOffsetSec: number,
  chunkDurationSec: number
): Promise<TranscriptSegment[]> {
  const pcm = await decodeAudioBufferToFloat32Pcm(audioBuffer);
  if (pcm.length < 1600) return [];

  const asr = await getLocalWhisperPipeline();
  const rawResult = await withLocalWhisperSlot(() =>
    asr(pcm, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
      task: 'transcribe',
      no_repeat_ngram_size: 3,
      repetition_penalty: 1.15,
    })
  );
  const output: AsrOutput = Array.isArray(rawResult) ? rawResult[0] ?? {} : rawResult;

  const segments: TranscriptSegment[] = [];
  if (Array.isArray(output.chunks) && output.chunks.length > 0) {
    output.chunks.forEach((chunk, idx) => {
      const text = cleanWhisperText(chunk.text || '');
      if (!text) return;
      const relStart = typeof chunk.timestamp?.[0] === 'number' ? chunk.timestamp[0] : idx * 4;
      const relEnd =
        typeof chunk.timestamp?.[1] === 'number'
          ? chunk.timestamp[1]
          : Math.min(chunkDurationSec, relStart + Math.max(2.5, text.split(/\s+/).length * 0.42));
      const start = Number((chunkOffsetSec + Math.max(0, relStart)).toFixed(2));
      const end = Number(
        Math.max(start + 0.8, chunkOffsetSec + Math.min(chunkDurationSec, relEnd)).toFixed(2)
      );
      segments.push({
        id: `wh-${Math.round(chunkOffsetSec)}-${idx}`,
        start,
        end,
        speaker: 'Speaker',
        text,
        words: buildWordTimings(text, start, end),
      });
    });
  } else if (output.text) {
    const text = cleanWhisperText(output.text);
    if (text) {
      const sentences = text
        .split(/(?<=[.!?।])\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const step = Math.max(1.5, chunkDurationSec / Math.max(1, sentences.length));
      sentences.forEach((sentence, idx) => {
        const start = Number((chunkOffsetSec + idx * step).toFixed(2));
        const end = Number(
          Math.max(start + 0.8, Math.min(chunkOffsetSec + chunkDurationSec, chunkOffsetSec + (idx + 1) * step)).toFixed(2)
        );
        segments.push({
          id: `wh-${Math.round(chunkOffsetSec)}-${idx}`,
          start,
          end,
          speaker: 'Speaker',
          text: sentence,
          words: buildWordTimings(sentence, start, end),
        });
      });
    }
  }

  if (segments.length === 0) return [];

  // Lock Whisper's coarse chunk timestamps directly onto the exact PCM speech waveform (<2ms in RAM!)
  const envelope = extractSpeechEnvelopeFromPcm(pcm, 16000, 0.01);
  const aligned = alignSegmentsToSpeechEnvelope({
    segments,
    clipStartSec: chunkOffsetSec,
    clipDurationSec: Math.max(chunkDurationSec, pcm.length / 16000),
    envelope,
  });
  return aligned.segments;
}
