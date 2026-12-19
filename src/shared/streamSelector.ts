export interface YtDlpFormatEntry {
  format_id?: string;
  url?: string;
  protocol?: string;
  vcodec?: string;
  acodec?: string;
  height?: number;
  width?: number;
  fps?: number;
  tbr?: number;
  abr?: number;
  language?: string | null;
  language_preference?: number;
  source_preference?: number;
  format_note?: string;
  audio_ext?: string;
  ext?: string;
}

export interface SelectedMediaStreams {
  video: YtDlpFormatEntry | null;
  audio: YtDlpFormatEntry | null;
  combined: YtDlpFormatEntry | null;
}

/**
 * yt-dlp format selector that ALWAYS prefers the highest resolution (up to 4K/2160p so 9:16
 * vertical crops have native zero-upscale clarity) AND strictly prefers the ORIGINAL audio track
 * over dubbed/auto-dubbed tracks.
 */
export const YTDLP_MAX_QUALITY_ORIGINAL_AUDIO_FORMAT =
  'bestvideo[height<=2160]+bestaudio[format_note*=original]/bestvideo[height<=2160]+bestaudio[language_preference>=10]/bestvideo[height<=2160][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=2160]+bestaudio/best';

export const YTDLP_COMPAT_ORIGINAL_AUDIO_FORMAT =
  'bestvideo[height<=2160]+bestaudio[format_note*=original]/bestvideo[height<=2160]+bestaudio[language_preference>=10]/bestvideo[height<=2160]+bestaudio/bestvideo[height<=1440]+bestaudio[format_note*=original]/bestvideo[height<=1440]+bestaudio/best[height<=2160]/best[height<=1080]/best';

function normalizeLang(lang?: string | null): string {
  return (lang || '').trim().toLowerCase().split(/[-_]/)[0] || '';
}

/**
 * Scores an audio format strictly to enforce COMPULSORY ORIGINAL AUDIO.
 * Dubbed, auto-dubbed, and descriptive tracks receive severe penalties so original spoken audio
 * always wins on multi-language YouTube videos.
 */
export function scoreOriginalAudioTrack(
  format: YtDlpFormatEntry,
  videoLanguage?: string | null
): number {
  const note = (format.format_note || '').toLowerCase();
  const id = (format.format_id || '').toLowerCase();
  const fmtLang = normalizeLang(format.language);
  const origLang = normalizeLang(videoLanguage);

  let score = 0;

  // Explicit original track markers from YouTube / yt-dlp
  if (note.includes('original')) score += 1200;
  if (typeof format.language_preference === 'number') {
    if (format.language_preference >= 10) score += 900;
    else if (format.language_preference > 0) score += 400;
    else if (format.language_preference < 0) score -= 1100;
  }
  if (note.includes('default') && !note.includes('dub')) score += 350;
  if (typeof format.source_preference === 'number' && format.source_preference > 0) {
    score += 180;
  }

  // Strictly penalize dubbed / auto-dubbed / descriptive tracks
  if (note.includes('dub') || note.includes('descriptive') || note.includes('description')) {
    score -= 2200;
  }

  // Match video's declared native language when available
  if (origLang && fmtLang) {
    if (fmtLang === origLang) score += 260;
    else if (!note.includes('original')) score -= 300;
  }

  // Prefer non-DRC (uncompressed dynamic range) and highest studio audio bitrate
  if (id.includes('drc') || note.includes('drc')) score -= 45;
  if (format.acodec?.startsWith('mp4a')) score += 30;
  else if (format.acodec?.startsWith('opus')) score += 25;

  const bitrate = Math.max(0, format.abr || format.tbr || 0);
  score += Math.min(200, bitrate * 0.5);

  return score;
}

/**
 * Scores a video-only format for MAXIMUM VISUAL QUALITY up to 2160p (4K).
 * Pulling 2160p/1440p source streams before 9:16 vertical cropping delivers razor-sharp
 * native 1080x1920 vertical reels without upscaling blur.
 */
export function scoreHighestQualityVideoTrack(format: YtDlpFormatEntry): number {
  const height = format.height || 0;
  const fps = format.fps || 30;
  const tbr = format.tbr || 0;
  const vcodec = (format.vcodec || '').toLowerCase();

  let score = height * 10;
  if (fps >= 50) score += 900;
  // Prefer codecs FFmpeg decodes rapidly & cleanly (avc1/h264 and vp9 over slow av01)
  if (vcodec.startsWith('avc1')) score += 450;
  else if (vcodec.startsWith('vp9') || vcodec.startsWith('vp09')) score += 380;
  else if (vcodec.startsWith('av01')) score += 200;

  score += Math.min(600, tbr * 0.04);
  return score;
}

export function selectHighestQualityStreams(
  formats: YtDlpFormatEntry[],
  videoLanguage?: string | null
): SelectedMediaStreams {
  const safeFormats = Array.isArray(formats) ? formats : [];

  const bestVideo =
    safeFormats
      .filter(
        (f) =>
          f.url &&
          f.protocol === 'https' &&
          f.vcodec &&
          f.vcodec !== 'none' &&
          (!f.acodec || f.acodec === 'none') &&
          typeof f.height === 'number' &&
          f.height <= 2160
      )
      .sort((a, b) => scoreHighestQualityVideoTrack(b) - scoreHighestQualityVideoTrack(a))[0] ??
    null;

  const bestAudio =
    safeFormats
      .filter(
        (f) =>
          f.url &&
          f.protocol === 'https' &&
          f.acodec &&
          f.acodec !== 'none' &&
          (!f.vcodec || f.vcodec === 'none')
      )
      .sort(
        (a, b) =>
          scoreOriginalAudioTrack(b, videoLanguage) - scoreOriginalAudioTrack(a, videoLanguage)
      )[0] ?? null;

  const bestCombined =
    safeFormats
      .filter(
        (f) =>
          f.url &&
          f.vcodec &&
          f.vcodec !== 'none' &&
          f.acodec &&
          f.acodec !== 'none' &&
          (!f.height || f.height <= 2160)
      )
      .sort(
        (a, b) =>
          (b.protocol === 'https' ? 1 : 0) - (a.protocol === 'https' ? 1 : 0) ||
          scoreOriginalAudioTrack(b, videoLanguage) - scoreOriginalAudioTrack(a, videoLanguage) ||
          (b.height || 0) - (a.height || 0) ||
          (b.tbr || 0) - (a.tbr || 0)
      )[0] ?? null;

  return { video: bestVideo, audio: bestAudio, combined: bestCombined };
}
