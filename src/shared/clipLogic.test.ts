import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWordTimings,
  chunkTranscriptForParallelAnalysis,
  clampReframeCoordinates,
  computeCompositeViralityScore,
  formatSrtTimestamp,
  formatTimecode,
  generateSrt,
  generateVtt,
  getActiveWordAtTime,
  parseVideoUrl,
  splitClipAtTime,
} from './clipLogic.ts';
import type { Clip, TranscriptSegment } from './types.ts';

test('parseVideoUrl accepts valid YouTube and Vimeo links and extracts ID', () => {
  const yt = parseVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s');
  assert.equal(yt.valid, true);
  assert.equal(yt.platform, 'youtube');
  assert.equal(yt.youtubeId, 'dQw4w9WgXcQ');

  const shortYt = parseVideoUrl('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(shortYt.valid, true);
  assert.equal(shortYt.youtubeId, 'dQw4w9WgXcQ');

  const vimeo = parseVideoUrl('https://vimeo.com/123456789');
  assert.equal(vimeo.valid, true);
  assert.equal(vimeo.platform, 'vimeo');
});

test('parseVideoUrl blocks SSRF private/loopback URLs and invalid schemes', () => {
  assert.equal(parseVideoUrl('http://127.0.0.1:8080/video.mp4').valid, false);
  assert.equal(parseVideoUrl('http://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(parseVideoUrl('http://localhost:3000/test').valid, false);
  assert.equal(parseVideoUrl('javascript:alert(1)').valid, false);
  assert.equal(parseVideoUrl('https://evil-unknown-host.example/foo').valid, false);
});

test('formatTimecode and formatSrtTimestamp format accurately', () => {
  assert.equal(formatTimecode(65), '01:05');
  assert.equal(formatTimecode(3661.4, true), '01:01:01.4');
  assert.equal(formatSrtTimestamp(65.5), '00:01:05,500');
});

test('chunkTranscriptForParallelAnalysis splits long streams with overlap', () => {
  const segments: TranscriptSegment[] = [];
  for (let i = 0; i < 60; i++) {
    const start = i * 20;
    const end = start + 18;
    segments.push({
      id: `seg-${i}`,
      start,
      end,
      speaker: i % 2 === 0 ? 'Host' : 'Guest',
      text: `Statement number ${i} discussing product engineering and scale.`,
      words: buildWordTimings(`Statement number ${i} discussing product engineering and scale.`, start, end),
    });
  }
  const chunks = chunkTranscriptForParallelAnalysis(segments, 300, 30);
  assert.ok(chunks.length >= 4);
  assert.equal(chunks[0].startSec, 0);
  assert.ok(chunks[1].startSec < chunks[0].endSec, 'Chunks should overlap for clean clip boundaries');
});

test('generateSrt and generateVtt produce re-timed subtitles for clip range', () => {
  const segs: TranscriptSegment[] = [
    {
      id: 's1',
      start: 10,
      end: 14,
      speaker: 'Maya',
      text: 'This is the viral hook line right here',
      words: buildWordTimings('This is the viral hook line right here', 10, 14),
    },
  ];
  const srt = generateSrt(segs, 10, 14, 4);
  assert.ok(srt.includes('00:00:00,000 -->'));
  assert.ok(srt.includes('This is the viral'));
  const vtt = generateVtt(segs, 10, 14, 4);
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.ok(vtt.includes('00:00:00.000 -->'));
});

test('getActiveWordAtTime highlights exact spoken word inside line window', () => {
  const segs: TranscriptSegment[] = [
    {
      id: 's1',
      start: 0,
      end: 4,
      speaker: 'Host',
      text: 'One two three four five six',
      words: buildWordTimings('One two three four five six', 0, 4),
    },
  ];
  const win = getActiveWordAtTime(segs, 0.8, 3);
  assert.ok(win);
  assert.equal(win.words.length, 3);
  assert.equal(win.words[win.activeWordIndex].word, 'two');
});

test('computeCompositeViralityScore weights hook and engagement within 1..99', () => {
  const score = computeCompositeViralityScore({
    hook: 98,
    flow: 90,
    engagement: 95,
    trend: 88,
  });
  assert.equal(score, 94);
  assert.equal(computeCompositeViralityScore({ hook: 150, flow: 150, engagement: 150, trend: 150 }), 99);
});

test('splitClipAtTime creates two valid clips and re-times B-roll', () => {
  const clip: Clip = {
    id: 'c1',
    projectId: 'p1',
    title: 'Viral Moment',
    hookLine: 'Hook',
    rationale: 'Great',
    socialCaption: 'Caption',
    hashtags: ['#ai'],
    startTime: 10,
    endTime: 40,
    duration: 30,
    viralityScore: 92,
    breakdown: { hook: 95, flow: 90, engagement: 91, trend: 89 },
    transcriptExcerpt: 'Excerpt',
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
    },
    reframe: {
      aspectRatio: '9:16',
      layoutMode: 'auto-track',
      focalX: 50,
      focalY: 50,
      zoom: 1.0,
      splitBottomFocalX: 75,
    },
    bRoll: [
      {
        id: 'b1',
        label: 'City',
        assetUrl: '/src/assets/images/broll_city_dusk.jpg',
        startOffset: 5,
        duration: 15,
        mode: 'full',
        opacity: 1,
      },
    ],
    audio: {
      originalVolume: 1,
      enhanceAudio: true,
      removeSilences: false,
      voiceOverUrl: null,
      voiceOverText: '',
      voiceOverVoice: 'Kore',
      voiceOverVolume: 1,
      duckOriginalUnderVo: true,
    },
    color: { preset: 'neutral', exposure: 0, contrast: 0, saturation: 0 },
    brand: { brandTemplateId: null, watermarkText: '', watermarkPosition: 'none', introTitleCard: false },
    renderedVideoUrl: null,
    lastRenderedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  assert.equal(splitClipAtTime(clip, 11, 'c2'), null, 'Too close to start');
  const result = splitClipAtTime(clip, 25, 'c2');
  assert.ok(result);
  const [left, right] = result;
  assert.equal(left.duration, 15);
  assert.equal(right.duration, 15);
  assert.equal(left.bRoll[0].duration, 10);
  assert.equal(right.bRoll[0].startOffset, 0);
  assert.equal(right.bRoll[0].duration, 5);
});

test('clampReframeCoordinates clamps out-of-range coordinates safely', () => {
  const clamped = clampReframeCoordinates(-10, 120, 4.5);
  assert.deepEqual(clamped, { focalX: 0, focalY: 100, zoom: 2.2 });
});
