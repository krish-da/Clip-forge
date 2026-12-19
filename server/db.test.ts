import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Clip, Project } from '../src/shared/types.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-db-test-'));
process.env.CLIPFORGE_DB_PATH = path.join(tmpDir, 'test.sqlite');

const { dbStore } = await import('./db.ts');

function buildSampleProject(id: string): Project {
  const now = new Date().toISOString();
  return {
    id,
    title: 'Test Stream',
    sourceType: 'upload',
    platform: 'upload',
    sourceUrl: null,
    videoUrl: '/uploads/sample.mp4',
    thumbnailUrl: '',
    duration: 120,
    language: 'English',
    clipPrompt: 'Best highlights',
    targetClipLength: 'auto',
    status: 'ready',
    clipCount: 0,
    transcript: [],
    createdAt: now,
    updatedAt: now,
  };
}

function buildSampleClip(id: string, projectId: string): Clip {
  const now = new Date().toISOString();
  return {
    id,
    projectId,
    title: 'Huge Comeback Play',
    hookLine: 'Wait until the final second!',
    rationale: 'High pacing hook',
    socialCaption: 'Wait until the final second #Shorts',
    hashtags: ['#Shorts', '#Gaming'],
    startTime: 10,
    endTime: 32,
    duration: 22,
    viralityScore: 91,
    breakdown: { hook: 92, flow: 89, engagement: 90, trend: 88 },
    transcriptExcerpt: 'Wait until the final second! No way he pulled that off.',
    captionStyle: {
      enabled: true,
      preset: 'hormozi',
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 28,
      uppercase: true,
      highlightColor: '#FACC15',
      textColor: '#FFFFFF',
      positionY: 74,
      wordsPerLine: 4,
      showEmojis: false,
      languageMode: 'original',
    },
    reframe: {
      aspectRatio: '9:16',
      layoutMode: 'auto-track',
      zoom: 1,
      focalX: 50,
      focalY: 42,
      splitBottomFocalX: 74,
    },
    bRoll: [],
    audio: {
      originalVolume: 1,
      enhanceAudio: true,
      removeSilences: true,
      voiceOverText: '',
      voiceOverVoice: 'Kore',
      voiceOverVolume: 0.9,
      voiceOverUrl: null,
      duckOriginalUnderVo: true,
    },
    color: { preset: 'neutral', exposure: 0, contrast: 0, saturation: 0 },
    brand: {
      brandTemplateId: null,
      watermarkText: '',
      watermarkPosition: 'none',
      introTitleCard: false,
    },
    renderedVideoUrl: null,
    lastRenderedAt: null,
    renderQuality: '4k',
    hookConfig: {
      enabled: true,
      archetype: 'bold-question-card',
      headline: 'NO WAY HE PULLED THAT OFF',
      eyebrow: 'CLUTCH MOMENT',
      accentColor: '#FACC15',
      position: 'auto',
      durationSec: 2.5,
      score: 88,
    },
    editingPolicy: {
      allowZoom: true,
      allowInteriorCuts: true,
      allowSubtitles: true,
      allowHookBanner: true,
      allowCoverIntro: true,
      allowBRoll: true,
      allowColorGrade: true,
      allowProgressBar: true,
      allowWatermark: true,
      allowOnScreenText: true,
      allowBackgroundMusic: true,
      allowSfx: true,
      allowAiVoiceover: true,
      allowAudioProcessing: true,
      allowSilenceRemoval: true,
      strictOriginalAudioOnly: false,
      preserveSourceAspect: false,
      prohibitedReasons: {},
      appliedOverrides: [],
      summary: 'Standard pro-editor policy active',
    },
    webResearchHistory: [],
    createdAt: now,
    updatedAt: now,
  };
}

test('dbStore persists full clip schema including hookConfig, renderQuality, editingPolicy, and webResearchHistory', () => {
  const proj = dbStore.createProject(buildSampleProject('proj-dbtest-1'));
  assert.equal(proj.id, 'proj-dbtest-1');

  const clip = buildSampleClip('clip-dbtest-1', proj.id);
  const created = dbStore.createClip(clip);
  assert.equal(created.id, clip.id);

  const fetched = dbStore.getClip(clip.id);
  assert.ok(fetched);
  assert.equal(fetched.renderQuality, '4k');
  assert.equal(fetched.hookConfig?.headline, 'NO WAY HE PULLED THAT OFF');
  assert.equal(fetched.editingPolicy?.allowHookBanner, true);

  // Overlapping clip should be rejected cleanly by createClipIfUnique
  const duplicate = buildSampleClip('clip-dbtest-dup', proj.id);
  assert.equal(dbStore.createClipIfUnique(duplicate), null);

  // Update clip and confirm persistence
  const updated = dbStore.updateClip(clip.id, {
    title: 'Final Clutch Play',
    renderQuality: '1080p',
    startTime: 12,
    endTime: 30,
  });
  assert.equal(updated?.title, 'Final Clutch Play');
  assert.equal(updated?.renderQuality, '1080p');
  assert.equal(updated?.duration, 18);

  // Clean delete
  assert.equal(dbStore.deleteClip(clip.id), true);
  assert.equal(dbStore.getClip(clip.id), null);
  assert.equal(dbStore.deleteProject(proj.id), true);
});
