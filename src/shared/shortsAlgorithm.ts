import type { ClipCategory, Project, ShortsFeedMetrics } from './types.ts';

export const TIER1_TARGET_MARKETS = ['United States', 'Canada', 'United Kingdom'] as const;

export const SHORTS_ALGORITHM_TARGETS = {
  /** Target viewed-vs-swiped-away rate for viral Tier-1 distribution (Gate 1) */
  minViewedVsSwipedPct: 78,
  /** Target average percentage viewed (>100% triggers loop-boosted Shorts feed push) */
  targetAvgViewPct: 102,
  /** Visual/audio pattern interrupt cadence in seconds (Gate 3 retention) */
  patternInterruptIntervalSec: 3.2,
  /** Maximum opening dead-air before first hook word or visual peak */
  maxHookDelaySec: 0.4,
  /** Ideal mobile-safe title length so primary search keyword never truncates */
  maxMobileTitleChars: 60,
} as const;

export interface ShortsDurationWindow {
  minDur: number;
  idealDur: number;
  maxDur: number;
  guidanceText: string;
}

/**
 * Resolves Shorts-algorithm-calibrated duration windows optimized for high APV (Average Percentage Viewed)
 * and Tier-1 USA/CA/UK swipe retention.
 */
export function resolveShortsDurationWindow(
  targetClipLength: Project['targetClipLength']
): ShortsDurationWindow {
  switch (targetClipLength) {
    case '10-30':
      return {
        minDur: 12,
        idealDur: 22,
        maxDur: 29,
        guidanceText: 'strictly 12 to 28 seconds (punchy high-replay vertical Shorts with >=100% APV loop potential)',
      };
    case '30-60':
      return {
        minDur: 30,
        idealDur: 44,
        maxDur: 58,
        guidanceText: '30 to 56 seconds (storytelling arc with mid-clip escalation beat and sharp payoff)',
      };
    case '60-90':
      return {
        minDur: 55,
        idealDur: 70,
        maxDur: 88,
        guidanceText: '55 to 86 seconds (deep mini-story with 3 clear tension escalations and strong resolution)',
      };
    case 'auto':
    default:
      return {
        minDur: 16,
        idealDur: 32,
        maxDur: 48,
        guidanceText: '16 to 46 seconds (YouTube Shorts sweet spot for high viewed-vs-swiped rate + strong completion)',
      };
  }
}

/**
 * Builds the YouTube Shorts Viral Algorithm + Tier-1 (USA, Canada, UK) Audience Optimization
 * instruction block injected into Gemini clip discovery, editorial planning, and SEO prompts.
 */
export function buildShortsAlgorithmAndTier1PromptBlock(params?: {
  videoTitle?: string;
  clipPrompt?: string;
}): string {
  return `YOUTUBE SHORTS FEED SCORE & TIER-1 (USA · CANADA · UK) OPTIMIZATION RULES:
1. GATE 1 — SCROLL-STOPPER IN <= 0.4s (VIEWED VS SWIPED AWAY >= 78%):
   - Every clip MUST open directly on a high-stakes visual/verbal hook, bold claim, shocking reaction, or open curiosity question — ZERO greetings ("hey guys", "welcome back"), ZERO throat-clearing, ZERO slow setup.
   - Start mid-action or right on the hook line so Shorts feed viewers lock in before the 1.5s swipe reflex.
2. GATE 2 — APV & REPLAY LOOP MECHANICS (TARGET APV >= 98–112%):
   - Structure every clip as a tight 3-beat loop: [0-3s Hook + Open Curiosity Loop] -> [Mid Escalation / Pattern Interrupts] -> [Sharp Payoff / Re-contextualized Ending that bridges back into the start].
   - Cut cleanly right after the payoff peak — NEVER include trailing dead air, awkward sign-offs, or "like and subscribe" outros that cause an APV cliff drop!
   - Schedule subtle camera/zoom pattern interrupts every ~3–4s on emotional peaks, questions, or topic pivots, and tighten dead air > 0.9s while keeping short dramatic beats.
3. GATE 3 — COMMENT VELOCITY & ENGAGEMENT SIGNALS:
   - Craft a first-hour Pinned Comment Catalyst: a concise, polarizing or A-vs-B debate question tailored to US/CA/UK viewers that sparks quick replies.
   - Write titles under 60 characters with the primary searchable topic keyword FRONT-LOADED in the first 45 characters + a crisp curiosity gap.
   - Align spoken/on-screen keywords directly with description phrasing, plus 3–5 focused niche English hashtags + #Shorts (NEVER bloated #fyp #viral #trending spam stacks that dilute YouTube's classifier!).${
     params?.clipPrompt ? `\n4. USER EDITORIAL FOCUS: ${params.clipPrompt.slice(0, 260)}` : ''
   }`;
}

export const INSTAGRAM_REELS_ALGORITHM_TARGETS = {
  /** Primary 2025-2026 IG Reels distribution signal: DM sends per reach */
  primarySignal: 'sends-per-reach (DM shares) + saves',
  /** First caption characters visible before "...more" truncation on mobile */
  captionHookMaxChars: 125,
  /** Optimal focused hashtag count (IG penalizes bloated 20-30 spam hashtag walls) */
  minHashtags: 3,
  maxHashtags: 5,
  /** Visual + text hook deadline for scroll-stop */
  hookDeadlineSec: 1.5,
} as const;

/**
 * Builds a dual-platform YouTube Shorts + Instagram Reels Viral Algorithm & Tier-1 (US/CA/UK)
 * optimization instruction block for Gemini clip discovery, editorial planning, and web-grounded SEO.
 */
export function buildDualPlatformAlgorithmPromptBlock(params?: {
  videoTitle?: string;
  clipPrompt?: string;
}): string {
  return `${buildShortsAlgorithmAndTier1PromptBlock(params)}

INSTAGRAM REELS VIRAL ALGORITHM & SEARCH SEO RULES:
5. SENDS PER REACH (DM SHARES) & SAVES FIRST:
   - IG Reels weights watch-time/replays + DM Sends per Reach ("Send this to someone who...") + Saves above passive likes. Engineer relatable, shocking, or reference-worthy punchlines.
6. IG SEARCH CAPTION & SPOKEN KEYWORD SYNC (NO HASHTAG SPAM):
   - Write a scroll-stopping opening line STRICTLY under 125 characters (visible before "...more").
   - Mirror the exact spoken transcript & on-screen text topic phrases naturally inside the caption body (Instagram Search indexes spoken audio + on-screen text + caption body together), ending with a DM-share or Save trigger.
   - Use ONLY 3-5 hyper-relevant niche English hashtags (never #fyp, #viral, #explorepage, or 15+ spam tags).
7. TIER-1 POSTING & AUDIO-VISUAL QUALITY:
   - Recommend peak US/CA/UK posting windows (EST/GMT overlap: 11 AM–1 PM EST or 6 PM–9 PM EST) and crisp 4K high-contrast framing with clear, natural voice audio.`;
}

export interface Tier1AlgorithmMetrics {
  tier1Score: number; // 0..100
  hookUrgency: 'elite' | 'strong' | 'moderate';
  loopPotential: 'high' | 'medium';
  recommendedHooks: string[];
}

const TIER1_CURIOSITY_PATTERNS: Array<{ re: RegExp; weight: number; cue: string }> = [
  { re: /\b(why|how|secret|nobody|never|mistake|truth|actually|real reason|exposed)\b/i, weight: 14, cue: 'Curiosity-gap opener' },
  { re: /\b(insane|unbelievable|shocking|clutch|comeback|genius|brutal|wild|crazy|impossible)\b/i, weight: 12, cue: 'High-arousal Tier-1 trigger' },
  { re: /\b(\d+%|\$\d+|\d+ million|\d+ seconds|first time|last second|world record)\b/i, weight: 12, cue: 'Concrete stakes/numbers' },
  { re: /[?!]/, weight: 8, cue: 'Active tension/question hook' },
  { re: /\b(wait|watch|look|turns out|plot twist|until|suddenly)\b/i, weight: 10, cue: 'Open retention loop' },
];

/**
 * Evaluates a clip's alignment with YouTube Shorts algorithm signals and Tier-1 (US/CA/UK) CTR psychology.
 */
export function evaluateShortsAlgorithmAndTier1Fit(params: {
  title: string;
  hookLine: string;
  durationSec: number;
  category?: ClipCategory;
  viralityScore: number;
}): Tier1AlgorithmMetrics {
  const combined = `${params.title} ${params.hookLine}`.trim();
  let score = Math.round(Math.max(45, Math.min(82, params.viralityScore * 0.82)));
  const cues: string[] = [];

  for (const rule of TIER1_CURIOSITY_PATTERNS) {
    if (rule.re.test(combined)) {
      score += rule.weight;
      cues.push(rule.cue);
    }
  }

  // Optimal Shorts completion sweet spot (16..52s)
  if (params.durationSec >= 16 && params.durationSec <= 52) {
    score += 8;
    cues.push('Optimal Shorts completion window');
  } else if (params.durationSec > 62) {
    score -= 6;
  }

  // Clean English readability check (strong Tier-1 US/CA/UK CTR)
  const asciiWords = combined.match(/[A-Za-z]{2,}/g)?.length ?? 0;
  if (asciiWords >= 4 && params.title.length <= 72) {
    score += 6;
    cues.push('Crisp Tier-1 US/CA/UK phrasing');
  }

  const tier1Score = Math.max(40, Math.min(99, score));
  const hookUrgency = tier1Score >= 86 ? 'elite' : tier1Score >= 74 ? 'strong' : 'moderate';
  const loopPotential =
    params.durationSec <= 46 && (cues.length >= 2 || params.viralityScore >= 82)
      ? 'high'
      : 'medium';

  return {
    tier1Score,
    hookUrgency,
    loopPotential,
    recommendedHooks: cues.slice(0, 4),
  };
}

const WEAK_GREETING_OPENER_RE = /^(?:hey guys|what(?:'s| is) up|welcome back|hello everyone|yo guys|good morning|today i(?:'m| am) going to)\b/i;
const TRAILING_SIGNOFF_RE = /\b(like and subscribe|subscribe for more|thanks for watching|see you in the next|hit that bell|don't forget to subscribe)\b/i;
const SPAM_HASHTAG_SET = new Set(['#fyp', '#foryou', '#foryoupage', '#viral', '#trending', '#explorepage']);

function extractContentTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !/^\d+$/.test(w));
}

export interface ComputeShortsFeedInput {
  title: string;
  seoTitle?: string;
  hookLine: string;
  seoDescription?: string;
  transcriptExcerpt?: string;
  onScreenText?: string | null;
  durationSec: number;
  category?: ClipCategory;
  viralityScore: number;
  hashtags?: string[];
  instagramCaption?: string;
  instagramHashtags?: string[];
  pinnedComment?: string;
  endingCta?: string;
  hookEnabled?: boolean;
  hookScore?: number;
  zoomKeyframeCount?: number;
  savedSecondsByCutting?: number;
  openingDelaySec?: number;
}

/**
 * Computes a transparent, deterministic YouTube Shorts Feed Score & Dual-Platform Engagement Breakdown
 * modeled directly on the 4 real distribution gates:
 *  1. Gate 1 (35%): Viewed vs. Swiped Away ("Stayed to Watch" <= 0.4s dead air, visual + verbal hook)
 *  2. Gate 2 (30%): Average Percentage Viewed & Replay Loops (duration curve, 3-4s interrupts, cut tightness, clean exit)
 *  3. Gate 3 (20%): Engagement Velocity (pinned debate comment, DM-share / save triggers, category debate potential)
 *  4. Gate 4 (15%): Classifier & Search Alignment (<=60 char front-loaded title, transcript-to-caption sync, spam-free tags)
 */
export function computeShortsFeedAndEngagementScore(input: ComputeShortsFeedInput): ShortsFeedMetrics {
  const tips: string[] = [];
  const dur = Math.max(5, Number(input.durationSec) || 28);
  const titleToScore = (input.seoTitle || input.title || '').trim();
  const hookCombined = `${titleToScore} ${input.hookLine || ''}`.trim();
  const algoFit = evaluateShortsAlgorithmAndTier1Fit({
    title: titleToScore,
    hookLine: input.hookLine || titleToScore,
    durationSec: dur,
    category: input.category,
    viralityScore: input.viralityScore,
  });

  // --- Gate 1: Viewed vs. Swiped Away (Stayed to Watch %) ---
  let gate1 = Math.round(54 + (algoFit.tier1Score - 40) * 0.42);
  const openingDelay = input.openingDelaySec ?? 0.15;
  if (openingDelay <= SHORTS_ALGORITHM_TARGETS.maxHookDelaySec) {
    gate1 += 8;
  } else {
    gate1 -= Math.min(16, Math.round((openingDelay - 0.4) * 14));
    tips.push(`Trim opening dead air (${openingDelay.toFixed(1)}s) below 0.4s so viewers never swipe away.`);
  }

  if (input.hookEnabled && (input.hookScore ?? 78) >= 75) {
    gate1 += 7;
  } else if (input.hookEnabled === false) {
    // Only add a gentle suggestion; do NOT penalize heavily in case instructions prohibit hook banners
    gate1 += 1;
  } else {
    gate1 += 3;
  }

  if (WEAK_GREETING_OPENER_RE.test(input.transcriptExcerpt?.trim() || input.hookLine.trim())) {
    gate1 -= 12;
    tips.push('Remove slow greeting opener ("Hey guys / Welcome back") and start on the hook line.');
  }

  gate1 = Math.max(40, Math.min(99, gate1));
  const viewedVsSwipedEstPct = Math.max(48, Math.min(92, Math.round(46 + gate1 * 0.45)));

  // --- Gate 2: Average Percentage Viewed (APV) & Replay Loop ---
  let retentionScore = 62;
  if (dur >= 15 && dur <= 34) {
    retentionScore += 16; // Ultra-high replay loop sweet spot
  } else if (dur > 34 && dur <= 52) {
    retentionScore += 11;
  } else if (dur > 60) {
    retentionScore -= 8;
    tips.push(`Tighten runtime (${Math.round(dur)}s) toward 16–48s to lift completion & replay rate.`);
  }

  const idealInterrupts = Math.max(2, Math.floor(dur / 5));
  const zoomCount = input.zoomKeyframeCount ?? 0;
  if (zoomCount >= idealInterrupts) {
    retentionScore += 11;
  } else if (zoomCount >= 2) {
    retentionScore += 6;
  } else {
    tips.push('Enable 3–4s zoom pattern interrupts to reset viewer attention through the mid-clip.');
  }

  if ((input.savedSecondsByCutting ?? 0) >= 0.4) {
    retentionScore += 6;
  }

  const excerptTail = (input.transcriptExcerpt || '').slice(-90);
  if (TRAILING_SIGNOFF_RE.test(excerptTail)) {
    retentionScore -= 10;
    tips.push('Cut trailing "subscribe / thanks for watching" outro right on the payoff beat.');
  } else {
    retentionScore += 4;
  }

  retentionScore = Math.max(38, Math.min(99, retentionScore));
  const loopReadiness: ShortsFeedMetrics['loopReadiness'] =
    dur <= 46 && retentionScore >= 82 ? 'high' : dur <= 58 && retentionScore >= 68 ? 'medium' : 'low';
  const expectedApvPct = Math.max(
    55,
    Math.min(118, Math.round(52 + retentionScore * 0.56 + (loopReadiness === 'high' ? 8 : 0)))
  );

  // --- Gate 3: Engagement Velocity (Comments + DM Shares + Saves) ---
  let engagementScore = 54;
  const desc = input.seoDescription || '';
  const hasCommentQuestion = /\?/.test(desc) || /\b(comment|drop your take|agree|disagree|would you)\b/i.test(desc);
  if (hasCommentQuestion) engagementScore += 12;

  if ((input.pinnedComment || '').trim().length >= 12) {
    engagementScore += 14;
  } else {
    tips.push('Add a polarizing Pinned Comment question to boost 1st-hour comment velocity.');
  }

  const igCap = input.instagramCaption || '';
  if (/\b(send this|share|tag a friend|dm)\b/i.test(igCap) || /\b(save|bookmark)\b/i.test(igCap)) {
    engagementScore += 10;
  } else {
    tips.push('Include a "Send this to a friend / Save for later" trigger in the Instagram caption.');
  }

  if (
    input.category === 'controversial-opinion' ||
    input.category === 'humorous-moment' ||
    input.category === 'emotional-moment' ||
    input.category === 'qa-exchange' ||
    /[?!]/.test(hookCombined)
  ) {
    engagementScore += 8;
  }
  engagementScore = Math.max(38, Math.min(99, engagementScore));

  // --- Gate 4: Search & Topic Classifier Alignment ---
  let seoAlignmentScore = 58;
  if (titleToScore.length > 0 && titleToScore.length <= SHORTS_ALGORITHM_TARGETS.maxMobileTitleChars) {
    seoAlignmentScore += 14;
  } else if (titleToScore.length <= 72) {
    seoAlignmentScore += 7;
  } else {
    tips.push('Keep Shorts title <= 60 characters with the main topic front-loaded for mobile feeds.');
  }

  // Spoken / on-screen keyword overlap with description & IG caption
  const spokenSource = `${input.transcriptExcerpt || ''} ${input.onScreenText || ''}`.trim();
  const spokenTokens = extractContentTokens(spokenSource);
  const seoSurface = `${titleToScore} ${desc} ${igCap}`.toLowerCase();
  const overlapHits = spokenTokens.filter((t) => seoSurface.includes(t)).length;
  if (overlapHits >= 2) {
    seoAlignmentScore += 14;
  } else if (overlapHits === 1) {
    seoAlignmentScore += 7;
  }

  const allHashes = [...(input.hashtags ?? []), ...(input.instagramHashtags ?? [])];
  const hasSpamTag = allHashes.some((h) => SPAM_HASHTAG_SET.has(h.toLowerCase()));
  const ytCount = input.hashtags?.length ?? 0;
  if (!hasSpamTag && ytCount >= 3 && ytCount <= 7) {
    seoAlignmentScore += 12;
  } else if (hasSpamTag) {
    seoAlignmentScore -= 10;
    tips.push('Strip generic #fyp/#viral/#trending tags so YT/IG topic classifiers target Tier-1 viewers.');
  }

  seoAlignmentScore = Math.max(35, Math.min(99, seoAlignmentScore));

  const shortsFeedScore = Math.max(
    35,
    Math.min(
      99,
      Math.round(
        gate1 * 0.35 +
          retentionScore * 0.3 +
          engagementScore * 0.2 +
          seoAlignmentScore * 0.15
      )
    )
  );

  return {
    shortsFeedScore,
    viewedVsSwipedEstPct,
    expectedApvPct,
    retentionScore,
    engagementScore,
    seoAlignmentScore,
    loopReadiness,
    optimizationTips: tips.slice(0, 3),
  };
}

