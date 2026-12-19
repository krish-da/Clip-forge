import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFramesForActiveFraming,
  buildFfmpegCenteredCropXExpr,
  computePaddedFacecamCrop,
  computeSourceCleanCropFilter,
  computeSubjectCenteredCropX,
  detectSourceCleanVerticalBounds,
  isSkinToneRgb,
  remapFocalYForCleanCrop,
} from './visualFraming';

function makeFrame(
  width: number,
  height: number,
  draw: (x: number, y: number) => [number, number, number]
): Uint8Array {
  const buf = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = draw(x, y);
      const idx = (y * width + x) * 3;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
    }
  }
  return buf;
}

test('isSkinToneRgb identifies natural skin tones and rejects flat dark/blue backgrounds', () => {
  assert.equal(isSkinToneRgb(210, 155, 125), true);
  assert.equal(isSkinToneRgb(165, 112, 85), true);
  assert.equal(isSkinToneRgb(20, 30, 180), false);
  assert.equal(isSkinToneRgb(15, 15, 18), false);
});

test('computeSubjectCenteredCropX puts off-center subjects dead-center and clamps at edges', () => {
  // 16:9 scaled to 1920h -> 3414w, cropping 1080w
  const srcW = 3414;
  const outW = 1080;
  // Subject at 25% -> 853.5px; cropX = 853.5 - 540 = 314px -> viewport [314..1394], center = 854px!
  assert.equal(computeSubjectCenteredCropX(srcW, outW, 25), 314);
  // Subject at 50% -> 1707px; cropX = 1707 - 540 = 1167px
  assert.equal(computeSubjectCenteredCropX(srcW, outW, 50), 1167);
  // Subject near left edge (5%) clamps safely to 0
  assert.equal(computeSubjectCenteredCropX(srcW, outW, 5), 0);
  // Subject near right edge (95%) clamps safely to srcW - outW = 2334
  assert.equal(computeSubjectCenteredCropX(srcW, outW, 95), srcW - outW);
});

test('buildFfmpegCenteredCropXExpr emits static centered expr, cut-aware snap on hard cuts, and smooth pan within shots', () => {
  const staticExpr = buildFfmpegCenteredCropXExpr(1080, 28);
  assert.equal(staticExpr, 'max(0,min(iw-1080,iw*0.2800-540))');

  // Hard cut (25% -> 72%, delta = 47% > 18%) should snap cleanly in 0.10s instead of drifting across empty space
  const hardCutExpr = buildFfmpegCenteredCropXExpr(1080, 50, [
    { t: 0, focalX: 25, focalY: 44 },
    { t: 10, focalX: 72, focalY: 44 },
  ]);
  assert.ok(hardCutExpr.includes('if(lt(t,10.00)'), `expected piecewise time expr, got ${hardCutExpr}`);
  assert.ok(hardCutExpr.includes('/0.10)'), `expected 0.10s cut-snap transition, got ${hardCutExpr}`);
  assert.ok(hardCutExpr.includes('max(0,min(iw-1080,'), 'must clamp crop window safely');

  // Smooth pan (42% -> 54%, delta = 12% <= 18%) across 12 keyframes should ease smoothly over dt
  const smoothTrack = Array.from({ length: 12 }, (_, i) => ({
    t: i * 2,
    focalX: 42 + i,
    focalY: 44,
  }));
  const smoothExpr = buildFfmpegCenteredCropXExpr(1080, 48, smoothTrack);
  assert.ok(smoothExpr.includes('/2.00)'), `expected smooth 2.00s pan segment, got ${smoothExpr}`);
  assert.ok(smoothExpr.includes('if(lt(t,22.00)'), 'must preserve all 12 keyframes (not slice at 6)');
});

test('computePaddedFacecamCrop expands box with headroom and clamps cleanly inside [0, 1]', () => {
  const padded = computePaddedFacecamCrop({ x: 0.78, y: 0.7, w: 0.18, h: 0.24 });
  assert.ok(padded.x >= 0 && padded.x + padded.w <= 1.0001);
  assert.ok(padded.y >= 0 && padded.y + padded.h <= 1.0001);
  assert.ok(padded.w > 0.18, 'expected horizontal padding');
  assert.ok(padded.h > 0.24, 'expected vertical padding');
});

test('analyzeFramesForActiveFraming tracks off-center right-side speaker accurately', () => {
  const w = 64;
  const h = 36;
  const frame1 = makeFrame(w, h, (x, y) => {
    // Speaker positioned on right third (x: 42..54, y: 8..22)
    if (x >= 42 && x <= 54 && y >= 8 && y <= 22) return [205, 150, 120];
    return [18, 22, 32];
  });
  const frame2 = makeFrame(w, h, (x, y) => {
    if (x >= 43 && x <= 55 && y >= 8 && y <= 22) return [215, 156, 125];
    return [18, 22, 32];
  });

  const result = analyzeFramesForActiveFraming([frame1, frame2], w, h);
  assert.equal(result.recommendedLayout, 'auto-track');
  assert.ok(result.focalX >= 66 && result.focalX <= 86, `expected right focalX, got ${result.focalX}`);
  assert.ok(result.focalY >= 28 && result.focalY <= 52, `expected upper-mid focalY, got ${result.focalY}`);
});

test('analyzeFramesForActiveFraming detects dual-speaker podcast split-screen composition', () => {
  const w = 64;
  const h = 36;
  const frame = makeFrame(w, h, (x, y) => {
    const leftSpeaker = x >= 8 && x <= 20 && y >= 8 && y <= 24;
    const rightSpeaker = x >= 44 && x <= 56 && y >= 8 && y <= 24;
    if (leftSpeaker || rightSpeaker) return [205, 148, 118];
    return [16, 18, 26];
  });

  const result = analyzeFramesForActiveFraming([frame, frame], w, h);
  assert.equal(result.recommendedLayout, 'split-screen');
  assert.ok(result.focalX >= 14 && result.focalX <= 36, `expected left speaker focalX, got ${result.focalX}`);
  assert.ok(
    result.splitBottomFocalX >= 64 && result.splitBottomFocalX <= 86,
    `expected right speaker splitBottomFocalX, got ${result.splitBottomFocalX}`
  );
});

test('analyzeFramesForActiveFraming detects corner facecam over high-edge gameplay', () => {
  const w = 64;
  const h = 36;
  const frame = makeFrame(w, h, (x, y) => {
    // Bottom-right facecam box with creator face
    if (x >= 48 && x <= 60 && y >= 24 && y <= 34) return [208, 152, 122];
    // High-contrast non-skin gameplay checkerboard
    return (x + y) % 2 === 0 ? [30, 120, 210] : [18, 45, 70];
  });

  const result = analyzeFramesForActiveFraming([frame, frame], w, h);
  assert.equal(result.recommendedLayout, 'facecam-gameplay');
  assert.ok(result.facecamBox !== null && result.facecamBox !== undefined);
});

test('detectSourceCleanVerticalBounds detects cinema letterbox bars and burned-in bottom subtitles', () => {
  const w = 160;
  const h = 90;
  // Simulate 16:9 trailer with 6% black cinema bars top & bottom + bright outlined white subtitles at y=75..81 (83%..90%)
  const frame = makeFrame(w, h, (x, y) => {
    if (y < 6 || y >= 84) return [4, 4, 6]; // cinema black bars
    // Burned-in crisp white/black alternating subtitle characters across center 30%..70%
    if (y >= 74 && y <= 81 && x >= 35 && x <= 125) {
      return (x + y) % 2 === 0 ? [245, 245, 245] : [12, 12, 14];
    }
    // Mid-tone warm scene
    return [90, 70, 52];
  });

  const bounds = detectSourceCleanVerticalBounds([frame, frame], w, h);
  assert.ok(bounds.sourceCropTopPct >= 5, `expected top letterbox crop >=5%, got ${bounds.sourceCropTopPct}`);
  assert.equal(bounds.hasBurnedInSubtitles, true, 'expected burned-in bottom subtitles to be detected');
  assert.ok(
    bounds.sourceCropBottomPct <= 84,
    `expected clean bottom edge <=84% to clear subtitles, got ${bounds.sourceCropBottomPct}`
  );

  const cleanCrop = computeSourceCleanCropFilter({
    sourceCropTopPct: bounds.sourceCropTopPct,
    sourceCropBottomPct: bounds.sourceCropBottomPct,
    cleanSourceSubtitles: true,
  });
  assert.ok(cleanCrop && cleanCrop.filter.startsWith('crop=w=iw:'), `expected valid FFmpeg crop filter, got ${cleanCrop?.filter}`);

  const remappedY = remapFocalYForCleanCrop(50, cleanCrop.topFrac, cleanCrop.bottomFrac);
  assert.ok(remappedY > 50 && remappedY <= 82, `expected focalY to shift slightly lower inside cropped frame, got ${remappedY}`);

  // When cleanSourceSubtitles is explicitly false, filter must return null
  assert.equal(
    computeSourceCleanCropFilter({
      sourceCropTopPct: bounds.sourceCropTopPct,
      sourceCropBottomPct: bounds.sourceCropBottomPct,
      cleanSourceSubtitles: false,
    }),
    null
  );
});

test('detectSourceCleanVerticalBounds catches sparse 1-frame 2-line yellow/gray subtitles at y=70%..82%', () => {
  const w = 160;
  const h = 90;
  const cleanFrame = makeFrame(w, h, () => [80, 65, 55]);
  // Only 1 out of 6 frames has a 2-line light-yellow subtitle band starting at y=65 (~72%)
  const subFrame = makeFrame(w, h, (x, y) => {
    if (y >= 65 && y <= 76 && x >= 30 && x <= 130) {
      return (x + y) % 2 === 0 ? [220, 210, 95] : [18, 18, 20];
    }
    return [80, 65, 55];
  });

  const bounds = detectSourceCleanVerticalBounds(
    [cleanFrame, cleanFrame, subFrame, cleanFrame, cleanFrame, cleanFrame],
    w,
    h
  );
  assert.equal(bounds.hasBurnedInSubtitles, true, 'expected sparse 1-frame subtitle band to be detected');
  assert.ok(
    bounds.sourceCropBottomPct <= 72 && bounds.sourceCropBottomPct >= 70,
    `expected bottom trim around 70..72%, got ${bounds.sourceCropBottomPct}`
  );
  const manualCrop = computeSourceCleanCropFilter({
    sourceCropTopPct: 0,
    sourceCropBottomPct: 70,
    cleanSourceSubtitles: true,
  });
  assert.ok(manualCrop && manualCrop.bottomFrac === 0.7, 'expected 70% manual bottom subtitle trim to work');
});

test('computeOptimizedFacecamGameplaySplit produces crisp 38/62 Single-Cam and 34/66 Dual-Cam VS geometry', async () => {
  const { computeOptimizedFacecamGameplaySplit, reconcileStreamFacecamConsensus } = await import(
    './visualFraming'
  );

  // Single-Cam (bottom-left facecam): 38% top facecam, 4px divider, 62% bottom gameplay shifted right to avoid photobomb
  const single = computeOptimizedFacecamGameplaySplit({
    facecamBox: { x: 0.02, y: 0.68, w: 0.22, h: 0.26 },
    outWidth: 1080,
    outHeight: 1920,
    sourceAspect: 16 / 9,
  });
  assert.equal(single.mode, 'single-cam');
  assert.equal(single.dividerHeight, 4);
  assert.ok(single.topHeight >= 700 && single.topHeight <= 760, `Expected ~38% topHeight (~730px), got ${single.topHeight}`);
  assert.equal(single.topHeight + single.dividerHeight + single.bottomHeight, 1920);
  assert.ok(single.gameplayFocalX > 50, `Expected gameplay focalX shifted right away from left facecam, got ${single.gameplayFocalX}`);

  // Dual-Cam VS (Host bottom-left + Guest top-right): 34% top split, 4px center divider, 66% bottom gameplay
  const dual = computeOptimizedFacecamGameplaySplit({
    facecamBox: { x: 0.02, y: 0.68, w: 0.22, h: 0.26 },
    secondaryFacecamBox: { x: 0.76, y: 0.04, w: 0.22, h: 0.24 },
    outWidth: 1080,
    outHeight: 1920,
    sourceAspect: 16 / 9,
  });
  assert.equal(dual.mode, 'dual-cam');
  assert.ok(dual.secondaryFacecamCrop !== null);
  assert.ok(dual.topHeight >= 630 && dual.topHeight <= 680, `Expected ~34% topHeight (~652px), got ${dual.topHeight}`);
  assert.equal(dual.topHeight + dual.dividerHeight + dual.bottomHeight, 1920);

  // Stream-Level Facecam Consensus: propagates dominant facecam to missed local-CV gameplay clip,
  // while strictly preserving AI Vision fullscreen talking-head clip!
  const reconciled = reconcileStreamFacecamConsensus([
    {
      id: 'c1',
      reframe: {
        layoutMode: 'facecam-gameplay',
        facecamBox: { x: 0.02, y: 0.68, w: 0.22, h: 0.26 },
        secondaryFacecamBox: null,
        framingSummary: 'AI Vision detected corner facecam over gameplay',
      },
    },
    {
      id: 'c2',
      reframe: {
        layoutMode: 'facecam-gameplay',
        facecamBox: { x: 0.03, y: 0.67, w: 0.21, h: 0.27 },
        secondaryFacecamBox: null,
        framingSummary: 'AI Vision detected corner facecam over gameplay',
      },
    },
    {
      id: 'c3-missed-local',
      reframe: {
        layoutMode: 'auto-track',
        facecamBox: null,
        secondaryFacecamBox: null,
        framingSummary: 'Action-centered framing locked at X:50% Y:46%',
      },
    },
    {
      id: 'c4-fullscreen-cam',
      reframe: {
        layoutMode: 'auto-track',
        facecamBox: null,
        secondaryFacecamBox: null,
        framingSummary: 'AI Vision locked onto close-up talking-head host centered in studio',
      },
    },
  ]);

  const c3Update = reconciled.find((u) => u.clipId === 'c3-missed-local');
  const c4Update = reconciled.find((u) => u.clipId === 'c4-fullscreen-cam');
  assert.ok(c3Update, 'Missed local-CV stream clip should be promoted by stream facecam consensus');
  assert.equal(c3Update!.layoutMode, 'facecam-gameplay');
  assert.ok(c3Update!.facecamBox !== null, 'Promoted clip should receive averaged consensus facecamBox');
  assert.equal(c4Update, undefined, 'AI-Vision-verified fullscreen talking-head clip must NOT be overwritten');
});

test('analyzeFramesForActiveFraming detects Dual-Cam VS co-stream corners before podcast split-screen', () => {
  const w = 64;
  const h = 36;
  const frame = makeFrame(w, h, (x, y) => {
    // Bottom-left host facecam + top-right guest facecam over colorful gameplay
    const hostCam = x >= 2 && x <= 14 && y >= 24 && y <= 34;
    const guestCam = x >= 50 && x <= 62 && y >= 2 && y <= 12;
    if (hostCam || guestCam) return [210, 152, 122];
    return (x + y) % 2 === 0 ? [28, 128, 215] : [18, 42, 72];
  });

  const result = analyzeFramesForActiveFraming([frame, frame], w, h);
  assert.equal(result.recommendedLayout, 'facecam-gameplay');
  assert.ok(result.facecamBox !== null, 'Expected primary facecamBox');
  assert.ok(result.secondaryFacecamBox !== null && result.secondaryFacecamBox !== undefined, 'Expected secondaryFacecamBox for Dual-Cam VS');
});



