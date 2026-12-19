import type { AspectRatioMode, ClipCategory } from './types.ts';

export interface EpisodeBannerSpec {
  label: string;
  bgColor: string;
  textColor: string;
  borderColor: string;
}

export interface PosterHeadlineLine {
  text: string;
  fillHex: '#FFE600' | '#FFFFFF';
}

export interface CinematicCoverDesignSpec {
  headline: string;
  headlineLines: PosterHeadlineLine[];
  episodeBanner: EpisodeBannerSpec;
  scenePrompt: string;
  imageEditPrompt: string;
  negativePrompt: string;
}

const GENERIC_CLICHE_BADGES = new Set([
  'WAIT FOR IT',
  'MUST WATCH',
  'WATCH THIS',
  'VIRAL CLIP',
  'HOT TAKE',
  'NO WAY',
  'CHILLS',
  'MIND BLOWN',
  'INSANE ENDING',
  'SECRET DETAIL',
  'EXPOSED',
  'PLOT TWIST',
  'SHORT',
  'REEL',
  'CLIP',
]);

const DANGLING_STOP_WORDS = new Set([
  'THE',
  'A',
  'AN',
  'AND',
  'OR',
  'BUT',
  'IN',
  'ON',
  'AT',
  'TO',
  'FOR',
  'OF',
  'FROM',
  'WITH',
  'BY',
  'INTO',
  'ONTO',
  'IS',
  'ARE',
  'WAS',
  'WERE',
  'BE',
  'BEEN',
  'MY',
  'YOUR',
  'HIS',
  'HER',
  'ITS',
  'OUR',
  'THEIR',
  'THIS',
  'THAT',
  'THESE',
  'THOSE',
  'AS',
  'SO',
  'IF',
  'THAN',
  'THEN',
  'WHEN',
  'WHILE',
  'WHO',
  'WHICH',
  'WHERE',
]);

const BANNER_PALETTE: Array<{ bg: string; border: string }> = [
  { bg: '#E11D74', border: '#FF6BB5' }, // Vibrant cinematic magenta-pink
  { bg: '#DC2626', border: '#FCA5A5' }, // High-CTR movie-poster crimson
  { bg: '#2563EB', border: '#93C5FD' }, // Bold broadcast royal blue
  { bg: '#7C3AED', border: '#C4B5FD' }, // Deep studio violet
  { bg: '#EA580C', border: '#FDBA74' }, // Fiery thriller orange
];

/**
 * Trims a headline strictly on WHOLE-WORD boundaries within `maxChars`,
 * removes emoji/symbols that cause tofu boxes, and strips dangling trailing stop-words
 * (e.g. "REMEMBER ME FROM THE" -> "REMEMBER ME") so covers always read cleanly.
 */
export function trimHeadlineToWholeWords(raw: string, maxChars = 28): string {
  const cleaned = (raw || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\(\s*\d+\s*s\s*\)/gi, ' ')
    .replace(/[|•·~`^_{}[\]<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'TRUE STORY';

  const words = cleaned.split(' ').filter(Boolean);
  const kept: string[] = [];
  let currentLen = 0;

  for (const word of words) {
    const cleanWord = word.replace(/^[,.:;!?-]+|[,.:;!?-]+$/g, '');
    if (!cleanWord) continue;
    const nextLen = kept.length === 0 ? cleanWord.length : currentLen + 1 + cleanWord.length;
    if (nextLen > maxChars) {
      if (kept.length === 0) {
        kept.push(cleanWord.slice(0, maxChars));
      }
      break;
    }
    kept.push(cleanWord);
    currentLen = nextLen;
  }

  // Strip dangling trailing stop-words so truncation never leaves "... IN THE" or "... FROM YOUR"
  while (kept.length > 2 && DANGLING_STOP_WORDS.has(kept[kept.length - 1].toUpperCase())) {
    kept.pop();
  }
  // If 2 words remain and the second is a pure dangling preposition/article, keep at least 1 strong word or fallback
  if (kept.length === 2 && DANGLING_STOP_WORDS.has(kept[1].toUpperCase())) {
    kept.pop();
  }

  const out = kept.join(' ').trim().toUpperCase();
  return out.length >= 2 ? out : 'TRUE STORY';
}

/**
 * Builds the small colored rectangular episode/story banner placed cleanly above the headline
 * (e.g. "EPISODE 1", "STORY EP 2", "TRUE STORY", "PART 3").
 * Replaces generic clickbait filler like "WAIT FOR IT" / "MUST WATCH" with authentic episodic framing.
 */
export function buildEpisodeBannerSpec(params: {
  episodeNumber?: number;
  rawBadge?: string | null;
  category?: ClipCategory;
  clipIndex?: number;
}): EpisodeBannerSpec {
  const epNum = Math.max(1, Math.round(params.episodeNumber ?? (params.clipIndex ?? 0) + 1));
  const cleanedRaw = (params.rawBadge || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[^a-zA-Z0-9\s#.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

  let label: string;
  if (
    cleanedRaw &&
    cleanedRaw.length >= 3 &&
    cleanedRaw.length <= 18 &&
    !GENERIC_CLICHE_BADGES.has(cleanedRaw)
  ) {
    label = cleanedRaw;
  } else if (params.category === 'storytelling' || params.category === 'emotional-moment') {
    label = `STORY EP ${epNum}`;
  } else if (params.category === 'surprising-fact' || params.category === 'educational-insight') {
    label = `TRUE STORY · EP ${epNum}`;
  } else {
    label = `EPISODE ${epNum}`;
  }

  const palette = BANNER_PALETTE[(epNum - 1) % BANNER_PALETTE.length];
  return {
    label: label.slice(0, 18),
    bgColor: palette.bg,
    textColor: '#FFFFFF',
    borderColor: palette.border,
  };
}

/**
 * Splits a bold uppercase movie-poster headline into 2–3 balanced lines using vibrant
 * Yellow (#FFE600) + Pure White (#FFFFFF) hierarchy for maximum mobile Shorts CTR:
 * - 1 line:  Line 1 = Yellow (#FFE600)
 * - 2 lines: Line 1 = Yellow (#FFE600), Line 2 = White (#FFFFFF)
 * - 3 lines: Line 1 = Yellow (#FFE600), Line 2 = White (#FFFFFF), Line 3 = Yellow (#FFE600)
 */
export function splitHeadlineForYellowWhiteHierarchy(
  headline: string,
  aspectRatio: AspectRatioMode = '9:16'
): PosterHeadlineLine[] {
  const safe = trimHeadlineToWholeWords(headline, aspectRatio === '16:9' ? 36 : 30);
  const words = safe.split(' ').filter(Boolean);
  if (words.length <= 1) {
    return [{ text: safe, fillHex: '#FFE600' }];
  }

  const maxCharsPerLine = aspectRatio === '16:9' ? 18 : aspectRatio === '1:1' ? 14 : 12;

  // For 2–4 short words on 9:16, split cleanly into 2 balanced movie-poster lines
  if (words.length === 2 && safe.length > 9) {
    return [
      { text: words[0], fillHex: '#FFE600' },
      { text: words[1], fillHex: '#FFFFFF' },
    ];
  }

  const rawLines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if ((current + ' ' + w).length <= maxCharsPerLine) {
      current += ' ' + w;
    } else {
      rawLines.push(current);
      current = w;
      if (rawLines.length >= 2) break;
    }
  }
  if (current && rawLines.length < 3) {
    // Append any remaining words onto the last line only if they fit comfortably
    const usedWordCount = rawLines.join(' ').split(' ').filter(Boolean).length + current.split(' ').length;
    const leftover = words.slice(usedWordCount);
    let lastLine = current;
    for (const lw of leftover) {
      if ((lastLine + ' ' + lw).length <= maxCharsPerLine + 2) {
        lastLine += ' ' + lw;
      } else {
        break;
      }
    }
    rawLines.push(lastLine);
  }

  const finalLines = rawLines.slice(0, 3);
  return finalLines.map((text, idx) => ({
    text,
    fillHex: idx % 2 === 0 ? '#FFE600' : '#FFFFFF',
  }));
}

export const CINEMATIC_COVER_NEGATIVE_PROMPT =
  'text, words, letters, captions, subtitles, logo, watermark, cartoon, anime, 3d render, illustration, comic, painting, plastic skin, airbrushed, uncanny valley, distorted face, extra fingers, blurry foreground, flat lighting, low resolution, stock photo smile';

/**
 * Generates a text-free hyper-realistic ARRI Alexa 65 Hollywood movie-poster scene prompt
 * for AI image generation (when no real creator frame is used) with prominent foreground subject,
 * dynamic background story action, strong depth-of-field separation, and clean lower-third room.
 */
export function buildTextFreePhotorealisticScenePrompt(params: {
  sceneSummary: string;
  foregroundSubject?: string;
  backgroundAction?: string;
  emotion?: string;
  aspectRatio?: AspectRatioMode;
}): string {
  const aspectDesc =
    params.aspectRatio === '16:9'
      ? 'horizontal 16:9 widescreen theatrical'
      : params.aspectRatio === '1:1'
        ? 'square 1:1 theatrical'
        : 'vertical 9:16 portrait';

  const fg =
    (params.foregroundSubject || '').trim() ||
    'expressive main protagonist positioned prominently in the lower-center foreground, close medium shot';
  const bg =
    (params.backgroundAction || '').trim() ||
    `dramatic high-stakes story action unfolding behind them: ${params.sceneSummary.slice(0, 140)}`;
  const emotion =
    (params.emotion || '').trim() ||
    'intense, visually exaggerated yet 100% believable cinematic facial expression with furrowed brows and wide eyes';

  return [
    `Ultra-realistic cinematic storytelling movie-poster photograph in ${aspectDesc} format, shot on ARRI Alexa 65 with 50mm f/1.4 anamorphic prime lens.`,
    `Foreground: ${fg}, displaying ${emotion}, hyper-detailed realistic skin texture, natural pores, fine hair strands, vivid catchlights in eyes, authentic clothing textures.`,
    `Background: ${bg}, clearly readable dramatic storytelling action separated from foreground with shallow depth-of-field bokeh and atmospheric haze.`,
    `Lighting & Color: Hollywood movie-poster lighting with warm golden/amber key light and cool teal/blue rim separation, rich deep shadows, high dynamic range, natural film grain.`,
    `Framing: Strong foreground-background separation, main character positioned in upper-middle third with clean darker cinematic breathing space in the bottom 22% for title placement.`,
    `STRICT: Professionally produced live-action cinematic photograph, NOT a cartoon, illustration, or plastic AI art. Absolutely ZERO text, ZERO letters, ZERO words, ZERO watermarks anywhere in the image.`,
  ].join(' ');
}

/**
 * Builds the complete cinematic movie-poster cover specification combining:
 * - Whole-word safe yellow/white headline hierarchy
 * - Colored episode banner
 * - Hollywood photo-grade image-edit prompt (preserves exact real creator likeness!)
 * - Pure text-free photorealistic scene prompt (for text-to-image fallback when no frame exists)
 */
export function buildCinematicCoverDesignSpec(params: {
  headline: string;
  sceneSummary: string;
  episodeNumber?: number;
  rawBadge?: string | null;
  category?: ClipCategory;
  aspectRatio?: AspectRatioMode;
  foregroundSubject?: string;
  backgroundAction?: string;
  emotion?: string;
  hasLogo?: boolean;
  campaignSummary?: string | null;
}): CinematicCoverDesignSpec {
  const aspectRatio = params.aspectRatio ?? '9:16';
  const headline = trimHeadlineToWholeWords(params.headline, aspectRatio === '16:9' ? 34 : 28);
  const headlineLines = splitHeadlineForYellowWhiteHierarchy(headline, aspectRatio);
  const episodeBanner = buildEpisodeBannerSpec({
    episodeNumber: params.episodeNumber,
    rawBadge: params.rawBadge,
    category: params.category,
  });

  const scenePrompt = buildTextFreePhotorealisticScenePrompt({
    sceneSummary: params.sceneSummary,
    foregroundSubject: params.foregroundSubject,
    backgroundAction: params.backgroundAction,
    emotion: params.emotion,
    aspectRatio,
  });

  const imageEditPrompt = [
    `Transform THIS EXACT real video frame into an ultra-realistic cinematic storytelling movie-poster thumbnail in ${aspectRatio} format.`,
    `CRITICAL IDENTITY LOCK: Keep the exact real person/character, face, skin texture, hair, outfit, and story action from the input frame 100% recognizable — NEVER replace them with a different stranger or cartoon!`,
    `VISUAL STYLE: Hyper-realistic photographic quality (ARRI Alexa 65 look), dramatic Hollywood key + rim lighting, rich colors, realistic shadows, strong foreground-background depth separation, sharp eye catchlights and realistic skin detail, dynamic background action clearly visible.`,
    `COMPOSITION: Prominent foreground subject with visually compelling yet believable expression, clean full-bleed vertical ${aspectRatio} frame with ZERO black bars, ZERO old subtitles, and clean darker cinematic contrast in the bottom 22% so poster typography pops.`,
    `TYPOGRAPHY LOCK: Do NOT draw text or words inside the photograph (keep the photo 100% text-free so studio typography composites cleanly with zero spelling errors).`,
    params.campaignSummary
      ? `CAMPAIGN COMPLIANCE: ${params.campaignSummary.slice(0, 180)} — strictly genuine, zero offensive content.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  return {
    headline,
    headlineLines,
    episodeBanner,
    scenePrompt,
    imageEditPrompt,
    negativePrompt: CINEMATIC_COVER_NEGATIVE_PROMPT,
  };
}
