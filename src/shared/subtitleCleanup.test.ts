import assert from 'node:assert/strict';
import test from 'node:test';
import { deduplicateRollingSubtitleCues, sanitizeSubtitleText } from './subtitleCleanup';

test('sanitizeSubtitleText strips YouTube zero-width spaces and BOM characters', () => {
  const dirty = '\u200B\u200B\u200B \u200BFor the next 100 hours,\u200B \uFEFF  test';
  assert.equal(sanitizeSubtitleText(dirty), 'For the next 100 hours, test');
});

test('deduplicateRollingSubtitleCues collapses YouTube styled shadow+foreground duplicate events', () => {
  const cues = deduplicateRollingSubtitleCues([
    { text: '\u200B\u200BFor the next 100 hours,\u200B', start: 0.0, dur: 1.5 },
    { text: '\u200BFor the next 100 hours,\u200B', start: 0.0, dur: 1.5 },
    { text: 'whatever my friend Darius', start: 1.5, dur: 1.4 },
    { text: 'whatever my friend Darius', start: 1.52, dur: 1.4 },
    { text: 'makes in GTA VI,', start: 2.9, dur: 1.2 },
    { text: 'makes in GTA VI,', start: 2.9, dur: 1.2 },
  ]);

  assert.equal(cues.length, 3);
  assert.deepEqual(
    cues.map((c) => c.text),
    ['For the next 100 hours,', 'whatever my friend Darius', 'makes in GTA VI,']
  );
});

test('deduplicateRollingSubtitleCues trims rolling prefix overlap across consecutive captions', () => {
  const cues = deduplicateRollingSubtitleCues([
    { text: 'For the next 100 hours', start: 0, dur: 2 },
    { text: 'For the next 100 hours we cannot break any laws', start: 1.8, dur: 2.4 },
    { text: 'break any laws in GTA 6 or we lose everything', start: 4.0, dur: 2.5 },
  ]);

  assert.deepEqual(
    cues.map((c) => c.text),
    ['For the next 100 hours', 'we cannot break any laws', 'in GTA 6 or we lose everything']
  );
});

test('sanitizeSubtitleText strips YouTube speaker chevrons, bracketed censor fragments, and music/applause tags', () => {
  assert.equal(sanitizeSubtitleText('>> Wait did he just do that?'), 'Wait did he just do that?');
  assert.equal(sanitizeSubtitleText('[Music] Let us go right now [Applause]'), 'Let us go right now');
  assert.equal(sanitizeSubtitleText('What the [__] just happened __] bro!'), 'What the just happened bro!');
  assert.equal(sanitizeSubtitleText('[Laughter] [Cheering]'), '');
});

