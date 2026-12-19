import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDualPlatformAlgorithmPromptBlock,
  buildShortsAlgorithmAndTier1PromptBlock,
  computeShortsFeedAndEngagementScore,
  evaluateShortsAlgorithmAndTier1Fit,
  resolveShortsDurationWindow,
  TIER1_TARGET_MARKETS,
} from './shortsAlgorithm.ts';

describe('shortsAlgorithm', () => {
  it('targets Tier-1 USA, Canada, and United Kingdom markets', () => {
    assert.deepEqual([...TIER1_TARGET_MARKETS], ['United States', 'Canada', 'United Kingdom']);
  });

  it('resolves optimal Shorts retention duration windows', () => {
    const autoWin = resolveShortsDurationWindow('auto');
    assert.equal(autoWin.minDur, 16);
    assert.equal(autoWin.maxDur, 48);

    const shortWin = resolveShortsDurationWindow('10-30');
    assert.equal(shortWin.minDur, 12);
    assert.equal(shortWin.maxDur, 29);
  });

  it('produces Tier-1 US/CA/UK viral Shorts algorithm prompt directives', () => {
    const block = buildShortsAlgorithmAndTier1PromptBlock({ clipPrompt: 'Best clutch plays' });
    assert.match(block, /USA · CANADA · UK/i);
    assert.match(block, /SCROLL-STOPPER/i);
    assert.match(block, /Pinned Comment/i);
    assert.match(block, /Best clutch plays/i);

    const dual = buildDualPlatformAlgorithmPromptBlock({ clipPrompt: 'Pro editing' });
    assert.match(dual, /SENDS PER REACH/i);
    assert.match(dual, /125 characters/i);
  });

  it('scores high-curiosity Tier-1 English Shorts higher than generic slow clips', () => {
    const strong = evaluateShortsAlgorithmAndTier1Fit({
      title: 'Why Nobody Survived This Last Second Comeback!',
      hookLine: 'Wait until you see what happens in the final 3 seconds!',
      durationSec: 28,
      viralityScore: 90,
    });
    const weak = evaluateShortsAlgorithmAndTier1Fit({
      title: 'Stream moment clip',
      hookLine: 'Talking about random stuff',
      durationSec: 75,
      viralityScore: 60,
    });
    assert.ok(strong.tier1Score > weak.tier1Score + 15);
    assert.equal(strong.hookUrgency, 'elite');
    assert.equal(strong.loopPotential, 'high');
  });

  it('computes quantitative ShortsFeedMetrics rewarding tight pacing, <=0.4s entry, interrupts, and pinned comment catalysts', () => {
    const optimized = computeShortsFeedAndEngagementScore({
      title: 'Why Nobody Expected This Last Second Heist',
      seoTitle: 'Why Nobody Expected This Last Second Heist!',
      hookLine: 'Wait until the final 2 seconds of this heist!',
      seoDescription: 'Watch how this heist flipped in the last 2 seconds. Would you risk it? Drop your take! #Shorts',
      transcriptExcerpt: 'Nobody expected this heist to work in the final two seconds!',
      durationSec: 26,
      category: 'controversial-opinion',
      viralityScore: 92,
      hashtags: ['#Gaming', '#Heist', '#Shorts'],
      instagramCaption: 'Wait until the final 2 seconds! Send this to a friend and save for later.',
      instagramHashtags: ['#Gaming', '#Reels', '#Heist'],
      pinnedComment: 'Would you have pulled that move or waited? Drop your vote below!',
      hookEnabled: true,
      hookScore: 91,
      zoomKeyframeCount: 6,
      savedSecondsByCutting: 1.8,
      openingDelaySec: 0.12,
    });

    const sluggish = computeShortsFeedAndEngagementScore({
      title: 'A really long rambling video title that exceeds sixty characters easily on mobile feeds',
      hookLine: 'Hey guys welcome back to my stream today',
      seoDescription: 'Stream clip.',
      transcriptExcerpt: 'Hey guys welcome back thanks for watching and subscribe for more.',
      durationSec: 78,
      viralityScore: 58,
      hashtags: ['#fyp', '#viral'],
      instagramCaption: 'Watch.',
      hookEnabled: false,
      zoomKeyframeCount: 0,
      savedSecondsByCutting: 0,
      openingDelaySec: 1.4,
    });

    assert.ok(optimized.shortsFeedScore >= 82, `Expected optimized ShortsFeedScore >= 82, got ${optimized.shortsFeedScore}`);
    assert.ok(optimized.viewedVsSwipedEstPct >= 75);
    assert.ok(optimized.expectedApvPct >= 95);
    assert.equal(optimized.loopReadiness, 'high');
    assert.ok(optimized.shortsFeedScore > sluggish.shortsFeedScore + 25);
    assert.ok(sluggish.optimizationTips.length >= 2);
  });
});

