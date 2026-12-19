import type { FocalTrackKeyframe, NormalizedBox, ReframeLayoutMode } from './types';

export interface VisualFramingAnalysis {
  focalX: number;
  focalY: number;
  splitBottomFocalX: number;
  recommendedLayout: ReframeLayoutMode;
  subjectConfidence: number;
  summary: string;
  facecamBox?: NormalizedBox | null;
  secondaryFacecamBox?: NormalizedBox | null;
  subjectBox?: NormalizedBox | null;
  focalTrack?: FocalTrackKeyframe[];
  sourceCropTopPct?: number;
  sourceCropBottomPct?: number;
  hasBurnedInSubtitles?: boolean;
  bestCoverFrameIndex?: number;
}

export interface SourceCleanVerticalBounds {
  sourceCropTopPct: number;
  sourceCropBottomPct: number;
  hasBurnedInSubtitles: boolean;
}

/**
 * Pure pixel-level detector for:
 * 1) Pure black cinema letterbox bars at top (0..18%) and bottom (82..100%)
 * 2) Hardcoded / burned-in original video subtitles in the lower band (75%..96%),
 *    identified by bright high-contrast white/yellow glyphs bordered by dark edges across frames.
 */
export function detectSourceCleanVerticalBounds(
  frames: Uint8Array[],
  width: number,
  height: number
): SourceCleanVerticalBounds {
  if (frames.length === 0 || width < 16 || height < 16) {
    return { sourceCropTopPct: 0, sourceCropBottomPct: 100, hasBurnedInSubtitles: false };
  }
  const expectedLen = width * height * 3;
  const valid = frames.filter((f) => f.length >= expectedLen);
  if (valid.length === 0) {
    return { sourceCropTopPct: 0, sourceCropBottomPct: 100, hasBurnedInSubtitles: false };
  }

  // 1. Detect top & bottom black letterbox bars consistent across sampled frames
  const rowMeanLuma = new Float64Array(height);
  const rowMaxLuma = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    let sum = 0;
    let maxL = 0;
    const xStart = Math.floor(width * 0.08);
    const xEnd = Math.ceil(width * 0.92);
    const span = Math.max(1, xEnd - xStart);
    for (const buf of valid) {
      for (let x = xStart; x < xEnd; x++) {
        const idx = (y * width + x) * 3;
        const luma = 0.299 * buf[idx] + 0.587 * buf[idx + 1] + 0.114 * buf[idx + 2];
        sum += luma;
        if (luma > maxL) maxL = luma;
      }
    }
    rowMeanLuma[y] = sum / (valid.length * span);
    rowMaxLuma[y] = maxL;
  }

  let topBarRows = 0;
  const maxTopBar = Math.floor(height * 0.18);
  for (let y = 0; y < maxTopBar; y++) {
    if (rowMeanLuma[y] < 14 && rowMaxLuma[y] < 38) {
      topBarRows = y + 1;
    } else {
      break;
    }
  }

  let bottomBarStart = height;
  const minBotBar = Math.ceil(height * 0.82);
  for (let y = height - 1; y >= minBotBar; y--) {
    if (rowMeanLuma[y] < 14 && rowMaxLuma[y] < 38) {
      bottomBarStart = y;
    } else {
      break;
    }
  }

  const topPct = topBarRows >= 2 ? Math.min(18, Math.ceil((topBarRows / height) * 100)) : 0;
  let bottomPct =
    bottomBarStart <= height - 2
      ? Math.max(82, Math.floor((bottomBarStart / height) * 100))
      : 100;

  // 2. Detect burned-in original subtitles in the lower band (68%..bottomPct)
  // Catches 1-line & 2-line white, light-gray, yellow, or cyan outlined captions even on sparse frames.
  const subScanStart = Math.floor(height * 0.68);
  const subScanEnd = Math.min(height - 2, Math.floor((bottomPct / 100) * height));
  const xSubStart = Math.floor(width * 0.12);
  const xSubEnd = Math.ceil(width * 0.88);
  const subSpan = Math.max(1, xSubEnd - xSubStart);

  let earliestSubRow = -1;
  let subRowHits = 0;

  for (let y = subScanStart; y < subScanEnd; y++) {
    let framesWithSubRow = 0;
    let strongSingleFrameHit = false;
    for (const buf of valid) {
      let brightStrokePixels = 0;
      for (let x = xSubStart + 1; x < xSubEnd - 1; x++) {
        const idx = (y * width + x) * 3;
        const r = buf[idx];
        const g = buf[idx + 1];
        const b = buf[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        // Neutral white/light-gray, bright yellow, or cyan subtitle fill
        const isWhiteOrGray = Math.abs(r - g) < 38 && Math.abs(g - b) < 38;
        const isYellowSub = r >= 185 && g >= 175 && b < 130 && Math.abs(r - g) < 42;
        const isCyanSub = g >= 185 && b >= 185 && r < 140;
        const isSubColor = luma >= 180 && (isWhiteOrGray || isYellowSub || isCyanSub);
        if (!isSubColor) continue;
        const prevIdx = idx - 3;
        const nextIdx = idx + 3;
        const prevL = 0.299 * buf[prevIdx] + 0.587 * buf[prevIdx + 1] + 0.114 * buf[prevIdx + 2];
        const nextL = 0.299 * buf[nextIdx] + 0.587 * buf[nextIdx + 1] + 0.114 * buf[nextIdx + 2];
        if (Math.abs(luma - prevL) >= 65 || Math.abs(luma - nextL) >= 65) {
          brightStrokePixels++;
        }
      }
      if (brightStrokePixels >= Math.max(3, Math.floor(subSpan * 0.04))) {
        framesWithSubRow++;
      }
      if (brightStrokePixels >= Math.max(4, Math.floor(subSpan * 0.065))) {
        strongSingleFrameHit = true;
      }
    }
    if (framesWithSubRow >= Math.max(1, Math.ceil(valid.length * 0.18)) || strongSingleFrameHit) {
      if (earliestSubRow < 0) earliestSubRow = y;
      subRowHits++;
    }
  }

  const hasBurnedInSubtitles = earliestSubRow >= 0 && subRowHits >= 2;
  if (hasBurnedInSubtitles) {
    const cleanBottom = Math.max(70, Math.min(bottomPct, Math.floor(((earliestSubRow - 2) / height) * 100)));
    bottomPct = cleanBottom;
  }

  return {
    sourceCropTopPct: topPct,
    sourceCropBottomPct: bottomPct,
    hasBurnedInSubtitles,
  };
}

/**
 * Builds an FFmpeg vertical clean-crop filter expression that cleanly removes black cinema
 * letterbox bars and burned-in original video subtitles BEFORE 9:16 vertical scaling.
 * Returns null if the source frame is already clean full-bleed or cleanSourceSubtitles is false.
 */
export function computeSourceCleanCropFilter(params: {
  sourceCropTopPct?: number;
  sourceCropBottomPct?: number;
  cleanSourceSubtitles?: boolean;
}): { filter: string; topFrac: number; bottomFrac: number } | null {
  if (params.cleanSourceSubtitles === false) return null;
  const topPct = Math.max(0, Math.min(20, Number(params.sourceCropTopPct ?? 0) || 0));
  const bottomPct = Math.max(68, Math.min(100, Number(params.sourceCropBottomPct ?? 100) || 100));
  if (topPct < 0.8 && bottomPct > 99.2) return null;
  const heightPct = bottomPct - topPct;
  if (heightPct < 54) return null;
  const topFrac = topPct / 100;
  const heightFrac = heightPct / 100;
  return {
    filter: `crop=w=iw:h=max(64\\,trunc(ih*${heightFrac.toFixed(4)}/2)*2):x=0:y=trunc(ih*${topFrac.toFixed(4)}/2)*2`,
    topFrac,
    bottomFrac: bottomPct / 100,
  };
}

/**
 * Remaps a source-frame focalY (0..100) into the vertically clean-cropped coordinate space
 * so character headroom stays exact after removing letterbox bars / burned-in subtitles.
 */
export function remapFocalYForCleanCrop(
  focalYPct: number,
  topFrac: number,
  bottomFrac: number
): number {
  const span = Math.max(0.5, bottomFrac - topFrac);
  const remapped = ((focalYPct / 100 - topFrac) / span) * 100;
  return Math.round(Math.max(18, Math.min(82, remapped)));
}

/**
 * Pure RGB skin-tone & visual saliency detector (YCbCr skin-cluster heuristic).
 * Works across diverse skin tones and studio/webcam lighting conditions.
 */
export function isSkinToneRgb(r: number, g: number, b: number): boolean {
  if (r < 60 || g < 35 || b < 20) return false;
  if (r <= g || r <= b) return false;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173;
}

/**
 * Exact subject-centered horizontal crop offset in pixels.
 * Unlike the naive `(srcW - outW) * fx` formula (which drifts off-center whenever fx != 50%
 * and slices subjects standing in the left/right thirds), this places the subject's true X
 * coordinate at the exact horizontal center of the `outW` viewport and clamps cleanly at frame edges.
 */
export function computeSubjectCenteredCropX(
  srcWidth: number,
  outWidth: number,
  focalXPct: number
): number {
  const maxOffset = Math.max(0, srcWidth - outWidth);
  if (maxOffset === 0) return 0;
  const fx = Math.max(0, Math.min(1, focalXPct / 100));
  const idealX = srcWidth * fx - outWidth / 2;
  return Math.round(Math.max(0, Math.min(maxOffset, idealX)));
}

/**
 * Exact subject-centered vertical crop offset in pixels, keeping headroom safe.
 */
export function computeSubjectCenteredCropY(
  srcHeight: number,
  outHeight: number,
  focalYPct: number
): number {
  const maxOffset = Math.max(0, srcHeight - outHeight);
  if (maxOffset === 0) return 0;
  const fy = Math.max(0, Math.min(1, focalYPct / 100));
  const idealY = srcHeight * fy - outHeight / 2;
  return Math.round(Math.max(0, Math.min(maxOffset, idealY)));
}

/**
 * Builds an FFmpeg 4.4+ compatible quoted expression for `crop=w=...:h=...:x='...':y='...'`
 * that centers the viewport on `focalX` using cut-aware piecewise tracking up to 12 keyframes:
 * - Within a continuous shot (|dx| <= 18%): smoothly pans (`lerp`) to follow character motion.
 * - Across a hard camera cut (|dx| > 18%): holds on the previous framing until the cut midpoint
 *   and snaps rapidly (0.10s) onto the new character center so faces/shoulders are NEVER sliced!
 */
export function buildFfmpegCenteredCropXExpr(
  outWidth: number,
  focalXPct: number,
  focalTrack?: FocalTrackKeyframe[]
): string {
  const halfW = Math.round(outWidth / 2);
  const clampFrac = (pct: number) => Math.max(0.05, Math.min(0.95, pct / 100));

  const validTrack = (focalTrack ?? [])
    .filter((k) => Number.isFinite(k.t) && Number.isFinite(k.focalX))
    .sort((a, b) => a.t - b.t);

  // Use cut-aware tracking when the primary character shifts >= 5% across shots or movement
  if (validTrack.length >= 2) {
    const xs = validTrack.map((k) => k.focalX);
    const spread = Math.max(...xs) - Math.min(...xs);
    if (spread >= 5) {
      const kf = validTrack.slice(0, 12);
      let fxExpr = clampFrac(kf[kf.length - 1].focalX).toFixed(4);
      for (let i = kf.length - 2; i >= 0; i--) {
        const a = kf[i];
        const b = kf[i + 1];
        const dt = Math.max(0.15, b.t - a.t);
        const f0 = clampFrac(a.focalX);
        const f1 = clampFrac(b.focalX);
        const deltaPct = Math.abs(b.focalX - a.focalX);

        let segExpr: string;
        if (deltaPct > 18) {
          // Hard camera cut: hold framing on subject A, then snap rapidly (0.10s) at cut midpoint onto subject B
          const snapStart = Math.max(a.t, (a.t + b.t) / 2 - 0.05);
          segExpr = `(${f0.toFixed(4)}+(${(f1 - f0).toFixed(4)})*min(1,max(0,(t-${snapStart.toFixed(2)})/0.10)))`;
        } else {
          // Continuous shot: smooth linear camera pan tracking character movement
          segExpr = `(${f0.toFixed(4)}+(${(f1 - f0).toFixed(4)})*min(1,max(0,(t-${a.t.toFixed(2)})/${dt.toFixed(2)})))`;
        }
        fxExpr = `if(lt(t,${b.t.toFixed(2)}),${segExpr},${fxExpr})`;
      }
      return `max(0,min(iw-${outWidth},iw*(${fxExpr})-${halfW}))`;
    }
  }

  const fx = clampFrac(focalXPct).toFixed(4);
  return `max(0,min(iw-${outWidth},iw*${fx}-${halfW}))`;
}

/**
 * Builds an FFmpeg 4.4+ compatible quoted expression for vertical crop centering
 * with optional gentle keyframe tracking so tall characters/hats preserve headroom.
 */
export function buildFfmpegCenteredCropYExpr(
  outHeight: number,
  focalYPct: number,
  focalTrack?: FocalTrackKeyframe[]
): string {
  const halfH = Math.round(outHeight / 2);
  const clampFracY = (pct: number) => Math.max(0.16, Math.min(0.84, pct / 100));

  const validYTrack = (focalTrack ?? [])
    .filter((k) => Number.isFinite(k.t) && Number.isFinite(k.focalY))
    .sort((a, b) => a.t - b.t);

  if (validYTrack.length >= 2) {
    const ys = validYTrack.map((k) => k.focalY);
    const spreadY = Math.max(...ys) - Math.min(...ys);
    if (spreadY >= 8) {
      const kf = validYTrack.slice(0, 12);
      let fyExpr = clampFracY(kf[kf.length - 1].focalY).toFixed(4);
      for (let i = kf.length - 2; i >= 0; i--) {
        const a = kf[i];
        const b = kf[i + 1];
        const dt = Math.max(0.15, b.t - a.t);
        const f0 = clampFracY(a.focalY);
        const f1 = clampFracY(b.focalY);
        const segExpr = `(${f0.toFixed(4)}+(${(f1 - f0).toFixed(4)})*min(1,max(0,(t-${a.t.toFixed(2)})/${dt.toFixed(2)})))`;
        fyExpr = `if(lt(t,${b.t.toFixed(2)}),${segExpr},${fyExpr})`;
      }
      return `max(0,min(ih-${outHeight},ih*(${fyExpr})-${halfH}))`;
    }
  }

  const fy = clampFracY(focalYPct).toFixed(4);
  return `max(0,min(ih-${outHeight},ih*${fy}-${halfH}))`;
}

/**
 * Computes a generous padded normalized crop box around a detected webcam/facecam box
 * snapped to target aspect ratio (e.g., 1080/768 = 1.40625 for top 40% of 9:16) so 100% of
 * the creator's head, hair, and shoulders fit comfortably inside the top facecam window.
 */
export function computePaddedFacecamCrop(
  box: NormalizedBox,
  targetAspect = 1080 / 768,
  sourceAspect = 16 / 9
): NormalizedBox {
  const safeX = Math.max(0, Math.min(0.92, box.x));
  const safeY = Math.max(0, Math.min(0.92, box.y));
  const safeW = Math.max(0.08, Math.min(1 - safeX, box.w));
  const safeH = Math.max(0.08, Math.min(1 - safeY, box.h));

  // Generous 24% horizontal / 26% vertical breathing room so head & shoulders are never clipped
  let w = Math.min(0.55, Math.max(0.18, safeW * 1.24));
  let h = Math.min(0.6, Math.max(0.2, safeH * 1.26));

  // Match desired pixel aspect ratio: (w * srcW) / (h * srcH) = targetAspect => w / h = targetAspect / sourceAspect
  const normRatio = targetAspect / sourceAspect;
  if (w / h > normRatio) {
    h = Math.min(0.65, w / normRatio);
    w = Math.min(0.65, h * normRatio);
  } else {
    w = Math.min(0.65, h * normRatio);
    h = Math.min(0.65, w / normRatio);
  }

  const cx = safeX + safeW / 2;
  // Bias slightly upward for headroom
  const cy = safeY + safeH * 0.48;
  const x = Math.max(0, Math.min(1 - w, cx - w / 2));
  const y = Math.max(0, Math.min(1 - h, cy - h / 2));

  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

export interface OptimizedFacecamGameplaySplit {
  mode: 'single-cam' | 'dual-cam';
  topHeight: number;
  dividerHeight: number;
  bottomHeight: number;
  primaryFacecamCrop: NormalizedBox;
  secondaryFacecamCrop: NormalizedBox | null;
  /** Horizontal focal center (0..100) for gameplay panel shifted AWAY from facecam corner to eliminate photobombing */
  gameplayFocalX: number;
  gameplayFocalY: number;
}

/**
 * Pro-Editor Stream Facecam + Gameplay Split Calculator:
 * - Single-Cam: Top 38% (730px on 1920h) crisp padded facecam + 4px sleek dark divider + Bottom 62% (1186px) gameplay
 *   with aggressive zero-photobomb horizontal shift AWAY from the streamer's corner box!
 * - Dual-Cam VS Co-Stream: Top 34% (652px) side-by-side Host (left) | 4px | Guest (right) + 4px divider + Bottom 66% (1264px) gameplay.
 */
export function computeOptimizedFacecamGameplaySplit(params: {
  facecamBox: NormalizedBox;
  secondaryFacecamBox?: NormalizedBox | null;
  outWidth?: number;
  outHeight?: number;
  sourceAspect?: number;
}): OptimizedFacecamGameplaySplit {
  const outW = params.outWidth ?? 1080;
  const outH = params.outHeight ?? 1920;
  const sourceAspect = params.sourceAspect ?? 16 / 9;
  const dividerHeight = 4;

  const hasDual = Boolean(
    params.secondaryFacecamBox &&
      params.secondaryFacecamBox.w >= 0.06 &&
      params.secondaryFacecamBox.h >= 0.06
  );

  if (hasDual && params.secondaryFacecamBox) {
    // Dual-Cam VS: Top 34% side-by-side Host | 4px | Guest
    const topHeight = Math.floor((outH * 0.34) / 2) * 2; // 652px
    const bottomHeight = outH - topHeight - dividerHeight; // 1264px
    const halfPanelW = Math.floor((outW - dividerHeight) / 2); // 538px
    const panelAspect = halfPanelW / Math.max(1, topHeight);

    // Order left-side cam on left panel, right-side cam on right panel for natural VS symmetry
    const a = params.facecamBox;
    const b = params.secondaryFacecamBox;
    const aCenter = a.x + a.w / 2;
    const bCenter = b.x + b.w / 2;
    const [leftBox, rightBox] = aCenter <= bCenter ? [a, b] : [b, a];

    return {
      mode: 'dual-cam',
      topHeight,
      dividerHeight,
      bottomHeight,
      primaryFacecamCrop: computePaddedFacecamCrop(leftBox, panelAspect, sourceAspect),
      secondaryFacecamCrop: computePaddedFacecamCrop(rightBox, panelAspect, sourceAspect),
      gameplayFocalX: 50,
      gameplayFocalY: 50,
    };
  }

  // Single-Cam: Top 38% full-width facecam + 4px divider + Bottom 62% gameplay
  const topHeight = Math.floor((outH * 0.38) / 2) * 2; // 730px
  const bottomHeight = outH - topHeight - dividerHeight; // 1186px
  const topAspect = outW / Math.max(1, topHeight);
  const primaryFacecamCrop = computePaddedFacecamCrop(params.facecamBox, topAspect, sourceAspect);

  // Zero-photobomb horizontal gameplay shift: push gameplay center away from facecam edge
  const fcCenterX = params.facecamBox.x + params.facecamBox.w / 2;
  const fcCenterY = params.facecamBox.y + params.facecamBox.h / 2;
  const gameplayFocalX =
    fcCenterX <= 0.34
      ? 62 // Facecam on left -> shift gameplay right so corner cam doesn't intrude
      : fcCenterX >= 0.66
        ? 38 // Facecam on right -> shift gameplay left
        : 50;
  const gameplayFocalY =
    fcCenterY <= 0.34 ? 54 : fcCenterY >= 0.66 ? 46 : 50;

  return {
    mode: 'single-cam',
    topHeight,
    dividerHeight,
    bottomHeight,
    primaryFacecamCrop,
    secondaryFacecamCrop: null,
    gameplayFocalX,
    gameplayFocalY,
  };
}

export interface StreamConsensusClipLike {
  id: string;
  reframe: {
    layoutMode: ReframeLayoutMode;
    facecamBox?: NormalizedBox | null;
    secondaryFacecamBox?: NormalizedBox | null;
    subjectBox?: NormalizedBox | null;
    framingSummary?: string;
  };
}

function getBoxCornerKey(box: NormalizedBox): 'tl' | 'tr' | 'bl' | 'br' | 'center' {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  if (cx < 0.42 && cy < 0.45) return 'tl';
  if (cx > 0.58 && cy < 0.45) return 'tr';
  if (cx < 0.42 && cy > 0.55) return 'bl';
  if (cx > 0.58 && cy > 0.55) return 'br';
  return 'center';
}

/**
 * Stream-Level Facecam Consensus Engine:
 * Across sibling clips from the SAME stream:
 * - Finds the dominant streamer facecam box when facecam-gameplay clips exist.
 * - Propagates the dominant facecam to missed gameplay clips (e.g. local-CV wide-scene fallback
 *   `Action-centered framing locked` or gameplay shots where the facecam momentarily missed detection).
 * - STRICTLY PRESERVES verified AI Vision fullscreen talking-head shots (`/^AI Vision\b/i` with
 *   `auto-track` and summary NOT mentioning gameplay/facecam/overlay) so pure camera moments stay full-frame!
 * - Fuses opponent-only or dual-corner clips cleanly into Dual-Cam VS when both host & guest cams exist.
 */
export function reconcileStreamFacecamConsensus<T extends StreamConsensusClipLike>(
  clips: T[]
): Array<{
  clipId: string;
  layoutMode: ReframeLayoutMode;
  facecamBox: NormalizedBox | null;
  secondaryFacecamBox: NormalizedBox | null;
  framingSummary: string;
}> {
  if (clips.length < 2) return [];

  const validFacecamClips = clips.filter(
    (c) =>
      c.reframe.layoutMode === 'facecam-gameplay' &&
      c.reframe.facecamBox &&
      c.reframe.facecamBox.w <= 0.52 &&
      c.reframe.facecamBox.h <= 0.58
  );
  if (validFacecamClips.length === 0) return [];

  // Cluster by corner to find dominant host facecam box
  const cornerGroups = new Map<string, NormalizedBox[]>();
  for (const c of validFacecamClips) {
    const box = c.reframe.facecamBox!;
    const key = getBoxCornerKey(box);
    const list = cornerGroups.get(key) ?? [];
    list.push(box);
    cornerGroups.set(key, list);
  }

  let dominantKey = '';
  let dominantBoxes: NormalizedBox[] = [];
  for (const [key, list] of cornerGroups.entries()) {
    if (list.length > dominantBoxes.length) {
      dominantKey = key;
      dominantBoxes = list;
    }
  }
  if (dominantBoxes.length === 0) return [];

  const avgBox = (boxes: NormalizedBox[]): NormalizedBox => {
    const n = boxes.length;
    return {
      x: Number((boxes.reduce((s, b) => s + b.x, 0) / n).toFixed(4)),
      y: Number((boxes.reduce((s, b) => s + b.y, 0) / n).toFixed(4)),
      w: Number((boxes.reduce((s, b) => s + b.w, 0) / n).toFixed(4)),
      h: Number((boxes.reduce((s, b) => s + b.h, 0) / n).toFixed(4)),
    };
  };

  const dominantHostBox = avgBox(dominantBoxes);

  // Check if any clip already has a verified secondary facecam (Dual-Cam VS co-stream)
  const secondaryBoxes = validFacecamClips
    .map((c) => c.reframe.secondaryFacecamBox)
    .filter((b): b is NormalizedBox => Boolean(b && b.w >= 0.06 && b.h >= 0.06));
  const dominantGuestBox = secondaryBoxes.length > 0 ? avgBox(secondaryBoxes) : null;

  const updates: Array<{
    clipId: string;
    layoutMode: ReframeLayoutMode;
    facecamBox: NormalizedBox | null;
    secondaryFacecamBox: NormalizedBox | null;
    framingSummary: string;
  }> = [];

  for (const clip of clips) {
    const summary = clip.reframe.framingSummary || '';
    const isAiVisionVerified = /^AI Vision\b/i.test(summary);
    const mentionsGameOrOverlay = /\b(game|gameplay|facecam|webcam|overlay|screen|stream|hud|fifa|match|pitch|field|corner|dual|co-stream)\b/i.test(
      summary
    );

    // 1. STRICT PRESERVATION: If AI Vision explicitly saw a fullscreen talking-head (no gameplay/facecam mentioned), KEEP IT!
    if (
      clip.reframe.layoutMode === 'auto-track' &&
      isAiVisionVerified &&
      !mentionsGameOrOverlay
    ) {
      continue;
    }

    // 2. If this clip detected ONLY an opponent cam in a DIFFERENT corner than the dominant host cam, fuse into Dual-Cam VS!
    if (
      clip.reframe.layoutMode === 'facecam-gameplay' &&
      clip.reframe.facecamBox &&
      !clip.reframe.secondaryFacecamBox
    ) {
      const thisCorner = getBoxCornerKey(clip.reframe.facecamBox);
      if (thisCorner !== 'center' && dominantKey !== 'center' && thisCorner !== dominantKey) {
        updates.push({
          clipId: clip.id,
          layoutMode: 'facecam-gameplay',
          facecamBox: dominantHostBox,
          secondaryFacecamBox: clip.reframe.facecamBox,
          framingSummary: `Stream Consensus Dual-Cam VS (${dominantKey.toUpperCase()} + ${thisCorner.toUpperCase()} over gameplay)`,
        });
      }
      continue;
    }

    // 3. Local-CV fallback wide gameplay (`Action-centered framing locked...`) or misclassified split-screen/auto-track gameplay -> promote to dominant facecam!
    const isLocalWideGameplay =
      /^Action-centered framing locked/i.test(summary) ||
      /^Centered default/i.test(summary) ||
      (!isAiVisionVerified && clip.reframe.layoutMode === 'auto-track') ||
      (clip.reframe.layoutMode === 'split-screen' && !isAiVisionVerified) ||
      (clip.reframe.layoutMode === 'auto-track' && mentionsGameOrOverlay);

    if (isLocalWideGameplay) {
      updates.push({
        clipId: clip.id,
        layoutMode: 'facecam-gameplay',
        facecamBox: dominantHostBox,
        secondaryFacecamBox: dominantGuestBox,
        framingSummary: dominantGuestBox
          ? `Stream Consensus Dual-Cam VS (${dominantKey.toUpperCase()} + Guest over gameplay)`
          : `Stream Consensus Facecam + Gameplay (${dominantKey.toUpperCase()} facecam synced)`,
      });
    }
  }

  return updates;
}

/**
 * Analyzes an array of raw RGB24 frames (width x height x 3 bytes each) sampled across a clip
 * and computes subject-centered 9:16 focal coordinates, subject bounding box, facecam corner
 * detection, dual-speaker split detection, and per-frame focal tracking keyframes.
 */
export function analyzeFramesForActiveFraming(
  frames: Uint8Array[],
  width: number,
  height: number,
  durationSec = 20
): VisualFramingAnalysis {
  if (frames.length === 0 || width < 8 || height < 8) {
    return {
      focalX: 50,
      focalY: 44,
      splitBottomFocalX: 74,
      recommendedLayout: 'auto-track',
      subjectConfidence: 0,
      summary: 'Centered default framing (no frames sampled)',
      facecamBox: null,
      subjectBox: null,
      focalTrack: [],
    };
  }

  const expectedLen = width * height * 3;
  const validFrames = frames.filter((f) => f.length >= expectedLen);
  if (validFrames.length === 0) {
    return {
      focalX: 50,
      focalY: 44,
      splitBottomFocalX: 74,
      recommendedLayout: 'auto-track',
      subjectConfidence: 0,
      summary: 'Centered default framing (invalid frame dimensions)',
      facecamBox: null,
      subjectBox: null,
      focalTrack: [],
    };
  }

  const colWeights = new Float64Array(width);
  const rowWeights = new Float64Array(height);
  const skinColWeights = new Float64Array(width);
  const skinRowWeights = new Float64Array(height);
  let totalSkinPixels = 0;
  let totalEdgeEnergy = 0;

  // Track corner skin concentration to detect gaming/reaction facecam overlays
  const cornerSkin = { tl: 0, tr: 0, bl: 0, br: 0 };
  const cornerPixels = Math.max(1, Math.floor(width * 0.32) * Math.floor(height * 0.42) * validFrames.length);
  const frameTrack: FocalTrackKeyframe[] = [];

  for (let fi = 0; fi < validFrames.length; fi++) {
    const buf = validFrames[fi];
    const prevBuf = fi > 0 ? validFrames[fi - 1] : null;
    let fWeight = 0;
    let fWeightedX = 0;
    let fWeightedY = 0;

    for (let y = 1; y < height - 1; y++) {
      const yNorm = y / height;
      const verticalPrior = yNorm >= 0.06 && yNorm <= 0.82 ? 1.25 : 0.55;

      for (let x = 1; x < width - 1; x++) {
        const idx = (y * width + x) * 3;
        const r = buf[idx];
        const g = buf[idx + 1];
        const b = buf[idx + 2];

        const isSkin = isSkinToneRgb(r, g, b);
        const skinWeight = isSkin ? 5.0 : 0;
        if (isSkin) {
          totalSkinPixels++;
          skinColWeights[x] += 1;
          skinRowWeights[y] += 1;
          const xNorm = x / width;
          if (xNorm < 0.32 && yNorm < 0.42) cornerSkin.tl++;
          else if (xNorm > 0.68 && yNorm < 0.42) cornerSkin.tr++;
          else if (xNorm < 0.32 && yNorm > 0.58) cornerSkin.bl++;
          else if (xNorm > 0.68 && yNorm > 0.58) cornerSkin.br++;
        }

        const rightIdx = idx + 3;
        const downIdx = idx + width * 3;
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const lumaR = 0.299 * buf[rightIdx] + 0.587 * buf[rightIdx + 1] + 0.114 * buf[rightIdx + 2];
        const lumaD = 0.299 * buf[downIdx] + 0.587 * buf[downIdx + 1] + 0.114 * buf[downIdx + 2];
        const edge = (Math.abs(luma - lumaR) + Math.abs(luma - lumaD)) / 255;

        let motion = 0;
        if (prevBuf) {
          const dr = Math.abs(r - prevBuf[idx]);
          const dg = Math.abs(g - prevBuf[idx + 1]);
          const db = Math.abs(b - prevBuf[idx + 2]);
          motion = (dr + dg + db) / (3 * 255);
        }

        const saliency = (skinWeight + edge * 1.3 + motion * 2.4) * verticalPrior;
        if (saliency > 0.18) {
          colWeights[x] += saliency;
          rowWeights[y] += saliency;
          fWeight += saliency;
          fWeightedX += x * saliency;
          fWeightedY += y * saliency;
          totalEdgeEnergy += edge;
        }
      }
    }

    if (fWeight > 1) {
      const tRatio = validFrames.length > 1 ? fi / (validFrames.length - 1) : 0;
      frameTrack.push({
        t: Number((tRatio * durationSec).toFixed(2)),
        focalX: Math.round(Math.max(14, Math.min(86, (fWeightedX / fWeight / width) * 100))),
        focalY: Math.round(Math.max(22, Math.min(68, (fWeightedY / fWeight / height) * 100))),
      });
    }
  }

  let totalWeight = 0;
  let weightedX = 0;
  let weightedY = 0;
  for (let x = 0; x < width; x++) {
    totalWeight += colWeights[x];
    weightedX += x * colWeights[x];
  }
  for (let y = 0; y < height; y++) {
    weightedY += y * rowWeights[y];
  }

  if (totalWeight <= 1) {
    return {
      focalX: 50,
      focalY: 44,
      splitBottomFocalX: 74,
      recommendedLayout: 'auto-track',
      subjectConfidence: 0.2,
      summary: 'Centered framing (uniform frame energy)',
      facecamBox: null,
      subjectBox: null,
      focalTrack: [],
    };
  }

  // Estimate primary subject bounding box from skin clusters (or saliency fallback)
  const useSkinForBox = totalSkinPixels >= width * height * 0.015 * validFrames.length;
  const boxCols = useSkinForBox ? skinColWeights : colWeights;
  const boxRows = useSkinForBox ? skinRowWeights : rowWeights;
  let sumBoxX = 0;
  let sumBoxY = 0;
  for (let x = 0; x < width; x++) sumBoxX += boxCols[x];
  for (let y = 0; y < height; y++) sumBoxY += boxRows[y];

  const findPercentile = (arr: Float64Array, total: number, p: number): number => {
    const target = total * p;
    let acc = 0;
    for (let i = 0; i < arr.length; i++) {
      acc += arr[i];
      if (acc >= target) return i / arr.length;
    }
    return 1;
  };

  const bx1 = sumBoxX > 0 ? findPercentile(boxCols, sumBoxX, 0.1) : 0.35;
  const bx2 = sumBoxX > 0 ? findPercentile(boxCols, sumBoxX, 0.9) : 0.65;
  const by1 = sumBoxY > 0 ? findPercentile(boxRows, sumBoxY, 0.08) : 0.18;
  const by2 = sumBoxY > 0 ? findPercentile(boxRows, sumBoxY, 0.92) : 0.72;
  const subjectBox: NormalizedBox = {
    x: Number(Math.max(0, bx1).toFixed(3)),
    y: Number(Math.max(0, by1).toFixed(3)),
    w: Number(Math.max(0.08, Math.min(1, bx2 - bx1)).toFixed(3)),
    h: Number(Math.max(0.12, Math.min(1, by2 - by1)).toFixed(3)),
  };

  // Detect bimodal 2-speaker podcast composition
  const leftEnd = Math.floor(width * 0.4);
  const midStart = Math.floor(width * 0.4);
  const midEnd = Math.floor(width * 0.6);
  const rightStart = Math.floor(width * 0.6);

  let leftSum = 0;
  let leftWeightedX = 0;
  for (let x = 0; x < leftEnd; x++) {
    leftSum += colWeights[x];
    leftWeightedX += x * colWeights[x];
  }
  let midSum = 0;
  for (let x = midStart; x < midEnd; x++) {
    midSum += colWeights[x];
  }
  let rightSum = 0;
  let rightWeightedX = 0;
  for (let x = rightStart; x < width; x++) {
    rightSum += colWeights[x];
    rightWeightedX += x * colWeights[x];
  }

  const leftAvg = leftSum / Math.max(1, leftEnd);
  const midAvg = midSum / Math.max(1, midEnd - midStart);
  const rightAvg = rightSum / Math.max(1, width - rightStart);

  const isDualSpeakerPodcast =
    leftAvg > midAvg * 1.55 &&
    rightAvg > midAvg * 1.55 &&
    Math.min(leftSum, rightSum) / Math.max(1, Math.max(leftSum, rightSum)) >= 0.52;

  const rawFocalX = (weightedX / totalWeight / width) * 100;
  const rawFocalY = (weightedY / totalWeight / height) * 100;

  // Prefer skin cluster centroid when clear face/skin is detected so background graphics don't pull the camera away!
  let skinWeightedX = 0;
  let skinWeightedY = 0;
  if (useSkinForBox && sumBoxX > 0 && sumBoxY > 0) {
    for (let x = 0; x < width; x++) skinWeightedX += x * skinColWeights[x];
    for (let y = 0; y < height; y++) skinWeightedY += y * skinRowWeights[y];
  }

  const blendedX =
    useSkinForBox && sumBoxX > 0
      ? ((skinWeightedX / sumBoxX / width) * 100) * 0.72 + rawFocalX * 0.28
      : rawFocalX;
  const blendedY =
    useSkinForBox && sumBoxY > 0
      ? ((skinWeightedY / sumBoxY / height) * 100) * 0.72 + rawFocalY * 0.28
      : rawFocalY;

  // If skin/saliency spans > 65% of screen width (colorful gameplay / wide scene), dampen extreme X/Y swings
  // so vertical reframing stays rock-solid on the center of action instead of drifting into ceiling/corners!
  const isWideScene = subjectBox.w > 0.62;
  const focalX = isWideScene
    ? Math.round(Math.max(36, Math.min(64, blendedX * 0.5 + 50 * 0.5)))
    : Math.round(Math.max(16, Math.min(84, blendedX)));
  const focalY = isWideScene
    ? Math.round(Math.max(38, Math.min(54, blendedY * 0.45 + 46 * 0.55)))
    : Math.round(Math.max(32, Math.min(58, blendedY)));

  // Smooth frameTrack outliers against the median focalX so brief HUD flashes never whip the camera off the speaker
  const smoothedTrack: FocalTrackKeyframe[] = isWideScene
    ? []
    : frameTrack.map((kf) => ({
        t: kf.t,
        focalX: Math.round(Math.max(16, Math.min(84, kf.focalX * 0.6 + focalX * 0.4))),
        focalY,
      }));

  const leftCenterPct =
    leftSum > 0 ? Math.round(Math.max(14, Math.min(42, (leftWeightedX / leftSum / width) * 100))) : 26;
  const rightCenterPct =
    rightSum > 0 ? Math.round(Math.max(58, Math.min(86, (rightWeightedX / rightSum / width) * 100))) : 74;

  const pixelCount = validFrames.length * width * height;
  const skinRatio = totalSkinPixels / Math.max(1, pixelCount);
  const edgeRatio = totalEdgeEnergy / Math.max(1, pixelCount);
  const subjectConfidence = Number(Math.min(0.98, Math.max(0.35, skinRatio * 8 + edgeRatio * 2.5)).toFixed(2));

  // Check corner & dual-corner facecam overlays BEFORE podcast split-screen so gaming co-streams
  // (e.g., Host BL + Guest TR over gameplay) render as Dual-Cam VS instead of stacked gameplay!
  const cornerEntries: Array<{ key: 'tl' | 'tr' | 'bl' | 'br'; count: number; box: NormalizedBox }> = [
    { key: 'tl', count: cornerSkin.tl, box: { x: 0.0, y: 0.0, w: 0.28, h: 0.36 } },
    { key: 'tr', count: cornerSkin.tr, box: { x: 0.72, y: 0.0, w: 0.28, h: 0.36 } },
    { key: 'bl', count: cornerSkin.bl, box: { x: 0.0, y: 0.64, w: 0.28, h: 0.36 } },
    { key: 'br', count: cornerSkin.br, box: { x: 0.72, y: 0.64, w: 0.28, h: 0.36 } },
  ];
  cornerEntries.sort((a, b) => b.count - a.count);
  const topCorner = cornerEntries[0];
  const secondCorner = cornerEntries[1];
  const cornerShare = totalSkinPixels > 0 ? topCorner.count / totalSkinPixels : 0;
  const dualCornerShare =
    totalSkinPixels > 0 ? (topCorner.count + secondCorner.count) / totalSkinPixels : 0;
  const cornerDensity = topCorner.count / cornerPixels;
  const secondCornerDensity = secondCorner.count / cornerPixels;

  const cleanBounds = detectSourceCleanVerticalBounds(validFrames, width, height);

  // Dual-Cam VS co-stream detection (two distinct corner facecams over high-edge gameplay)
  if (
    totalSkinPixels >= validFrames.length * 24 &&
    dualCornerShare >= 0.68 &&
    cornerDensity >= 0.04 &&
    secondCornerDensity >= 0.035 &&
    secondCorner.count >= topCorner.count * 0.38 &&
    edgeRatio >= 0.035
  ) {
    return {
      focalX: 50,
      focalY: 46,
      splitBottomFocalX: 50,
      recommendedLayout: 'facecam-gameplay',
      subjectConfidence,
      summary: `Dual-Cam VS + Gameplay detected (${topCorner.key.toUpperCase()} + ${secondCorner.key.toUpperCase()} corners)`,
      facecamBox: topCorner.box,
      secondaryFacecamBox: secondCorner.box,
      subjectBox: topCorner.box,
      focalTrack: [],
      ...cleanBounds,
    };
  }

  // Single-Cam corner facecam detection (gaming/reaction PiP overlay)
  if (
    totalSkinPixels >= validFrames.length * 16 &&
    cornerShare >= 0.62 &&
    cornerDensity >= 0.045 &&
    edgeRatio >= 0.035
  ) {
    return {
      focalX: 50,
      focalY: 46,
      splitBottomFocalX: 50,
      recommendedLayout: 'facecam-gameplay',
      subjectConfidence,
      summary: `Facecam + Gameplay split detected (facecam in ${topCorner.key.toUpperCase()} corner)`,
      facecamBox: topCorner.box,
      secondaryFacecamBox: null,
      subjectBox: topCorner.box,
      focalTrack: [],
      ...cleanBounds,
    };
  }

  if (isDualSpeakerPodcast) {
    return {
      focalX: leftCenterPct,
      focalY,
      splitBottomFocalX: rightCenterPct,
      recommendedLayout: 'split-screen',
      subjectConfidence,
      summary: `Dual-speaker framing detected (L:${leftCenterPct}% · R:${rightCenterPct}%)`,
      facecamBox: null,
      secondaryFacecamBox: null,
      subjectBox,
      focalTrack: smoothedTrack,
      ...cleanBounds,
    };
  }

  return {
    focalX,
    focalY,
    splitBottomFocalX: rightCenterPct,
    recommendedLayout: 'auto-track',
    subjectConfidence,
    summary: isWideScene
      ? `Action-centered framing locked at X:${focalX}% Y:${focalY}%`
      : `Subject centered at X:${focalX}% Y:${focalY}%`,
    facecamBox: null,
    secondaryFacecamBox: null,
    subjectBox,
    focalTrack: smoothedTrack,
    ...cleanBounds,
  };
}
