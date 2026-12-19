import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVoiceMasteringFilter,
  resolveRenderQualityProfile,
} from './audioMastering.ts';
import { buildEditingPolicyFromInstructions } from './instructionPolicy.ts';

test('natural-broadcast audio chain includes clarity EQ, warmth, gentle compression, and -14 LUFS loudnorm', () => {
  const spec = buildVoiceMasteringFilter({ requestedProfile: 'natural-broadcast', enhanceAudio: true });
  assert.equal(spec.bypassed, false);
  assert.equal(spec.bitrateKbps, 320);
  assert.ok(spec.filterChain.includes('highpass=f=75'));
  assert.ok(spec.filterChain.includes('equalizer=f=3400'));
  assert.ok(spec.filterChain.includes('acompressor='));
  assert.ok(spec.filterChain.includes('loudnorm=I=-14'));
  assert.ok(spec.filterChain.includes('alimiter='));
});

test('EditingPolicy forbidding audio processing forces raw-original bypass', () => {
  const policy = buildEditingPolicyFromInstructions({ clipPrompt: 'Keep raw untouched audio please' });
  const spec = buildVoiceMasteringFilter({
    requestedProfile: 'crisp-gaming',
    enhanceAudio: true,
    editingPolicy: policy,
  });
  assert.equal(spec.profile, 'raw-original');
  assert.equal(spec.bypassed, true);
  assert.equal(spec.filterChain, 'aresample=48000');
});

test('resolveRenderQualityProfile defaults to true 4K vertical with high uncrushed bitrate', () => {
  const prof = resolveRenderQualityProfile({ aspectRatio: '9:16' });
  assert.equal(prof.quality, '4k');
  assert.equal(prof.w, 2160);
  assert.equal(prof.h, 3840);
  assert.ok(prof.maxRateKbps >= 25000);
});

test('resolveRenderQualityProfile preserves source aspect when requested by policy', () => {
  const prof = resolveRenderQualityProfile({
    quality: '4k',
    aspectRatio: '9:16',
    sourceWidth: 1920,
    sourceHeight: 1080,
    preserveSourceAspect: true,
  });
  assert.equal(prof.w, 3840);
  assert.equal(prof.h, 2160);
});
