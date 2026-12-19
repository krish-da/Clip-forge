import type {
  ClipCategory,
  EngagementTriggers,
  InstagramSeoPack,
  ReelSeoPack,
  SeoWebResearchMeta,
  ViralGrade,
} from './types.ts';
import {
  computeShortsFeedAndEngagementScore,
  evaluateShortsAlgorithmAndTier1Fit,
  TIER1_TARGET_MARKETS,
} from './shortsAlgorithm.ts';

export function computeViralGrade(score: number): ViralGrade {
  const s = Math.max(0, Math.min(100, Math.round(score || 0)));
  if (s >= 92) return 'S+';
  if (s >= 84) return 'A+';
  if (s >= 75) return 'A';
  if (s >= 65) return 'B+';
  return 'B';
}

function defaultViralVerdict(grade: ViralGrade, category?: ClipCategory): string {
  const catHint = category ? category.replace(/-/g, ' ') : 'short-form highlight';
  switch (grade) {
    case 'S+':
      return `Breakout Tier-1 US/CA/UK ${catHint} — immediate scroll-stopping hook and high replay/share velocity.`;
    case 'A+':
      return `Strong Shorts-algorithm ${catHint} with clear curiosity loop and high US/UK/CA watch-through.`;
    case 'A':
      return `High-retention ${catHint} tuned for Tier-1 YouTube Shorts & Reels discovery.`;
    case 'B+':
      return `Solid niche ${catHint} — pair with curiosity-gap title to boost US/CA/UK swipe retention.`;
    default:
      return `Clean highlight clip — use a debate-sparking pinned comment CTA to accelerate Shorts feed reach.`;
  }
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'your', 'about',
  'what', 'when', 'where', 'which', 'their', 'there', 'they', 'been', 'will',
  'would', 'could', 'should', 'into', 'just', 'like', 'very', 'more', 'some',
  'here', 'then', 'than', 'only', 'also', 'over', 'such', 'after', 'before',
  'clip', 'video', 'short', 'reel', 'highlight', 'watch', 'wait', 'part',
]);

function extractTopicKeywords(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const word of cleaned) {
    if (!seen.has(word)) {
      seen.add(word);
      out.push(word);
    }
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeHashtag(raw: string): string | null {
  const clean = raw
    .trim()
    .replace(/^#+/, '')
    .replace(/[^\p{L}\p{N}_]/gu, '');
  if (clean.length < 2) return null;
  return `#${clean}`;
}

function buildSmartPinnedComment(params: {
  category?: ClipCategory;
  primaryTopic: string;
  endingCta?: string;
  aiPinnedComment?: string;
}): string {
  const custom = (params.aiPinnedComment || '').trim();
  if (custom.length >= 10) return custom.slice(0, 220);

  switch (params.category) {
    case 'controversial-opinion':
    case 'qa-exchange':
      return `Be honest — do you agree or disagree with this take on ${params.primaryTopic}? Vote in the replies 👇`;
    case 'humorous-moment':
      return `Rate how unexpected that ${params.primaryTopic} moment was from 1 to 10 — what would you have done?`;
    case 'emotional-moment':
    case 'strong-conclusion':
      return `Did you see that ending coming, or did it catch you completely off guard? Drop your honest reaction 👇`;
    case 'educational-insight':
    case 'surprising-fact':
      return `Did you already know this about ${params.primaryTopic}, or are you trying it next? Save this & drop a ✅`;
    default:
      if (params.endingCta && params.endingCta.includes('?')) {
        return params.endingCta.trim().slice(0, 220);
      }
      return `Would you have made the exact same move here or played ${params.primaryTopic} differently? Tell me why 👇`;
  }
}

export interface BuildSeoPackInput {
  title: string;
  hookLine: string;
  projectTitle: string;
  transcriptExcerpt: string;
  onScreenText?: string | null;
  socialCaption?: string;
  category?: ClipCategory;
  viralityScore: number;
  durationSec?: number;
  aiSeoTitle?: string;
  aiSeoDescription?: string;
  aiSeoTags?: string[];
  aiHashtags?: string[];
  aiViralVerdict?: string;
  aiPinnedComment?: string;
  aiEngagementTriggers?: Partial<EngagementTriggers>;
  aiInstagram?: Partial<InstagramSeoPack>;
  webResearch?: SeoWebResearchMeta;
  tier1PostingWindow?: string;
  tier1HookAngle?: string;
  endingCta?: string;
  hookEnabled?: boolean;
  hookScore?: number;
  zoomKeyframeCount?: number;
  savedSecondsByCutting?: number;
  openingDelaySec?: number;
}

/**
 * Produces a complete, Tier-1 (USA · Canada · UK) YouTube Shorts + Reels SEO & Engagement pack:
 * - Quantitative Shorts Feed Score (Viewed %, APV %, Loop readiness, SEO sync, optimization fixes)
 * - High-CTR Curiosity-Gap Title/Caption (keyword front-loaded)
 * - Search-indexed English Description + Pinned Comment Catalyst to ignite 1st-hour replies
 * - Instagram Reels 125-char Hook + Sends-per-Reach DM-Share/Save CTA + 3–5 niche hashtags
 * - Zero #fyp / #viral spam dilution
 */
export function buildSeoPackForClip(input: BuildSeoPackInput): ReelSeoPack {
  const viralGrade = computeViralGrade(input.viralityScore);
  const viralVerdict = (input.aiViralVerdict || '').trim() || defaultViralVerdict(viralGrade, input.category);

  const rawTitle = (input.aiSeoTitle || input.title || 'Viral Highlight').trim();
  const seoTitle = input.aiSeoTitle
    ? rawTitle.slice(0, 96)
    : rawTitle.length <= 60
      ? rawTitle
      : rawTitle.slice(0, 60).replace(/\s+\S*$/, '').trim() || rawTitle.slice(0, 60);

  const topicKeywords = extractTopicKeywords(`${input.title} ${input.projectTitle}`);
  const spokenKeywords = extractTopicKeywords(`${input.transcriptExcerpt} ${input.onScreenText || ''}`);
  const primaryTopic = topicKeywords[0] || spokenKeywords[0] || 'highlights';
  const secondaryTopic = topicKeywords[1] || spokenKeywords[1] || '';

  // Clean focused 5–6 niche English hashtags + guaranteed #Shorts (prevents YouTube topic classifier dilution in US/CA/UK)
  const rawHashtags = [
    ...(input.aiHashtags ?? []),
    ...topicKeywords.slice(0, 4),
    'YouTubeShorts',
    'Storytime',
  ];
  const hashtagSet = new Set<string>();
  const hashtags: string[] = [];
  for (const h of rawHashtags) {
    const norm = normalizeHashtag(h);
    if (!norm) continue;
    const key = norm.toLowerCase();
    // Scrub low-signal spam hashtags that dilute YouTube's Tier-1 US/CA/UK topic classifier
    if (
      key === '#fyp' ||
      key === '#foryou' ||
      key === '#foryoupage' ||
      key === '#viral' ||
      key === '#trending' ||
      key === '#explorepage'
    ) {
      continue;
    }
    if (!hashtagSet.has(key)) {
      hashtagSet.add(key);
      hashtags.push(norm);
    }
    if (hashtags.length >= 5) break;
  }
  if (!hashtagSet.has('#shorts')) {
    hashtags.push('#Shorts');
    hashtagSet.add('#shorts');
  }

  // Tier-1 USA/CA/UK search-indexed tags (long-tail English search queries + core topic nouns)
  const baseKeywords = extractTopicKeywords(
    `${input.title} ${input.hookLine} ${input.projectTitle} ${input.transcriptExcerpt} ${input.onScreenText || ''}`
  );
  const longTailTier1Tags = [
    `${primaryTopic} shorts`,
    secondaryTopic ? `${primaryTopic} ${secondaryTopic}` : `${primaryTopic} moments`,
    `${primaryTopic} highlights`,
    'youtube shorts',
    'viral moments',
    'must see moments',
  ];

  const rawTags = [
    ...(input.aiSeoTags ?? []),
    ...longTailTier1Tags,
    ...baseKeywords,
  ];
  const tagSet = new Set<string>();
  const seoTags: string[] = [];
  for (const t of rawTags) {
    const clean = t.trim().replace(/^#+/, '').replace(/\s+/g, ' ');
    if (clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (!tagSet.has(key)) {
      tagSet.add(key);
      seoTags.push(clean);
    }
    if (seoTags.length >= 12) break;
  }

  const pinnedComment = buildSmartPinnedComment({
    category: input.category,
    primaryTopic,
    endingCta: input.endingCta,
    aiPinnedComment: input.aiPinnedComment,
  });

  const engagementTriggers: EngagementTriggers = {
    commentPrompt: (input.aiEngagementTriggers?.commentPrompt || '').trim() || pinnedComment,
    dmSharePrompt:
      (input.aiEngagementTriggers?.dmSharePrompt || '').trim() ||
      `Send this to a friend who needs to see this ${primaryTopic} moment.`,
    savePrompt:
      (input.aiEngagementTriggers?.savePrompt || '').trim() ||
      `Save this clip so you don't lose this ${primaryTopic} breakdown.`,
  };

  const spokenKeyphraseHint = spokenKeywords.slice(0, 3).join(', ');
  const aiDesc = (input.aiSeoDescription || '').trim();
  const fallbackDescParts = [
    (input.socialCaption || input.hookLine || seoTitle).trim(),
    input.projectTitle
      ? `From: ${input.projectTitle.trim()}${spokenKeyphraseHint ? ` (${spokenKeyphraseHint})` : ''}`
      : spokenKeyphraseHint
        ? `Key moments: ${spokenKeyphraseHint}`
        : '',
    'Would you have reacted the same way? Drop your take in the comments and subscribe for daily highlights.',
    hashtags.slice(0, 5).join(' '),
  ].filter(Boolean);

  const seoDescription = (aiDesc || fallbackDescParts.join('\n\n')).slice(0, 600);

  const algoFit = evaluateShortsAlgorithmAndTier1Fit({
    title: seoTitle,
    hookLine: input.hookLine || seoTitle,
    durationSec: input.durationSec ?? 28,
    category: input.category,
    viralityScore: input.viralityScore,
  });

  const defaultPostingWindow =
    input.tier1PostingWindow ||
    'Peak US/CA/UK overlap: 11:00 AM–1:00 PM EST (4–6 PM GMT) or 6:00–9:00 PM EST';

  // Instagram Reels SEO Pack (125-char hook, spoken-aligned keyword-indexed caption body, DM-share/save CTA, 3-5 niche hashtags)
  const rawIgHook = (input.aiInstagram?.captionHook || input.hookLine || seoTitle)
    .replace(/\s+/g, ' ')
    .trim();
  const igCaptionHook =
    rawIgHook.length <= 122 ? rawIgHook : `${rawIgHook.slice(0, 119).replace(/\s+\S*$/, '')}...`;

  const igHashtagsClean: string[] = [];
  const igHashSet = new Set<string>();
  const igCandidates = [
    ...(input.aiInstagram?.hashtags ?? []),
    ...hashtags.filter((h) => h.toLowerCase() !== '#shorts' && h.toLowerCase() !== '#youtubeshorts'),
    ...topicKeywords.slice(0, 3),
    'Reels',
  ];
  for (const h of igCandidates) {
    const norm = normalizeHashtag(h);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (
      key === '#fyp' ||
      key === '#foryou' ||
      key === '#foryoupage' ||
      key === '#viral' ||
      key === '#trending' ||
      key === '#explorepage' ||
      key === '#shorts' ||
      key === '#youtubeshorts'
    ) {
      continue;
    }
    if (!igHashSet.has(key)) {
      igHashSet.add(key);
      igHashtagsClean.push(norm);
    }
    if (igHashtagsClean.length >= 5) break;
  }

  const igKeywordsClean: string[] = [];
  const igKwSet = new Set<string>();
  for (const k of [...(input.aiInstagram?.keywords ?? []), ...seoTags.slice(0, 8)]) {
    const clean = k.trim().replace(/^#+/, '').replace(/\s+/g, ' ');
    if (clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (!igKwSet.has(key) && key !== 'youtube shorts') {
      igKwSet.add(key);
      igKeywordsClean.push(clean);
    }
    if (igKeywordsClean.length >= 8) break;
  }

  const fallbackIgCaption = [
    igCaptionHook,
    '',
    `Breaking down this ${primaryTopic}${secondaryTopic ? ` ${secondaryTopic}` : ''} moment from ${input.projectTitle || 'the full session'}${spokenKeyphraseHint ? ` (${spokenKeyphraseHint})` : ''}.`,
    `${engagementTriggers.dmSharePrompt} ${engagementTriggers.savePrompt}`,
    '',
    igHashtagsClean.join(' '),
  ].join('\n');

  const instagram: InstagramSeoPack = {
    captionHook: igCaptionHook,
    caption: (input.aiInstagram?.caption || fallbackIgCaption).trim().slice(0, 900),
    keywords: igKeywordsClean,
    hashtags: igHashtagsClean,
    audioTip:
      input.aiInstagram?.audioTip ||
      'Keep crisp original voice front & center; if allowed, pair a subtle trending sound under 8% volume.',
    postingWindow: input.aiInstagram?.postingWindow || defaultPostingWindow,
  };

  const shortsFeed = computeShortsFeedAndEngagementScore({
    title: input.title,
    seoTitle,
    hookLine: input.hookLine || seoTitle,
    seoDescription,
    transcriptExcerpt: input.transcriptExcerpt,
    onScreenText: input.onScreenText,
    durationSec: input.durationSec ?? 28,
    category: input.category,
    viralityScore: input.viralityScore,
    hashtags,
    instagramCaption: instagram.caption,
    instagramHashtags: instagram.hashtags,
    pinnedComment,
    endingCta: input.endingCta,
    hookEnabled: input.hookEnabled,
    hookScore: input.hookScore,
    zoomKeyframeCount: input.zoomKeyframeCount,
    savedSecondsByCutting: input.savedSecondsByCutting,
    openingDelaySec: input.openingDelaySec,
  });

  return {
    viralGrade,
    viralVerdict: viralVerdict.slice(0, 180),
    seoTitle,
    seoDescription,
    seoTags,
    hashtags,
    tier1Markets: [...TIER1_TARGET_MARKETS],
    targetMarkets: [...TIER1_TARGET_MARKETS],
    tier1PostingWindow: defaultPostingWindow,
    tier1HookAngle: input.tier1HookAngle || algoFit.recommendedHooks[0] || 'Curiosity-gap opener',
    shortsAlgorithmHooks: algoFit.recommendedHooks,
    pinnedComment,
    engagementTriggers,
    shortsFeed,
    instagram,
    ...(input.webResearch ? { webResearch: input.webResearch } : {}),
  };
}

export function formatFullSeoCopyText(pack: ReelSeoPack): string {
  const sections: string[] = [];
  if (pack.platformCaptions && pack.platformCaptions.length > 0) {
    const platBlock = pack.platformCaptions
      .map((p) => `[${p.platform}]\n${p.caption}`)
      .join('\n\n');
    sections.push(`REQUIRED PLATFORM CAPTIONS (EXACT COPY):\n${platBlock}`);
  }
  sections.push(
    `YOUTUBE SHORTS TITLE:\n${pack.seoTitle}`,
    `\nYOUTUBE SHORTS DESCRIPTION:\n${pack.seoDescription}`,
    `\nYOUTUBE TAGS:\n${pack.seoTags.join(', ')}`,
    `\nYOUTUBE HASHTAGS:\n${pack.hashtags.join(' ')}`
  );
  if (pack.pinnedComment) {
    sections.push(`\nPINNED COMMENT CATALYST (POST IN 1ST HOUR):\n${pack.pinnedComment}`);
  }
  if (pack.instagram) {
    sections.push(
      `\n---\nINSTAGRAM REELS CAPTION:\n${pack.instagram.caption}`,
      `\nINSTAGRAM KEYWORDS:\n${pack.instagram.keywords.join(', ')}`,
      `\nINSTAGRAM HASHTAGS:\n${pack.instagram.hashtags.join(' ')}`
    );
  }
  if (pack.shortsFeed) {
    sections.push(
      `\nSHORTS FEED SCORE: ${pack.shortsFeed.shortsFeedScore}/100 (Est. Stayed: ~${pack.shortsFeed.viewedVsSwipedEstPct}% · Est. APV: ~${pack.shortsFeed.expectedApvPct}% · Loop: ${pack.shortsFeed.loopReadiness.toUpperCase()})`
    );
  }
  if (pack.tier1Markets && pack.tier1Markets.length > 0) {
    sections.push(`\nTARGET MARKETS:\n${pack.tier1Markets.join(' · ')}`);
  }
  if (pack.tier1PostingWindow) {
    sections.push(`\nBEST POSTING WINDOW:\n${pack.tier1PostingWindow}`);
  }
  if (pack.webResearch?.sources?.length) {
    sections.push(
      `\nRESEARCH SOURCES:\n${pack.webResearch.sources.map((s) => `- ${s.title || s.url}: ${s.url}`).join('\n')}`
    );
  }
  return sections.join('\n');
}

