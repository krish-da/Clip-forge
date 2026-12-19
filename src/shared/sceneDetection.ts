import type {
  SceneCutAction,
  SceneCutPoint,
  SceneDetectionResult,
  SceneDetectionSensitivity,
  SceneTransitionKind,
  TranscriptSegment,
  ZoomKeyframe,
} from './types';

export interface RawVisualTransitionEvent {
  relTime: number; // seconds relative to clip start
  score: number; // 0..1 FFmpeg scene score or normalized RGB frame-delta
  kind?: 'hard-cut' | 'camera-angle' | 'lighting-shift';
  note?: string;
}

export interface RawSemanticShiftEvent {
  relTime: number; // seconds relative to clip start
  score: number; // 0..100 semantic shift strength
  label: string;
  reason: string;
  kind?: 'topic-pivot' | 'speaker-turn' | 'narrative-beat';
}

export interface NormalizedVisualTransition {
  relTime: number;
  visualScore: number; // 0..100
  kind: 'hard-cut' | 'camera-angle' | 'lighting-shift';
  label: string;
  reason: string;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were',
  'have', 'has', 'had', 'from', 'they', 'them', 'their', 'what', 'when', 'where',
  'which', 'about', 'into', 'just', 'like', 'very', 'really', 'then', 'than',
  'also', 'only', 'some', 'more', 'most', 'can', 'will', 'would', 'could', 'should',
  'not', 'dont', 'didnt', 'doesnt', 'cant', 'wont', 'its', 'out', 'all', 'one', 'two',
  'hai', 'hain', 'tha', 'thi', 'the', 'aur', 'mein', 'ko', 'ka', 'ki', 'ke', 'se', 'ye', 'woh', 'kya',
]);

const DISCOURSE_PIVOT_PATTERNS: Array<{ regex: RegExp; label: string; score: number }> = [
  { regex: /^(wait|hold on|stop|listen|look|dekho|suno)\b/i, label: 'Attention Pivot', score: 82 },
  { regex: /^(but|however|except|although|instead|on the other hand|lekin|par|magar)\b/i, label: 'Contrast Turn', score: 78 },
  { regex: /^(actually|honestly|truth is|the secret|here'?s the thing|asli baat|sach)\b/i, label: 'Reveal Beat', score: 84 },
  { regex: /^(now|next|second|third|step \d+|finally|in conclusion|so basically|ab|phir)\b/i, label: 'Topic Transition', score: 74 },
  { regex: /\b(plot twist|here'?s why|the reason|never do|biggest mistake|game changer)\b/i, label: 'Hook / Payoff Shift', score: 80 },
];

export const SENSITIVITY_CONFIG: Record<
  SceneDetectionSensitivity,
  {
    ffmpegSceneThreshold: number;
    minConfidence: number;
    minSpacingSec: number;
    maxCutPoints: number;
  }
> = {
  strict: {
    ffmpegSceneThreshold: 0.34,
    minConfidence: 68,
    minSpacingSec: 2.6,
    maxCutPoints: 6,
  },
  balanced: {
    ffmpegSceneThreshold: 0.24,
    minConfidence: 52,
    minSpacingSec: 1.8,
    maxCutPoints: 10,
  },
  high: {
    ffmpegSceneThreshold: 0.16,
    minConfidence: 38,
    minSpacingSec: 1.2,
    maxCutPoints: 15,
  },
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function tokenizeContentWords(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 1;
  let intersection = 0;
  for (const word of a) {
    if (b.has(word)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 1;
}

/**
 * Normalizes raw FFmpeg scene-cut scores and frame-delta events into deduplicated
 * 0..100 visual transition candidates.
 */
export function normalizeVisualTransitions(
  rawEvents: RawVisualTransitionEvent[],
  clipDuration: number,
  sensitivity: SceneDetectionSensitivity = 'balanced'
): NormalizedVisualTransition[] {
  const dur = Math.max(1, clipDuration);
  const cfg = SENSITIVITY_CONFIG[sensitivity];
  const minRawScore = Math.max(0.11, cfg.ffmpegSceneThreshold * 0.72);

  const sorted = [...rawEvents]
    .filter(
      (ev) =>
        Number.isFinite(ev.relTime) &&
        Number.isFinite(ev.score) &&
        ev.relTime >= 0.25 &&
        ev.relTime <= dur - 0.25 &&
        ev.score >= minRawScore
    )
    .sort((a, b) => a.relTime - b.relTime);

  // Merge detections occurring within 0.65s (e.g., cross-dissolves or flash frames)
  const merged: RawVisualTransitionEvent[] = [];
  for (const ev of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && ev.relTime - prev.relTime < 0.65) {
      if (ev.score > prev.score) {
        merged[merged.length - 1] = ev;
      }
    } else {
      merged.push(ev);
    }
  }

  return merged.map((ev) => {
    const rawScore = clamp(ev.score, 0, 1);
    const visualScore = Math.round(clamp(32 + rawScore * 96, 35, 99));
    const kind: 'hard-cut' | 'camera-angle' | 'lighting-shift' =
      ev.kind ??
      (rawScore >= 0.4 ? 'hard-cut' : rawScore >= 0.24 ? 'camera-angle' : 'lighting-shift');

    const label =
      kind === 'hard-cut'
        ? 'Hard Visual Cut'
        : kind === 'camera-angle'
          ? 'Camera Angle Shift'
          : 'Visual Motion / Lighting Shift';

    const reason =
      ev.note?.trim() ||
      (kind === 'hard-cut'
        ? `Strong frame transition (${Math.round(rawScore * 100)}% visual delta)`
        : kind === 'camera-angle'
          ? `Shot/framing transition (${Math.round(rawScore * 100)}% visual delta)`
          : `Subtle visual energy shift (${Math.round(rawScore * 100)}% frame delta)`);

    return {
      relTime: round2(ev.relTime),
      visualScore,
      kind,
      label,
      reason,
    };
  });
}

/**
 * Deterministic semantic shift detector used both as standalone fast NLP analysis
 * and as reliable fallback when LLM semantic analysis is rate-limited.
 */
export function detectSemanticShiftsLocally(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number
): RawSemanticShiftEvent[] {
  const clipDur = Math.max(1, clipEnd - clipStart);
  const inRange = segments
    .filter((seg) => seg.end > clipStart + 0.2 && seg.start < clipEnd - 0.2)
    .sort((a, b) => a.start - b.start);

  if (inRange.length < 2) return [];

  const events: RawSemanticShiftEvent[] = [];

  for (let i = 1; i < inRange.length; i++) {
    const prev = inRange[i - 1];
    const curr = inRange[i];
    const relTime = round2(curr.start - clipStart);
    if (relTime < 0.8 || relTime > clipDur - 0.8) continue;

    const prevText = (prev.romanizedText || prev.text || '').trim();
    const currText = (curr.romanizedText || curr.text || '').trim();
    if (!currText) continue;

    let bestScore = 0;
    let bestLabel = 'Semantic Beat';
    let bestKind: 'topic-pivot' | 'speaker-turn' | 'narrative-beat' = 'narrative-beat';
    const reasons: string[] = [];

    // 1. Speaker change detection
    const prevSpeaker = (prev.speaker || '').trim().toLowerCase();
    const currSpeaker = (curr.speaker || '').trim().toLowerCase();
    if (prevSpeaker && currSpeaker && prevSpeaker !== currSpeaker) {
      bestScore = Math.max(bestScore, 84);
      bestLabel = `Speaker Turn (${curr.speaker})`;
      bestKind = 'speaker-turn';
      reasons.push(`Speaker switches from ${prev.speaker} to ${curr.speaker}`);
    }

    // 2. Discourse / narrative pivot markers
    for (const pattern of DISCOURSE_PIVOT_PATTERNS) {
      if (pattern.regex.test(currText)) {
        const pivotReason = `Discourse pivot: "${currText.slice(0, 44)}${currText.length > 44 ? '…' : ''}"`;
        if (pattern.score > bestScore) {
          bestScore = pattern.score;
          bestLabel = pattern.label;
          bestKind = 'topic-pivot';
          reasons.unshift(pivotReason);
        } else {
          reasons.push(pivotReason);
        }
        break;
      }
    }

    // 3. Question -> Answer payoff boundary
    if (prevText.endsWith('?')) {
      const qaScore = 79;
      const qaReason = 'Transitions from question setup into direct answer';
      if (qaScore > bestScore) {
        bestScore = qaScore;
        bestLabel = 'Q&A Payoff Turn';
        bestKind = 'narrative-beat';
        reasons.unshift(qaReason);
      } else {
        reasons.push(qaReason);
      }
    }

    // 4. Lexical topic shift (low Jaccard overlap across substantial clauses)
    const prevTokens = tokenizeContentWords(prevText);
    const currTokens = tokenizeContentWords(currText);
    if (prevTokens.size >= 3 && currTokens.size >= 3) {
      const sim = jaccardSimilarity(prevTokens, currTokens);
      if (sim <= 0.12) {
        const topicScore = Math.round(74 - sim * 40);
        const topicReason = 'Fresh subject/vocabulary shift between consecutive lines';
        if (topicScore > bestScore) {
          bestScore = topicScore;
          bestLabel = 'Topic Shift';
          bestKind = 'topic-pivot';
          reasons.unshift(topicReason);
        } else {
          reasons.push(topicReason);
        }
      }
    }

    // 5. Meaningful narrative pause between segments
    const pauseGap = curr.start - prev.end;
    if (pauseGap >= 0.85) {
      const pauseScore = Math.round(clamp(62 + pauseGap * 12, 64, 82));
      const pauseReason = `${pauseGap.toFixed(1)}s natural pause before next thought`;
      if (pauseScore > bestScore) {
        bestScore = pauseScore;
        bestLabel = 'Narrative Pause Beat';
        bestKind = 'narrative-beat';
        reasons.unshift(pauseReason);
      } else {
        reasons.push(pauseReason);
      }
    }

    // Compound boost when multiple semantic cues fire at the same boundary
    if (bestScore > 0) {
      const bonus = Math.min(12, (reasons.length - 1) * 6);
      events.push({
        relTime,
        score: clamp(bestScore + bonus, 40, 96),
        label: bestLabel,
        reason: reasons.slice(0, 2).join(' · '),
        kind: bestKind,
      });
    }
  }

  return events;
}

function chooseRecommendedAction(
  relTime: number,
  clipDuration: number,
  source: SceneCutPoint['source'],
  confidence: number
): SceneCutAction {
  const earlyTrimWindow = Math.min(4.2, clipDuration * 0.22);
  const lateTrimWindow = Math.max(clipDuration - 4.2, clipDuration * 0.8);
  if (relTime <= earlyTrimWindow) return 'trim-in';
  if (relTime >= lateTrimWindow) return 'trim-out';
  if (source === 'hybrid' || confidence >= 72) return 'split-clip';
  return 'pattern-interrupt';
}

/**
 * Fuses visual transitions (FFmpeg scene-score / frame-diff) and semantic content
 * shifts (Gemini / local NLP) into ranked, deduplicated, actionable cut points.
 */
export function fuseVisualAndSemanticCutPoints(params: {
  visualEvents: RawVisualTransitionEvent[];
  semanticEvents: RawSemanticShiftEvent[];
  clipStart: number;
  clipDuration: number;
  sensitivity?: SceneDetectionSensitivity;
  engine?: SceneDetectionResult['engine'];
  processingMs?: number;
}): SceneDetectionResult {
  const sensitivity = params.sensitivity ?? 'balanced';
  const cfg = SENSITIVITY_CONFIG[sensitivity];
  const clipDur = Math.max(1, params.clipDuration);
  const edgeMargin = Math.min(1.5, clipDur * 0.12);

  const normalizedVisual = normalizeVisualTransitions(params.visualEvents, clipDur, sensitivity);
  const cleanSemantic = [...params.semanticEvents]
    .filter(
      (ev) =>
        Number.isFinite(ev.relTime) &&
        ev.relTime >= edgeMargin &&
        ev.relTime <= clipDur - edgeMargin
    )
    .map((ev) => ({
      relTime: round2(ev.relTime),
      score: Math.round(clamp(ev.score, 20, 99)),
      label: (ev.label || 'Semantic Shift').trim().slice(0, 48),
      reason: (ev.reason || 'Content transition detected').trim().slice(0, 160),
      kind: (ev.kind ?? 'topic-pivot') as 'topic-pivot' | 'speaker-turn' | 'narrative-beat',
    }))
    .sort((a, b) => a.relTime - b.relTime);

  const usedSemanticIdx = new Set<number>();
  const rawCandidates: Array<Omit<SceneCutPoint, 'id'>> = [];

  // Pair visual transitions with nearby semantic shifts (+/- 1.35s) into high-confidence hybrid cuts
  for (const vis of normalizedVisual) {
    if (vis.relTime < edgeMargin || vis.relTime > clipDur - edgeMargin) continue;

    let bestSemIdx = -1;
    let bestDist = 1.36;
    for (let j = 0; j < cleanSemantic.length; j++) {
      if (usedSemanticIdx.has(j)) continue;
      const dist = Math.abs(cleanSemantic[j].relTime - vis.relTime);
      if (dist < bestDist) {
        bestDist = dist;
        bestSemIdx = j;
      }
    }

    if (bestSemIdx >= 0) {
      usedSemanticIdx.add(bestSemIdx);
      const sem = cleanSemantic[bestSemIdx];
      // Prefer frame-accurate visual cut timestamp when visual transition is strong
      const fusedRel = vis.visualScore >= 55 ? vis.relTime : round2((vis.relTime + sem.relTime) / 2);
      const confidence = Math.round(
        clamp(vis.visualScore * 0.52 + sem.score * 0.52 + 14, 55, 99)
      );
      rawCandidates.push({
        relTime: fusedRel,
        absTime: round2(params.clipStart + fusedRel),
        source: 'hybrid',
        visualScore: vis.visualScore,
        semanticScore: sem.score,
        confidence,
        label: `${vis.label} + ${sem.label}`,
        reason: `${vis.reason} · ${sem.reason}`,
        recommendedAction: chooseRecommendedAction(fusedRel, clipDur, 'hybrid', confidence),
        transitionKind: vis.kind,
      });
    } else {
      const confidence = Math.round(clamp(vis.visualScore * 0.92, 30, 95));
      rawCandidates.push({
        relTime: vis.relTime,
        absTime: round2(params.clipStart + vis.relTime),
        source: 'visual',
        visualScore: vis.visualScore,
        semanticScore: 0,
        confidence,
        label: vis.label,
        reason: vis.reason,
        recommendedAction: chooseRecommendedAction(vis.relTime, clipDur, 'visual', confidence),
        transitionKind: vis.kind,
      });
    }
  }

  // Include unmatched semantic shifts
  for (let j = 0; j < cleanSemantic.length; j++) {
    if (usedSemanticIdx.has(j)) continue;
    const sem = cleanSemantic[j];
    const confidence = Math.round(clamp(sem.score * 0.92, 30, 94));
    rawCandidates.push({
      relTime: sem.relTime,
      absTime: round2(params.clipStart + sem.relTime),
      source: 'semantic',
      visualScore: 0,
      semanticScore: sem.score,
      confidence,
      label: sem.label,
      reason: sem.reason,
      recommendedAction: chooseRecommendedAction(sem.relTime, clipDur, 'semantic', confidence),
      transitionKind: sem.kind as SceneTransitionKind,
    });
  }

  // Filter by sensitivity threshold, resolve spacing collisions keeping highest confidence
  const qualifying = rawCandidates
    .filter((c) => c.confidence >= cfg.minConfidence)
    .sort((a, b) => b.confidence - a.confidence || a.relTime - b.relTime);

  const selected: Array<Omit<SceneCutPoint, 'id'>> = [];
  for (const cand of qualifying) {
    if (selected.length >= cfg.maxCutPoints) break;
    const tooClose = selected.some((s) => Math.abs(s.relTime - cand.relTime) < cfg.minSpacingSec);
    if (!tooClose) {
      selected.push(cand);
    }
  }

  // Sort final cut points chronologically for timeline & editor display
  selected.sort((a, b) => a.relTime - b.relTime);

  const cutPoints: SceneCutPoint[] = selected.map((c, idx) => ({
    ...c,
    id: `cut-${idx + 1}-${Math.round(c.relTime * 100)}`,
  }));

  const hybridCount = cutPoints.filter((c) => c.source === 'hybrid').length;
  const visualTransitionCount = cutPoints.filter(
    (c) => c.source === 'visual' || c.source === 'hybrid'
  ).length;
  const semanticShiftCount = cutPoints.filter(
    (c) => c.source === 'semantic' || c.source === 'hybrid'
  ).length;

  const summary =
    cutPoints.length === 0
      ? 'Continuous single-beat clip detected — no hard cut points needed at this sensitivity.'
      : `Detected ${cutPoints.length} suggested cut point${cutPoints.length === 1 ? '' : 's'} (${hybridCount} hybrid visual+semantic, ${visualTransitionCount} visual, ${semanticShiftCount} semantic).`;

  return {
    analyzedAt: new Date().toISOString(),
    sensitivity,
    engine: params.engine ?? 'multimodal-local-ffmpeg',
    visualTransitionCount,
    semanticShiftCount,
    hybridCount,
    processingMs: Math.max(1, Math.round(params.processingMs ?? 1)),
    summary,
    cutPoints,
  };
}

/**
 * Converts suggested AI scene cut points into dynamic zoom keyframes so editors
 * can synchronize pattern-interrupt camera moves directly with detected scene changes.
 */
export function buildZoomKeyframesFromSceneCuts(
  cutPoints: SceneCutPoint[],
  clipDuration: number,
  focalX = 50,
  focalY = 44
): ZoomKeyframe[] {
  const dur = Math.max(1, clipDuration);
  const sorted = [...cutPoints]
    .filter((c) => c.relTime >= 0.6 && c.relTime <= dur - 0.6)
    .sort((a, b) => a.relTime - b.relTime);

  if (sorted.length === 0) {
    return [
      {
        startOffset: 0,
        endOffset: round2(dur),
        scale: 1.0,
        focalX,
        focalY,
        momentType: 'normal',
        reason: 'Base framing (no internal scene cuts)',
      },
    ];
  }

  const boundaries = [0, ...sorted.map((c) => c.relTime), round2(dur)];
  const zoomPattern = [1.0, 1.12, 1.04, 1.16, 1.02, 1.14];
  const keyframes: ZoomKeyframe[] = [];

  for (let i = 0; i < boundaries.length - 1; i++) {
    const startOffset = round2(boundaries[i]);
    const endOffset = round2(boundaries[i + 1]);
    if (endOffset - startOffset < 0.4) continue;
    const cut = i > 0 ? sorted[i - 1] : null;
    const baseScale = zoomPattern[i % zoomPattern.length];
    const scale =
      cut?.source === 'hybrid'
        ? round2(Math.min(1.22, Math.max(1.12, baseScale + 0.04)))
        : baseScale;

    keyframes.push({
      startOffset,
      endOffset,
      scale,
      focalX,
      focalY,
      momentType:
        i === 0
          ? 'normal'
          : cut?.source === 'hybrid'
            ? 'emotional-peak'
            : cut?.source === 'semantic'
              ? 'important-statement'
              : 'static-variation',
      reason: cut ? `Scene cut sync: ${cut.label}` : 'Opening establishing frame',
    });
  }

  return keyframes;
}
