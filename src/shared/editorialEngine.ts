import { buildWordTimings, sliceTranscriptForRange } from './clipLogic.ts';
import { trimHeadlineToWholeWords } from './cinematicCover.ts';
import { sanitizeSubtitleText } from './subtitleCleanup.ts';
import { mapTranslatedTextToWordTimings } from './subtitleSync.ts';
import { transliterateToEnglishPronunciation } from './transliteration.ts';
import { buildAssHookLayer, buildSmartHookConfig } from './hookSystem.ts';
import type {
  AudioDesignConfig,
  AudioPauseInfo,
  BRollCue,
  BRollLibraryAsset,
  CaptionLanguageMode,
  CaptionPreset,
  CaptionStyle,
  ClipCategory,
  ClipStrengthRubric,
  ClipStrengthScore,
  EditDecisionList,
  EditingPolicy,
  HookDesignConfig,
  IntelligentCutSegment,
  MultimodalSignals,
  MusicMood,
  ReframeLayoutMode,
  SfxCue,
  TranscriptSegment,
  TranslatedCaptionSegment,
  ViralityBreakdown,
  WordTiming,
  ZoomKeyframe,
  ZoomMomentType,
} from './types.ts';

export const CLIP_CATEGORY_LABELS: Record<ClipCategory, string> = {
  'opening-hook': 'Opening Hook',
  'interesting-statement': 'Interesting Statement',
  'emotional-moment': 'Emotional Moment',
  'surprising-fact': 'Surprising Fact',
  storytelling: 'Storytelling',
  'qa-exchange': 'Q&A Exchange',
  'educational-insight': 'Educational Insight',
  'controversial-opinion': 'Controversial Opinion',
  'humorous-moment': 'Humorous Moment',
  'strong-conclusion': 'Strong Conclusion',
};

const VALID_CATEGORIES = new Set<ClipCategory>(Object.keys(CLIP_CATEGORY_LABELS) as ClipCategory[]);

export function normalizeClipCategory(raw?: string): ClipCategory {
  if (raw && VALID_CATEGORIES.has(raw as ClipCategory)) {
    return raw as ClipCategory;
  }
  const lower = (raw || '').toLowerCase();
  if (lower.includes('hook') || lower.includes('open')) return 'opening-hook';
  if (lower.includes('emot') || lower.includes('passion') || lower.includes('feel')) return 'emotional-moment';
  if (lower.includes('fact') || lower.includes('stat') || lower.includes('surpris') || lower.includes('new')) return 'surprising-fact';
  if (lower.includes('story') || lower.includes('narrat')) return 'storytelling';
  if (lower.includes('q&a') || lower.includes('question') || lower.includes('answer')) return 'qa-exchange';
  if (lower.includes('educat') || lower.includes('lesson') || lower.includes('how') || lower.includes('insight')) return 'educational-insight';
  if (lower.includes('controver') || lower.includes('hot') || lower.includes('debate')) return 'controversial-opinion';
  if (lower.includes('humor') || lower.includes('fun') || lower.includes('laugh')) return 'humorous-moment';
  if (lower.includes('conclu') || lower.includes('ending') || lower.includes('takeaway')) return 'strong-conclusion';
  return 'interesting-statement';
}

function clampInt(val: number, min: number, max: number): number {
  const n = Number.isFinite(val) ? Math.round(val) : min;
  return Math.max(min, Math.min(max, n));
}

/**
 * Module 2: Explainable 100-point Clip Strength Scoring System
 * - Hook strength: 20
 * - Context and standalone clarity: 15
 * - Value and payoff: 20
 * - Curiosity and emotional impact: 10
 * - Visual interest: 10
 * - Speech clarity and pacing: 10
 * - Audience relevance: 10
 * - Platform and duration suitability: 5
 * Total = 100 minus any cross-clip repetition penalty.
 */
export function computeClipStrengthScore(
  rubric: Partial<ClipStrengthRubric>,
  repetitionPenalty = 0,
  repetitionNote: string | null = null,
  customExplanation?: string
): ClipStrengthScore {
  const hookStrength = clampInt(rubric.hookStrength ?? 16, 0, 20);
  const contextClarity = clampInt(rubric.contextClarity ?? 12, 0, 15);
  const valuePayoff = clampInt(rubric.valuePayoff ?? 16, 0, 20);
  const curiosityEmotion = clampInt(rubric.curiosityEmotion ?? 8, 0, 10);
  const visualInterest = clampInt(rubric.visualInterest ?? 8, 0, 10);
  const speechPacing = clampInt(rubric.speechPacing ?? 8, 0, 10);
  const audienceRelevance = clampInt(rubric.audienceRelevance ?? 8, 0, 10);
  const platformSuitability = clampInt(rubric.platformSuitability ?? 4, 0, 5);

  const rawTotal =
    hookStrength +
    contextClarity +
    valuePayoff +
    curiosityEmotion +
    visualInterest +
    speechPacing +
    audienceRelevance +
    platformSuitability;

  const penalty = clampInt(repetitionPenalty, 0, 30);
  const total = Math.max(1, Math.min(100, rawTotal - penalty));

  const strengths: string[] = [];
  if (hookStrength >= 16) strengths.push('strong opening hook');
  if (valuePayoff >= 16) strengths.push('clear payoff');
  if (contextClarity >= 12) strengths.push('standalone clarity');
  if (curiosityEmotion >= 8) strengths.push('emotional curiosity');
  if (speechPacing >= 8) strengths.push('tight pacing');

  const baseExpl =
    customExplanation?.trim() ||
    (strengths.length > 0
      ? `Scored ${rawTotal}/100 driven by ${strengths.slice(0, 3).join(', ')}.`
      : `Balanced ${rawTotal}/100 short-form highlight.`);

  const explanation =
    penalty > 0 && repetitionNote
      ? `${baseExpl} (-${penalty}pt repetition penalty: ${repetitionNote})`
      : baseExpl;

  return {
    hookStrength,
    contextClarity,
    valuePayoff,
    curiosityEmotion,
    visualInterest,
    speechPacing,
    audienceRelevance,
    platformSuitability,
    rawTotal,
    repetitionPenalty: penalty,
    repetitionNote: penalty > 0 ? repetitionNote : null,
    total,
    explanation,
  };
}

/**
 * Maps a 100-point ClipStrengthScore back to the legacy 4-metric ViralityBreakdown
 * so existing UI meters and sorting remain seamlessly consistent.
 */
export function strengthScoreToLegacyBreakdown(score: ClipStrengthScore): ViralityBreakdown {
  return {
    hook: clampInt((score.hookStrength / 20) * 99, 40, 99),
    flow: clampInt(((score.contextClarity + score.speechPacing) / 25) * 99, 40, 99),
    engagement: clampInt(((score.valuePayoff + score.curiosityEmotion) / 30) * 99, 40, 99),
    trend: clampInt(
      ((score.visualInterest + score.audienceRelevance + score.platformSuitability) / 25) * 99,
      40,
      99
    ),
  };
}

function tokenizeForSimilarity(text: string): Set<string> {
  const stop = new Set([
    'the',
    'and',
    'that',
    'this',
    'with',
    'from',
    'your',
    'have',
    'will',
    'they',
    'about',
    'into',
    'just',
    'like',
    'what',
    'when',
    'there',
    'their',
    'here',
    'very',
    'more',
  ]);
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) {
    if (b.has(t)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

export interface RepetitionScorableItem {
  title: string;
  transcriptText: string;
  startTime: number;
  endTime: number;
  strengthScore: ClipStrengthScore;
}

/**
 * Detects repetitive or heavily overlapping clips across a project and applies
 * transparent point penalties (-8 to -25 pts) to the lower-ranked duplicate.
 */
export function applyRepetitionPenalties<T extends RepetitionScorableItem>(items: T[]): T[] {
  if (items.length <= 1) return items;

  // Higher raw score keeps priority; lower-scoring duplicates receive penalties
  const ordered = items
    .map((item, idx) => ({ item, idx, tokens: tokenizeForSimilarity(`${item.title} ${item.transcriptText}`) }))
    .sort((a, b) => b.item.strengthScore.rawTotal - a.item.strengthScore.rawTotal);

  const penalties = new Map<number, { pts: number; note: string }>();

  for (let i = 1; i < ordered.length; i++) {
    const cur = ordered[i];
    let maxPenalty = 0;
    let note = '';

    for (let j = 0; j < i; j++) {
      const prev = ordered[j];
      const overlapSec = Math.max(
        0,
        Math.min(cur.item.endTime, prev.item.endTime) - Math.max(cur.item.startTime, prev.item.startTime)
      );
      const minSpan = Math.max(
        1,
        Math.min(cur.item.endTime - cur.item.startTime, prev.item.endTime - prev.item.startTime)
      );
      const timeOverlapRatio = overlapSec / minSpan;
      const lexicalSim = jaccardSimilarity(cur.tokens, prev.tokens);

      if (timeOverlapRatio >= 0.45) {
        const pts = Math.min(25, Math.round(12 + timeOverlapRatio * 13));
        if (pts > maxPenalty) {
          maxPenalty = pts;
          note = `overlaps ${Math.round(timeOverlapRatio * 100)}% with "${prev.item.title.slice(0, 34)}"`;
        }
      } else if (lexicalSim >= 0.42) {
        const pts = Math.min(20, Math.round(8 + (lexicalSim - 0.4) * 28));
        if (pts > maxPenalty) {
          maxPenalty = pts;
          note = `similar topic (${Math.round(lexicalSim * 100)}% overlap) to "${prev.item.title.slice(0, 34)}"`;
        }
      }
    }

    if (maxPenalty > 0) {
      penalties.set(cur.idx, { pts: maxPenalty, note });
    }
  }

  return items.map((item, idx) => {
    const pen = penalties.get(idx);
    if (!pen) return item;
    const nextScore = computeClipStrengthScore(
      item.strengthScore,
      pen.pts,
      pen.note,
      item.strengthScore.explanation.split(' (-')[0]
    );
    return {
      ...item,
      strengthScore: nextScore,
    };
  });
}

export interface ClipTimeRange {
  startTime: number;
  endTime: number;
  title?: string;
  transcriptText?: string;
}

/**
 * Strictly checks whether two clips overlap in time, split the same continuous scene half-half,
 * or repeat the same spoken segment.
 * Prevents duplicate / heavily overlapping / split-scene clips from EVER appearing twice in the same project.
 */
export function clipsOverlapOrRepeat(
  a: ClipTimeRange,
  b: ClipTimeRange,
  options: {
    maxOverlapSec?: number;
    maxOverlapRatio?: number;
    minStartGapSec?: number;
    minEdgeGapSec?: number;
    maxLexicalSimilarity?: number;
  } = {}
): boolean {
  const maxOverlapSec = options.maxOverlapSec ?? 2.5;
  const maxOverlapRatio = options.maxOverlapRatio ?? 0.15;
  const minStartGapSec = options.minStartGapSec ?? 8;
  // Minimum buffer between Clip A's ending and Clip B's start so one continuous scene
  // is NEVER chopped half-half across two back-to-back reels!
  const minEdgeGapSec = options.minEdgeGapSec ?? 8;
  const maxLexicalSimilarity = options.maxLexicalSimilarity ?? 0.45;

  const overlapSec = Math.max(
    0,
    Math.min(a.endTime, b.endTime) - Math.max(a.startTime, b.startTime)
  );
  const minSpan = Math.max(1, Math.min(a.endTime - a.startTime, b.endTime - b.startTime));
  const overlapRatio = overlapSec / minSpan;

  if (overlapSec >= maxOverlapSec || overlapRatio >= maxOverlapRatio) {
    return true;
  }
  if (Math.abs(a.startTime - b.startTime) < minStartGapSec) {
    return true;
  }

  // Prevent half-half scene splits: if two clips sit right next to each other (< minEdgeGapSec apart),
  // treat them as fragments of the same continuous scene and keep only the stronger complete scene.
  const edgeGap = Math.max(a.startTime - b.endTime, b.startTime - a.endTime);
  if (minEdgeGapSec > 0 && edgeGap < minEdgeGapSec) {
    return true;
  }

  const textA = `${a.title || ''} ${a.transcriptText || ''}`.trim();
  const textB = `${b.title || ''} ${b.transcriptText || ''}`.trim();
  if (textA.length >= 20 && textB.length >= 20) {
    const sim = jaccardSimilarity(tokenizeForSimilarity(textA), tokenizeForSimilarity(textB));
    if (sim >= maxLexicalSimilarity) {
      return true;
    }
  }
  return false;
}

/**
 * Deduplicates candidate clips against both existing project clips and each other,
 * returning up to `maxClips` strictly unique, complete-scene, non-overlapping clips.
 * When `totalDurationSec >= 1800` (30+ min stream) and `maxClips >= 3`, enforces round-robin
 * act-balanced coverage across all chronological acts (0-25%, 25-50%, 50-75%, 75-100%)
 * BEFORE filling remaining slots by top score so 2.5h+ streams NEVER cluster in minutes 0-40!
 */
export function deduplicateAndRankClipCandidates<T extends RepetitionScorableItem>(params: {
  candidates: T[];
  existingClips?: ClipTimeRange[];
  maxClips: number;
  minEdgeGapSec?: number;
  totalDurationSec?: number;
}): T[] {
  const { candidates, existingClips = [], maxClips, minEdgeGapSec, totalDurationSec = 0 } = params;
  if (candidates.length === 0 || maxClips <= 0) return [];

  const ranked = [...candidates].sort((a, b) => {
    const diff = b.strengthScore.total - a.strengthScore.total;
    if (diff !== 0) return diff;
    const rawDiff = b.strengthScore.rawTotal - a.strengthScore.rawTotal;
    if (rawDiff !== 0) return rawDiff;
    return a.startTime - b.startTime;
  });

  const overlapOpts = typeof minEdgeGapSec === 'number' ? { minEdgeGapSec } : {};
  const picked: T[] = [];

  const tryAdd = (cand: T): boolean => {
    if (picked.includes(cand)) return false;
    const clashesExisting = existingClips.some((ex) => clipsOverlapOrRepeat(cand, ex, overlapOpts));
    if (clashesExisting) return false;
    const clashesPicked = picked.some((p) => clipsOverlapOrRepeat(cand, p, overlapOpts));
    if (clashesPicked) return false;
    picked.push(cand);
    return true;
  };

  // Full-stream act-balanced round-robin pass for long streams (>= 30 minutes)
  if (totalDurationSec >= 1800 && maxClips >= 3) {
    const actCount = Math.min(4, maxClips);
    const actSpan = totalDurationSec / actCount;
    const buckets: T[][] = Array.from({ length: actCount }, () => []);
    for (const cand of ranked) {
      const act = Math.min(actCount - 1, Math.max(0, Math.floor(cand.startTime / actSpan)));
      buckets[act].push(cand);
    }

    // Round-robin pick the highest-scoring non-overlapping clip from each chronological act first
    let round = 0;
    const maxBucketLen = Math.max(...buckets.map((b) => b.length));
    while (picked.length < maxClips && round < maxBucketLen) {
      let addedInRound = false;
      for (let act = 0; act < actCount; act++) {
        if (picked.length >= maxClips) break;
        const bucket = buckets[act];
        for (let idx = round; idx < bucket.length; idx++) {
          if (tryAdd(bucket[idx])) {
            addedInRound = true;
            break;
          }
        }
      }
      if (!addedInRound) break;
      round++;
    }
  }

  // Fill any remaining slots with highest overall score
  for (const cand of ranked) {
    if (picked.length >= maxClips) break;
    tryAdd(cand);
  }

  // Return sorted by highest viral score first for clean dashboard presentation
  return picked.sort((a, b) => b.strengthScore.total - a.strengthScore.total);
}

/**
 * Module 1: Complete-Scene Boundary Snapper
 * Snaps approximate LLM timestamps to TRUE sentence / speech-pause / speaker-turn boundaries
 * (NOT raw 3-second YouTube auto-caption chunk breaks!) so:
 *  - Every reel enters on a complete, clean opening hook sentence (never mid-thought)
 *  - Every reel finishes on a complete payoff/closing sentence (with up to +6s grace extension
 *    when needed so the ending is NEVER chopped off mid-sentence!)
 */
export function snapBoundariesToWordTimings(
  transcript: TranscriptSegment[],
  approxStart: number,
  approxEnd: number,
  minDur: number,
  maxDur: number,
  videoDuration: number
): { startTime: number; endTime: number } {
  const safeVideoDur = Math.max(5, videoDuration);
  if (transcript.length === 0) {
    const s = Math.max(0, Math.min(safeVideoDur - minDur, approxStart));
    const e = Math.min(safeVideoDur, Math.max(s + minDur, Math.min(s + maxDur, approxEnd)));
    return { startTime: Number(s.toFixed(2)), endTime: Number(e.toFixed(2)) };
  }

  const sorted = [...transcript].sort((a, b) => a.start - b.start);
  interface RichWord {
    word: string;
    start: number;
    end: number;
    speaker: string;
    segStart: boolean;
    segEnd: boolean;
    trueSentenceStart: boolean;
    trueSentenceEnd: boolean;
  }

  const allWords: RichWord[] = [];
  for (let sIdx = 0; sIdx < sorted.length; sIdx++) {
    const seg = sorted[sIdx];
    const words =
      Array.isArray(seg.words) && seg.words.length > 0
        ? seg.words
        : buildWordTimings(seg.text, seg.start, seg.end);
    words.forEach((w, idx) => {
      allWords.push({
        word: w.word,
        start: w.start,
        end: w.end,
        speaker: seg.speaker || 'Speaker',
        segStart: idx === 0,
        segEnd: idx === words.length - 1,
        trueSentenceStart: false,
        trueSentenceEnd: false,
      });
    });
  }

  if (allWords.length === 0) {
    return {
      startTime: Number(Math.max(0, approxStart).toFixed(2)),
      endTime: Number(Math.min(safeVideoDur, Math.max(approxStart + minDur, approxEnd)).toFixed(2)),
    };
  }

  // Classify TRUE sentence / natural speech-pause / speaker-turn boundaries across the flattened word stream
  const terminalRe = /[.!?।]+["'”’)\]]*$/;
  const clauseRe = /[,;:—–-]+$/;
  for (let i = 0; i < allWords.length; i++) {
    const curr = allWords[i];
    const prev = i > 0 ? allWords[i - 1] : null;
    const next = i < allWords.length - 1 ? allWords[i + 1] : null;

    const prevGap = prev ? curr.start - prev.end : 1.0;
    const nextGap = next ? next.start - curr.end : 1.0;
    const speakerChangedBefore = Boolean(prev && prev.speaker !== curr.speaker);
    const speakerChangedAfter = Boolean(next && next.speaker !== curr.speaker);

    curr.trueSentenceStart =
      i === 0 ||
      Boolean(prev && terminalRe.test(prev.word)) ||
      prevGap >= 0.42 ||
      speakerChangedBefore;

    curr.trueSentenceEnd =
      i === allWords.length - 1 ||
      terminalRe.test(curr.word) ||
      nextGap >= 0.42 ||
      speakerChangedAfter;
  }

  // 1. Entry Hook Start: strongly prefer a TRUE sentence/pause start within +/- 4.5s of approxStart
  let bestStart = approxStart;
  let bestStartScore = Infinity;
  for (const w of allWords) {
    const dist = Math.abs(w.start - approxStart);
    if (dist > 4.5) continue;
    // Prefer starting slightly earlier (up to 3.5s) to catch the full opening hook sentence over starting late
    const dirBias = w.start <= approxStart ? 0 : 0.35;
    const boundaryPenalty = w.trueSentenceStart ? 0 : w.segStart ? 1.4 : 3.2;
    const score = dist + dirBias + boundaryPenalty;
    if (score < bestStartScore) {
      bestStartScore = score;
      bestStart = Math.max(0, w.start - 0.1);
    }
  }

  // 2. Complete Scene Ending: strongly prefer a TRUE sentence/pause ending so closing punchline is NEVER cut off!
  // Penalize trailing sign-off outros ("subscribe", "thanks for watching") that cause an APV cliff drop.
  const trailingSignoffRe = /\b(subscribe|thanks for watching|follow for more|see you next|hit that bell)\b/i;
  // Allow up to +6s grace beyond maxDur strictly to finish an in-progress closing sentence cleanly.
  const hardMaxDur = maxDur + 6;
  let bestEnd = approxEnd;
  let bestEndScore = Infinity;
  for (let wIdx = 0; wIdx < allWords.length; wIdx++) {
    const w = allWords[wIdx];
    const candEnd = Math.min(safeVideoDur, w.end + 0.24);
    const span = candEnd - bestStart;
    if (span < minDur || span > hardMaxDur) continue;
    const dist = Math.abs(candEnd - approxEnd);
    if (dist > 6.5) continue;

    // Slight penalty for going over target maxDur, but MUCH smaller than the penalty for cutting mid-sentence!
    const overGracePenalty = span > maxDur ? (span - maxDur) * 0.45 : 0;
    const boundaryPenalty = w.trueSentenceEnd
      ? 0
      : clauseRe.test(w.word)
        ? 1.6
        : w.segEnd
          ? 2.2
          : 4.5;
    const recentTailPhrase = allWords
      .slice(Math.max(0, wIdx - 6), wIdx + 1)
      .map((item) => item.word)
      .join(' ');
    const outroPenalty = trailingSignoffRe.test(recentTailPhrase) ? 4.8 : 0;
    const score = dist + overGracePenalty + boundaryPenalty + outroPenalty;
    if (score < bestEndScore) {
      bestEndScore = score;
      bestEnd = candEnd;
    }
  }

  // Safety fallback if no word fell inside [minDur, hardMaxDur]
  if (bestEndScore === Infinity) {
    // Find the first true sentence end at or after bestStart + minDur
    const fallbackEndWord = allWords.find(
      (w) => w.trueSentenceEnd && w.end + 0.24 - bestStart >= minDur && w.end + 0.24 - bestStart <= hardMaxDur
    );
    if (fallbackEndWord) {
      bestEnd = Math.min(safeVideoDur, fallbackEndWord.end + 0.24);
    }
  }

  // Enforce final safe bounds
  if (bestEnd - bestStart < minDur) {
    bestEnd = Math.min(safeVideoDur, bestStart + minDur);
    if (bestEnd - bestStart < minDur) {
      bestStart = Math.max(0, bestEnd - minDur);
    }
  }
  if (bestEnd - bestStart > hardMaxDur) {
    bestEnd = Math.min(safeVideoDur, bestStart + hardMaxDur);
  }

  return {
    startTime: Number(Math.max(0, bestStart).toFixed(2)),
    endTime: Number(Math.min(safeVideoDur, bestEnd).toFixed(2)),
  };
}

const FILLER_TOKENS = new Set([
  'um',
  'umm',
  'uh',
  'uhh',
  'erm',
  'hmm',
  'ah',
  'ahh',
  'er',
]);

function normalizeWord(raw: string): string {
  return raw.toLowerCase().replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
}

/**
 * Technique A: Intelligent Cutting (not just naive silence removal!)
 * - Removes isolated unnecessary filler words (um, uh, umm, erm)
 * - Removes immediate consecutive repeated words/short phrases
 * - Shortens excessively long dead-air pauses (> 1.35s) down to a natural 0.28s breath
 * - PRESERVES intentional dramatic pauses (0.45s - 1.25s, or pauses before punchlines/questions/reveals)
 * - Cuts strictly at natural word boundaries with a small breath buffer to avoid clipped breaths
 */
export function buildIntelligentCutSegments(
  transcript: TranscriptSegment[],
  clipStart: number,
  clipEnd: number,
  audioPauses: AudioPauseInfo[] = []
): {
  segments: IntelligentCutSegment[];
  savedSeconds: number;
  preservedDramaticPauses: number;
  fillerCount: number;
} {
  const clipDur = Number(Math.max(1, clipEnd - clipStart).toFixed(2));
  const sliced = sliceTranscriptForRange(transcript, clipStart, clipEnd);
  const words: WordTiming[] = [];
  for (const seg of sliced) {
    const wList =
      Array.isArray(seg.words) && seg.words.length > 0
        ? seg.words
        : buildWordTimings(seg.text, seg.start, seg.end);
    for (const w of wList) {
      const relStart = Math.max(0, w.start - clipStart);
      const relEnd = Math.min(clipDur, w.end - clipStart);
      if (relEnd > relStart + 0.03) {
        words.push({ word: w.word, start: relStart, end: relEnd });
      }
    }
  }

  interface RemovalSpan {
    start: number;
    end: number;
    reason: 'trim-filler' | 'shorten-pause' | 'remove-repeat';
    note: string;
  }

  const removals: RemovalSpan[] = [];
  let fillerCount = 0;
  let preservedDramaticPauses = 0;

  // 1. Detect isolated filler words & consecutive repeated words
  for (let i = 0; i < words.length; i++) {
    const norm = normalizeWord(words[i].word);
    const dur = words[i].end - words[i].start;

    if (FILLER_TOKENS.has(norm) && dur >= 0.16 && dur <= 0.9) {
      fillerCount += 1;
      removals.push({
        start: Math.max(0, words[i].start - 0.02),
        end: Math.min(clipDur, words[i].end + 0.02),
        reason: 'trim-filler',
        note: `Removed filler "${words[i].word}"`,
      });
      continue;
    }

    // Immediate repeated word stutter ("the the" or "we we")
    if (i > 0) {
      const prevNorm = normalizeWord(words[i - 1].word);
      if (
        norm.length >= 2 &&
        norm === prevNorm &&
        words[i].start - words[i - 1].end < 0.35 &&
        dur >= 0.14
      ) {
        removals.push({
          start: words[i - 1].start,
          end: words[i - 1].end,
          reason: 'remove-repeat',
          note: `Removed stutter repeat "${words[i - 1].word}"`,
        });
      }
    }
  }

  // 2. Analyze pauses from audio analysis (preferred) or inter-word gaps
  const candidatePauses: Array<{ start: number; end: number; isDramatic: boolean }> = [];
  if (audioPauses.length > 0) {
    for (const p of audioPauses) {
      const rs = Math.max(0, p.start - clipStart);
      const re = Math.min(clipDur, p.end - clipStart);
      if (re - rs >= 0.45) {
        candidatePauses.push({ start: rs, end: re, isDramatic: p.isDramatic });
      }
    }
  } else {
    for (let i = 1; i < words.length; i++) {
      const gap = words[i].start - words[i - 1].end;
      if (gap >= 0.42) {
        const prevEndsQuestionOrPunch = /[?!:]$/.test(words[i - 1].word);
        const isDramatic = gap <= 0.92 || (prevEndsQuestionOrPunch && gap <= 1.25);
        candidatePauses.push({
          start: words[i - 1].end,
          end: words[i].start,
          isDramatic,
        });
      }
    }
  }

  for (const pause of candidatePauses) {
    const gap = pause.end - pause.start;
    if (pause.isDramatic || gap <= 0.95) {
      // Preserve intentional dramatic pause!
      preservedDramaticPauses += 1;
      continue;
    }
    // Dead air (> 0.95s): tighten to a brisk 0.24s breath (0.12s each side) to prevent Shorts feed swipes
    const cutStart = pause.start + 0.12;
    const cutEnd = pause.end - 0.12;
    if (cutEnd - cutStart >= 0.4) {
      removals.push({
        start: cutStart,
        end: cutEnd,
        reason: 'shorten-pause',
        note: `Tightened ${gap.toFixed(1)}s dead air to 0.24s breath`,
      });
    }
  }

  // Merge overlapping/adjacent removals and prevent excessive chopping (cap at 24% of clip)
  const sortedRemovals = removals
    .filter((r) => r.end - r.start >= 0.14 && r.start > 0.35 && r.end < clipDur - 0.35)
    .sort((a, b) => a.start - b.start);

  const mergedRemovals: RemovalSpan[] = [];
  for (const r of sortedRemovals) {
    const last = mergedRemovals[mergedRemovals.length - 1];
    if (last && r.start <= last.end + 0.12) {
      last.end = Math.max(last.end, r.end);
    } else {
      mergedRemovals.push({ ...r });
    }
  }

  // Build alternating keep/remove EDL segments, trimming opening/closing dead air (>0.65s) cleanly
  const segments: IntelligentCutSegment[] = [];
  const leadingLeadIn = words.length > 0 && words[0].start > 0.65 ? Number((words[0].start - 0.14).toFixed(2)) : 0;
  let cursor = 0;
  let savedSeconds = 0;

  if (leadingLeadIn >= 0.45 && leadingLeadIn < clipDur * 0.18) {
    segments.push({
      start: 0,
      end: leadingLeadIn,
      keep: false,
      reason: 'shorten-pause',
      note: `Trimmed ${leadingLeadIn.toFixed(1)}s opening silence for <=0.4s hook entry`,
    });
    savedSeconds += leadingLeadIn;
    cursor = leadingLeadIn;
  }

  for (const rem of mergedRemovals) {
    if (rem.end <= cursor + 0.25) continue;
    if (savedSeconds + (rem.end - rem.start) > clipDur * 0.24) break;
    if (rem.start - cursor >= 0.4) {
      segments.push({
        start: Number(cursor.toFixed(2)),
        end: Number(rem.start.toFixed(2)),
        keep: true,
        reason: 'keep',
      });
      segments.push({
        start: Number(rem.start.toFixed(2)),
        end: Number(rem.end.toFixed(2)),
        keep: false,
        reason: rem.reason,
        note: rem.note,
      });
      savedSeconds += rem.end - rem.start;
      cursor = rem.end;
    }
  }

  const lastWordEnd = words.length > 0 ? words[words.length - 1].end : clipDur;
  const tailSilence = clipDur - lastWordEnd;
  const cleanTailEnd =
    tailSilence > 0.65 && lastWordEnd + 0.18 - cursor >= 0.6 && lastWordEnd + 0.18 - leadingLeadIn >= 3.0
      ? Number((lastWordEnd + 0.18).toFixed(2))
      : Number(clipDur.toFixed(2));

  if (cleanTailEnd - cursor >= 0.2) {
    segments.push({
      start: Number(cursor.toFixed(2)),
      end: cleanTailEnd,
      keep: true,
      reason: 'keep',
    });
    if (cleanTailEnd < clipDur - 0.35) {
      const trimmedTail = Number((clipDur - cleanTailEnd).toFixed(2));
      segments.push({
        start: cleanTailEnd,
        end: Number(clipDur.toFixed(2)),
        keep: false,
        reason: 'shorten-pause',
        note: `Trimmed ${trimmedTail.toFixed(1)}s trailing silence to protect APV`,
      });
      savedSeconds += trimmedTail;
    }
  }

  if (segments.length === 0) {
    segments.push({ start: 0, end: clipDur, keep: true, reason: 'keep' });
  }

  return {
    segments,
    savedSeconds: Number(savedSeconds.toFixed(2)),
    preservedDramaticPauses,
    fillerCount,
  };
}

/**
 * Technique B: Dynamic Zoom and Camera Movement
 * Smooth, restrained, face-aware zoom keyframes mapped to real editorial moments:
 * - Normal explanation -> 1.00x
 * - Important statement -> subtle punch-in (1.08x)
 * - Strong emotional moment / reveal -> closer framing (1.14x)
 * - Important conclusion -> 1.10x or clean return to 1.00x
 * - Long static shot -> gentle variation after ~5-7s (never chaotic constant zooming)
 */
export function buildDynamicZoomKeyframes(params: {
  clipDuration: number;
  focalX: number;
  focalY: number;
  transcriptSegments: TranscriptSegment[];
  clipStart: number;
  sceneChanges?: number[];
  aiHints?: Array<{
    offsetSec: number;
    durationSec?: number;
    scale: number;
    momentType: ZoomMomentType;
    reason: string;
  }>;
}): ZoomKeyframe[] {
  const { clipDuration, focalX, focalY, transcriptSegments, clipStart, aiHints = [] } = params;
  const dur = Math.max(4, Number(clipDuration.toFixed(2)));
  const clampScale = (s: number) => Number(Math.max(1.0, Math.min(1.18, s)).toFixed(2));

  // If AI Senior Editor supplied valid structured zoom hints, normalize & scale up to 8 pattern interrupts
  const maxAiHints = Math.max(4, Math.min(8, Math.round(dur / 4.2)));
  const validHints = aiHints
    .filter((h) => Number.isFinite(h.offsetSec) && h.offsetSec >= 0 && h.offsetSec < dur - 1)
    .sort((a, b) => a.offsetSec - b.offsetSec)
    .slice(0, maxAiHints);

  if (validHints.length >= 2) {
    const keyframes: ZoomKeyframe[] = [];
    let cursor = 0;
    for (const h of validHints) {
      const start = Math.max(cursor, Number(h.offsetSec.toFixed(2)));
      if (start > cursor + 0.5) {
        keyframes.push({
          startOffset: Number(cursor.toFixed(2)),
          endOffset: start,
          scale: 1.0,
          focalX,
          focalY,
          momentType: 'normal',
          reason: 'Baseline natural framing',
        });
      }
      const end = Math.min(dur, Number((start + Math.max(2.4, Math.min(5.0, h.durationSec ?? 3.6))).toFixed(2)));
      keyframes.push({
        startOffset: start,
        endOffset: end,
        scale: clampScale(h.scale),
        focalX,
        focalY,
        momentType: h.momentType || 'important-statement',
        reason: (h.reason || 'Editorial emphasis punch-in').slice(0, 80),
      });
      cursor = end;
    }
    if (cursor < dur - 0.4) {
      keyframes.push({
        startOffset: Number(cursor.toFixed(2)),
        endOffset: dur,
        scale: 1.0,
        focalX,
        focalY,
        momentType: 'conclusion',
        reason: 'Clean pull-back for seamless replay loop',
      });
    }
    return keyframes;
  }

  // Pro short-form pattern-interrupt cadence (Shorts Feed retention model):
  // Resets viewer visual attention every ~3.4s with crisp alternating punch-ins & pull-backs,
  // returning cleanly to 1.0x at the ending beat for seamless loopability!
  const sliced = sliceTranscriptForRange(transcriptSegments, clipStart, clipStart + dur);
  const hasQuestion = sliced.some((s) => s.text.includes('?'));

  if (dur < 10) {
    const t1 = Number((dur * 0.25).toFixed(2));
    const t2 = Number((dur * 0.68).toFixed(2));
    return [
      {
        startOffset: 0,
        endOffset: t1,
        scale: 1.09,
        focalX,
        focalY,
        momentType: 'important-statement',
        reason: 'Immediate opening hook punch-in',
      },
      {
        startOffset: t1,
        endOffset: t2,
        scale: 1.0,
        focalX,
        focalY,
        momentType: 'normal',
        reason: 'Pattern-interrupt pull-back for clarity',
      },
      {
        startOffset: t2,
        endOffset: dur,
        scale: 1.13,
        focalX,
        focalY,
        momentType: 'emotional-peak',
        reason: 'High-impact punch-in on payoff',
      },
    ];
  }

  const patternScales: Array<{ scale: number; momentType: ZoomMomentType; reason: string }> = [
    { scale: 1.0, momentType: 'normal', reason: 'Establish subject & hook frame' },
    { scale: 1.11, momentType: hasQuestion ? 'question' : 'important-statement', reason: 'Early 111% hook pattern interrupt' },
    { scale: 1.02, momentType: 'normal', reason: 'Clean framing reset to maintain visual rhythm' },
    { scale: 1.14, momentType: 'emotional-peak', reason: 'Closer 114% punch-in on core reveal' },
    { scale: 1.0, momentType: 'normal', reason: 'Wider breath frame before escalation' },
    { scale: 1.12, momentType: 'important-statement', reason: 'Punch-in emphasis on rising stakes' },
    { scale: 1.02, momentType: 'normal', reason: 'Reset perspective before final beat' },
    { scale: 1.13, momentType: 'emotional-peak', reason: 'Peak punch-in on payoff reveal' },
    { scale: 1.0, momentType: 'conclusion', reason: 'Clean pull-back for seamless replay loop' },
  ];

  const beatCount = Math.max(4, Math.min(10, Math.round(dur / 3.4)));
  const beatDur = dur / beatCount;
  const keyframes: ZoomKeyframe[] = [];
  for (let i = 0; i < beatCount; i++) {
    const startOffset = Number((i * beatDur).toFixed(2));
    const endOffset = i === beatCount - 1 ? dur : Number(((i + 1) * beatDur).toFixed(2));
    const spec =
      i === beatCount - 1
        ? { scale: 1.0, momentType: 'conclusion' as ZoomMomentType, reason: 'Clean pull-back for seamless replay loop' }
        : patternScales[i % (patternScales.length - 1)];
    keyframes.push({
      startOffset,
      endOffset,
      scale: clampScale(spec.scale),
      focalX,
      focalY,
      momentType: spec.momentType,
      reason: spec.reason,
    });
  }
  return keyframes;
}

/**
 * Smooth cubic-eased zoom evaluation at any relative timestamp t (seconds).
 * Used by BOTH the live React preview player and FFmpeg filter verification.
 */
export function evaluateZoomAtTime(
  keyframes: ZoomKeyframe[] | undefined,
  relTimeSec: number,
  baseZoom = 1.0
): number {
  const safeBase = Math.max(1.0, Math.min(2.2, baseZoom || 1.0));
  if (!keyframes || keyframes.length === 0) return safeBase;

  const t = Math.max(0, relTimeSec);
  const rampDur = 0.45; // smooth 450ms ease transition at keyframe boundaries

  const idx = keyframes.findIndex((kf) => t >= kf.startOffset && t <= kf.endOffset);
  if (idx === -1) {
    const last = keyframes[keyframes.length - 1];
    return Number((safeBase * (t >= last.endOffset ? last.scale : keyframes[0].scale)).toFixed(4));
  }

  const cur = keyframes[idx];
  const prevScale = idx > 0 ? keyframes[idx - 1].scale : cur.scale;
  const elapsed = t - cur.startOffset;

  let factor = cur.scale;
  if (idx > 0 && elapsed < rampDur && Math.abs(cur.scale - prevScale) > 0.001) {
    const u = Math.max(0, Math.min(1, elapsed / rampDur));
    // Smoothstep cubic easing
    const eased = u * u * (3 - 2 * u);
    factor = prevScale + (cur.scale - prevScale) * eased;
  }

  return Number(Math.max(1.0, Math.min(2.2, safeBase * factor)).toFixed(4));
}

/**
 * Generates an FFmpeg arithmetic expression for smooth dynamic zoom factor z(t)
 * compatible with FFmpeg 4.4+ `crop` (`w=iw/(z):h=ih/(z)`).
 */
export function buildFfmpegZoomExpression(keyframes: ZoomKeyframe[] | undefined): string {
  if (!keyframes || keyframes.length === 0) return '1';
  const ramp = 0.45;

  // Build nested if(lt(t, end), val, ...) expression from right to left
  const valid = keyframes.filter((k) => k.endOffset > k.startOffset);
  if (valid.length === 0) return '1';

  let expr = valid[valid.length - 1].scale.toFixed(3);
  for (let i = valid.length - 2; i >= 0; i--) {
    const cur = valid[i];
    const next = valid[i + 1];
    const s0 = cur.scale.toFixed(3);
    const s1 = next.scale.toFixed(3);
    const tBoundary = cur.endOffset;
    const tRampEnd = Number((tBoundary + ramp).toFixed(3));
    const delta = Number((next.scale - cur.scale).toFixed(4));

    if (Math.abs(delta) > 0.001) {
      // Smooth linear ramp over 0.45s into the next keyframe
      const rampExpr = `(${s0}+(${delta})*min(1,(t-${tBoundary.toFixed(3)})/${ramp}))`;
      expr = `if(lt(t,${tBoundary.toFixed(3)}),${s0},if(lt(t,${tRampEnd}),${rampExpr},${expr}))`;
    } else {
      expr = `if(lt(t,${tBoundary.toFixed(3)}),${s0},${expr})`;
    }
  }
  return expr;
}

/**
 * Technique C: Contextual B-Roll Intelligence
 * Matches spoken concepts ONLY when relevance exceeds strict threshold (>= 0.45).
 * Searches both user-uploaded media library AND licensed built-in stock assets.
 * Never inserts random unrelated B-roll!
 */
export function matchContextualBRoll(params: {
  transcriptSegments: TranscriptSegment[];
  clipStart: number;
  clipEnd: number;
  library: BRollLibraryAsset[];
  aiConcepts?: Array<{ concept: string; offsetSec: number; durationSec?: number; reason?: string }>;
}): BRollCue[] {
  const { transcriptSegments, clipStart, clipEnd, library, aiConcepts = [] } = params;
  if (library.length === 0) return [];

  const clipDur = Math.max(2, clipEnd - clipStart);
  const sliced = sliceTranscriptForRange(transcriptSegments, clipStart, clipEnd);
  const cues: BRollCue[] = [];
  const usedAssets = new Set<string>();

  const scoreAssetAgainstText = (asset: BRollLibraryAsset, queryText: string): number => {
    const qTokens = tokenizeForSimilarity(queryText);
    if (qTokens.size === 0) return 0;
    const assetText = `${asset.label} ${asset.category} ${(asset.tags || []).join(' ')}`;
    const aTokens = tokenizeForSimilarity(assetText);
    if (aTokens.size === 0) return 0;

    let hits = 0;
    for (const qt of qTokens) {
      for (const at of aTokens) {
        if (qt === at || (qt.length >= 4 && (at.includes(qt) || qt.includes(at)))) {
          hits += 1;
          break;
        }
      }
    }
    // User-uploaded assets get a slight relevance boost when concept matches
    const baseScore = Math.min(1, hits / Math.min(3, Math.max(1, qTokens.size)));
    const userBoost = asset.source === 'user' && hits > 0 ? 0.12 : 0;
    return Number(Math.min(1, baseScore + userBoost).toFixed(2));
  };

  // Candidate windows from AI concepts first, then transcript sentences
  const windows: Array<{ text: string; offsetSec: number; durationSec: number; reason: string }> = [
    ...aiConcepts.map((c) => ({
      text: c.concept,
      offsetSec: Math.max(1.5, Math.min(clipDur - 2.5, c.offsetSec)),
      durationSec: Math.max(2, Math.min(4.5, c.durationSec ?? 3)),
      reason: c.reason || `Illustrates spoken concept: ${c.concept}`,
    })),
    ...sliced.map((seg) => ({
      text: seg.text,
      offsetSec: Math.max(1.5, Math.min(clipDur - 2.5, seg.start - clipStart)),
      durationSec: Math.max(2.2, Math.min(3.5, seg.end - seg.start)),
      reason: `Contextual visual reinforcement for "${seg.text.slice(0, 48)}"`,
    })),
  ];

  for (const win of windows) {
    if (cues.length >= 2) break; // Restrained: max 2 contextual B-rolls per short reel
    // Avoid back-to-back B-roll clutter
    if (cues.some((c) => Math.abs(c.startOffset - win.offsetSec) < 4.5)) continue;

    let best: { asset: BRollLibraryAsset; score: number } | null = null;
    for (const asset of library) {
      if (usedAssets.has(asset.id)) continue;
      const sc = scoreAssetAgainstText(asset, win.text);
      if (sc >= 0.45 && (!best || sc > best.score)) {
        best = { asset, score: sc };
      }
    }

    if (best) {
      usedAssets.add(best.asset.id);
      cues.push({
        concept: win.text.slice(0, 70),
        assetId: best.asset.id,
        assetUrl: best.asset.assetUrl,
        label: best.asset.label,
        license: best.asset.license || (best.asset.source === 'user' ? 'User Uploaded Media' : 'Royalty-Free Studio License'),
        startOffset: Number(win.offsetSec.toFixed(2)),
        duration: Number(Math.min(win.durationSec, Math.max(1.8, clipDur - win.offsetSec - 0.5)).toFixed(2)),
        mode: cues.length === 0 ? 'top-split' : 'pip',
        relevanceScore: best.score,
        reason: win.reason,
      });
    }
  }

  return cues;
}

/**
 * Selects high-impact emphasis words for editorial caption highlighting
 * (avoids highlighting filler/stop words).
 */
export function selectEmphasisWords(text: string, aiKeywords: string[] = []): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'are', 'was', 'were',
    'will', 'just', 'like', 'into', 'your', 'about', 'they', 'them', 'then', 'than',
    'what', 'when', 'where', 'which', 'would', 'could', 'should', 'been', 'being',
    'hai', 'hain', 'mein', 'aur', 'bhi', 'nahi', 'kya', 'woh', 'yeh', 'kar', 'ke', 'ki', 'ka', 'ko', 'se',
  ]);
  const results: string[] = [];
  const seen = new Set<string>();

  for (const kw of aiKeywords) {
    const clean = normalizeWord(kw);
    if (clean.length >= 3 && !seen.has(clean)) {
      seen.add(clean);
      results.push(clean);
    }
  }

  const tokens = text
    .split(/\s+/)
    .map((t) => normalizeWord(t))
    .filter((w) => w.length >= 4 && !stop.has(w));

  for (const tok of tokens) {
    if (results.length >= 10) break;
    if (/^\d+/.test(tok) || tok.length >= 6) {
      if (!seen.has(tok)) {
        seen.add(tok);
        results.push(tok);
      }
    }
  }

  return results.slice(0, 10);
}

function hexToAssBgr(hex: string): string {
  const clean = (hex || '#FFFFFF').replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '&H00FFFFFF';
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

function formatAssTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const secs = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const mins = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}');
}

function detectScriptFont(text: string): string {
  if (/[\u0900-\u097F]/.test(text)) return 'Noto Sans Devanagari';
  if (/[\u0600-\u06FF]/.test(text)) return 'Noto Sans Arabic';
  if (/[\u0980-\u09FF]/.test(text)) return 'Noto Sans Bengali';
  return 'Noto Sans';
}

/**
 * Automatically selects the most fitting stylish caption preset for a reel's category.
 */
export function recommendCaptionPresetForCategory(category: ClipCategory): {
  preset: CaptionPreset;
  highlightColor: string;
} {
  switch (category) {
    case 'surprising-fact':
    case 'humorous-moment':
      return { preset: 'neon-pop', highlightColor: '#38BDF8' };
    case 'opening-hook':
    case 'controversial-opinion':
      return { preset: 'hormozi', highlightColor: '#FACC15' };
    case 'educational-insight':
      return { preset: 'editorial-box', highlightColor: '#FACC15' };
    case 'emotional-moment':
    case 'storytelling':
      return { preset: 'minimal', highlightColor: '#F472B6' };
    case 'qa-exchange':
      return { preset: 'broadcast', highlightColor: '#34D399' };
    case 'strong-conclusion':
      return { preset: 'kinetic', highlightColor: '#FACC15' };
    default:
      return { preset: 'karaoke', highlightColor: '#FACC15' };
  }
}

function deOverlapAssEvents(
  rawEvents: Array<{ start: number; end: number; text: string }>
): Array<{ start: number; end: number; text: string }> {
  const sorted = [...rawEvents].sort((a, b) => a.start - b.start);
  const nonOverlapping: Array<{ start: number; end: number; text: string }> = [];
  for (const ev of sorted) {
    const item = { ...ev };
    if (nonOverlapping.length > 0) {
      const prev = nonOverlapping[nonOverlapping.length - 1];
      if (item.start < prev.end) {
        if (item.start - prev.start >= 0.04) {
          // Seamless frame-accurate handoff: trim prev.end right to item.start (0ms flicker, 0ms drift!)
          prev.end = Number(Math.max(prev.start + 0.03, item.start).toFixed(3));
        } else {
          // Simultaneous duplicate start: nudge cleanly to prev.end
          const shiftedStart = prev.end;
          if (item.end <= shiftedStart + 0.03) continue;
          item.start = shiftedStart;
        }
      }
    }
    if (item.end > item.start + 0.025) {
      nonOverlapping.push(item);
    }
  }
  return nonOverlapping;
}

/**
 * Technique D: Stylish Reel-Matched & Bilingual Pro ASS Subtitles
 * - 7 distinct visual styles (hormozi, neon-pop, karaoke, editorial-box, broadcast, kinetic, minimal)
 * - Smooth ASS pop-in / bounce / karaoke / glow animations
 * - Language modes: 'original', 'english', or 'bilingual' (Bold English + Original Language sub-line!)
 * - Script-aware Noto font selection + zero-overlap de-duplication
 */
export function generateStyledAssSubtitles(params: {
  segments: TranscriptSegment[];
  clipStart: number;
  clipEnd: number;
  captionStyle: CaptionStyle;
  emphasisWords?: string[];
  videoWidth: number;
  videoHeight: number;
  cutSegments?: IntelligentCutSegment[];
  translatedSegments?: TranslatedCaptionSegment[];
  languageMode?: CaptionLanguageMode;
  hookTitle?: string;
  hookConfig?: HookDesignConfig | null;
  editingPolicy?: EditingPolicy | null;
  layoutMode?: ReframeLayoutMode;
  hasDualFacecam?: boolean;
}): string {
  const {
    segments,
    clipStart,
    clipEnd,
    captionStyle,
    emphasisWords = [],
    videoWidth,
    videoHeight,
    cutSegments,
    translatedSegments,
    hookTitle,
    hookConfig,
    editingPolicy,
    layoutMode,
    hasDualFacecam = false,
  } = params;

  const allowSubtitles = (!editingPolicy || editingPolicy.allowSubtitles) && captionStyle.enabled !== false;
  const allowHook = !editingPolicy || editingPolicy.allowHookBanner;

  const slicedOriginal = sliceTranscriptForRange(segments, clipStart, clipEnd);
  if (slicedOriginal.length === 0 && !allowHook) return '';
  if (!allowSubtitles && !allowHook) return '';

  const requestedMode: CaptionLanguageMode =
    params.languageMode || captionStyle.languageMode || 'original';
  const providedTranslated = (translatedSegments || []).filter(
    (s) => s.end > clipStart && s.start < clipEnd && s.englishText.trim().length > 0
  );
  // Instant zero-latency phonetic English pronunciation fallback (never meaning translation)
  const validTranslated: TranslatedCaptionSegment[] =
    providedTranslated.length > 0
      ? providedTranslated
      : slicedOriginal.map((seg) => ({
          id: seg.id,
          start: seg.start,
          end: seg.end,
          englishText: seg.romanizedText?.trim() || transliterateToEnglishPronunciation(seg.text),
          originalText: seg.text,
        }));
  const effectiveMode: CaptionLanguageMode =
    (requestedMode === 'english' || requestedMode === 'bilingual') && validTranslated.length > 0
      ? requestedMode
      : 'original';

  const emphasisSet = new Set<string>();
  for (const phrase of emphasisWords) {
    const whole = normalizeWord(phrase);
    if (whole.length >= 2) emphasisSet.add(whole);
    for (const part of phrase.split(/\s+/)) {
      const tok = normalizeWord(part);
      if (tok.length >= 3) emphasisSet.add(tok);
    }
  }

  const resScale = Math.max(1, videoWidth / 720);
  const textColor = hexToAssBgr(captionStyle.textColor || '#FFFFFF');
  const highlightColor = hexToAssBgr(captionStyle.highlightColor || '#FACC15');
  const baseFontSize = Math.max(24, Math.min(54, Math.round((captionStyle.fontSize || 28) * 1.48)));
  const primaryFontSize = Math.round(baseFontSize * resScale);
  const secondaryFontSize = Math.round(primaryFontSize * 0.64);

  const clampedPosY = Math.max(22, Math.min(78, captionStyle.positionY || 72));
  const portraitSafeFloor = videoHeight >= 1600 ? Math.round(235 * resScale) : Math.round(70 * resScale);
  const baseMarginV = Math.max(
    portraitSafeFloor,
    Math.round(((100 - clampedPosY) / 100) * videoHeight)
  );
  const primaryMarginV =
    effectiveMode === 'bilingual'
      ? baseMarginV + Math.round(secondaryFontSize * 1.55)
      : baseMarginV;
  const secondaryMarginV = Math.max(
    Math.round(portraitSafeFloor * 0.72),
    baseMarginV - Math.round(8 * resScale)
  );

  const preset = captionStyle.preset || 'hormozi';
  let borderStyle = 1;
  let outlinePx = Math.round(4 * resScale);
  let shadowPx = Math.round(3 * resScale);
  let outlineColor = '&H00000000';
  let backColor = '&H68000000';
  let spacing = 0;

  switch (preset) {
    case 'neon-pop':
      borderStyle = 1;
      outlinePx = Math.round(4.5 * resScale);
      shadowPx = Math.round(3 * resScale);
      outlineColor = '&H0026120B';
      backColor = '&H70000000';
      spacing = 1;
      break;
    case 'editorial-box':
      borderStyle = 3;
      outlinePx = Math.round(10 * resScale);
      shadowPx = 0;
      outlineColor = '&H88111116';
      backColor = '&H88111116';
      spacing = 1;
      break;
    case 'broadcast':
      borderStyle = 3;
      outlinePx = Math.round(11 * resScale);
      shadowPx = 0;
      outlineColor = '&HB4000000';
      backColor = '&HB4000000';
      spacing = 0;
      break;
    case 'minimal':
      borderStyle = 1;
      outlinePx = Math.round(2 * resScale);
      shadowPx = Math.round(2.5 * resScale);
      outlineColor = '&H22000000';
      backColor = '&H50000000';
      spacing = 1;
      break;
    case 'kinetic':
      borderStyle = 1;
      outlinePx = Math.round(4.5 * resScale);
      shadowPx = Math.round(3.5 * resScale);
      outlineColor = '&H00000000';
      backColor = '&H70000000';
      spacing = 1;
      break;
    case 'karaoke':
      borderStyle = 1;
      outlinePx = Math.round(4 * resScale);
      shadowPx = Math.round(3 * resScale);
      outlineColor = '&H00000000';
      backColor = '&H64000000';
      spacing = 0;
      break;
    case 'hormozi':
    default:
      borderStyle = 1;
      outlinePx = Math.round(4.5 * resScale);
      shadowPx = Math.round(3.5 * resScale);
      outlineColor = '&H00000000';
      backColor = '&H78000000';
      spacing = 0;
      break;
  }

  const keepSpans = (cutSegments || []).filter((s) => s.keep);
  const remapTime = (relSec: number): number | null => {
    if (keepSpans.length === 0) return relSec;
    let acc = 0;
    for (const span of keepSpans) {
      if (relSec < span.start) return acc;
      if (relSec <= span.end) return acc + (relSec - span.start);
      acc += span.end - span.start;
    }
    return acc;
  };

  const originalAllText = slicedOriginal.map((s) => s.text).join(' ');
  const originalFont = detectScriptFont(originalAllText);
  const primaryFont = effectiveMode === 'original' ? originalFont : 'Noto Sans';
  const sideMargin = Math.round(52 * resScale);

  const effectiveHookConfig: HookDesignConfig | null = allowHook
    ? hookConfig
      ? hookConfig
      : hookTitle && hookTitle.trim().length > 0
        ? buildSmartHookConfig({
            title: hookTitle,
            hookLine: hookTitle,
            clipDurationSec: Math.max(2, clipEnd - clipStart),
            accentColor: captionStyle.highlightColor || '#FACC15',
            editingPolicy,
          })
        : null
    : null;

  const hookAss = effectiveHookConfig
    ? buildAssHookLayer({
        hookConfig: effectiveHookConfig,
        videoWidth,
        videoHeight,
        layoutMode,
        hasDualFacecam,
        editingPolicy,
      })
    : { styles: [], events: [] };

  const lines: string[] = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${videoWidth}`,
    `PlayResY: ${videoHeight}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ProReel,${primaryFont},${primaryFontSize},${textColor},${highlightColor},${outlineColor},${backColor},-1,0,0,0,100,100,${spacing},0,${borderStyle},${outlinePx},${shadowPx},2,${sideMargin},${sideMargin},${primaryMarginV},1`,
    `Style: ProReelSub,${originalFont},${secondaryFontSize},&H00E4E4E7,${highlightColor},&H00000000,&H7A09090B,-1,0,0,0,100,100,0,0,1,${Math.round(2.5 * resScale)},${Math.round(1.5 * resScale)},2,${sideMargin},${sideMargin},${secondaryMarginV},1`,
    ...hookAss.styles,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...hookAss.events,
  ];

  // If subtitles are strictly disabled by policy/toggle, emit ONLY the hook layer (if any)
  if (!allowSubtitles || slicedOriginal.length === 0) {
    return hookAss.events.length > 0 ? lines.join('\n') + '\n' : '';
  }

  const chunkSize = Math.max(2, Math.min(5, captionStyle.wordsPerLine || 4));

  const formatEntryAnimation = (): string => {
    switch (preset) {
      case 'hormozi':
        return '{\\fscx114\\fscy114\\t(0,110,\\fscx100\\fscy100)}';
      case 'kinetic':
        return '{\\fscx86\\fscy118\\t(0,130,\\fscx100\\fscy100)}';
      case 'neon-pop':
        return `{\\blur2.2\\fscx108\\fscy108\\t(0,120,\\fscx100\\fscy100)}`;
      case 'editorial-box':
        return '{\\fad(60,40)}';
      case 'minimal':
        return '{\\fad(80,60)}';
      default:
        return '';
    }
  };

  const buildPrimaryEvents = (sourceSegs: TranscriptSegment[]): Array<{ start: number; end: number; text: string }> => {
    const events: Array<{ start: number; end: number; text: string }> = [];
    const animPrefix = formatEntryAnimation();

    const AUTO_SPOTLIGHT_SKIP = new Set([
      'this',
      'that',
      'they',
      'them',
      'have',
      'with',
      'from',
      'just',
      'your',
      'like',
      'about',
      'into',
      'here',
      'there',
      'what',
      'when',
      'then',
      'some',
      'very',
    ]);

    for (const seg of sourceSegs) {
      const rawWords =
        Array.isArray(seg.words) && seg.words.length > 0
          ? seg.words
          : buildWordTimings(seg.text, seg.start, seg.end);
      // Sanitize every token to strip raw YouTube artifacts (>>, [__], __], [Music]) before burning ASS!
      const words = rawWords
        .map((w) => ({ ...w, word: sanitizeSubtitleText(w.word) }))
        .filter((w) => w.word.length > 0);
      if (words.length === 0) continue;

      // Pause-aware grouping: split caption lines whenever there is a >= 0.55s speech pause
      // so subtitles disappear cleanly during silence and pop right back when the speaker resumes!
      const groups: WordTiming[][] = [];
      let currentGroup: WordTiming[] = [];
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const prev = currentGroup[currentGroup.length - 1];
        const hasLongPause = prev && w.start - prev.end >= 0.55;
        if (currentGroup.length > 0 && (currentGroup.length >= chunkSize || hasLongPause)) {
          groups.push(currentGroup);
          currentGroup = [];
        }
        currentGroup.push(w);
      }
      if (currentGroup.length > 0) groups.push(currentGroup);

      for (const group of groups) {
        // Map EVERY word individually to its exact remapped output timestamp
        const mappedWords = group
          .map((w) => {
            const rStart = Math.max(0, w.start - clipStart);
            const rEnd = Math.max(rStart + 0.04, w.end - clipStart);
            const oStart = remapTime(rStart);
            const oEnd = remapTime(rEnd);
            if (oStart === null || oEnd === null) return null;
            return {
              w,
              start: Number(oStart.toFixed(3)),
              end: Number(Math.max(oStart + 0.04, oEnd).toFixed(3)),
            };
          })
          .filter((item): item is { w: WordTiming; start: number; end: number } => item !== null);

        if (mappedWords.length === 0) continue;
        const outStart = mappedWords[0].start;
        const outEnd = mappedWords[mappedWords.length - 1].end;
        if (outEnd <= outStart + 0.04) continue;

        // Enforce strict monotonic word intervals inside the group without losing real word timing
        for (let idx = 1; idx < mappedWords.length; idx++) {
          if (mappedWords[idx].start < mappedWords[idx - 1].end) {
            const boundary = Math.max(mappedWords[idx - 1].start + 0.04, mappedWords[idx].start);
            mappedWords[idx - 1].end = Number(boundary.toFixed(3));
            mappedWords[idx].start = Number(boundary.toFixed(3));
            mappedWords[idx].end = Number(
              Math.max(mappedWords[idx].start + 0.04, mappedWords[idx].end).toFixed(3)
            );
          }
        }

        if (preset === 'karaoke') {
          // True frame-accurate karaoke sweep using each word's EXACT duration + inter-word pause spacers!
          const karaokeParts: string[] = [];
          for (let idx = 0; idx < mappedWords.length; idx++) {
            const mw = mappedWords[idx];
            if (idx > 0) {
              const gapSec = Math.max(0, mw.start - mappedWords[idx - 1].end);
              const gapCs = Math.round(gapSec * 100);
              if (gapCs >= 2) {
                karaokeParts.push(`{\\k${gapCs}} `);
              } else {
                karaokeParts.push(' ');
              }
            }
            const wordCs = Math.max(4, Math.round((mw.end - mw.start) * 100));
            const display = escapeAssText(captionStyle.uppercase ? mw.w.word.toUpperCase() : mw.w.word);
            karaokeParts.push(`{\\kf${wordCs}}${display}`);
          }
          events.push({
            start: outStart,
            end: outEnd,
            text: `{\\1c${highlightColor}\\2c${textColor}}${karaokeParts.join('')}`,
          });
          continue;
        }

        const matchedAnyEmphasis = mappedWords.some(
          ({ w }) => w.highlight || emphasisSet.has(normalizeWord(w.word))
        );
        let autoHighlightIdx = -1;
        if (
          !matchedAnyEmphasis &&
          (preset === 'neon-pop' || preset === 'hormozi' || preset === 'kinetic') &&
          mappedWords.length >= 2
        ) {
          let bestLen = 0;
          mappedWords.forEach(({ w }, idx) => {
            const norm = normalizeWord(w.word);
            if (norm.length >= 4 && !AUTO_SPOTLIGHT_SKIP.has(norm) && norm.length >= bestLen) {
              bestLen = norm.length;
              autoHighlightIdx = idx;
            }
          });
          if (autoHighlightIdx === -1) {
            autoHighlightIdx = mappedWords.length - 1;
          }
        }

        // Exact Word-by-Word Highlight Progression across ALL presets!
        // Each word activates at its exact spoken timestamp mw.start and hands off seamlessly
        // to the next word at next.start (no uniform division, no early jump, no late lag!).
        const useWordByWordPop = mappedWords.length >= 2 && outEnd - outStart >= 0.16;

        if (useWordByWordPop) {
          mappedWords.forEach((activeMw, activeIdx) => {
            const wStart = activeMw.start;
            // Hold visual line cleanly across tiny inter-word breath gaps (< 0.40s) until next word starts
            const nextStart =
              activeIdx < mappedWords.length - 1 ? mappedWords[activeIdx + 1].start : outEnd;
            const gapToNext = Math.max(0, nextStart - activeMw.end);
            const wEnd =
              activeIdx === mappedWords.length - 1
                ? outEnd
                : gapToNext <= 0.4
                  ? nextStart
                  : activeMw.end;

            if (wEnd <= wStart + 0.03) return;

            const tokens = mappedWords.map(({ w }, idx) => {
              const display = escapeAssText(captionStyle.uppercase ? w.word.toUpperCase() : w.word);
              const norm = normalizeWord(w.word);
              const isActiveWord = idx === activeIdx;
              const isKeyword = w.highlight || emphasisSet.has(norm) || idx === autoHighlightIdx;
              if (isActiveWord) {
                if (preset === 'neon-pop') {
                  return `{\\c${highlightColor}\\b1\\fscx116\\fscy116\\t(0,75,\\fscx108\\fscy108)\\blur2.6}${display}{\\c${textColor}\\fscx100\\fscy100\\blur1.2}`;
                }
                if (preset === 'hormozi' || preset === 'kinetic') {
                  return `{\\c${highlightColor}\\b1\\fscx115\\fscy115\\t(0,70,\\fscx106\\fscy106)}${display}{\\c${textColor}\\fscx100\\fscy100}`;
                }
                // editorial-box, broadcast, minimal: crisp color active-word spotlight without bounce
                return `{\\c${highlightColor}\\b1}${display}{\\c${textColor}}`;
              }
              if (isKeyword && (preset === 'hormozi' || preset === 'neon-pop' || preset === 'kinetic')) {
                return `{\\c${highlightColor}\\b1}${display}{\\c${textColor}}`;
              }
              return display;
            });
            events.push({
              start: wStart,
              end: wEnd,
              text: `${activeIdx === 0 ? animPrefix : ''}${tokens.join(' ')}`,
            });
          });
        } else {
          const styledTokens = mappedWords.map(({ w }, idx) => {
            const display = escapeAssText(captionStyle.uppercase ? w.word.toUpperCase() : w.word);
            const norm = normalizeWord(w.word);
            const isEmphasized =
              w.highlight || emphasisSet.has(norm) || idx === autoHighlightIdx;
            if (isEmphasized) {
              if (preset === 'neon-pop') {
                return `{\\c${highlightColor}\\b1\\blur3}${display}{\\c${textColor}\\blur1.6}`;
              }
              return `{\\c${highlightColor}\\b1}${display}{\\c${textColor}}`;
            }
            return display;
          });

          events.push({
            start: outStart,
            end: outEnd,
            text: `${animPrefix}${styledTokens.join(' ')}`,
          });
        }
      }
    }
    return deOverlapAssEvents(events);
  };

  // Preserve exact original word timings when projecting English/Hinglish phonetic tracks!
  const originalById = new Map(slicedOriginal.map((s) => [s.id, s]));
  const englishAsTranscript: TranscriptSegment[] = validTranslated.map((t) => {
    const matchedOrig =
      originalById.get(t.id) ??
      slicedOriginal.find((s) => Math.abs(s.start - t.start) <= 0.35 && Math.abs(s.end - t.end) <= 0.6);
    const sourceWords =
      matchedOrig && Array.isArray(matchedOrig.words) && matchedOrig.words.length > 0
        ? matchedOrig.words
        : [];
    const mappedWords = mapTranslatedTextToWordTimings(
      t.englishText,
      sourceWords,
      t.start,
      t.end
    );
    return {
      id: t.id,
      start: mappedWords[0]?.start ?? t.start,
      end: mappedWords[mappedWords.length - 1]?.end ?? t.end,
      speaker: matchedOrig?.speaker || 'Speaker',
      text: t.englishText,
      words: mappedWords,
    };
  });

  const primarySegs =
    effectiveMode === 'original' ? slicedOriginal : englishAsTranscript;
  const primaryEvents = buildPrimaryEvents(primarySegs);

  for (const ev of primaryEvents) {
    lines.push(
      `Dialogue: 1,${formatAssTime(ev.start)},${formatAssTime(ev.end)},ProReel,,0,0,0,,${ev.text}`
    );
  }

  // In Bilingual mode (English + Original language), add a clean secondary original-language track below!
  if (effectiveMode === 'bilingual') {
    const rawSubEvents: Array<{ start: number; end: number; text: string }> = [];
    const subChunkSize = Math.max(4, chunkSize + 2);
    for (const seg of slicedOriginal) {
      const words =
        Array.isArray(seg.words) && seg.words.length > 0
          ? seg.words
          : buildWordTimings(seg.text, seg.start, seg.end);
      for (let i = 0; i < words.length; i += subChunkSize) {
        const group = words.slice(i, i + subChunkSize);
        const rawStart = Math.max(0, group[0].start - clipStart);
        const rawEnd = Math.max(rawStart + 0.25, group[group.length - 1].end - clipStart);
        const outStart = remapTime(rawStart);
        const outEnd = remapTime(rawEnd);
        if (outStart === null || outEnd === null || outEnd <= outStart + 0.08) continue;
        const text = escapeAssText(group.map((w) => w.word).join(' '));
        rawSubEvents.push({ start: outStart, end: outEnd, text: `{\\fad(50,40)}${text}` });
      }
    }
    const subEvents = deOverlapAssEvents(rawSubEvents);
    for (const ev of subEvents) {
      lines.push(
        `Dialogue: 0,${formatAssTime(ev.start)},${formatAssTime(ev.end)},ProReelSub,,0,0,0,,${ev.text}`
      );
    }
  }

  return lines.join('\n') + '\n';
}

/**
 * Technique E: Restrained Audio Design & Sound Effects planner
 * Picks mood-matched music bed and places restrained SFX (max 1-2 per reel at key beats only).
 */
export function buildDefaultAudioDesign(params: {
  category: ClipCategory;
  clipDuration: number;
  zoomKeyframes: ZoomKeyframe[];
  requestedMood?: MusicMood;
}): AudioDesignConfig {
  // Compulsory Original Audio: never mix synthetic music beds or harsh denoise filters on top
  // of the creator's original audio unless explicitly enabled by the user in the Pro Editor.
  const explicitMood: MusicMood =
    params.requestedMood && params.requestedMood !== 'none' ? params.requestedMood : 'none';

  return {
    musicMood: explicitMood,
    musicVolume: explicitMood === 'none' ? 0 : 0.12,
    duckMusicUnderSpeech: true,
    humRemoval: false,
    denoise: false,
    sfxEnabled: false,
    sfxCues: [],
  };
}

/**
 * Stage 3 Assembler: Builds a complete, machine-readable Edit Decision List (EDL)
 * combining Stage 1 multimodal signals + Stage 2 Senior Editor creative directives.
 */
export function assembleEditDecisionList(params: {
  transcript: TranscriptSegment[];
  clipStart: number;
  clipEnd: number;
  focalX: number;
  focalY: number;
  category: ClipCategory;
  hookLine: string;
  narrativeArc?: string;
  endingCta?: string;
  directorSummary?: string;
  generatedBy: 'gemini-senior-editor' | 'local-editorial-engine';
  signals?: MultimodalSignals;
  bRollLibrary: BRollLibraryAsset[];
  aiZoomHints?: Array<{
    offsetSec: number;
    durationSec?: number;
    scale: number;
    momentType: ZoomMomentType;
    reason: string;
  }>;
  aiEmphasisWords?: string[];
  aiBRollConcepts?: Array<{ concept: string; offsetSec: number; durationSec?: number; reason?: string }>;
  requestedMusicMood?: MusicMood;
  intelligentCuttingEnabled?: boolean;
  editingPolicy?: EditingPolicy | null;
}): EditDecisionList {
  const policy = params.editingPolicy;
  const allowZoom = !policy || policy.allowZoom;
  const allowCuts = !policy || policy.allowInteriorCuts;
  const allowBRoll = !policy || policy.allowBRoll;
  const allowMusic = !policy || policy.allowBackgroundMusic;
  const allowSfx = !policy || policy.allowSfx;

  const clipDuration = Math.max(2, Number((params.clipEnd - params.clipStart).toFixed(2)));
  const sliced = sliceTranscriptForRange(params.transcript, params.clipStart, params.clipEnd);
  const fullText = sliced.map((s) => s.text).join(' ') || params.hookLine;

  const cutting = allowCuts
    ? buildIntelligentCutSegments(
        params.transcript,
        params.clipStart,
        params.clipEnd,
        params.signals?.pauses ?? []
      )
    : {
        segments: [{ start: 0, end: clipDuration, keep: true, reason: 'keep' as const }],
        savedSeconds: 0,
        preservedDramaticPauses: 0,
      };

  const zoomKeyframes = allowZoom
    ? buildDynamicZoomKeyframes({
        clipDuration,
        focalX: params.focalX,
        focalY: params.focalY,
        transcriptSegments: params.transcript,
        clipStart: params.clipStart,
        sceneChanges: params.signals?.sceneChanges,
        aiHints: params.aiZoomHints,
      })
    : [];

  const emphasisWords = selectEmphasisWords(fullText, params.aiEmphasisWords ?? []);

  const bRollCues = allowBRoll
    ? matchContextualBRoll({
        transcriptSegments: params.transcript,
        clipStart: params.clipStart,
        clipEnd: params.clipEnd,
        library: params.bRollLibrary,
        aiConcepts: params.aiBRollConcepts,
      })
    : [];

  const baseAudioDesign = buildDefaultAudioDesign({
    category: params.category,
    clipDuration,
    zoomKeyframes,
    requestedMood: allowMusic ? params.requestedMusicMood : 'none',
  });
  const audioDesign: AudioDesignConfig = {
    ...baseAudioDesign,
    musicMood: allowMusic ? baseAudioDesign.musicMood : 'none',
    musicVolume: allowMusic ? baseAudioDesign.musicVolume : 0,
    sfxEnabled: allowSfx ? baseAudioDesign.sfxEnabled : false,
    sfxCues: allowSfx ? baseAudioDesign.sfxCues : [],
  };

  const directorSummary =
    params.directorSummary?.trim() ||
    `${CLIP_CATEGORY_LABELS[params.category]} edit: ${
      allowZoom ? `${zoomKeyframes.length} smooth zoom moves` : 'static camera (per instructions)'
    }, ${
      allowCuts && cutting.savedSeconds > 0
        ? `trimmed ${cutting.savedSeconds.toFixed(1)}s dead air/fillers while preserving ${cutting.preservedDramaticPauses} dramatic pause(s)`
        : 'clean natural dialogue flow preserved'
    }, ${
      allowBRoll && bRollCues.length > 0 ? `${bRollCues.length} contextual B-roll cue(s)` : 'speaker-focused framing'
    }, and ${policy && !policy.allowAudioProcessing ? 'raw untouched audio' : '-14 LUFS broadcast audio mastering'}.`;

  return {
    version: 1,
    generatedBy: params.generatedBy,
    generatedAt: new Date().toISOString(),
    directorSummary,
    narrativeArc:
      params.narrativeArc?.trim() ||
      `Hook ("${params.hookLine.slice(0, 64)}") → Context & core insight → Clean payoff.`,
    endingCta: params.endingCta?.trim() || 'Follow for more breakdowns like this.',
    intelligentCuttingEnabled: allowCuts && (params.intelligentCuttingEnabled ?? cutting.savedSeconds >= 0.4),
    cutSegments: cutting.segments,
    savedSecondsByCutting: cutting.savedSeconds,
    preservedDramaticPauses: cutting.preservedDramaticPauses,
    dynamicZoomEnabled: allowZoom,
    zoomKeyframes,
    captionDirectives: {
      emphasisWords,
      safePositionY: 72,
      maxWordsPerLine: 4,
    },
    bRollCues,
    audioDesign,
    signals: params.signals,
  };
}
