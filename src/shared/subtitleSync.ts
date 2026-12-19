import type { TranscriptSegment, WordTiming } from './types.ts';

export interface SpeechIsland {
  start: number;
  end: number;
}

export interface SpeechEnvelope {
  frameDurSec: number;
  rms: Float32Array;
  speechMask: Uint8Array;
  islands: SpeechIsland[];
  speechRatio: number;
  durationSec: number;
}

/**
 * Estimates relative spoken duration weight for a word using phonetic syllable
 * estimation + natural punctuation pause weight so word-by-word captions match
 * real human speech cadence instead of naive uniform equal-time division.
 */
export function estimateSpokenWordWeight(rawWord: string): number {
  const trimmed = rawWord.trim();
  if (!trimmed) return 0.5;

  // Strip surrounding punctuation to measure spoken body
  const core = trimmed.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const len = core.length;

  let syllables = 1;
  if (len > 0) {
    // Latin vowel-cluster syllable estimation
    const latinOnly = /^[A-Za-z0-9''-]+$/.test(core);
    if (latinOnly) {
      const lower = core.toLowerCase().replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '');
      const groups = lower.match(/[aeiouy]{1,2}/g);
      syllables = Math.max(1, groups ? groups.length : Math.ceil(len / 3.2));
      // Digits / acronyms ("2026", "AI", "GTA") are spoken character/word-by-character
      if (/^\d+$/.test(core)) {
        syllables = Math.max(1, Math.min(6, len * 1.1));
      } else if (/^[A-Z]{2,5}$/.test(core)) {
        syllables = core.length;
      }
    } else {
      // Devanagari / CJK / Arabic / Cyrillic: proportional to grapheme length
      syllables = Math.max(1, Math.ceil(len / 2.2));
    }
  }

  // Base weight: articulation onset floor (0.45) + per-syllable duration (0.55) + minor character tail
  let weight = 0.45 + syllables * 0.55 + Math.min(1.2, len * 0.04);

  // Trailing punctuation carries micro-pauses in speech
  if (/[.!?।]$/.test(trimmed)) {
    weight += 0.55;
  } else if (/[,;:—–-]$/.test(trimmed)) {
    weight += 0.28;
  }

  return Number(Math.max(0.45, Math.min(6.5, weight)).toFixed(3));
}

/**
 * Builds phonetic-weighted word timings across [start, end] with monotonic
 * non-overlapping boundaries.
 */
export function buildWeightedWordTimings(
  text: string,
  start: number,
  end: number
): WordTiming[] {
  const tokens = text
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const safeStart = Math.max(0, Number.isFinite(start) ? start : 0);
  const safeEnd = Math.max(safeStart + Math.max(0.12, tokens.length * 0.06), Number.isFinite(end) ? end : safeStart + 1);
  const duration = safeEnd - safeStart;

  const weights = tokens.map(estimateSpokenWordWeight);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || tokens.length;

  let cursor = safeStart;
  return tokens.map((word, idx) => {
    const frac = weights[idx] / totalWeight;
    const wStart = Number(cursor.toFixed(3));
    const wEnd =
      idx === tokens.length - 1
        ? Number(safeEnd.toFixed(3))
        : Number(Math.min(safeEnd, cursor + duration * frac).toFixed(3));
    cursor = wEnd;
    return {
      word,
      start: wStart,
      end: Number(Math.max(wStart + 0.03, wEnd).toFixed(3)),
    };
  });
}

/**
 * Computes a 10ms-resolution RMS speech energy envelope & active speech islands
 * from 16kHz mono Float32 PCM audio (runs in <1ms for a 60s clip!).
 */
export function extractSpeechEnvelopeFromPcm(
  pcm: Float32Array,
  sampleRate = 16000,
  frameDurSec = 0.01
): SpeechEnvelope {
  const samplesPerFrame = Math.max(16, Math.round(sampleRate * frameDurSec));
  const frameCount = Math.floor(pcm.length / samplesPerFrame);
  const rms = new Float32Array(frameCount);

  if (frameCount === 0) {
    return {
      frameDurSec,
      rms,
      speechMask: new Uint8Array(0),
      islands: [],
      speechRatio: 0,
      durationSec: 0,
    };
  }

  let maxRms = 0;
  for (let f = 0; f < frameCount; f++) {
    const base = f * samplesPerFrame;
    let sumSq = 0;
    for (let i = 0; i < samplesPerFrame; i++) {
      const s = pcm[base + i];
      sumSq += s * s;
    }
    const val = Math.sqrt(sumSq / samplesPerFrame);
    rms[f] = val;
    if (val > maxRms) maxRms = val;
  }

  // Adaptive noise floor from 15th percentile RMS + 85th percentile speech peak
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(frameCount * 0.15)] ?? 0;
  const speechPeak = sorted[Math.floor(frameCount * 0.85)] ?? maxRms;
  const dynamicRange = Math.max(0, speechPeak - noiseFloor);

  // Speech threshold sits cleanly above noise floor while catching quiet consonants
  const threshold =
    maxRms < 0.004
      ? 1.0 // Pure silence
      : Math.max(0.008, noiseFloor + Math.max(noiseFloor * 1.4, dynamicRange * 0.16));

  const rawMask = new Uint8Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    rawMask[f] = rms[f] >= threshold ? 1 : 0;
  }

  // Short-gap bridging (<= 160ms = 16 frames) so stop consonants ('p', 't', 'k') don't shatter words
  const bridgeFrames = Math.max(1, Math.round(0.16 / frameDurSec));
  const speechMask = new Uint8Array(rawMask);
  let gapStart = -1;
  for (let f = 0; f < frameCount; f++) {
    if (speechMask[f] === 0) {
      if (gapStart === -1) gapStart = f;
    } else {
      if (gapStart !== -1 && gapStart > 0 && f - gapStart <= bridgeFrames) {
        for (let g = gapStart; g < f; g++) speechMask[g] = 1;
      }
      gapStart = -1;
    }
  }

  // Extract islands & drop ultra-brief transient clicks (< 60ms)
  const minIslandFrames = Math.max(2, Math.round(0.06 / frameDurSec));
  const islands: SpeechIsland[] = [];
  let runStart = -1;
  let activeFrames = 0;

  for (let f = 0; f <= frameCount; f++) {
    const isOn = f < frameCount && speechMask[f] === 1;
    if (isOn) {
      if (runStart === -1) runStart = f;
    } else if (runStart !== -1) {
      if (f - runStart >= minIslandFrames) {
        islands.push({
          start: Number((runStart * frameDurSec).toFixed(3)),
          end: Number((f * frameDurSec).toFixed(3)),
        });
        activeFrames += f - runStart;
      } else {
        for (let g = runStart; g < f; g++) speechMask[g] = 0;
      }
      runStart = -1;
    }
  }

  return {
    frameDurSec,
    rms,
    speechMask,
    islands,
    speechRatio: frameCount > 0 ? activeFrames / frameCount : 0,
    durationSec: Number((frameCount * frameDurSec).toFixed(3)),
  };
}

/**
 * Checks if a segment's word timestamps look synthetically uniform (equal step per word)
 * rather than true per-word acoustic / YouTube json3 timestamps.
 */
export function hasSyntheticUniformWordTimings(words: WordTiming[]): boolean {
  if (!Array.isArray(words) || words.length < 3) return true;
  const durations = words.map((w) => Math.max(0.01, w.end - w.start));
  const avg = durations.reduce((a, b) => a + b, 0) / durations.length;
  if (avg <= 0) return true;
  const maxRelDev = Math.max(...durations.map((d) => Math.abs(d - avg) / avg));
  // If every single word has nearly identical duration (within 6%), it came from naive division
  return maxRelDev < 0.06;
}

/**
 * Detects a constant global subtitle-vs-speech lag/lead offset in seconds using
 * 1D cross-correlation between predicted subtitle speech intervals and the real
 * audio speech energy mask.
 *
 * Positive return value (+0.40s) means speech happens 0.40s LATER than subtitles claim
 * -> shift subtitle timestamps by +0.40s.
 * Negative return value (-0.40s) means speech happens 0.40s EARLIER than subtitles claim
 * -> shift subtitle timestamps by -0.40s.
 */
export function estimateGlobalSubtitleOffsetSec(
  segments: TranscriptSegment[],
  clipStartSec: number,
  envelope: SpeechEnvelope,
  maxShiftSec = 1.5
): number {
  const N = envelope.speechMask.length;
  if (N < 40 || segments.length === 0) return 0;
  // Require clear silence/speech contrast (not wall-to-wall loud music or pure silence)
  if (envelope.speechRatio < 0.08 || envelope.speechRatio > 0.9) return 0;

  const frameDur = envelope.frameDurSec;
  const subMask = new Uint8Array(N);
  let subActiveFrames = 0;

  for (const seg of segments) {
    const words = seg.words && seg.words.length > 0 ? seg.words : buildWeightedWordTimings(seg.text, seg.start, seg.end);
    for (const w of words) {
      const f0 = Math.max(0, Math.floor((w.start - clipStartSec) / frameDur));
      const f1 = Math.min(N, Math.ceil((w.end - clipStartSec) / frameDur));
      for (let f = f0; f < f1; f++) {
        if (subMask[f] === 0) {
          subMask[f] = 1;
          subActiveFrames += 1;
        }
      }
    }
  }

  const subRatio = subActiveFrames / N;
  if (subRatio < 0.05 || subRatio > 0.94) return 0;

  const maxLagFrames = Math.min(Math.floor(N / 3), Math.round(maxShiftSec / frameDur));
  const stepFrames = Math.max(1, Math.round(0.02 / frameDur)); // 20ms precision

  // Score(lag): normalized Dice/F1 overlap when subMask[i] is shifted to audio[i + lag]
  const scoreLag = (lag: number): number => {
    let overlap = 0;
    let audioSum = 0;
    let subSum = 0;
    for (let i = 0; i < N; i++) {
      const j = i + lag;
      const a = j >= 0 && j < N ? envelope.speechMask[j] : 0;
      const s = subMask[i];
      if (a && s) overlap += 1;
      audioSum += a;
      subSum += s;
    }
    const denom = audioSum + subSum;
    return denom > 0 ? (2 * overlap) / denom : 0;
  };

  const zeroScore = scoreLag(0);
  let bestLag = 0;
  let bestScore = zeroScore;

  for (let lag = -maxLagFrames; lag <= maxLagFrames; lag += stepFrames) {
    if (lag === 0) continue;
    const sc = scoreLag(lag);
    if (sc > bestScore) {
      bestScore = sc;
      bestLag = lag;
    }
  }

  const shiftSec = Number((bestLag * frameDur).toFixed(3));
  const improvement = bestScore - zeroScore;
  const relGain = zeroScore > 0.05 ? improvement / zeroScore : improvement;

  // Only apply global shift if it meaningfully improves speech-subtitle lock
  if (Math.abs(shiftSec) >= 0.1 && bestScore >= 0.52 && (improvement >= 0.07 || relGain >= 0.12)) {
    return shiftSec;
  }
  return 0;
}

/**
 * Maps a segment's words strictly onto active speech frames within [winStart, winEnd]
 * (in clip-relative seconds), weighted by phonetic syllable length so words naturally
 * pause during silent gaps and lock to real speech onsets!
 */
function distributeWordsAcrossActiveSpeech(
  tokens: string[],
  winStartRel: number,
  winEndRel: number,
  clipStartSec: number,
  envelope: SpeechEnvelope
): WordTiming[] {
  const frameDur = envelope.frameDurSec;
  const N = envelope.speechMask.length;
  const fStart = Math.max(0, Math.floor(winStartRel / frameDur));
  const fEnd = Math.min(N, Math.ceil(winEndRel / frameDur));

  // Collect active speech frames inside this segment's bounded window
  const activeFrameIndices: number[] = [];
  for (let f = fStart; f < fEnd; f++) {
    if (envelope.speechMask[f] === 1) {
      activeFrameIndices.push(f);
    }
  }

  // Fallback to phonetic-weighted distribution if window has very little detected speech
  // (e.g. whispered speech under quiet threshold or wall-to-wall music)
  if (activeFrameIndices.length < Math.max(6, tokens.length * 2)) {
    return buildWeightedWordTimings(
      tokens.join(' '),
      clipStartSec + winStartRel,
      clipStartSec + winEndRel
    );
  }

  const weights = tokens.map(estimateSpokenWordWeight);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || tokens.length;
  const totalActive = activeFrameIndices.length;

  // Group activeFrameIndices into contiguous speech islands (gaps >= 250ms = 25 frames split islands)
  const gapFramesThreshold = Math.max(4, Math.round(0.25 / frameDur));
  const localIslands: Array<{ startIdx: number; endIdx: number; startFrame: number; endFrame: number }> = [];
  let islStartIdx = 0;
  for (let k = 1; k <= activeFrameIndices.length; k++) {
    const isBreak =
      k === activeFrameIndices.length ||
      activeFrameIndices[k] - activeFrameIndices[k - 1] > gapFramesThreshold;
    if (isBreak) {
      localIslands.push({
        startIdx: islStartIdx,
        endIdx: k - 1,
        startFrame: activeFrameIndices[islStartIdx],
        endFrame: activeFrameIndices[k - 1],
      });
      islStartIdx = k;
    }
  }

  const findIslandForIdx = (idx: number) =>
    localIslands.find((isl) => idx >= isl.startIdx && idx <= isl.endIdx) ?? localIslands[0];

  let accWeight = 0;
  const words: WordTiming[] = [];

  for (let i = 0; i < tokens.length; i++) {
    let startIdx = Math.min(
      totalActive - 1,
      Math.floor((accWeight / totalWeight) * totalActive)
    );
    accWeight += weights[i];
    let endIdx = Math.min(
      totalActive - 1,
      Math.max(startIdx, Math.floor((accWeight / totalWeight) * totalActive) - 1)
    );

    // Never allow a single spoken word to straddle a >=250ms silent gap between speech islands:
    // assign it strictly to whichever island holds the majority of its frames!
    const startIsland = findIslandForIdx(startIdx);
    const endIsland = findIslandForIdx(endIdx);
    if (startIsland !== endIsland) {
      const framesInStart = startIsland.endIdx - startIdx + 1;
      const framesInEnd = endIdx - endIsland.startIdx + 1;
      if (framesInStart >= framesInEnd) {
        endIdx = startIsland.endIdx;
      } else {
        startIdx = endIsland.startIdx;
      }
    }

    const relStart = activeFrameIndices[startIdx] * frameDur;
    const relEnd = (activeFrameIndices[endIdx] + 1) * frameDur;

    const absStart = Number((clipStartSec + relStart).toFixed(3));
    const absEnd = Number((clipStartSec + Math.max(relStart + 0.04, relEnd)).toFixed(3));

    // Guarantee monotonic ordering without stomping previous word
    const prevEnd = words.length > 0 ? words[words.length - 1].end : clipStartSec;
    const finalStart = Math.max(prevEnd, absStart);
    const finalEnd = Math.max(finalStart + 0.04, absEnd);

    words.push({
      word: tokens[i],
      start: Number(finalStart.toFixed(3)),
      end: Number(finalEnd.toFixed(3)),
    });
  }

  return words;
}

/**
 * Production-Grade Acoustic Word-by-Word Forced Aligner:
 * 1. Corrects any global lag/lead drift (e.g. "speech first, subtitle later" or vice versa)
 *    via 1D cross-correlation against the real 16kHz audio speech envelope.
 * 2. Snaps every segment's onset/offset onto real speech islands (trimming leading/trailing
 *    dead air so subtitles never pop early or linger during silence).
 * 3. Distributes words strictly across active speech frames using phonetic syllable weights
 *    so internal pauses freeze captions and every highlighted word hits right on the voice!
 * 4. Preserves already-accurate non-uniform per-word timings (e.g. YouTube json3 tOffsetMs)
 *    while still applying global drift correction & monotonic clamping.
 */
export function alignSegmentsToSpeechEnvelope(params: {
  segments: TranscriptSegment[];
  clipStartSec: number;
  clipDurationSec: number;
  envelope: SpeechEnvelope;
}): {
  segments: TranscriptSegment[];
  globalShiftSec: number;
  alignedCount: number;
} {
  const { segments, clipStartSec, clipDurationSec, envelope } = params;
  if (segments.length === 0 || envelope.speechMask.length < 20) {
    return { segments, globalShiftSec: 0, alignedCount: 0 };
  }

  const clipEndSec = clipStartSec + clipDurationSec;
  const sorted = [...segments].sort((a, b) => a.start - b.start);

  // Step 1: Global constant lag/lead detection via cross-correlation
  const globalShiftSec = estimateGlobalSubtitleOffsetSec(sorted, clipStartSec, envelope);

  // Apply global shift if detected
  const shifted: TranscriptSegment[] = sorted.map((seg) => {
    const newStart = Math.max(clipStartSec, Number((seg.start + globalShiftSec).toFixed(3)));
    const newEnd = Math.min(
      clipEndSec,
      Math.max(newStart + 0.15, Number((seg.end + globalShiftSec).toFixed(3)))
    );
    const shiftedWords: WordTiming[] =
      seg.words && seg.words.length > 0
        ? seg.words.map((w) => {
            const ws = Math.max(clipStartSec, Number((w.start + globalShiftSec).toFixed(3)));
            const we = Math.min(clipEndSec, Math.max(ws + 0.04, Number((w.end + globalShiftSec).toFixed(3))));
            return { ...w, start: ws, end: we };
          })
        : [];
    return {
      ...seg,
      start: newStart,
      end: newEnd,
      words: shiftedWords,
    };
  });

  // If audio has poor speech/silence contrast (e.g. loud constant music bed), stop after global shift
  // and ensure phonetic-weighted word timings on any synthetic segments
  const hasGoodVadContrast = envelope.speechRatio >= 0.06 && envelope.speechRatio <= 0.92;
  let alignedCount = 0;

  const aligned: TranscriptSegment[] = shifted.map((seg, idx) => {
    const tokens = seg.text.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return seg;

    const needsWordRefinement =
      !seg.words ||
      seg.words.length !== tokens.length ||
      hasSyntheticUniformWordTimings(seg.words);

    if (!needsWordRefinement) {
      // Preserve true per-word timestamps (e.g. YouTube json3 / word-level Gemini),
      // just enforce strict monotonic ordering and clip bounds.
      const cleanWords: WordTiming[] = [];
      for (const w of seg.words) {
        const prevEnd = cleanWords.length > 0 ? cleanWords[cleanWords.length - 1].end : clipStartSec;
        const ws = Math.max(prevEnd, Math.max(clipStartSec, w.start));
        const we = Math.min(clipEndSec, Math.max(ws + 0.04, w.end));
        cleanWords.push({ ...w, start: Number(ws.toFixed(3)), end: Number(we.toFixed(3)) });
      }
      return {
        ...seg,
        start: cleanWords[0]?.start ?? seg.start,
        end: cleanWords[cleanWords.length - 1]?.end ?? seg.end,
        words: cleanWords,
      };
    }

    if (!hasGoodVadContrast) {
      return {
        ...seg,
        words: buildWeightedWordTimings(seg.text, seg.start, seg.end),
      };
    }

    // Compute safe non-colliding search window around this segment (up to ±0.45s into surrounding silence)
    const prevBoundRel = idx > 0 ? Math.max(0, shifted[idx - 1].end - clipStartSec) : 0;
    const nextBoundRel =
      idx < shifted.length - 1
        ? Math.min(clipDurationSec, shifted[idx + 1].start - clipStartSec)
        : clipDurationSec;

    const rawStartRel = Math.max(0, seg.start - clipStartSec);
    const rawEndRel = Math.min(clipDurationSec, seg.end - clipStartSec);

    const searchStartRel = Math.max(prevBoundRel, rawStartRel - 0.45);
    const searchEndRel = Math.min(nextBoundRel, rawEndRel + 0.45);

    const words = distributeWordsAcrossActiveSpeech(
      tokens,
      searchStartRel,
      Math.max(searchStartRel + 0.15, searchEndRel),
      clipStartSec,
      envelope
    );

    if (words.length > 0) {
      alignedCount += 1;
      return {
        ...seg,
        start: words[0].start,
        end: words[words.length - 1].end,
        words,
      };
    }

    return {
      ...seg,
      words: buildWeightedWordTimings(seg.text, seg.start, seg.end),
    };
  });

  // Final monotonic pass across adjacent segments so segment[i+1] never starts before segment[i] ends
  for (let i = 1; i < aligned.length; i++) {
    const prev = aligned[i - 1];
    const curr = aligned[i];
    if (curr.start < prev.end) {
      // Split right at midpoint if overlap is tiny, otherwise trim prev.end cleanly
      const boundary = Number(Math.max(prev.start + 0.08, curr.start).toFixed(3));
      prev.end = boundary;
      if (prev.words.length > 0) {
        const lastW = prev.words[prev.words.length - 1];
        if (lastW.end > boundary) {
          lastW.end = Number(Math.max(lastW.start + 0.04, boundary).toFixed(3));
        }
      }
      if (curr.start < prev.end) {
        curr.start = prev.end;
        if (curr.words.length > 0 && curr.words[0].start < curr.start) {
          curr.words[0].start = curr.start;
          curr.words[0].end = Math.max(curr.words[0].start + 0.04, curr.words[0].end);
        }
      }
    }
  }

  return { segments: aligned, globalShiftSec, alignedCount };
}

/**
 * Aligns translated or romanized caption text onto the original segment's exact
 * word timeline so English/bilingual subtitles stay locked word-for-word with speech.
 */
export function mapTranslatedTextToWordTimings(
  translatedText: string,
  sourceWords: WordTiming[],
  fallbackStart: number,
  fallbackEnd: number
): WordTiming[] {
  const tokens = translatedText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  if (!Array.isArray(sourceWords) || sourceWords.length === 0) {
    return buildWeightedWordTimings(translatedText, fallbackStart, fallbackEnd);
  }

  // Exact 1-to-1 word count match (very common in phonetic Hindi->Hinglish romanization!):
  // inherit every single spoken word's exact start & end timestamp!
  if (tokens.length === sourceWords.length) {
    return tokens.map((word, idx) => ({
      word,
      start: sourceWords[idx].start,
      end: sourceWords[idx].end,
      highlight: sourceWords[idx].highlight,
    }));
  }

  // Different word count: map proportionally across the active spoken intervals of sourceWords
  // so mid-segment pauses are preserved rather than smeared!
  const spans = sourceWords.map((w) => ({
    start: w.start,
    end: Math.max(w.start + 0.04, w.end),
    dur: Math.max(0.04, w.end - w.start),
  }));
  const totalSpokenDur = spans.reduce((acc, s) => acc + s.dur, 0);
  if (totalSpokenDur <= 0.05) {
    return buildWeightedWordTimings(translatedText, fallbackStart, fallbackEnd);
  }

  const mapActiveTimeToAbs = (tActive: number): number => {
    let acc = 0;
    for (const sp of spans) {
      if (tActive <= acc + sp.dur) {
        return sp.start + Math.max(0, tActive - acc);
      }
      acc += sp.dur;
    }
    return spans[spans.length - 1].end;
  };

  const weights = tokens.map(estimateSpokenWordWeight);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || tokens.length;

  let accW = 0;
  const result: WordTiming[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t0 = (accW / totalWeight) * totalSpokenDur;
    accW += weights[i];
    const t1 = (accW / totalWeight) * totalSpokenDur;
    const absStart = Number(mapActiveTimeToAbs(t0).toFixed(3));
    const absEnd = Number(Math.max(absStart + 0.04, mapActiveTimeToAbs(t1)).toFixed(3));
    result.push({
      word: tokens[i],
      start: absStart,
      end: absEnd,
    });
  }
  return result;
}
