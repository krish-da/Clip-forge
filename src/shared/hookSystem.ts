import type {
  ClipCategory,
  EditingPolicy,
  HookArchetype,
  HookDesignConfig,
  ReframeLayoutMode,
} from './types.ts';

export const HOOK_ARCHETYPES: Array<{
  id: HookArchetype;
  label: string;
  description: string;
  retentionHint: string;
}> = [
  {
    id: 'pattern-interrupt-title',
    label: 'Pattern Interrupt',
    description: 'Eyebrow pill + bold kinetic headline with accent contrast word.',
    retentionHint: 'Best for stories, reactions & viral reveals',
  },
  {
    id: 'split-kinetic-slam',
    label: 'Kinetic Slam',
    description: 'Two-line staggered slam-in with electric accent bar.',
    retentionHint: 'Best for high-energy moments & gaming clutches',
  },
  {
    id: 'bold-question-card',
    label: 'Curiosity Question',
    description: 'Open-loop question card engineered to hold viewers past 3s.',
    retentionHint: 'Best for debates, Q&A & surprising facts',
  },
  {
    id: 'cold-open-teaser',
    label: 'Cold-Open Teaser',
    description: 'Flashes the peak moment first, then snaps into the hook banner.',
    retentionHint: 'Pro YouTube Shorts & Reels peak-first technique',
  },
  {
    id: 'minimal-cinematic',
    label: 'Minimal Editorial',
    description: 'Clean understated cinematic uppercase label, zero clutter.',
    retentionHint: 'Best for documentaries, podcasts & luxury brands',
  },
  {
    id: 'none',
    label: 'Off (Raw Start)',
    description: 'No opening hook overlay — starts directly on the raw frame.',
    retentionHint: 'Use when instructions forbid intro/hook overlays',
  },
];

const CURIOSITY_WORDS = /\b(why|how|secret|never|nobody|mistake|truth|actually|real reason|wait|until|turns out|exposed|watch|stop|before|biggest)\b/i;
const HIGH_AROUSAL_WORDS = /\b(insane|shocking|crazy|wild|unbelievable|brutal|clutch|genius|impossible|instant|karma|busted|destroyed|caught)\b/i;
const CONCRETE_STAKES = /\b(\d+%|\$\d+|\d+\s*(?:sec|seconds|min|minutes|hours|million|k)|first time|last second|record|zero|only one)\b/i;

function cleanHookCopy(raw: string): string {
  return raw
    .replace(/\s*\+\s*.*$/, '')
    .replace(/\(\s*\d+\s*s\s*\)/gi, '')
    .replace(/[#@][\w.-]+/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function trimToWords(text: string, maxChars: number): string {
  const clean = cleanHookCopy(text);
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxChars * 0.55) ? slice.slice(0, lastSpace) : slice)
    .replace(/[,:;.\-]+$/, '')
    .trim();
}

/**
 * Picks the highest-contrast punch word inside a hook headline for visual emphasis.
 */
export function selectHookAccentWord(headline: string): string {
  const words = cleanHookCopy(headline)
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9$]+|[^A-Za-z0-9%!?]+$/g, ''))
    .filter((w) => w.length >= 3);
  if (words.length === 0) return '';

  const priority = words.find(
    (w) =>
      HIGH_AROUSAL_WORDS.test(w) ||
      CONCRETE_STAKES.test(w) ||
      /\d/.test(w)
  );
  if (priority) return priority;

  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'you', 'your', 'just',
    'what', 'when', 'here', 'into', 'they', 'them', 'have', 'was', 'were',
  ]);
  const nonStop = words.filter((w) => !stop.has(w.toLowerCase()));
  return (nonStop.sort((a, b) => b.length - a.length)[0] ?? words[words.length - 1]) || '';
}

/**
 * Scores a short-form hook headline on 5 retention dimensions (0..100).
 */
export function scoreHookStrength(params: {
  headline: string;
  eyebrow?: string;
  archetype: HookArchetype;
}): { score: number; rationale: string } {
  if (params.archetype === 'none' || !params.headline.trim()) {
    return { score: 0, rationale: 'Hook overlay turned off.' };
  }
  const h = cleanHookCopy(params.headline);
  const wordCount = h.split(/\s+/).filter(Boolean).length;
  let score = 56;
  const wins: string[] = [];

  if (wordCount >= 3 && wordCount <= 9) {
    score += 12;
    wins.push('fast 1-glance read');
  } else if (wordCount > 12) {
    score -= 10;
  }
  if (CURIOSITY_WORDS.test(h)) {
    score += 12;
    wins.push('curiosity loop');
  }
  if (HIGH_AROUSAL_WORDS.test(h)) {
    score += 9;
    wins.push('high-arousal trigger');
  }
  if (CONCRETE_STAKES.test(h) || /\d/.test(h)) {
    score += 8;
    wins.push('concrete stakes');
  }
  if (/[?!]/.test(h)) {
    score += 5;
    wins.push('active tension');
  }
  if (params.archetype === 'cold-open-teaser' || params.archetype === 'split-kinetic-slam') {
    score += 4;
  }
  if (params.eyebrow && params.eyebrow.trim().length >= 3) {
    score += 3;
    wins.push('context eyebrow');
  }

  const finalScore = Math.max(35, Math.min(99, score));
  const rationale =
    wins.length > 0
      ? `Strong ${finalScore}/100 hook (${wins.slice(0, 3).join(', ')}).`
      : `Clean ${finalScore}/100 hook headline — consider adding a question or concrete stake.`;

  return { score: finalScore, rationale };
}

function defaultEyebrowForCategory(category?: ClipCategory): string {
  switch (category) {
    case 'emotional-moment':
      return 'WATCH HIS REACTION';
    case 'surprising-fact':
      return 'WAIT FOR THIS';
    case 'controversial-opinion':
      return 'UNPOPULAR TRUTH';
    case 'humorous-moment':
      return 'BRO DID NOT EXPECT THIS';
    case 'educational-insight':
      return 'PRO BREAKDOWN';
    case 'qa-exchange':
      return 'REAL QUESTION';
    case 'storytelling':
      return 'TRUE STORY';
    case 'strong-conclusion':
      return 'THE PAYOFF';
    case 'opening-hook':
      return 'DON’T BLINK';
    default:
      return 'WAIT UNTIL THE END';
  }
}

function recommendArchetype(category?: ClipCategory, hookLine?: string): HookArchetype {
  const txt = (hookLine || '').trim();
  if (txt.includes('?')) return 'bold-question-card';
  switch (category) {
    case 'humorous-moment':
    case 'opening-hook':
      return 'split-kinetic-slam';
    case 'qa-exchange':
    case 'controversial-opinion':
      return 'bold-question-card';
    case 'emotional-moment':
    case 'strong-conclusion':
      return 'cold-open-teaser';
    case 'educational-insight':
      return 'minimal-cinematic';
    default:
      return 'pattern-interrupt-title';
  }
}

/**
 * Builds a complete, smart pro HookDesignConfig from a clip's metadata while strictly
 * obeying EditingPolicy (returns disabled config when instructions forbid hook overlays).
 */
export function buildSmartHookConfig(params: {
  title: string;
  hookLine: string;
  category?: ClipCategory;
  clipDurationSec: number;
  accentColor?: string;
  preferredArchetype?: HookArchetype;
  editingPolicy?: EditingPolicy | null;
}): HookDesignConfig {
  if (params.editingPolicy && !params.editingPolicy.allowHookBanner) {
    return {
      enabled: false,
      archetype: 'none',
      headline: '',
      durationSec: 0,
      microStingSfx: false,
      score: 0,
      rationale: params.editingPolicy.prohibitedReasons.allowHookBanner || 'Disabled per instructions.',
    };
  }

  const archetype =
    params.preferredArchetype && params.preferredArchetype !== 'none'
      ? params.preferredArchetype
      : recommendArchetype(params.category, params.hookLine);

  const sourceLine =
    params.hookLine && cleanHookCopy(params.hookLine).length >= 10
      ? params.hookLine
      : params.title;
  const headline = trimToWords(sourceLine || 'You Need To See This', 46);
  const eyebrow = defaultEyebrowForCategory(params.category);
  const accentWord = selectHookAccentWord(headline);

  const safeTeaserOffset =
    archetype === 'cold-open-teaser' && params.clipDurationSec >= 12
      ? Number(Math.max(4, Math.min(params.clipDurationSec - 3.5, params.clipDurationSec * 0.62)).toFixed(2))
      : undefined;

  const { score, rationale } = scoreHookStrength({ headline, eyebrow, archetype });
  const allowSfx = !params.editingPolicy || params.editingPolicy.allowSfx;

  return {
    enabled: archetype !== 'none',
    archetype,
    headline,
    eyebrow,
    accentWord,
    durationSec: Number(Math.max(1.8, Math.min(3.4, params.clipDurationSec * 0.16)).toFixed(2)),
    accentColor: params.accentColor || '#FACC15',
    position: 'auto',
    microStingSfx: allowSfx && archetype !== 'minimal-cinematic',
    teaserStartOffset: safeTeaserOffset,
    teaserDurationSec: safeTeaserOffset ? 1.1 : undefined,
    score,
    rationale,
  };
}

function escapeAss(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function hexToAssBgr(hex: string): string {
  const clean = hex.replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '&H0015CCFA';
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

function fmtAssTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const whole = Math.floor(rem);
  const cs = Math.min(99, Math.round((rem - whole) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function highlightAccentWordAss(headline: string, accentWord: string | undefined, accentBgr: string, baseBgr: string): string {
  const escaped = escapeAss(headline);
  if (!accentWord || !accentWord.trim()) return escaped;
  const cleanAcc = escapeAss(accentWord);
  const re = new RegExp(`\\b(${cleanAcc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\b`, 'i');
  if (!re.test(escaped)) return escaped;
  return escaped.replace(re, `{\\c${accentBgr}\\b1}$1{\\c${baseBgr}}`);
}

function splitTwoLines(headline: string): [string, string] {
  const words = cleanHookCopy(headline).split(/\s+/).filter(Boolean);
  if (words.length <= 2) return [words.join(' '), ''];
  const mid = Math.ceil(words.length / 2);
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
}

export interface GeneratedAssHook {
  styles: string[];
  events: string[];
}

/**
 * Generates multi-layer kinetic ASS styles & dialogue events for the smart hook system.
 * Facecam-safe: anchors directly under the split seam on facecam-gameplay layouts so faces are never blocked.
 */
export function buildAssHookLayer(params: {
  hookConfig: HookDesignConfig;
  videoWidth: number;
  videoHeight: number;
  layoutMode?: ReframeLayoutMode;
  hasDualFacecam?: boolean;
  editingPolicy?: EditingPolicy | null;
}): GeneratedAssHook {
  const { hookConfig, videoWidth, videoHeight, layoutMode, hasDualFacecam = false, editingPolicy } = params;

  if (
    !hookConfig.enabled ||
    hookConfig.archetype === 'none' ||
    !hookConfig.headline.trim() ||
    (editingPolicy && !editingPolicy.allowHookBanner)
  ) {
    return { styles: [], events: [] };
  }

  const resScale = Math.max(1, videoWidth / 720);
  const sideMargin = Math.round(52 * resScale);
  const accentHex = hookConfig.accentColor || '#FACC15';
  const accentBgr = hexToAssBgr(accentHex);
  const whiteBgr = '&H00FFFFFF';
  const darkInk = '&H0009090B';
  const endSec = Math.max(1.5, Math.min(4.2, hookConfig.durationSec || 2.8));
  const endStr = fmtAssTime(endSec);

  // Face-safe anchor computation
  const anchorRatio =
    hookConfig.position === 'top'
      ? 0.085
      : hookConfig.position === 'seam'
        ? hasDualFacecam
          ? 0.345
          : 0.388
        : layoutMode === 'facecam-gameplay'
          ? hasDualFacecam
            ? 0.345
            : 0.388
          : 0.105;

  const baseY = Math.round(videoHeight * anchorRatio);
  const eyebrowSize = Math.round(20 * resScale);
  const headlineSize = Math.round(36 * resScale);
  const smallHeadlineSize = Math.round(31 * resScale);
  const eyebrowY = Math.max(Math.round(42 * resScale), baseY - Math.round(34 * resScale));

  const headline = trimToWords(hookConfig.headline, 48).toUpperCase();
  const eyebrow = escapeAss((hookConfig.eyebrow || '').toUpperCase()).slice(0, 28);
  const accentWord = hookConfig.accentWord || selectHookAccentWord(headline);

  const styles: string[] = [];
  const events: string[] = [];

  if (hookConfig.archetype === 'minimal-cinematic') {
    styles.push(
      `Style: HookMinimal,Noto Sans,${Math.round(30 * resScale)},${whiteBgr},${accentBgr},&H00000000,&H80000000,-1,0,0,0,100,100,2,0,1,${Math.round(2.5 * resScale)},${Math.round(2 * resScale)},8,${sideMargin},${sideMargin},${baseY},1`,
      `Style: HookMinimalEyebrow,Noto Sans,${Math.round(16 * resScale)},${accentBgr},${whiteBgr},&H00000000,&H80000000,-1,0,0,0,100,100,4,0,1,${Math.round(1.5 * resScale)},${Math.round(1.5 * resScale)},8,${sideMargin},${sideMargin},${eyebrowY},1`
    );
    if (eyebrow) {
      events.push(
        `Dialogue: 3,0:00:00.05,${endStr},HookMinimalEyebrow,,0,0,0,,{\\fad(180,260)}${eyebrow}`
      );
    }
    events.push(
      `Dialogue: 3,0:00:00.12,${endStr},HookMinimal,,0,0,0,,{\\fad(220,260)\\blur1.2\\t(0,180,\\blur0)}${highlightAccentWordAss(headline, accentWord, accentBgr, whiteBgr)}`
    );
    return { styles, events };
  }

  if (hookConfig.archetype === 'bold-question-card') {
    const qText = headline.endsWith('?') ? headline : `${headline}?`;
    styles.push(
      `Style: HookQTag,Noto Sans,${eyebrowSize},${darkInk},${whiteBgr},${accentBgr},${accentBgr},-1,0,0,0,100,100,2,0,3,${Math.round(7 * resScale)},0,8,${sideMargin},${sideMargin},${eyebrowY},1`,
      `Style: HookQCard,Noto Sans,${smallHeadlineSize},${whiteBgr},${accentBgr},&HD8101014,&HD8101014,-1,0,0,0,100,100,0.5,0,3,${Math.round(13 * resScale)},0,8,${sideMargin},${sideMargin},${baseY},1`
    );
    events.push(
      `Dialogue: 4,0:00:00.04,${endStr},HookQTag,,0,0,0,,{\\fad(90,220)\\fscx85\\fscy85\\t(0,110,\\fscx104\\fscy104)\\t(110,180,\\fscx100\\fscy100)}${eyebrow || 'QUICK QUESTION'}`
    );
    events.push(
      `Dialogue: 3,0:00:00.10,${endStr},HookQCard,,0,0,0,,{\\fad(100,240)\\fscx92\\fscy92\\t(0,140,\\fscx102\\fscy102)\\t(140,210,\\fscx100\\fscy100)}${highlightAccentWordAss(qText, accentWord, accentBgr, whiteBgr)}`
    );
    return { styles, events };
  }

  if (hookConfig.archetype === 'split-kinetic-slam') {
    const [line1, line2] = splitTwoLines(headline);
    const line2Y = baseY + Math.round(headlineSize * 1.18);
    styles.push(
      `Style: HookSlam1,Noto Sans,${headlineSize},${whiteBgr},${accentBgr},&H00000000,&H78000000,-1,0,0,0,100,100,0.5,0,1,${Math.round(5.5 * resScale)},${Math.round(3.5 * resScale)},8,${sideMargin},${sideMargin},${baseY},1`,
      `Style: HookSlam2,Noto Sans,${headlineSize},${accentBgr},${whiteBgr},&H00000000,&H78000000,-1,0,0,0,100,100,0.5,0,1,${Math.round(5.5 * resScale)},${Math.round(3.5 * resScale)},8,${sideMargin},${sideMargin},${line2Y},1`
    );
    events.push(
      `Dialogue: 4,0:00:00.04,${endStr},HookSlam1,,0,0,0,,{\\fad(60,220)\\fscx135\\fscy135\\t(0,110,\\fscx100\\fscy100)}${escapeAss(line1)}`
    );
    if (line2) {
      events.push(
        `Dialogue: 4,0:00:00.20,${endStr},HookSlam2,,0,0,0,,{\\fad(60,220)\\fscx142\\fscy142\\t(0,120,\\fscx100\\fscy100)}${escapeAss(line2)}`
      );
    }
    return { styles, events };
  }

  // 'pattern-interrupt-title' and 'cold-open-teaser' share the polished dark glass card + accent eyebrow banner
  const startLabel = hookConfig.archetype === 'cold-open-teaser' ? '0:00:00.04' : '0:00:00.06';
  styles.push(
    `Style: HookEyebrow,Noto Sans,${eyebrowSize},${darkInk},${whiteBgr},${accentBgr},${accentBgr},-1,0,0,0,100,100,2,0,3,${Math.round(7.5 * resScale)},0,8,${sideMargin},${sideMargin},${eyebrowY},1`,
    `Style: HookHeadline,Noto Sans,${smallHeadlineSize},${whiteBgr},${accentBgr},&HE00C0C10,&HE00C0C10,-1,0,0,0,100,100,0.6,0,3,${Math.round(12 * resScale)},0,8,${sideMargin},${sideMargin},${baseY},1`
  );

  if (eyebrow) {
    events.push(
      `Dialogue: 4,${startLabel},${endStr},HookEyebrow,,0,0,0,,{\\fad(80,220)\\fscx84\\fscy84\\t(0,110,\\fscx105\\fscy105)\\t(110,180,\\fscx100\\fscy100)}${eyebrow}`
    );
  }
  events.push(
    `Dialogue: 3,${startLabel},${endStr},HookHeadline,,0,0,0,,{\\fad(100,240)\\fscx90\\fscy90\\t(0,125,\\fscx103\\fscy103)\\t(125,210,\\fscx100\\fscy100)}${highlightAccentWordAss(headline, accentWord, accentBgr, whiteBgr)}`
  );

  return { styles, events };
}
