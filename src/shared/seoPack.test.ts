import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSeoPackForClip,
  computeViralGrade,
  formatFullSeoCopyText,
} from './seoPack';

test('computeViralGrade maps 0..100 scores to S+, A+, A, B+, B tiers accurately', () => {
  assert.equal(computeViralGrade(95), 'S+');
  assert.equal(computeViralGrade(86), 'A+');
  assert.equal(computeViralGrade(78), 'A');
  assert.equal(computeViralGrade(68), 'B+');
  assert.equal(computeViralGrade(54), 'B');
});

test('buildSeoPackForClip builds complete publish-ready SEO Title, Description, Tags & Hashtags', () => {
  const pack = buildSeoPackForClip({
    title: 'Insane Last Second Roblox Egg Steal',
    hookLine: 'Wait until you see how I stole the mythic egg in 2 seconds!',
    projectTitle: 'My DAY 1 in Steal An Egg ROBLOX',
    transcriptExcerpt: 'Bhai dekho kaise maine last second mein mythic egg chura liya!',
    category: 'humorous-moment',
    viralityScore: 93,
  });

  assert.equal(pack.viralGrade, 'S+');
  assert.ok(pack.viralVerdict.length > 15);
  assert.ok(pack.seoTitle.includes('Roblox'));
  assert.ok(pack.seoDescription.includes('Steal An Egg'));
  assert.ok(pack.seoTags.length >= 6, `expected >= 6 SEO tags, got ${pack.seoTags.length}`);
  assert.ok(pack.hashtags.length >= 5, `expected >= 5 hashtags, got ${pack.hashtags.length}`);
  assert.ok(pack.hashtags.every((h) => h.startsWith('#')));
});

test('buildSeoPackForClip prioritizes Gemini SEO fields and formats full copy block cleanly', () => {
  const pack = buildSeoPackForClip({
    title: 'Fallback Title',
    hookLine: 'Hook line',
    projectTitle: 'Stream Title',
    transcriptExcerpt: 'Excerpt text',
    viralityScore: 88,
    aiSeoTitle: 'HE STOLE THE RAREST EGG IN ROBLOX! 😱',
    aiSeoDescription: 'Watch this clutch Day 1 Roblox egg heist moment!',
    aiSeoTags: ['roblox steal an egg', 'roblox funny moments', 'gaming shorts'],
    aiHashtags: ['#Roblox', '#StealAnEgg', '#GamingShorts'],
    aiViralVerdict: 'High curiosity hook with instant comedic payoff.',
  });

  assert.equal(pack.viralGrade, 'A+');
  assert.equal(pack.seoTitle, 'HE STOLE THE RAREST EGG IN ROBLOX! 😱');
  assert.equal(pack.seoDescription, 'Watch this clutch Day 1 Roblox egg heist moment!');
  assert.ok(pack.seoTags.includes('roblox steal an egg'));
  assert.ok(pack.hashtags.includes('#StealAnEgg'));

  const copied = formatFullSeoCopyText(pack);
  assert.ok(copied.includes('YOUTUBE SHORTS TITLE:'));
  assert.ok(copied.includes('YOUTUBE SHORTS DESCRIPTION:'));
  assert.ok(copied.includes('YOUTUBE TAGS:'));
  assert.ok(copied.includes('YOUTUBE HASHTAGS:'));
  assert.ok(copied.includes('INSTAGRAM REELS CAPTION:'));
  assert.ok(copied.includes('INSTAGRAM KEYWORDS:'));
  assert.ok(copied.includes('INSTAGRAM HASHTAGS:'));
});

test('buildSeoPackForClip targets Tier-1 US/CA/UK viewers and filters spam hashtags like #fyp', () => {
  const pack = buildSeoPackForClip({
    title: 'Impossible 1v4 Clutch in Grand Finals',
    hookLine: 'Wait until the final second of this clutch!',
    projectTitle: 'Ranked 2.5 Hour Stream Highlights',
    transcriptExcerpt: 'No way we actually survived that final circle with one HP left!',
    category: 'emotional-moment',
    viralityScore: 91,
    durationSec: 34,
    aiHashtags: ['#fyp', '#viral', '#trending', '#Valorant', '#GamingShorts'],
  });

  assert.ok(Array.isArray(pack.tier1Markets) && pack.tier1Markets.length >= 3);
  assert.ok(pack.tier1Markets!.some((m) => /USA|United States/i.test(m)));
  assert.ok(pack.tier1Markets!.some((m) => /Canada/i.test(m)));
  assert.ok(pack.tier1Markets!.some((m) => /UK|United Kingdom/i.test(m)));
  assert.ok(Array.isArray(pack.shortsAlgorithmHooks) && pack.shortsAlgorithmHooks.length >= 2);

  // Must strip spammy #fyp / #viral / #trending tags while keeping focused niche + #Shorts
  const lowerTags = pack.hashtags.map((h) => h.toLowerCase());
  assert.ok(!lowerTags.includes('#fyp'), 'Should filter spam hashtag #fyp');
  assert.ok(!lowerTags.includes('#viral'), 'Should filter spam hashtag #viral');
  assert.ok(lowerTags.includes('#shorts'), 'Should include #Shorts for YouTube Shorts feed');
  assert.ok(pack.hashtags.length >= 5 && pack.hashtags.length <= 7, `Expected focused 5..7 hashtags, got ${pack.hashtags.length}`);

  // Instagram Reels SEO pack invariants
  assert.ok(pack.instagram, 'Expected Instagram SEO pack to be generated');
  assert.ok(pack.instagram!.captionHook.length > 0 && pack.instagram!.captionHook.length <= 125);
  assert.ok(pack.instagram!.hashtags.length >= 3 && pack.instagram!.hashtags.length <= 5, `Expected 3..5 IG hashtags, got ${pack.instagram!.hashtags.length}`);
  const igLower = pack.instagram!.hashtags.map((h) => h.toLowerCase());
  assert.ok(!igLower.includes('#fyp'), 'IG pack should filter #fyp');
  assert.ok(!igLower.includes('#viral'), 'IG pack should filter #viral');
  assert.ok(!igLower.includes('#shorts'), 'IG pack should exclude #Shorts');

  // Engagement catalyst & Shorts Feed Score invariants
  assert.ok(pack.pinnedComment && pack.pinnedComment.length >= 12, 'Expected Pinned Comment Catalyst');
  assert.ok(pack.engagementTriggers?.dmSharePrompt && pack.engagementTriggers?.savePrompt);
  assert.ok(pack.shortsFeed && pack.shortsFeed.shortsFeedScore >= 70, 'Expected ShortsFeedMetrics breakdown');
  assert.ok(pack.shortsFeed!.viewedVsSwipedEstPct >= 65);
  assert.ok(pack.shortsFeed!.expectedApvPct >= 75);

  const fullCopied = formatFullSeoCopyText(pack);
  assert.ok(fullCopied.includes('PINNED COMMENT CATALYST'));
  assert.ok(fullCopied.includes('SHORTS FEED SCORE:'));
});


