import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyRepetitionPenalties,
  assembleEditDecisionList,
  buildDynamicZoomKeyframes,
  buildFfmpegZoomExpression,
  buildIntelligentCutSegments,
  clipsOverlapOrRepeat,
  computeClipStrengthScore,
  deduplicateAndRankClipCandidates,
  evaluateZoomAtTime,
  generateStyledAssSubtitles,
  matchContextualBRoll,
  snapBoundariesToWordTimings,
} from './editorialEngine.ts';
import type { BRollLibraryAsset, TranscriptSegment } from './types.ts';

const SAMPLE_TRANSCRIPT: TranscriptSegment[] = [
  {
    id: 's1',
    start: 10.0,
    end: 14.5,
    speaker: 'Host',
    text: 'Umm most people lose money because they ignore risk management.',
    words: [
      { word: 'Umm', start: 10.0, end: 10.4 },
      { word: 'most', start: 10.45, end: 10.8 },
      { word: 'people', start: 10.85, end: 11.2 },
      { word: 'lose', start: 11.25, end: 11.6 },
      { word: 'money', start: 11.65, end: 12.0 },
      { word: 'because', start: 12.05, end: 12.5 },
      { word: 'they', start: 12.55, end: 12.8 },
      { word: 'ignore', start: 12.85, end: 13.3 },
      { word: 'risk', start: 13.35, end: 13.8 },
      { word: 'management.', start: 13.85, end: 14.5 },
    ],
  },
  // 0.8s dramatic pause between 14.5 and 15.3 (should be preserved!)
  {
    id: 's2',
    start: 15.3,
    end: 18.8,
    speaker: 'Host',
    text: 'Here is the exact framework that protects your capital?',
    words: [
      { word: 'Here', start: 15.3, end: 15.6 },
      { word: 'is', start: 15.65, end: 15.85 },
      { word: 'the', start: 15.9, end: 16.1 },
      { word: 'exact', start: 16.15, end: 16.6 },
      { word: 'framework', start: 16.65, end: 17.2 },
      { word: 'that', start: 17.25, end: 17.5 },
      { word: 'protects', start: 17.55, end: 18.1 },
      { word: 'your', start: 18.15, end: 18.4 },
      { word: 'capital?', start: 18.45, end: 18.8 },
    ],
  },
  // 2.4s excessively long dead-air pause between 18.8 and 21.2 (should be shortened!)
  {
    id: 's3',
    start: 21.2,
    end: 25.5,
    speaker: 'Host',
    text: 'Never risk more than two percent on any single trade.',
    words: [
      { word: 'Never', start: 21.2, end: 21.6 },
      { word: 'risk', start: 21.65, end: 22.0 },
      { word: 'more', start: 22.05, end: 22.4 },
      { word: 'than', start: 22.45, end: 22.7 },
      { word: 'two', start: 22.75, end: 23.1 },
      { word: 'percent', start: 23.15, end: 23.7 },
      { word: 'on', start: 23.75, end: 23.95 },
      { word: 'any', start: 24.0, end: 24.3 },
      { word: 'single', start: 24.35, end: 24.8 },
      { word: 'trade.', start: 24.85, end: 25.5 },
    ],
  },
];

const SAMPLE_BROLL: BRollLibraryAsset[] = [
  {
    id: 'br-fin',
    label: 'Risk Management Chart',
    category: 'Finance',
    assetUrl: '/uploads/chart.jpg',
    tags: ['money', 'finance', 'risk', 'management', 'trade', 'capital'],
    license: 'User Uploaded Media',
    source: 'user',
  },
  {
    id: 'br-cook',
    label: 'Pasta Kitchen',
    category: 'Cooking',
    assetUrl: '/uploads/pasta.jpg',
    tags: ['cooking', 'recipe', 'pasta', 'kitchen'],
    license: 'Royalty-Free Stock',
    source: 'stock',
  },
];

test('computeClipStrengthScore enforces exact 100-point rubric and applies repetition penalty', () => {
  const perfect = computeClipStrengthScore({
    hookStrength: 20,
    contextClarity: 15,
    valuePayoff: 20,
    curiosityEmotion: 10,
    visualInterest: 10,
    speechPacing: 10,
    audienceRelevance: 10,
    platformSuitability: 5,
  });
  assert.equal(perfect.rawTotal, 100);
  assert.equal(perfect.total, 100);

  // Clamping out-of-range inputs and applying penalty
  const penalized = computeClipStrengthScore(
    {
      hookStrength: 25, // clamps to 20
      contextClarity: 12,
      valuePayoff: 16,
      curiosityEmotion: 8,
      visualInterest: 7,
      speechPacing: 8,
      audienceRelevance: 9,
      platformSuitability: 5,
    },
    14,
    'overlaps 75% with top clip'
  );
  assert.equal(penalized.hookStrength, 20);
  assert.equal(penalized.rawTotal, 85);
  assert.equal(penalized.total, 71);
  assert.match(penalized.explanation, /-14pt repetition penalty/);
});

test('applyRepetitionPenalties penalizes overlapping/duplicate clips while preserving top clip', () => {
  const topScore = computeClipStrengthScore({
    hookStrength: 19,
    contextClarity: 14,
    valuePayoff: 18,
    curiosityEmotion: 9,
    visualInterest: 8,
    speechPacing: 9,
    audienceRelevance: 9,
    platformSuitability: 5,
  });
  const dupScore = computeClipStrengthScore({
    hookStrength: 16,
    contextClarity: 12,
    valuePayoff: 15,
    curiosityEmotion: 7,
    visualInterest: 7,
    speechPacing: 8,
    audienceRelevance: 8,
    platformSuitability: 4,
  });

  const result = applyRepetitionPenalties([
    {
      title: 'Risk Management Secret',
      transcriptText: 'Most people lose money because they ignore risk management',
      startTime: 10,
      endTime: 25,
      strengthScore: topScore,
    },
    {
      title: 'Risk Management Secret Copy',
      transcriptText: 'Most people lose money because they ignore risk management framework',
      startTime: 11,
      endTime: 26,
      strengthScore: dupScore,
    },
  ]);

  assert.equal(result[0].strengthScore.repetitionPenalty, 0);
  assert.ok(result[1].strengthScore.repetitionPenalty >= 15);
  assert.ok(result[1].strengthScore.total < result[1].strengthScore.rawTotal);
});

test('snapBoundariesToWordTimings snaps approximate LLM times to natural word/sentence boundaries', () => {
  const snapped = snapBoundariesToWordTimings(SAMPLE_TRANSCRIPT, 10.6, 24.9, 12, 20, 120);
  assert.ok(snapped.startTime <= 10.1, `Expected start near sentence start 10.0, got ${snapped.startTime}`);
  assert.ok(snapped.endTime >= 25.4, `Expected end near sentence end 25.5, got ${snapped.endTime}`);
});

test('buildIntelligentCutSegments removes fillers & long dead air while preserving dramatic pauses', () => {
  const result = buildIntelligentCutSegments(SAMPLE_TRANSCRIPT, 9.5, 26.0);
  assert.equal(result.fillerCount, 1); // "Umm"
  assert.ok(result.preservedDramaticPauses >= 1, 'Expected 0.8s dramatic pause to be preserved');
  const trimmedDeadAir = result.segments.some((s) => !s.keep && s.reason === 'shorten-pause');
  const trimmedFiller = result.segments.some((s) => !s.keep && s.reason === 'trim-filler');
  assert.ok(trimmedDeadAir, 'Expected 2.4s dead air to be shortened');
  assert.ok(trimmedFiller, 'Expected isolated "Umm" filler to be trimmed');
  assert.ok(result.savedSeconds > 1.5);
});

test('buildDynamicZoomKeyframes + evaluateZoomAtTime + buildFfmpegZoomExpression produce smooth restrained zoom', () => {
  const kfs = buildDynamicZoomKeyframes({
    clipDuration: 18,
    focalX: 50,
    focalY: 44,
    transcriptSegments: SAMPLE_TRANSCRIPT,
    clipStart: 10,
  });
  assert.ok(kfs.length >= 3);
  assert.ok(kfs.every((k) => k.scale >= 1.0 && k.scale <= 1.18));

  const zStart = evaluateZoomAtTime(kfs, 0.5, 1.0);
  const zPeak = evaluateZoomAtTime(kfs, 11.5, 1.0);
  const zEnd = evaluateZoomAtTime(kfs, 17.5, 1.0);
  assert.equal(zStart, 1.0);
  assert.ok(zPeak > 1.1 && zPeak <= 1.18, `Expected smooth peak zoom, got ${zPeak}`);
  assert.equal(zEnd, 1.0);

  const expr = buildFfmpegZoomExpression(kfs);
  assert.ok(expr.includes('if(lt(t,'));
});

test('matchContextualBRoll matches relevant user finance asset and rejects unrelated cooking footage', () => {
  const matches = matchContextualBRoll({
    transcriptSegments: SAMPLE_TRANSCRIPT,
    clipStart: 10,
    clipEnd: 25.5,
    library: SAMPLE_BROLL,
  });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].assetId, 'br-fin');
  assert.equal(matches[0].license, 'User Uploaded Media');
  assert.ok(matches[0].relevanceScore >= 0.45);
});

test('generateStyledAssSubtitles highlights emphasis words and formats valid ASS events', () => {
  const ass = generateStyledAssSubtitles({
    segments: SAMPLE_TRANSCRIPT,
    clipStart: 10,
    clipEnd: 25.5,
    captionStyle: {
      enabled: true,
      preset: 'hormozi',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 72,
      wordsPerLine: 4,
      showEmojis: false,
    },
    emphasisWords: ['risk', 'money'],
    videoWidth: 720,
    videoHeight: 1280,
  });
  assert.ok(ass.includes('[V4+ Styles]'));
  assert.ok(ass.includes('Dialogue: 1,'));
  assert.ok(ass.includes('&H0015CCFA'), 'Expected yellow highlight ASS BGR color for emphasis words');
});

test('generateStyledAssSubtitles uses Noto Sans Devanagari, preserves Hindi matras, and prevents overlapping lines', () => {
  const overlappingHindi: TranscriptSegment[] = [
    {
      id: 'h1',
      start: 10,
      end: 15,
      speaker: 'Host',
      text: 'अबाउट मनी मैनेजमेंट अलग है तिजोरी में पैसा',
      words: [],
    },
    {
      id: 'h2',
      start: 13.5, // overlaps h1 by 1.5s like YouTube auto-captions
      end: 18,
      speaker: 'Host',
      text: 'जेब में पैसा रख सकते हो रियल लाइफ',
      words: [],
    },
  ];
  const ass = generateStyledAssSubtitles({
    segments: overlappingHindi,
    clipStart: 10,
    clipEnd: 18,
    captionStyle: {
      enabled: true,
      preset: 'hormozi',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: false,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 72,
      wordsPerLine: 4,
      showEmojis: false,
    },
    emphasisWords: ['मनी मैनेजमेंट', 'तिजोरी'],
    videoWidth: 720,
    videoHeight: 1280,
  });
  assert.ok(ass.includes('Style: ProReel,Noto Sans Devanagari,'), 'Expected Noto Sans Devanagari font');
  assert.ok(ass.includes('{\\c&H0015CCFA\\b1}तिजोरी{\\c&H00FFFFFF}'), 'Expected Devanagari matra preserved & highlighted');
  assert.ok(ass.includes('{\\c&H0015CCFA\\b1}मनी{\\c&H00FFFFFF}'), 'Expected multi-word emphasis split & highlighted');

  const dialogues = ass
    .split('\n')
    .filter((l) => l.startsWith('Dialogue:'))
    .map((l) => {
      const parts = l.split(',');
      const toSec = (t: string) => {
        const [h, m, s] = t.split(':');
        return Number(h) * 3600 + Number(m) * 60 + Number(s);
      };
      return { start: toSec(parts[1]), end: toSec(parts[2]) };
    });
  assert.ok(dialogues.length >= 3);
  for (let i = 1; i < dialogues.length; i++) {
    assert.ok(
      dialogues[i - 1].end <= dialogues[i].start + 0.01,
      `Found overlapping ASS dialogue: prev end ${dialogues[i - 1].end} > next start ${dialogues[i].start}`
    );
  }
});

test('generateStyledAssSubtitles renders bilingual English + Hindi dual-track and stylish presets', () => {
  const hindiSegs: TranscriptSegment[] = [
    {
      id: 'b1',
      start: 10,
      end: 15,
      speaker: 'Host',
      text: 'अबाउट मनी मैनेजमेंट अलग है तिजोरी में पैसा',
      words: [],
    },
  ];
  const translated = [
    {
      id: 'b1',
      start: 10,
      end: 15,
      englishText: 'Their money management system uses a home safe',
      originalText: 'अबाउट मनी मैनेजमेंट अलग है तिजोरी में पैसा',
    },
  ];
  const bilingualAss = generateStyledAssSubtitles({
    segments: hindiSegs,
    clipStart: 10,
    clipEnd: 15,
    captionStyle: {
      enabled: true,
      preset: 'neon-pop',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#38BDF8',
      textColor: '#FFFFFF',
      positionY: 72,
      wordsPerLine: 4,
      showEmojis: false,
      languageMode: 'bilingual',
    },
    emphasisWords: ['money', 'safe'],
    videoWidth: 1080,
    videoHeight: 1920,
    translatedSegments: translated,
    hookTitle: 'GTA 6 MONEY SECRET',
  });
  assert.ok(bilingualAss.includes('Style: ProReel,Noto Sans,'), 'Primary bilingual track should use Noto Sans for English');
  assert.ok(bilingualAss.includes('Style: ProReelSub,Noto Sans Devanagari,'), 'Secondary track should use Noto Sans Devanagari for Hindi');
  assert.ok(bilingualAss.includes(',ProReel,,0,0,0,,'), 'Expected primary English dialogue line');
  assert.ok(bilingualAss.includes(',ProReelSub,,0,0,0,,'), 'Expected secondary Hindi dialogue line');
  assert.ok(bilingualAss.includes(',HookHeadline,,0,0,0,,'), 'Expected animated smart hook headline event');
  assert.ok(bilingualAss.includes('\\blur2.2'), 'Expected neon-pop glow animation tag');
});

test('assembleEditDecisionList creates a complete machine-readable EDL', () => {
  const edl = assembleEditDecisionList({
    transcript: SAMPLE_TRANSCRIPT,
    clipStart: 10,
    clipEnd: 25.5,
    focalX: 50,
    focalY: 45,
    category: 'educational-insight',
    hookLine: 'Most people lose money because they ignore risk management.',
    generatedBy: 'local-editorial-engine',
    bRollLibrary: SAMPLE_BROLL,
  });
  assert.equal(edl.version, 1);
  assert.ok(edl.zoomKeyframes.length >= 3);
  assert.ok(edl.bRollCues.length === 1);
  assert.equal(edl.audioDesign.musicMood, 'none');
  assert.equal(edl.audioDesign.musicVolume, 0);
  assert.equal(edl.audioDesign.humRemoval, false);
  assert.equal(edl.audioDesign.denoise, false);
  assert.equal(edl.audioDesign.sfxEnabled, false);
});

test('clipsOverlapOrRepeat rejects time-overlapping and lexically repeated clips', () => {
  assert.equal(
    clipsOverlapOrRepeat(
      { startTime: 100, endTime: 125, title: 'Clip A' },
      { startTime: 112, endTime: 136, title: 'Clip B' }
    ),
    true,
    '13s overlap should be rejected'
  );
  assert.equal(
    clipsOverlapOrRepeat(
      { startTime: 100, endTime: 120, title: 'Funny boss fight glitch', transcriptText: 'Wait how did the boss teleport through the wall' },
      { startTime: 240, endTime: 260, title: 'Funny boss fight glitch', transcriptText: 'Wait how did the boss teleport through the wall' }
    ),
    true,
    'Lexical near-duplicate should be rejected even at distant timestamps'
  );
  assert.equal(
    clipsOverlapOrRepeat(
      { startTime: 100, endTime: 120, title: 'Opening reveal', transcriptText: 'First we unlock the secret vault door' },
      { startTime: 130, endTime: 152, title: 'Ending escape', transcriptText: 'Then we jump out the helicopter over the ocean' }
    ),
    false,
    'Distinct non-overlapping clips should be allowed'
  );
});

test('deduplicateAndRankClipCandidates eliminates duplicates, respects existing clips, and sorts strictly by score descending', () => {
  const makeScore = (total: number) =>
    computeClipStrengthScore({
      hookStrength: Math.min(20, Math.round(total * 0.2)),
      contextClarity: Math.min(15, Math.round(total * 0.15)),
      valuePayoff: Math.min(20, Math.round(total * 0.2)),
      curiosityEmotion: Math.min(10, Math.round(total * 0.1)),
      visualInterest: Math.min(10, Math.round(total * 0.1)),
      speechPacing: Math.min(10, Math.round(total * 0.1)),
      audienceRelevance: Math.min(10, Math.round(total * 0.1)),
      platformSuitability: Math.min(5, Math.max(1, total - Math.round(total * 0.95))),
    });

  const existing = [{ startTime: 50, endTime: 72, title: 'Existing clip' }];
  const candidates = [
    { startTime: 55, endTime: 78, title: 'Overlaps existing', transcriptText: 'same moment', strengthScore: makeScore(95) },
    { startTime: 120, endTime: 145, title: 'Mid score unique', transcriptText: 'alpha beta gamma delta', strengthScore: makeScore(78) },
    { startTime: 200, endTime: 224, title: 'Highest score unique', transcriptText: 'epsilon zeta eta theta', strengthScore: makeScore(92) },
    { startTime: 208, endTime: 230, title: 'Overlaps highest', transcriptText: 'iota kappa lambda mu', strengthScore: makeScore(88) },
    { startTime: 310, endTime: 332, title: 'Second highest unique', transcriptText: 'nu xi omicron pi', strengthScore: makeScore(85) },
  ];

  const ranked = deduplicateAndRankClipCandidates({
    candidates,
    existingClips: existing,
    maxClips: 5,
  });
  assert.equal(ranked.length, 3, 'Should drop clip overlapping existing AND clip overlapping highest');
  assert.deepEqual(
    ranked.map((c) => c.title),
    ['Highest score unique', 'Second highest unique', 'Mid score unique']
  );
  for (let i = 1; i < ranked.length; i++) {
    assert.ok(
      ranked[i - 1].strengthScore.total >= ranked[i].strengthScore.total,
      'Must be strictly sorted by strengthScore.total descending'
    );
  }
});

test('clipsOverlapOrRepeat rejects back-to-back half-half scene splits (< 8s gap)', () => {
  assert.equal(
    clipsOverlapOrRepeat(
      { startTime: 100, endTime: 120, title: 'Scene Part 1', transcriptText: 'We found the secret boss door' },
      { startTime: 121.5, endTime: 142, title: 'Scene Part 2', transcriptText: 'And then the boss exploded instantly' }
    ),
    true,
    'Clips only 1.5s apart split one continuous scene half-half and must be rejected'
  );
  assert.equal(
    clipsOverlapOrRepeat(
      { startTime: 100, endTime: 120, title: 'Scene A', transcriptText: 'Opening discovery' },
      { startTime: 132, endTime: 152, title: 'Scene B', transcriptText: 'Completely separate climax' }
    ),
    false,
    'Clips 12s apart are distinct complete scenes and must be allowed'
  );
});

test('snapBoundariesToWordTimings finishes complete closing sentence instead of chopping mid-thought', () => {
  const continuousYtCaptions: TranscriptSegment[] = [
    {
      id: 'yt1',
      start: 50.0,
      end: 54.0,
      speaker: 'Host',
      text: 'Watch what happens when I open this rare egg',
      words: [],
    },
    {
      id: 'yt2',
      start: 54.05,
      end: 63.0,
      speaker: 'Host',
      text: 'because nobody expected the giant golden dragon to pop out',
      words: [],
    },
    {
      id: 'yt3',
      start: 63.05,
      end: 67.2,
      speaker: 'Host',
      text: 'and immediately give us ten million coins!',
      words: [],
    },
  ];
  // Even when maxDur is 15s (50 -> 65), snapper should extend to 67.2s+ to finish the exclamation sentence!
  const snapped = snapBoundariesToWordTimings(continuousYtCaptions, 50.5, 65.0, 10, 15, 300);
  assert.ok(snapped.startTime <= 50.1, `Expected clean hook start near 50.0, got ${snapped.startTime}`);
  assert.ok(snapped.endTime >= 67.2, `Expected full closing sentence end >= 67.2, got ${snapped.endTime}`);
});

test('generateStyledAssSubtitles renders single subtitle track only when languageMode is english', () => {
  const hindiSegs: TranscriptSegment[] = [
    {
      id: 's-en-1',
      start: 10,
      end: 15,
      speaker: 'Host',
      text: 'अबाउट मनी मैनेजमेंट अलग है',
      words: [],
    },
  ];
  const ass = generateStyledAssSubtitles({
    segments: hindiSegs,
    clipStart: 10,
    clipEnd: 15,
    captionStyle: {
      enabled: true,
      preset: 'hormozi',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 72,
      wordsPerLine: 4,
      showEmojis: false,
      languageMode: 'english',
    },
    videoWidth: 1080,
    videoHeight: 1920,
  });
  assert.ok(ass.includes(',ProReel,,0,0,0,,'), 'Expected primary single subtitle track');
  assert.ok(!ass.includes(',ProReelSub,,0,0,0,,'), 'Single-subtitle mode must NOT emit stacked secondary ProReelSub track');
});

test('deduplicateAndRankClipCandidates spreads clips across all 4 acts on a 2.5-hour stream', () => {
  const makeScore = (total: number) =>
    computeClipStrengthScore({
      hookStrength: Math.min(20, Math.round(total * 0.2)),
      contextClarity: Math.min(15, Math.round(total * 0.15)),
      valuePayoff: Math.min(20, Math.round(total * 0.2)),
      curiosityEmotion: Math.min(10, Math.round(total * 0.1)),
      visualInterest: Math.min(10, Math.round(total * 0.1)),
      speechPacing: Math.min(10, Math.round(total * 0.1)),
      audienceRelevance: Math.min(10, Math.round(total * 0.1)),
      platformSuitability: Math.min(5, Math.max(1, total - Math.round(total * 0.95))),
    });

  const totalDurationSec = 9000; // 2.5 hours
  // Act 1 has 4 very high-scoring candidates (96, 95, 94, 93), Acts 2/3/4 have strong 85-89 candidates
  const candidates = [
    { startTime: 120, endTime: 155, title: 'Act1 A', transcriptText: 'alpha one two three', strengthScore: makeScore(96) },
    { startTime: 400, endTime: 435, title: 'Act1 B', transcriptText: 'beta four five six', strengthScore: makeScore(95) },
    { startTime: 900, endTime: 935, title: 'Act1 C', transcriptText: 'gamma seven eight nine', strengthScore: makeScore(94) },
    { startTime: 1500, endTime: 1535, title: 'Act1 D', transcriptText: 'delta ten eleven twelve', strengthScore: makeScore(93) },
    { startTime: 3200, endTime: 3235, title: 'Act2 Peak', transcriptText: 'epsilon thirteen fourteen', strengthScore: makeScore(89) },
    { startTime: 5600, endTime: 5635, title: 'Act3 Peak', transcriptText: 'zeta fifteen sixteen', strengthScore: makeScore(88) },
    { startTime: 8100, endTime: 8135, title: 'Act4 Finale', transcriptText: 'eta seventeen eighteen', strengthScore: makeScore(87) },
  ];

  const ranked = deduplicateAndRankClipCandidates({
    candidates,
    maxClips: 4,
    totalDurationSec,
  });

  assert.equal(ranked.length, 4);
  const actsCovered = new Set(ranked.map((c) => Math.min(3, Math.floor((c.startTime / totalDurationSec) * 4))));
  assert.equal(actsCovered.size, 4, `Expected all 4 chronological acts covered across 2.5h stream, got acts ${[...actsCovered].join(',')}`);
});

test('generateStyledAssSubtitles places HookBanner below the top facecam seam in facecam-gameplay layout', () => {
  const assFacecam = generateStyledAssSubtitles({
    segments: SAMPLE_TRANSCRIPT,
    clipStart: 10,
    clipEnd: 20,
    captionStyle: {
      enabled: true,
      preset: 'hormozi',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 72,
      wordsPerLine: 4,
      showEmojis: false,
    },
    videoWidth: 1080,
    videoHeight: 1920,
    hookTitle: 'INSANE CLUTCH WIN 🔥',
    layoutMode: 'facecam-gameplay',
  });

  const hookStyleLine = assFacecam.split('\n').find((l) => l.startsWith('Style: HookHeadline,'))!;
  assert.ok(hookStyleLine, 'Expected HookHeadline ASS style');
  const cols = hookStyleLine.split(',');
  const marginV = Number(cols[21]);
  // In 1920h facecam-gameplay (38% top = 730px), HookHeadline MarginV must sit below 730px so it never blocks creator face!
  assert.ok(marginV >= 740, `Expected HookHeadline marginV >= 740 below facecam seam, got ${marginV}`);
  // Must strip emoji glyph so Linux libass never renders tofu boxes
  assert.ok(!assFacecam.includes('🔥'), 'Hook layer should strip emoji glyphs cleanly');
});

test('buildIntelligentCutSegments trims leading/trailing silence and tightens 1.1s dead air pauses', () => {
  const leadTailTranscript: TranscriptSegment[] = [
    {
      id: 'lt1',
      start: 11.4, // 1.4s leading silence from clipStart=10
      end: 15.0,
      speaker: 'Host',
      text: 'Watch what happens right now.',
      words: [
        { word: 'Watch', start: 11.4, end: 11.8 },
        { word: 'what', start: 11.85, end: 12.1 },
        { word: 'happens', start: 12.15, end: 12.7 },
        { word: 'right', start: 12.75, end: 13.1 },
        { word: 'now.', start: 13.15, end: 13.6 },
      ],
    },
    {
      id: 'lt2',
      start: 14.8, // 1.2s dead air > 0.95s threshold
      end: 18.0,
      speaker: 'Host',
      text: 'That secret changed everything.',
      words: [
        { word: 'That', start: 14.8, end: 15.1 },
        { word: 'secret', start: 15.15, end: 15.6 },
        { word: 'changed', start: 15.65, end: 16.2 },
        { word: 'everything.', start: 16.25, end: 16.9 },
      ],
    },
  ];
  const cutRes = buildIntelligentCutSegments(leadTailTranscript, 10.0, 20.0);
  const firstSeg = cutRes.segments[0];
  const lastSeg = cutRes.segments[cutRes.segments.length - 1];
  assert.equal(firstSeg.keep, false, 'Expected >0.65s leading silence to be trimmed');
  assert.equal(lastSeg.keep, false, 'Expected >0.65s trailing silence to be trimmed');
  assert.ok(cutRes.segments.some((s) => !s.keep && s.note?.includes('Tightened')), 'Expected 1.2s dead air to be tightened');
  assert.ok(cutRes.savedSeconds >= 2.5);
});

test('buildDynamicZoomKeyframes produces 3-4s pattern interrupts and pulls back to 1.00x at ending for seamless looping', () => {
  const kfs = buildDynamicZoomKeyframes({
    clipDuration: 34,
    focalX: 50,
    focalY: 44,
    transcriptSegments: SAMPLE_TRANSCRIPT,
    clipStart: 10,
  });
  assert.ok(kfs.length >= 8 && kfs.length <= 10, `Expected 8..10 interrupts on 34s clip, got ${kfs.length}`);
  assert.equal(kfs[0].scale, 1.0);
  assert.equal(kfs[kfs.length - 1].scale, 1.0, 'Final beat must pull back to 1.00x for seamless replay loop');
});




