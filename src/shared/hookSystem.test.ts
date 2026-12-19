import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAssHookLayer,
  buildSmartHookConfig,
  scoreHookStrength,
  selectHookAccentWord,
} from './hookSystem.ts';
import { buildEditingPolicyFromInstructions } from './instructionPolicy.ts';

test('selectHookAccentWord favors high-arousal or concrete stake words', () => {
  assert.equal(selectHookAccentWord('How he pulled off an insane comeback'), 'insane');
  assert.equal(selectHookAccentWord('He lost $50000 in 10 seconds'), '$50000');
});

test('scoreHookStrength rewards concise curiosity-gap hooks with stakes', () => {
  const weak = scoreHookStrength({ headline: 'Clip', archetype: 'pattern-interrupt-title' });
  const strong = scoreHookStrength({
    headline: 'Why nobody survived this 10 second trap?',
    eyebrow: 'WAIT FOR IT',
    archetype: 'bold-question-card',
  });
  assert.ok(strong.score > weak.score + 15);
});

test('buildSmartHookConfig strictly disables hook when EditingPolicy forbids hook banner', () => {
  const policy = buildEditingPolicyFromInstructions({ clipPrompt: 'No hook banner and no sfx' });
  const cfg = buildSmartHookConfig({
    title: 'Wild Moment',
    hookLine: 'Why this shocked everyone',
    clipDurationSec: 32,
    editingPolicy: policy,
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.archetype, 'none');
  assert.equal(cfg.microStingSfx, false);

  const ass = buildAssHookLayer({
    hookConfig: cfg,
    videoWidth: 2160,
    videoHeight: 3840,
    editingPolicy: policy,
  });
  assert.equal(ass.events.length, 0);
});

test('buildAssHookLayer generates kinetic multi-layer ASS events scaled for 4K facecam-safe placement', () => {
  const cfg = buildSmartHookConfig({
    title: 'Insane Clutch',
    hookLine: 'Wait until you see this insane 1v4 clutch!',
    category: 'humorous-moment',
    clipDurationSec: 28,
    preferredArchetype: 'split-kinetic-slam',
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.archetype, 'split-kinetic-slam');

  const ass = buildAssHookLayer({
    hookConfig: cfg,
    videoWidth: 2160,
    videoHeight: 3840,
    layoutMode: 'facecam-gameplay',
  });
  assert.equal(ass.styles.length, 2);
  assert.ok(ass.events.length >= 2);
  assert.ok(ass.styles.some((s) => s.includes('HookSlam1')));
});
