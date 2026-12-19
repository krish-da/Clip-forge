import test from 'node:test';
import assert from 'node:assert/strict';
import {
  containsNonLatinScript,
  enrichTranscriptWithPronunciation,
  transliterateToEnglishPronunciation,
} from './transliteration.ts';
import {
  buildStreamAnalysisReport,
  computeAdaptiveWindowSizing,
  partitionStreamIntoAdaptiveWindows,
  selectCandidateWindowsForAi,
} from './streamChunkEngine.ts';
import type { TranscriptSegment } from './types.ts';

test('transliterateToEnglishPronunciation prints Hindi spoken pronunciation, NOT English meaning', () => {
  const hindi = 'भाई इसमें दो तीन जगह है पैसे रखने की';
  assert.equal(containsNonLatinScript(hindi), true);
  const pronounced = transliterateToEnglishPronunciation(hindi).toLowerCase();
  assert.match(pronounced, /bhai/);
  assert.match(pronounced, /do teen jagah hai paise/);
  // Must NOT be a meaning translation like "money" or "places"
  assert.doesNotMatch(pronounced, /\bmoney\b/);
  assert.doesNotMatch(pronounced, /\bplaces\b/);
});

test('transliterateToEnglishPronunciation preserves English words verbatim alongside Devanagari', () => {
  const mixed = 'अरे भाई ये GTA 6 Supercar बहुत crazy है!';
  const pronounced = transliterateToEnglishPronunciation(mixed);
  assert.match(pronounced, /GTA 6 Supercar/);
  assert.match(pronounced, /crazy/i);
  assert.match(pronounced, /bhai/i);
  assert.match(pronounced, /bahut/i);
});

test('enrichTranscriptWithPronunciation populates romanizedText on non-Latin segments', () => {
  const segs: TranscriptSegment[] = [
    {
      id: 's1',
      start: 0,
      end: 4,
      speaker: 'Host',
      text: 'दोस्तों देखो ये नया बैंक सिस्टम',
      words: [],
    },
    {
      id: 's2',
      start: 4,
      end: 8,
      speaker: 'Host',
      text: 'Pure English sentence stays untouched',
      words: [],
    },
  ];
  const enriched = enrichTranscriptWithPronunciation(segs);
  assert.ok(enriched[0].romanizedText);
  assert.match(enriched[0].romanizedText!.toLowerCase(), /doston dekho/);
  assert.equal(enriched[1].romanizedText, 'Pure English sentence stays untouched');
});

test('computeAdaptiveWindowSizing scales cleanly up to 15-hour streams', () => {
  assert.equal(computeAdaptiveWindowSizing(600).windowSec, 120);
  assert.equal(computeAdaptiveWindowSizing(3600).windowSec, 210);
  assert.equal(computeAdaptiveWindowSizing(54000).windowSec, 300);
});

test('15-hour stream (54,000s) splits rapidly, skips low-signal windows, and distributes across all 4 acts', () => {
  const totalSec = 15 * 3600; // 54,000s = 15 hours
  const transcript: TranscriptSegment[] = [];

  // Populate 15 hours with mostly routine filler chatter, plus hot viral peaks in Hours 1, 5, 10, and 14
  const hotHours = new Set([0, 4, 9, 13]);
  let idCounter = 1;

  for (let sec = 0; sec < totalSec; sec += 15) {
    const hour = Math.floor(sec / 3600);
    const minuteInHour = Math.floor((sec % 3600) / 60);
    // Create genuine dead air / AFK stretch in hour 2
    if (hour === 2) continue;

    const isHotPeak = hotHours.has(hour) && minuteInHour >= 10 && minuteInHour < 16;
    const text = isHotPeak
      ? `भाई देखो ये insane secret supercar heist! What happens next will blow your mind? 100% crazy plot twist!`
      : `okay walking over here right now just moving along the street slowly`;

    transcript.push({
      id: `seg-${idCounter++}`,
      start: sec,
      end: sec + 14,
      speaker: 'Streamer',
      text,
      words: [],
    });
  }

  const t0 = Date.now();
  const { windows, windowSizeSec } = partitionStreamIntoAdaptiveWindows(transcript, totalSec);
  const selection = selectCandidateWindowsForAi({
    transcript,
    totalDurationSec: totalSec,
    clipPrompt: 'supercar heist',
  });
  const elapsedMs = Date.now() - t0;

  assert.equal(windowSizeSec, 300);
  assert.ok(windows.length >= 180, `Expected >=180 windows for 15h stream, got ${windows.length}`);
  assert.ok(elapsedMs < 800, `15h stream partitioning & gating should run fast (took ${elapsedMs}ms)`);

  // Must skip routine & quiet splits (NOT compulsory per split!)
  assert.ok(selection.skippedWindows.length > 120, 'Should skip majority of routine/quiet splits');
  assert.ok(selection.selectedForAi.length <= 16, 'AI scan budget should stay bounded for speed');

  // Verify temporal coverage across multiple hours (early, mid, late acts)
  const selectedHours = new Set(selection.selectedForAi.map((w) => Math.floor(w.startTime / 3600)));
  assert.ok(selectedHours.has(0), 'Should pick hot viral peak in Hour 1');
  assert.ok(selectedHours.has(4), 'Should pick hot viral peak in Hour 5');
  assert.ok(selectedHours.has(9), 'Should pick hot viral peak in Hour 10');
  assert.ok(selectedHours.has(13), 'Should pick hot viral peak in Hour 14');

  // Hour 2 (AFK quiet stretch) must be marked skipped
  const hour2Windows = selection.allScoredWindows.filter(
    (w) => w.startTime >= 7200 && w.endTime <= 10800
  );
  assert.ok(hour2Windows.every((w) => w.decision === 'skipped'));

  const report = buildStreamAnalysisReport({
    totalDurationSec: totalSec,
    windowSizeSec,
    allScoredWindows: selection.allScoredWindows,
    clipsPerWindowIndex: new Map([[selection.selectedForAi[0].index, 2]]),
    extractionMode: 'surgical-range-lossless',
    processingMs: elapsedMs,
  });
  assert.equal(report.totalWindows, windows.length);
  assert.equal(report.scannedWindows, selection.selectedForAi.length);
  assert.equal(report.skippedWindows, selection.skippedWindows.length);
  assert.equal(report.clipsFound, 2);
});

test('2.5-hour stream (9,000s) prevents Act 1 clustering and interleaves all 4 chronological acts', () => {
  const totalSec = 2.5 * 3600; // 9,000s = 2.5 hours
  const transcript: TranscriptSegment[] = [];
  let idCounter = 1;

  // Deliberately pack Act 1 (0..37.5 min) with super-high hype text, while Acts 2, 3, 4 have solid medium-high moments
  for (let sec = 0; sec < totalSec; sec += 15) {
    const actFrac = sec / totalSec;
    const text =
      actFrac < 0.25
        ? `INSANE CRAZY SHOCKING SECRET 100% WIN! Wait what happened?! No way bro!`
        : `Wait look at this clutch comeback play in the match, we just took out the whole squad!`;
    transcript.push({
      id: `s25-${idCounter++}`,
      start: sec,
      end: sec + 14,
      speaker: 'Streamer',
      text,
      words: [],
    });
  }

  const selection = selectCandidateWindowsForAi({
    transcript,
    totalDurationSec: totalSec,
  });

  assert.ok(selection.selectedForAi.length >= 8 && selection.selectedForAi.length <= 16);
  // Count how many windows were selected in each quartile of the 2.5-hour stream
  const quartileCounts = [0, 0, 0, 0];
  for (const w of selection.selectedForAi) {
    const q = Math.min(3, Math.floor((w.startTime / totalSec) * 4));
    quartileCounts[q] += 1;
  }
  assert.ok(quartileCounts[0] >= 2, `Expected >=2 windows from Act 1, got ${quartileCounts[0]}`);
  assert.ok(quartileCounts[1] >= 2, `Expected >=2 windows from Act 2, got ${quartileCounts[1]}`);
  assert.ok(quartileCounts[2] >= 2, `Expected >=2 windows from Act 3, got ${quartileCounts[2]}`);
  assert.ok(quartileCounts[3] >= 2, `Expected >=2 windows from Act 4, got ${quartileCounts[3]}`);

  // Also verify scan order is interleaved (first 4 selected windows should NOT all be in Act 1)
  const first4Quartiles = new Set(
    selection.selectedForAi.slice(0, 4).map((w) => Math.min(3, Math.floor((w.startTime / totalSec) * 4)))
  );
  assert.ok(
    first4Quartiles.size >= 3,
    `Expected interleaved multi-act scan order in first 4 windows, got quartiles ${[...first4Quartiles].join(',')}`
  );
});

