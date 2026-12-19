import fs from 'node:fs';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  buildWordTimings,
  sliceTranscriptForRange,
} from '../src/shared/clipLogic.ts';
import {
  assembleEditDecisionList,
  clipsOverlapOrRepeat,
  computeClipStrengthScore,
  normalizeClipCategory,
  selectEmphasisWords,
  strengthScoreToLegacyBreakdown,
  type ClipTimeRange,
} from '../src/shared/editorialEngine.ts';
import {
  detectSemanticShiftsLocally,
  type RawSemanticShiftEvent,
} from '../src/shared/sceneDetection.ts';
import {
  containsNonLatinScript,
  transliterateToEnglishPronunciation,
} from '../src/shared/transliteration.ts';
import { sanitizeSubtitleText } from '../src/shared/subtitleCleanup.ts';
import type { VisualFramingAnalysis } from '../src/shared/visualFraming.ts';
import {
  parseCampaignInstructionsLocally,
  selectBestCampaignOnScreenLine,
} from '../src/shared/campaignCompliance.ts';
import {
  buildCinematicCoverDesignSpec,
  trimHeadlineToWholeWords,
} from '../src/shared/cinematicCover.ts';
import {
  buildDualPlatformAlgorithmPromptBlock,
  buildShortsAlgorithmAndTier1PromptBlock,
  resolveShortsDurationWindow,
} from '../src/shared/shortsAlgorithm.ts';
import { buildSeoPackForClip } from '../src/shared/seoPack.ts';
import { buildSmartHookConfig, scoreHookStrength, selectHookAccentWord } from '../src/shared/hookSystem.ts';
import type {
  BRollLibraryAsset,
  CampaignBriefSpec,
  Clip,
  ClipCategory,
  ClipStrengthScore,
  EditDecisionList,
  EditingPolicy,
  EditorWebResearchFocus,
  EditorWebResearchResult,
  EngagementTriggers,
  HookArchetype,
  HookDesignConfig,
  MultimodalSignals,
  MusicMood,
  Project,
  ReelSeoPack,
  SceneDetectionSensitivity,
  TranscriptSegment,
  TranslatedCaptionSegment,
  ViralityBreakdown,
  WebCitationSource,
  ZoomMomentType,
} from '../src/shared/types.ts';
import {
  GeminiKeyPool,
  isRateLimitOrKeyQuotaError,
  parseGeminiApiKeysFromEnv,
  type GeminiKeyEntry,
} from '../src/shared/geminiKeyPool.ts';
import { isSafeExternalHttpUrl } from '../src/shared/urlSecurity.ts';
import { MEDIA_DIR } from './db.ts';
import { transcribeAudioWithHuggingFaceWhisper } from './huggingface.ts';
import { transcribeAudioBufferLocallyWithWhisper } from './localWhisper.ts';
import { resolveSafeMediaPath } from './media.ts';

const geminiKeyPool = new GeminiKeyPool();

interface PooledGeminiClient {
  entry: GeminiKeyEntry;
  client: GoogleGenAI;
}

function getOrderedGeminiClients(apiVersion?: 'v1beta'): PooledGeminiClient[] {
  const entries = parseGeminiApiKeysFromEnv(process.env);
  if (entries.length === 0) return [];
  const ordered = geminiKeyPool.getOrderedKeys(entries);
  return ordered.map((entry) => ({
    entry,
    client: new GoogleGenAI({
      apiKey: entry.key,
      ...(apiVersion ? { apiVersion } : {}),
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    }),
  }));
}

function getGeminiClient(): GoogleGenAI | null {
  return getOrderedGeminiClients()[0]?.client ?? null;
}

export function isGeminiConfigured(): boolean {
  return parseGeminiApiKeysFromEnv(process.env).length > 0;
}

export function getGeminiKeyPoolSize(): number {
  return parseGeminiApiKeysFromEnv(process.env).length;
}

interface GeminiAudioWord {
  word?: string;
  startSec?: number;
  endSec?: number;
}

interface GeminiAudioSegment {
  startSec?: number;
  endSec?: number;
  speaker?: string;
  text?: string;
  words?: GeminiAudioWord[];
}

export async function transcribeAudioChunkWithGemini(
  audioBuffer: Buffer,
  mimeType: string,
  chunkOffsetSec: number,
  chunkDurationSec: number
): Promise<TranscriptSegment[]> {
  const clients = getOrderedGeminiClients();
  const base64Audio = audioBuffer.toString('base64');
  // gemini-3.5-flash-lite responds in ~2s with structured JSON audio timestamps;
  // gemini-4-hydrogen is secondary failover (removed 404 gemini-3.5-transcribe).
  const transcribeModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'] as const;

  let rawResponseText = '';
  let lastErr: unknown = null;
  const now = Date.now();
  const availableAudioModels = transcribeModels.filter(
    (m) => (modelCooldownUntil.get(`audio:${m}`) ?? 0) <= now
  );

  const safeChunkDur = Math.max(1, Number(chunkDurationSec.toFixed(2)));

  if (clients.length > 0 && availableAudioModels.length > 0) {
    outerAudio: for (const { entry, client } of clients) {
      for (const model of availableAudioModels) {
        try {
          const response = await withTimeout(
            client.models.generateContent({
              model,
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType,
                      data: base64Audio,
                    },
                  },
                  {
                    text:
                      `Transcribe all spoken speech in this ${safeChunkDur}s audio clip with EXACT timestamps relative to 0.00s (start of this clip).\n` +
                      `Rules:\n` +
                      `- Return ONLY valid JSON matching: {"segments":[{"startSec":number,"endSec":number,"speaker":"Speaker","text":"exact spoken words","words":[{"word":"word","startSec":number,"endSec":number}]}]}\n` +
                      `- Every segment must be a short natural spoken phrase (1.0s to 5.5s) matching the EXACT moment the speaker starts and stops talking. NEVER include leading/trailing silence inside startSec..endSec!\n` +
                      `- Include accurate per-word startSec & endSec inside "words" whenever speech is clear.\n` +
                      `- Preserve the spoken language faithfully. Skip music-only or silent regions.\n` +
                      `- If there is no speech (only music, SFX, or silence), return {"segments":[]}.`,
                  },
                ],
              },
              config: {
                responseMimeType: 'application/json',
                ...(!model.startsWith('gemini-4') ? { temperature: 0.1 } : {}),
              },
            }),
            model === 'gemini-3.5-flash-lite' ? 18_000 : 28_000,
            `Transcribe ${model} (${entry.label})`
          );
          rawResponseText = (response.text ?? '').trim();
          modelCooldownUntil.delete(`audio:${model}`);
          geminiKeyPool.markKeyHealthy(entry.id);
          lastErr = null;
          break outerAudio;
        } catch (err) {
          lastErr = err;
          if (isRateLimitOrKeyQuotaError(err)) {
            geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
            console.log(
              `[gemini] Audio ${entry.label} hit rate limit (${summarizeUpstreamError(err)}), switching API key...`
            );
            break;
          }
          modelCooldownUntil.set(`audio:${model}`, Date.now() + 90_000);
          console.log(
            `[gemini] Audio model ${model} busy (${summarizeUpstreamError(err)}), trying next engine...`
          );
          if (!isQuotaOrTransientError(err)) {
            break outerAudio;
          }
        }
      }
    }
  } else {
    lastErr = new Error(
      clients.length > 0 ? 'Gemini audio models on 503 cooldown' : 'GEMINI_API_KEY not configured'
    );
  }

  // Permanent unlimited local failover: native C++ ONNX Runtime Whisper Base (99 languages,
  // true segment timestamps, zero API limits, zero 503s, works for unlimited hours!).
  if (lastErr) {
    try {
      console.log(
        `[transcribe] Routing chunk ${chunkOffsetSec}s to native local ONNX Whisper engine...`
      );
      const localSegs = await transcribeAudioBufferLocallyWithWhisper(
        audioBuffer,
        chunkOffsetSec,
        chunkDurationSec
      );
      if (localSegs.length > 0) {
        return localSegs;
      }
      // If chunk was pure silence/music, return empty cleanly without failing
      return [];
    } catch (localErr) {
      console.log(
        `[transcribe] Local ONNX Whisper fallback -> HF Space (${summarizeUpstreamError(localErr)})`
      );
      try {
        rawResponseText = await transcribeAudioWithHuggingFaceWhisper(audioBuffer, mimeType);
        lastErr = null;
      } catch (whisperErr) {
        const gemMsg = summarizeUpstreamError(lastErr);
        const whMsg = summarizeUpstreamError(whisperErr);
        throw new Error(
          `Speech transcription temporarily busy (${gemMsg} | ${whMsg}). Please retry in a moment.`
        );
      }
    }
  }

  if (!rawResponseText) return [];

  // 1. Parse structured JSON timestamped segments + per-word timings from Gemini
  const cleanedJson = rawResponseText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (cleanedJson.startsWith('{') || cleanedJson.startsWith('[')) {
    try {
      const parsed = parseLooseJson<
        { segments?: GeminiAudioSegment[] } | GeminiAudioSegment[]
      >(cleanedJson, []);
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.segments)
          ? parsed.segments
          : [];
      const structured: TranscriptSegment[] = [];
      let prevEnd = chunkOffsetSec;

      for (let idx = 0; idx < rawList.length; idx++) {
        const item = rawList[idx];
        const text = sanitizeSubtitleText(String(item.text || ''));
        if (!text) continue;
        const rawStart = Number(item.startSec);
        const rawEnd = Number(item.endSec);
        if (!Number.isFinite(rawStart) || rawStart < -0.5 || rawStart > safeChunkDur + 1) continue;

        const relStart = Math.max(0, Math.min(safeChunkDur - 0.1, rawStart));
        const defaultDur = Math.max(0.45, text.split(/\s+/).length * 0.34);
        const relEnd =
          Number.isFinite(rawEnd) && rawEnd > relStart + 0.08
            ? Math.min(safeChunkDur, rawEnd)
            : Math.min(safeChunkDur, relStart + defaultDur);

        const start = Number(Math.max(prevEnd - 0.05, chunkOffsetSec + relStart).toFixed(3));
        const end = Number(Math.max(start + 0.25, chunkOffsetSec + relEnd).toFixed(3));
        prevEnd = end;

        // Validate & keep real per-word timestamps if Gemini returned monotonic words inside this segment
        const textTokens = text.split(/\s+/).filter(Boolean);
        let validatedWords = buildWordTimings(text, start, end);
        if (Array.isArray(item.words) && item.words.length >= Math.max(1, Math.floor(textTokens.length * 0.7))) {
          const parsedWords = item.words
            .map((w) => {
              const wt = sanitizeSubtitleText(String(w.word || ''));
              const ws = Number(w.startSec);
              const we = Number(w.endSec);
              if (!wt || !Number.isFinite(ws)) return null;
              const absS = Number(
                Math.max(start, Math.min(end - 0.04, chunkOffsetSec + Math.max(0, ws))).toFixed(3)
              );
              const absE = Number(
                Math.max(
                  absS + 0.04,
                  Math.min(end, Number.isFinite(we) ? chunkOffsetSec + we : absS + 0.28)
                ).toFixed(3)
              );
              return { word: wt, start: absS, end: absE };
            })
            .filter((w): w is { word: string; start: number; end: number } => w !== null);

          if (parsedWords.length === textTokens.length) {
            // Ensure strictly monotonic word boundaries
            let monotonicValid = true;
            for (let k = 1; k < parsedWords.length; k++) {
              if (parsedWords[k].start < parsedWords[k - 1].start - 0.15) {
                monotonicValid = false;
                break;
              }
              if (parsedWords[k].start < parsedWords[k - 1].end) {
                parsedWords[k - 1].end = Number(
                  Math.max(parsedWords[k - 1].start + 0.04, parsedWords[k].start).toFixed(3)
                );
                parsedWords[k].start = parsedWords[k - 1].end;
                parsedWords[k].end = Number(
                  Math.max(parsedWords[k].start + 0.04, parsedWords[k].end).toFixed(3)
                );
              }
            }
            if (monotonicValid) {
              validatedWords = parsedWords;
            }
          }
        }

        const speaker = sanitizeSubtitleText(String(item.speaker || 'Speaker')).slice(0, 24) || 'Speaker';
        structured.push({
          id: `tr-${Math.round(chunkOffsetSec)}-${idx}`,
          start: validatedWords[0]?.start ?? start,
          end: validatedWords[validatedWords.length - 1]?.end ?? end,
          speaker,
          text,
          words: validatedWords,
        });
      }

      return structured;
    } catch {
      // Fall through to plain-text sentence parser only if response was non-JSON (e.g. HF Space fallback)
    }
  }

  // 2. Fallback plain-text parser (used only by HF Space fallback when JSON wasn't returned)
  const sentences = rawResponseText
    .split(/(?<=[.!?।])\s+|\n+/)
    .map((s) => sanitizeSubtitleText(s))
    .filter(Boolean);

  if (sentences.length === 0) return [];
  // Weight sentence duration by word count rather than equal division!
  const counts = sentences.map((s) => Math.max(1, s.split(/\s+/).filter(Boolean).length));
  const totalWords = counts.reduce((a, b) => a + b, 0) || sentences.length;
  let cursor = chunkOffsetSec;

  return sentences.map((sentence, idx) => {
    const speakerMatch = sentence.match(/^([A-Za-z][A-Za-z0-9 _-]{1,18}):\s*(.+)$/);
    const speaker = speakerMatch ? speakerMatch[1].trim() : 'Speaker';
    const text = sanitizeSubtitleText(speakerMatch ? speakerMatch[2] : sentence);
    const span = Math.max(0.8, (counts[idx] / totalWords) * safeChunkDur);
    const start = Number(cursor.toFixed(3));
    const end = Number(Math.min(chunkOffsetSec + safeChunkDur, cursor + span).toFixed(3));
    cursor = end;
    const safeEnd = Math.max(start + 0.5, end);
    return {
      id: `tr-${Math.round(chunkOffsetSec)}-${idx}`,
      start,
      end: safeEnd,
      speaker,
      text,
      words: buildWordTimings(text, start, safeEnd),
    };
  });
}

export interface DetectedClipCandidate {
  title: string;
  hookLine: string;
  rationale: string;
  socialCaption: string;
  hashtags: string[];
  startTime: number;
  endTime: number;
  viralityScore: number;
  breakdown: ViralityBreakdown;
  category: ClipCategory;
  strengthScore: ClipStrengthScore;
  narrativeArc?: string;
  endingCta?: string;
  emphasisWords?: string[];
  zoomHints?: Array<{
    offsetSec: number;
    durationSec?: number;
    scale: number;
    momentType: ZoomMomentType;
    reason: string;
  }>;
  bRollConcepts?: Array<{
    concept: string;
    offsetSec: number;
    durationSec?: number;
    reason?: string;
  }>;
  musicMood?: MusicMood;
  bRollHint?: string;
  seoTitle?: string;
  seoDescription?: string;
  seoTags?: string[];
  viralVerdict?: string;
  pinnedComment?: string;
  engagementTriggers?: Partial<EngagementTriggers>;
  generatedBy?: 'gemini-senior-editor' | 'local-editorial-engine';
}

const TEXT_MODEL_CHAIN = [
  { model: 'gemini-4-hydrogen', timeoutMs: 18_000 },
  { model: 'gemini-3.5-flash-lite', timeoutMs: 14_000 },
] as const;

// Smart 90s health cooldown so a temporarily 503-saturated model does not stall subsequent windows
const modelCooldownUntil = new Map<string, number>();

function summarizeUpstreamError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('503') || raw.includes('UNAVAILABLE')) return '503 high demand';
  if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED')) return '429 rate limit';
  if (raw.includes('timed out')) return 'request timeout';
  return raw.replace(/\s+/g, ' ').slice(0, 90);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isQuotaOrTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('quota') ||
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('NOT_FOUND') ||
    msg.includes('404') ||
    msg.includes('timed out') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('fetch failed')
  );
}

async function generateTextWithFallback(
  _primaryAi: GoogleGenAI,
  contents: string,
  config: Record<string, unknown>
): Promise<string> {
  let lastError: unknown;
  const now = Date.now();
  const orderedChain = [...TEXT_MODEL_CHAIN].sort((a, b) => {
    const aCooling = (modelCooldownUntil.get(a.model) ?? 0) > now ? 1 : 0;
    const bCooling = (modelCooldownUntil.get(b.model) ?? 0) > now ? 1 : 0;
    return aCooling - bCooling;
  });

  const pooledClients = getOrderedGeminiClients();
  const clientList: PooledGeminiClient[] =
    pooledClients.length > 0
      ? pooledClients
      : [{ entry: { id: 'key-1', key: '', label: 'key#1 (primary)' }, client: _primaryAi }];

  const maxPasses = clientList.length > 1 ? 2 : 3;
  for (let pass = 0; pass < maxPasses; pass++) {
    const activeClients =
      pass === 0 ? clientList : getOrderedGeminiClients().length > 0 ? getOrderedGeminiClients() : clientList;

    for (const { entry, client } of activeClients) {
      for (const { model, timeoutMs } of orderedChain) {
        try {
          const response = await withTimeout(
            client.models.generateContent({
              model,
              contents,
              config,
            }),
            timeoutMs,
            `Gemini ${model} (${entry.label})`
          );
          modelCooldownUntil.delete(model);
          geminiKeyPool.markKeyHealthy(entry.id);
          return (response.text ?? '').trim();
        } catch (err) {
          lastError = err;
          if (isRateLimitOrKeyQuotaError(err)) {
            geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
            console.log(
              `[gemini] ${entry.label} rate-limited on ${model} (${summarizeUpstreamError(err)}), failing over to next API key...`
            );
            break; // Immediately switch to backup API key!
          }
          if (!isQuotaOrTransientError(err)) {
            throw err;
          }
          modelCooldownUntil.set(model, Date.now() + 90_000);
          console.log(
            `[gemini] ${model} via ${entry.label} (pass ${pass + 1}/${maxPasses}) ${summarizeUpstreamError(err)}, routing to fallback...`
          );
          const jitter = Math.floor(Math.random() * 300);
          await new Promise((r) => setTimeout(r, 650 * (pass + 1) + jitter));
        }
      }
    }
    if (pass + 1 < maxPasses) {
      const jitter = Math.floor(Math.random() * 400);
      await new Promise((r) => setTimeout(r, 1100 * (pass + 1) + jitter));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Gemini API request failed.');
}

function normalizeMusicMood(raw?: string): MusicMood {
  if (
    raw === 'none' ||
    raw === 'ambient-focus' ||
    raw === 'cinematic-pulse' ||
    raw === 'upbeat-tech' ||
    raw === 'dramatic-tension'
  ) {
    return raw;
  }
  return 'ambient-focus';
}

function classifyLocalCategory(text: string): ClipCategory {
  const lower = text.toLowerCase();
  if (/\?/.test(text)) return 'qa-exchange';
  if (/\b(\d+%|million|billion|50|100|secret|fact|actually|surprising)\b/.test(lower)) {
    return 'surprising-fact';
  }
  if (/\b(mistake|wrong|truth|unpopular|nobody|stop|never)\b/.test(lower)) {
    return 'controversial-opinion';
  }
  if (/\b(how to|step|framework|learn|lesson|tip|strategy|manage)\b/.test(lower)) {
    return 'educational-insight';
  }
  if (/\b(funny|laugh|crazy|insane|bhai|haha)\b/.test(lower)) {
    return 'humorous-moment';
  }
  if (/\b(story|remember|happened|day|started|journey)\b/.test(lower)) {
    return 'storytelling';
  }
  if (/\b(feel|heart|love|scared|dream|proud|emotional)\b/.test(lower)) {
    return 'emotional-moment';
  }
  if (/\b(finally|conclusion|bottom line|remember this|takeaway)\b/.test(lower)) {
    return 'strong-conclusion';
  }
  return 'opening-hook';
}

export function detectViralClipsLocally(params: {
  transcript: TranscriptSegment[];
  videoDuration: number;
  videoTitle: string;
  clipPrompt: string;
  targetClipLength: 'auto' | '10-30' | '30-60' | '60-90';
  maxClips: number;
  excludedRanges?: ClipTimeRange[];
}): DetectedClipCandidate[] {
  const {
    transcript,
    videoDuration,
    videoTitle,
    clipPrompt,
    targetClipLength,
    maxClips,
    excludedRanges = [],
  } = params;
  if (transcript.length === 0) return [];

  const minDur =
    targetClipLength === '10-30'
      ? 12
      : targetClipLength === '30-60'
        ? 30
        : targetClipLength === '60-90'
          ? 55
          : 15;
  const idealDur =
    targetClipLength === '10-30'
      ? 22
      : targetClipLength === '30-60'
        ? 42
        : targetClipLength === '60-90'
          ? 70
          : 25;
  const maxDur =
    targetClipLength === '10-30'
      ? 29
      : targetClipLength === '30-60'
        ? 58
        : targetClipLength === '60-90'
          ? 88
          : 35;

  const promptTokens = clipPrompt
    .toLowerCase()
    .split(/[^a-z0-9\p{L}]+/u)
    .filter((w) => w.length >= 3);

  const hookTriggers = [
    'new', 'crazy', 'insane', 'feature', 'secret', 'best', 'first', 'finally', 'real',
    'next', 'level', 'gta', 'game', 'gameplay', 'trailer', 'ai', 'graphics', 'map',
    'car', 'character', 'bhai', 'dekho', 'amazing', 'massive', 'change', 'detail',
    'why', 'how', 'never', 'ever', 'mistake', 'money', 'paisa', 'paise', 'risk',
    'world', 'story', 'khatam', 'maza', 'shocking', 'truth', 'secret', 'hack',
  ];

  const candidates: DetectedClipCandidate[] = [];

  for (let i = 0; i < transcript.length; i++) {
    const startSec = transcript[i].start;
    if (startSec + minDur > videoDuration) break;

    let j = i;
    const texts: string[] = [];
    const romanTexts: string[] = [];
    while (j < transcript.length) {
      const seg = transcript[j];
      const nextDur = seg.end - startSec;
      if (nextDur > maxDur && texts.length > 0) break;
      texts.push(seg.text);
      romanTexts.push(seg.romanizedText || transliterateToEnglishPronunciation(seg.text));
      if (nextDur >= idealDur) {
        j++;
        break;
      }
      j++;
    }

    const endSeg = transcript[Math.max(i, j - 1)];
    const endSec = Math.min(
      videoDuration,
      Math.max(startSec + minDur, Math.min(startSec + maxDur, endSeg.end))
    );
    const span = endSec - startSec;
    if (span < minDur - 2) continue;

    const fullText = texts.join(' ').replace(/\s+/g, ' ').trim();
    const combinedLower = `${fullText} ${romanTexts.join(' ')}`.toLowerCase();
    const wordCount = fullText.split(/\s+/).filter(Boolean).length;
    const wordsPerSec = wordCount / Math.max(1, span);

    let triggerHits = 0;
    for (const kw of hookTriggers) {
      if (combinedLower.includes(kw)) triggerHits++;
    }
    let promptHits = 0;
    for (const pw of promptTokens) {
      if (combinedLower.includes(pw)) promptHits++;
    }
    const hasNumber = /\b\d+\b/.test(fullText) ? 1 : 0;
    const hasQuestionOrExclaim = /[?!]/.test(fullText) ? 1 : 0;
    const endsCleanly = /[.!?।]$/.test(fullText) ? 1 : 0;

    // Score exact 100-point Clip Strength Rubric
    const strengthScore = computeClipStrengthScore({
      hookStrength: Math.min(20, Math.round(12 + triggerHits * 1.1 + hasNumber * 1.5 + promptHits * 1.6)),
      contextClarity: Math.min(15, Math.round(10 + endsCleanly * 2 + (wordCount >= 22 ? 2 : 0))),
      valuePayoff: Math.min(20, Math.round(13 + triggerHits * 0.9 + promptHits * 1.5 + endsCleanly * 1.5)),
      curiosityEmotion: Math.min(10, Math.round(6 + hasQuestionOrExclaim * 2 + Math.min(2, triggerHits * 0.6))),
      visualInterest: Math.min(10, Math.round(7 + (triggerHits >= 2 ? 2 : 1))),
      speechPacing: Math.min(10, Math.round(wordsPerSec >= 1.8 && wordsPerSec <= 3.8 ? 9 : 7)),
      audienceRelevance: Math.min(10, Math.round(7 + Math.min(3, promptHits * 1.5 + triggerHits * 0.4))),
      platformSuitability: span >= minDur && span <= maxDur ? 5 : 4,
    });

    const breakdown = strengthScoreToLegacyBreakdown(strengthScore);
    const category = classifyLocalCategory(combinedLower);

    const displayText = romanTexts.join(' ').replace(/\s+/g, ' ').trim() || fullText;
    const cleanedLead = displayText
      .replace(/^(so\s+that\s+means|so\s+basically|and\s+then|and\s+also|you\s+know|i\s+mean|well|um|uh|like|so|okay|alright)[,\s]+/i, '')
      .trim();
    const firstSentence = cleanedLead.split(/[.!?।]/)[0]?.trim() || cleanedLead;
    const cleanWords = firstSentence
      .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean);
    const trimmedWords = cleanWords.slice(0, 8);
    // Drop trailing dangling prepositions/conjunctions for a punchy headline
    while (
      trimmedWords.length > 4 &&
      /^(the|a|an|and|or|but|to|of|in|on|at|for|with|from|that|this|is|are|was|were|be|going|gonna|at|least)$/i.test(
        trimmedWords[trimmedWords.length - 1]
      )
    ) {
      trimmedWords.pop();
    }
    const rawSnippet = trimmedWords.join(' ');
    const titleSnippet = rawSnippet
      ? rawSnippet.charAt(0).toUpperCase() + rawSnippet.slice(1)
      : '';
    const title =
      titleSnippet.length >= 10
        ? titleSnippet
        : `${videoTitle.slice(0, 48)} (${Math.round(startSec)}s)`;
    const hookLine = cleanWords.slice(0, 12).join(' ') || title;
    const emphasisWords = selectEmphasisWords(displayText);

    candidates.push({
      title: title.slice(0, 90),
      hookLine: hookLine.slice(0, 140),
      rationale: strengthScore.explanation,
      socialCaption: `${title} — highlight from ${videoTitle.slice(0, 50)}.`,
      hashtags: ['#Shorts', '#Reels', '#ViralClips', '#Highlight'],
      startTime: Number(startSec.toFixed(2)),
      endTime: Number(endSec.toFixed(2)),
      viralityScore: strengthScore.total,
      breakdown,
      category,
      strengthScore,
      narrativeArc: `Hook ("${hookLine.slice(0, 55)}") → Detailed context → Clear payoff.`,
      endingCta: 'Follow for more highlights like this.',
      emphasisWords,
      musicMood: 'none',
      generatedBy: 'local-editorial-engine',
    });
  }

  const sorted = candidates.sort((a, b) => b.strengthScore.total - a.strengthScore.total);
  const picked: DetectedClipCandidate[] = [];
  for (const cand of sorted) {
    const clashesExcluded = excludedRanges.some((ex) =>
      clipsOverlapOrRepeat(
        { startTime: cand.startTime, endTime: cand.endTime, title: cand.title, transcriptText: cand.hookLine },
        ex
      )
    );
    if (clashesExcluded) continue;

    const clashesPicked = picked.some((p) =>
      clipsOverlapOrRepeat(
        { startTime: cand.startTime, endTime: cand.endTime, title: cand.title, transcriptText: cand.hookLine },
        { startTime: p.startTime, endTime: p.endTime, title: p.title, transcriptText: p.hookLine }
      )
    );
    if (!clashesPicked) {
      picked.push(cand);
    }
    if (picked.length >= maxClips) break;
  }

  return picked;
}

/**
 * Stage 2: AI Senior Short-Form Video Editor (Clip Intelligence + 100-Point Scoring + Creative Direction)
 */
export async function analyzeTranscriptChunkForClips(params: {
  chunkText: string;
  chunkStartSec: number;
  chunkEndSec: number;
  videoTitle: string;
  clipPrompt: string;
  targetClipLength: 'auto' | '10-30' | '30-60' | '60-90';
  maxClipsForChunk: number;
}): Promise<DetectedClipCandidate[]> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Configure it in Settings > Secrets to run Gemini viral clip analysis.'
    );
  }

  const durWindow = resolveShortsDurationWindow(params.targetClipLength);
  const minDur = durWindow.minDur;
  const maxDur = durWindow.maxDur;
  const lengthGuidance = durWindow.guidanceText;
  const tier1AlgoBlock = buildShortsAlgorithmAndTier1PromptBlock({
    videoTitle: params.videoTitle,
    clipPrompt: params.clipPrompt,
  });

  const prompt = `You are a SENIOR SHORT-FORM VIDEO EDITOR and Tier-1 YouTube Shorts growth strategist (USA, Canada, UK).
Your job is creative editorial direction — select ONLY genuinely viral, standalone clips and craft their editorial blueprint.

Analyze the timestamped transcript window below from "${params.videoTitle}" (${params.chunkStartSec}s to ${params.chunkEndSec}s).
User direction: "${params.clipPrompt || 'Identify the highest-retention standalone moments across hooks, emotional peaks, surprising facts, storytelling, Q&A, educational insights, controversial takes, humor, and strong conclusions.'}"
Target clip duration: ${lengthGuidance}.

${tier1AlgoBlock}

CRITICAL EDITORIAL RULES:
1. NOT COMPULSORY: If this stream split is routine filler, quiet gameplay, or lacks a real scroll-stopping hook + payoff, return an EMPTY JSON array []! Never force weak clips from boring segments.
2. COMPLETE STANDALONE SCENES ONLY (ZERO HALF-HALF SPLITS!): Every single clip MUST start on a clean opening hook sentence/action AND end on a complete closing punchline/resolution! NEVER cut mid-sentence, NEVER start mid-thought, and NEVER split one continuous scene half-half across two back-to-back clips (leave at least 15 seconds between separate clips).
3. Classify each clip into ONE of these exact categories:
   "opening-hook", "interesting-statement", "emotional-moment", "surprising-fact", "storytelling", "qa-exchange", "educational-insight", "controversial-opinion", "humorous-moment", "strong-conclusion"
4. Evaluate each clip strictly using this 100-POINT RUBRIC:
   - hookStrength: 0..20
   - contextClarity: 0..15
   - valuePayoff: 0..20
   - curiosityEmotion: 0..10
   - visualInterest: 0..10
   - speechPacing: 0..10
   - audienceRelevance: 0..10
   - platformSuitability: 0..5
5. Provide concise editorial direction: narrativeArc, endingCta (debate-sparking question for US/CA/UK viewers), 4-8 emphasisWords from the spoken lines, 2-6 restrained zoom pattern-interrupt moments spaced ~3.5-4.5s apart (offsetSec, scale between 1.00 and 1.10, momentType, reason), up to 2 relevant bRollConcepts ONLY if genuinely helpful, and musicMood ("none").
6. Provide TIER-1 USA/CANADA/UK SEO-GRADE VIRAL PACKAGING for YouTube Shorts & Reels:
   - seoTitle: Native US/CA/UK English curiosity-gap title (40-60 chars ideal, front-load primary topic keyword in first 45 chars, max 85).
   - seoDescription: 2-3 search-indexed sentences mirroring key spoken phrases + natural comment-sparking question CTA for US/CA/UK viewers.
   - pinnedComment: 1 punchy polarizing or A-vs-B debate question to pin in the 1st hour to trigger comment velocity.
   - seoTags: 8-12 high-discovery US/CA/UK YouTube search keywords/long-tail phrases (no # symbol).
   - hashtags: 4-5 focused niche hashtags plus #Shorts (NEVER spam generic #fyp/#viral/#explorepage).
   - viralVerdict: 1 concise sentence explaining the clip's exact Tier-1 Shorts Feed swipe/retention potential.
7. Extract between 0 and ${params.maxClipsForChunk} distinct, completely separate scenes with duration between ${minDur}s and ${maxDur}s (exact sentence boundaries, zero trailing sign-offs).

TRANSCRIPT:
${params.chunkText}`;

  const rawJson = await generateTextWithFallback(ai, prompt, {
    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    responseMimeType: 'application/json',
    responseSchema: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          hookLine: { type: Type.STRING },
          category: { type: Type.STRING },
          rationale: { type: Type.STRING },
          narrativeArc: { type: Type.STRING },
          endingCta: { type: Type.STRING },
          pinnedComment: { type: Type.STRING },
          socialCaption: { type: Type.STRING },
          seoTitle: { type: Type.STRING },
          seoDescription: { type: Type.STRING },
          seoTags: { type: Type.ARRAY, items: { type: Type.STRING } },
          viralVerdict: { type: Type.STRING },
          hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
          startTime: { type: Type.NUMBER },
          endTime: { type: Type.NUMBER },
          hookStrength: { type: Type.INTEGER },
          contextClarity: { type: Type.INTEGER },
          valuePayoff: { type: Type.INTEGER },
          curiosityEmotion: { type: Type.INTEGER },
          visualInterest: { type: Type.INTEGER },
          speechPacing: { type: Type.INTEGER },
          audienceRelevance: { type: Type.INTEGER },
          platformSuitability: { type: Type.INTEGER },
          emphasisWords: { type: Type.ARRAY, items: { type: Type.STRING } },
          musicMood: { type: Type.STRING },
          zoomHints: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                offsetSec: { type: Type.NUMBER },
                durationSec: { type: Type.NUMBER },
                scale: { type: Type.NUMBER },
                momentType: { type: Type.STRING },
                reason: { type: Type.STRING },
              },
              required: ['offsetSec', 'scale', 'momentType', 'reason'],
            },
          },
          bRollConcepts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                concept: { type: Type.STRING },
                offsetSec: { type: Type.NUMBER },
                durationSec: { type: Type.NUMBER },
                reason: { type: Type.STRING },
              },
              required: ['concept', 'offsetSec'],
            },
          },
        },
        required: [
          'title',
          'hookLine',
          'category',
          'rationale',
          'socialCaption',
          'hashtags',
          'startTime',
          'endTime',
          'hookStrength',
          'contextClarity',
          'valuePayoff',
          'curiosityEmotion',
          'visualInterest',
          'speechPacing',
          'audienceRelevance',
          'platformSuitability',
        ],
      },
    },
  });

  const parsed = parseLooseJson<Array<{
    title: string;
    hookLine: string;
    category: string;
    rationale: string;
    narrativeArc?: string;
    endingCta?: string;
    pinnedComment?: string;
    socialCaption: string;
    seoTitle?: string;
    seoDescription?: string;
    seoTags?: string[];
    viralVerdict?: string;
    hashtags: string[];
    startTime: number;
    endTime: number;
    hookStrength: number;
    contextClarity: number;
    valuePayoff: number;
    curiosityEmotion: number;
    visualInterest: number;
    speechPacing: number;
    audienceRelevance: number;
    platformSuitability: number;
    emphasisWords?: string[];
    musicMood?: string;
    zoomHints?: Array<{
      offsetSec: number;
      durationSec?: number;
      scale: number;
      momentType: ZoomMomentType;
      reason: string;
    }>;
    bRollConcepts?: Array<{
      concept: string;
      offsetSec: number;
      durationSec?: number;
      reason?: string;
    }>;
  }>>(rawJson, []);

  const chunkSpan = Math.max(0, params.chunkEndSec - params.chunkStartSec);

  return parsed
    .map((item) => {
      const rawStart = Number(item.startTime);
      const rawEnd = Number(item.endTime);
      let startTime = Number.isFinite(rawStart)
        ? Math.max(params.chunkStartSec, Math.min(params.chunkEndSec - 8, rawStart))
        : params.chunkStartSec;
      let endTime = Number.isFinite(rawEnd) ? rawEnd : startTime + Math.min(22, maxDur);

      if (endTime - startTime < minDur) {
        endTime = Math.min(params.chunkEndSec, startTime + Math.min(minDur + 6, maxDur));
        if (endTime - startTime < minDur && chunkSpan >= minDur) {
          startTime = Math.max(params.chunkStartSec, endTime - minDur);
        }
      }
      if (endTime - startTime > maxDur) {
        endTime = startTime + maxDur;
      }
      endTime = Math.min(params.chunkEndSec, endTime);

      const strengthScore = computeClipStrengthScore(
        {
          hookStrength: Number(item.hookStrength),
          contextClarity: Number(item.contextClarity),
          valuePayoff: Number(item.valuePayoff),
          curiosityEmotion: Number(item.curiosityEmotion),
          visualInterest: Number(item.visualInterest),
          speechPacing: Number(item.speechPacing),
          audienceRelevance: Number(item.audienceRelevance),
          platformSuitability: Number(item.platformSuitability),
        },
        0,
        null,
        item.rationale
      );

      const breakdown = strengthScoreToLegacyBreakdown(strengthScore);

      return {
        title: String(item.title || 'Viral Highlight').slice(0, 90),
        hookLine: String(item.hookLine || item.title || '').slice(0, 160),
        rationale: String(item.rationale || strengthScore.explanation).slice(0, 260),
        socialCaption: String(item.socialCaption || item.seoTitle || item.title || '').slice(0, 280),
        seoTitle: item.seoTitle ? String(item.seoTitle).trim().slice(0, 96) : undefined,
        seoDescription: item.seoDescription ? String(item.seoDescription).trim().slice(0, 560) : undefined,
        seoTags: Array.isArray(item.seoTags)
          ? item.seoTags.slice(0, 12).map((t) => String(t).trim()).filter(Boolean)
          : undefined,
        viralVerdict: item.viralVerdict ? String(item.viralVerdict).trim().slice(0, 180) : undefined,
        hashtags: Array.isArray(item.hashtags)
          ? item.hashtags.slice(0, 8).map((h) => (h.startsWith('#') ? h : `#${h.replace(/\s+/g, '')}`))
          : ['#Shorts', '#Reels'],
        startTime: Number(startTime.toFixed(2)),
        endTime: Number(endTime.toFixed(2)),
        viralityScore: strengthScore.total,
        breakdown,
        category: normalizeClipCategory(item.category),
        strengthScore,
        narrativeArc: item.narrativeArc?.slice(0, 200),
        endingCta: item.endingCta?.slice(0, 140),
        pinnedComment: item.pinnedComment?.trim().slice(0, 220),
        emphasisWords: Array.isArray(item.emphasisWords) ? item.emphasisWords.slice(0, 10) : [],
        zoomHints: Array.isArray(item.zoomHints) ? item.zoomHints.slice(0, 6) : [],
        bRollConcepts: Array.isArray(item.bRollConcepts) ? item.bRollConcepts.slice(0, 2) : [],
        musicMood: 'none' as const,
        generatedBy: 'gemini-senior-editor' as const,
      };
    })
    .filter((c) => c.endTime - c.startTime >= 8);
}

/**
 * Stage 2 + 3 On-Demand AI Senior Editor for an existing clip:
 * Takes real Stage 1 multimodal signals + transcript + B-roll library and produces
 * a refreshed 100-point ClipStrengthScore, category, and complete machine-readable EDL!
 */
export async function generateAiEditPlanForClip(params: {
  project: Project;
  clip: Clip;
  signals: MultimodalSignals;
  bRollLibrary: BRollLibraryAsset[];
}): Promise<{
  category: ClipCategory;
  strengthScore: ClipStrengthScore;
  editPlan: EditDecisionList;
}> {
  const { project, clip, signals, bRollLibrary } = params;
  const sliced = sliceTranscriptForRange(project.transcript, clip.startTime, clip.endTime);
  const clipDuration = Math.max(3, Number((clip.endTime - clip.startTime).toFixed(2)));
  const formattedLines = sliced
    .map(
      (s) =>
        `[${(s.start - clip.startTime).toFixed(1)}s - ${(s.end - clip.startTime).toFixed(1)}s] ${s.speaker}: ${s.text}`
    )
    .join('\n');

  const ai = getGeminiClient();
  const brief = project.campaignBrief;
  const campaignDirectivesBlock =
    brief || project.campaignInstructions
      ? `\nCOMPULSORY CAMPAIGN INSTRUCTIONS (MUST FOLLOW 100% — NEVER VIOLATE):
${brief ? `- Summary: ${brief.summary}` : ''}
${brief?.forbidBackgroundMusic || brief?.originalAudioOnly ? '- AUDIO RULE: ORIGINAL VIDEO AUDIO ONLY! musicMood MUST be "none" and zero added SFX/music.' : ''}
${brief?.forbidAiVoiceover ? '- VOICE RULE: NO AI voiceovers, NO AI narration, NO AI voices.' : ''}
${brief?.forbidOffensiveLanguage ? '- LANGUAGE RULE: Zero offensive language or profanity anywhere.' : ''}
${brief?.forbidFabricatedFacts ? '- ACCURACY RULE: Keep everything genuine and factual — zero made-up facts or dates.' : ''}
${brief?.customRules?.length ? `- Custom Editing Rules:\n${brief.customRules.map((r) => `  * ${r}`).join('\n')}` : ''}
${project.campaignInstructions ? `- Raw Brief Excerpt:\n${project.campaignInstructions.slice(0, 1400)}` : ''}\n`
      : '';

  if (ai) {
    try {
      const tier1EdlBlock = buildShortsAlgorithmAndTier1PromptBlock({
        videoTitle: project.title,
        clipPrompt: clip.title,
      });
      const prompt = `You are a SENIOR SHORT-FORM VIDEO EDITOR creating a precise Edit Decision List (EDL) for a ${clipDuration}s vertical YouTube Short / Reel targeting Tier-1 USA, Canada & UK viewers.
Video Title: "${project.title}"
Clip Title: "${clip.title}"
Measured Multimodal Audio/Visual Signals:
- Speech rate: ${signals.speechRateWps} words/sec
- Detected audio pauses: ${signals.pauses.length} (${signals.pauses.filter((p) => p.isDramatic).length} dramatic beats, ${signals.pauses.filter((p) => !p.isDramatic).length} dead-air gaps)
- Detected camera/scene cuts: ${signals.sceneChanges.length}
- Audio energy: mean ${signals.meanVolumeDb ?? 'unknown'} dB, peak ${signals.maxVolumeDb ?? 'unknown'} dB
${tier1EdlBlock}
${campaignDirectivesBlock}
CLIP TRANSCRIPT (relative timestamps 0s to ${clipDuration}s):
${formattedLines || clip.transcriptExcerpt}

Return a structured creative blueprint:
1. Exact 10-category classification ("opening-hook", "interesting-statement", "emotional-moment", "surprising-fact", "storytelling", "qa-exchange", "educational-insight", "controversial-opinion", "humorous-moment", "strong-conclusion").
2. Exact 100-point rubric scores (hookStrength /20, contextClarity /15, valuePayoff /20, curiosityEmotion /10, visualInterest /10, speechPacing /10, audienceRelevance /10, platformSuitability /5) + concise explanation.
3. directorSummary, narrativeArc, endingCta (debate-sparking question for US/CA/UK comments).
4. 4-8 emphasisWords from the transcript to highlight in captions.
5. 2-6 smooth, RESTRAINED zoom pattern-interrupts spaced ~3.2-4.5s apart timed to punchlines/reactions (scale 1.00 to 1.10 only so characters/faces are never clipped!).
6. Up to 2 contextual bRollConcepts ONLY if allowed by the brief and genuinely helpful (skip for facecam-gameplay streams).
7. musicMood MUST be "none" (original video audio only).`;

      const raw = await generateTextWithFallback(ai, prompt, {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            category: { type: Type.STRING },
            explanation: { type: Type.STRING },
            directorSummary: { type: Type.STRING },
            narrativeArc: { type: Type.STRING },
            endingCta: { type: Type.STRING },
            hookStrength: { type: Type.INTEGER },
            contextClarity: { type: Type.INTEGER },
            valuePayoff: { type: Type.INTEGER },
            curiosityEmotion: { type: Type.INTEGER },
            visualInterest: { type: Type.INTEGER },
            speechPacing: { type: Type.INTEGER },
            audienceRelevance: { type: Type.INTEGER },
            platformSuitability: { type: Type.INTEGER },
            emphasisWords: { type: Type.ARRAY, items: { type: Type.STRING } },
            musicMood: { type: Type.STRING },
            zoomHints: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  offsetSec: { type: Type.NUMBER },
                  durationSec: { type: Type.NUMBER },
                  scale: { type: Type.NUMBER },
                  momentType: { type: Type.STRING },
                  reason: { type: Type.STRING },
                },
                required: ['offsetSec', 'scale', 'momentType', 'reason'],
              },
            },
            bRollConcepts: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  concept: { type: Type.STRING },
                  offsetSec: { type: Type.NUMBER },
                  durationSec: { type: Type.NUMBER },
                  reason: { type: Type.STRING },
                },
                required: ['concept', 'offsetSec'],
              },
            },
          },
          required: [
            'category',
            'directorSummary',
            'hookStrength',
            'contextClarity',
            'valuePayoff',
            'curiosityEmotion',
            'visualInterest',
            'speechPacing',
            'audienceRelevance',
            'platformSuitability',
          ],
        },
      });

      const parsed = parseLooseJson<{
        category?: string;
        explanation?: string;
        directorSummary?: string;
        narrativeArc?: string;
        endingCta?: string;
        hookStrength?: number;
        contextClarity?: number;
        valuePayoff?: number;
        curiosityEmotion?: number;
        visualInterest?: number;
        speechPacing?: number;
        audienceRelevance?: number;
        platformSuitability?: number;
        emphasisWords?: string[];
        musicMood?: string;
        zoomHints?: Array<{
          offsetSec: number;
          durationSec?: number;
          scale: number;
          momentType: ZoomMomentType;
          reason: string;
        }>;
        bRollConcepts?: Array<{
          concept: string;
          offsetSec: number;
          durationSec?: number;
          reason?: string;
        }>;
      }>(raw, {});

      const category = normalizeClipCategory(parsed.category);
      const strengthScore = computeClipStrengthScore(
        {
          hookStrength: Number(parsed.hookStrength),
          contextClarity: Number(parsed.contextClarity),
          valuePayoff: Number(parsed.valuePayoff),
          curiosityEmotion: Number(parsed.curiosityEmotion),
          visualInterest: Number(parsed.visualInterest),
          speechPacing: Number(parsed.speechPacing),
          audienceRelevance: Number(parsed.audienceRelevance),
          platformSuitability: Number(parsed.platformSuitability),
        },
        clip.strengthScore?.repetitionPenalty ?? 0,
        clip.strengthScore?.repetitionNote ?? null,
        parsed.explanation
      );

      const editPlan = assembleEditDecisionList({
        transcript: project.transcript,
        clipStart: clip.startTime,
        clipEnd: clip.endTime,
        focalX: clip.reframe.focalX,
        focalY: clip.reframe.focalY,
        category,
        hookLine: clip.hookLine,
        directorSummary: parsed.directorSummary,
        narrativeArc: parsed.narrativeArc,
        endingCta: parsed.endingCta,
        generatedBy: 'gemini-senior-editor',
        signals,
        bRollLibrary,
        aiZoomHints: parsed.zoomHints,
        aiEmphasisWords: parsed.emphasisWords,
        aiBRollConcepts: parsed.bRollConcepts,
        requestedMusicMood: 'none',
      });

      return { category, strengthScore, editPlan };
    } catch (err) {
      console.log(
        `[gemini] Senior Editor EDL routed to local editorial engine (${summarizeUpstreamError(err)})`
      );
    }
  }

  // Deterministic high-craft fallback when Gemini quota is exhausted
  const fullText = sliced.map((s) => s.text).join(' ') || clip.transcriptExcerpt;
  const category = clip.category ?? classifyLocalCategory(fullText);
  const strengthScore =
    clip.strengthScore ??
    computeClipStrengthScore({
      hookStrength: Math.min(20, Math.round((clip.breakdown.hook / 99) * 20)),
      contextClarity: Math.min(15, Math.round((clip.breakdown.flow / 99) * 15)),
      valuePayoff: Math.min(20, Math.round((clip.breakdown.engagement / 99) * 20)),
      curiosityEmotion: Math.min(10, Math.round((clip.breakdown.engagement / 99) * 10)),
      visualInterest: Math.min(10, Math.max(7, Math.min(10, 7 + signals.sceneChanges.length))),
      speechPacing: signals.speechRateWps >= 1.6 && signals.speechRateWps <= 4.0 ? 9 : 7,
      audienceRelevance: Math.min(10, Math.round((clip.breakdown.trend / 99) * 10)),
      platformSuitability: clipDuration >= 10 && clipDuration <= 60 ? 5 : 4,
    });

  const editPlan = assembleEditDecisionList({
    transcript: project.transcript,
    clipStart: clip.startTime,
    clipEnd: clip.endTime,
    focalX: clip.reframe.focalX,
    focalY: clip.reframe.focalY,
    category,
    hookLine: clip.hookLine,
    generatedBy: 'local-editorial-engine',
    signals,
    bRollLibrary,
  });

  return { category, strengthScore, editPlan };
}

export async function enhanceClipCopyWithGemini(params: {
  title: string;
  transcriptExcerpt: string;
  mode: 'hook' | 'social' | 'voiceover';
  campaignBrief?: CampaignBriefSpec | null;
}): Promise<{
  title?: string;
  hookLine?: string;
  socialCaption?: string;
  hashtags?: string[];
  voiceOverScript?: string;
}> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured in Settings > Secrets.');
  }

  const brief = params.campaignBrief ?? null;
  if (params.mode === 'voiceover' && (brief?.forbidAiVoiceover || brief?.originalAudioOnly)) {
    throw new Error(
      'Campaign instructions forbid AI voiceovers and require original video audio only.'
    );
  }

  if (params.mode === 'social' && brief?.exactCaptionRequired) {
    const requiredHashtags = Array.from(
      new Set([
        ...brief.requiredDisclosures.filter((d) => d.startsWith('#')),
        ...brief.requiredTagsByPlatform.flatMap((p) => p.handles),
      ])
    );
    return {
      socialCaption: brief.exactCaptionRequired,
      hashtags: requiredHashtags.length > 0 ? requiredHashtags : ['#Ad'],
    };
  }

  const campaignGuard = brief
    ? `\nCOMPULSORY CAMPAIGN RULES:\n- ${brief.summary}\n${brief.forbidOffensiveLanguage ? '- Zero offensive language or profanity.\n' : ''}${brief.forbidFabricatedFacts ? '- Keep it genuine and accurate. No invented facts or dates.\n' : ''}${brief.requiredDisclosures.length > 0 ? `- Must include disclosures: ${brief.requiredDisclosures.join(', ')}\n` : ''}${brief.requiredTagsByPlatform.length > 0 ? `- Must include handles: ${brief.requiredTagsByPlatform.map((r) => `${r.platform}: ${r.handles.join(' ')}`).join('; ')}\n` : ''}`
    : '';

  const instruction =
    params.mode === 'hook'
      ? 'Rewrite a sharper viral title and 3-second opening hookLine that maximizes scroll-stopping retention.'
      : params.mode === 'social'
        ? 'Write an engaging social media post caption and 4 high-discovery hashtags for TikTok, Instagram Reels, and YouTube Shorts.'
        : 'Write a crisp, high-energy 15-to-25 word voiceOverScript intro narration to layer over the opening 5 seconds of this clip.';

  const raw = await generateTextWithFallback(
    ai,
    `${instruction}${campaignGuard}
Clip Title: "${params.title}"
Transcript: "${params.transcriptExcerpt}"`,
    {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          hookLine: { type: Type.STRING },
          socialCaption: { type: Type.STRING },
          hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
          voiceOverScript: { type: Type.STRING },
        },
      },
    }
  );

  return parseLooseJson<{
    title?: string;
    hookLine?: string;
    socialCaption?: string;
    hashtags?: string[];
    voiceOverScript?: string;
  }>(raw || '{}', {});
}

/**
 * Converts a clip's spoken transcript segments into EXACT PHONETIC ENGLISH PRONUNCIATION
 * (Romanized / Hinglish spelling of what the speaker actually says — NEVER meaning translation!)
 * while preserving 1:1 timestamps for English Pronunciation and Bilingual (EN Pronounce + Original) captions.
 */
export async function translateClipTranscriptToEnglish(params: {
  segments: TranscriptSegment[];
  clipStart: number;
  clipEnd: number;
  sourceLanguage?: string;
}): Promise<TranslatedCaptionSegment[]> {
  const sliced = sliceTranscriptForRange(params.segments, params.clipStart, params.clipEnd);
  if (sliced.length === 0) return [];

  // Instant deterministic phonetic baseline (100% reliable even without API quota)
  const localPhonetic = sliced.map((s) => ({
    id: s.id,
    start: s.start,
    end: s.end,
    englishText: s.romanizedText?.trim() || transliterateToEnglishPronunciation(s.text),
    originalText: s.text,
  }));

  const combinedText = sliced.map((s) => s.text).join(' ');
  const hasNonLatin = containsNonLatinScript(combinedText);
  if (!hasNonLatin) {
    return localPhonetic;
  }

  const ai = getGeminiClient();
  if (!ai) {
    return localPhonetic;
  }

  try {
    const numberedLines = sliced.map((s, i) => `[${i}] ${s.text}`).join('\n');
    const raw = await generateTextWithFallback(
      ai,
      `You are a PHONETIC TRANSLITERATION engine for short-form video subtitles (${params.sourceLanguage || 'auto-detected'} -> English alphabet pronunciation / Romanized Hinglish).

CRITICAL RULE — PRONUNCIATION ONLY, NEVER TRANSLATE MEANING:
- Write the EXACT spoken words spelled in natural English/Roman letters (how the speaker pronounces them out loud).
- DO NOT translate the meaning into English!
- Example 1 (Hindi): "भाई इसमें दो तीन जगह है पैसे रखने की" -> "Bhai ismein do teen jagah hai paise rakhne ki" (WRONG: "Bro there are two or three places to keep money")
- Example 2 (Hinglish): "अरे यार ये supercar बहुत crazy है" -> "Are yaar ye supercar bahut crazy hai" (WRONG: "Oh man this supercar is very crazy")
- Example 3 (Punjabi): "ਤੁਸੀਂ ਕਿਵੇਂ ਹੋ" -> "Tusi kiven ho" (WRONG: "How are you")
- Preserve any already-English words, numbers, and proper nouns verbatim (e.g. GTA 6, bank, safe, supercar).
- Return EXACTLY ${sliced.length} items with matching index 0..${sliced.length - 1}.

LINES:
${numberedLines}`,
      {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              index: { type: Type.INTEGER },
              englishText: { type: Type.STRING },
            },
            required: ['index', 'englishText'],
          },
        },
      }
    );

    const parsed = parseLooseJson<Array<{ index: number; englishText: string }>>(raw || '[]', []);
    const byIndex = new Map<number, string>();
    for (const item of parsed) {
      if (Number.isInteger(item.index) && typeof item.englishText === 'string' && item.englishText.trim()) {
        byIndex.set(item.index, item.englishText.trim());
      }
    }

    return sliced.map((seg, i) => ({
      id: seg.id,
      start: seg.start,
      end: seg.end,
      englishText: byIndex.get(i) || localPhonetic[i].englishText,
      originalText: seg.text,
    }));
  } catch (err) {
    console.log(
      `[gemini] Phonetic transliteration routed to local high-speed engine (${summarizeUpstreamError(err)})`
    );
    return localPhonetic;
  }
}

export interface AiCoverConceptResult {
  headline: string;
  subBadge: string;
  episodeBanner?: string;
  bannerColor?: string;
  ugcContextLine: string;
  emojis: string;
  accentColor: string;
  bestFrameIndex: number; // 0..11 within the 4x3 contact sheet
  visualPrompt: string;
}

/**
 * AI Best-Frame Selection + Ultra-Realistic Cinematic 9:16 Movie-Poster Cover Art Director:
 * Inspects the reel's 4x3 contact sheet (12 real chronological frames) + campaign instructions +
 * spoken script so AI picks the SINGLE most dramatic, sharpest real frame from THIS reel and crafts
 * a hyper-realistic movie-poster storytelling cover plan (foreground main character, dynamic
 * background story action, yellow/white uppercase condensed headline, colored episode banner).
 */
export async function generateCoverConceptWithGemini(params: {
  clip: Clip;
  projectTitle: string;
  projectTranscript?: TranscriptSegment[];
  projectDescription?: string;
  contactSheetJpeg?: Buffer | null;
  campaignBrief?: CampaignBriefSpec | null;
  preferredFrameIndex?: number;
  episodeNumber?: number;
}): Promise<AiCoverConceptResult> {
  const {
    clip,
    projectTitle,
    projectTranscript = [],
    projectDescription = '',
    contactSheetJpeg = null,
    campaignBrief = null,
    preferredFrameIndex,
    episodeNumber,
  } = params;

  const clipSegments = sliceTranscriptForRange(projectTranscript, clip.startTime, clip.endTime);
  const fullClipScript =
    clipSegments.length > 0
      ? clipSegments
          .map((seg) => {
            const relStart = Math.max(0, seg.start - clip.startTime).toFixed(1);
            const roman =
              seg.romanizedText && seg.romanizedText !== seg.text
                ? ` [Pronounced: ${seg.romanizedText}]`
                : '';
            return `[${relStart}s] ${seg.text}${roman}`;
          })
          .join('\n')
      : clip.translatedCaptions && clip.translatedCaptions.length > 0
        ? clip.translatedCaptions
            .map((t) => `${t.originalText} [Pronounced: ${t.englishText}]`)
            .join('\n')
        : clip.transcriptExcerpt;

  const baseSpec = buildCinematicCoverDesignSpec({
    headline: clip.title,
    sceneSummary: `${clip.title}. ${clip.hookLine}. ${fullClipScript.slice(0, 320)}`,
    category: clip.category,
    episodeNumber,
    campaignSummary: campaignBrief?.summary ?? null,
  });

  const fallbackHeadline = baseSpec.headline;
  const fallbackBanner = baseSpec.episodeBanner.label;
  const fallbackBannerColor = baseSpec.episodeBanner.bgColor;
  const fallbackUgcContext =
    (clip.onScreenText && clip.onScreenText.trim()) ||
    (clip.hookLine && clip.hookLine.trim().slice(0, 56)) ||
    baseSpec.headline;
  const fallbackFrameIdx =
    typeof preferredFrameIndex === 'number' && Number.isFinite(preferredFrameIndex)
      ? Math.max(0, Math.min(11, Math.round(preferredFrameIndex)))
      : 5;
  const fallbackPrompt = baseSpec.scenePrompt;

  const clients = getOrderedGeminiClients();
  if (clients.length === 0) {
    return {
      headline: fallbackHeadline,
      subBadge: fallbackBanner,
      episodeBanner: fallbackBanner,
      bannerColor: fallbackBannerColor,
      ugcContextLine: fallbackUgcContext.slice(0, 62),
      emojis: '',
      accentColor: '#FFE600',
      bestFrameIndex: fallbackFrameIdx,
      visualPrompt: fallbackPrompt,
    };
  }

  const campaignSection = campaignBrief
    ? `COMPULSORY CAMPAIGN INSTRUCTIONS (MUST FOLLOW 100% — ZERO VIOLATIONS):
- Summary: ${campaignBrief.summary}
${campaignBrief.forbidOffensiveLanguage ? '- STRICT: Zero offensive language or profanity.\n' : ''}${campaignBrief.forbidFabricatedFacts ? '- STRICT: Keep it 100% genuine and true. NO made-up facts, fake dates, or false claims!\n' : ''}${
        clip.onScreenText
          ? `- Clip's Approved On-Screen Context Line: "${clip.onScreenText}"\n`
          : ''
      }`
    : '';

  const promptText = `You are an elite Hollywood movie-poster & viral Tier-1 YouTube Shorts (USA/Canada/UK) cinematic thumbnail director.
${
  contactSheetJpeg
    ? `Look closely at the attached 4x3 contact sheet of 12 chronological real frames from THIS exact reel (indexed 0 to 11, left-to-right, top-to-bottom: Row 1 = 0,1,2,3 | Row 2 = 4,5,6,7 | Row 3 = 8,9,10,11).
Choose bestFrameIndex (integer 0..11): pick the SINGLE sharpest, most emotionally intense, well-lit character face/expression + dramatic story action frame with ZERO motion blur, ZERO black fade frames, and maximum cinematic movie-poster appeal!`
    : 'Design an ultra-realistic cinematic movie-poster 9:16 storytelling cover concept for this reel.'
}

VIDEO & CLIP CONTEXT:
- Project Title: "${projectTitle}"
${projectDescription ? `- Description: "${projectDescription.slice(0, 220)}"\n` : ''}- Clip Title: "${clip.title}"
- Hook Line: "${clip.hookLine}"
- Clip Script: ${fullClipScript.slice(0, 1200)}
- Episode Label Suggestion: "${fallbackBanner}"
${campaignSection}

DESIGN TARGET (STRICT):
- Visual style: Ultra-realistic ARRI Alexa 65 photographic movie-poster quality, dramatic cinematic rim lighting, hyper-detailed realistic facial expressions & skin textures, dynamic story action clearly visible in the background, strong foreground-background depth separation, rich shadows. NOT cartoon, NOT illustration, NOT generic AI plastic.
- Typography hierarchy:
  * Large, bold, uppercase headline (3 to 5 punchy English words, MAX 26 chars, whole complete words — NEVER cut mid-word, NEVER end with a dangling preposition like "TO" or "THE").
  * Small episode/story label banner (MAX 14 chars, ALL CAPS, e.g. "${fallbackBanner}", "TRUE STORY", "PART ${episodeNumber ?? 1}", "STORY EP ${episodeNumber ?? 1}" — NEVER generic filler like "WAIT FOR IT" or "MUST WATCH").

Return JSON:
- bestFrameIndex: integer 0..11
- headline: Punchy cinematic movie-poster uppercase headline (3-5 English words, MAX 26 chars, ALL CAPS, Tier-1 US/CA/UK native curiosity phrasing)
- subBadge: Colored episode/story banner label (MAX 14 chars, ALL CAPS, e.g. "${fallbackBanner}")
- ugcContextLine: Optional concise 1-line story hook (MAX 54 chars)
- emojis: "" (leave empty — pure cinematic movie-poster style without cartoon emojis)
- accentColor: "#FFE600" (vibrant cinematic poster yellow)
- visualPrompt: 55-85 word TEXT-FREE photographic cinematography direction describing how to elevate THIS EXACT real video frame into an ultra-realistic 9:16 movie-poster photograph (keep the real character 100% recognizable in the foreground with hyper-detailed expression & skin texture, heighten dynamic story action in the background with cinematic depth-of-field bokeh, dramatic theatrical key+rim lighting, rich shadows, ZERO text/watermarks baked into the photo).`;

  const visionModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'] as const;
  const base64Sheet = contactSheetJpeg && contactSheetJpeg.length > 1000 ? contactSheetJpeg.toString('base64') : null;

  for (const { entry, client } of clients) {
    for (const model of visionModels) {
      if ((modelCooldownUntil.get(`cover-plan:${model}`) ?? 0) > Date.now()) continue;
      try {
        const contents = base64Sheet
          ? {
              parts: [
                { inlineData: { mimeType: 'image/jpeg', data: base64Sheet } },
                { text: promptText },
              ],
            }
          : promptText;
        const response = await withTimeout(
          client.models.generateContent({
            model,
            contents,
            config: {
              thinkingConfig: {
                thinkingLevel:
                  model === 'gemini-3.5-flash-lite' ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
              },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  bestFrameIndex: { type: Type.INTEGER },
                  headline: { type: Type.STRING },
                  ugcContextLine: { type: Type.STRING },
                  subBadge: { type: Type.STRING },
                  emojis: { type: Type.STRING },
                  accentColor: { type: Type.STRING },
                  visualPrompt: { type: Type.STRING },
                },
                required: ['bestFrameIndex', 'headline', 'ugcContextLine', 'subBadge', 'emojis', 'accentColor', 'visualPrompt'],
              },
            },
          }),
          14_000,
          `Cover art-direction ${model} (${entry.label})`
        );

        geminiKeyPool.markKeyHealthy(entry.id);
        const parsed = parseLooseJson<Partial<AiCoverConceptResult>>((response.text ?? '{}').trim(), {});
        const rawIdx = Number(parsed.bestFrameIndex);
        const bestFrameIndex =
          Number.isFinite(rawIdx) && rawIdx >= 0 && rawIdx <= 11
            ? Math.round(rawIdx)
            : fallbackFrameIdx;

        const cleanHeadline = trimHeadlineToWholeWords(parsed.headline || fallbackHeadline, 26) || fallbackHeadline;
        const refinedSpec = buildCinematicCoverDesignSpec({
          headline: cleanHeadline,
          sceneSummary: `${clip.title}. ${clip.hookLine}. ${fullClipScript.slice(0, 320)}`,
          category: clip.category,
          episodeNumber,
          rawBadge: parsed.subBadge,
          campaignSummary: campaignBrief?.summary ?? null,
        });

        return {
          bestFrameIndex,
          headline: refinedSpec.headline,
          ugcContextLine: (parsed.ugcContextLine || fallbackUgcContext).trim().slice(0, 64),
          subBadge: refinedSpec.episodeBanner.label,
          episodeBanner: refinedSpec.episodeBanner.label,
          bannerColor: refinedSpec.episodeBanner.bgColor,
          emojis: '',
          accentColor: '#FFE600',
          visualPrompt: (parsed.visualPrompt || refinedSpec.scenePrompt).trim().slice(0, 680),
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isRateLimitOrKeyQuotaError(err)) {
          geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
          break;
        }
        const cooldownMs = /404|NOT_FOUND/i.test(errMsg) ? 10 * 60_000 : 12_000;
        modelCooldownUntil.set(`cover-plan:${model}`, Date.now() + cooldownMs);
      }
    }
  }

  return {
    headline: fallbackHeadline,
    subBadge: fallbackBanner,
    episodeBanner: fallbackBanner,
    bannerColor: fallbackBannerColor,
    ugcContextLine: fallbackUgcContext.slice(0, 64),
    emojis: '',
    accentColor: '#FFE600',
    bestFrameIndex: fallbackFrameIdx,
    visualPrompt: fallbackPrompt,
  };
}

/**
 * Tier-1 Native Gemini Image Editor (Text-Free Cinematic Movie-Poster Still):
 * Takes the EXACT AI-selected real 1080p frame from the reel and asks Gemini Image Editing
 * (`gemini-nano-banana-3` -> `gemini-3.1-flash-lite-image`) to upgrade that real frame into an
 * ultra-realistic cinematic Hollywood movie-poster photograph (ARRI Alexa 65 look, dramatic lighting,
 * crisp skin texture, strong foreground-background depth separation, dynamic background story action).
 * Kept strictly TEXT-FREE so our Anton movie-poster compositor always renders 100% razor-sharp
 * yellow/white black-outlined headlines + colored episode banner with zero AI spelling glitches!
 */
export async function editCoverFrameWithGeminiImage(params: {
  sourceFrameJpeg: Buffer;
  logoPngBuffer?: Buffer | null;
  headline: string;
  ugcContextLine: string;
  subBadge: string;
  emojis: string;
  editPrompt: string;
  campaignSummary?: string | null;
  aspectRatio?: '9:16' | '1:1' | '16:9';
}): Promise<{ buffer: Buffer; mimeType: string; model: string; isTextFree: boolean } | null> {
  const clients = getOrderedGeminiClients();
  if (clients.length === 0 || params.sourceFrameJpeg.length < 2000) return null;

  const imageModels = ['gemini-3.1-flash-lite-image', 'gemini-nano-banana-3'] as const;
  const now = Date.now();
  const available = imageModels.filter((m) => (modelCooldownUntil.get(`imgedit:${m}`) ?? 0) <= now);
  if (available.length === 0) return null;

  const promptText = `Transform THIS EXACT real video frame into an ultra-realistic cinematic storytelling movie-poster photograph in vertical ${params.aspectRatio || '9:16'} format!

VISUAL STYLE & COMPOSITION (STRICT):
1. KEEP THE REAL MAIN CHARACTER(S), FACE, LIKENESS, HAIR, AND OUTFIT FROM THE INPUT FRAME 100% RECOGNIZABLE — NEVER replace the character with a different random person!
2. Hyper-realistic photographic quality (shot on ARRI Alexa 65, 50mm f/1.4 cinema prime): ultra-detailed facial expression (dramatic yet believable), lifelike skin pores & textures, expressive eyes catching warm cinematic key light.
3. Professional movie-poster composition: main character prominently positioned in the foreground, dynamic story action clearly visible in the background with strong foreground-background depth separation, shallow depth-of-field bokeh, dramatic theatrical rim lighting, rich natural colors, and deep cinematic shadows.
4. MUST look like a real big-budget Hollywood cinematic photograph — NEVER a cartoon, NEVER an illustration, NEVER plastic CGI or ordinary AI art.
5. ${params.editPrompt}
${params.campaignSummary ? `6. CAMPAIGN COMPLIANCE (STRICT): ${params.campaignSummary} — keep it 100% genuine and factual.` : ''}
7. CRITICAL TEXT-FREE RULE: Do NOT draw ANY text, headlines, words, letters, banners, logos, emojis, captions, subtitles, or watermarks on the image! Keep the lower third slightly darker/cleaner in shadow for typography overlay, and keep the full ${params.aspectRatio || '9:16'} frame edge-to-edge with zero black bars.`;

  const sourceBase64 = params.sourceFrameJpeg.toString('base64');

  for (const { entry, client } of clients) {
    for (const model of available) {
      if ((modelCooldownUntil.get(`imgedit:${model}`) ?? 0) > Date.now()) continue;
      try {
        const interactionsApi = (client as unknown as {
          interactions?: {
            create: (args: Record<string, unknown>) => Promise<{
              output_image?: { data?: string; mime_type?: string };
              steps?: Array<{
                type?: string;
                content?: Array<{ type?: string; data?: string; mime_type?: string }>;
              }>;
            }>;
          };
        }).interactions;

        if (!interactionsApi?.create) {
          return null;
        }

        const interaction = await withTimeout(
          interactionsApi.create({
            model,
            input: [
              {
                type: 'image',
                data: sourceBase64,
                mime_type: 'image/jpeg',
              },
              {
                type: 'text',
                text: promptText,
              },
            ],
            response_format: {
              type: 'image',
              aspect_ratio: params.aspectRatio || '9:16',
            },
            store: false,
          }),
          24_000,
          `Gemini Image Edit ${model} (${entry.label})`
        );

        let imageData = interaction?.output_image?.data;
        let imageMime = interaction?.output_image?.mime_type || 'image/png';
        if (!imageData && Array.isArray(interaction?.steps)) {
          for (const step of interaction.steps) {
            if (step?.type === 'model_output' && Array.isArray(step.content)) {
              const block = step.content.find((b) => b?.type === 'image' && typeof b.data === 'string');
              if (block?.data) {
                imageData = block.data;
                imageMime = block.mime_type || 'image/png';
                break;
              }
            }
          }
        }

        if (typeof imageData === 'string' && imageData.length > 4000) {
          geminiKeyPool.markKeyHealthy(entry.id);
          return {
            buffer: Buffer.from(imageData, 'base64'),
            mimeType: imageMime,
            model,
            isTextFree: true,
          };
        }
      } catch (err) {
        const msg = summarizeUpstreamError(err);
        if (isRateLimitOrKeyQuotaError(err)) {
          geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
          break;
        }
        if (/limit:\s*0|exceeded your current quota|RESOURCE_EXHAUSTED|429/i.test(msg)) {
          modelCooldownUntil.set(`imgedit:${model}`, Date.now() + 10 * 60 * 1000);
          console.log(`[gemini] Image Edit ${model} quota unavailable (${msg.slice(0, 75)}) — routing to Studio Cinematic Movie-Poster Engine`);
        } else {
          modelCooldownUntil.set(`imgedit:${model}`, Date.now() + 120_000);
          console.log(`[gemini] Image Edit ${model} skipped (${msg.slice(0, 90)})`);
        }
      }
    }
  }
  return null;
}

export async function generateVoiceOverAudioWithGemini(params: {
  text: string;
  voiceName: string;
  clipId: string;
}): Promise<string> {
  const ttsClients = getOrderedGeminiClients('v1beta');
  if (ttsClients.length === 0) {
    throw new Error('GEMINI_API_KEY is not configured in Settings > Secrets.');
  }

  const validVoices = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];
  const selectedVoice = validVoices.includes(params.voiceName) ? params.voiceName : 'Kore';

  let lastErr: unknown = null;
  for (const { entry, client } of ttsClients) {
    try {
      const interactionsApi = (client as unknown as {
        interactions?: {
          create: (args: Record<string, unknown>) => Promise<{
            output_audio?: { data?: string; mime_type?: string };
            steps?: Array<{
              type?: string;
              content?: Array<{ type?: string; data?: string; mime_type?: string }>;
            }>;
          }>;
        };
      }).interactions;

      if (!interactionsApi?.create) {
        throw new Error('Gemini TTS Interactions API is unavailable in the installed SDK.');
      }

      const interaction = await withTimeout(
        interactionsApi.create({
          model: 'gemini-3.8-flash-lite-tts',
          input: [
            {
              type: 'text',
              text: params.text.slice(0, 600),
              annotations: [
                {
                  type: 'speech_metadata',
                  style: 'Crisp, engaging short-form creator voiceover, clear broadcast pacing',
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language: 'en-US',
                voice: selectedVoice,
              },
            ],
          },
          store: false,
        }),
        24_000,
        `Gemini TTS (${entry.label})`
      );

      let base64Audio = interaction?.output_audio?.data;
      if (!base64Audio && Array.isArray(interaction?.steps)) {
        for (const step of interaction.steps) {
          if (step?.type === 'model_output' && Array.isArray(step.content)) {
            const audioBlock = step.content.find(
              (b) => b?.type === 'audio' && typeof b.data === 'string'
            );
            if (audioBlock?.data) {
              base64Audio = audioBlock.data;
              break;
            }
          }
        }
      }

      if (!base64Audio) {
        throw new Error('Gemini TTS did not return audio data.');
      }

      geminiKeyPool.markKeyHealthy(entry.id);
      const filename = `vo-${params.clipId}-${Date.now()}.wav`;
      const outPath = resolveSafeMediaPath(MEDIA_DIR, filename);
      fs.writeFileSync(outPath, Buffer.from(base64Audio, 'base64'));
      return `/media/${filename}`;
    } catch (err) {
      lastErr = err;
      if (isRateLimitOrKeyQuotaError(err)) {
        geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
        continue;
      }
      throw err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Gemini TTS failed.');
}

/**
 * AI Semantic Scene & Content Shift Detector for ProReelEditor:
 * Analyzes the clip's timestamped transcript with Gemini to locate narrative topic
 * pivots, speaker turns, question-to-answer payoffs, and emotional beats—automatically
 * falling back to our deterministic local NLP detector when Gemini is busy.
 */
export async function detectSemanticSceneShiftsWithGemini(params: {
  segments: TranscriptSegment[];
  clipStart: number;
  clipEnd: number;
  videoTitle: string;
  clipTitle: string;
  sensitivity?: SceneDetectionSensitivity;
}): Promise<{ shifts: RawSemanticShiftEvent[]; usedGemini: boolean }> {
  const clipDur = Math.max(1, params.clipEnd - params.clipStart);
  const localShifts = detectSemanticShiftsLocally(
    params.segments,
    params.clipStart,
    params.clipEnd
  );

  const inRange = sliceTranscriptForRange(params.segments, params.clipStart, params.clipEnd);
  if (inRange.length < 2) {
    return { shifts: localShifts, usedGemini: false };
  }

  const ai = getGeminiClient();
  if (!ai) {
    return { shifts: localShifts, usedGemini: false };
  }

  const sensitivity = params.sensitivity ?? 'balanced';
  const targetCount =
    sensitivity === 'strict' ? '2 to 4' : sensitivity === 'high' ? '5 to 9' : '3 to 6';

  const transcriptLines = inRange
    .map((seg) => {
      const relStart = Math.max(0, seg.start - params.clipStart).toFixed(2);
      const relEnd = Math.min(clipDur, seg.end - params.clipStart).toFixed(2);
      const spoken = (seg.romanizedText || seg.text || '').trim();
      return `[${relStart}s-${relEnd}s] (${seg.speaker}): ${spoken}`;
    })
    .join('\n')
    .slice(0, 5500);

  try {
    const raw = await generateTextWithFallback(
      ai,
      `You are a senior short-form video editor identifying exact semantic scene boundaries and cut points inside a ${clipDur.toFixed(1)}s clip.

Video Title: "${params.videoTitle}"
Clip Title: "${params.clipTitle}"
Sensitivity: "${sensitivity}" (aim for ${targetCount} crisp semantic cut points)

Timestamped Clip Transcript (times are RELATIVE seconds from 0.00s to ${clipDur.toFixed(1)}s):
${transcriptLines}

Identify every meaningful semantic change where an editor should cut, split, trim, or trigger a camera pattern-interrupt:
- topic-pivot: speaker changes subject, introduces a twist, contrast ("but/however"), or new point
- speaker-turn: speaker switches or Q&A transitions from question setup to answer payoff
- narrative-beat: emotional spike, punchline reveal, story climax, or natural conclusion boundary

Rules:
- relTime MUST be a number strictly between 1.0 and ${(clipDur - 1.0).toFixed(1)} seconds, aligned to the exact start of the new spoken phrase.
- score is 45..98 representing how strong this editorial cut boundary is.
- label is 2–4 concise words (e.g., "Plot Twist Pivot", "Speaker Handoff", "Core Payoff Beat").
- reason is 1 concise sentence explaining why cutting/splitting here improves retention.`,
      {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            shifts: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  relTime: { type: Type.NUMBER },
                  score: { type: Type.NUMBER },
                  label: { type: Type.STRING },
                  reason: { type: Type.STRING },
                  kind: { type: Type.STRING },
                },
                required: ['relTime', 'score', 'label', 'reason', 'kind'],
              },
            },
          },
          required: ['shifts'],
        },
      }
    );

    const parsed = parseLooseJson<{
      shifts?: Array<{
        relTime?: number;
        score?: number;
        label?: string;
        reason?: string;
        kind?: string;
      }>;
    }>(raw || '{}', {});

    const geminiShifts: RawSemanticShiftEvent[] = (parsed.shifts ?? [])
      .filter(
        (s) =>
          typeof s.relTime === 'number' &&
          Number.isFinite(s.relTime) &&
          s.relTime >= 0.8 &&
          s.relTime <= clipDur - 0.8
      )
      .map((s) => ({
        relTime: Number((s.relTime as number).toFixed(2)),
        score: Math.max(40, Math.min(98, Math.round(Number(s.score) || 72))),
        label: String(s.label || 'Semantic Shift').trim().slice(0, 44),
        reason: String(s.reason || 'AI-detected narrative beat transition').trim().slice(0, 150),
        kind:
          s.kind === 'speaker-turn' || s.kind === 'narrative-beat'
            ? s.kind
            : 'topic-pivot',
      }));

    if (geminiShifts.length > 0) {
      // Supplement with any strong local speaker-turn shifts not already covered within 1.2s
      const merged = [...geminiShifts];
      for (const loc of localShifts) {
        if (
          loc.kind === 'speaker-turn' &&
          !merged.some((g) => Math.abs(g.relTime - loc.relTime) < 1.2)
        ) {
          merged.push(loc);
        }
      }
      return { shifts: merged, usedGemini: true };
    }

    return { shifts: localShifts, usedGemini: true };
  } catch (err) {
    console.log(
      `[gemini] Semantic scene shift analysis routed to local NLP engine (${summarizeUpstreamError(err)})`
    );
    return { shifts: localShifts, usedGemini: false };
  }
}

/**
 * Production-Grade Gemini Multimodal Vision Subject & Character Autofocus Detector:
 * Inspects a dense 4x3 contact sheet (12 chronological 16:9 frames spanning the clip)
 * to lock onto the exact primary character / person / creator head+torso across every shot cut so 9:16
 * reframing snaps cleanly on cuts, pans smoothly within shots, and NEVER slices off heads/shoulders.
 */
export async function detectSubjectFramingWithGeminiVision(
  contactSheetJpeg: Buffer,
  durationSec: number,
  frameCount = 12
): Promise<VisualFramingAnalysis | null> {
  const clients = getOrderedGeminiClients();
  if (clients.length === 0 || contactSheetJpeg.length < 1000) return null;

  const base64Img = contactSheetJpeg.toString('base64');
  const visionModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'] as const;
  const now = Date.now();
  const available = visionModels.filter((m) => (modelCooldownUntil.get(`vision:${m}`) ?? 0) <= now);
  if (available.length === 0) return null;

  const isTwelveFrame = frameCount >= 12;
  const isSixFrame = !isTwelveFrame && frameCount >= 6;
  const gridDesc = isTwelveFrame
    ? `This image is a 4x3 contact sheet of 12 chronological 16:9 frames from ONE video clip (read left-to-right, top-to-bottom):
- Row 1: Frame 1 (4%) | Frame 2 (12%) | Frame 3 (20%) | Frame 4 (29%)
- Row 2: Frame 5 (37%) | Frame 6 (46%) | Frame 7 (54%) | Frame 8 (63%)
- Row 3: Frame 9 (71%) | Frame 10 (80%) | Frame 11 (88%) | Frame 12 (96%)`
    : isSixFrame
      ? `This image is a 3x2 contact sheet of 6 chronological 16:9 frames from ONE video clip:
- Row 1 Left = frame 1 (8%) | Row 1 Center = frame 2 (24%) | Row 1 Right = frame 3 (42%)
- Row 2 Left = frame 4 (58%) | Row 2 Center = frame 5 (76%) | Row 2 Right = frame 6 (92%)`
      : `This image is a 2x2 contact sheet of 4 chronological 16:9 frames from ONE video clip:
- Top-Left = frame 1 (15%) | Top-Right = frame 2 (40%)
- Bottom-Left = frame 3 (65%) | Bottom-Right = frame 4 (85%)`;

  const expectedLen = isTwelveFrame ? 12 : isSixFrame ? 6 : 4;
  const prompt = `You are a broadcast cinematography & vertical 9:16 character-tracking reframing director.
${gridDesc}

All coordinates are normalized WITHIN A SINGLE 16:9 FRAME (NOT the whole grid!):
- x = 0.0 is left edge of a single frame, 1.0 is right edge (0..100 for focalX)
- y = 0.0 is top edge of a single frame, 1.0 is bottom edge (0..100 for focalY)

Decide the BEST 9:16 vertical framing layout so the main person/character is 100% FULLY SHOWN in frame with zero cut-off head/face/shoulders:
1. "facecam-gameplay": ALWAYS choose this if there is ANY webcam/facecam/streamer/reactor overlay — INCLUDING borderless, floating, or green-screen cutouts — over gameplay, a screen recording, browser, or another video!
   - Return exact normalized facecamBox {x, y, w, h} (0..1 range) covering the ENTIRE primary streamer's head + shoulders + webcam area.
   - DUAL-CAM CO-STREAM CHECK: If there is a SECOND streamer/co-host/guest facecam overlay in another corner/side over the gameplay, ALSO return secondaryFacecamBox {x, y, w, h} (0..1 range) so we render a pro Dual-Cam VS top split above the gameplay!
2. "split-screen": Two distinct people seated side-by-side filling the left half and right half of the 16:9 frame (podcast/interview WITHOUT gameplay). Return focalX (0..100 for left speaker center) and splitBottomFocalX (0..100 for right speaker center).
3. "fit-blur": Wide cinematic group shot (3+ important people spread across the entire 16:9 width) or full-width title card/presentation where a 9:16 crop would cut key people off.
4. "auto-track": Single fullscreen talking-head creator (NO gameplay background) or single primary character/protagonist/action focus.
   CRITICAL TRACKING PRECISION:
   - Measure the EXACT horizontal center (0..100) of the primary character's head & torso in EVERY SINGLE ONE of the ${expectedLen} frames independently!
   - If a camera cut moves the character from the left third (e.g. 28) to the right third (e.g. 72), report 28 for the left frames and 72 for the right frames — DO NOT average them to 50!
   - Keep focalY around the character's eyes/upper chest (typically 36..48) so hats/hair/heads never clip at top.
   - Return frameFocalXs with EXACTLY ${expectedLen} numbers (one per frame in chronological order), optional frameFocalYs (${expectedLen} numbers), overall median focalX, focalY, and subjectBox {x, y, w, h}.

5. SOURCE SUBTITLE & BLACK LETTERBOX REMOVAL (CRITICAL):
   - Inspect the top edge and bottom 25% of the frames carefully!
   - If the source video has hardcoded/burned-in subtitles or captions baked into the bottom of the frames, set hasBurnedInSubtitles = true and set sourceCropBottomPct to the Y percentage (74..92) RIGHT ABOVE the top edge of those burned-in subtitles so cropping removes 100% of original subtitles!
   - If there are black cinema letterbox bars at top/bottom, set sourceCropTopPct (0..18) below the top black bar and sourceCropBottomPct above the bottom black bar (or above burned-in subtitles, whichever is higher).
   - If the frames are full-bleed clean video with ZERO burned-in subtitles and ZERO black bars, set hasBurnedInSubtitles = false, sourceCropTopPct = 0, sourceCropBottomPct = 100.
6. BEST COVER FRAME:
   - Return bestCoverFrameIndex (integer 0..${expectedLen - 1}) for the sharpest, most dramatic, visually striking character expression + story action frame ideal for a movie-poster cover!`;

  for (const { entry, client } of clients) {
    for (const model of available) {
      try {
        const response = await withTimeout(
          client.models.generateContent({
            model,
            contents: {
              parts: [
                { inlineData: { mimeType: 'image/jpeg', data: base64Img } },
                { text: prompt },
              ],
            },
            config: {
              thinkingConfig: {
                thinkingLevel:
                  model === 'gemini-3.5-flash-lite' ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
              },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  layout: { type: Type.STRING },
                  focalX: { type: Type.NUMBER },
                  focalY: { type: Type.NUMBER },
                  splitBottomFocalX: { type: Type.NUMBER },
                  confidence: { type: Type.NUMBER },
                  summary: { type: Type.STRING },
                  hasBurnedInSubtitles: { type: Type.BOOLEAN },
                  sourceCropTopPct: { type: Type.NUMBER },
                  sourceCropBottomPct: { type: Type.NUMBER },
                  bestCoverFrameIndex: { type: Type.INTEGER },
                  frameFocalXs: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                  frameFocalYs: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                  quadrantFocalXs: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                  facecamBox: {
                    type: Type.OBJECT,
                    properties: {
                      x: { type: Type.NUMBER },
                      y: { type: Type.NUMBER },
                      w: { type: Type.NUMBER },
                      h: { type: Type.NUMBER },
                    },
                  },
                  secondaryFacecamBox: {
                    type: Type.OBJECT,
                    properties: {
                      x: { type: Type.NUMBER },
                      y: { type: Type.NUMBER },
                      w: { type: Type.NUMBER },
                      h: { type: Type.NUMBER },
                    },
                  },
                  subjectBox: {
                    type: Type.OBJECT,
                    properties: {
                      x: { type: Type.NUMBER },
                      y: { type: Type.NUMBER },
                      w: { type: Type.NUMBER },
                      h: { type: Type.NUMBER },
                    },
                  },
                },
                required: ['layout', 'focalX', 'focalY', 'confidence', 'summary'],
              },
            },
          }),
          15_000,
          `Vision framing ${model} (${entry.label})`
        );

        modelCooldownUntil.delete(`vision:${model}`);
        geminiKeyPool.markKeyHealthy(entry.id);
        const parsed = parseLooseJson<{
          layout?: string;
          focalX?: number;
          focalY?: number;
          splitBottomFocalX?: number;
          confidence?: number;
          summary?: string;
          hasBurnedInSubtitles?: boolean;
          sourceCropTopPct?: number;
          sourceCropBottomPct?: number;
          bestCoverFrameIndex?: number;
          frameFocalXs?: number[];
          frameFocalYs?: number[];
          quadrantFocalXs?: number[];
          facecamBox?: { x?: number; y?: number; w?: number; h?: number };
          secondaryFacecamBox?: { x?: number; y?: number; w?: number; h?: number };
          subjectBox?: { x?: number; y?: number; w?: number; h?: number };
        }>((response.text ?? '{}').trim(), {});

        const rawLayout =
          parsed.layout === 'facecam-gameplay' ||
          parsed.layout === 'split-screen' ||
          parsed.layout === 'fit-blur'
            ? parsed.layout
            : 'auto-track';

        const clampPct = (v: unknown, def: number, lo = 10, hi = 90) => {
          const n = Number(v);
          return Number.isFinite(n) ? Math.round(Math.max(lo, Math.min(hi, n))) : def;
        };
        const cleanBox = (b?: { x?: number; y?: number; w?: number; h?: number }) => {
          if (!b) return null;
          let x = Number(b.x);
          let y = Number(b.y);
          let w = Number(b.w);
          let h = Number(b.h);
          if (![x, y, w, h].every(Number.isFinite)) return null;
          // Auto-normalize boxes returned in 0..100 or 0..1000 coordinate spaces
          const maxVal = Math.max(Math.abs(x), Math.abs(y), Math.abs(w), Math.abs(h));
          if (maxVal > 1.5 && maxVal <= 105) {
            x /= 100;
            y /= 100;
            w /= 100;
            h /= 100;
          } else if (maxVal > 105 && maxVal <= 1050) {
            x /= 1000;
            y /= 1000;
            w /= 1000;
            h /= 1000;
          }
          if (w < 0.05 || h < 0.05) return null;
          const cx = Math.max(0, Math.min(0.94, x));
          const cy = Math.max(0, Math.min(0.94, y));
          return {
            x: Number(cx.toFixed(4)),
            y: Number(cy.toFixed(4)),
            w: Number(Math.max(0.06, Math.min(1 - cx, w)).toFixed(4)),
            h: Number(Math.max(0.06, Math.min(1 - cy, h)).toFixed(4)),
          };
        };

        const focalX = clampPct(parsed.focalX, 50);
        const focalY = clampPct(parsed.focalY, 42, 22, 68);
        const splitBottomFocalX = clampPct(parsed.splitBottomFocalX, 74, 52, 92);
        let facecamBox = cleanBox(parsed.facecamBox);
        const rawSecondary = cleanBox(parsed.secondaryFacecamBox);
        // Reject duplicate secondary box overlapping the primary facecam
        const secondaryFacecamBox =
          rawSecondary &&
          facecamBox &&
          Math.hypot(
            rawSecondary.x + rawSecondary.w / 2 - (facecamBox.x + facecamBox.w / 2),
            rawSecondary.y + rawSecondary.h / 2 - (facecamBox.y + facecamBox.h / 2)
          ) >= 0.2
            ? rawSecondary
            : null;
        const subjectBox = cleanBox(parsed.subjectBox);

        // If Gemini Vision explicitly identified facecam-gameplay in summary/layout but omitted coordinates, infer corner box
        if (rawLayout === 'facecam-gameplay' && !facecamBox) {
          const sumLow = String(parsed.summary || '').toLowerCase();
          if (/bottom[\s-]*left|lower[\s-]*left/.test(sumLow)) {
            facecamBox = { x: 0.01, y: 0.62, w: 0.26, h: 0.36 };
          } else if (/bottom[\s-]*right|lower[\s-]*right/.test(sumLow)) {
            facecamBox = { x: 0.73, y: 0.62, w: 0.26, h: 0.36 };
          } else if (/top[\s-]*left|upper[\s-]*left/.test(sumLow)) {
            facecamBox = { x: 0.01, y: 0.02, w: 0.26, h: 0.34 };
          } else if (/top[\s-]*right|upper[\s-]*right/.test(sumLow)) {
            facecamBox = { x: 0.73, y: 0.02, w: 0.26, h: 0.34 };
          }
        }

        const promotedFacecam =
          facecamBox && facecamBox.w <= 0.5 && facecamBox.h <= 0.58 ? 'facecam-gameplay' : null;
        const safeLayout =
          rawLayout === 'facecam-gameplay' && !facecamBox
            ? 'auto-track'
            : promotedFacecam ?? rawLayout;

        const rawSeries =
          Array.isArray(parsed.frameFocalXs) && parsed.frameFocalXs.length >= 2
            ? parsed.frameFocalXs
            : Array.isArray(parsed.quadrantFocalXs) && parsed.quadrantFocalXs.length >= 2
              ? parsed.quadrantFocalXs
              : [];
        const rawYSeries = Array.isArray(parsed.frameFocalYs) ? parsed.frameFocalYs : [];

        const ratios =
          rawSeries.length >= 10
            ? [0.04, 0.12, 0.2, 0.29, 0.37, 0.46, 0.54, 0.63, 0.71, 0.8, 0.88, 0.96]
            : rawSeries.length >= 5
              ? [0.08, 0.24, 0.42, 0.58, 0.76, 0.92]
              : [0.15, 0.4, 0.65, 0.85];

        const focalTrack = rawSeries.slice(0, ratios.length).map((qx, i) => ({
          t: Number((ratios[i] * Math.max(2, durationSec)).toFixed(2)),
          focalX: clampPct(qx, focalX),
          focalY: rawYSeries[i] !== undefined ? clampPct(rawYSeries[i], focalY, 22, 68) : focalY,
        }));

        const conf = Number.isFinite(Number(parsed.confidence))
          ? Math.max(0.5, Math.min(0.99, Number(parsed.confidence)))
          : 0.88;

        const hasBurnedInSubtitles = Boolean(parsed.hasBurnedInSubtitles);
        const sourceCropTopPct = Number.isFinite(Number(parsed.sourceCropTopPct))
          ? Math.round(Math.max(0, Math.min(18, Number(parsed.sourceCropTopPct))))
          : 0;
        const rawBot = Number(parsed.sourceCropBottomPct);
        const sourceCropBottomPct = Number.isFinite(rawBot)
          ? Math.round(Math.max(74, Math.min(100, rawBot)))
          : hasBurnedInSubtitles
            ? 80
            : 100;
        const bestCoverFrameIndex =
          Number.isFinite(Number(parsed.bestCoverFrameIndex)) &&
          Number(parsed.bestCoverFrameIndex) >= 0 &&
          Number(parsed.bestCoverFrameIndex) < expectedLen
            ? Math.round(Number(parsed.bestCoverFrameIndex))
            : undefined;

        return {
          focalX,
          focalY,
          splitBottomFocalX,
          recommendedLayout: safeLayout,
          subjectConfidence: Number(conf.toFixed(2)),
          summary: `AI Vision (${focalTrack.length || expectedLen}-pt${secondaryFacecamBox ? ' · dual-cam' : ''}${hasBurnedInSubtitles ? ' · subs-clean' : ''}): ${String(parsed.summary || safeLayout).slice(0, 100)}`,
          facecamBox,
          secondaryFacecamBox,
          subjectBox,
          focalTrack,
          hasBurnedInSubtitles,
          sourceCropTopPct,
          sourceCropBottomPct,
          bestCoverFrameIndex,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isRateLimitOrKeyQuotaError(err)) {
          geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
          console.log(
            `[gemini] Vision autofocus ${entry.label} rate-limited (${summarizeUpstreamError(err)}), switching key...`
          );
          break;
        }
        const cooldownMs = /404|NOT_FOUND/i.test(errMsg) ? 10 * 60_000 : 12_000;
        modelCooldownUntil.set(`vision:${model}`, Date.now() + cooldownMs);
        console.log(
          `[gemini] Vision autofocus ${model} skipped (${summarizeUpstreamError(err)}), trying fallback...`
        );
        if (!isQuotaOrTransientError(err)) return null;
      }
    }
  }
  return null;
}

/**
 * Dynamically parses ANY brand / content-reward campaign instructions into structured compulsory rules
 * using Gemini + deterministic verbatim safeguards (NEVER hardcoded to any single campaign!).
 */
export async function parseCampaignInstructionsWithGemini(
  rawInstructions: string
): Promise<CampaignBriefSpec> {
  const baseline = parseCampaignInstructionsLocally(rawInstructions);
  const trimmed = rawInstructions.trim();
  if (!trimmed) return baseline;

  const ai = getGeminiClient();
  if (!ai) return baseline;

  try {
    const prompt = `You are a Brand Campaign Compliance Director. Parse the user's raw content-reward / sponsorship brief below into a STRICT, machine-enforceable JSON specification.

CRITICAL RULES:
1. NEVER change, paraphrase, or summarize an exact required caption! If the brief says "copy this caption exactly" or provides a verbatim caption block, copy EVERY SINGLE CHARACTER verbatim into exactCaptionRequired.
2. Extract EVERY platform tagging rule accurately into requiredTagsByPlatform (e.g., platform: "TikTok & Instagram", handles: ["@handleA"]; platform: "YouTube Shorts", handles: ["@handleB"]). Include the leading @ on every handle.
3. Extract FTC / disclosure requirements into requiredDisclosures (e.g., ["#Ad"]) and whether it must appear on its own line after the caption (disclosureOnOwnLine = true).
4. Extract logo/watermark requirements: logoWatermarkRequired (boolean), logoUrlFromBrief (if a URL is listed), preferredWatermarkPosition ("bottom-center", "bottom-right", "bottom-left", "top-right", "top-left", or "none").
5. Extract EVERY on-screen text category, its visual sceneCue description, and ALL exact allowed lines into onScreenTextCategories.
6. Extract audio & editing prohibitions accurately: forbidBackgroundMusic, originalAudioOnly, forbidAiVoiceover, forbidOffensiveLanguage, forbidFabricatedFacts.
7. Provide a concise 1-sentence summary and 2-6 customRules capturing any additional rules.

RAW CAMPAIGN BRIEF:
${trimmed.slice(0, 8000)}`;

    const rawJson = await generateTextWithFallback(ai, prompt, {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summary: { type: Type.STRING },
          exactCaptionRequired: { type: Type.STRING },
          requiredTagsByPlatform: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                platform: { type: Type.STRING },
                handles: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['platform', 'handles'],
            },
          },
          requiredDisclosures: { type: Type.ARRAY, items: { type: Type.STRING } },
          disclosureOnOwnLine: { type: Type.BOOLEAN },
          logoWatermarkRequired: { type: Type.BOOLEAN },
          logoUrlFromBrief: { type: Type.STRING },
          preferredWatermarkPosition: { type: Type.STRING },
          onScreenTextRequired: { type: Type.BOOLEAN },
          onScreenTextCategories: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                category: { type: Type.STRING },
                sceneCue: { type: Type.STRING },
                lines: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['category', 'lines'],
            },
          },
          forbidBackgroundMusic: { type: Type.BOOLEAN },
          originalAudioOnly: { type: Type.BOOLEAN },
          forbidAiVoiceover: { type: Type.BOOLEAN },
          forbidOffensiveLanguage: { type: Type.BOOLEAN },
          forbidFabricatedFacts: { type: Type.BOOLEAN },
          customRules: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
      },
    });

    const parsed = parseLooseJson<Partial<CampaignBriefSpec>>(rawJson || '{}', {});

    // Merge AI extraction with deterministic verbatim safeguards so required copy is never drifted
    const aiTags = Array.isArray(parsed.requiredTagsByPlatform)
      ? parsed.requiredTagsByPlatform
          .filter((t) => t && typeof t.platform === 'string' && Array.isArray(t.handles))
          .map((t) => ({
            platform: String(t.platform).trim() || 'General',
            handles: t.handles
              .map((h) => String(h).trim())
              .filter(Boolean)
              .map((h) => (h.startsWith('@') ? h : `@${h}`)),
          }))
          .filter((t) => t.handles.length > 0)
      : [];

    const aiCategories = Array.isArray(parsed.onScreenTextCategories)
      ? parsed.onScreenTextCategories
          .filter((c) => c && typeof c.category === 'string' && Array.isArray(c.lines) && c.lines.length > 0)
          .map((c) => ({
            category: String(c.category).trim(),
            sceneCue: String(c.sceneCue || '').trim(),
            lines: c.lines.map((l) => String(l).trim()).filter((l) => l.length >= 4),
          }))
          .filter((c) => c.lines.length > 0)
      : [];

    const validPos =
      parsed.preferredWatermarkPosition === 'bottom-center' ||
      parsed.preferredWatermarkPosition === 'bottom-right' ||
      parsed.preferredWatermarkPosition === 'bottom-left' ||
      parsed.preferredWatermarkPosition === 'top-right' ||
      parsed.preferredWatermarkPosition === 'top-left'
        ? parsed.preferredWatermarkPosition
        : baseline.preferredWatermarkPosition;

    const aiCaption =
      typeof parsed.exactCaptionRequired === 'string' ? parsed.exactCaptionRequired.trim() : '';
    const exactCaptionRequired = baseline.exactCaptionRequired || aiCaption || null;

    const aiDisclosures = Array.isArray(parsed.requiredDisclosures)
      ? parsed.requiredDisclosures.map((d) => String(d).trim()).filter(Boolean)
      : [];
    const mergedDisclosures = Array.from(
      new Set([...baseline.requiredDisclosures, ...aiDisclosures])
    );

    const merged: CampaignBriefSpec = {
      rawInstructions: trimmed,
      summary: (parsed.summary && String(parsed.summary).trim()) || baseline.summary,
      exactCaptionRequired,
      requiredTagsByPlatform:
        aiTags.length >= baseline.requiredTagsByPlatform.length
          ? aiTags
          : baseline.requiredTagsByPlatform,
      requiredDisclosures: mergedDisclosures,
      disclosureOnOwnLine: Boolean(parsed.disclosureOnOwnLine || baseline.disclosureOnOwnLine),
      logoWatermarkRequired: Boolean(parsed.logoWatermarkRequired || baseline.logoWatermarkRequired),
      logoUrlFromBrief:
        (parsed.logoUrlFromBrief && String(parsed.logoUrlFromBrief).trim()) ||
        baseline.logoUrlFromBrief,
      preferredWatermarkPosition: validPos,
      onScreenTextRequired: Boolean(parsed.onScreenTextRequired || baseline.onScreenTextRequired),
      onScreenTextCategories:
        aiCategories.length >= baseline.onScreenTextCategories.length
          ? aiCategories
          : baseline.onScreenTextCategories,
      forbidBackgroundMusic: Boolean(parsed.forbidBackgroundMusic || baseline.forbidBackgroundMusic),
      originalAudioOnly: Boolean(parsed.originalAudioOnly || baseline.originalAudioOnly),
      forbidAiVoiceover: Boolean(parsed.forbidAiVoiceover || baseline.forbidAiVoiceover),
      forbidOffensiveLanguage: Boolean(
        parsed.forbidOffensiveLanguage || baseline.forbidOffensiveLanguage
      ),
      forbidFabricatedFacts: Boolean(
        parsed.forbidFabricatedFacts || baseline.forbidFabricatedFacts
      ),
      customRules:
        Array.isArray(parsed.customRules) && parsed.customRules.length > 0
          ? parsed.customRules.map(String).slice(0, 8)
          : baseline.customRules,
    };

    return merged;
  } catch (err) {
    console.log(
      `[gemini] Campaign brief parser routed to deterministic compliance engine (${summarizeUpstreamError(err)})`
    );
    return baseline;
  }
}

/**
 * Uses Gemini Vision on the clip's 4x3 contact sheet to visually observe what is happening on screen
 * and pick the SINGLE MOST ACCURATE scene-matched campaign on-screen text category & verbatim line.
 */
export async function selectCampaignOnScreenTextWithGeminiVision(params: {
  brief: CampaignBriefSpec;
  contactSheetJpeg: Buffer | null;
  clipTitle: string;
  transcriptText: string;
  clipIndex: number;
  usedLines?: string[];
}): Promise<{ text: string; category: string } | null> {
  const { brief, contactSheetJpeg, clipTitle, transcriptText, clipIndex, usedLines = [] } = params;
  const fallback = selectBestCampaignOnScreenLine({
    brief,
    sceneContextText: `${clipTitle} ${transcriptText}`,
    clipIndex,
    usedLines: new Set(usedLines),
  });
  if (!brief.onScreenTextRequired || brief.onScreenTextCategories.length === 0) {
    return fallback;
  }

  const clients = getOrderedGeminiClients();
  if (clients.length === 0 || !contactSheetJpeg || contactSheetJpeg.length < 1000) {
    return fallback;
  }

  const visionModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-helium'] as const;
  const now = Date.now();
  const available = visionModels.filter((m) => (modelCooldownUntil.get(`vision:${m}`) ?? 0) <= now);
  if (available.length === 0) return fallback;

  const catalog = brief.onScreenTextCategories
    .map(
      (cat, idx) =>
        `[${idx}] CATEGORY: ${cat.category}${cat.sceneCue ? ` (Visual Cue: ${cat.sceneCue})` : ''}\n` +
        cat.lines.map((l, li) => `   - (${li}) "${l}"`).join('\n')
    )
    .join('\n');

  const prompt = `You are a senior short-form campaign compliance editor.
Inspect these chronological video frames from ONE short reel and choose the SINGLE BEST visually-accurate on-screen text line from the campaign's approved list below.

CLIP CONTEXT:
- Clip title: "${clipTitle}"
- Spoken words (if any): "${transcriptText.slice(0, 300)}"
${usedLines.length > 0 ? `- Already used on other reels (prefer a fresh unused line ONLY if it still accurately matches these frames!): ${usedLines.join(' | ')}` : ''}

APPROVED CAMPAIGN ON-SCREEN TEXT CATEGORIES & EXACT LINES:
${catalog}

STRICT VISUAL MATCHING RULES:
1. First write "visualObservation": describe objectively what you ACTUALLY SEE across the majority of the frames (people, outfits, props, fighting/combat, stage/singing, city streets/architecture, cinematic reveal).
2. Match your visualObservation directly to the category Visual Cue! NEVER pick a stage/music line if nobody is performing on a stage; NEVER pick a combat line if nobody is fighting; NEVER pick a specific character line unless that character clearly appears on screen!
3. Return exact categoryIndex (0..${brief.onScreenTextCategories.length - 1}) and exact line verbatim from that category's list.`;

  const base64Img = contactSheetJpeg.toString('base64');

  for (const { entry, client } of clients) {
    for (const model of available) {
      try {
        const response = await withTimeout(
          client.models.generateContent({
            model,
            contents: {
              parts: [
                { inlineData: { mimeType: 'image/jpeg', data: base64Img } },
                { text: prompt },
              ],
            },
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  visualObservation: { type: Type.STRING },
                  categoryIndex: { type: Type.INTEGER },
                  category: { type: Type.STRING },
                  line: { type: Type.STRING },
                },
                required: ['visualObservation', 'category', 'line'],
              },
            },
          }),
          13_000,
          `Vision campaign line ${model} (${entry.label})`
        );
        modelCooldownUntil.delete(`vision:${model}`);
        geminiKeyPool.markKeyHealthy(entry.id);
        const parsed = parseLooseJson<{
          visualObservation?: string;
          categoryIndex?: number;
          category?: string;
          line?: string;
        }>((response.text ?? '{}').trim(), {});
        const pickedLine = String(parsed.line || '').trim().replace(/^["“”']|["“”']$/g, '');
        const pickedCategory = String(parsed.category || '').trim();

        // Validate against approved campaign catalog to guarantee 100% verbatim compliance
        const matchedCat =
          (Number.isInteger(parsed.categoryIndex) &&
            brief.onScreenTextCategories[parsed.categoryIndex as number]) ||
          brief.onScreenTextCategories.find(
            (c) => c.category.toLowerCase() === pickedCategory.toLowerCase()
          );
        const exactApproved = brief.onScreenTextCategories
          .flatMap((c) => c.lines.map((l) => ({ cat: c.category, line: l })))
          .find((item) => item.line.toLowerCase() === pickedLine.toLowerCase());

        if (exactApproved) {
          return { text: exactApproved.line, category: exactApproved.cat };
        }
        if (matchedCat && matchedCat.lines.length > 0) {
          const unused = matchedCat.lines.find((l) => !usedLines.includes(l));
          return { text: unused || matchedCat.lines[0], category: matchedCat.category };
        }
        if (pickedLine.length >= 6) {
          return {
            text: pickedLine,
            category: pickedCategory || brief.onScreenTextCategories[0].category,
          };
        }
      } catch (err) {
        if (isRateLimitOrKeyQuotaError(err)) {
          geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
          break;
        }
        modelCooldownUntil.set(`vision:${model}`, Date.now() + 90_000);
        if (!isQuotaOrTransientError(err)) return fallback;
      }
    }
  }

  return fallback;
}

/**
 * Multimodal Visual Scene Discovery for cinematic trailers, raw gameplay, or music-driven videos
 * that have little or no spoken dialogue. Inspects a 3x3 timestamped contact sheet across the full
 * video and discovers distinct, complete standalone scenes with exact start/end timestamps.
 */
export async function discoverVisualScenesWithGeminiVision(params: {
  contactSheetJpeg: Buffer | null;
  videoTitle: string;
  videoDuration: number;
  clipPrompt: string;
  campaignBrief?: CampaignBriefSpec | null;
  targetClipLength: 'auto' | '10-30' | '30-60' | '60-90';
  maxClips: number;
  sceneCutTimestamps?: number[];
}): Promise<DetectedClipCandidate[]> {
  const {
    contactSheetJpeg,
    videoTitle,
    videoDuration,
    clipPrompt,
    campaignBrief,
    targetClipLength,
    maxClips,
    sceneCutTimestamps = [],
  } = params;

  const minDur =
    targetClipLength === '10-30'
      ? 10
      : targetClipLength === '30-60'
        ? 24
        : targetClipLength === '60-90'
          ? 45
          : 12;
  const maxDur =
    targetClipLength === '10-30'
      ? 26
      : targetClipLength === '30-60'
        ? 52
        : targetClipLength === '60-90'
          ? 85
          : 28;
  const safeCount = Math.max(1, Math.min(maxClips, Math.max(1, Math.floor(videoDuration / Math.max(10, minDur)))));

  const buildDeterministicVisualScenes = (): DetectedClipCandidate[] => {
    const out: DetectedClipCandidate[] = [];
    const span = videoDuration / safeCount;
    const cuts = [...sceneCutTimestamps].sort((a, b) => a - b);

    const snapToCut = (t: number, lo: number, hi: number): number => {
      let best = t;
      let bestDist = 2.8;
      for (const c of cuts) {
        if (c >= lo && c <= hi) {
          const d = Math.abs(c - t);
          if (d < bestDist) {
            bestDist = d;
            best = c;
          }
        }
      }
      return Number(Math.max(0, Math.min(videoDuration, best)).toFixed(2));
    };

    for (let i = 0; i < safeCount; i++) {
      const rawStart = i * span;
      const startTime = i === 0 ? 0 : snapToCut(rawStart, Math.max(0, rawStart - 2.5), Math.min(videoDuration - minDur, rawStart + 2.5));
      const idealEnd = Math.min(videoDuration, startTime + Math.min(maxDur, Math.max(minDur, span - 0.5)));
      const endTime =
        i === safeCount - 1
          ? Number(Math.min(videoDuration, startTime + maxDur).toFixed(2))
          : snapToCut(idealEnd, Math.min(videoDuration, startTime + minDur), Math.min(videoDuration, startTime + maxDur));
      if (endTime - startTime < 6) continue;

      const catMatch = campaignBrief?.onScreenTextCategories[i % Math.max(1, campaignBrief.onScreenTextCategories.length)];
      const sceneLabel = catMatch ? `${catMatch.category} Highlight` : `Scene ${i + 1}`;
      const strengthScore = computeClipStrengthScore({
        hookStrength: 17,
        contextClarity: 13,
        valuePayoff: 17,
        curiosityEmotion: 9,
        visualInterest: 9,
        speechPacing: 8,
        audienceRelevance: 9,
        platformSuitability: 5,
      });

      out.push({
        title: `${videoTitle.slice(0, 42)} — ${sceneLabel}`.slice(0, 88),
        hookLine: catMatch?.lines[0] || `Cinematic ${sceneLabel} from ${videoTitle.slice(0, 48)}`,
        rationale: `Complete visual scene (${startTime.toFixed(1)}s–${endTime.toFixed(1)}s) aligned to camera cut boundaries.`,
        socialCaption: `${videoTitle.slice(0, 70)} — ${sceneLabel}`,
        hashtags: ['#Shorts', '#Reels', '#Gaming', '#Trailer'],
        startTime,
        endTime,
        viralityScore: strengthScore.total,
        breakdown: strengthScoreToLegacyBreakdown(strengthScore),
        category: i === 0 ? 'opening-hook' : 'emotional-moment',
        strengthScore,
        narrativeArc: `Visual opening beat -> Action build -> Clean scene resolution.`,
        endingCta: 'Follow for more highlights.',
        emphasisWords: [],
        musicMood: 'none',
        generatedBy: 'local-editorial-engine',
      });
    }
    return out;
  };

  const clients = getOrderedGeminiClients();
  if (clients.length === 0 || !contactSheetJpeg || contactSheetJpeg.length < 1000) {
    return buildDeterministicVisualScenes();
  }

  const visionModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-helium'] as const;
  const now = Date.now();
  const available = visionModels.filter((m) => (modelCooldownUntil.get(`vision:${m}`) ?? 0) <= now);
  if (available.length === 0) return buildDeterministicVisualScenes();

  const cellTimestamps = Array.from({ length: 9 }, (_, i) =>
    Number((((i + 0.5) / 9) * videoDuration).toFixed(1))
  );

  const briefNotes = campaignBrief
    ? `\nCAMPAIGN BRIEF REQUIREMENTS:\n${[campaignBrief.summary, ...campaignBrief.customRules].filter(Boolean).join('\n')}\nAvailable On-Screen Categories: ${campaignBrief.onScreenTextCategories.map((c) => `${c.category} (${c.sceneCue})`).join('; ')}`
    : '';

  const prompt = `You are a SENIOR SHORT-FORM TRAILER & CINEMATIC REELS EDITOR.
This 3x3 contact sheet shows 9 chronological frames spanning a ${videoDuration.toFixed(1)}s video titled "${videoTitle}":
Row 1: ${cellTimestamps[0]}s | ${cellTimestamps[1]}s | ${cellTimestamps[2]}s
Row 2: ${cellTimestamps[3]}s | ${cellTimestamps[4]}s | ${cellTimestamps[5]}s
Row 3: ${cellTimestamps[6]}s | ${cellTimestamps[7]}s | ${cellTimestamps[8]}s
${sceneCutTimestamps.length > 0 ? `Detected FFmpeg visual scene cuts (seconds): ${sceneCutTimestamps.slice(0, 30).map((t) => t.toFixed(1)).join(', ')}` : ''}
User prompt: "${clipPrompt || 'Pick the strongest complete standalone visual moments for vertical reels.'}"${briefNotes}

Select ${safeCount} DISTINCT, NON-OVERLAPPING, COMPLETE standalone scenes (duration ${minDur}s to ${maxDur}s each) aligned to clean visual cuts (never half-half across two reels!).
Return JSON array with title, hookLine, rationale, socialCaption, seoTitle, seoDescription, seoTags, hashtags, viralVerdict, startTime, endTime, category, and 100-pt rubric integers.`;

  for (const { entry, client } of clients) {
    for (const model of available) {
      try {
        const response = await withTimeout(
          client.models.generateContent({
            model,
            contents: {
              parts: [
                { inlineData: { mimeType: 'image/jpeg', data: contactSheetJpeg.toString('base64') } },
                { text: prompt },
              ],
            },
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    hookLine: { type: Type.STRING },
                    rationale: { type: Type.STRING },
                    socialCaption: { type: Type.STRING },
                    seoTitle: { type: Type.STRING },
                    seoDescription: { type: Type.STRING },
                    seoTags: { type: Type.ARRAY, items: { type: Type.STRING } },
                    hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
                    viralVerdict: { type: Type.STRING },
                    category: { type: Type.STRING },
                    startTime: { type: Type.NUMBER },
                    endTime: { type: Type.NUMBER },
                    hookStrength: { type: Type.INTEGER },
                    contextClarity: { type: Type.INTEGER },
                    valuePayoff: { type: Type.INTEGER },
                    curiosityEmotion: { type: Type.INTEGER },
                    visualInterest: { type: Type.INTEGER },
                    speechPacing: { type: Type.INTEGER },
                    audienceRelevance: { type: Type.INTEGER },
                    platformSuitability: { type: Type.INTEGER },
                  },
                  required: ['title', 'hookLine', 'rationale', 'startTime', 'endTime'],
                },
              },
            },
          }),
          16_000,
          `Vision scene discovery ${model} (${entry.label})`
        );
        modelCooldownUntil.delete(`vision:${model}`);
        geminiKeyPool.markKeyHealthy(entry.id);

        const parsed = parseLooseJson<Array<Record<string, unknown>>>(
          (response.text ?? '[]').trim(),
          []
        );
        const mapped: DetectedClipCandidate[] = [];
        for (const item of parsed) {
          const s = Math.max(0, Math.min(videoDuration - 6, Number(item.startTime) || 0));
          let e = Number(item.endTime) || s + minDur;
          if (e - s < minDur) e = Math.min(videoDuration, s + minDur);
          if (e - s > maxDur) e = s + maxDur;
          e = Math.min(videoDuration, e);
          if (e - s < 6) continue;

          const strengthScore = computeClipStrengthScore({
            hookStrength: Number(item.hookStrength) || 17,
            contextClarity: Number(item.contextClarity) || 13,
            valuePayoff: Number(item.valuePayoff) || 17,
            curiosityEmotion: Number(item.curiosityEmotion) || 9,
            visualInterest: Number(item.visualInterest) || 9,
            speechPacing: Number(item.speechPacing) || 8,
            audienceRelevance: Number(item.audienceRelevance) || 9,
            platformSuitability: Number(item.platformSuitability) || 5,
          });

          mapped.push({
            title: String(item.title || videoTitle).slice(0, 90),
            hookLine: String(item.hookLine || item.title || '').slice(0, 160),
            rationale: String(item.rationale || strengthScore.explanation).slice(0, 260),
            socialCaption: String(item.socialCaption || item.title || videoTitle).slice(0, 280),
            seoTitle: item.seoTitle ? String(item.seoTitle).slice(0, 96) : undefined,
            seoDescription: item.seoDescription ? String(item.seoDescription).slice(0, 560) : undefined,
            seoTags: Array.isArray(item.seoTags) ? item.seoTags.map(String).slice(0, 12) : undefined,
            viralVerdict: item.viralVerdict ? String(item.viralVerdict).slice(0, 180) : undefined,
            hashtags: Array.isArray(item.hashtags)
              ? item.hashtags.map((h) => (String(h).startsWith('#') ? String(h) : `#${String(h)}`)).slice(0, 8)
              : ['#Shorts', '#Reels'],
            startTime: Number(s.toFixed(2)),
            endTime: Number(e.toFixed(2)),
            viralityScore: strengthScore.total,
            breakdown: strengthScoreToLegacyBreakdown(strengthScore),
            category: normalizeClipCategory(String(item.category || 'opening-hook')),
            strengthScore,
            musicMood: 'none',
            generatedBy: 'gemini-senior-editor',
          });
        }

        if (mapped.length > 0) return mapped;
      } catch (err) {
        if (isRateLimitOrKeyQuotaError(err)) {
          geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
          break;
        }
        modelCooldownUntil.set(`vision:${model}`, Date.now() + 90_000);
        if (!isQuotaOrTransientError(err)) return buildDeterministicVisualScenes();
      }
    }
  }

  return buildDeterministicVisualScenes();
}

/**
 * Extracts grounded web citation sources from an Interactions API response (`url_citation` annotations).
 */
function extractWebCitationsFromInteraction(interaction: unknown): WebCitationSource[] {
  const seen = new Set<string>();
  const sources: WebCitationSource[] = [];
  if (!interaction || typeof interaction !== 'object') return sources;

  const maybeSteps = (interaction as { steps?: Array<Record<string, unknown>> }).steps;
  const maybeOutputs = (interaction as { outputs?: Array<Record<string, unknown>> }).outputs;
  const inspectBlocks = (blocks: unknown) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> };
      if (b.type === 'text' && Array.isArray(b.annotations)) {
        for (const ann of b.annotations) {
          if (ann?.type === 'url_citation' && ann.url && /^https?:\/\//i.test(ann.url)) {
            const key = ann.url.trim();
            if (!seen.has(key)) {
              seen.add(key);
              sources.push({
                url: key,
                title: ann.title?.trim() || undefined,
              });
            }
          }
        }
      }
    }
  };

  if (Array.isArray(maybeSteps)) {
    for (const step of maybeSteps) {
      if (step?.type === 'model_output') {
        inspectBlocks(step.content);
      }
    }
  }
  inspectBlocks(maybeOutputs);
  return sources.slice(0, 10);
}

function parseLooseJson<T>(rawText: string, fallback: T): T {
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return fallback;
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr >= 0 && lastArr > firstArr && (firstObj < 0 || firstArr < firstObj)) {
      try {
        return JSON.parse(cleaned.slice(firstArr, lastArr + 1)) as T;
      } catch {
        // fall through
      }
    }
    if (firstObj >= 0 && lastObj > firstObj) {
      try {
        return JSON.parse(cleaned.slice(firstObj, lastObj + 1)) as T;
      } catch {
        // fall through
      }
    }
    return fallback;
  }
}

function parseLooseJsonObject<T>(rawText: string): T | null {
  const parsed = parseLooseJson<T | null>(rawText, null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

/**
 * Runs a Gemini Interactions API call with Google Search (and optional URL Context) grounding,
 * rotating across the configured key pool safely.
 */
async function runGroundedWebInteraction(params: {
  prompt: string;
  includeUrlContext?: boolean;
  timeoutMs?: number;
}): Promise<{ text: string; sources: WebCitationSource[]; usedWebSearch: boolean }> {
  const clients = getOrderedGeminiClients();
  const tools: Array<{ type: 'google_search' } | { type: 'url_context' }> = [
    { type: 'google_search' },
  ];
  if (params.includeUrlContext) {
    tools.push({ type: 'url_context' });
  }
  const models = ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;

  let lastErr: unknown = null;
  for (const { entry, client } of clients) {
    for (const model of models) {
      try {
        const interactionsApi = (client as unknown as {
          interactions?: {
            create: (args: Record<string, unknown>) => Promise<{ output_text?: string }>;
          };
        }).interactions;

        if (!interactionsApi?.create) {
          throw new Error('Interactions API unavailable in SDK client.');
        }

        const interaction = await withTimeout(
          interactionsApi.create({
            model,
            input: params.prompt,
            tools,
            store: false,
          }),
          params.timeoutMs ?? 28_000,
          `Web-grounded ${model} (${entry.label})`
        );

        const text = String(interaction?.output_text ?? '').trim();
        if (!text) continue;
        const sources = extractWebCitationsFromInteraction(interaction);
        geminiKeyPool.markKeyHealthy(entry.id);
        return { text, sources, usedWebSearch: true };
      } catch (err) {
        lastErr = err;
        if (isRateLimitOrKeyQuotaError(err)) {
          geminiKeyPool.markKeyRateLimited(entry.id, 65_000);
          break;
        }
      }
    }
  }

  // Fallback to standard generateContent without live search if Interactions API unavailable/quota
  if (clients.length > 0) {
    for (const { entry, client } of clients) {
      try {
        const res = await withTimeout(
          client.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: params.prompt,
          }),
          18_000,
          `SEO/research fallback (${entry.label})`
        );
        const text = (res.text ?? '').trim();
        if (text) {
          geminiKeyPool.markKeyHealthy(entry.id);
          return { text, sources: [], usedWebSearch: false };
        }
      } catch (err) {
        lastErr = err;
      }
    }
  }

  if (lastErr) {
    console.warn('[gemini:web-research] falling back locally:', (lastErr as Error)?.message ?? lastErr);
  }
  return { text: '', sources: [], usedWebSearch: false };
}

/**
 * Analyzes the actual clip video transcript + title + framing context AND researches LIVE
 * YouTube Shorts + Instagram Reels trends via Google Search to produce a high-viral-potential
 * dual-platform SEO pack with grounded web citations.
 */
export async function researchAndBuildViralSeoWithWeb(params: {
  clip: Clip;
  project: Project;
}): Promise<ReelSeoPack> {
  const { clip, project } = params;
  const commonMetrics = {
    onScreenText: clip.onScreenText,
    endingCta: clip.editPlan?.endingCta,
    hookEnabled: clip.hookConfig?.enabled,
    hookScore: clip.hookConfig?.score,
    zoomKeyframeCount: clip.editPlan?.zoomKeyframes?.length ?? 0,
    savedSecondsByCutting: clip.editPlan?.savedSecondsByCutting ?? 0,
  };
  const basePack = buildSeoPackForClip({
    title: clip.title,
    hookLine: clip.hookLine,
    projectTitle: project.title,
    transcriptExcerpt: clip.transcriptExcerpt,
    socialCaption: clip.socialCaption,
    category: clip.category,
    viralityScore: clip.viralityScore,
    durationSec: clip.duration,
    ...commonMetrics,
  });

  if (!isGeminiConfigured()) {
    return {
      ...basePack,
      webResearch: {
        researchedAt: new Date().toISOString(),
        engine: 'local-engine',
        trendInsights: [
          'Optimized with local Tier-1 US/CA/UK YouTube Shorts + Instagram Reels SEO & engagement rules.',
        ],
        viralPotentialScore: Math.max(55, Math.min(96, Math.round(basePack.shortsFeed?.shortsFeedScore || clip.viralityScore || 78))),
        viralScoreRationale: 'Scored locally from hook urgency, duration window, pattern interrupts, and transcript alignment.',
        sources: [],
      },
    };
  }

  const prompt = `You are a viral short-form growth strategist with live web search.
Research CURRENT trending topics, high-performing search keywords, and algorithm tactics on BOTH YouTube Shorts and Instagram Reels for this exact video clip (targeting Tier-1 USA, Canada, and UK audiences).

VIDEO CONTEXT:
- Source Video Title: "${project.title}"
- Clip Title: "${clip.title}"
- Clip Hook: "${clip.hookLine}"
- On-Screen Text: "${clip.onScreenText || 'None'}"
- Duration: ${clip.duration.toFixed(1)}s
- Category: ${clip.category || 'highlight'}
- Visual Framing: ${clip.reframe?.framingSummary || clip.reframe?.layoutMode || 'vertical 9:16'}
- Transcript Excerpt: "${(clip.transcriptExcerpt || clip.hookLine).slice(0, 1200)}"
${project.campaignBrief?.rawInstructions ? `- Campaign Rules (MUST RESPECT): ${project.campaignBrief.rawInstructions.slice(0, 400)}` : ''}

${buildDualPlatformAlgorithmPromptBlock({ videoTitle: project.title, clipPrompt: project.clipPrompt })}

Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "viralPotentialScore": number (0-100),
  "viralScoreRationale": "1 concise sentence explaining why this angle performs on YT Shorts Feed + IG Reels",
  "viralVerdict": "1 punchy sentence verdict",
  "trendInsights": ["2 to 4 crisp actionable insights grounded in current search/trends"],
  "pinnedComment": "1 polarizing or debate-sparking comment question to pin in the 1st hour for reply velocity",
  "engagementTriggers": {
    "commentPrompt": "1 debate question for YT/IG comments",
    "dmSharePrompt": "1 natural IG DM-share nudge (Send this to...)",
    "savePrompt": "1 high-utility Save/Bookmark prompt"
  },
  "youtube": {
    "seoTitle": "curiosity-gap title <=60 chars with primary search keyword front-loaded in US/CA/UK English",
    "seoDescription": "search-indexed description mirroring spoken/on-screen keywords + debate CTA (max 450 chars)",
    "seoTags": ["8 to 12 long-tail English search tags"],
    "hashtags": ["4 to 5 focused niche hashtags plus #Shorts — NO #fyp/#viral"]
  },
  "instagram": {
    "captionHook": "scroll-stopping first line strictly <=120 chars before ...more",
    "caption": "complete IG Reels caption with hook, spoken-aligned keywords for IG Search, DM-share/save CTA, and 3-5 niche hashtags",
    "keywords": ["6 to 8 natural IG Reels search keywords"],
    "hashtags": ["3 to 5 focused niche hashtags — NO #fyp/#viral/#explorepage"],
    "audioTip": "1 short tip about pacing/trending audio (respecting original-audio rules if any)",
    "postingWindow": "best US/CA/UK overlap time window"
  }
}`;

  const result = await runGroundedWebInteraction({
    prompt,
    includeUrlContext: false,
    timeoutMs: 32_000,
  });

  if (!result.text) {
    return {
      ...basePack,
      webResearch: {
        researchedAt: new Date().toISOString(),
        engine: 'local-engine',
        trendInsights: ['Web SEO search unavailable temporarily; kept optimized dual-platform pack.'],
        viralPotentialScore: Math.max(55, Math.min(96, Math.round(basePack.shortsFeed?.shortsFeedScore || clip.viralityScore || 78))),
        viralScoreRationale: basePack.viralVerdict,
        sources: [],
      },
    };
  }

  interface AiDualSeoJson {
    viralPotentialScore?: number;
    viralScoreRationale?: string;
    viralVerdict?: string;
    trendInsights?: string[];
    pinnedComment?: string;
    engagementTriggers?: Partial<EngagementTriggers>;
    youtube?: {
      seoTitle?: string;
      seoDescription?: string;
      seoTags?: string[];
      hashtags?: string[];
    };
    instagram?: {
      captionHook?: string;
      caption?: string;
      keywords?: string[];
      hashtags?: string[];
      audioTip?: string;
      postingWindow?: string;
    };
  }

  const parsed = parseLooseJsonObject<AiDualSeoJson>(result.text);
  const score = Math.max(
    45,
    Math.min(99, Math.round(Number(parsed?.viralPotentialScore) || clip.viralityScore || 82))
  );

  return buildSeoPackForClip({
    title: clip.title,
    hookLine: clip.hookLine,
    projectTitle: project.title,
    transcriptExcerpt: clip.transcriptExcerpt,
    socialCaption: clip.socialCaption,
    category: clip.category,
    viralityScore: score,
    durationSec: clip.duration,
    ...commonMetrics,
    aiSeoTitle: parsed?.youtube?.seoTitle,
    aiSeoDescription: parsed?.youtube?.seoDescription,
    aiSeoTags: Array.isArray(parsed?.youtube?.seoTags) ? parsed!.youtube!.seoTags : undefined,
    aiHashtags: Array.isArray(parsed?.youtube?.hashtags) ? parsed!.youtube!.hashtags : undefined,
    aiViralVerdict: parsed?.viralVerdict,
    aiPinnedComment: parsed?.pinnedComment,
    aiEngagementTriggers: parsed?.engagementTriggers,
    aiInstagram: parsed?.instagram,
    tier1PostingWindow: parsed?.instagram?.postingWindow,
    webResearch: {
      researchedAt: new Date().toISOString(),
      engine: result.usedWebSearch ? 'gemini-web-search' : 'ai-transcript-analysis',
      trendInsights: Array.isArray(parsed?.trendInsights)
        ? parsed!.trendInsights.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
        : [],
      viralPotentialScore: score,
      viralScoreRationale: String(parsed?.viralScoreRationale || parsed?.viralVerdict || basePack.viralVerdict).slice(0, 220),
      sources: result.sources,
    },
  });
}

/**
 * Gives the Clip Editor live web access (Google Search + optional URL Context) to research
 * trending hooks, editing designs, algorithm shifts, SEO keywords, or fact-checking for the clip.
 */
export async function researchEditorTopicWithWeb(params: {
  clip: Clip;
  project: Project;
  query: string;
  focus: EditorWebResearchFocus;
  referenceUrls?: string[];
}): Promise<EditorWebResearchResult> {
  const cleanQuery = params.query.trim();
  const safeUrls = (params.referenceUrls ?? [])
    .map((u) => u.trim())
    .filter((u) => isSafeExternalHttpUrl(u))
    .slice(0, 3);

  const fallback: EditorWebResearchResult = {
    query: cleanQuery,
    focus: params.focus,
    researchedAt: new Date().toISOString(),
    summary:
      'Live web research is currently unavailable — configure a Gemini API key or retry in a moment.',
    recommendations: [
      'Open directly on the highest-stakes sentence or reaction inside the first 1.5 seconds.',
      'Pair a concise curiosity-gap hook headline with clear, natural broadcast voice audio.',
      'For Instagram Reels, keep the caption hook under 125 chars and focus on 3-5 niche hashtags.',
    ],
    sources: [],
    engine: 'fallback',
  };

  if (!isGeminiConfigured() || !cleanQuery) return fallback;

  const focusGuide: Record<EditorWebResearchFocus, string> = {
    hooks: 'Focus on scroll-stopping 0–3s hook patterns, curiosity loops, pattern interrupts, and viral opening lines.',
    trends: 'Focus on CURRENT viral trends, audience psychology, and what is working right now on YouTube Shorts & Instagram Reels in US/CA/UK.',
    seo: 'Focus on high-intent searchable keywords, YouTube Shorts title/tag strategy, and Instagram Reels caption SEO & niche hashtags.',
    'edit-design': 'Focus on pro short-form editing craft: pacing, typography, hook banner styling, audio clarity, framing, and retention cuts.',
    general: 'Answer thoroughly with actionable advice tailored to this specific clip and short-form video growth.',
  };

  const prompt = `You are an elite short-form video editor and viral growth researcher with live web access.
Use Google Search${safeUrls.length > 0 ? ' and the provided reference URL(s)' : ''} to answer the editor's request thoroughly and accurately for this clip.

CLIP CONTEXT:
- Source Title: "${params.project.title}"
- Clip Title: "${params.clip.title}"
- Hook Line: "${params.clip.hookLine}"
- Transcript Snippet: "${(params.clip.transcriptExcerpt || '').slice(0, 900)}"
- User/Campaign Rules: "${(params.project.campaignInstructions || params.project.clipPrompt || 'None').slice(0, 350)}"
${safeUrls.length > 0 ? `- Reference URLs to inspect: ${safeUrls.join(', ')}` : ''}

EDITOR REQUEST (${params.focus.toUpperCase()}):
"${cleanQuery}"
${focusGuide[params.focus]}

Return ONLY valid JSON (no markdown fences):
{
  "summary": "2-3 crisp sentences summarizing the best grounded findings",
  "recommendations": ["3 to 5 specific actionable takeaways"],
  "hookIdeas": ["3 punchy ready-to-use hook headlines (<=46 chars each)"],
  "seoKeywords": ["5 to 8 high-value search keywords/hashtags"],
  "editTips": ["2 to 4 concrete visual/audio/pacing design tips"]
}`;

  const result = await runGroundedWebInteraction({
    prompt,
    includeUrlContext: safeUrls.length > 0,
    timeoutMs: 32_000,
  });

  if (!result.text) return fallback;

  interface AiResearchJson {
    summary?: string;
    recommendations?: string[];
    hookIdeas?: string[];
    seoKeywords?: string[];
    editTips?: string[];
  }
  const parsed = parseLooseJsonObject<AiResearchJson>(result.text);

  return {
    query: cleanQuery,
    focus: params.focus,
    researchedAt: new Date().toISOString(),
    summary: String(parsed?.summary || result.text.slice(0, 480)).trim(),
    recommendations: Array.isArray(parsed?.recommendations)
      ? parsed!.recommendations.map((x) => String(x).trim()).filter(Boolean).slice(0, 5)
      : [result.text.slice(0, 220)],
    hookIdeas: Array.isArray(parsed?.hookIdeas)
      ? parsed!.hookIdeas.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
      : [],
    seoKeywords: Array.isArray(parsed?.seoKeywords)
      ? parsed!.seoKeywords.map((x) => String(x).trim()).filter(Boolean).slice(0, 10)
      : [],
    editTips: Array.isArray(parsed?.editTips)
      ? parsed!.editTips.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
      : [],
    sources: result.sources,
    engine: result.usedWebSearch ? 'gemini-web-search' : 'fallback',
  };
}

/**
 * Designs a smart, pro-editor retention hook tailored to the clip's transcript & visual framing.
 * Strictly respects EditingPolicy (never emits a hook overlay if user instructions forbid it).
 */
export async function designSmartHookWithGemini(params: {
  clip: Clip;
  project: Project;
  preferredArchetype?: HookArchetype;
  editingPolicy?: EditingPolicy | null;
}): Promise<HookDesignConfig> {
  const { clip, project, preferredArchetype, editingPolicy } = params;
  const fallback = buildSmartHookConfig({
    title: clip.title,
    hookLine: clip.hookLine,
    category: clip.category,
    clipDurationSec: clip.duration,
    accentColor: clip.captionStyle.highlightColor || '#FACC15',
    preferredArchetype,
    editingPolicy,
  });

  if ((editingPolicy && !editingPolicy.allowHookBanner) || !isGeminiConfigured()) {
    return fallback;
  }

  const prompt = `You are a viral short-form hook specialist for YouTube Shorts & Instagram Reels.
Design the single highest-retention opening hook overlay (0–3s) for this clip.

CLIP:
- Title: "${clip.title}"
- Spoken/Transcript Excerpt: "${(clip.transcriptExcerpt || clip.hookLine).slice(0, 900)}"
- Category: ${clip.category || 'highlight'}
- Duration: ${clip.duration.toFixed(1)}s
- Layout: ${clip.reframe?.layoutMode || 'auto-track'}
${project.campaignBrief?.rawInstructions ? `- Campaign Rules: ${project.campaignBrief.rawInstructions.slice(0, 280)}` : ''}

Pick the best archetype from:
- "pattern-interrupt-title" (eyebrow + bold headline with 1 contrast accent word)
- "split-kinetic-slam" (high-energy staggered 2-line slam)
- "bold-question-card" (curiosity-loop question)
- "cold-open-teaser" (flash a peak reaction offset before snapping back)
- "minimal-cinematic" (clean editorial label)

Return ONLY valid JSON:
{
  "archetype": "${preferredArchetype && preferredArchetype !== 'none' ? preferredArchetype : 'pattern-interrupt-title'}",
  "eyebrow": "2-4 word punchy uppercase badge (e.g. WAIT FOR IT)",
  "headline": "4-8 word curiosity-gap headline <=46 chars, ZERO emojis, NO hashtags",
  "accentWord": "single highest-contrast word from headline",
  "durationSec": number (2.0 to 3.4),
  "teaserStartOffset": number or null (relative second of peak reaction if cold-open-teaser)
}`;

  try {
    const raw = await runGroundedWebInteraction({ prompt, timeoutMs: 18_000 });
    const parsed = parseLooseJsonObject<{
      archetype?: HookArchetype;
      eyebrow?: string;
      headline?: string;
      accentWord?: string;
      durationSec?: number;
      teaserStartOffset?: number | null;
    }>(raw.text);

    if (!parsed?.headline?.trim()) return fallback;
    const validArch: HookArchetype[] = [
      'pattern-interrupt-title',
      'split-kinetic-slam',
      'bold-question-card',
      'cold-open-teaser',
      'minimal-cinematic',
    ];
    const chosenArch: HookArchetype =
      preferredArchetype && preferredArchetype !== 'none'
        ? preferredArchetype
        : parsed.archetype && validArch.includes(parsed.archetype)
          ? parsed.archetype
          : fallback.archetype;
    const headline = parsed.headline.trim().slice(0, 48);
    const eyebrow = (parsed.eyebrow || fallback.eyebrow || 'WAIT FOR IT').trim().toUpperCase().slice(0, 26);
    const accentWord = (parsed.accentWord || selectHookAccentWord(headline)).trim();
    const durationSec = Math.max(1.8, Math.min(3.6, Number(parsed.durationSec) || fallback.durationSec));
    const scored = scoreHookStrength({ headline, eyebrow, archetype: chosenArch });
    const safeTeaser =
      chosenArch === 'cold-open-teaser' &&
      typeof parsed.teaserStartOffset === 'number' &&
      parsed.teaserStartOffset >= 2 &&
      parsed.teaserStartOffset <= Math.max(2, clip.duration - 2.5)
        ? Number(parsed.teaserStartOffset.toFixed(2))
        : fallback.teaserStartOffset;

    return {
      ...fallback,
      enabled: true,
      archetype: chosenArch,
      eyebrow,
      headline,
      accentWord,
      durationSec,
      teaserStartOffset: safeTeaser,
      teaserDurationSec: safeTeaser ? 1.1 : undefined,
      score: scored.score,
      rationale: scored.rationale,
    };
  } catch {
    return fallback;
  }
}



