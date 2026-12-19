import type {
  StreamAnalysisReport,
  StreamWindowSummary,
  TranscriptSegment,
} from './types.ts';
import { transliterateToEnglishPronunciation } from './transliteration.ts';

export interface AdaptiveStreamWindow {
  index: number;
  startTime: number;
  endTime: number;
  duration: number;
  segments: TranscriptSegment[];
  wordCount: number;
  speechWps: number;
}

export interface ScoredStreamWindow extends AdaptiveStreamWindow {
  signalScore: number; // 0..100 local viral-potential score
  decision: 'hot' | 'candidate' | 'skipped';
  reason: string;
  matchedTriggers: string[];
}

// Multilingual + Romanized Hinglish + English high-retention hook & emotion triggers
const VIRAL_HOOK_TRIGGERS: Array<{ pattern: RegExp; weight: number; label: string }> = [
  {
    pattern: /\b(secret|mistake|never|stop|nobody|truth|shocking|insane|crazy|unbelievable|exposed|warning|hack|free|100%|million|billion|crore|lakh|first time|world record|banned)\b/i,
    weight: 16,
    label: 'high-curiosity-hook',
  },
  {
    pattern: /\b(bhai|dekho|khatam|maza|paise|paisa|supercar|police|finally|actually|definitely|seriously|literally|wait|watch this|look at|oh my god|omg|no way|wtf|arey|are|bhaago|ruk)\b/i,
    weight: 13,
    label: 'high-energy-reaction',
  },
  {
    pattern: /\b(how to|why you|here is why|the reason|top \d+|3 things|5 things|50 new|biggest|worst|best|most people|don't|never do|always)\b/i,
    weight: 14,
    label: 'educational-value-hook',
  },
  {
    pattern: /\b(but|however|lekin|kyunki|matlab|plot twist|turns out|suddenly|then|that's when|until)\b/i,
    weight: 9,
    label: 'story-pivot',
  },
  {
    pattern: /[?!]|(\b\d{2,}\b)/,
    weight: 8,
    label: 'question-or-stat',
  },
];

/**
 * Computes optimal semantic window size for any stream from 2 minutes up to 15+ hours (54,000+ sec).
 */
export function computeAdaptiveWindowSizing(totalDurationSec: number): {
  windowSec: number;
  overlapSec: number;
} {
  if (totalDurationSec <= 1200) {
    // <= 20 min
    return { windowSec: 120, overlapSec: 12 };
  }
  if (totalDurationSec <= 7200) {
    // 20 min – 2 hours
    return { windowSec: 210, overlapSec: 16 };
  }
  // 2 hours – 15+ hours ultra-long stream
  return { windowSec: 300, overlapSec: 20 };
}

/**
 * Splits any length stream (including 12–15 hour streams with 15,000+ transcript segments)
 * into clean overlapping time windows snapped to cue boundaries in O(N) time (< 20ms).
 */
export function partitionStreamIntoAdaptiveWindows(
  transcript: TranscriptSegment[],
  totalDurationSec: number
): { windows: AdaptiveStreamWindow[]; windowSizeSec: number } {
  const sorted = [...transcript].sort((a, b) => a.start - b.start);
  const effectiveDuration = Math.max(
    totalDurationSec || 0,
    sorted.length > 0 ? sorted[sorted.length - 1].end : 0
  );
  const { windowSec, overlapSec } = computeAdaptiveWindowSizing(effectiveDuration);

  if (sorted.length === 0 || effectiveDuration <= 0) {
    return { windows: [], windowSizeSec: windowSec };
  }

  const stride = Math.max(30, windowSec - overlapSec);
  const windows: AdaptiveStreamWindow[] = [];

  // Two-pointer O(N) sweep so even 15 hours (180+ windows, 20k segments) executes in ~5ms
  let leftPtr = 0;
  let winIdx = 0;

  for (let start = 0; start < effectiveDuration; start += stride) {
    const end = Math.min(effectiveDuration, start + windowSec);
    if (end - start < 12 && windows.length > 0) break;

    while (leftPtr < sorted.length && sorted[leftPtr].end <= start) {
      leftPtr++;
    }

    const segs: TranscriptSegment[] = [];
    let scanPtr = leftPtr;
    while (scanPtr < sorted.length && sorted[scanPtr].start < end) {
      if (sorted[scanPtr].end > start) {
        segs.push(sorted[scanPtr]);
      }
      scanPtr++;
    }

    const actualStart = segs.length > 0 ? Math.max(start, segs[0].start) : start;
    const actualEnd = segs.length > 0 ? Math.min(end, segs[segs.length - 1].end) : end;
    const dur = Math.max(1, actualEnd - actualStart);

    let wordCount = 0;
    for (const s of segs) {
      const wc = s.words?.length || s.text.trim().split(/\s+/).filter(Boolean).length;
      wordCount += wc;
    }

    windows.push({
      index: winIdx++,
      startTime: Number(start.toFixed(1)),
      endTime: Number(end.toFixed(1)),
      duration: Number((end - start).toFixed(1)),
      segments: segs,
      wordCount,
      speechWps: Number((wordCount / dur).toFixed(2)),
    });

    if (end >= effectiveDuration) break;
  }

  return { windows, windowSizeSec: windowSec };
}

/**
 * Stage-1 High-Speed Local Viral Potential Gate:
 * Evaluates each window in microseconds to decide whether it contains real hook/viral potential
 * or should be SKIPPED (not compulsory to pull clips from boring/quiet splits!).
 */
export function scoreWindowViralPotential(
  window: AdaptiveStreamWindow,
  baselineWps: number,
  clipPrompt = ''
): ScoredStreamWindow {
  // Dead air / AFK / lobby waiting screen with almost no speech -> skip immediately
  if (window.segments.length === 0 || window.wordCount < 18) {
    return {
      ...window,
      signalScore: 5,
      decision: 'skipped',
      reason: 'Quiet / low-speech stretch — skipped',
      matchedTriggers: [],
    };
  }

  // Combine original + romanized phonetic text so Hinglish/Hindi triggers fire accurately
  const combinedText = window.segments
    .map((s) => `${s.text} ${s.romanizedText || transliterateToEnglishPronunciation(s.text)}`)
    .join(' ');

  let score = 22;
  const matchedTriggers: string[] = [];

  for (const rule of VIRAL_HOOK_TRIGGERS) {
    const matches = combinedText.match(new RegExp(rule.pattern.source, 'gi'));
    if (matches && matches.length > 0) {
      const cappedBoost = Math.min(rule.weight * 1.6, rule.weight + (matches.length - 1) * 3);
      score += cappedBoost;
      matchedTriggers.push(rule.label);
    }
  }

  // Speech energy / pacing spike above stream baseline signals excitement or tight explanation
  const safeBaseline = Math.max(1.2, baselineWps);
  const energyRatio = window.speechWps / safeBaseline;
  if (energyRatio >= 1.2) {
    score += 14;
    matchedTriggers.push('speech-energy-spike');
  } else if (energyRatio >= 0.95) {
    score += 7;
  } else if (energyRatio < 0.45) {
    score -= 10;
  }

  // Prompt relevance boost (ClipAnything targeting)
  const promptTokens = clipPrompt
    .toLowerCase()
    .split(/[^a-z0-9\p{L}]+/u)
    .filter((t) => t.length >= 3);
  if (promptTokens.length > 0) {
    const lowerCombined = combinedText.toLowerCase();
    let promptHits = 0;
    for (const pt of promptTokens) {
      if (lowerCombined.includes(pt)) promptHits++;
    }
    if (promptHits > 0) {
      score += Math.min(28, promptHits * 11);
      matchedTriggers.push(`prompt-match(${promptHits})`);
    }
  }

  // Sustained narrative substance bonus (enough cues to form a complete Hook -> Context -> Payoff clip)
  if (window.segments.length >= 4 && window.wordCount >= 45) {
    score += 8;
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));

  if (finalScore >= 58) {
    return {
      ...window,
      signalScore: finalScore,
      decision: 'hot',
      reason: `Strong viral signals (${matchedTriggers.slice(0, 3).join(', ') || 'high energy'})`,
      matchedTriggers,
    };
  }
  if (finalScore >= 40) {
    return {
      ...window,
      signalScore: finalScore,
      decision: 'candidate',
      reason: `Moderate hook potential (${matchedTriggers.slice(0, 2).join(', ') || 'steady pacing'})`,
      matchedTriggers,
    };
  }

  return {
    ...window,
    signalScore: finalScore,
    decision: 'skipped',
    reason: 'Low viral hook signal — skipped (not compulsory)',
    matchedTriggers,
  };
}

/**
 * Selects high-potential windows across a stream of ANY length (even 12–15 hours)
 * with temporal diversity across hours/acts while skipping boring/low-signal splits!
 */
export function selectCandidateWindowsForAi(params: {
  transcript: TranscriptSegment[];
  totalDurationSec: number;
  clipPrompt?: string;
  maxWindowsToScan?: number;
  desiredClips?: number;
}): {
  windowSizeSec: number;
  allScoredWindows: ScoredStreamWindow[];
  selectedForAi: ScoredStreamWindow[];
  skippedWindows: ScoredStreamWindow[];
} {
  const {
    transcript,
    totalDurationSec,
    clipPrompt = '',
    maxWindowsToScan,
    desiredClips = 6,
  } = params;
  const { windows, windowSizeSec } = partitionStreamIntoAdaptiveWindows(
    transcript,
    totalDurationSec
  );

  if (windows.length === 0) {
    return {
      windowSizeSec,
      allScoredWindows: [],
      selectedForAi: [],
      skippedWindows: [],
    };
  }

  const effectiveDuration = Math.max(
    totalDurationSec || 0,
    windows[windows.length - 1]?.endTime ?? 0
  );

  const nonZeroWps = windows.filter((w) => w.speechWps > 0.3).map((w) => w.speechWps);
  const baselineWps =
    nonZeroWps.length > 0
      ? nonZeroWps.reduce((a, b) => a + b, 0) / nonZeroWps.length
      : 2.2;

  const scored = windows.map((w) => scoreWindowViralPotential(w, baselineWps, clipPrompt));

  // Adaptive AI scan budget scales with both stream length AND requested clip count (capped <= 16 for speed)
  const defaultBudget =
    windows.length <= 6
      ? windows.length
      : windows.length <= 16
        ? Math.min(windows.length, Math.max(8, Math.ceil(desiredClips * 1.25)))
        : Math.min(
            16,
            Math.max(
              effectiveDuration >= 3600 ? 12 : 10,
              Math.ceil(desiredClips * 1.5),
              Math.ceil(windows.length * 0.14)
            )
          );
  const budget = Math.max(1, Math.min(windows.length, maxWindowsToScan ?? defaultBudget));

  // Only windows passing the signal gate ('hot' or 'candidate') are eligible — NOT compulsory per split!
  const eligible = scored.filter((w) => w.decision !== 'skipped');

  // Ensure EVERY chronological act with real speech has representation in `pool` so a loud Act 1
  // never starves Acts 2–6 on a 2.5-hour+ stream, while still keeping true AFK/quiet stretches skipped!
  const minWindowsNeeded = Math.min(windows.length, Math.max(4, Math.ceil(desiredClips * 1.2)));
  const actCount = Math.min(
    effectiveDuration >= 3600 ? 6 : 4,
    Math.max(1, Math.min(budget, windows.length))
  );
  const actSpan = Math.max(1, effectiveDuration / actCount);

  const mergedIds = new Set<number>(eligible.map((w) => w.index));
  const speechByAct = new Map<number, ScoredStreamWindow[]>();
  for (const w of scored) {
    if (w.wordCount < 12) continue;
    const act = Math.min(actCount - 1, Math.floor(w.startTime / actSpan));
    const list = speechByAct.get(act) ?? [];
    list.push(w);
    speechByAct.set(act, list);
  }
  for (const list of speechByAct.values()) {
    list.sort((a, b) => b.signalScore - a.signalScore);
  }

  // Guarantee up to 2 best non-silent windows per act if that act has real dialogue but fell just below gate
  const minPerAct = Math.max(1, Math.floor(budget / Math.max(1, actCount)));
  for (let act = 0; act < actCount; act++) {
    const actList = speechByAct.get(act) ?? [];
    const existingInAct = actList.filter((w) => mergedIds.has(w.index)).length;
    if (existingInAct < minPerAct) {
      let needed = minPerAct - existingInAct;
      for (const cand of actList) {
        if (mergedIds.has(cand.index)) continue;
        // Never force truly dead/routine 2-hour AFK stretches (signalScore < 28)
        if (cand.signalScore < 28 && eligible.length >= minWindowsNeeded) continue;
        mergedIds.add(cand.index);
        needed--;
        if (needed <= 0) break;
      }
    }
  }

  if (mergedIds.size < minWindowsNeeded) {
    let round = 0;
    while (mergedIds.size < minWindowsNeeded && round < windows.length) {
      let added = false;
      for (let act = 0; act < actCount; act++) {
        const cand = speechByAct.get(act)?.[round];
        if (cand && !mergedIds.has(cand.index)) {
          mergedIds.add(cand.index);
          added = true;
          if (mergedIds.size >= minWindowsNeeded) break;
        }
      }
      if (!added) break;
      round++;
    }
  }

  const pool = scored.filter((w) => mergedIds.has(w.index));

  // Strict round-robin temporal bucket diversity across the FULL timeline (0%..100%)
  // Guarantees 2.5h–15h streams scan peaks from EVERY act instead of clustering in the first 20–40 min!
  const actBuckets: ScoredStreamWindow[][] = Array.from({ length: actCount }, () => []);
  for (const w of pool) {
    const act = Math.min(actCount - 1, Math.max(0, Math.floor(w.startTime / actSpan)));
    actBuckets[act].push(w);
  }
  for (const bucket of actBuckets) {
    bucket.sort((a, b) => b.signalScore - a.signalScore);
  }

  const selectedOrdered: ScoredStreamWindow[] = [];
  const selectedIds = new Set<number>();

  if (pool.length <= budget) {
    // Still interleave round-robin across acts so AI scans early, mid, and late acts together!
    let round = 0;
    while (selectedOrdered.length < pool.length) {
      let added = false;
      for (let act = 0; act < actCount; act++) {
        const cand = actBuckets[act][round];
        if (cand && !selectedIds.has(cand.index)) {
          selectedIds.add(cand.index);
          selectedOrdered.push(cand);
          added = true;
        }
      }
      if (!added) break;
      round++;
    }
  } else {
    // Round-robin pick best window from Act 0, Act 1, ..., Act N-1 repeatedly until budget is filled
    let round = 0;
    while (selectedOrdered.length < budget) {
      let added = false;
      for (let act = 0; act < actCount; act++) {
        const cand = actBuckets[act][round];
        if (cand && !selectedIds.has(cand.index)) {
          selectedIds.add(cand.index);
          selectedOrdered.push(cand);
          added = true;
          if (selectedOrdered.length >= budget) break;
        }
      }
      if (!added) break;
      round++;
    }
  }

  const finalScored: ScoredStreamWindow[] = scored.map((w) => {
    if (selectedIds.has(w.index)) {
      return w.decision === 'skipped'
        ? { ...w, decision: 'candidate', reason: 'Top available segment in act' }
        : w;
    }
    return {
      ...w,
      decision: 'skipped',
      reason:
        w.decision === 'skipped'
          ? w.reason
          : 'Outranked by stronger viral windows elsewhere in stream',
    };
  });

  const finalByIndex = new Map(finalScored.map((w) => [w.index, w]));
  // Preserve act-interleaved round-robin order so parallel workers scan the ENTIRE stream evenly!
  const selectedForAi = selectedOrdered
    .map((w) => finalByIndex.get(w.index)!)
    .filter(Boolean);
  const skippedWindows = finalScored.filter((w) => !selectedIds.has(w.index));

  return {
    windowSizeSec,
    allScoredWindows: finalScored,
    selectedForAi,
    skippedWindows,
  };
}

export function buildStreamAnalysisReport(params: {
  totalDurationSec: number;
  windowSizeSec: number;
  allScoredWindows: ScoredStreamWindow[];
  clipsPerWindowIndex: Map<number, number>;
  extractionMode: StreamAnalysisReport['extractionMode'];
  processingMs: number;
}): StreamAnalysisReport {
  const {
    totalDurationSec,
    windowSizeSec,
    allScoredWindows,
    clipsPerWindowIndex,
    extractionMode,
    processingMs,
  } = params;

  const summaries: StreamWindowSummary[] = allScoredWindows.map((w) => ({
    index: w.index,
    startTime: w.startTime,
    endTime: w.endTime,
    duration: w.duration,
    wordCount: w.wordCount,
    speechWps: w.speechWps,
    signalScore: w.signalScore,
    decision: w.decision,
    reason: w.reason,
    matchedTriggers: w.matchedTriggers,
    clipsFound: clipsPerWindowIndex.get(w.index) ?? 0,
  }));

  const scannedWindows = summaries.filter((w) => w.decision !== 'skipped').length;
  const skippedWindows = summaries.length - scannedWindows;
  let clipsFound = 0;
  for (const count of clipsPerWindowIndex.values()) clipsFound += count;

  return {
    totalDurationSec: Number(totalDurationSec.toFixed(1)),
    windowSizeSec,
    totalWindows: summaries.length,
    scannedWindows,
    skippedWindows,
    clipsFound,
    extractionMode,
    processingMs: Math.round(processingMs),
    windows: summaries,
  };
}
