import assert from 'node:assert/strict';
import test from 'node:test';
import {
  scoreOriginalAudioTrack,
  selectHighestQualityStreams,
  type YtDlpFormatEntry,
} from './streamSelector';

test('selectHighestQualityStreams strictly chooses original audio over higher-bitrate dubbed tracks', () => {
  const formats: YtDlpFormatEntry[] = [
    {
      format_id: '140-es',
      url: 'https://example.com/audio-es',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      abr: 256,
      language: 'es',
      language_preference: -1,
      format_note: 'Spanish - dubbed',
    },
    {
      format_id: '140-hi',
      url: 'https://example.com/audio-hi',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      abr: 192,
      language: 'hi',
      language_preference: -1,
      format_note: 'Hindi - auto-dubbed',
    },
    {
      format_id: '140-en',
      url: 'https://example.com/audio-en-orig',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      abr: 128,
      language: 'en-US',
      language_preference: 10,
      format_note: 'English (US) original (default)',
    },
  ];

  const selected = selectHighestQualityStreams(formats, 'en');
  assert.equal(selected.audio?.format_id, '140-en');
  assert.ok(
    scoreOriginalAudioTrack(formats[2], 'en') > scoreOriginalAudioTrack(formats[0], 'en')
  );
});

test('selectHighestQualityStreams selects 4K/2160p 60fps over 1080p for lossless 9:16 cropping', () => {
  const formats: YtDlpFormatEntry[] = [
    {
      format_id: '137',
      url: 'https://example.com/1080p',
      protocol: 'https',
      vcodec: 'avc1.640028',
      acodec: 'none',
      height: 1080,
      fps: 30,
      tbr: 4200,
    },
    {
      format_id: '308',
      url: 'https://example.com/1440p60',
      protocol: 'https',
      vcodec: 'vp9',
      acodec: 'none',
      height: 1440,
      fps: 60,
      tbr: 9500,
    },
    {
      format_id: '315',
      url: 'https://example.com/2160p60',
      protocol: 'https',
      vcodec: 'vp9',
      acodec: 'none',
      height: 2160,
      fps: 60,
      tbr: 18000,
    },
  ];

  const selected = selectHighestQualityStreams(formats, 'en');
  assert.equal(selected.video?.format_id, '315');
  assert.equal(selected.video?.height, 2160);
});

test('selectHighestQualityStreams prefers non-DRC highest bitrate among original audio tracks', () => {
  const formats: YtDlpFormatEntry[] = [
    {
      format_id: '140-drc',
      url: 'https://example.com/audio-drc',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      abr: 128,
      language: 'en',
      language_preference: 10,
      format_note: 'English original, DRC',
    },
    {
      format_id: '140',
      url: 'https://example.com/audio-clean',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      abr: 128,
      language: 'en',
      language_preference: 10,
      format_note: 'English original',
    },
  ];

  const selected = selectHighestQualityStreams(formats, 'en');
  assert.equal(selected.audio?.format_id, '140');
});
