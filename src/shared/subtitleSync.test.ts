import test from 'node:test';
import assert from 'node:assert/strict';
import { generateStyledAssSubtitles } from './editorialEngine';
import {
  alignSegmentsToSpeechEnvelope,
  buildWeightedWordTimings,
  estimateGlobalSubtitleOffsetSec,
  estimateSpokenWordWeight,
  extractSpeechEnvelopeFromPcm,
  hasSyntheticUniformWordTimings,
  mapTranslatedTextToWordTimings,
} from './subtitleSync';
import type { TranscriptSegment } from './types';

function synthesizeSpeechPcm(
  durationSec: number,
  speechSpans: Array<[number, number]>,
  sampleRate = 16000
): Float32Array {
  const pcm = new Float32Array(Math.round(durationSec * sampleRate));
  for (const [s, e] of speechSpans) {
    const i0 = Math.max(0, Math.floor(s * sampleRate));
    const i1 = Math.min(pcm.length, Math.ceil(e * sampleRate));
    for (let i = i0; i < i1; i++) {
      // 220Hz voice-like waveform with amplitude 0.25
      pcm[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
    }
  }
  return pcm;
}

test('estimateSpokenWordWeight gives multi-syllable words and punctuated words more time than short articles', () => {
  const shortW = estimateSpokenWordWeight('a');
  const longW = estimateSpokenWordWeight('unbelievable');
  const punctW = estimateSpokenWordWeight('now.');
  const plainW = estimateSpokenWordWeight('now');

  assert.ok(longW > shortW * 2, `Expected 'unbelievable' (${longW}) > 2x 'a' (${shortW})`);
  assert.ok(punctW > plainW, `Expected 'now.' (${punctW}) > 'now' (${plainW})`);
});

test('buildWeightedWordTimings distributes words monotonically by syllable weight', () => {
  const words = buildWeightedWordTimings('I saw an unbelievable transformation.', 10, 13);
  assert.equal(words.length, 5);
  assert.equal(words[0].start, 10);
  assert.equal(words[words.length - 1].end, 13);
  const durI = words[0].end - words[0].start;
  const durUnbelievable = words[3].end - words[3].start;
  assert.ok(durUnbelievable > durI * 1.8, 'Long word should span much longer than short article');
  for (let i = 1; i < words.length; i++) {
    assert.ok(words[i].start >= words[i - 1].end - 0.001, 'Words must remain strictly monotonic');
  }
});

test('extractSpeechEnvelopeFromPcm detects exact speech islands and silence gaps', () => {
  const pcm = synthesizeSpeechPcm(10, [
    [1.2, 2.8],
    [4.5, 6.0],
  ]);
  const env = extractSpeechEnvelopeFromPcm(pcm);
  assert.equal(env.islands.length, 2);
  assert.ok(Math.abs(env.islands[0].start - 1.2) <= 0.03);
  assert.ok(Math.abs(env.islands[0].end - 2.8) <= 0.03);
  assert.ok(Math.abs(env.islands[1].start - 4.5) <= 0.03);
  assert.ok(Math.abs(env.islands[1].end - 6.0) <= 0.03);
});

test('estimateGlobalSubtitleOffsetSec detects and corrects +0.70s subtitle lead (subtitle early, speech later)', () => {
  // Real speech happens at [2.0..3.6] and [5.2..6.8]
  const pcm = synthesizeSpeechPcm(10, [
    [2.0, 3.6],
    [5.2, 6.8],
  ]);
  const env = extractSpeechEnvelopeFromPcm(pcm);

  // Drifted subtitles claim speech happens 0.70s TOO EARLY: [1.3..2.9] and [4.5..6.1]
  const segs: TranscriptSegment[] = [
    {
      id: 's1',
      start: 11.3,
      end: 12.9,
      speaker: 'Speaker',
      text: 'Hello everyone watch this',
      words: buildWeightedWordTimings('Hello everyone watch this', 11.3, 12.9),
    },
    {
      id: 's2',
      start: 14.5,
      end: 16.1,
      speaker: 'Speaker',
      text: 'This is completely wild',
      words: buildWeightedWordTimings('This is completely wild', 14.5, 16.1),
    },
  ];

  const offset = estimateGlobalSubtitleOffsetSec(segs, 10, env);
  assert.ok(
    Math.abs(offset - 0.7) <= 0.08,
    `Expected global shift ~+0.70s, got ${offset}s`
  );
});

test('alignSegmentsToSpeechEnvelope trims dead-air lead/tail and pauses words across mid-sentence silence', () => {
  // Speech burst 1: [1.5..2.3], SILENCE [2.3..3.4], Speech burst 2: [3.4..4.4]
  const pcm = synthesizeSpeechPcm(6, [
    [1.5, 2.3],
    [3.4, 4.4],
  ]);
  const env = extractSpeechEnvelopeFromPcm(pcm);

  // Coarse transcript smeared across [1.1..4.8] including leading dead air + middle pause
  const coarse: TranscriptSegment[] = [
    {
      id: 's1',
      start: 1.1,
      end: 4.8,
      speaker: 'Speaker',
      text: 'Wait right there look at this now',
      words: [
        { word: 'Wait', start: 1.1, end: 1.63 },
        { word: 'right', start: 1.63, end: 2.16 },
        { word: 'there', start: 2.16, end: 2.69 },
        { word: 'look', start: 2.69, end: 3.22 },
        { word: 'at', start: 3.22, end: 3.75 },
        { word: 'this', start: 3.75, end: 4.28 },
        { word: 'now', start: 4.28, end: 4.8 },
      ],
    },
  ];

  assert.equal(hasSyntheticUniformWordTimings(coarse[0].words), true);

  const aligned = alignSegmentsToSpeechEnvelope({
    segments: coarse,
    clipStartSec: 0,
    clipDurationSec: 6,
    envelope: env,
  });

  const outWords = aligned.segments[0].words;
  // First word snaps right to real speech onset ~1.50s (not 1.10s during silence!)
  assert.ok(outWords[0].start >= 1.45 && outWords[0].start <= 1.56, `First word start ${outWords[0].start} should snap to ~1.5s`);
  // Last word snaps right to real speech end ~4.40s (not 4.80s!)
  assert.ok(outWords[outWords.length - 1].end >= 4.35 && outWords[outWords.length - 1].end <= 4.46, `Last word end ${outWords[outWords.length - 1].end} should snap to ~4.4s`);
  // Mid-sentence pause [2.3..3.4] should create a clean gap between words rather than highlighting during silence
  const maxGap = Math.max(
    ...outWords.slice(1).map((w, i) => w.start - outWords[i].end)
  );
  assert.ok(maxGap >= 0.9, `Expected mid-sentence silence gap >= 0.9s to be preserved, got ${maxGap}s`);
});

test('mapTranslatedTextToWordTimings preserves exact 1-to-1 timestamps and active-speech pauses for different word counts', () => {
  const sourceWords = [
    { word: 'भाई', start: 1.0, end: 1.3 },
    { word: 'यह', start: 1.3, end: 1.5 },
    { word: 'देखो', start: 2.5, end: 3.1 }, // 1s pause before this word
  ];

  // 1-to-1 Hinglish match inherits exact timestamps
  const sameCount = mapTranslatedTextToWordTimings('Bhai yeh dekho', sourceWords, 1.0, 3.1);
  assert.equal(sameCount[2].start, 2.5);
  assert.equal(sameCount[2].end, 3.1);

  // Different word count preserves the pause window
  const diffCount = mapTranslatedTextToWordTimings('Bro look right here', sourceWords, 1.0, 3.1);
  assert.equal(diffCount.length, 4);
  assert.ok(diffCount[0].start >= 1.0 && diffCount[0].start <= 1.05);
  assert.ok(diffCount[3].end >= 3.05 && diffCount[3].end <= 3.15);
});

test('generateStyledAssSubtitles honors exact per-word timings, preserves short 60ms words, and splits across >=0.55s pauses', () => {
  const segs: TranscriptSegment[] = [
    {
      id: 'seg-1',
      start: 10.0,
      end: 13.8,
      speaker: 'Speaker',
      text: 'I saw unbelievable magic',
      words: [
        { word: 'I', start: 10.0, end: 10.06 }, // 60ms fast word — must NOT be dropped!
        { word: 'saw', start: 10.06, end: 10.35 },
        { word: 'unbelievable', start: 10.35, end: 11.45 }, // 1.10s long word!
        { word: 'magic', start: 12.6, end: 13.8 }, // 1.15s silence gap before 'magic' -> must split group!
      ],
    },
  ];

  const ass = generateStyledAssSubtitles({
    segments: segs,
    clipStart: 10.0,
    clipEnd: 14.0,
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
    videoWidth: 1080,
    videoHeight: 1920,
  });

  const dialogueLines = ass.split('\n').filter((l) => l.startsWith('Dialogue: 1,'));
  // 3 word-pop events for ['I', 'saw', 'unbelievable'] + 1 separate event for ['magic'] after 1.15s silence!
  assert.equal(dialogueLines.length, 4, `Expected 4 dialogue lines (3 word pops + 1 post-pause), got:\n${dialogueLines.join('\n')}`);
  // First event starts at 0:00:00.00 and ends at 0:00:00.06 (exact 60ms 'I'!)
  assert.ok(dialogueLines[0].includes('0:00:00.00,0:00:00.06'), `Expected exact 60ms 'I' timing in: ${dialogueLines[0]}`);
  // Third event ('unbelievable') starts at 0:00:00.35 and ends at 0:00:01.45 (NOT equal division!)
  assert.ok(dialogueLines[2].includes('0:00:00.35,0:00:01.45'), `Expected exact 1.10s 'unbelievable' timing in: ${dialogueLines[2]}`);
  // Fourth event ('magic') starts at 0:00:02.60 (vanished during the 1.15s silence!)
  assert.ok(dialogueLines[3].includes('0:00:02.60,0:00:03.80'), `Expected post-pause 'magic' at 2.60s in: ${dialogueLines[3]}`);
});

test('generateStyledAssSubtitles karaoke uses exact per-word centisecond durations instead of uniform division', () => {
  const segs: TranscriptSegment[] = [
    {
      id: 'seg-k',
      start: 0.0,
      end: 2.0,
      speaker: 'Speaker',
      text: 'Go supercalifragilistic',
      words: [
        { word: 'Go', start: 0.0, end: 0.2 }, // 20cs
        { word: 'supercalifragilistic', start: 0.2, end: 2.0 }, // 180cs
      ],
    },
  ];

  const ass = generateStyledAssSubtitles({
    segments: segs,
    clipStart: 0.0,
    clipEnd: 2.5,
    captionStyle: {
      enabled: true,
      preset: 'karaoke',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 74,
      wordsPerLine: 4,
      showEmojis: false,
    },
    videoWidth: 1080,
    videoHeight: 1920,
  });

  assert.ok(ass.includes('{\\kf20}GO'), `Expected exact {\\kf20}GO in:\n${ass}`);
  assert.ok(ass.includes('{\\kf180}SUPERCALIFRAGILISTIC'), `Expected exact {\\kf180}SUPERCALIFRAGILISTIC in:\n${ass}`);
});
