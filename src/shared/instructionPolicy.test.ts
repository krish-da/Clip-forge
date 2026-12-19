import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEditingPolicyFromInstructions,
  mergeEditingPolicies,
} from './instructionPolicy.ts';

test('default policy allows all creative tools when no instructions exist', () => {
  const p = buildEditingPolicyFromInstructions({ clipPrompt: '', campaignInstructions: '' });
  assert.equal(p.allowZoom, true);
  assert.equal(p.allowSubtitles, true);
  assert.equal(p.allowHookBanner, true);
  assert.equal(p.allowCoverIntro, true);
  assert.equal(p.allowProgressBar, true);
  assert.equal(p.allowColorGrade, true);
  assert.equal(p.allowBRoll, true);
  assert.equal(p.allowAudioProcessing, true);
  assert.equal(p.appliedOverrides.length, 0);
});

test('negation-aware parser strictly blocks explicitly forbidden predefined tools', () => {
  const p = buildEditingPolicyFromInstructions({
    campaignInstructions:
      'No zoom, do not add subtitles, no progress bar, no cover frame, no color grading, no b-roll, original audio only, keep all pauses.',
  });
  assert.equal(p.allowZoom, false);
  assert.equal(p.allowSubtitles, false);
  assert.equal(p.allowProgressBar, false);
  assert.equal(p.allowCoverIntro, false);
  assert.equal(p.allowColorGrade, false);
  assert.equal(p.allowBRoll, false);
  assert.equal(p.allowBackgroundMusic, false);
  assert.equal(p.allowSfx, false);
  assert.equal(p.allowAiVoiceover, false);
  assert.equal(p.allowSilenceRemoval, false);
  assert.equal(p.strictOriginalAudioOnly, true);
  assert.ok(p.appliedOverrides.length >= 8);
});

test('raw video only locks down overlays, cuts, grading, and zoom', () => {
  const p = buildEditingPolicyFromInstructions({
    clipPrompt: 'Just clip the best moment as raw video only with no logo and raw audio.',
  });
  assert.equal(p.allowHookBanner, false);
  assert.equal(p.allowCoverIntro, false);
  assert.equal(p.allowProgressBar, false);
  assert.equal(p.allowWatermark, false);
  assert.equal(p.allowZoom, false);
  assert.equal(p.allowColorGrade, false);
  assert.equal(p.allowAudioProcessing, false);
  assert.equal(p.allowInteriorCuts, false);
});

test('preserve original aspect ratio sets preserveSourceAspect flag', () => {
  const p = buildEditingPolicyFromInstructions({
    clipPrompt: 'Please keep original aspect ratio, do not crop the frame.',
  });
  assert.equal(p.preserveSourceAspect, true);
});

test('mergeEditingPolicies can tighten restrictions but never re-enable deterministic blocks', () => {
  const base = buildEditingPolicyFromInstructions({
    clipPrompt: 'No subtitles and no zoom',
  });
  const merged = mergeEditingPolicies(base, {
    allowSubtitles: true, // AI must NOT re-enable!
    allowProgressBar: false, // AI CAN tighten!
  });
  assert.equal(merged.allowSubtitles, false);
  assert.equal(merged.allowZoom, false);
  assert.equal(merged.allowProgressBar, false);
});
