import { buildWeightedWordTimings } from './subtitleSync.ts';
import type {
  Clip,
  SourcePlatform,
  TranscriptSegment,
  ViralityBreakdown,
  WordTiming,
} from './types.ts';

const ALLOWED_VIDEO_HOSTS: Record<string, SourcePlatform> = {
  'youtube.com': 'youtube',
  'www.youtube.com': 'youtube',
  'm.youtube.com': 'youtube',
  'youtu.be': 'youtube',
  'vimeo.com': 'vimeo',
  'www.vimeo.com': 'vimeo',
  'twitch.tv': 'twitch',
  'www.twitch.tv': 'twitch',
  'clips.twitch.tv': 'twitch',
  'loom.com': 'loom',
  'www.loom.com': 'loom',
  'drive.google.com': 'drive',
  'rumble.com': 'rumble',
  'www.rumble.com': 'rumble',
  'zoom.us': 'zoom',
  'riverside.fm': 'direct',
  'streamyard.com': 'direct',
};

const BLOCKED_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /\.local$/i,
  /\.internal$/i,
];

export interface ParsedVideoUrl {
  valid: boolean;
  normalizedUrl?: string;
  platform?: SourcePlatform;
  youtubeId?: string;
  error?: string;
}

export function extractYouTubeVideoId(parsed: URL): string | null {
  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be') {
    const id = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
  }
  if (host.endsWith('youtube.com')) {
    const vParam = parsed.searchParams.get('v');
    if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) {
      return vParam;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (
      parts.length >= 2 &&
      (parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'embed')
    ) {
      return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export function parseVideoUrl(rawUrl: string): ParsedVideoUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Please paste a valid video URL.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid URL format. Include https:// at the start.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only HTTP and HTTPS video links are supported.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_HOST_PATTERNS.some((re) => re.test(host))) {
    return { valid: false, error: 'Private or local network addresses are not allowed.' };
  }

  const platform = ALLOWED_VIDEO_HOSTS[host];
  if (!platform) {
    return {
      valid: false,
      error:
        'Unsupported host. Paste a link from YouTube, Twitch, Vimeo, Loom, Google Drive, Rumble, or Zoom.',
    };
  }

  const youtubeId = platform === 'youtube' ? extractYouTubeVideoId(parsed) ?? undefined : undefined;
  if (platform === 'youtube' && !youtubeId) {
    return {
      valid: false,
      error: 'Could not detect a YouTube video ID. Paste a full watch, live, or shorts URL.',
    };
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    platform,
    youtubeId,
  };
}

export function formatTimecode(totalSeconds: number, showTenths = false): string {
  const safe = Math.max(0, Number.isFinite(totalSeconds) ? totalSeconds : 0);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = Math.floor(safe % 60);
  const tenths = Math.floor((safe % 1) * 10);

  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const base = hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  return showTenths ? `${base}.${tenths}` : base;
}

export function formatSrtTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, Number.isFinite(totalSeconds) ? totalSeconds : 0);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = Math.floor(safe % 60);
  const millis = Math.round((safe % 1) * 1000);
  const clampedMs = Math.min(999, millis);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(clampedMs).padStart(3, '0')}`;
}

export function formatVttTimestamp(totalSeconds: number): string {
  return formatSrtTimestamp(totalSeconds).replace(',', '.');
}

export function buildWordTimings(text: string, start: number, end: number): WordTiming[] {
  return buildWeightedWordTimings(text, start, end);
}

export function sliceTranscriptForRange(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number
): TranscriptSegment[] {
  return segments
    .filter((seg) => seg.end > clipStart && seg.start < clipEnd)
    .map((seg) => {
      const clampedStart = Math.max(clipStart, seg.start);
      const clampedEnd = Math.min(clipEnd, seg.end);
      const words =
        seg.words && seg.words.length > 0
          ? seg.words.filter((w) => w.end > clipStart && w.start < clipEnd)
          : buildWordTimings(seg.text, clampedStart, clampedEnd);
      const text = words.length > 0 ? words.map((w) => w.word).join(' ') : seg.text;
      return {
        ...seg,
        start: clampedStart,
        end: clampedEnd,
        text,
        words,
      };
    })
    .filter((seg) => seg.text.trim().length > 0);
}

export function generateSrt(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number,
  wordsPerLine = 5
): string {
  const sliced = sliceTranscriptForRange(segments, clipStart, clipEnd);
  const entries: string[] = [];
  let counter = 1;

  for (const seg of sliced) {
    const words = seg.words && seg.words.length > 0 ? seg.words : buildWordTimings(seg.text, seg.start, seg.end);
    const chunkSize = Math.max(2, Math.min(10, wordsPerLine));
    for (let i = 0; i < words.length; i += chunkSize) {
      const group = words.slice(i, i + chunkSize);
      const relStart = Math.max(0, group[0].start - clipStart);
      const relEnd = Math.max(relStart + 0.15, group[group.length - 1].end - clipStart);
      const line = group.map((w) => w.word).join(' ');
      entries.push(
        `${counter}\n${formatSrtTimestamp(relStart)} --> ${formatSrtTimestamp(relEnd)}\n${line}\n`
      );
      counter += 1;
    }
  }

  return entries.join('\n').trim();
}

export function generateVtt(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number,
  wordsPerLine = 5
): string {
  const srt = generateSrt(segments, clipStart, clipEnd, wordsPerLine);
  if (!srt) return 'WEBVTT\n';
  const body = srt
    .split('\n')
    .filter((line) => !/^\d+$/.test(line.trim()))
    .map((line) => (line.includes(' --> ') ? line.replace(/,/g, '.') : line))
    .join('\n');
  return `WEBVTT\n\n${body}\n`;
}

export interface TranscriptChunk {
  index: number;
  startSec: number;
  endSec: number;
  segments: TranscriptSegment[];
  formattedText: string;
}

/**
 * Splits arbitrarily long stream transcripts into overlapping parallel chunks
 * so concurrent workers can analyze multi-hour streams in seconds.
 */
export function chunkTranscriptForParallelAnalysis(
  segments: TranscriptSegment[],
  chunkDurationSec = 300,
  overlapSec = 25
): TranscriptChunk[] {
  if (segments.length === 0) return [];
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const minStart = sorted[0].start;
  const maxEnd = sorted[sorted.length - 1].end;
  const safeChunk = Math.max(60, chunkDurationSec);
  const safeOverlap = Math.min(Math.floor(safeChunk / 3), Math.max(0, overlapSec));
  const step = Math.max(30, safeChunk - safeOverlap);

  const chunks: TranscriptChunk[] = [];
  let cursor = minStart;
  let index = 0;

  while (cursor < maxEnd || chunks.length === 0) {
    const windowEnd = Math.min(maxEnd, cursor + safeChunk);
    const inWindow = sorted.filter((s) => s.end > cursor && s.start < windowEnd);
    if (inWindow.length > 0) {
      chunks.push({
        index,
        startSec: Number(inWindow[0].start.toFixed(2)),
        endSec: Number(inWindow[inWindow.length - 1].end.toFixed(2)),
        segments: inWindow,
        formattedText: inWindow
          .map((s) => `[${formatTimecode(s.start)} - ${formatTimecode(s.end)}] ${s.speaker}: ${s.text}`)
          .join('\n'),
      });
      index += 1;
    }
    if (windowEnd >= maxEnd) break;
    cursor += step;
  }

  return chunks;
}

export function computeCompositeViralityScore(breakdown: ViralityBreakdown): number {
  const clamp = (n: number) => Math.max(0, Math.min(100, Number.isFinite(n) ? n : 50));
  const hook = clamp(breakdown.hook);
  const flow = clamp(breakdown.flow);
  const engagement = clamp(breakdown.engagement);
  const trend = clamp(breakdown.trend);
  const weighted = hook * 0.35 + engagement * 0.3 + flow * 0.2 + trend * 0.15;
  return Math.max(1, Math.min(99, Math.round(weighted)));
}

export interface ActiveCaptionWindow {
  words: WordTiming[];
  activeWordIndex: number;
  speaker: string;
}

export function getActiveWordAtTime(
  segments: TranscriptSegment[],
  absoluteTimeSec: number,
  wordsPerLine = 4
): ActiveCaptionWindow | null {
  // Check exact segment hit first, then allow a tiny 30ms handoff tolerance
  let seg = segments.find((s) => absoluteTimeSec >= s.start && absoluteTimeSec <= s.end);
  if (!seg) {
    seg = segments.find((s) => absoluteTimeSec >= s.start - 0.03 && absoluteTimeSec <= s.end + 0.05);
  }
  if (!seg) return null;

  const words = seg.words && seg.words.length > 0 ? seg.words : buildWordTimings(seg.text, seg.start, seg.end);
  if (words.length === 0) return null;

  // Group words using the same pause-aware splitting (gap >= 0.55s) used by ASS renderer
  const lineSize = Math.max(2, Math.min(8, wordsPerLine));
  const groups: WordTiming[][] = [];
  let currentGroup: WordTiming[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = currentGroup[currentGroup.length - 1];
    const hasLongPause = prev && w.start - prev.end >= 0.55;
    if (currentGroup.length > 0 && (currentGroup.length >= lineSize || hasLongPause)) {
      groups.push(currentGroup);
      currentGroup = [];
    }
    currentGroup.push(w);
  }
  if (currentGroup.length > 0) groups.push(currentGroup);

  // Locate exact group active at absoluteTimeSec (never display during a >0.55s mid-segment silence!)
  const activeGroup = groups.find(
    (g) => absoluteTimeSec >= g[0].start - 0.03 && absoluteTimeSec <= g[g.length - 1].end + 0.05
  );
  if (!activeGroup) return null;

  let activeIdx = activeGroup.findIndex(
    (w) => absoluteTimeSec >= w.start && absoluteTimeSec <= w.end
  );
  if (activeIdx === -1) {
    activeIdx = activeGroup.reduce((acc, w, idx) => (w.start <= absoluteTimeSec ? idx : acc), 0);
  }

  return {
    words: activeGroup,
    activeWordIndex: activeIdx,
    speaker: seg.speaker,
  };
}

export function splitClipAtTime(
  clip: Clip,
  splitAbsoluteTime: number,
  newClipId: string
): [Clip, Clip] | null {
  const minSegmentSec = 3;
  if (
    splitAbsoluteTime <= clip.startTime + minSegmentSec ||
    splitAbsoluteTime >= clip.endTime - minSegmentSec
  ) {
    return null;
  }

  const splitOffset = splitAbsoluteTime - clip.startTime;
  const now = new Date().toISOString();

  const leftClip: Clip = {
    ...clip,
    title: `${clip.title} (Part 1)`,
    endTime: Number(splitAbsoluteTime.toFixed(2)),
    duration: Number((splitAbsoluteTime - clip.startTime).toFixed(2)),
    bRoll: clip.bRoll
      .filter((item) => item.startOffset < splitOffset)
      .map((item) => ({
        ...item,
        duration: Number(Math.min(item.duration, splitOffset - item.startOffset).toFixed(2)),
      })),
    renderedVideoUrl: null,
    updatedAt: now,
  };

  const rightClip: Clip = {
    ...clip,
    id: newClipId,
    title: `${clip.title} (Part 2)`,
    startTime: Number(splitAbsoluteTime.toFixed(2)),
    duration: Number((clip.endTime - splitAbsoluteTime).toFixed(2)),
    bRoll: clip.bRoll
      .filter((item) => item.startOffset + item.duration > splitOffset)
      .map((item) => {
        const newStart = Math.max(0, item.startOffset - splitOffset);
        const cutAmount = Math.max(0, splitOffset - item.startOffset);
        return {
          ...item,
          id: `${item.id}-r`,
          startOffset: Number(newStart.toFixed(2)),
          duration: Number(Math.max(1, item.duration - cutAmount).toFixed(2)),
        };
      }),
    renderedVideoUrl: null,
    createdAt: now,
    updatedAt: now,
  };

  return [leftClip, rightClip];
}

export function clampReframeCoordinates(
  focalX: number,
  focalY: number,
  zoom: number
): { focalX: number; focalY: number; zoom: number } {
  return {
    focalX: Math.max(0, Math.min(100, Math.round(focalX))),
    focalY: Math.max(0, Math.min(100, Math.round(focalY))),
    zoom: Number(Math.max(1, Math.min(2.2, zoom)).toFixed(2)),
  };
}
