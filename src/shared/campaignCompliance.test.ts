import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditClipCampaignCompliance,
  buildPlatformCaptionVariants,
  enforceClipCampaignCompliance,
  parseCampaignInstructionsLocally,
} from './campaignCompliance';
import type { Clip } from './types';

const SAMPLE_CAMPAIGN_BRIEF = `TAGGING REQUIREMENT (REQUIRED)
✔ TikTok and Instagram: tag @sth_game
✔ YouTube Shorts: tag @SEGA_West
CAPTION GUIDELINES (REQUIRED)
Copy this caption exactly. Do not change any words.
Pre-order or Wishlist STRANGER THAN HEAVEN now for XBOX Series/Game Pass/Cloud/PC, PlayStation 5, or Steam and play on January 15th. @sth_game
#Ad
Posts with a changed caption, tag, or #Ad are rejected.
FTC DISCLOSURE (REQUIRED)
Keep the #Ad from the caption on its own line, after the caption text.
LOGO WATERMARK (REQUIRED)
Add the STRANGER THAN HEAVEN logo to every video.
Logo file: https://f.io/Z5bPWh4z
ON-SCREEN TEXT (REQUIRED)
Use one of these lines, or a close version of it. No offensive language.
COMBAT (in-game battles, mafia scenes)
"STRANGER THAN HEAVEN looks absolutely brutal."
"Can't wait to demolish mafia & yakuza in STRANGER THAN HEAVEN."
CHARACTER (Protagonist is the guy in sunglasses & fedora | Ado is lady in blue dress)
"STRANGER THAN HEAVEN's protagonist has insane aura."
"Ado's acting in STRANGER THAN HEAVEN is amazing"
EDITING GUIDELINES
Background music: NOT ALLOWED. Use the original trailer audio only.
No AI voices. No AI voiceovers, AI narration, or AI-cloned voices.`;

function makeMockClip(): Clip {
  return {
    id: 'clip-test-1',
    projectId: 'proj-1',
    title: 'Brutal Mafia Alleyway Fight',
    hookLine: 'Insane combat brawl in 1943 Osaka',
    rationale: 'High-impact mafia combat sequence',
    socialCaption: 'Check out this cool trailer!',
    hashtags: ['#gaming'],
    startTime: 10,
    endTime: 28,
    duration: 18,
    viralityScore: 92,
    breakdown: { hook: 92, flow: 90, engagement: 91, trend: 94 },
    transcriptExcerpt: 'Intense mafia combat brawl in the streets',
    captionStyle: {
      enabled: true,
      preset: 'hormozi',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 74,
      wordsPerLine: 4,
      showEmojis: false,
      languageMode: 'original',
    },
    reframe: {
      aspectRatio: '9:16',
      layoutMode: 'auto-track',
      focalX: 50,
      focalY: 45,
      zoom: 1,
      splitBottomFocalX: 50,
      framingSummary: 'In-game mafia combat battle with protagonist fighting thugs',
    },
    bRoll: [],
    audio: {
      originalVolume: 1,
      enhanceAudio: true,
      removeSilences: false,
      voiceOverUrl: '/renders/fake-vo.wav',
      voiceOverText: 'Fake AI narration',
      voiceOverVoice: 'Kore',
      voiceOverVolume: 1,
      duckOriginalUnderVo: true,
    },
    color: { preset: 'crisp-broadcast', exposure: 0, contrast: 5, saturation: 4 },
    brand: {
      brandTemplateId: null,
      watermarkText: '',
      watermarkPosition: 'none',
      introTitleCard: true,
    },
    renderedVideoUrl: '/renders/reel-test.mp4',
    lastRenderedAt: new Date().toISOString(),
    editPlan: {
      version: 1,
      generatedBy: 'gemini-senior-editor',
      generatedAt: new Date().toISOString(),
      directorSummary: 'Test edit',
      narrativeArc: 'Action peak',
      endingCta: '',
      intelligentCuttingEnabled: false,
      cutSegments: [],
      savedSecondsByCutting: 0,
      preservedDramaticPauses: 0,
      dynamicZoomEnabled: true,
      zoomKeyframes: [],
      captionDirectives: { emphasisWords: [], safePositionY: 74, maxWordsPerLine: 4 },
      bRollCues: [],
      audioDesign: {
        musicMood: 'cinematic-pulse',
        musicVolume: 0.16,
        duckMusicUnderSpeech: true,
        humRemoval: false,
        denoise: false,
        sfxEnabled: true,
        sfxCues: [{ offsetSec: 2, type: 'impact', reason: 'hit' }],
      },
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

test('parseCampaignInstructionsLocally dynamically extracts exact caption, platform tags, #Ad, logo, on-screen categories, and audio rules', () => {
  const brief = parseCampaignInstructionsLocally(SAMPLE_CAMPAIGN_BRIEF);
  assert.equal(
    brief.exactCaptionRequired,
    'Pre-order or Wishlist STRANGER THAN HEAVEN now for XBOX Series/Game Pass/Cloud/PC, PlayStation 5, or Steam and play on January 15th. @sth_game\n#Ad'
  );
  assert.equal(brief.disclosureOnOwnLine, true);
  assert.deepEqual(brief.requiredDisclosures, ['#Ad']);
  assert.equal(brief.requiredTagsByPlatform.length, 2);
  assert.deepEqual(brief.requiredTagsByPlatform[0].handles, ['@sth_game']);
  assert.deepEqual(brief.requiredTagsByPlatform[1].handles, ['@SEGA_West']);
  assert.equal(brief.logoWatermarkRequired, true);
  assert.equal(brief.logoUrlFromBrief, 'https://f.io/Z5bPWh4z');
  assert.equal(brief.onScreenTextRequired, true);
  assert.equal(brief.onScreenTextCategories.length, 2);
  assert.equal(brief.forbidBackgroundMusic, true);
  assert.equal(brief.originalAudioOnly, true);
  assert.equal(brief.forbidAiVoiceover, true);
});

test('enforceClipCampaignCompliance enforces verbatim caption, platform variants, strips AI voiceover & music, attaches logo & picks matching on-screen text', () => {
  const brief = parseCampaignInstructionsLocally(SAMPLE_CAMPAIGN_BRIEF);
  const clip = makeMockClip();
  const { patch, autoFixedKeys } = enforceClipCampaignCompliance({
    clip,
    brief,
    projectWatermarkLogoUrl: '/assets/aistudio/STH_logo_f90185d9.png',
    projectWatermarkPosition: 'bottom-center',
    clipIndex: 0,
  });

  const enforced: Clip = { ...clip, ...patch };
  assert.equal(enforced.socialCaption, brief.exactCaptionRequired);
  assert.equal(enforced.audio.voiceOverUrl, null);
  assert.equal(enforced.editPlan?.audioDesign.musicMood, 'none');
  assert.equal(enforced.brand.watermarkLogoUrl, '/assets/aistudio/STH_logo_f90185d9.png');
  assert.equal(enforced.brand.watermarkPosition, 'bottom-center');
  assert.equal(enforced.onScreenTextCategory, 'COMBAT');
  assert.match(enforced.onScreenText || '', /brutal|mafia/i);
  assert.equal(enforced.seoPack?.platformCaptions?.length, 2);
  assert.ok(enforced.seoPack?.platformCaptions?.[1].caption.includes('@SEGA_West'));
  assert.ok(enforced.seoPack?.platformCaptions?.[1].caption.endsWith('\n#Ad'));

  const audit = auditClipCampaignCompliance({
    clip: enforced,
    brief,
    watermarkVerifiedInRender: true,
    hasOriginalAudioInMp4: true,
    autoFixedKeys,
  });
  assert.equal(audit.passed, true);
  assert.equal(audit.score, 100);
  assert.equal(audit.passedCount, audit.totalCount);
});

test('auditClipCampaignCompliance catches missing watermark and altered caption accurately for arbitrary campaigns', () => {
  const customBrief = parseCampaignInstructionsLocally(`TAGGING REQUIREMENT
TikTok: tag @brand_alpha
CAPTION GUIDELINES
Copy this caption exactly. Do not change any words.
Try Brand Alpha today and level up. @brand_alpha
#Sponsored
Keep the #Sponsored on its own line.
LOGO WATERMARK
Add the Brand Alpha logo to every video.`);

  const clip = makeMockClip();
  const audit = auditClipCampaignCompliance({
    clip,
    brief: customBrief,
    watermarkVerifiedInRender: false,
    hasOriginalAudioInMp4: true,
  });
  assert.equal(audit.passed, false);
  assert.ok(audit.checks.some((c) => c.id === 'exact-caption' && !c.passed));
  assert.ok(audit.checks.some((c) => c.id === 'logo-watermark' && !c.passed));
  const variants = buildPlatformCaptionVariants(customBrief, customBrief.exactCaptionRequired || '');
  assert.equal(variants[0].caption.endsWith('\n#Sponsored'), true);
});

test('enforceClipCampaignCompliance defaults to sleek 0.18 YouTube watermark scale and prioritizes required handles & #Ad first in tags/hashtags', () => {
  const brief = parseCampaignInstructionsLocally(SAMPLE_CAMPAIGN_BRIEF);
  const clip = makeMockClip();
  clip.brand.watermarkScale = 0.34; // legacy oversized default
  clip.seoPack = {
    viralGrade: 'A+',
    viralVerdict: 'Strong',
    seoTitle: clip.title,
    seoDescription: 'Old wrong description',
    seoTags: Array.from({ length: 15 }, (_, i) => `generic-tag-${i}`),
    hashtags: Array.from({ length: 10 }, (_, i) => `#generic${i}`),
  };

  const { patch } = enforceClipCampaignCompliance({
    clip,
    brief,
    projectWatermarkLogoUrl: '/assets/aistudio/STH_logo_f90185d9.png',
    projectWatermarkPosition: 'bottom-right',
  });

  assert.equal(patch.brand?.watermarkScale, 0.18);
  assert.equal(patch.seoPack?.seoTags?.[0], '@sth_game');
  assert.equal(patch.seoPack?.seoTags?.[1], '@SEGA_West');
  assert.equal(patch.seoPack?.hashtags?.[0], '#Ad');
  assert.equal(patch.seoPack?.seoDescription, brief.exactCaptionRequired);
});

test('watermark position strictly preserves bottom-right when brief mentions generic bottom placement', () => {
  const briefWithBottomHint = parseCampaignInstructionsLocally(`LOGO WATERMARK (REQUIRED)
Add our brand logo to the bottom of every video.`);
  assert.equal(briefWithBottomHint.preferredWatermarkPosition, 'bottom-right');

  const clip = makeMockClip();
  clip.brand.watermarkPosition = 'bottom-right';
  const { patch } = enforceClipCampaignCompliance({
    clip,
    brief: briefWithBottomHint,
    projectWatermarkLogoUrl: '/assets/aistudio/STH_logo_f90185d9.png',
    projectWatermarkPosition: 'bottom-right',
  });
  assert.equal(patch.brand?.watermarkPosition, 'bottom-right');
});

