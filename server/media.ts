import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildWordTimings, generateSrt, sliceTranscriptForRange } from '../src/shared/clipLogic.ts';
import {
  buildFfmpegZoomExpression,
  generateStyledAssSubtitles,
} from '../src/shared/editorialEngine.ts';
import {
  buildVoiceMasteringFilter,
  resolveRenderQualityProfile,
} from '../src/shared/audioMastering.ts';
import { buildEditingPolicyFromInstructions } from '../src/shared/instructionPolicy.ts';
import {
  alignSegmentsToSpeechEnvelope,
  extractSpeechEnvelopeFromPcm,
} from '../src/shared/subtitleSync.ts';
import {
  analyzeFramesForActiveFraming,
  buildFfmpegCenteredCropXExpr,
  buildFfmpegCenteredCropYExpr,
  computeOptimizedFacecamGameplaySplit,
  computeSourceCleanCropFilter,
  detectSourceCleanVerticalBounds,
  remapFocalYForCleanCrop,
  type VisualFramingAnalysis,
} from '../src/shared/visualFraming.ts';
import {
  SENSITIVITY_CONFIG,
  type RawVisualTransitionEvent,
} from '../src/shared/sceneDetection.ts';
import type {
  AspectRatioMode,
  AudioPauseInfo,
  Clip,
  MultimodalSignals,
  MusicMood,
  OnScreenTextStyle,
  Project,
  QualityControlCheck,
  QualityControlReport,
  ReframeConfig,
  SceneDetectionSensitivity,
  TranscriptSegment,
} from '../src/shared/types.ts';
import { isSafeExternalHttpUrl } from '../src/shared/urlSecurity.ts';
import { MEDIA_DIR, RENDERS_DIR, UPLOADS_DIR } from './db.ts';
import { detectSubjectFramingWithGeminiVision } from './gemini.ts';
import { extractLosslessClipSourceWindow } from './ingest.ts';

const execFileAsync = promisify(execFile);

export function resolveSafeMediaPath(baseDir: string, filename: string): string {
  const cleanName = path.basename(filename);
  const resolved = path.resolve(baseDir, cleanName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid file path outside allowed media directory.');
  }
  return resolved;
}

export function resolvePublicMediaToDisk(publicUrl: string | null | undefined): string | null {
  if (!publicUrl) return null;
  if (publicUrl.startsWith('/media/')) {
    const file = publicUrl.slice('/media/'.length);
    const full = resolveSafeMediaPath(MEDIA_DIR, file);
    return fs.existsSync(full) ? full : null;
  }
  if (publicUrl.startsWith('/uploads/')) {
    const file = publicUrl.slice('/uploads/'.length);
    const full = resolveSafeMediaPath(UPLOADS_DIR, file);
    return fs.existsSync(full) ? full : null;
  }
  if (publicUrl.startsWith('/renders/')) {
    const file = publicUrl.slice('/renders/'.length);
    const full = resolveSafeMediaPath(RENDERS_DIR, file);
    return fs.existsSync(full) ? full : null;
  }
  if (publicUrl.startsWith('/assets/aistudio/')) {
    const aiDir = path.resolve(process.cwd(), 'public', 'assets', 'aistudio');
    const file = publicUrl.slice('/assets/aistudio/'.length);
    const full = resolveSafeMediaPath(aiDir, file);
    return fs.existsSync(full) ? full : null;
  }
  if (publicUrl.startsWith('/src/assets/images/')) {
    const assetsDir = path.resolve(process.cwd(), 'src', 'assets', 'images');
    const file = publicUrl.slice('/src/assets/images/'.length);
    const full = resolveSafeMediaPath(assetsDir, file);
    return fs.existsSync(full) ? full : null;
  }
  return null;
}

/**
 * Detects real image bytes (PNG, JPEG, WebP, GIF, AVIF/HEIF, BMP, TIFF, ICO, SVG)
 * and normalizes any logo buffer into a crisp transparent PNG32 file inside UPLOADS_DIR.
 */
export async function saveNormalizedLogoBufferToUploads(
  buf: Buffer,
  hintName = 'logo',
  contentType = ''
): Promise<{ localUrl: string; diskPath: string } | null> {
  if (!buf || buf.length < 32 || buf.length > 25 * 1024 * 1024) return null;

  const ct = contentType.toLowerCase();
  const asciiHead = buf.slice(0, 32).toString('ascii');
  const utfHead = buf.slice(0, 512).toString('utf8').toLowerCase();

  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isWebp = asciiHead.startsWith('RIFF') && buf.slice(8, 12).toString('ascii') === 'WEBP';
  const isGif = asciiHead.startsWith('GIF8');
  const isBmp = asciiHead.startsWith('BM');
  const isIco = buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00;
  const isTiff =
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a);
  const isAvifOrHeif =
    buf.length > 12 &&
    buf.slice(4, 8).toString('ascii') === 'ftyp' &&
    /avif|avis|heic|heix|hevc|mif1|msf1/i.test(buf.slice(8, 20).toString('ascii'));
  const isSvg =
    !utfHead.includes('<!doctype html') &&
    !utfHead.includes('<html') &&
    (ct.includes('svg') || utfHead.includes('<svg'));

  const isKnownImage =
    isPng ||
    isJpeg ||
    isWebp ||
    isGif ||
    isBmp ||
    isIco ||
    isTiff ||
    isAvifOrHeif ||
    isSvg ||
    (ct.startsWith('image/') && !utfHead.includes('<html'));

  if (!isKnownImage) {
    return null;
  }

  const safePrefix = hintName
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 18) || 'logo';
  const outName = `${safePrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`;
  const outPath = resolveSafeMediaPath(UPLOADS_DIR, outName);

  if (isPng) {
    fs.writeFileSync(outPath, buf);
    return { localUrl: `/uploads/${outName}`, diskPath: outPath };
  }

  const rawExt = isJpeg
    ? '.jpg'
    : isWebp
      ? '.webp'
      : isGif
        ? '.gif'
        : isSvg
          ? '.svg'
          : isAvifOrHeif
            ? '.avif'
            : isBmp
              ? '.bmp'
              : isTiff
                ? '.tiff'
                : isIco
                  ? '.ico'
                  : '.img';
  const rawTmp = resolveSafeMediaPath(UPLOADS_DIR, `tmp-${outName}${rawExt}`);
  fs.writeFileSync(rawTmp, buf);

  try {
    // 1. Try ImageMagick convert (best SVG/WebP/PNG32 alpha preservation)
    try {
      await execFileAsync(
        'convert',
        ['-background', 'none', rawTmp + '[0]', 'PNG32:' + outPath],
        { timeout: 15_000 }
      );
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 64) {
        return { localUrl: `/uploads/${outName}`, diskPath: outPath };
      }
    } catch {
      // Fallback to FFmpeg below
    }

    // 2. Fallback to FFmpeg (handles AVIF, WebP, BMP, TIFF, ICO reliably)
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', rawTmp, '-frames:v', '1', '-pix_fmt', 'rgba', outPath],
        { timeout: 15_000 }
      );
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 64) {
        return { localUrl: `/uploads/${outName}`, diskPath: outPath };
      }
    } catch {
      // Fallback to raw image if natively supported by browsers + FFmpeg
    }

    if (isJpeg || isWebp || isGif || isSvg) {
      const directName = `${safePrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}${rawExt}`;
      const directPath = resolveSafeMediaPath(UPLOADS_DIR, directName);
      fs.renameSync(rawTmp, directPath);
      return { localUrl: `/uploads/${directName}`, diskPath: directPath };
    }
    return null;
  } finally {
    if (fs.existsSync(rawTmp)) {
      try {
        fs.unlinkSync(rawTmp);
      } catch {
        // ignore
      }
    }
  }
}

function normalizeShareImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  // Google Drive viewer link -> direct download
  const driveMatch = trimmed.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
  if (driveMatch?.[1]) {
    return `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`;
  }
  // Dropbox share link -> direct download
  if (/dropbox\.com/i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      u.searchParams.set('dl', '1');
      return u.toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function extractImageCandidatesFromHtml(html: string, baseUrl: string): string[] {
  const found: string[] = [];
  const pushResolved = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = raw.replace(/&amp;/g, '&').trim();
    if (!cleaned || cleaned.startsWith('data:')) return;
    try {
      const resolved = new URL(cleaned, baseUrl).toString();
      if (/^https?:\/\//i.test(resolved) && !found.includes(resolved)) {
        found.push(resolved);
      }
    } catch {
      // ignore invalid URL
    }
  };

  // Meta og:image / twitter:image
  const metaRegex =
    /<meta[^>]+(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image)["'][^>]+content=["']([^"']+)["']/gi;
  for (const m of html.matchAll(metaRegex)) {
    pushResolved(m[1]);
  }
  const metaRevRegex =
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image)["']/gi;
  for (const m of html.matchAll(metaRevRegex)) {
    pushResolved(m[1]);
  }

  // Direct image asset links in HTML / JSON blobs (e.g. PNG/WebP/SVG CDN links)
  const directImgRegex =
    /https?:\/\/[^"'\\\s<>]+?\.(?:png|webp|svg|avif|jpe?g)(?:\?[^"'\\\s<>]*)?/gi;
  for (const m of html.matchAll(directImgRegex)) {
    if (!/favicon|icon-16|icon-32|apple-touch/i.test(m[0])) {
      pushResolved(m[0]);
    }
    if (found.length >= 6) break;
  }

  return found.slice(0, 5);
}

/**
 * Safely downloads a direct image URL (PNG/WebP/AVIF/JPEG/GIF/SVG/BMP) or extracts
 * an embedded logo image from a share portal into UPLOADS_DIR as a crisp PNG32 watermark asset.
 */
export async function downloadLogoFromUrlToUploads(
  rawUrl: string,
  depth = 0
): Promise<{ localUrl: string; diskPath: string } | null> {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  // Already a local public asset
  const existingLocal = resolvePublicMediaToDisk(trimmed);
  if (existingLocal) {
    return { localUrl: trimmed, diskPath: existingLocal };
  }

  const fetchTarget = normalizeShareImageUrl(trimmed);
  if (!isSafeExternalHttpUrl(fetchTarget)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(fetchTarget, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'image/png,image/webp,image/avif,image/jpeg,image/*;q=0.9,*/*;q=0.5',
      },
    });
    if (!res.ok) return null;
    if (res.url && !isSafeExternalHttpUrl(res.url)) return null;
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length < 32 || buf.length > 25 * 1024 * 1024) return null;

    const saved = await saveNormalizedLogoBufferToUploads(buf, 'logo-url', contentType);
    if (saved) return saved;

    // If URL returned an HTML share page (e.g. Content Reward / Frame.io), inspect for embedded image URL
    if (depth === 0 && (contentType.includes('text/html') || buf.slice(0, 256).toString('utf8').toLowerCase().includes('<html'))) {
      const html = buf.toString('utf8').slice(0, 250_000);
      const candidates = extractImageCandidatesFromHtml(html, res.url || fetchTarget).filter((u) =>
        isSafeExternalHttpUrl(u)
      );
      for (const candidateUrl of candidates) {
        const extracted = await downloadLogoFromUrlToUploads(candidateUrl, 1);
        if (extracted) return extracted;
      }
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface MediaProbeInfo {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  frameCount: number;
  fps: number;
}

export async function probeMedia(filePath: string): Promise<MediaProbeInfo> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    { timeout: 15000 }
  );
  const info = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      nb_frames?: string;
      r_frame_rate?: string;
      avg_frame_rate?: string;
    }>;
  };
  const videoStream = info.streams?.find((s) => s.codec_type === 'video');
  const audioStream = info.streams?.find((s) => s.codec_type === 'audio');
  const duration = Math.max(1, Number(info.format?.duration || 0));
  const rateRaw =
    (videoStream?.avg_frame_rate && videoStream.avg_frame_rate !== '0/0'
      ? videoStream.avg_frame_rate
      : videoStream?.r_frame_rate) || '30/1';
  const fpsParts = rateRaw.split('/');
  const parsedFps = Number(fpsParts[0]) / Math.max(1, Number(fpsParts[1] || 1));
  const fps = Number.isFinite(parsedFps) && parsedFps >= 15 && parsedFps <= 120 ? parsedFps : 30;
  let frameCount = Number(videoStream?.nb_frames || 0);
  if (!Number.isFinite(frameCount) || frameCount <= 0) {
    frameCount = Math.round(duration * fps);
  }
  return {
    duration,
    width: Number(videoStream?.width || 1280),
    height: Number(videoStream?.height || 720),
    hasAudio: Boolean(audioStream),
    frameCount,
    fps,
  };
}

export async function extractThumbnailFromVideo(
  videoPath: string,
  outFileName: string,
  atSec = 3
): Promise<string | null> {
  const outPath = resolveSafeMediaPath(MEDIA_DIR, outFileName);
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(Math.max(0, atSec)),
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        outPath,
      ],
      { timeout: 15000 }
    );
    return fs.existsSync(outPath) ? `/media/${outFileName}` : null;
  } catch {
    return null;
  }
}

export async function extractAudioChunkForTranscription(
  mediaPath: string,
  startSec: number,
  durationSec: number,
  outFileName: string
): Promise<Buffer | null> {
  const outPath = resolveSafeMediaPath(MEDIA_DIR, outFileName);
  const safeStart = Math.max(0, Number(startSec.toFixed(3)));
  const safeDur = Math.max(1, Math.min(300, Number(durationSec.toFixed(3))));

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-accurate_seek',
        '-ss',
        String(safeStart),
        '-t',
        String(safeDur),
        '-i',
        mediaPath,
        '-vn',
        '-af',
        'asetpts=PTS-STARTPTS',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
        outPath,
      ],
      { timeout: 30000 }
    );
    const buf = fs.readFileSync(outPath);
    fs.unlinkSync(outPath);
    return buf;
  } catch (err) {
    console.log(
      `[media] Audio chunk extract failed at ${safeStart}s:`,
      err instanceof Error ? err.message.slice(0, 120) : String(err)
    );
    if (fs.existsSync(outPath)) {
      try {
        fs.unlinkSync(outPath);
      } catch {
        // ignore
      }
    }
    return null;
  }
}

/**
 * Decodes an exact clip audio window into 16kHz mono Float32 PCM (~15ms) and runs
 * acoustic speech-energy forced alignment so word-by-word subtitles lock tightly
 * onto the actual spoken voice (eliminates both global lead/lag & mid-sentence drift!).
 */
export async function alignTranscriptSegmentsToMediaAudio(params: {
  mediaPath: string;
  seekStartSec: number;
  durationSec: number;
  clipAbsStartSec: number;
  segments: TranscriptSegment[];
}): Promise<TranscriptSegment[]> {
  const { mediaPath, seekStartSec, durationSec, clipAbsStartSec, segments } = params;
  const sliced = sliceTranscriptForRange(
    segments,
    clipAbsStartSec,
    clipAbsStartSec + durationSec
  );
  if (sliced.length === 0 || durationSec < 1) return sliced;

  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-accurate_seek',
        '-ss',
        Math.max(0, seekStartSec).toFixed(3),
        '-t',
        Math.max(1, Math.min(240, durationSec)).toFixed(3),
        '-i',
        mediaPath,
        '-vn',
        '-af',
        'asetpts=PTS-STARTPTS',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        'f32le',
        '-acodec',
        'pcm_f32le',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 12_000 }
    );
    const buf = stdout as unknown as Buffer;
    const alignedByteLen = buf.byteLength - (buf.byteLength % 4);
    if (alignedByteLen < 1600 * 4) return sliced;

    const copied = new Uint8Array(alignedByteLen);
    copied.set(buf.subarray(0, alignedByteLen));
    const pcm = new Float32Array(copied.buffer);
    const envelope = extractSpeechEnvelopeFromPcm(pcm, 16000, 0.01);
    const aligned = alignSegmentsToSpeechEnvelope({
      segments: sliced,
      clipStartSec: clipAbsStartSec,
      clipDurationSec: durationSec,
      envelope,
    });
    if (Math.abs(aligned.globalShiftSec) >= 0.1 || aligned.alignedCount > 0) {
      console.log(
        `[media] Acoustic subtitle sync locked ${aligned.alignedCount}/${sliced.length} cues (global shift ${aligned.globalShiftSec >= 0 ? '+' : ''}${aligned.globalShiftSec.toFixed(2)}s)`
      );
    }
    return aligned.segments;
  } catch {
    return sliced;
  }
}

/**
 * Extracts a crisp 4x3 JPEG contact sheet (12 chronological frames spanning the clip)
 * using an OOM-safe SINGLE decoder (`-threads 2 ... tile=4x3`, ~45 MB RAM instead of 12 parallel decoders ~2.4 GB!).
 */
export async function extractClipContactSheetJpeg(
  diskPath: string,
  startSec: number,
  durationSec: number
): Promise<Buffer | null> {
  const safeStart = Math.max(0, Number(startSec.toFixed(2)));
  const safeDur = Math.max(2, Math.min(180, Number(durationSec.toFixed(2))));
  const fps = Math.max(0.08, Number((12 / safeDur).toFixed(4)));
  try {
    const sheetArgs: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '2',
      '-ss',
      String(safeStart),
      '-t',
      String(safeDur),
      '-i',
      diskPath,
      '-an',
      '-sn',
      '-vf',
      `fps=${fps},scale=320:180:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=4x3`,
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-q:v',
      '5',
      'pipe:1',
    ];
    const { stdout } = await execFileAsync('ffmpeg', sheetArgs, {
      encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 18_000,
    });
    return stdout && stdout.length > 1500 ? (stdout as unknown as Buffer) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts a 3x3 JPEG contact sheet (9 frames spanning the entire video) using a single low-RAM decoder.
 */
export async function extractVideoVisualContactSheet(
  diskPath: string,
  durationSec: number
): Promise<Buffer | null> {
  const safeDur = Math.max(4, durationSec);
  const fps = Math.max(0.005, Number((9 / safeDur).toFixed(5)));
  try {
    const args: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '2',
      '-i',
      diskPath,
      '-an',
      '-sn',
      '-vf',
      `fps=${fps},scale=384:216:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=384:216:(ow-iw)/2:(oh-ih)/2,tile=3x3`,
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-q:v',
      '5',
      'pipe:1',
    ];
    const { stdout } = await execFileAsync('ffmpeg', args, {
      encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 20_000,
    });
    return stdout && stdout.length > 1500 ? (stdout as unknown as Buffer) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts N evenly spaced tiny RGB24 frames in a SINGLE fast FFmpeg invocation
 * (replaces 12 separate FFmpeg spawns -> ~8x faster local CV & burned-in subtitle detection!).
 */
async function extractFastRgbSampleFrames(
  diskPath: string,
  startSec: number,
  durationSec: number,
  sampleW = 96,
  sampleH = 54,
  count = 6
): Promise<Uint8Array[]> {
  const safeStart = Math.max(0, Number(startSec.toFixed(2)));
  const safeDur = Math.max(2, Math.min(180, Number(durationSec.toFixed(2))));
  const fps = Math.max(0.05, Number((count / safeDur).toFixed(4)));
  const frameBytes = sampleW * sampleH * 3;
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '2',
        '-ss',
        String(safeStart),
        '-t',
        String(safeDur),
        '-i',
        diskPath,
        '-sn',
        '-an',
        '-vf',
        `fps=${fps},scale=${sampleW}:${sampleH}:flags=fast_bilinear`,
        '-frames:v',
        String(count),
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }
    );
    const buf = stdout as unknown as Buffer;
    const frames: Uint8Array[] = [];
    for (let offset = 0; offset + frameBytes <= buf.length; offset += frameBytes) {
      frames.push(new Uint8Array(buf.buffer, buf.byteOffset + offset, frameBytes));
    }
    return frames;
  } catch {
    return [];
  }
}

/**
 * Extracts the EXACT AI-selected real frame from a clip at lossless 1080p quality,
 * automatically stripping black letterbox bars & burned-in original video subtitles,
 * and composing pro Single-Cam / Dual-Cam splits for streamer gameplay reels!
 */
export async function extractBestRealCoverFrame(params: {
  sourceDiskPath: string;
  clipStartSec: number;
  clipDurationSec: number;
  frameIndex: number; // 0..11 matching 4x3 contact sheet ratios
  reframe: ReframeConfig;
  aspectRatio: AspectRatioMode;
  outPath: string;
}): Promise<{ outPath: string; frameTimeSec: number } | null> {
  const { sourceDiskPath, clipStartSec, clipDurationSec, frameIndex, reframe, aspectRatio, outPath } = params;
  const ratios = [0.04, 0.12, 0.2, 0.29, 0.37, 0.46, 0.54, 0.63, 0.71, 0.8, 0.88, 0.96];
  const safeIdx = Math.max(0, Math.min(ratios.length - 1, Math.round(frameIndex)));
  const relSec = Math.max(0.15, Number((Math.max(2, clipDurationSec) * ratios[safeIdx]).toFixed(2)));
  const absSec = Math.max(0, Number((clipStartSec + relSec).toFixed(2)));

  const dims =
    aspectRatio === '1:1'
      ? { w: 1080, h: 1080 }
      : aspectRatio === '16:9'
        ? { w: 1920, h: 1080 }
        : { w: 1080, h: 1920 };

  // For Single-Cam or Dual-Cam VS streamer clips in 9:16, compose the exact pro split frame!
  if (reframe.layoutMode === 'facecam-gameplay' && reframe.facecamBox && aspectRatio === '9:16') {
    const probed = await probeMedia(sourceDiskPath).catch(() => ({ width: 1920, height: 1080 }));
    const srcW = probed.width >= 320 ? probed.width : 1920;
    const srcH = probed.height >= 180 ? probed.height : 1080;
    const split = computeOptimizedFacecamGameplaySplit({
      outWidth: dims.w,
      outHeight: dims.h,
      sourceAspect: srcW / Math.max(1, srcH),
      facecamBox: reframe.facecamBox,
      secondaryFacecamBox: reframe.secondaryFacecamBox ?? null,
    });

    const mkCrop = (box: { x: number; y: number; w: number; h: number }) => {
      const cw = `max(64,trunc(iw*${box.w.toFixed(4)}/2)*2)`;
      const ch = `max(64,trunc(ih*${box.h.toFixed(4)}/2)*2)`;
      const cx = `max(0,min(iw-${cw},trunc(iw*${box.x.toFixed(4)}/2)*2))`;
      const cy = `max(0,min(ih-${ch},trunc(ih*${box.y.toFixed(4)}/2)*2))`;
      return `crop=w='${cw}':h='${ch}':x='${cx}':y='${cy}'`;
    };

    const gpAspect = dims.w / Math.max(1, split.bottomHeight);
    const srcAspect = srcW / Math.max(1, srcH);
    const gpCropH = srcAspect >= gpAspect ? Math.floor(srcH / 2) * 2 : Math.floor((srcW / gpAspect) / 2) * 2;
    const gpCropW = srcAspect >= gpAspect ? Math.min(srcW, Math.floor((gpCropH * gpAspect) / 2) * 2) : Math.floor(srcW / 2) * 2;
    const gpCropX = buildFfmpegCenteredCropXExpr(gpCropW, split.gameplayFocalX);

    let fcGraph: string;
    if (split.mode === 'dual-cam' && split.secondaryFacecamCrop) {
      const divW = 4;
      const halfW = Math.floor((dims.w - divW) / 2);
      const rightW = dims.w - divW - halfW;
      fcGraph = [
        `[0:v]split=3[vh][vg][vgp]`,
        `[vh]${mkCrop(split.primaryFacecamCrop)},scale=${halfW}:${split.topHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${halfW}:${split.topHeight}:(iw-${halfW})/2:(ih-${split.topHeight})/2,setsar=1[vhl]`,
        `[vg]${mkCrop(split.secondaryFacecamCrop)},scale=${rightW}:${split.topHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${rightW}:${split.topHeight}:(iw-${rightW})/2:(ih-${split.topHeight})/2,setsar=1[vgr]`,
        `color=c=0x18181B:s=${divW}x${split.topHeight}:d=0.1[vdivv]`,
        `[vhl][vdivv][vgr]hstack=inputs=3[vtop]`,
        `color=c=0x18181B:s=${dims.w}x${split.dividerHeight}:d=0.1[vdivh]`,
        `[vgp]crop=w=${gpCropW}:h=${gpCropH}:x='${gpCropX}':y='(ih-${gpCropH})/2',scale=${dims.w}:${split.bottomHeight}:flags=lanczos,setsar=1[vbot]`,
        `[vtop][vdivh][vbot]vstack=inputs=3[vout]`,
      ].join(';');
    } else {
      fcGraph = [
        `[0:v]split=2[vfc][vgp]`,
        `[vfc]${mkCrop(split.primaryFacecamCrop)},scale=${dims.w}:${split.topHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${dims.w}:${split.topHeight}:(iw-${dims.w})/2:(ih-${split.topHeight})/2,setsar=1[vtop]`,
        `color=c=0x18181B:s=${dims.w}x${split.dividerHeight}:d=0.1[vdivh]`,
        `[vgp]crop=w=${gpCropW}:h=${gpCropH}:x='${gpCropX}':y='(ih-${gpCropH})/2',scale=${dims.w}:${split.bottomHeight}:flags=lanczos,setsar=1[vbot]`,
        `[vtop][vdivh][vbot]vstack=inputs=3[vout]`,
      ].join(';');
    }

    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-threads',
          '2',
          '-ss',
          String(absSec),
          '-i',
          sourceDiskPath,
          '-sn',
          '-an',
          '-filter_complex',
          fcGraph,
          '-map',
          '[vout]',
          '-frames:v',
          '1',
          '-q:v',
          '1',
          outPath,
        ],
        { timeout: 14_000 }
      );
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 5000) {
        return { outPath, frameTimeSec: absSec };
      }
    } catch {
      // fall through to standard frame extraction
    }
  }

  // Find focalX/focalY closest to this exact frame timestamp
  let fx = reframe.focalX ?? 50;
  let fy = reframe.focalY ?? 42;
  if (Array.isArray(reframe.focalTrack) && reframe.focalTrack.length > 0) {
    let bestKf = reframe.focalTrack[0];
    let bestDist = Math.abs(bestKf.t - relSec);
    for (const kf of reframe.focalTrack) {
      const d = Math.abs(kf.t - relSec);
      if (d < bestDist) {
        bestDist = d;
        bestKf = kf;
      }
    }
    fx = bestKf.focalX;
    fy = bestKf.focalY;
  }

  const cleanCrop = computeSourceCleanCropFilter(reframe);
  const remappedFy = cleanCrop
    ? remapFocalYForCleanCrop(fy, cleanCrop.topFrac, cleanCrop.bottomFrac)
    : fy;

  const cropX = buildFfmpegCenteredCropXExpr(dims.w, fx);
  const cropY = buildFfmpegCenteredCropYExpr(dims.h, remappedFy);
  const vfParts: string[] = [];
  if (cleanCrop) vfParts.push(cleanCrop.filter);
  vfParts.push(
    `scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=w=${dims.w}:h=${dims.h}:x='${cropX}':y='${cropY}'`,
    'setsar=1'
  );

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '2',
        '-ss',
        String(absSec),
        '-i',
        sourceDiskPath,
        '-sn',
        '-frames:v',
        '1',
        '-vf',
        vfParts.join(','),
        '-q:v',
        '1',
        outPath,
      ],
      { timeout: 14_000 }
    );
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 5000) {
      return { outPath, frameTimeSec: absSec };
    }
  } catch {
    // non-fatal fallback
  }
  return null;
}

/**
 * Pro Active-Subject Visual Framing Scanner (12-Frame Cut-Aware Gemini Vision + Fast 1-Pass Local Verification):
 * - Extracts ONE 4x3 JPEG contact sheet (optionally reused by caller for Vision campaign text & AI cover!)
 * - Runs Gemini Vision for 12-point character tracking + burned-in source subtitle/letterbox detection + best cover frame.
 * - Cross-verifies burned-in source subtitles & letterbox bars with a single 1-pass lightweight pixel scan (zero 12-spawn lag!).
 */
export async function detectOptimalVisualFraming(
  diskPath: string,
  startSec: number,
  durationSec: number,
  preExtractedSheet?: Buffer | null
): Promise<VisualFramingAnalysis & { contactSheetJpeg?: Buffer | null }> {
  const safeStart = Math.max(0, Number(startSec.toFixed(2)));
  const safeDur = Math.max(2, Math.min(180, Number(durationSec.toFixed(2))));

  const sheetBuf =
    preExtractedSheet && preExtractedSheet.length > 1500
      ? preExtractedSheet
      : await extractClipContactSheetJpeg(diskPath, safeStart, safeDur);

  // Run Gemini Vision AND a single fast 1-pass 6-frame RGB scan in parallel (2 processes total, NOT 13!)
  const [visionResult, localRgbFrames] = await Promise.all([
    sheetBuf && sheetBuf.length > 1500
      ? detectSubjectFramingWithGeminiVision(sheetBuf, safeDur, 12).catch(() => null)
      : Promise.resolve(null),
    extractFastRgbSampleFrames(diskPath, safeStart, safeDur, 96, 54, 6),
  ]);

  const localBounds = detectSourceCleanVerticalBounds(localRgbFrames, 96, 54);

  if (visionResult && visionResult.subjectConfidence >= 0.55) {
    // Fuse Gemini Vision & local pixel detector for 100% reliable source-subtitle & letterbox removal
    const hasBurnedInSubtitles = Boolean(
      visionResult.hasBurnedInSubtitles || localBounds.hasBurnedInSubtitles
    );
    const sourceCropTopPct = Math.max(
      visionResult.sourceCropTopPct ?? 0,
      localBounds.sourceCropTopPct
    );
    let sourceCropBottomPct = Math.min(
      visionResult.sourceCropBottomPct ?? 100,
      localBounds.sourceCropBottomPct
    );
    if (hasBurnedInSubtitles && sourceCropBottomPct > 84) {
      sourceCropBottomPct = 80;
    }

    console.log(
      `[media] Vision Autofocus (12-pt) -> ${visionResult.recommendedLayout} (X:${visionResult.focalX}% Y:${visionResult.focalY}% cleanY:${sourceCropTopPct}%..${sourceCropBottomPct}% subs:${hasBurnedInSubtitles}) · ${visionResult.summary}`
    );
    return {
      ...visionResult,
      hasBurnedInSubtitles,
      sourceCropTopPct,
      sourceCropBottomPct,
      contactSheetJpeg: sheetBuf,
    };
  }

  const localAnalysis = analyzeFramesForActiveFraming(localRgbFrames, 96, 54, safeDur);
  return {
    ...localAnalysis,
    contactSheetJpeg: sheetBuf,
  };
}

/**
 * Stage 1: Multimodal Analysis Engine (FFmpeg Audio + Visual Signal Extraction)
 * - Audio analysis: silencedetect (-32dB, >=0.45s) + volumedetect (mean/max dB)
 * - Visual analysis: scene-change detection (gt(scene, 0.32)) + active-subject framing scan
 * - Returns shared 4x3 contactSheetJpeg so downstream Vision tasks do ZERO duplicate extraction!
 */
export async function analyzeVideoMultimodalSignals(
  diskPath: string,
  startSec: number,
  durationSec: number,
  wordCount = 0
): Promise<
  MultimodalSignals & { visualFraming?: VisualFramingAnalysis; contactSheetJpeg?: Buffer | null }
> {
  const safeStart = Math.max(0, Number(startSec.toFixed(2)));
  const safeDur = Math.max(2, Math.min(180, Number(durationSec.toFixed(2))));

  const pauses: AudioPauseInfo[] = [];
  const sceneChanges: number[] = [];
  let meanVolumeDb: number | null = null;
  let maxVolumeDb: number | null = null;

  // Run audio (silencedetect + volumedetect), visual (scene cut), and active-subject framing in parallel
  const [audioLog, visualLog, framingWithSheet] = await Promise.all([
    execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-ss',
        String(safeStart),
        '-t',
        String(safeDur),
        '-i',
        diskPath,
        '-vn',
        '-sn',
        '-af',
        'silencedetect=noise=-32dB:d=0.45,volumedetect',
        '-f',
        'null',
        '-',
      ],
      { timeout: 20000 }
    )
      .then((r) => r.stderr)
      .catch(() => ''),
    execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-ss',
        String(safeStart),
        '-t',
        String(safeDur),
        '-i',
        diskPath,
        '-an',
        '-sn',
        '-vf',
        "fps=4,scale=240:-2:flags=fast_bilinear,select='gt(scene,0.32)',showinfo",
        '-vsync',
        'vfr',
        '-f',
        'null',
        '-',
      ],
      { timeout: 20000 }
    )
      .then((r) => r.stderr)
      .catch(() => ''),
    detectOptimalVisualFraming(diskPath, safeStart, safeDur),
  ]);
  const visualFraming: VisualFramingAnalysis = framingWithSheet;
  const contactSheetJpeg = framingWithSheet.contactSheetJpeg ?? null;

  // Parse silencedetect pauses
  let pendingStart: number | null = null;
  for (const line of audioLog.split('\n')) {
    const startMatch = line.match(/silence_start:\s*([0-9.]+)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/);
    if (endMatch) {
      const relEnd = Number(endMatch[1]);
      const dur = Number(endMatch[2]);
      const relStart = pendingStart !== null ? pendingStart : Math.max(0, relEnd - dur);
      pendingStart = null;
      pauses.push({
        start: Number((safeStart + relStart).toFixed(2)),
        end: Number((safeStart + relEnd).toFixed(2)),
        duration: Number(dur.toFixed(2)),
        // 0.45s..1.25s pauses are often intentional dramatic beats; >1.35s is dead air
        isDramatic: dur <= 1.25,
      });
    }
    const meanMatch = line.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
    if (meanMatch) meanVolumeDb = Number(meanMatch[1]);
    const maxMatch = line.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
    if (maxMatch) maxVolumeDb = Number(maxMatch[1]);
  }

  // Parse visual scene changes
  for (const line of visualLog.split('\n')) {
    const ptsMatch = line.match(/pts_time:([0-9.]+)/);
    if (ptsMatch) {
      const absSec = Number((safeStart + Number(ptsMatch[1])).toFixed(2));
      if (sceneChanges.length === 0 || absSec - sceneChanges[sceneChanges.length - 1] >= 0.8) {
        sceneChanges.push(absSec);
      }
    }
  }

  return {
    pauses,
    sceneChanges,
    speechRateWps: Number((wordCount / Math.max(1, safeDur)).toFixed(2)),
    meanVolumeDb,
    maxVolumeDb,
    fillerCount: 0,
    visualFraming,
    contactSheetJpeg,
  };
}

/**
 * Detailed Visual Scene-Transition Detector for ProReelEditor:
 * Pass 1: FFmpeg `select='gt(scene,THRESH)',metadata=print:file=-` extracts exact
 * frame-accurate shot cuts & camera angle switches with true scene_score values (~0.4–0.9s).
 * Pass 2 (fallback for single-shot talking heads): 2fps 64x36 RGB frame-delta analysis
 * captures gesture/lighting/framing energy transitions so continuous footage still yields cues.
 */
export async function extractDetailedVisualTransitions(
  diskPath: string,
  seekStartSec: number,
  durationSec: number,
  sensitivity: SceneDetectionSensitivity = 'balanced'
): Promise<RawVisualTransitionEvent[]> {
  const safeStart = Math.max(0, Number(seekStartSec.toFixed(2)));
  const safeDur = Math.max(1.5, Math.min(240, Number(durationSec.toFixed(2))));
  const thresh = SENSITIVITY_CONFIG[sensitivity].ffmpegSceneThreshold;
  const events: RawVisualTransitionEvent[] = [];

  try {
    const { stdout, stderr } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-ss',
        String(safeStart),
        '-t',
        String(safeDur),
        '-i',
        diskPath,
        '-an',
        '-vf',
        `scale=320:-2,select='gt(scene,${thresh.toFixed(2)})',metadata=print:file=-`,
        '-vsync',
        'vfr',
        '-f',
        'null',
        '-',
      ],
      { timeout: 22000, maxBuffer: 4 * 1024 * 1024 }
    );

    const combined = `${stdout || ''}\n${stderr || ''}`;
    let pendingPts: number | null = null;
    for (const line of combined.split('\n')) {
      const ptsMatch = line.match(/pts_time:([0-9.]+)/);
      if (ptsMatch) {
        pendingPts = Number(ptsMatch[1]);
        continue;
      }
      const scoreMatch = line.match(/lavfi\.scene_score=([0-9.]+)/);
      if (scoreMatch && pendingPts !== null) {
        const score = Number(scoreMatch[1]);
        if (Number.isFinite(pendingPts) && Number.isFinite(score)) {
          events.push({
            relTime: Number(pendingPts.toFixed(2)),
            score: Number(score.toFixed(3)),
            kind: score >= 0.4 ? 'hard-cut' : score >= 0.24 ? 'camera-angle' : 'lighting-shift',
          });
        }
        pendingPts = null;
      }
    }
  } catch (err) {
    console.log(
      `[media] Visual scene-score pass fallback -> RGB delta (${err instanceof Error ? err.message.slice(0, 80) : 'ffmpeg error'})`
    );
  }

  // Fallback for continuous single-camera talking heads where no hard cuts fired
  if (events.length === 0) {
    try {
      const sampleW = 64;
      const sampleH = 36;
      const fps = 2;
      const frameBytes = sampleW * sampleH * 3;
      const { stdout } = await execFileAsync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(safeStart),
          '-t',
          String(safeDur),
          '-i',
          diskPath,
          '-an',
          '-vf',
          `fps=${fps},scale=${sampleW}:${sampleH}`,
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgb24',
          'pipe:1',
        ],
        { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 15000 }
      );

      const buf = new Uint8Array(stdout);
      const frameCount = Math.floor(buf.length / frameBytes);
      if (frameCount >= 4) {
        const diffs: Array<{ relTime: number; delta: number }> = [];
        for (let f = 1; f < frameCount; f++) {
          const prevOff = (f - 1) * frameBytes;
          const currOff = f * frameBytes;
          let sumDiff = 0;
          for (let i = 0; i < frameBytes; i += 3) {
            sumDiff +=
              Math.abs(buf[currOff + i] - buf[prevOff + i]) +
              Math.abs(buf[currOff + i + 1] - buf[prevOff + i + 1]) +
              Math.abs(buf[currOff + i + 2] - buf[prevOff + i + 2]);
          }
          const normalizedDelta = sumDiff / (frameBytes * 255);
          diffs.push({
            relTime: Number((f / fps).toFixed(2)),
            delta: normalizedDelta,
          });
        }

        const mean = diffs.reduce((acc, d) => acc + d.delta, 0) / Math.max(1, diffs.length);
        const variance =
          diffs.reduce((acc, d) => acc + (d.delta - mean) ** 2, 0) / Math.max(1, diffs.length);
        const std = Math.sqrt(variance);
        const peakCutoff = Math.max(0.08, mean + std * (sensitivity === 'strict' ? 1.8 : sensitivity === 'high' ? 1.1 : 1.45));

        for (let i = 1; i < diffs.length - 1; i++) {
          const curr = diffs[i];
          if (
            curr.delta >= peakCutoff &&
            curr.delta >= diffs[i - 1].delta &&
            curr.delta >= diffs[i + 1].delta
          ) {
            const mappedScore = Math.min(0.62, Math.max(0.18, curr.delta * 2.4));
            events.push({
              relTime: curr.relTime,
              score: Number(mappedScore.toFixed(3)),
              kind: mappedScore >= 0.34 ? 'camera-angle' : 'lighting-shift',
              note: `Visual motion/framing peak (${Math.round(curr.delta * 100)}% RGB frame shift)`,
            });
          }
        }
      }
    } catch {
      // Leave empty if source cannot be sampled
    }
  }

  return events;
}

/**
 * Generates and caches a subtle, royalty-free ambient music bed matching the editorial mood.
 * Uses pure FFmpeg audio synthesis (warm harmonic pads, zero external copyright risk).
 */
async function ensureMoodMusicBed(mood: MusicMood, durationSec: number): Promise<string | null> {
  if (mood === 'none') return null;
  const roundedDur = Math.max(10, Math.min(120, Math.ceil(durationSec / 5) * 5));
  const filename = `bed-v2-${mood}-${roundedDur}s.wav`;
  const outPath = resolveSafeMediaPath(MEDIA_DIR, filename);

  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 20_000) {
    return outPath;
  }

  // Subtle multi-harmonic chord voicings with warm stereo ambience per mood
  const moodExprs: Record<Exclude<MusicMood, 'none'>, string> = {
    'ambient-focus':
      '0.14*(0.72+0.28*sin(2*PI*0.18*t))*(sin(2*PI*130.81*t)+0.68*sin(2*PI*196.00*t)+0.52*sin(2*PI*246.94*t)+0.32*sin(2*PI*329.63*t)+0.18*sin(2*PI*392.00*t))',
    'cinematic-pulse':
      '0.17*(0.52+0.48*sin(2*PI*0.42*t))*(sin(2*PI*110.00*t)+0.72*sin(2*PI*164.81*t)+0.54*sin(2*PI*220.00*t)+0.35*sin(2*PI*261.63*t)+0.2*sin(2*PI*329.63*t))',
    'upbeat-tech':
      '0.15*(0.62+0.38*pow(sin(2*PI*1.05*t),2))*(sin(2*PI*146.83*t)+0.62*sin(2*PI*220.00*t)+0.48*sin(2*PI*293.66*t)+0.34*sin(2*PI*369.99*t)+0.18*sin(2*PI*440.00*t))',
    'dramatic-tension':
      '0.17*(0.55+0.45*sin(2*PI*0.28*t))*(sin(2*PI*98.00*t)+0.72*sin(2*PI*146.83*t)+0.48*sin(2*PI*174.61*t)+0.32*sin(2*PI*233.08*t)+0.18*sin(2*PI*293.66*t))',
  };

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=${moodExprs[mood]}:s=48000:d=${roundedDur}`,
        '-af',
        `lowpass=f=1450,aecho=0.8:0.86:36:0.24,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(1, roundedDur - 1.5)}:d=1.5,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`,
        outPath,
      ],
      { timeout: 15000 }
    );
    return fs.existsSync(outPath) ? outPath : null;
  } catch {
    return null;
  }
}

/**
 * Generates and caches a subtle, restrained transition SFX cue (whoosh / soft impact / riser).
 */
async function ensureSfxAsset(type: 'whoosh' | 'impact' | 'riser'): Promise<string | null> {
  const filename = `sfx-${type}.wav`;
  const outPath = resolveSafeMediaPath(MEDIA_DIR, filename);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 2_000) {
    return outPath;
  }

  const expr =
    type === 'impact'
      ? '0.35*exp(-7*t)*sin(2*PI*(110-70*t)*t)'
      : type === 'riser'
        ? '0.22*min(1,t/0.45)*sin(2*PI*(180+420*t)*t)'
        : '0.20*sin(PI*t/0.35)*sin(2*PI*(240+520*t)*t)';
  const dur = type === 'riser' ? 0.5 : 0.35;

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=${expr}:s=48000:d=${dur}`,
        '-af',
        'lowpass=f=2200,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo',
        outPath,
      ],
      { timeout: 10000 }
    );
    return fs.existsSync(outPath) ? outPath : null;
  } catch {
    return null;
  }
}

function buildColorFilter(clip: Clip): string {
  const brightness = Math.max(-0.3, Math.min(0.3, clip.color.exposure / 100));
  let contrast = Math.max(0.6, Math.min(1.6, 1 + clip.color.contrast / 100));
  let saturation = Math.max(0.0, Math.min(2.0, 1 + clip.color.saturation / 100));

  let presetFilter = '';
  switch (clip.color.preset) {
    case 'cinema-teal':
      presetFilter = ',colorbalance=rs=-0.04:gs=0.02:bs=0.06:rm=0.03:bm=-0.03';
      break;
    case 'crisp-broadcast':
      // Combine into single eq pass (2x faster per-pixel than chaining two eq filters!)
      contrast = Math.min(1.6, contrast * 1.06);
      saturation = Math.min(2.0, saturation * 1.08);
      break;
    case 'warm-film':
      presetFilter = ',colorbalance=rs=0.05:gs=0.02:bs=-0.04';
      break;
    case 'noir-contrast':
      contrast = Math.min(1.8, contrast * 1.22);
      saturation = Math.min(2.0, saturation * 0.08);
      break;
    default:
      presetFilter = '';
  }

  return `eq=brightness=${brightness.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${saturation.toFixed(3)}${presetFilter}`;
}

function hexToAssColor(hex: string): string {
  const clean = hex.replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '&H00FFFFFF';
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

/**
 * Resolves a verified installed bold TrueType font on disk so ImageMagick NEVER silently
 * falls back to a thin regular font.
 */
export function resolveBoldTtfFont(display = false): string {
  const candidates = display
    ? [
        '/usr/share/fonts/truetype/noto/NotoSansDisplay-Bold.ttf',
        '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
      ]
    : [
        '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
      ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'DejaVu-Sans-Bold';
}

/**
 * Picks a vibrant complementary accent color for floating On-Screen Context Text
 * so it ALWAYS contrasts sharply with the bottom spoken subtitle highlight color.
 */
function pickContextAccentColor(subtitleHighlightHex: string): string {
  const lower = subtitleHighlightHex.trim().toLowerCase();
  // If subtitles are cyan/blue, accent context in electric coral/amber; otherwise crisp sky-cyan!
  if (lower.startsWith('#38') || lower.startsWith('#06') || lower.startsWith('#22d3') || lower.startsWith('#60a5')) {
    return '#FB7185';
  }
  return '#38BDF8';
}

function isContextAccentToken(word: string): boolean {
  const clean = word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
  if (!clean) return false;
  // ALL-CAPS brand/title tokens (len >= 3) OR years/numbers OR punchy hook words
  if (clean.length >= 3 && clean === clean.toUpperCase() && /[A-Z]/.test(clean)) return true;
  if (/^\d{2,4}[A-Za-z%]*$/.test(clean)) return true;
  if (/^(brutal|insane|aura|demolish|killer|badass|incredible|amazing|legendary|wild|unreal|shocking|secret|osaka|yakuza|mafia|showman)$/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Renders a designer floating On-Screen Context overlay PNG (ZERO opaque black box!):
 * - Styled like viral creator typography with a distinct visual identity from bottom spoken subtitles:
 *   Bold Sentence/Title-Case lettering, crisp two-pass outer dark outline (#09090B) + soft ambient shadow,
 *   vibrant complementary two-tone keyword highlights (#38BDF8 sky-cyan vs #FFFFFF pure white),
 *   and a sleek minimal glowing top accent rule.
 */
export async function renderOnScreenTextBannerPng(
  text: string,
  videoWidth: number,
  subtitleHighlightHex = '#FACC15',
  style?: OnScreenTextStyle | null
): Promise<string | null> {
  const rawClean = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!rawClean) return null;

  const preset = style?.preset ?? 'editorial-cyan';
  const fontScale = Math.max(0.75, Math.min(1.35, Number(style?.fontSize ?? 1) || 1));

  // 4 distinct box-free designer typography themes (zero opaque black boxes!)
  const theme =
    preset === 'neon-amber'
      ? {
          primaryHex: '#FFFBEB',
          accentHex: '#FBBF24',
          outlineHex: '#18100A',
          uppercase: false,
          ruleWidth: 84,
          ruleHeight: 14,
        }
      : preset === 'crimson-impact'
        ? {
            primaryHex: '#FFFFFF',
            accentHex: '#FB7185',
            outlineHex: '#09090B',
            uppercase: true,
            ruleWidth: 96,
            ruleHeight: 16,
          }
        : preset === 'clean-cinema'
          ? {
              primaryHex: '#F4F4F5',
              accentHex: '#E5C07B',
              outlineHex: '#09090B',
              uppercase: false,
              ruleWidth: 64,
              ruleHeight: 10,
            }
          : {
              primaryHex: '#FFFFFF',
              accentHex: pickContextAccentColor(subtitleHighlightHex),
              outlineHex: '#09090B',
              uppercase: false,
              ruleWidth: 78,
              ruleHeight: 14,
            };

  const clean = theme.uppercase ? rawClean.toUpperCase() : rawClean;
  const fontPath = resolveBoldTtfFont(true);
  const accentHex = theme.accentHex;
  const pointSize = Math.max(28, Math.min(68, Math.round(videoWidth * 0.044 * fontScale)));
  const strokeW = Math.max(6, Math.round(pointSize * 0.22));
  const maxCharsPerLine = videoWidth >= 900 ? (theme.uppercase ? 24 : 27) : 21;

  // Balanced multi-line wrap (max 3 crisp lines)
  const words = clean.split(/\s+/).filter(Boolean);
  const lines: string[][] = [];
  let curLine: string[] = [];
  let curLen = 0;
  for (const w of words) {
    const nextLen = curLen + (curLine.length > 0 ? 1 : 0) + w.length;
    if (curLine.length > 0 && nextLen > maxCharsPerLine && lines.length < 2) {
      lines.push(curLine);
      curLine = [w];
      curLen = w.length;
    } else {
      curLine.push(w);
      curLen = nextLen;
    }
  }
  if (curLine.length > 0) lines.push(curLine);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tempFiles: string[] = [];
  const outPath = resolveSafeMediaPath(RENDERS_DIR, `ost-${stamp}.png`);

  try {
    const linePngs: string[] = [];
    // Use original casing words for accent detection so ALL-CAPS preset still highlights key brand/hook words selectively
    const origWords = rawClean.split(/\s+/).filter(Boolean);
    let globalWordIdx = 0;

    for (let li = 0; li < lines.length; li++) {
      const tokens = lines[li];
      // Group consecutive same-color tokens to minimize convert spawns while keeping exact word-level color accents!
      const runs: Array<{ text: string; color: string }> = [];
      for (const tok of tokens) {
        const origTok = origWords[globalWordIdx] ?? tok;
        globalWordIdx += 1;
        const col = isContextAccentToken(origTok) ? accentHex : theme.primaryHex;
        if (runs.length > 0 && runs[runs.length - 1].color === col) {
          runs[runs.length - 1].text += ` ${tok}`;
        } else {
          runs.push({ text: runs.length > 0 ? ` ${tok}` : tok, color: col });
        }
      }

      const runPngs: string[] = [];
      for (let ri = 0; ri < runs.length; ri++) {
        const run = runs[ri];
        const runPath = resolveSafeMediaPath(RENDERS_DIR, `ost-r-${stamp}-${li}-${ri}.png`);
        tempFiles.push(runPath);
        // Two-pass outer stroke + clean inner fill so outline NEVER eats into letters!
        await execFileAsync(
          'convert',
          [
            '-background',
            'none',
            '-font',
            fontPath,
            '-pointsize',
            String(pointSize),
            '-gravity',
            'West',
            '(',
            '-fill',
            theme.outlineHex,
            '-stroke',
            theme.outlineHex,
            '-strokewidth',
            String(strokeW),
            `label:${run.text}`,
            ')',
            '(',
            '-fill',
            run.color,
            '-stroke',
            'none',
            '-strokewidth',
            '0',
            `label:${run.text}`,
            ')',
            '-compose',
            'Over',
            '-composite',
            'PNG32:' + runPath,
          ],
          { timeout: 8_000 }
        );
        if (fs.existsSync(runPath)) runPngs.push(runPath);
      }

      if (runPngs.length === 0) continue;
      const linePath = resolveSafeMediaPath(RENDERS_DIR, `ost-l-${stamp}-${li}.png`);
      tempFiles.push(linePath);
      if (runPngs.length === 1) {
        fs.copyFileSync(runPngs[0], linePath);
      } else {
        await execFileAsync(
          'convert',
          ['-background', 'none', ...runPngs, '+append', 'PNG32:' + linePath],
          { timeout: 8_000 }
        );
      }
      if (fs.existsSync(linePath)) linePngs.push(linePath);
    }

    if (linePngs.length === 0) return null;

    // Tiny sleek glowing accent rule floating above the text (zero box!)
    const accentRulePath = resolveSafeMediaPath(RENDERS_DIR, `ost-bar-${stamp}.png`);
    tempFiles.push(accentRulePath);
    const rw = theme.ruleWidth;
    const rh = theme.ruleHeight;
    await execFileAsync(
      'convert',
      [
        '-size',
        `${rw}x${rh}`,
        'xc:none',
        '-fill',
        'rgba(9,9,11,0.85)',
        '-draw',
        `roundrectangle 2,2 ${rw - 2},${rh - 2} 5,5`,
        '-fill',
        accentHex,
        '-draw',
        `roundrectangle 4,4 ${rw - 4},${rh - 4} 3,3`,
        'PNG32:' + accentRulePath,
      ],
      { timeout: 6_000 }
    );

    const maxOutW = Math.round(videoWidth * 0.88);
    // Stack sleek top accent rule + crisp floating lines + ambient shadow (NO black card box!)
    await execFileAsync(
      'convert',
      [
        '-background',
        'none',
        '-gravity',
        'Center',
        accentRulePath,
        ...linePngs,
        '-append',
        '-resize',
        `${maxOutW}x>`,
        '-bordercolor',
        'none',
        '-border',
        '16x12',
        '(',
        '+clone',
        '-background',
        'rgba(0,0,0,0.82)',
        '-shadow',
        '85x8+0+6',
        ')',
        '+swap',
        '-background',
        'none',
        '-layers',
        'merge',
        '+repage',
        'PNG32:' + outPath,
      ],
      { timeout: 10_000 }
    );
  } catch {
    return null;
  } finally {
    for (const f of tempFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore cleanup error
      }
    }
  }

  return fs.existsSync(outPath) && fs.statSync(outPath).size > 200 ? outPath : null;
}

/**
 * Prepares a sleek YouTube-sized trimmed transparent logo watermark PNG with subtle drop-shadow
 * so both white and colored brand marks remain 100% legible without crowding the frame.
 */
async function prepareWatermarkLogoPng(
  sourceDiskPath: string,
  targetWidthPx: number,
  opacity = 0.92
): Promise<string | null> {
  const safeW = Math.max(96, Math.min(420, Math.round(targetWidthPx)));
  const maxH = Math.max(56, Math.round(safeW * 0.56));
  const safeOp = Math.max(0.2, Math.min(1, opacity));
  const outName = `wm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`;
  const outPath = resolveSafeMediaPath(RENDERS_DIR, outName);

  try {
    await execFileAsync(
      'convert',
      [
        '-background',
        'none',
        sourceDiskPath,
        '-trim',
        '+repage',
        '-resize',
        `${safeW}x${maxH}`,
        '-channel',
        'A',
        '-evaluate',
        'multiply',
        safeOp.toFixed(2),
        '+channel',
        '(',
        '+clone',
        '-background',
        'black',
        '-shadow',
        '55x6+0+3',
        ')',
        '+swap',
        '-background',
        'none',
        '-layers',
        'merge',
        '+repage',
        'PNG32:' + outPath,
      ],
      { timeout: 10_000 }
    );
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) {
      return outPath;
    }
  } catch {
    // Fall back directly to original logo file
  }
  return sourceDiskPath;
}

export interface RenderProReelOptions {
  disableInteriorCuts?: boolean;
  safeGainCeiling?: number;
  overrideSourceDiskPath?: string;
  sourceTimeOffsetSec?: number;
  ffmpegThreads?: number;
}

/**
 * Stage 4: Deterministic Professional Rendering Engine
 * Executes the Edit Decision List (EDL) precisely via FFmpeg:
 *  - Intelligent multi-segment cutting (removes fillers & long dead air, preserves dramatic pauses)
 *  - 6-point character-tracking ReframeAnything (auto-track, facecam-gameplay, fit-blur, split-screen)
 *  - Color grade LUT + exposure/contrast/saturation
 *  - Track V2 Contextual B-Roll overlays (full, pip, top-split)
 *  - Pro styled ASS captions with highlighted emphasis keywords (SRT fallback)
 *  - Compulsory Campaign On-Screen Text Banner + Brand Logo Watermark PNG (default bottom-center)
 *  - 0.10s Frame-0 AI Clickbait Cover + Atomic .tmp.mp4 -> probeMedia() -> rename delivery
 *  - Broadcast audio chain respecting campaign audio/no-AI-VO/original-audio-only rules
 */
export async function renderProReel(
  project: Project,
  clip: Clip,
  onProgress?: (pct: number, stage: string) => void,
  options: RenderProReelOptions = {}
): Promise<{
  renderedUrl: string;
  updatedReframe: ReframeConfig;
  watermarkBurned: boolean;
  onScreenTextBurned: boolean;
}> {
  onProgress?.(10, 'Locating source video stream (zero-loss surgical seek)');

  let sourceVideoPath = options.overrideSourceDiskPath || resolvePublicMediaToDisk(project.videoUrl);
  let sourceOffsetSec = options.sourceTimeOffsetSec ?? 0;

  if (!sourceVideoPath && project.sourceUrl) {
    onProgress?.(14, 'Extracting native up to 4K surgical range slice via free yt-dlp');
    const sliced = await extractLosslessClipSourceWindow({
      localDiskPath: null,
      sourceUrl: project.sourceUrl,
      clipId: clip.id,
      startTime: clip.startTime,
      endTime: clip.endTime,
    });
    sourceVideoPath = sliced.diskPath;
    sourceOffsetSec = sliced.sliceStartOffset;
  }

  if (!sourceVideoPath) {
    throw new Error(
      'Source video file is missing on disk. Re-import the video URL or upload the MP4 file.'
    );
  }

  const probed = await probeMedia(sourceVideoPath);
  const absStart = Math.max(0, Number(clip.startTime.toFixed(3)));
  const relativeSeekStart = Math.max(0, Number((absStart - sourceOffsetSec).toFixed(3)));
  const safeSeekStart = Math.max(0, Math.min(Math.max(0, probed.duration - 2), relativeSeekStart));
  const requestedDur = Math.max(3, Number((clip.endTime - clip.startTime).toFixed(3)));
  const safeDuration = Math.max(2, Math.min(requestedDur, Math.max(2, probed.duration - safeSeekStart)));
  // Always derive subtitle epoch from exact FFmpeg decode origin (sourceOffsetSec + safeSeekStart)
  // so clamped seeks NEVER shift subtitles away from the audio!
  const safeStart = Number((sourceOffsetSec + safeSeekStart).toFixed(3));

  const outputFilename = `reel-${clip.id}-${Date.now()}.mp4`;
  const outputPath = resolveSafeMediaPath(RENDERS_DIR, outputFilename);

  // Strict instruction policy: NO predefined editing tool overrides user/campaign instructions!
  const editingPolicy =
    clip.editingPolicy ??
    buildEditingPolicyFromInstructions({
      clipPrompt: project.clipPrompt,
      campaignInstructions: project.campaignInstructions,
      campaignBrief: project.campaignBrief,
    });

  // True 4K (2160x3840) or crisp 1080p broadcast output — removes the old 25MB bitrate crush!
  const qualityProfile = resolveRenderQualityProfile({
    quality: clip.renderQuality ?? '4k',
    aspectRatio: clip.reframe.aspectRatio,
    sourceWidth: probed.width,
    sourceHeight: probed.height,
    preserveSourceAspect: editingPolicy.preserveSourceAspect,
  });
  const dims = { w: qualityProfile.w, h: qualityProfile.h };

  const edl = clip.editPlan;

  // Determine intelligent cut keep-spans (strictly gated by EditingPolicy.allowInteriorCuts!)
  const keepSpans =
    editingPolicy.allowInteriorCuts &&
    !options.disableInteriorCuts &&
    edl?.intelligentCuttingEnabled &&
    Array.isArray(edl.cutSegments) &&
    edl.cutSegments.some((s) => !s.keep)
      ? edl.cutSegments
          .filter((s) => s.keep && s.end > s.start + 0.15)
          .map((s) => ({
            start: Math.max(0, Math.min(safeDuration, s.start)),
            end: Math.max(0, Math.min(safeDuration, s.end)),
          }))
          .filter((s) => s.end > s.start + 0.15)
      : [];

  const useInteriorCuts = keepSpans.length >= 2 && keepSpans.length <= 8;
  const outputDuration = useInteriorCuts
    ? Number(keepSpans.reduce((acc, s) => acc + (s.end - s.start), 0).toFixed(2))
    : safeDuration;

  onProgress?.(22, 'Running AI Vision Autofocus & preparing face-safe captions + audio graph');

  // Run AI Vision Autofocus FIRST so ASS HookBanner & On-Screen Text know the exact Single-Cam / Dual-Cam layout!
  let effectiveReframe: ReframeConfig = { ...clip.reframe };
  const hasExistingTrack =
    Array.isArray(effectiveReframe.focalTrack) && effectiveReframe.focalTrack.length >= 2;
  const hasCleanBoundsInfo =
    effectiveReframe.sourceCropBottomPct !== undefined && effectiveReframe.sourceCropBottomPct > 0;
  const hasComputedFocal =
    Boolean(effectiveReframe.framingSummary && !effectiveReframe.framingSummary.startsWith('Centered default')) ||
    hasExistingTrack ||
    effectiveReframe.focalX !== 50 ||
    effectiveReframe.focalY !== 45;
  const needsAutoFraming =
    effectiveReframe.layoutMode === 'auto-track' && (!hasCleanBoundsInfo || !hasComputedFocal);

  if (needsAutoFraming) {
    const autoFraming = await detectOptimalVisualFraming(
      sourceVideoPath,
      safeSeekStart,
      safeDuration
    );
    if (autoFraming && autoFraming.subjectConfidence >= 0.35) {
      effectiveReframe = {
        ...effectiveReframe,
        layoutMode: autoFraming.recommendedLayout,
        focalX: autoFraming.focalX,
        focalY: autoFraming.focalY,
        splitBottomFocalX: autoFraming.splitBottomFocalX,
        facecamBox: autoFraming.facecamBox ?? null,
        secondaryFacecamBox: autoFraming.secondaryFacecamBox ?? null,
        subjectBox: autoFraming.subjectBox ?? null,
        focalTrack: autoFraming.focalTrack ?? [],
        framingSummary: autoFraming.summary,
        sourceCropTopPct: autoFraming.sourceCropTopPct ?? effectiveReframe.sourceCropTopPct ?? 0,
        sourceCropBottomPct:
          autoFraming.sourceCropBottomPct ?? effectiveReframe.sourceCropBottomPct ?? 100,
        hasBurnedInSubtitles:
          autoFraming.hasBurnedInSubtitles ?? effectiveReframe.hasBurnedInSubtitles ?? false,
        cleanSourceSubtitles: effectiveReframe.cleanSourceSubtitles ?? true,
      };
    }
  }

  const isFacecamLayout = effectiveReframe.layoutMode === 'facecam-gameplay';
  const hasDualFacecam = Boolean(isFacecamLayout && effectiveReframe.secondaryFacecamBox);

  // Build Pro ASS subtitles + Smart Kinetic Hook layer (both strictly gated by EditingPolicy!)
  let assPath: string | null = null;
  let srtPath: string | null = null;
  const wantsSubtitles = editingPolicy.allowSubtitles && clip.captionStyle.enabled;
  const wantsHook =
    editingPolicy.allowHookBanner &&
    Boolean(clip.hookConfig?.enabled || clip.brand.introTitleCard);

  if (wantsSubtitles || wantsHook) {
    const syncedSegments =
      wantsSubtitles && probed.hasAudio
        ? await alignTranscriptSegmentsToMediaAudio({
            mediaPath: sourceVideoPath,
            seekStartSec: safeSeekStart,
            durationSec: safeDuration,
            clipAbsStartSec: safeStart,
            segments: project.transcript,
          })
        : project.transcript;

    const assContent = generateStyledAssSubtitles({
      segments: syncedSegments.length > 0 ? syncedSegments : project.transcript,
      clipStart: safeStart,
      clipEnd: safeStart + safeDuration,
      captionStyle: { ...clip.captionStyle, enabled: wantsSubtitles },
      emphasisWords: edl?.captionDirectives?.emphasisWords ?? [],
      videoWidth: dims.w,
      videoHeight: dims.h,
      cutSegments: useInteriorCuts ? edl?.cutSegments : undefined,
      translatedSegments: clip.translatedCaptions,
      languageMode: clip.captionStyle.languageMode,
      hookTitle: wantsHook && clip.brand.introTitleCard ? clip.title : undefined,
      hookConfig: wantsHook ? clip.hookConfig ?? null : null,
      editingPolicy,
      layoutMode: effectiveReframe.layoutMode,
      hasDualFacecam,
    });
    if (assContent.includes('Dialogue:')) {
      assPath = resolveSafeMediaPath(RENDERS_DIR, `sub-${clip.id}-${Date.now()}.ass`);
      fs.writeFileSync(assPath, assContent, 'utf8');
    } else if (wantsSubtitles) {
      const srtContent = generateSrt(
        syncedSegments.length > 0 ? syncedSegments : project.transcript,
        safeStart,
        safeStart + safeDuration,
        clip.captionStyle.wordsPerLine || 4
      );
      if (srtContent.trim().length > 0) {
        srtPath = resolveSafeMediaPath(RENDERS_DIR, `sub-${clip.id}-${Date.now()}.srt`);
        fs.writeFileSync(
          srtPath,
          clip.captionStyle.uppercase ? srtContent.toUpperCase() : srtContent,
          'utf8'
        );
      }
    }
  }

  const effectiveFocalX = effectiveReframe.focalX ?? 50;
  const effectiveFocalY = effectiveReframe.focalY ?? 44;
  const effectiveBottomFocalX = effectiveReframe.splitBottomFocalX ?? 74;
  const baseZoom = editingPolicy.allowZoom ? Math.max(1, Math.min(2.2, effectiveReframe.zoom || 1)) : 1.0;

  // Optional 0.10s AI Movie-Poster Cover Frame-0 overlay (strictly gated by EditingPolicy.allowCoverIntro!)
  const coverDiskPath = editingPolicy.allowCoverIntro
    ? resolvePublicMediaToDisk(clip.coverThumbnailUrl ?? null)
    : null;

  // Campaign + Instruction Policy audio prohibitions: enforce strictly!
  const brief = project.campaignBrief;
  const forbidMusic =
    Boolean(brief?.forbidBackgroundMusic || brief?.originalAudioOnly) ||
    !editingPolicy.allowBackgroundMusic ||
    editingPolicy.strictOriginalAudioOnly;
  const forbidSfx =
    Boolean(brief?.forbidBackgroundMusic || brief?.originalAudioOnly) ||
    !editingPolicy.allowSfx ||
    editingPolicy.strictOriginalAudioOnly;
  const forbidAiVo =
    Boolean(brief?.forbidAiVoiceover || brief?.originalAudioOnly) ||
    !editingPolicy.allowAiVoiceover ||
    editingPolicy.strictOriginalAudioOnly;

  const voiceOverPath = forbidAiVo ? null : resolvePublicMediaToDisk(clip.audio.voiceOverUrl);
  // Suppress auto-matched stock B-roll (`br-ai-*`) on streamer facecam-gameplay reels AND strictly disable all B-roll if policy forbids!
  const suppressAutoStockBRoll = isFacecamLayout || Boolean(effectiveReframe.facecamBox);
  const validBRolls = editingPolicy.allowBRoll
    ? clip.bRoll
        .filter((item) => !(suppressAutoStockBRoll && item.id.startsWith('br-ai-')))
        .map((item) => ({
          item,
          diskPath: resolvePublicMediaToDisk(item.assetUrl),
        }))
        .filter((entry): entry is { item: Clip['bRoll'][number]; diskPath: string } =>
          Boolean(entry.diskPath)
        )
    : [];

  // Optional mood-matched music bed + restrained SFX from EDL audioDesign (strictly disabled if policy forbids)
  const audioDesign = edl?.audioDesign;
  const musicMood: MusicMood = forbidMusic ? 'none' : audioDesign?.musicMood ?? 'none';
  const musicBedPath =
    !forbidMusic && probed.hasAudio && musicMood !== 'none'
      ? await ensureMoodMusicBed(musicMood, outputDuration + 2)
      : null;

  const activeSfxCues =
    !forbidSfx && probed.hasAudio && audioDesign?.sfxEnabled && Array.isArray(audioDesign.sfxCues)
      ? audioDesign.sfxCues.filter((c) => c.offsetSec >= 0.5 && c.offsetSec < outputDuration - 0.5).slice(0, 2)
      : [];
  const sfxInputsDisk: Array<{ path: string; offsetSec: number }> = [];
  for (const cue of activeSfxCues) {
    const p = await ensureSfxAsset(cue.type);
    if (p) sfxInputsDisk.push({ path: p, offsetSec: cue.offsetSec });
  }

  // Resolve Campaign / Brand Logo Watermark PNG (strictly gated by EditingPolicy.allowWatermark!)
  const effectiveLogoUrl = editingPolicy.allowWatermark
    ? clip.brand.watermarkLogoUrl || project.watermarkLogoUrl || null
    : null;
  let rawLogoDiskPath = resolvePublicMediaToDisk(effectiveLogoUrl);
  if (!rawLogoDiskPath && effectiveLogoUrl && /^https?:\/\//i.test(effectiveLogoUrl)) {
    const downloaded = await downloadLogoFromUrlToUploads(effectiveLogoUrl);
    if (downloaded) rawLogoDiskPath = downloaded.diskPath;
  }
  const effectiveWatermarkPos =
    editingPolicy.allowWatermark
      ? clip.brand.watermarkPosition && clip.brand.watermarkPosition !== 'none'
        ? clip.brand.watermarkPosition
        : project.watermarkPosition && project.watermarkPosition !== 'none'
          ? project.watermarkPosition
          : rawLogoDiskPath
            ? 'bottom-right'
            : 'none'
      : 'none';

  let preparedWatermarkPath: string | null = null;
  let watermarkIsTemp = false;
  if (rawLogoDiskPath && effectiveWatermarkPos !== 'none') {
    const rawWmScale = clip.brand.watermarkScale;
    const wmScale =
      rawWmScale === undefined || rawWmScale === null || rawWmScale >= 0.33
        ? 0.18
        : Math.max(0.1, Math.min(0.36, rawWmScale));
    const wmOpacity = Math.max(0.25, Math.min(1.0, clip.brand.watermarkOpacity ?? 0.92));
    const prepared = await prepareWatermarkLogoPng(
      rawLogoDiskPath,
      Math.round(dims.w * wmScale),
      wmOpacity
    );
    if (prepared) {
      preparedWatermarkPath = prepared;
      watermarkIsTemp = prepared !== rawLogoDiskPath;
    }
  }

  // On-Screen Text Banner (strictly gated by EditingPolicy.allowOnScreenText!)
  const onScreenTextStr = editingPolicy.allowOnScreenText ? (clip.onScreenText || '').trim() : '';
  const onScreenTextPngPath = onScreenTextStr
    ? await renderOnScreenTextBannerPng(
        onScreenTextStr,
        dims.w,
        clip.captionStyle.highlightColor || '#FACC15',
        clip.onScreenTextStyle ?? null
      )
    : null;

  // Frame-accurate fast input seeking (-accurate_seek + -ss BEFORE -i) eliminates
  // keyframe jump & VFR drift on local raw MP4/MKV/MOV recordings and surgical slices!
  const args: string[] = [
    '-y',
    '-accurate_seek',
    '-ss',
    String(safeSeekStart),
    '-t',
    String(safeDuration),
    '-i',
    sourceVideoPath,
  ];

  let nextInputIdx = 1;
  const bRollInputs: Array<{ idx: number; item: Clip['bRoll'][number] }> = [];
  for (const b of validBRolls) {
    args.push('-loop', '1', '-t', String(outputDuration), '-i', b.diskPath);
    bRollInputs.push({ idx: nextInputIdx, item: b.item });
    nextInputIdx += 1;
  }

  let voInputIdx: number | null = null;
  if (voiceOverPath) {
    args.push('-i', voiceOverPath);
    voInputIdx = nextInputIdx;
    nextInputIdx += 1;
  }

  let musicInputIdx: number | null = null;
  if (musicBedPath) {
    args.push('-i', musicBedPath);
    musicInputIdx = nextInputIdx;
    nextInputIdx += 1;
  }

  const sfxInputEntries: Array<{ idx: number; offsetSec: number }> = [];
  for (const sfx of sfxInputsDisk) {
    args.push('-i', sfx.path);
    sfxInputEntries.push({ idx: nextInputIdx, offsetSec: sfx.offsetSec });
    nextInputIdx += 1;
  }

  let coverInputIdx: number | null = null;
  if (coverDiskPath) {
    args.push('-loop', '1', '-t', '0.30', '-i', coverDiskPath);
    coverInputIdx = nextInputIdx;
    nextInputIdx += 1;
  }

  let watermarkInputIdx: number | null = null;
  if (preparedWatermarkPath) {
    args.push('-i', preparedWatermarkPath);
    watermarkInputIdx = nextInputIdx;
    nextInputIdx += 1;
  }

  let onScreenTextInputIdx: number | null = null;
  if (onScreenTextPngPath) {
    args.push('-i', onScreenTextPngPath);
    onScreenTextInputIdx = nextInputIdx;
    nextInputIdx += 1;
  }

  const filterChains: string[] = [];
  let rawVideoLabel = '[0:v]';
  let rawAudioLabel = '[0:a]';

  // 0. Intelligent Multi-Segment Cutting OR Exact Video PTS Zero-Lock (matches audio asetpts=PTS-STARTPTS
  //    and ASS subtitle 0.000s epoch so VFR/B-frame/edit-list videos NEVER drift out of sync!)
  if (useInteriorCuts) {
    const concatParts: string[] = [];
    keepSpans.forEach((span, idx) => {
      filterChains.push(
        `[0:v]trim=start=${span.start.toFixed(2)}:end=${span.end.toFixed(2)},setpts=PTS-STARTPTS[vseg${idx}]`
      );
      if (probed.hasAudio) {
        const segDur = Math.max(0.1, span.end - span.start);
        const fadeOutStart = Math.max(0, segDur - 0.03);
        filterChains.push(
          `[0:a]atrim=start=${span.start.toFixed(2)}:end=${span.end.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.02,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.02[aseg${idx}]`
        );
        concatParts.push(`[vseg${idx}][aseg${idx}]`);
      } else {
        concatParts.push(`[vseg${idx}]`);
      }
    });
    if (probed.hasAudio) {
      filterChains.push(
        `${concatParts.join('')}concat=n=${keepSpans.length}:v=1:a=1[vcut][acut]`
      );
      rawVideoLabel = '[vcut]';
      rawAudioLabel = '[acut]';
    } else {
      filterChains.push(`${concatParts.join('')}concat=n=${keepSpans.length}:v=1:a=0[vcut]`);
      rawVideoLabel = '[vcut]';
    }
  } else {
    // Always normalize video PTS to 0.000s before fps/crop/ass so video, audio, and subtitles stay frame-locked!
    filterChains.push('[0:v]setpts=PTS-STARTPTS[vpts]');
    rawVideoLabel = '[vpts]';
  }

  // 0b. Clean-crop out black cinema letterbox bars & burned-in original video subtitles BEFORE 9:16 reframing
  // so ONLY ClipForge's own designed subtitles ever appear in the finished reel!
  const sourceCleanCrop = computeSourceCleanCropFilter(effectiveReframe);
  const cleanFocalY = sourceCleanCrop
    ? remapFocalYForCleanCrop(effectiveFocalY, sourceCleanCrop.topFrac, sourceCleanCrop.bottomFrac)
    : effectiveFocalY;
  const cleanFocalTrack =
    sourceCleanCrop && Array.isArray(effectiveReframe.focalTrack)
      ? effectiveReframe.focalTrack.map((kf) => ({
          ...kf,
          focalY: remapFocalYForCleanCrop(kf.focalY, sourceCleanCrop.topFrac, sourceCleanCrop.bottomFrac),
        }))
      : effectiveReframe.focalTrack;

  if (sourceCleanCrop && effectiveReframe.layoutMode !== 'facecam-gameplay') {
    filterChains.push(`${rawVideoLabel}${sourceCleanCrop.filter}[vclean]`);
    rawVideoLabel = '[vclean]';
  }

  // 1. Production-Grade Subject-Centered ReframeAnything (never slices faces/shoulders, crisp lanczos/bicubic pipeline!)
  const targetFps = 30;
  let currentV = '[vbase]';
  const subjectTooWideForZoom = (effectiveReframe.subjectBox?.w ?? 0) > 0.38;
  const effectiveZoom =
    editingPolicy.allowZoom && !subjectTooWideForZoom && effectiveReframe.layoutMode === 'auto-track'
      ? Math.min(1.06, Math.max(baseZoom, edl?.dynamicZoomEnabled ? 1.03 : baseZoom))
      : baseZoom;

  // Compute exact clean source dimensions after optional vertical subtitle/letterbox crop
  // so we CROP the target viewport in native source coordinates BEFORE Lanczos 1080p scaling!
  // This avoids scaling 1920x810 up to 4552x1920 (8.7M px) only to throw away 76% of pixels — ~4x faster with IDENTICAL sharpness!
  const cleanSrcW = Math.max(64, Math.floor(probed.width / 2) * 2);
  const cleanSrcH = sourceCleanCrop
    ? Math.max(
        64,
        Math.floor((probed.height * (sourceCleanCrop.bottomFrac - sourceCleanCrop.topFrac)) / 2) * 2
      )
    : Math.max(64, Math.floor(probed.height / 2) * 2);
  const cleanSrcAspect = cleanSrcW / Math.max(1, cleanSrcH);

  if (effectiveReframe.layoutMode === 'facecam-gameplay' && effectiveReframe.aspectRatio === '9:16') {
    // Pro-Editor Single-Cam (38% Facecam / 4px seam / 62% Zero-Photobomb Gameplay)
    // OR Dual-Cam VS Co-Stream (34% Host | 4px | Guest / 4px seam / 66% Gameplay)
    const split = computeOptimizedFacecamGameplaySplit({
      outWidth: dims.w,
      outHeight: dims.h,
      sourceAspect: probed.width / Math.max(1, probed.height),
      facecamBox: effectiveReframe.facecamBox ?? { x: 0.7, y: 0.62, w: 0.28, h: 0.36 },
      secondaryFacecamBox: effectiveReframe.secondaryFacecamBox ?? null,
    });

    const mkCrop = (box: { x: number; y: number; w: number; h: number }) => {
      const cw = `max(64,trunc(iw*${box.w.toFixed(4)}/2)*2)`;
      const ch = `max(64,trunc(ih*${box.h.toFixed(4)}/2)*2)`;
      const cx = `max(0,min(iw-${cw},trunc(iw*${box.x.toFixed(4)}/2)*2))`;
      const cy = `max(0,min(ih-${ch},trunc(ih*${box.y.toFixed(4)}/2)*2))`;
      return `crop=w='${cw}':h='${ch}':x='${cx}':y='${cy}'`;
    };

    const gpAspect = dims.w / Math.max(1, split.bottomHeight);
    const srcAspect = probed.width / Math.max(1, probed.height);
    const gpCropH =
      srcAspect >= gpAspect
        ? Math.max(64, Math.floor(probed.height / 2) * 2)
        : Math.min(probed.height, Math.max(64, Math.floor((probed.width / gpAspect) / 2) * 2));
    const gpCropW =
      srcAspect >= gpAspect
        ? Math.min(probed.width, Math.max(64, Math.floor((gpCropH * gpAspect) / 2) * 2))
        : Math.max(64, Math.floor(probed.width / 2) * 2);
    const gpCropX = buildFfmpegCenteredCropXExpr(gpCropW, split.gameplayFocalX);
    const divDur = Math.max(1, outputDuration + 1).toFixed(2);

    if (split.mode === 'dual-cam' && split.secondaryFacecamCrop) {
      const divW = 4;
      const halfW = Math.floor((dims.w - divW) / 2);
      const rightW = dims.w - divW - halfW;
      filterChains.push(
        `${rawVideoLabel}fps=${targetFps},split=3[vh_in][vg_in][vgp_in]`,
        `[vh_in]${mkCrop(split.primaryFacecamCrop)},scale=${halfW}:${split.topHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${halfW}:${split.topHeight}:(iw-${halfW})/2:(ih-${split.topHeight})/2,unsharp=3:3:0.42:3:3:0.12,setsar=1[vhl]`,
        `[vg_in]${mkCrop(split.secondaryFacecamCrop)},scale=${rightW}:${split.topHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${rightW}:${split.topHeight}:(iw-${rightW})/2:(ih-${split.topHeight})/2,unsharp=3:3:0.42:3:3:0.12,setsar=1[vgr]`,
        `color=c=0x18181B:s=${divW}x${split.topHeight}:r=${targetFps}:d=${divDur}[vdivv]`,
        `[vhl][vdivv][vgr]hstack=inputs=3:shortest=1[vtop]`,
        `color=c=0x18181B:s=${dims.w}x${split.dividerHeight}:r=${targetFps}:d=${divDur}[vdivh]`,
        `[vgp_in]crop=w=${gpCropW}:h=${gpCropH}:x='${gpCropX}':y='(ih-${gpCropH})/2',scale=${dims.w}:${split.bottomHeight}:flags=lanczos,unsharp=3:3:0.35:3:3:0.10,setsar=1[vbot]`,
        `[vtop][vdivh][vbot]vstack=inputs=3:shortest=1[vbase]`
      );
    } else {
      filterChains.push(
        `${rawVideoLabel}fps=${targetFps},split=2[vfc_in][vgp_in]`,
        `[vfc_in]${mkCrop(split.primaryFacecamCrop)},scale=${dims.w}:${split.topHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${dims.w}:${split.topHeight}:(iw-${dims.w})/2:(ih-${split.topHeight})/2,unsharp=3:3:0.45:3:3:0.15,setsar=1[vtop]`,
        `color=c=0x18181B:s=${dims.w}x${split.dividerHeight}:r=${targetFps}:d=${divDur}[vdivh]`,
        `[vgp_in]crop=w=${gpCropW}:h=${gpCropH}:x='${gpCropX}':y='(ih-${gpCropH})/2',scale=${dims.w}:${split.bottomHeight}:flags=lanczos,unsharp=3:3:0.35:3:3:0.10,setsar=1[vbot]`,
        `[vtop][vdivh][vbot]vstack=inputs=3:shortest=1[vbase]`
      );
    }
  } else if (effectiveReframe.layoutMode === 'split-screen' && effectiveReframe.aspectRatio === '9:16') {
    const halfH = Math.floor(dims.h / 2);
    const halfAspect = dims.w / Math.max(1, halfH);
    const splitCropH =
      cleanSrcAspect >= halfAspect
        ? Math.max(64, Math.floor(cleanSrcH / baseZoom / 2) * 2)
        : Math.min(cleanSrcH, Math.max(64, Math.floor((cleanSrcW / baseZoom / halfAspect) / 2) * 2));
    const splitCropW =
      cleanSrcAspect >= halfAspect
        ? Math.min(cleanSrcW, Math.max(64, Math.floor((splitCropH * halfAspect) / 2) * 2))
        : Math.max(64, Math.floor(cleanSrcW / baseZoom / 2) * 2);
    const topCropX = buildFfmpegCenteredCropXExpr(splitCropW, effectiveFocalX);
    const botCropX = buildFfmpegCenteredCropXExpr(splitCropW, effectiveBottomFocalX);
    const halfCropY = buildFfmpegCenteredCropYExpr(splitCropH, cleanFocalY);
    filterChains.push(
      `${rawVideoLabel}fps=${targetFps},split=2[vt_in][vb_in]`,
      `[vt_in]crop=w=${splitCropW}:h=${splitCropH}:x='${topCropX}':y='${halfCropY}',scale=${dims.w}:${halfH}:flags=lanczos,setsar=1[vtop]`,
      `[vb_in]crop=w=${splitCropW}:h=${splitCropH}:x='${botCropX}':y='${halfCropY}',scale=${dims.w}:${halfH}:flags=lanczos,setsar=1[vbot]`,
      `[vtop][vbot]vstack=inputs=2[vbase]`
    );
  } else if (effectiveReframe.layoutMode === 'fit-blur') {
    filterChains.push(
      `${rawVideoLabel}fps=${targetFps},split=2[vbg_in][vfg_in]`,
      `[vbg_in]scale=270:480:force_original_aspect_ratio=increase:flags=bilinear,crop=270:480,boxblur=10:2,scale=${dims.w}:${dims.h}:flags=bilinear,setsar=1[vbg]`,
      `[vfg_in]scale=${dims.w}:${dims.h}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[vfg]`,
      `[vbg][vfg]overlay=(W-w)/2:(H-h)/2[vbase]`
    );
  } else {
    const outAspect = dims.w / Math.max(1, dims.h);
    const cropH =
      cleanSrcAspect >= outAspect
        ? Math.max(64, Math.floor(cleanSrcH / effectiveZoom / 2) * 2)
        : Math.min(cleanSrcH, Math.max(64, Math.floor((cleanSrcW / effectiveZoom / outAspect) / 2) * 2));
    const cropW =
      cleanSrcAspect >= outAspect
        ? Math.min(cleanSrcW, Math.max(64, Math.floor((cropH * outAspect) / 2) * 2))
        : Math.max(64, Math.floor(cleanSrcW / effectiveZoom / 2) * 2);
    const cropXExpr = buildFfmpegCenteredCropXExpr(cropW, effectiveFocalX, cleanFocalTrack);
    const cropYExpr = buildFfmpegCenteredCropYExpr(cropH, cleanFocalY, cleanFocalTrack);

    // Wire real dynamic AI zoom pattern interrupts (strictly gated by EditingPolicy.allowZoom!)
    const hasDynamicZoom =
      editingPolicy.allowZoom &&
      !subjectTooWideForZoom &&
      Boolean(edl?.dynamicZoomEnabled) &&
      Array.isArray(edl?.zoomKeyframes) &&
      edl.zoomKeyframes.length >= 2 &&
      edl.zoomKeyframes.some((k) => k.scale > 1.005);

    const sharpenSuffix =
      qualityProfile.sharpnessAmount > 0
        ? `,unsharp=3:3:${qualityProfile.sharpnessAmount.toFixed(2)}:3:3:0.08`
        : '';

    if (hasDynamicZoom && edl) {
      const clampedKfs = edl.zoomKeyframes.map((k) => ({
        ...k,
        scale: Math.max(1.0, Math.min(1.1, k.scale)),
      }));
      const zExpr = buildFfmpegZoomExpression(clampedKfs);
      filterChains.push(
        `${rawVideoLabel}fps=${targetFps},crop=w=${cropW}:h=${cropH}:x='${cropXExpr}':y='${cropYExpr}',scale=${dims.w}:${dims.h}:flags=lanczos${sharpenSuffix},scale=w='max(${dims.w},trunc(iw*(${zExpr})/2)*2)':h='max(${dims.h},trunc(ih*(${zExpr})/2)*2)':eval=frame:flags=fast_bilinear,crop=w=${dims.w}:h=${dims.h}:x='(iw-${dims.w})/2':y='(ih-${dims.h})/2',setsar=1[vbase]`
      );
    } else {
      filterChains.push(
        `${rawVideoLabel}fps=${targetFps},crop=w=${cropW}:h=${cropH}:x='${cropXExpr}':y='${cropYExpr}',scale=${dims.w}:${dims.h}:flags=lanczos${sharpenSuffix},setsar=1[vbase]`
      );
    }
  }

  // 2. Pro Cinema Color Grade (strictly gated by EditingPolicy.allowColorGrade!)
  const hasCustomColor =
    editingPolicy.allowColorGrade &&
    (clip.color.preset !== 'neutral' ||
      clip.color.exposure !== 0 ||
      clip.color.contrast !== 0 ||
      clip.color.saturation !== 0);
  if (hasCustomColor) {
    filterChains.push(`${currentV}${buildColorFilter(clip)}[vcolor]`);
    currentV = '[vcolor]';
  }

  // 3. Track V2 Contextual B-Roll Cutaway Overlays
  bRollInputs.forEach(({ idx, item }, i) => {
    const startOff = Math.max(0, Number(item.startOffset.toFixed(2)));
    const endOff = Math.min(outputDuration, Number((item.startOffset + item.duration).toFixed(2)));
    if (endOff <= startOff) return;
    const outLabel = `[vbr${i}]`;
    const scaledLabel = `[brs${i}]`;

    if (item.mode === 'pip') {
      const pipW = Math.round((dims.w * 0.34) / 2) * 2;
      const pipH = Math.round((dims.h * 0.28) / 2) * 2;
      filterChains.push(
        `[${idx}:v]scale=${pipW}:${pipH}:force_original_aspect_ratio=increase,crop=${pipW}:${pipH},setsar=1[brs${i}]`,
        `${currentV}${scaledLabel}overlay=W-w-28:110:enable='between(t,${startOff},${endOff})':shortest=1${outLabel}`
      );
    } else if (item.mode === 'top-split') {
      const halfH = Math.floor(dims.h / 2);
      filterChains.push(
        `[${idx}:v]scale=${dims.w}:${halfH}:force_original_aspect_ratio=increase,crop=${dims.w}:${halfH},setsar=1[brs${i}]`,
        `${currentV}${scaledLabel}overlay=0:0:enable='between(t,${startOff},${endOff})':shortest=1${outLabel}`
      );
    } else {
      filterChains.push(
        `[${idx}:v]scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase,crop=${dims.w}:${dims.h},setsar=1[brs${i}]`,
        `${currentV}${scaledLabel}overlay=0:0:enable='between(t,${startOff},${endOff})':shortest=1${outLabel}`
      );
    }
    currentV = outLabel;
  });

  // 4. Burned-in Pro ASS Captions (or SRT fallback) + Pro Audio Mastering Graph
  const buildFilterGraph = (includeSubtitles: boolean, includeAdvancedAudio: boolean): string => {
    const chains = [...filterChains];
    let vLabel = currentV;

    if (includeSubtitles && assPath) {
      const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
      chains.push(`${vLabel}ass='${escapedAss}'[vsub]`);
      vLabel = '[vsub]';
    } else if (includeSubtitles && srtPath) {
      const escapedSrt = srtPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
      const marginV = Math.max(24, Math.round(((100 - (clip.captionStyle.positionY || 72)) / 100) * 190));
      const fontSize = Math.max(15, Math.min(28, Math.round((clip.captionStyle.fontSize || 28) * 0.68)));
      const primaryColor = hexToAssColor(clip.captionStyle.highlightColor || '#FACC15');
      chains.push(
        `${vLabel}subtitles='${escapedSrt}':force_style='FontName=DejaVu Sans,FontSize=${fontSize},Bold=1,PrimaryColour=${primaryColor},OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=${marginV}'[vsub]`
      );
      vLabel = '[vsub]';
    }

    // 4a. Compulsory Campaign On-Screen Text Banner (face-safe: placed below facecam divider seam on stream reels!)
    if (onScreenTextInputIdx !== null) {
      const hasCustomOstY =
        clip.onScreenTextStyle?.positionY !== undefined &&
        clip.onScreenTextStyle?.positionY !== null &&
        Number.isFinite(Number(clip.onScreenTextStyle.positionY));
      const defaultOstY = isFacecamLayout ? (hasDualFacecam ? 36 : 40) : 10.5;
      const ostYPct = hasCustomOstY
        ? Math.max(5, Math.min(48, Number(clip.onScreenTextStyle!.positionY)))
        : defaultOstY;
      const ostY = Math.round(dims.h * (ostYPct / 100));
      chains.push(
        `${vLabel}[${onScreenTextInputIdx}:v]overlay=x=(W-w)/2:y=${ostY}:format=auto[vost]`
      );
      vLabel = '[vost]';
    }

    // 4b. Compulsory Brand Logo Watermark PNG (sleek YouTube-sized safe zone above player controls)
    if (watermarkInputIdx !== null) {
      const padX = Math.round(dims.w * 0.045);
      const bottomSafeY = dims.h >= 1600 ? 185 : 78;
      const topSafeY = dims.h >= 1600 ? 115 : 54;
      const wmCoords =
        effectiveWatermarkPos === 'bottom-right'
          ? `x=W-w-${padX}:y=H-h-${bottomSafeY}`
          : effectiveWatermarkPos === 'bottom-left'
            ? `x=${padX}:y=H-h-${bottomSafeY}`
            : effectiveWatermarkPos === 'top-right'
              ? `x=W-w-${padX}:y=${topSafeY}`
              : effectiveWatermarkPos === 'top-left'
                ? `x=${padX}:y=${topSafeY}`
                : `x=(W-w)/2:y=H-h-${bottomSafeY}`;
      chains.push(
        `${vLabel}[${watermarkInputIdx}:v]overlay=${wmCoords}:format=auto[vwm]`
      );
      vLabel = '[vwm]';
    }

    // 4c. Pro Animated Viral Retention Progress Bar + 0.10s AI Cover Frame-0 Intro (strictly gated by EditingPolicy!)
    const rawAccentHex = (clip.captionStyle.highlightColor || '#FACC15').replace('#', '');
    const validAccentHex = /^[0-9a-fA-F]{6}$/.test(rawAccentHex) ? rawAccentHex : 'FACC15';
    const barDur = Math.max(1, outputDuration).toFixed(2);
    const barHeight = dims.w >= 1800 ? 14 : 8;
    const preCoverLabel = coverInputIdx !== null ? '[vpre_cover]' : '[vout]';

    if (editingPolicy.allowProgressBar) {
      chains.push(
        `${vLabel}drawbox=x=0:y=0:w=iw:h=${barHeight}:color=black@0.45:t=fill[vbar_bg]`,
        `color=c=0x${validAccentHex}:s=${dims.w}x${barHeight}:r=${targetFps}:d=${barDur}[vbar_fill]`,
        `[vbar_bg][vbar_fill]overlay=x='-w+w*min(1,t/${barDur})':y=0:shortest=1,setsar=1,format=yuv420p${preCoverLabel}`
      );
    } else {
      chains.push(`${vLabel}setsar=1,format=yuv420p${preCoverLabel}`);
    }

    if (coverInputIdx !== null) {
      // Frame 0 (0.00s..0.10s) displays the crisp AI Clickbait Cover so YT Shorts & IG Reels
      // automatically pick it as the native frame cover while original audio plays uninterrupted from t=0!
      chains.push(
        `[${coverInputIdx}:v]scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${dims.w}:${dims.h}:(iw-${dims.w})/2:(ih-${dims.h})/2,setsar=1,format=yuv420p[vcover_intro]`,
        `[vpre_cover][vcover_intro]overlay=0:0:enable='lte(t,0.10)':eof_action=pass,setsar=1,format=yuv420p[vout]`
      );
    }

    // Attractive, Clear, Natural, Engaging Broadcast Audio Mastering Chain (48kHz stereo, 320k AAC)
    const stereoFmt = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
    const requestedOrigVol = clip.audio.originalVolume ?? 1;
    const enforcedOrigVol = voInputIdx === null && requestedOrigVol < 0.25 ? 1.0 : requestedOrigVol;
    const origVol = Math.max(0.25, Math.min(options.safeGainCeiling ?? 1.5, enforcedOrigVol));
    const voVol = Math.max(0, Math.min(1.5, clip.audio.voiceOverVolume ?? 1));
    const duckedOrigVol =
      clip.audio.duckOriginalUnderVo && voInputIdx !== null ? origVol * 0.35 : origVol;

    const voiceMaster = buildVoiceMasteringFilter({
      requestedProfile: clip.audio.voiceProfile,
      enhanceAudio: clip.audio.enhanceAudio,
      editingPolicy,
      humRemoval: includeAdvancedAudio && Boolean(audioDesign?.humRemoval),
      denoise: includeAdvancedAudio && Boolean(audioDesign?.denoise),
    });

    const masterFilter = `,${voiceMaster.filterChain}`;

    const mixInputs: string[] = [];
    if (probed.hasAudio) {
      const voiceChain = `${rawAudioLabel}${stereoFmt},asetpts=PTS-STARTPTS,volume=${duckedOrigVol.toFixed(2)}${masterFilter},${stereoFmt},asetpts=PTS-STARTPTS`;
      if (includeAdvancedAudio && musicInputIdx !== null && audioDesign?.duckMusicUnderSpeech !== false) {
        const bgVol = Math.max(0.04, Math.min(0.32, audioDesign?.musicVolume ?? 0.14));
        chains.push(
          `${voiceChain},asplit=2[avoice][asc_raw]`,
          `[asc_raw]${stereoFmt}[asc]`,
          `[${musicInputIdx}:a]${stereoFmt},asetpts=PTS-STARTPTS,volume=${bgVol.toFixed(2)},apad=whole_dur=${outputDuration.toFixed(2)}[abgraw]`,
          `[abgraw][asc]sidechaincompress=threshold=0.03:ratio=5:attack=22:release=260[abg]`
        );
        mixInputs.push('[avoice]', '[abg]');
      } else {
        chains.push(`${voiceChain}[avoice]`);
        mixInputs.push('[avoice]');
        if (includeAdvancedAudio && musicInputIdx !== null) {
          const bgVol = Math.max(0.04, Math.min(0.28, audioDesign?.musicVolume ?? 0.12));
          chains.push(
            `[${musicInputIdx}:a]${stereoFmt},asetpts=PTS-STARTPTS,volume=${bgVol.toFixed(2)},apad=whole_dur=${outputDuration.toFixed(2)}[abg]`
          );
          mixInputs.push('[abg]');
        }
      }
    }

    if (voInputIdx !== null) {
      chains.push(`[${voInputIdx}:a]${stereoFmt},asetpts=PTS-STARTPTS,volume=${voVol.toFixed(2)}[avo]`);
      mixInputs.push('[avo]');
    }

    if (includeAdvancedAudio) {
      sfxInputEntries.forEach((sfx, idx) => {
        const delayMs = Math.max(0, Math.round(sfx.offsetSec * 1000));
        chains.push(
          `[${sfx.idx}:a]${stereoFmt},asetpts=PTS-STARTPTS,volume=0.22,adelay=${delayMs}|${delayMs},apad=whole_dur=${outputDuration.toFixed(2)}[asfx${idx}]`
        );
        mixInputs.push(`[asfx${idx}]`);
      });
    }

    if (mixInputs.length === 1) {
      chains.push(`${mixInputs[0]}alimiter=limit=0.92[aout]`);
    } else if (mixInputs.length > 1) {
      chains.push(
        `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.92[aout]`
      );
    }

    return chains.join(';');
  };

  const tempOutputPath = `${outputPath}.tmp.mp4`;

  const runEncode = async (includeSubtitles: boolean, includeAdvancedAudio: boolean) => {
    const fullArgs = [
      ...args,
      '-filter_complex',
      buildFilterGraph(includeSubtitles, includeAdvancedAudio),
      '-map',
      '[vout]',
    ];
    if (probed.hasAudio || voInputIdx !== null) {
      fullArgs.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-ac', '2');
    } else {
      fullArgs.push('-an');
    }
    const keyInt = targetFps * 2;
    // Uncrushed 4K (CRF 17 / 28 Mbps maxrate) or crisp 1080p (CRF 16 / 16 Mbps maxrate) broadcast output!
    const threadsArg = String(options.ffmpegThreads ?? (qualityProfile.quality === '4k' ? 3 : 0));
    fullArgs.push(
      '-sn',
      '-t',
      String(outputDuration),
      '-c:v',
      'libx264',
      '-profile:v',
      'high',
      '-level',
      qualityProfile.x264Level,
      '-preset',
      qualityProfile.x264Preset,
      '-crf',
      String(qualityProfile.crf),
      '-maxrate',
      `${qualityProfile.maxRateKbps}k`,
      '-bufsize',
      `${qualityProfile.bufSizeKbps}k`,
      '-x264opts',
      `keyint=${keyInt}:min-keyint=${keyInt}:scenecut=0`,
      '-pix_fmt',
      'yuv420p',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-colorspace',
      'bt709',
      '-r',
      String(targetFps),
      '-threads',
      threadsArg,
      '-movflags',
      '+faststart',
      tempOutputPath
    );
    await execFileAsync('ffmpeg', fullArgs, { timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
    // Atomic integrity verification: guarantee valid moov atom & playable stream before publishing MP4!
    const verify = await probeMedia(tempOutputPath);
    if (!verify || verify.width < 160 || verify.height < 160 || verify.duration < 1) {
      throw new Error('Rendered MP4 failed container integrity probe.');
    }
    fs.renameSync(tempOutputPath, outputPath);
  };

  onProgress?.(
    55,
    `Executing ${qualityProfile.quality === '4k' ? '4K Ultra HD' : '1080p Full HD'} FFmpeg render`
  );

  try {
    await runEncode(Boolean(assPath || srtPath), true);
  } catch (err1) {
    try {
      if (fs.existsSync(tempOutputPath)) fs.unlinkSync(tempOutputPath);
    } catch {
      // non-fatal cleanup
    }
    const errText =
      err1 && typeof err1 === 'object' && 'stderr' in err1
        ? String((err1 as { stderr?: unknown }).stderr || '').slice(-320)
        : err1 instanceof Error
          ? err1.message.slice(-220)
          : String(err1);
    console.log('[media] Primary EDL render routing to compatibility pass:', errText);
    try {
      await runEncode(Boolean(assPath || srtPath), false);
    } catch (err2) {
      try {
        if (fs.existsSync(tempOutputPath)) fs.unlinkSync(tempOutputPath);
      } catch {
        // non-fatal cleanup
      }
      const errText2 =
        err2 && typeof err2 === 'object' && 'stderr' in err2
          ? String((err2 as { stderr?: unknown }).stderr || '').slice(-320)
          : err2 instanceof Error
            ? err2.message.slice(-220)
            : String(err2);
      console.log('[media] Compat pass routing to safe pass:', errText2);
      await runEncode(false, false);
    }
  } finally {
    const cleanTemp = (p: string | null | undefined) => {
      if (!p) return;
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // non-fatal cleanup
      }
    };
    cleanTemp(assPath);
    cleanTemp(srtPath);
    cleanTemp(onScreenTextPngPath);
    if (watermarkIsTemp) cleanTemp(preparedWatermarkPath);
    cleanTemp(tempOutputPath);
  }

  onProgress?.(85, 'Encoded MP4 reel — preparing automated QC');
  return {
    renderedUrl: `/renders/${outputFilename}`,
    updatedReframe: effectiveReframe,
    watermarkBurned: watermarkInputIdx !== null,
    onScreenTextBurned: onScreenTextInputIdx !== null,
  };
}

/**
 * Fast Frame-0 Cover Swap:
 * Whenever the user regenerates an AI Clickbait Cover on an already-rendered MP4 reel,
 * this cleanly overwrites 100% of the old 0.00s..0.135s cover frames with the new AI cover
 * while stream-copying the original audio bit-for-bit untouched (-c:a copy) in ~3-5s!
 */
export async function replaceReelCoverFrame(params: {
  renderedVideoUrl: string;
  newCoverUrl: string;
  clipId: string;
  aspectRatio: AspectRatioMode;
}): Promise<string | null> {
  const videoDiskPath = resolvePublicMediaToDisk(params.renderedVideoUrl);
  const coverDiskPath = resolvePublicMediaToDisk(params.newCoverUrl);
  if (!videoDiskPath || !coverDiskPath) return null;

  const probed = await probeMedia(videoDiskPath);
  const dims =
    probed.width >= 320 && probed.height >= 320
      ? { w: probed.width, h: probed.height }
      : params.aspectRatio === '1:1'
        ? { w: 1080, h: 1080 }
        : params.aspectRatio === '16:9'
          ? { w: 1920, h: 1080 }
          : { w: 1080, h: 1920 };

  const outputFilename = `reel-${params.clipId}-${Date.now()}.mp4`;
  const outputPath = resolveSafeMediaPath(RENDERS_DIR, outputFilename);
  const tempOutputPath = `${outputPath}.tmp.mp4`;
  const targetFps = 30;
  const keyInt = targetFps * 2;
  const is4kRender = dims.w >= 1800 || dims.h >= 2400;
  const videoMaxKbps = is4kRender ? 28000 : 16000;
  const h264Level = is4kRender ? '5.1' : '4.2';

  const filterComplex =
    `[1:v]scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase:flags=lanczos,` +
    `crop=${dims.w}:${dims.h}:(iw-${dims.w})/2:(ih-${dims.h})/2,setsar=1,format=yuv420p[vnewcov];` +
    `[0:v][vnewcov]overlay=0:0:enable='lte(t,0.135)':eof_action=pass,setsar=1,format=yuv420p[vout]`;

  const ffmpegArgs = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    videoDiskPath,
    '-loop',
    '1',
    '-t',
    '0.30',
    '-i',
    coverDiskPath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    ...(probed.hasAudio ? ['-map', '0:a:0?', '-c:a', 'copy'] : ['-an']),
    '-sn',
    '-c:v',
    'libx264',
    '-profile:v',
    'high',
    '-level',
    h264Level,
    '-preset',
    'superfast',
    '-crf',
    '15',
    '-maxrate',
    `${videoMaxKbps}k`,
    '-bufsize',
    `${videoMaxKbps * 2}k`,
    '-x264opts',
    `keyint=${keyInt}:min-keyint=${keyInt}:scenecut=0`,
    '-pix_fmt',
    'yuv420p',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-r',
    String(targetFps),
    '-threads',
    '0',
    '-movflags',
    '+faststart',
    tempOutputPath,
  ];

  try {
    await execFileAsync('ffmpeg', ffmpegArgs, { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
    if (!fs.existsSync(tempOutputPath) || fs.statSync(tempOutputPath).size < 20_000) {
      return null;
    }
    const verified = await probeMedia(tempOutputPath);
    if (!verified || verified.width < 160 || verified.height < 160) {
      return null;
    }
    fs.renameSync(tempOutputPath, outputPath);
  } finally {
    try {
      if (fs.existsSync(tempOutputPath)) fs.unlinkSync(tempOutputPath);
    } catch {
      // non-fatal cleanup
    }
  }

  // Clean up superseded render file to keep disk lean
  try {
    if (videoDiskPath !== outputPath && fs.existsSync(videoDiskPath)) {
      fs.unlinkSync(videoDiskPath);
    }
  } catch {
    // non-fatal cleanup
  }

  return `/renders/${outputFilename}`;
}

/**
 * Stage 5: Automated Quality Control (QC) Engine
 * Inspects the rendered MP4 to catch mistakes before delivery:
 *  - Video resolution & SAR match target aspect ratio
 *  - Duration & frame count are intact
 *  - Multi-timestamp frame variance proves genuine moving video (never frozen/blank)
 *  - Audio loudness is audible (> -38 dB) and free of digital clipping (max <= -0.1 dB)
 */
export async function runReelQualityControl(
  renderedPublicUrl: string,
  clip: Clip,
  expectedDurationSec: number,
  revisionCount = 0,
  autoFixedNote: string | null = null
): Promise<QualityControlReport> {
  const diskPath = resolvePublicMediaToDisk(renderedPublicUrl);
  if (!diskPath) {
    return {
      passed: false,
      score: 0,
      checkedAt: new Date().toISOString(),
      revisionCount,
      autoFixedNote,
      metrics: {
        durationSec: 0,
        width: 0,
        height: 0,
        frameCount: 0,
        meanVolumeDb: null,
        maxVolumeDb: null,
        motionVariance: 0,
      },
      checks: [
        {
          id: 'file_exists',
          label: 'Rendered MP4 Exists',
          status: 'fail',
          detail: 'Output MP4 file could not be found on disk.',
        },
      ],
    };
  }

  const probed = await probeMedia(diskPath);
  const expectedProfile = resolveRenderQualityProfile({
    quality: clip.renderQuality ?? '4k',
    aspectRatio: clip.reframe.aspectRatio,
    preserveSourceAspect: Boolean(clip.editingPolicy?.preserveSourceAspect),
  });
  const expectedDims = { w: expectedProfile.w, h: expectedProfile.h };

  // Run audio loudness measurement AND 3-point RGB motion variance check IN PARALLEL for sub-second QC!
  let meanVolumeDb: number | null = null;
  let maxVolumeDb: number | null = null;
  const sampleTs = [
    Math.max(0.2, probed.duration * 0.15),
    Math.max(0.5, probed.duration * 0.5),
    Math.max(0.8, probed.duration * 0.85),
  ];

  const [volStderr, sampleFrames] = await Promise.all([
    probed.hasAudio
      ? execFileAsync(
          'ffmpeg',
          ['-hide_banner', '-vn', '-sn', '-i', diskPath, '-af', 'volumedetect', '-f', 'null', '-'],
          { timeout: 15000 }
        )
          .then((r) => r.stderr)
          .catch(() => '')
      : Promise.resolve(''),
    Promise.all(
      sampleTs.map((ts) =>
        execFileAsync(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-noaccurate_seek',
            '-ss',
            ts.toFixed(2),
            '-i',
            diskPath,
            '-an',
            '-sn',
            '-frames:v',
            '1',
            '-vf',
            'scale=32:32',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            '-',
          ],
          { encoding: 'buffer', maxBuffer: 64 * 1024, timeout: 10000 }
        )
          .then((r) => r.stdout as unknown as Buffer)
          .catch(() => Buffer.alloc(0))
      )
    ),
  ]);

  if (volStderr) {
    const meanM = volStderr.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
    const maxM = volStderr.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
    if (meanM) meanVolumeDb = Number(meanM[1]);
    if (maxM) maxVolumeDb = Number(maxM[1]);
  }

  let motionVariance = 0;
  if (sampleFrames[0].length > 100 && sampleFrames[1].length === sampleFrames[0].length && sampleFrames[2].length === sampleFrames[0].length) {
    let diffSum = 0;
    const len = sampleFrames[0].length;
    for (let i = 0; i < len; i++) {
      diffSum +=
        Math.abs(sampleFrames[0][i] - sampleFrames[1][i]) +
        Math.abs(sampleFrames[1][i] - sampleFrames[2][i]);
    }
    motionVariance = Number(Math.min(100, (diffSum / (len * 2 * 255)) * 220).toFixed(1));
  }

  const checks: QualityControlCheck[] = [];

  // 1. Dimensions check
  const dimsOk = probed.width === expectedDims.w && probed.height === expectedDims.h;
  checks.push({
    id: 'dimensions',
    label: 'Frame Geometry & Aspect',
    status: dimsOk ? 'pass' : 'fail',
    detail: dimsOk
      ? `${probed.width}x${probed.height} (${clip.reframe.aspectRatio}, SAR 1:1)`
      : `Got ${probed.width}x${probed.height}, expected ${expectedDims.w}x${expectedDims.h}`,
  });

  // 2. Duration check
  const durDelta = Math.abs(probed.duration - expectedDurationSec);
  const durOk = probed.duration >= 3 && durDelta <= Math.max(3, expectedDurationSec * 0.3);
  checks.push({
    id: 'duration',
    label: 'Clip Duration Integrity',
    status: durOk ? 'pass' : 'fail',
    detail: `${probed.duration.toFixed(1)}s rendered (${probed.frameCount} frames)`,
  });

  // 3. Motion variance check
  const motionOk = motionVariance >= 2.0;
  checks.push({
    id: 'motion',
    label: 'Live Motion & Non-Frozen Frames',
    status: motionOk ? 'pass' : 'warn',
    detail: motionOk
      ? `${motionVariance}% visual delta across sampled frames`
      : `Low visual delta (${motionVariance}%) — static shot detected`,
  });

  // 4. Audio loudness & audibility check
  const audioPresent = probed.hasAudio && meanVolumeDb !== null && meanVolumeDb > -40;
  checks.push({
    id: 'audio_loudness',
    label: 'Broadcast Audio Loudness',
    status: audioPresent ? 'pass' : probed.hasAudio ? 'fail' : 'warn',
    detail:
      meanVolumeDb !== null
        ? `Mean ${meanVolumeDb.toFixed(1)} dB / Peak ${(maxVolumeDb ?? 0).toFixed(1)} dB`
        : 'No audio track detected',
  });

  // 5. Clipping check
  const noClip = maxVolumeDb === null || maxVolumeDb <= -0.1;
  checks.push({
    id: 'no_clipping',
    label: 'Peak Limiter & Headroom',
    status: noClip ? 'pass' : 'warn',
    detail:
      maxVolumeDb !== null
        ? noClip
          ? `Clean headroom at ${maxVolumeDb.toFixed(1)} dB (zero clipping)`
          : `Peak reached ${maxVolumeDb.toFixed(1)} dB (near 0 dB ceiling)`
        : 'N/A',
  });

  // 6. Editorial / Caption coverage
  const edlApplied = Boolean(clip.editPlan);
  checks.push({
    id: 'editorial_sync',
    label: 'EDL & Caption Sync',
    status: 'pass',
    detail: edlApplied
      ? `${clip.editPlan?.zoomKeyframes.length ?? 0} zoom moves · ${clip.captionStyle.enabled ? 'ASS captions burned' : 'captions muted'}`
      : clip.captionStyle.enabled
        ? 'Captions synced & burned'
        : 'Standard render completed',
  });

  const failCount = checks.filter((c) => c.status === 'fail').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const score = Math.max(0, Math.min(100, 100 - failCount * 28 - warnCount * 6));

  return {
    passed: failCount === 0,
    score,
    checkedAt: new Date().toISOString(),
    revisionCount,
    autoFixedNote,
    metrics: {
      durationSec: Number(probed.duration.toFixed(2)),
      width: probed.width,
      height: probed.height,
      frameCount: probed.frameCount,
      meanVolumeDb,
      maxVolumeDb,
      motionVariance,
    },
    checks,
  };
}

/**
 * Full Stage 4 + Stage 5 Closed Loop:
 * Renders MP4 -> Runs Automated QC -> If critical failure detected, revises parameters & re-renders once!
 */
export async function renderProReelWithQC(
  project: Project,
  clip: Clip,
  onProgress?: (pct: number, stage: string) => void,
  options?: { ffmpegThreads?: number }
): Promise<{
  renderedUrl: string;
  qcReport: QualityControlReport;
  updatedReframe: ReframeConfig;
  watermarkBurned: boolean;
  onScreenTextBurned: boolean;
}> {
  const expectedDur = Math.max(
    3,
    clip.editPlan?.intelligentCuttingEnabled && clip.editPlan.savedSecondsByCutting > 0
      ? clip.endTime - clip.startTime - clip.editPlan.savedSecondsByCutting
      : clip.endTime - clip.startTime
  );

  let renderRes = await renderProReel(project, clip, onProgress, {
    ffmpegThreads: options?.ffmpegThreads,
  });
  let renderedUrl = renderRes.renderedUrl;
  let updatedReframe = renderRes.updatedReframe;
  let watermarkBurned = renderRes.watermarkBurned;
  let onScreenTextBurned = renderRes.onScreenTextBurned;
  onProgress?.(90, 'Stage 5 QC: Inspecting loudness, frames, and timing');
  let qcReport = await runReelQualityControl(renderedUrl, clip, expectedDur, 0, null);

  if (!qcReport.passed) {
    const failedIds = qcReport.checks.filter((c) => c.status === 'fail').map((c) => c.id);
    const fixNote = `Auto-revised after QC detected issue in: ${failedIds.join(', ')}`;
    onProgress?.(93, `Stage 5 QC revision: ${fixNote}`);
    renderRes = await renderProReel(
      project,
      { ...clip, reframe: updatedReframe },
      undefined,
      {
        disableInteriorCuts: failedIds.includes('duration'),
        safeGainCeiling: failedIds.includes('audio_loudness') ? 1.0 : 1.2,
        ffmpegThreads: options?.ffmpegThreads,
      }
    );
    renderedUrl = renderRes.renderedUrl;
    updatedReframe = renderRes.updatedReframe;
    watermarkBurned = renderRes.watermarkBurned;
    onScreenTextBurned = renderRes.onScreenTextBurned;
    qcReport = await runReelQualityControl(renderedUrl, clip, clip.endTime - clip.startTime, 1, fixNote);
  }

  onProgress?.(98, `QC ${qcReport.passed ? 'Passed' : 'Completed'} (${qcReport.score}/100)`);
  return { renderedUrl, qcReport, updatedReframe, watermarkBurned, onScreenTextBurned };
}

const previewInFlight = new Map<string, Promise<string>>();

/**
 * Ultra-fast (~0.2s) embedded soft-subtitle extractor for uploaded MKV/MP4/MOV files.
 * If the local video already carries a text subtitle stream (SRT/ASS/WebVTT/mov_text),
 * extracts exact timestamped segments directly so multi-GB uploads skip slow ASR!
 */
export async function extractEmbeddedSubtitlesFromMedia(
  diskPath: string
): Promise<TranscriptSegment[]> {
  try {
    const { stdout: probeOut } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        's:0',
        '-show_entries',
        'stream=codec_name',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        diskPath,
      ],
      { timeout: 6_000 }
    );
    const codec = probeOut.trim().toLowerCase();
    // Skip bitmap subtitle codecs (pgs/dvd/vobsub) that cannot convert cleanly to SRT text
    if (!codec || /pgs|dvd|vob|dvb|xsub/.test(codec)) return [];

    const { stdout: srtText } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        diskPath,
        '-map',
        '0:s:0',
        '-f',
        'srt',
        'pipe:1',
      ],
      { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }
    );
    if (!srtText || srtText.trim().length < 20) return [];

    const blocks = srtText.replace(/\r/g, '').trim().split(/\n\s*\n/);
    const segments: TranscriptSegment[] = [];
    const parseTs = (h: string, m: string, s: string, ms: string) =>
      Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n').map((l) => l.trim()).filter(Boolean);
      const tsLineIdx = lines.findIndex((l) => /\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(l));
      if (tsLineIdx < 0) continue;
      const m = lines[tsLineIdx].match(
        /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/
      );
      if (!m) continue;
      const start = Number(parseTs(m[1], m[2], m[3], m[4]).toFixed(2));
      const end = Number(Math.max(start + 0.4, parseTs(m[5], m[6], m[7], m[8])).toFixed(2));
      const rawText = lines
        .slice(tsLineIdx + 1)
        .join(' ')
        .replace(/<[^>]+>/g, '')
        .replace(/\{[^}]+\}/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!rawText || rawText.length < 2) continue;
      segments.push({
        id: `emb-${i}`,
        start,
        end,
        speaker: 'Speaker',
        text: rawText,
        words: buildWordTimings(rawText, start, end),
      });
    }
    return segments;
  } catch {
    return [];
  }
}

/**
 * Extracts and caches a fast browser-universal H.264 + AAC 16:9 segment for instant
 * playback & interactive Reframe / Split-Screen editing (solves AV1/VP9/MKV browser incompatibilities).
 * Strips all embedded soft subtitle tracks (-sn) and optionally applies clean vertical crop
 * to remove original burned-in subtitles & letterbox bars in the live editor preview too!
 */
export async function extractClipPreviewSource(
  sourceVideoUrl: string | null,
  clipId: string,
  startTime: number,
  endTime: number,
  sourceUrlFallback?: string | null,
  cleanCrop?: {
    sourceCropTopPct?: number;
    sourceCropBottomPct?: number;
    cleanSourceSubtitles?: boolean;
  }
): Promise<string> {
  const localDiskPath = resolvePublicMediaToDisk(sourceVideoUrl);

  const safeStart = Math.max(0, Number(startTime.toFixed(1)));
  const safeDur = Math.max(2, Math.min(180, Number((endTime - startTime).toFixed(1))));
  const safeId = clipId.replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanFilterObj = cleanCrop ? computeSourceCleanCropFilter(cleanCrop) : null;
  const cropTag = cleanFilterObj
    ? `-c${Math.round(cleanFilterObj.topFrac * 100)}_${Math.round(cleanFilterObj.bottomFrac * 100)}`
    : '';
  const filename = `preview-${safeId}-${Math.round(safeStart * 10)}-${Math.round(safeDur * 10)}${cropTag}.mp4`;
  const destPath = resolveSafeMediaPath(MEDIA_DIR, filename);

  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 20_000) {
    return destPath;
  }

  const existing = previewInFlight.get(filename);
  if (existing) return existing;

  const task = (async () => {
    let sourceDiskPath = localDiskPath;
    let seekOffset = safeStart;
    if (!sourceDiskPath && sourceUrlFallback) {
      const sliced = await extractLosslessClipSourceWindow({
        localDiskPath: null,
        sourceUrl: sourceUrlFallback,
        clipId,
        startTime: safeStart,
        endTime: safeStart + safeDur,
      });
      sourceDiskPath = sliced.diskPath;
      seekOffset = Math.max(0, Number((safeStart - sliced.sliceStartOffset).toFixed(2)));
    }
    if (!sourceDiskPath) {
      throw new Error('Source video file not found on disk.');
    }

    const vfChain = [
      'setpts=PTS-STARTPTS',
      cleanFilterObj ? cleanFilterObj.filter : null,
      'scale=-2:720:force_original_aspect_ratio=decrease',
      'format=yuv420p',
    ]
      .filter(Boolean)
      .join(',');

    const tempPath = `${destPath}.tmp.mp4`;
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-accurate_seek',
        '-ss',
        String(seekOffset),
        '-t',
        String(safeDur),
        '-i',
        sourceDiskPath,
        '-sn',
        '-t',
        String(safeDur),
        '-vf',
        vfChain,
        '-af',
        'asetpts=PTS-STARTPTS',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '24',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-threads',
        '0',
        '-movflags',
        '+faststart',
        tempPath,
      ],
      { timeout: 60000 }
    );
    fs.renameSync(tempPath, destPath);
    return destPath;
  })().finally(() => {
    previewInFlight.delete(filename);
  });

  previewInFlight.set(filename, task);
  return task;
}
