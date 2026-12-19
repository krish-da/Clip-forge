import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildZoomKeyframesFromSceneCuts,
  detectSemanticShiftsLocally,
  fuseVisualAndSemanticCutPoints,
  normalizeVisualTransitions,
} from './sceneDetection';
import type { TranscriptSegment } from './types';

function makeSeg(
  id: string,
  start: number,
  end: number,
  speaker: string,
  text: string
): TranscriptSegment {
  return { id, start, end, speaker, text, words: [] };
}

test('normalizeVisualTransitions merges nearby flash frames and classifies transition kinds', () => {
  const normalized = normalizeVisualTransitions(
    [
      { relTime: 0.1, score: 0.6 }, // too close to start -> ignored
      { relTime: 4.2, score: 0.31 },
      { relTime: 4.45, score: 0.58 }, // within 0.65s -> replaces weaker 4.2
      { relTime: 11.5, score: 0.27 },
      { relTime: 19.9, score: 0.7 }, // too close to end -> ignored
    ],
    20,
    'balanced'
  );

  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].relTime, 4.45);
  assert.equal(normalized[0].kind, 'hard-cut');
  assert.ok(normalized[0].visualScore >= 80);
  assert.equal(normalized[1].relTime, 11.5);
  assert.equal(normalized[1].kind, 'camera-angle');
});

test('detectSemanticShiftsLocally detects speaker turns, discourse pivots, Q&A, and topic shifts', () => {
  const transcript: TranscriptSegment[] = [
    makeSeg('s1', 10, 14, 'Host', 'Why do most creators fail in the first three seconds?'),
    makeSeg('s2', 14.2, 18.5, 'Guest', 'Actually the secret is cutting the opening throat clear immediately.'),
    makeSeg('s3', 20.0, 24.5, 'Guest', 'Now compare lighting contrast and studio microphones for retention.'),
  ];

  const shifts = detectSemanticShiftsLocally(transcript, 10, 26);
  assert.equal(shifts.length, 2);
  assert.equal(shifts[0].relTime, 4.2);
  assert.ok(shifts[0].score >= 84, `expected high score for speaker+Q&A+pivot, got ${shifts[0].score}`);
  assert.equal(shifts[1].relTime, 10);
  assert.ok(shifts[1].reason.includes('1.5s natural pause') || shifts[1].label.includes('Topic'));
});

test('fuseVisualAndSemanticCutPoints fuses aligned beats into hybrid cuts and enforces spacing', () => {
  const result = fuseVisualAndSemanticCutPoints({
    visualEvents: [
      { relTime: 3.1, score: 0.45 }, // early -> trim-in
      { relTime: 9.2, score: 0.52 }, // aligns with semantic at 9.7 -> hybrid
      { relTime: 10.1, score: 0.29 }, // within 1.8s of hybrid -> suppressed
      { relTime: 16.8, score: 0.41 }, // late -> trim-out
    ],
    semanticEvents: [
      { relTime: 9.7, score: 82, label: 'Reveal Beat', reason: 'Speaker pivots to core reveal', kind: 'topic-pivot' },
      { relTime: 13.4, score: 78, label: 'Speaker Turn', reason: 'Guest responds', kind: 'speaker-turn' },
    ],
    clipStart: 100,
    clipDuration: 20,
    sensitivity: 'balanced',
    engine: 'multimodal-gemini-ffmpeg',
    processingMs: 420,
  });

  assert.equal(result.engine, 'multimodal-gemini-ffmpeg');
  assert.equal(result.hybridCount, 1);
  assert.equal(result.cutPoints.length, 4);

  // Chronological ordering
  for (let i = 1; i < result.cutPoints.length; i++) {
    assert.ok(result.cutPoints[i].relTime > result.cutPoints[i - 1].relTime);
    assert.ok(result.cutPoints[i].relTime - result.cutPoints[i - 1].relTime >= 1.8);
  }

  assert.equal(result.cutPoints[0].recommendedAction, 'trim-in');
  const hybrid = result.cutPoints.find((c) => c.source === 'hybrid');
  assert.ok(hybrid);
  assert.equal(hybrid.relTime, 9.2); // snaps to frame-accurate strong visual cut
  assert.equal(hybrid.absTime, 109.2);
  assert.equal(hybrid.recommendedAction, 'split-clip');
  assert.ok(hybrid.confidence >= 88);

  assert.equal(result.cutPoints[result.cutPoints.length - 1].recommendedAction, 'trim-out');
});

test('strict sensitivity filters out low-confidence shifts while high sensitivity retains them', () => {
  const visualEvents = [{ relTime: 7.5, score: 0.21 }];
  const semanticEvents = [
    { relTime: 12.2, score: 62, label: 'Topic Shift', reason: 'Mild topic change', kind: 'topic-pivot' as const },
  ];

  const strict = fuseVisualAndSemanticCutPoints({
    visualEvents,
    semanticEvents,
    clipStart: 0,
    clipDuration: 20,
    sensitivity: 'strict',
  });
  const high = fuseVisualAndSemanticCutPoints({
    visualEvents,
    semanticEvents,
    clipStart: 0,
    clipDuration: 20,
    sensitivity: 'high',
  });

  assert.equal(strict.cutPoints.length, 0);
  assert.equal(high.cutPoints.length, 2);
});

test('buildZoomKeyframesFromSceneCuts anchors smooth pattern-interrupt zooms on detected cut points', () => {
  const fused = fuseVisualAndSemanticCutPoints({
    visualEvents: [{ relTime: 6.0, score: 0.55 }],
    semanticEvents: [
      { relTime: 6.2, score: 84, label: 'Reveal Beat', reason: 'Key twist', kind: 'topic-pivot' },
      { relTime: 12.5, score: 78, label: 'Topic Shift', reason: 'New example', kind: 'topic-pivot' },
    ],
    clipStart: 20,
    clipDuration: 18,
    sensitivity: 'balanced',
  });

  const keyframes = buildZoomKeyframesFromSceneCuts(fused.cutPoints, 18, 48, 42);
  assert.equal(keyframes.length, 3);
  assert.equal(keyframes[0].startOffset, 0);
  assert.equal(keyframes[0].endOffset, 6);
  assert.equal(keyframes[1].startOffset, 6);
  assert.equal(keyframes[1].endOffset, 12.5);
  assert.equal(keyframes[1].momentType, 'emotional-peak'); // hybrid beat gets emotional-peak emphasis
  assert.ok(keyframes[1].scale >= 1.12 && keyframes[1].scale <= 1.22);
  assert.equal(keyframes[2].endOffset, 18);
});
