import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import {
  generateSrt,
  generateVtt,
  parseVideoUrl,
  splitClipAtTime,
} from './src/shared/clipLogic.ts';
import { fuseVisualAndSemanticCutPoints } from './src/shared/sceneDetection.ts';
import { enrichTranscriptWithPronunciation } from './src/shared/transliteration.ts';
import {
  auditClipCampaignCompliance,
  enforceClipCampaignCompliance,
} from './src/shared/campaignCompliance.ts';
import { buildEditingPolicyFromInstructions } from './src/shared/instructionPolicy.ts';
import {
  DEFAULT_UPLOAD_CHUNK_BYTES,
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_UPLOAD_CHUNK_BYTES,
} from './src/shared/chunkedUpload.ts';
import type {
  AspectRatioMode,
  BrandTemplate,
  Clip,
  EditorWebResearchFocus,
  HookArchetype,
  Project,
  QueueStateSnapshot,
  SceneDetectionSensitivity,
  TranscriptSegment,
  WatermarkPosition,
} from './src/shared/types.ts';
import {
  MEDIA_DIR,
  RENDERS_DIR,
  UPLOADS_DIR,
  dbStore,
  purgeSyntheticSeedData,
} from './server/db.ts';
import {
  designSmartHookWithGemini,
  detectSemanticSceneShiftsWithGemini,
  enhanceClipCopyWithGemini,
  generateCoverConceptWithGemini,
  isGeminiConfigured,
  researchAndBuildViralSeoWithWeb,
  researchEditorTopicWithWeb,
  translateClipTranscriptToEnglish,
} from './server/gemini.ts';
import {
  HUGGINGFACE_COVER_MODELS,
  generateReelCoverThumbnail,
  isHuggingFaceConfigured,
} from './server/huggingface.ts';
import {
  clearYouTubeCookiesFile,
  ensureYtDlpBinary,
  getYouTubeExtractorStatus,
  saveYouTubeCookiesFile,
  verifyYouTubeCookiesLive,
} from './server/ingest.ts';
import { mintYouTubePoTokens } from './server/poToken.ts';
import {
  detectOptimalVisualFraming,
  downloadLogoFromUrlToUploads,
  extractClipContactSheetJpeg,
  extractClipPreviewSource,
  extractDetailedVisualTransitions,
  replaceReelCoverFrame,
  resolvePublicMediaToDisk,
  resolveSafeMediaPath,
  saveNormalizedLogoBufferToUploads,
} from './server/media.ts';
import { getCeleryRedisBlueprint, taskQueue } from './server/queue.ts';

purgeSyntheticSeedData();

const ALLOWED_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.mp3', '.wav', '.m4a']);
const ALLOWED_BROLL_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_LOGO_EXTENSIONS = new Set(['.png', '.webp', '.jpg', '.jpeg', '.svg']);

const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.mp4';
    cb(null, `upload-${Date.now()}-${uuidv4().slice(0, 8)}${safeExt}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  // Disk-streamed uploads supporting 12–15 hour recordings (up to 16 GB) with zero RAM buffering
  limits: { fileSize: 16 * 1024 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      cb(new Error('Unsupported file type. Upload MP4, MOV, WebM, MKV, MP3, WAV, or M4A.'));
      return;
    }
    cb(null, true);
  },
});

const bRollUploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_BROLL_EXTENSIONS.has(ext) ? ext : '.jpg';
    cb(null, `broll-user-${Date.now()}-${uuidv4().slice(0, 6)}${safeExt}`);
  },
});

const bRollUpload = multer({
  storage: bRollUploadStorage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_BROLL_EXTENSIONS.has(ext)) {
      cb(new Error('Unsupported B-roll format. Upload JPG, PNG, or WebP graphics/photos.'));
      return;
    }
    cb(null, true);
  },
});

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

function parseWatermarkPos(raw?: unknown, hasLogo = false): WatermarkPosition {
  if (
    raw === 'bottom-center' ||
    raw === 'bottom-right' ||
    raw === 'bottom-left' ||
    raw === 'top-right' ||
    raw === 'top-left' ||
    raw === 'none'
  ) {
    return raw === 'none' && hasLogo ? 'bottom-right' : raw;
  }
  return hasLogo ? 'bottom-right' : 'none';
}

function parseAspectRatio(raw: unknown): AspectRatioMode {
  return raw === '16:9' || raw === '1:1' ? raw : '9:16';
}

function clampClipCount(raw: unknown, fallback = 6): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(25, Math.round(n)));
}

function isMediaUrlReferencedElsewhere(
  publicUrl: string,
  excludeProjectId?: string,
  excludeClipId?: string
): boolean {
  const allProjects = dbStore.listProjectsSummary();
  for (const proj of allProjects) {
    if (excludeProjectId && proj.id === excludeProjectId) continue;
    if (
      proj.videoUrl === publicUrl ||
      proj.thumbnailUrl === publicUrl ||
      proj.watermarkLogoUrl === publicUrl
    ) {
      return true;
    }
    const projClips = dbStore.listClips(proj.id);
    for (const c of projClips) {
      if (excludeClipId && c.id === excludeClipId) continue;
      if (
        c.renderedVideoUrl === publicUrl ||
        c.coverThumbnailUrl === publicUrl ||
        c.audio?.voiceOverUrl === publicUrl ||
        c.brand?.watermarkLogoUrl === publicUrl
      ) {
        return true;
      }
    }
  }
  return false;
}

function sanitizeClipPatch(
  rawBody: Record<string, unknown>,
  existing: Clip
): { patch: Partial<Clip>; error?: string } {
  const patch: Partial<Clip> = {};

  if (typeof rawBody.title === 'string') {
    patch.title = rawBody.title.trim().slice(0, 120) || existing.title;
  }
  if (typeof rawBody.hookLine === 'string') {
    patch.hookLine = rawBody.hookLine.trim().slice(0, 220);
  }
  if (typeof rawBody.rationale === 'string') {
    patch.rationale = rawBody.rationale.trim().slice(0, 400);
  }
  if (typeof rawBody.socialCaption === 'string') {
    patch.socialCaption = rawBody.socialCaption.trim().slice(0, 2200);
  }
  if (Array.isArray(rawBody.hashtags)) {
    patch.hashtags = rawBody.hashtags
      .map((h) => String(h || '').trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  if (typeof rawBody.transcriptExcerpt === 'string') {
    patch.transcriptExcerpt = rawBody.transcriptExcerpt.slice(0, 4000);
  }
  if (rawBody.onScreenText === null || typeof rawBody.onScreenText === 'string') {
    patch.onScreenText =
      rawBody.onScreenText === null ? null : rawBody.onScreenText.trim().slice(0, 160);
  }
  if (rawBody.onScreenTextCategory === null || typeof rawBody.onScreenTextCategory === 'string') {
    patch.onScreenTextCategory =
      rawBody.onScreenTextCategory === null
        ? null
        : rawBody.onScreenTextCategory.trim().slice(0, 80);
  }
  if (rawBody.onScreenTextStyle && typeof rawBody.onScreenTextStyle === 'object') {
    patch.onScreenTextStyle = rawBody.onScreenTextStyle as Clip['onScreenTextStyle'];
  }

  let nextStart = existing.startTime;
  let nextEnd = existing.endTime;
  if (rawBody.startTime !== undefined) {
    const s = Number(rawBody.startTime);
    if (!Number.isFinite(s) || s < 0) {
      return { patch, error: 'startTime must be a non-negative number.' };
    }
    nextStart = Number(s.toFixed(2));
    patch.startTime = nextStart;
  }
  if (rawBody.endTime !== undefined) {
    const e = Number(rawBody.endTime);
    if (!Number.isFinite(e) || e <= 0) {
      return { patch, error: 'endTime must be a positive number.' };
    }
    nextEnd = Number(e.toFixed(2));
    patch.endTime = nextEnd;
  }
  if (nextEnd - nextStart < 1) {
    return { patch, error: 'Clip endTime must be at least 1 second after startTime.' };
  }

  if (rawBody.renderQuality === '4k' || rawBody.renderQuality === '1080p') {
    patch.renderQuality = rawBody.renderQuality;
  }
  if (rawBody.captionStyle && typeof rawBody.captionStyle === 'object') {
    const cs = { ...existing.captionStyle, ...(rawBody.captionStyle as Partial<Clip['captionStyle']>) };
    if (Number.isFinite(Number(cs.fontSize))) {
      cs.fontSize = Math.max(12, Math.min(72, Math.round(Number(cs.fontSize))));
    }
    if (Number.isFinite(Number(cs.positionY))) {
      cs.positionY = Math.max(10, Math.min(92, Number(cs.positionY)));
    }
    patch.captionStyle = cs;
  }
  if (rawBody.reframe && typeof rawBody.reframe === 'object') {
    const rf = { ...existing.reframe, ...(rawBody.reframe as Partial<Clip['reframe']>) };
    rf.aspectRatio = parseAspectRatio(rf.aspectRatio);
    if (Number.isFinite(Number(rf.zoom))) {
      rf.zoom = Math.max(0.8, Math.min(2.5, Number(rf.zoom)));
    }
    if (Number.isFinite(Number(rf.focalX))) {
      rf.focalX = Math.max(0, Math.min(100, Number(rf.focalX)));
    }
    if (Number.isFinite(Number(rf.focalY))) {
      rf.focalY = Math.max(0, Math.min(100, Number(rf.focalY)));
    }
    patch.reframe = rf;
  }
  if (Array.isArray(rawBody.bRoll)) {
    patch.bRoll = rawBody.bRoll.slice(0, 12) as Clip['bRoll'];
  }
  if (rawBody.audio && typeof rawBody.audio === 'object') {
    const au = { ...existing.audio, ...(rawBody.audio as Partial<Clip['audio']>) };
    if (Number.isFinite(Number(au.originalVolume))) {
      au.originalVolume = Math.max(0, Math.min(2, Number(au.originalVolume)));
    }
    if (Number.isFinite(Number(au.voiceOverVolume))) {
      au.voiceOverVolume = Math.max(0, Math.min(2, Number(au.voiceOverVolume)));
    }
    patch.audio = au;
  }
  if (rawBody.color && typeof rawBody.color === 'object') {
    patch.color = { ...existing.color, ...(rawBody.color as Partial<Clip['color']>) };
  }
  if (rawBody.brand && typeof rawBody.brand === 'object') {
    patch.brand = { ...existing.brand, ...(rawBody.brand as Partial<Clip['brand']>) };
  }
  if (rawBody.editPlan && typeof rawBody.editPlan === 'object') {
    patch.editPlan = rawBody.editPlan as Clip['editPlan'];
  }
  if (Array.isArray(rawBody.translatedCaptions)) {
    patch.translatedCaptions = rawBody.translatedCaptions as Clip['translatedCaptions'];
  }
  if (rawBody.sceneDetection && typeof rawBody.sceneDetection === 'object') {
    patch.sceneDetection = rawBody.sceneDetection as Clip['sceneDetection'];
  }
  if (rawBody.seoPack && typeof rawBody.seoPack === 'object') {
    patch.seoPack = rawBody.seoPack as Clip['seoPack'];
  }
  if (rawBody.hookConfig && typeof rawBody.hookConfig === 'object') {
    patch.hookConfig = rawBody.hookConfig as Clip['hookConfig'];
  }
  if (rawBody.editingPolicy && typeof rawBody.editingPolicy === 'object') {
    patch.editingPolicy = rawBody.editingPolicy as Clip['editingPolicy'];
  }

  return { patch };
}

const app = express();
app.use(express.json({ limit: '30mb' }));
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Accept');
  next();
});

// Confined static media delivery with explicit Range support and optional download disposition
function serveConfinedDir(baseDir: string): express.RequestHandler {
  return (req, res) => {
    try {
      const requested = path.basename(req.params.filename || '');
      const fullPath = resolveSafeMediaPath(baseDir, requested);
      if (!fs.existsSync(fullPath)) {
        res.status(404).json({ error: 'Media asset not found.' });
        return;
      }
      const ext = path.extname(requested).toLowerCase();
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (ext === '.mp4') {
        res.setHeader('Content-Type', 'video/mp4');
      } else if (ext === '.jpg' || ext === '.jpeg') {
        res.setHeader('Content-Type', 'image/jpeg');
      } else if (ext === '.png') {
        res.setHeader('Content-Type', 'image/png');
      } else if (ext === '.webp') {
        res.setHeader('Content-Type', 'image/webp');
      } else if (ext === '.svg') {
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      } else if (ext === '.gif') {
        res.setHeader('Content-Type', 'image/gif');
      }
      res.setHeader('Accept-Ranges', 'bytes');
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${requested.replace(/"/g, '')}"`);
      }
      res.sendFile(fullPath, { acceptRanges: true });
    } catch {
      res.status(400).json({ error: 'Invalid media path.' });
    }
  };
}

app.get('/media/:filename', serveConfinedDir(MEDIA_DIR));
app.get('/uploads/:filename', serveConfinedDir(UPLOADS_DIR));
app.get('/renders/:filename', serveConfinedDir(RENDERS_DIR));

// Health & Capabilities
app.get('/api/health', async (_req, res) => {
  const extractor = await getYouTubeExtractorStatus();
  res.json({
    ok: true,
    geminiReady: isGeminiConfigured(),
    youtubeApiReady: Boolean(process.env.YOUTUBE_DATA_API_KEY?.trim()),
    apifyReady: false,
    ytDlpReady: extractor.ytDlpReady,
    cookiesLoaded: extractor.cookiesLoaded,
    brokerMode: process.env.REDIS_URL ? 'redis-celery' : 'local-sqlite',
  });
});

// Free Unlimited Stream Extractor (yt-dlp + Optional Netscape cookies.txt)
app.get('/api/extractor/status', async (_req, res) => {
  const status = await getYouTubeExtractorStatus();
  res.json(status);
});

app.post('/api/extractor/cookies', async (req, res) => {
  const content = typeof req.body?.content === 'string' ? req.body.content : '';
  if (!content.trim()) {
    res.status(400).json({ error: 'Please paste or upload a valid Netscape cookies.txt file.' });
    return;
  }
  if (content.length > 2 * 1024 * 1024) {
    res.status(400).json({ error: 'cookies.txt file is too large (max 2 MB).' });
    return;
  }
  try {
    const result = saveYouTubeCookiesFile(content);
    const liveCheck = await verifyYouTubeCookiesLive();
    const status = await getYouTubeExtractorStatus();
    res.json({ ...result, liveCheck, status });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Invalid cookies.txt content.',
    });
  }
});

app.delete('/api/extractor/cookies', async (_req, res) => {
  clearYouTubeCookiesFile();
  const status = await getYouTubeExtractorStatus();
  res.json({ ok: true, status });
});

app.get('/api/assets/broll', (_req, res) => {
  res.json(dbStore.listBRollAssets());
});

app.post('/api/assets/broll/upload', (req, res) => {
  bRollUpload.single('file')(req, res, (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'B-roll upload failed.' });
      return;
    }
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Please select a JPG, PNG, or WebP file to upload.' });
      return;
    }
    const body = req.body as Record<string, string | undefined>;
    const label =
      (body.label && body.label.trim()) ||
      path.basename(file.originalname, path.extname(file.originalname));
    const category = (body.category && body.category.trim()) || 'User Media';
    const rawTags = String(body.tags || '')
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const license = (body.license && body.license.trim()) || 'User Uploaded Media (Owned)';

    const created = dbStore.createBRollAsset({
      id: `broll-user-${uuidv4().slice(0, 8)}`,
      label: label.slice(0, 60),
      category: category.slice(0, 40),
      assetUrl: `/uploads/${file.filename}`,
      tags: rawTags.length > 0 ? rawTags : label.toLowerCase().split(/\s+/).filter(Boolean),
      license: license.slice(0, 80),
      source: 'user',
    });

    res.status(201).json(created);
  });
});

app.delete('/api/assets/broll/:id', (req, res) => {
  const deleted = dbStore.deleteBRollAsset(req.params.id);
  if (!deleted) {
    res.status(404).json({ error: 'Custom B-roll asset not found (built-in stock assets cannot be deleted).' });
    return;
  }
  res.json({ ok: true });
});

// Logo Watermark Asset Upload (Base64 JSON Image, Multipart File, OR Remote Image URL)
app.post('/api/assets/logo-upload', async (req, res) => {
  try {
    const contentType = (req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl.trim() : '';
      const filename = typeof req.body?.filename === 'string' ? req.body.filename.trim() : 'logo.png';

      if (dataUrl) {
        const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
        const mime = match ? match[1] : 'image/png';
        const base64Payload = match ? match[2] : dataUrl;
        const buf = Buffer.from(base64Payload, 'base64');
        const saved = await saveNormalizedLogoBufferToUploads(buf, 'logo-user', mime);
        if (!saved) {
          res.status(400).json({
            error:
              'Could not decode that logo file as an image. Please select a valid PNG, WebP, AVIF, SVG, or JPG image.',
          });
          return;
        }
        res.status(201).json({
          logoUrl: saved.localUrl,
          filename: filename || 'logo.png',
          source: 'upload',
        });
        return;
      }

      const rawUrl = String(req.body?.url || '').trim();
      if (!rawUrl) {
        res.status(400).json({ error: 'Please provide a logo image URL or upload a local logo file.' });
        return;
      }
      if (resolvePublicMediaToDisk(rawUrl)) {
        res.status(201).json({ logoUrl: rawUrl, source: 'local' });
        return;
      }
      const downloaded = await downloadLogoFromUrlToUploads(rawUrl);
      if (!downloaded) {
        res.status(400).json({
          error:
            'Could not pull an image directly from that link (it may require login or be a viewer page). Save/download the logo image locally and click Upload Logo PNG.',
        });
        return;
      }
      res.status(201).json({ logoUrl: downloaded.localUrl, source: 'remote-url' });
      return;
    }

    logoUpload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Logo upload failed.' });
        return;
      }
      const file = req.file;
      if (!file || !file.buffer) {
        res.status(400).json({ error: 'Please select a PNG, WebP, AVIF, SVG, or JPG logo file.' });
        return;
      }
      void saveNormalizedLogoBufferToUploads(file.buffer, 'logo-user', file.mimetype || '')
        .then((saved) => {
          if (!saved) {
            res.status(400).json({
              error:
                'Unsupported or unreadable image file. Please select a valid PNG, WebP, AVIF, SVG, or JPG logo.',
            });
            return;
          }
          res.status(201).json({
            logoUrl: saved.localUrl,
            filename: file.originalname,
            source: 'upload',
          });
        })
        .catch((saveErr) => {
          res.status(500).json({
            error: saveErr instanceof Error ? saveErr.message : 'Failed to process logo image.',
          });
        });
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Logo upload failed unexpectedly.',
    });
  }
});

// Projects CRUD & Ingestion
app.get('/api/projects', (_req, res) => {
  res.json(dbStore.listProjectsSummary());
});

app.get('/api/projects/:id', (req, res) => {
  const project = dbStore.getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const clips = dbStore.listClips(project.id).map((clip) => {
    if (clip.renderedVideoUrl && !resolvePublicMediaToDisk(clip.renderedVideoUrl)) {
      dbStore.updateClip(clip.id, { renderedVideoUrl: null, lastRenderedAt: null });
      return { ...clip, renderedVideoUrl: null, lastRenderedAt: null };
    }
    return clip;
  });
  res.json({ project, clips });
});

app.post('/api/projects/url', (req, res) => {
  const {
    url,
    clipPrompt = '',
    targetClipLength = '10-30',
    aspectRatio = '9:16',
    brandTemplateId = null,
    language = 'English',
    maxClips = 6,
    campaignInstructions = '',
    watermarkLogoUrl = null,
    watermarkPosition,
  } = req.body as {
    url?: string;
    clipPrompt?: string;
    targetClipLength?: Project['targetClipLength'];
    aspectRatio?: AspectRatioMode;
    brandTemplateId?: string | null;
    language?: string;
    maxClips?: number;
    campaignInstructions?: string;
    watermarkLogoUrl?: string | null;
    watermarkPosition?: WatermarkPosition;
  };

  const parsed = parseVideoUrl(String(url || ''));
  if (!parsed.valid || !parsed.normalizedUrl || !parsed.platform) {
    res.status(400).json({ error: parsed.error || 'Please provide a valid supported video URL.' });
    return;
  }

  const cleanLogoUrl =
    typeof watermarkLogoUrl === 'string' && watermarkLogoUrl.trim()
      ? watermarkLogoUrl.trim().slice(0, 600)
      : null;
  const cleanInstructions = String(campaignInstructions || '').trim().slice(0, 10000);

  const now = new Date().toISOString();
  const projectId = `proj-${uuidv4().slice(0, 8)}`;
  const project = dbStore.createProject({
    id: projectId,
    title: parsed.youtubeId ? `YouTube Stream (${parsed.youtubeId})` : `${parsed.platform.toUpperCase()} Import`,
    sourceType: 'url',
    platform: parsed.platform,
    sourceUrl: parsed.normalizedUrl,
    videoUrl: null,
    thumbnailUrl: parsed.youtubeId ? `https://i.ytimg.com/vi/${parsed.youtubeId}/hqdefault.jpg` : '',
    duration: 0,
    language: String(language || 'English'),
    clipPrompt: String(clipPrompt || '').slice(0, 300),
    targetClipLength:
      targetClipLength === '10-30' ||
      targetClipLength === '30-60' ||
      targetClipLength === '60-90'
        ? targetClipLength
        : 'auto',
    status: 'queued',
    transcript: [],
    campaignInstructions: cleanInstructions || undefined,
    watermarkLogoUrl: cleanLogoUrl,
    watermarkPosition: parseWatermarkPos(watermarkPosition, Boolean(cleanLogoUrl)),
    createdAt: now,
    updatedAt: now,
  });

  const job = taskQueue.enqueue({
    type: 'ingest_and_clip',
    projectId: project.id,
    title: `ClipAnything: ${project.title}`,
    priority: 'normal',
    payload: {
      aspectRatio: parseAspectRatio(aspectRatio),
      brandTemplateId,
      maxClips: clampClipCount(maxClips, 6),
    },
  });

  res.status(201).json({ project, job });
});

interface UploadProjectMeta {
  title?: string;
  language?: string;
  clipPrompt?: string;
  targetClipLength?: string;
  aspectRatio?: string;
  brandTemplateId?: string | null;
  maxClips?: number;
  campaignInstructions?: string;
  watermarkLogoUrl?: string | null;
  watermarkPosition?: string;
}

function createUploadedProjectAndEnqueue(
  savedFilename: string,
  originalFilename: string,
  meta: UploadProjectMeta
) {
  const cleanTitle =
    (meta.title && meta.title.trim()) ||
    path.basename(originalFilename, path.extname(originalFilename));
  const now = new Date().toISOString();
  const projectId = `proj-${uuidv4().slice(0, 8)}`;
  const targetLen = meta.targetClipLength;
  const cleanLogoUrl =
    meta.watermarkLogoUrl && meta.watermarkLogoUrl.trim()
      ? meta.watermarkLogoUrl.trim().slice(0, 600)
      : null;
  const cleanInstructions = String(meta.campaignInstructions || '').trim().slice(0, 10000);

  const project = dbStore.createProject({
    id: projectId,
    title: cleanTitle.slice(0, 120),
    sourceType: 'upload',
    platform: 'upload',
    sourceUrl: null,
    videoUrl: `/uploads/${savedFilename}`,
    thumbnailUrl: '',
    duration: 0,
    language: meta.language || 'English',
    clipPrompt: (meta.clipPrompt || '').slice(0, 300),
    targetClipLength:
      targetLen === '10-30' || targetLen === '30-60' || targetLen === '60-90'
        ? targetLen
        : 'auto',
    status: 'queued',
    transcript: [],
    campaignInstructions: cleanInstructions || undefined,
    watermarkLogoUrl: cleanLogoUrl,
    watermarkPosition: parseWatermarkPos(meta.watermarkPosition, Boolean(cleanLogoUrl)),
    createdAt: now,
    updatedAt: now,
  });

  const job = taskQueue.enqueue({
    type: 'ingest_and_clip',
    projectId: project.id,
    title: `Transcribe & Clip: ${project.title}`,
    priority: 'normal',
    payload: {
      aspectRatio: parseAspectRatio(meta.aspectRatio),
      brandTemplateId: meta.brandTemplateId || null,
      maxClips: clampClipCount(meta.maxClips, 6),
    },
  });

  return { project, job };
}

interface ChunkedUploadSession {
  uploadId: string;
  originalFilename: string;
  finalFilename: string;
  partPath: string;
  finalPath: string;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: Set<number>;
  receivedBytes: number;
  meta: UploadProjectMeta;
  createdAt: number;
  updatedAt: number;
}

const chunkedUploads = new Map<string, ChunkedUploadSession>();

function cleanupStaleChunkedUploads(): void {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, session] of chunkedUploads.entries()) {
    if (session.updatedAt < cutoff) {
      if (fs.existsSync(session.partPath)) {
        try {
          fs.unlinkSync(session.partPath);
        } catch {
          // ignore
        }
      }
      chunkedUploads.delete(id);
    }
  }
}

setInterval(cleanupStaleChunkedUploads, 15 * 60 * 1000).unref();

// Chunked Resumable Upload API (4 MB chunks stay well under Cloud Run's 32 MB HTTP/1.1 body limit -> zero HTTP 413!)
app.post('/api/uploads/chunked/init', (req, res) => {
  try {
    const body = req.body as {
      filename?: string;
      totalSize?: number;
      chunkSize?: number;
      title?: string;
      language?: string;
      clipPrompt?: string;
      targetClipLength?: string;
      aspectRatio?: string;
      brandTemplateId?: string | null;
      maxClips?: number;
      campaignInstructions?: string;
      watermarkLogoUrl?: string | null;
      watermarkPosition?: string;
    };

    const originalFilename = String(body.filename || '').trim();
    const totalSize = Number(body.totalSize);
    if (!originalFilename) {
      res.status(400).json({ error: 'Filename is required to initialize upload.' });
      return;
    }
    const ext = path.extname(originalFilename).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      res.status(400).json({
        error: 'Unsupported file type. Upload MP4, MOV, WebM, MKV, MP3, WAV, or M4A.',
      });
      return;
    }
    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_TOTAL_UPLOAD_BYTES) {
      res.status(400).json({
        error: 'Invalid file size (must be between 1 byte and 16 GB).',
      });
      return;
    }

    const requestedChunk = Number(body.chunkSize || DEFAULT_UPLOAD_CHUNK_BYTES);
    const chunkSize = Math.max(
      256 * 1024,
      Math.min(MAX_UPLOAD_CHUNK_BYTES, Math.floor(requestedChunk))
    );
    const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
    const uploadId = `up-${Date.now()}-${uuidv4().slice(0, 8)}`;
    const finalFilename = `upload-${Date.now()}-${uuidv4().slice(0, 8)}${ext}`;
    const finalPath = resolveSafeMediaPath(UPLOADS_DIR, finalFilename);
    const partPath = resolveSafeMediaPath(UPLOADS_DIR, `${finalFilename}.part`);

    // Pre-allocate exact sparse file size immediately so 6x parallel out-of-order positional chunk writes never collide
    const initFd = fs.openSync(partPath, 'w');
    try {
      fs.ftruncateSync(initFd, totalSize);
    } finally {
      fs.closeSync(initFd);
    }

    const now = Date.now();
    chunkedUploads.set(uploadId, {
      uploadId,
      originalFilename,
      finalFilename,
      partPath,
      finalPath,
      totalSize,
      chunkSize,
      totalChunks,
      receivedChunks: new Set<number>(),
      receivedBytes: 0,
      meta: {
        title: body.title,
        language: body.language,
        clipPrompt: body.clipPrompt,
        targetClipLength: body.targetClipLength,
        aspectRatio: body.aspectRatio,
        brandTemplateId: body.brandTemplateId ?? null,
        maxClips: body.maxClips,
        campaignInstructions: body.campaignInstructions,
        watermarkLogoUrl: body.watermarkLogoUrl ?? null,
        watermarkPosition: body.watermarkPosition,
      },
      createdAt: now,
      updatedAt: now,
    });

    res.status(201).json({ uploadId, chunkSize, totalChunks });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to initialize chunked upload.',
    });
  }
});

app.post(
  '/api/uploads/chunked/:uploadId/chunk',
  express.raw({ type: ['application/octet-stream', '*/*'], limit: '20mb' }),
  async (req, res) => {
    const session = chunkedUploads.get(req.params.uploadId);
    if (!session) {
      res.status(404).json({ error: 'Upload session not found or expired. Please retry upload.' });
      return;
    }

    const index = Number(req.query.index);
    if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks) {
      res.status(400).json({ error: `Invalid chunk index (${req.query.index}).` });
      return;
    }

    const chunkBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (chunkBuf.length === 0) {
      res.status(400).json({ error: 'Empty chunk payload received.' });
      return;
    }

    const expectedOffset = index * session.chunkSize;
    const expectedMaxLen = Math.min(session.chunkSize, session.totalSize - expectedOffset);
    if (chunkBuf.length > expectedMaxLen) {
      res.status(400).json({ error: 'Chunk exceeds expected slice bounds.' });
      return;
    }

    let fh: fs.promises.FileHandle | null = null;
    try {
      if (!chunkedUploads.has(req.params.uploadId)) {
        res.status(404).json({ error: 'Upload session was cancelled or expired.' });
        return;
      }
      fh = await fs.promises.open(session.partPath, 'r+');
      await fh.write(chunkBuf, 0, chunkBuf.length, expectedOffset);
      if (!session.receivedChunks.has(index)) {
        session.receivedChunks.add(index);
        session.receivedBytes += chunkBuf.length;
      }
      session.updatedAt = Date.now();
      res.json({
        ok: true,
        index,
        receivedChunks: session.receivedChunks.size,
        totalChunks: session.totalChunks,
        receivedBytes: session.receivedBytes,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to write upload chunk to disk.',
      });
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  }
);

app.post('/api/uploads/chunked/:uploadId/complete', (req, res) => {
  const session = chunkedUploads.get(req.params.uploadId);
  if (!session) {
    res.status(404).json({ error: 'Upload session not found or already completed.' });
    return;
  }
  try {
    if (session.receivedChunks.size < session.totalChunks) {
      res.status(400).json({
        error: `Upload incomplete (${session.receivedChunks.size}/${session.totalChunks} chunks received).`,
      });
      return;
    }
    if (!fs.existsSync(session.partPath)) {
      res.status(400).json({ error: 'Uploaded file buffer missing on disk.' });
      return;
    }
    const stat = fs.statSync(session.partPath);
    if (stat.size <= 0 || stat.size !== session.totalSize) {
      res.status(400).json({ error: 'Uploaded file size mismatch or incomplete buffer.' });
      return;
    }

    fs.renameSync(session.partPath, session.finalPath);
    chunkedUploads.delete(session.uploadId);

    const { project, job } = createUploadedProjectAndEnqueue(
      session.finalFilename,
      session.originalFilename,
      session.meta
    );
    res.status(201).json({ project, job });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to finalize uploaded file.',
    });
  }
});

app.delete('/api/uploads/chunked/:uploadId', (req, res) => {
  const session = chunkedUploads.get(req.params.uploadId);
  if (session) {
    if (fs.existsSync(session.partPath)) {
      try {
        fs.unlinkSync(session.partPath);
      } catch {
        // ignore
      }
    }
    chunkedUploads.delete(req.params.uploadId);
  }
  res.json({ ok: true });
});

app.post('/api/projects/upload', (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      return;
    }
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Please choose a video or audio file to upload.' });
      return;
    }

    const body = req.body as Record<string, string | undefined>;
    const { project, job } = createUploadedProjectAndEnqueue(file.filename, file.originalname, {
      title: body.title,
      language: body.language,
      clipPrompt: body.clipPrompt,
      targetClipLength: body.targetClipLength,
      aspectRatio: body.aspectRatio,
      brandTemplateId: body.brandTemplateId || null,
      maxClips: Number(body.maxClips || 6),
      campaignInstructions: body.campaignInstructions,
      watermarkLogoUrl: body.watermarkLogoUrl || null,
      watermarkPosition: body.watermarkPosition,
    });

    res.status(201).json({ project, job });
  });
});

app.patch('/api/projects/:id/transcript', (req, res) => {
  const project = dbStore.getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const { transcript } = req.body as { transcript?: TranscriptSegment[] };
  if (!Array.isArray(transcript)) {
    res.status(400).json({ error: 'transcript array is required.' });
    return;
  }
  const enriched = enrichTranscriptWithPronunciation(transcript);
  const updated = dbStore.updateProject(project.id, { transcript: enriched });
  res.json(updated);
});

app.post('/api/projects/:id/more-clips', (req, res) => {
  const project = dbStore.getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }

  // Prevent concurrent clip-discovery jobs on the same project from racing to create duplicate timestamps
  const activeSnap = taskQueue.getSnapshot();
  const activeClipPass = activeSnap.jobs.find(
    (j) =>
      j.projectId === project.id &&
      (j.type === 'ingest_and_clip' || j.type === 'generate_more_clips') &&
      (j.status === 'running' || j.status === 'queued')
  );
  if (activeClipPass) {
    res.status(409).json({
      error: 'A clip discovery pass is already running for this project. Wait for it to finish before finding more clips.',
      job: activeClipPass,
    });
    return;
  }

  const { clipPrompt, targetClipLength, count } = req.body as {
    clipPrompt?: string;
    targetClipLength?: Project['targetClipLength'];
    count?: number;
  };

  const job = taskQueue.enqueue({
    type: 'generate_more_clips',
    projectId: project.id,
    title: `Find More Clips: ${project.title.slice(0, 42)}`,
    priority: 'high',
    payload: {
      clipPrompt: clipPrompt || project.clipPrompt,
      targetClipLength:
        targetClipLength === '10-30' || targetClipLength === '30-60' || targetClipLength === '60-90' || targetClipLength === 'auto'
          ? targetClipLength
          : project.targetClipLength,
      count: clampClipCount(count, 4),
    },
  });

  res.status(201).json({ job });
});

app.delete('/api/projects/:id', (req, res) => {
  const project = dbStore.getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const clips = dbStore.listClips(project.id);
  const mediaUrlsToClean = new Set<string>();
  if (project.videoUrl) mediaUrlsToClean.add(project.videoUrl);
  if (project.thumbnailUrl) mediaUrlsToClean.add(project.thumbnailUrl);
  for (const clip of clips) {
    if (clip.renderedVideoUrl) mediaUrlsToClean.add(clip.renderedVideoUrl);
    if (clip.coverThumbnailUrl) mediaUrlsToClean.add(clip.coverThumbnailUrl);
    if (clip.audio?.voiceOverUrl) mediaUrlsToClean.add(clip.audio.voiceOverUrl);
  }

  const deleted = dbStore.deleteProject(req.params.id);
  if (!deleted) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }

  // Best-effort cleanup of project-owned media & render files only when no other project references them
  for (const pubUrl of mediaUrlsToClean) {
    if (isMediaUrlReferencedElsewhere(pubUrl, project.id)) continue;
    const diskPath = resolvePublicMediaToDisk(pubUrl);
    if (diskPath && fs.existsSync(diskPath)) {
      try {
        fs.unlinkSync(diskPath);
      } catch {
        // Ignore locked/missing temp files
      }
    }
  }
  res.json({ ok: true });
});

// Clips CRUD & Pro Reel Editor APIs
app.get('/api/clips/:id', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  res.json({ clip, project });
});

app.patch('/api/clips/:id', (req, res) => {
  const existing = dbStore.getClip(req.params.id);
  if (!existing) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const { patch, error } = sanitizeClipPatch(rawBody, existing);
  if (error) {
    res.status(400).json({ error });
    return;
  }

  const project = dbStore.getProject(existing.projectId);
  let finalPatch = patch;
  if (project?.campaignBrief) {
    const mergedClip: Clip = { ...existing, ...patch };
    const enforced = enforceClipCampaignCompliance({
      clip: mergedClip,
      brief: project.campaignBrief,
      projectWatermarkLogoUrl: project.watermarkLogoUrl,
      projectWatermarkPosition: project.watermarkPosition,
    });
    finalPatch = { ...patch, ...enforced.patch };
  }

  const updated = dbStore.updateClip(req.params.id, finalPatch);
  if (!updated) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  res.json(updated);
});

app.post('/api/clips/:id/split', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const splitTime = Number(req.body?.splitTime);
  const splitResult = splitClipAtTime(clip, splitTime, `clip-${uuidv4().slice(0, 8)}`);
  if (!splitResult) {
    res.status(400).json({
      error: 'Move the playhead at least 3 seconds away from the start and end before splitting.',
    });
    return;
  }
  const [left, right] = splitResult;
  dbStore.updateClip(clip.id, left);
  dbStore.createClip(right);
  res.json({ left, right });
});

app.delete('/api/clips/:id', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const clipMediaUrls = [
    clip.renderedVideoUrl,
    clip.coverThumbnailUrl,
    clip.audio?.voiceOverUrl,
  ].filter((u): u is string => Boolean(u));

  const deleted = dbStore.deleteClip(req.params.id);
  if (!deleted) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }

  for (const pubUrl of clipMediaUrls) {
    if (isMediaUrlReferencedElsewhere(pubUrl, undefined, clip.id)) continue;
    const diskPath = resolvePublicMediaToDisk(pubUrl);
    if (diskPath && fs.existsSync(diskPath)) {
      try {
        fs.unlinkSync(diskPath);
      } catch {
        // Ignore locked/missing temp files
      }
    }
  }
  res.json({ ok: true });
});

app.post('/api/clips/:id/enhance', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const mode = req.body?.mode as 'hook' | 'social' | 'voiceover';
  if (mode !== 'hook' && mode !== 'social' && mode !== 'voiceover') {
    res.status(400).json({ error: 'mode must be hook, social, or voiceover.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  try {
    const enhanced = await enhanceClipCopyWithGemini({
      title: clip.title,
      transcriptExcerpt: clip.transcriptExcerpt,
      mode,
      campaignBrief: project?.campaignBrief ?? null,
    });
    res.json(enhanced);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'AI enhancement failed.',
    });
  }
});

app.post('/api/clips/:id/voiceover', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  const policy =
    clip.editingPolicy ??
    buildEditingPolicyFromInstructions({
      clipPrompt: project?.clipPrompt,
      campaignInstructions: project?.campaignInstructions,
      campaignBrief: project?.campaignBrief,
    });
  if (
    !policy.allowAiVoiceover ||
    policy.strictOriginalAudioOnly ||
    project?.campaignBrief?.forbidAiVoiceover ||
    project?.campaignBrief?.originalAudioOnly
  ) {
    res.status(400).json({
      error:
        policy.prohibitedReasons.allowAiVoiceover ||
        'Your instructions forbid AI voices and voiceovers. Use original video audio only.',
    });
    return;
  }
  const text = String(req.body?.text || '').trim();
  const voiceName = String(req.body?.voiceName || 'Kore');
  if (!text) {
    res.status(400).json({ error: 'Please enter a voice-over script first.' });
    return;
  }
  const job = taskQueue.enqueue({
    type: 'generate_voiceover',
    projectId: clip.projectId,
    clipId: clip.id,
    title: `AI Voice-Over (${voiceName}): ${clip.title.slice(0, 36)}`,
    priority: 'high',
    payload: { text, voiceName },
  });
  res.status(201).json({ job });
});

app.post('/api/clips/:id/verify-compliance', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const autoFix = req.body?.autoFix !== false;
  const brief = project.campaignBrief ?? null;
  if (!brief) {
    const emptyReport = {
      passed: true,
      passedCount: 0,
      totalCount: 0,
      score: 100,
      checkedAt: new Date().toISOString(),
      summary: 'No campaign instructions configured on this project.',
      checks: [],
    };
    res.json({ clip, campaignCompliance: emptyReport });
    return;
  }

  const enforced = autoFix
    ? enforceClipCampaignCompliance({
        clip,
        brief,
        projectWatermarkLogoUrl: project.watermarkLogoUrl,
        projectWatermarkPosition: project.watermarkPosition,
      })
    : { patch: {} as Partial<Clip>, autoFixedKeys: [] as string[] };

  const targetClip: Clip = { ...clip, ...enforced.patch };
  const logoReady = Boolean(
    resolvePublicMediaToDisk(targetClip.brand.watermarkLogoUrl || project.watermarkLogoUrl)
  );
  const hasOriginalAudioInMp4 = targetClip.renderedVideoUrl
    ? Boolean(
        targetClip.qcReport?.metrics?.meanVolumeDb !== null &&
          targetClip.qcReport?.metrics?.meanVolumeDb !== undefined &&
          targetClip.qcReport.metrics.meanVolumeDb > -65
      )
    : true;
  const campaignCompliance = auditClipCampaignCompliance({
    clip: targetClip,
    brief,
    watermarkVerifiedInRender: logoReady && Boolean(targetClip.renderedVideoUrl),
    hasOriginalAudioInMp4,
    autoFixedKeys: enforced.autoFixedKeys,
  });

  const updated = dbStore.updateClip(clip.id, {
    ...enforced.patch,
    campaignCompliance,
  });

  res.json({ clip: updated ?? { ...targetClip, campaignCompliance }, campaignCompliance });
});

app.post('/api/clips/:id/render', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const qualityLabel = (clip.renderQuality ?? '4k') === '4k' ? '4K' : '1080p';
  const job = taskQueue.enqueue({
    type: 'render_reel',
    projectId: clip.projectId,
    clipId: clip.id,
    title: `Export ${qualityLabel} MP4 (${clip.reframe.aspectRatio}): ${clip.title.slice(0, 32)}`,
    priority: 'high',
  });
  res.status(201).json({ job });
});

app.post('/api/clips/:id/research-seo', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  try {
    const seoPack = await researchAndBuildViralSeoWithWeb({ clip, project });
    // Keep campaign exact-caption/disclosure/handle rules intact if brief exists
    let patch: Partial<Clip> = { seoPack, hashtags: seoPack.hashtags };
    if (project.campaignBrief) {
      const enforced = enforceClipCampaignCompliance({
        clip: { ...clip, ...patch },
        brief: project.campaignBrief,
        projectWatermarkLogoUrl: project.watermarkLogoUrl,
        projectWatermarkPosition: project.watermarkPosition,
      });
      patch = { ...patch, ...enforced.patch };
    }
    const updated = dbStore.updateClip(clip.id, patch) ?? { ...clip, ...patch };
    res.json({ clip: updated, seoPack: updated.seoPack });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Web-grounded SEO research failed.',
    });
  }
});

app.post('/api/clips/:id/web-research', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const query = String(req.body?.query || '').trim();
  if (!query) {
    res.status(400).json({ error: 'Please enter a research question or topic.' });
    return;
  }
  const rawFocus = String(req.body?.focus || 'general');
  const validFocus: EditorWebResearchFocus[] = ['hooks', 'trends', 'seo', 'edit-design', 'general'];
  const focus: EditorWebResearchFocus = validFocus.includes(rawFocus as EditorWebResearchFocus)
    ? (rawFocus as EditorWebResearchFocus)
    : 'general';
  const referenceUrls = Array.isArray(req.body?.referenceUrls)
    ? req.body.referenceUrls.map(String)
    : [];

  try {
    const result = await researchEditorTopicWithWeb({
      clip,
      project,
      query,
      focus,
      referenceUrls,
    });
    const history = [result, ...(clip.webResearchHistory ?? [])].slice(0, 8);
    const updated = dbStore.updateClip(clip.id, { webResearchHistory: history }) ?? {
      ...clip,
      webResearchHistory: history,
    };
    res.json({ clip: updated, result });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Editor web research failed.',
    });
  }
});

app.post('/api/clips/:id/design-hook', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const editingPolicy =
    clip.editingPolicy ??
    buildEditingPolicyFromInstructions({
      clipPrompt: project.clipPrompt,
      campaignInstructions: project.campaignInstructions,
      campaignBrief: project.campaignBrief,
    });
  if (!editingPolicy.allowHookBanner) {
    res.status(400).json({
      error:
        editingPolicy.prohibitedReasons.allowHookBanner ||
        'Hook banner overlays are disabled by your instructions.',
    });
    return;
  }
  const rawArch = req.body?.archetype as HookArchetype | undefined;
  try {
    const hookConfig = await designSmartHookWithGemini({
      clip,
      project,
      preferredArchetype: rawArch,
      editingPolicy,
    });
    const updated = dbStore.updateClip(clip.id, {
      hookConfig,
      brand: { ...clip.brand, introTitleCard: hookConfig.enabled },
    }) ?? { ...clip, hookConfig };
    res.json({ clip: updated, hookConfig });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Smart hook design failed.',
    });
  }
});

app.post('/api/clips/:id/auto-edit', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const job = taskQueue.enqueue({
    type: 'auto_edit_clip',
    projectId: clip.projectId,
    clipId: clip.id,
    title: `AI Senior Editor (EDL + QC): ${clip.title.slice(0, 34)}`,
    priority: 'high',
  });
  res.status(201).json({ job });
});

app.post('/api/clips/:id/detect-scenes', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }

  const rawSensitivity = String(req.body?.sensitivity || 'balanced');
  const sensitivity: SceneDetectionSensitivity =
    rawSensitivity === 'strict' || rawSensitivity === 'high' ? rawSensitivity : 'balanced';

  const startedAt = Date.now();
  const clipDur = Math.max(1.5, clip.endTime - clip.startTime);

  try {
    // Resolve best local media source for frame-accurate FFmpeg visual transition scanning
    let mediaDiskPath = resolvePublicMediaToDisk(project.videoUrl);
    let seekStartSec = clip.startTime;

    if (!mediaDiskPath && clip.renderedVideoUrl) {
      mediaDiskPath = resolvePublicMediaToDisk(clip.renderedVideoUrl);
      seekStartSec = 0;
    }

    if (!mediaDiskPath && project.sourceUrl) {
      const previewDiskPath = await extractClipPreviewSource(
        project.videoUrl,
        clip.id,
        clip.startTime,
        clip.endTime,
        project.sourceUrl
      ).catch(() => null);
      if (previewDiskPath) {
        mediaDiskPath = previewDiskPath;
        seekStartSec = 0;
      }
    }

    const [visualEvents, semanticOut] = await Promise.all([
      mediaDiskPath
        ? extractDetailedVisualTransitions(mediaDiskPath, seekStartSec, clipDur, sensitivity)
        : Promise.resolve([]),
      detectSemanticSceneShiftsWithGemini({
        segments: project.transcript,
        clipStart: clip.startTime,
        clipEnd: clip.endTime,
        videoTitle: project.title,
        clipTitle: clip.title,
        sensitivity,
      }),
    ]);

    const sceneDetection = fuseVisualAndSemanticCutPoints({
      visualEvents,
      semanticEvents: semanticOut.shifts,
      clipStart: clip.startTime,
      clipDuration: clipDur,
      sensitivity,
      engine: semanticOut.usedGemini ? 'multimodal-gemini-ffmpeg' : 'multimodal-local-ffmpeg',
      processingMs: Date.now() - startedAt,
    });

    const updated = dbStore.updateClip(clip.id, { sceneDetection });
    res.json({
      clip: updated ?? { ...clip, sceneDetection },
      sceneDetection,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'AI scene detection failed.',
    });
  }
});

app.post('/api/clips/:id/translate-captions', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }

  const requestedMode = req.body?.languageMode as Clip['captionStyle']['languageMode'] | undefined;
  const forceRefresh = Boolean(req.body?.force);

  try {
    let translated = clip.translatedCaptions;
    if (forceRefresh || !translated || translated.length === 0) {
      translated = await translateClipTranscriptToEnglish({
        segments: project.transcript,
        clipStart: clip.startTime,
        clipEnd: clip.endTime,
        sourceLanguage: project.language,
      });
    }

    const updated = dbStore.updateClip(clip.id, {
      translatedCaptions: translated,
      captionStyle: requestedMode
        ? { ...clip.captionStyle, languageMode: requestedMode }
        : clip.captionStyle,
    });
    res.json({ clip: updated, translatedCaptions: translated });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to translate clip captions.',
    });
  }
});

app.get('/api/assets/cover-models', (_req, res) => {
  res.json({
    hfConfigured: isHuggingFaceConfigured(),
    models: HUGGINGFACE_COVER_MODELS,
  });
});

app.post('/api/clips/:id/generate-cover', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }

  const requestedModel = typeof req.body?.model === 'string' ? req.body.model.trim() : undefined;
  const customHeadline = typeof req.body?.headline === 'string' ? req.body.headline.trim() : '';
  const customPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  const customSubBadge = typeof req.body?.subBadge === 'string' ? req.body.subBadge.trim() : '';

  try {
    // Extract a single fast 4x3 contact sheet so Gemini Vision picks the best real frame & UGC clickbait hook
    let mediaDiskPath = resolvePublicMediaToDisk(project.videoUrl);
    let seekOffset = clip.startTime;
    const clipDur = Math.max(2, clip.endTime - clip.startTime);
    if (!mediaDiskPath && project.sourceUrl) {
      mediaDiskPath = await extractClipPreviewSource(
        project.videoUrl,
        clip.id,
        clip.startTime,
        clip.endTime,
        project.sourceUrl
      ).catch(() => null);
      if (mediaDiskPath) seekOffset = 0;
    }
    const contactSheetJpeg = mediaDiskPath
      ? await extractClipContactSheetJpeg(mediaDiskPath, seekOffset, clipDur).catch(() => null)
      : null;

    const projectClips = dbStore.listClips(project.id);
    const clipIdx = projectClips.findIndex((c) => c.id === clip.id);
    const episodeNumber = clipIdx >= 0 ? clipIdx + 1 : 1;

    const concept = await generateCoverConceptWithGemini({
      clip,
      projectTitle: project.title,
      projectTranscript: project.transcript,
      projectDescription: project.clipPrompt || undefined,
      campaignBrief: project.campaignBrief ?? null,
      contactSheetJpeg,
      episodeNumber,
    });

    const headline = customHeadline || concept.headline;
    const subBadge = customSubBadge || concept.subBadge;
    const visualPrompt = customPrompt || concept.visualPrompt;

    const { coverUrl, meta } = await generateReelCoverThumbnail({
      project,
      clip,
      model: requestedModel,
      headline,
      subBadge,
      episodeBanner: customSubBadge || concept.episodeBanner,
      bannerColor: concept.bannerColor,
      episodeNumber,
      ugcContextLine: concept.ugcContextLine,
      emojis: concept.emojis,
      accentColor: concept.accentColor,
      bestFrameIndex: concept.bestFrameIndex,
      visualPrompt,
      overrideSourceDiskPath: mediaDiskPath,
      sourceTimeOffsetSec: seekOffset,
    });

    // If this reel is already rendered, immediately cut/replace the old 0.00s..0.10s cover frame
    // inside the MP4 with the newly generated AI cover (original audio stays 100% bit-for-bit untouched!)
    let nextRenderedUrl = clip.renderedVideoUrl;
    let nextLastRenderedAt = clip.lastRenderedAt;
    if (clip.renderedVideoUrl) {
      try {
        const swappedUrl = await replaceReelCoverFrame({
          renderedVideoUrl: clip.renderedVideoUrl,
          newCoverUrl: coverUrl,
          clipId: clip.id,
          aspectRatio: clip.reframe.aspectRatio,
        });
        if (swappedUrl) {
          nextRenderedUrl = swappedUrl;
          nextLastRenderedAt = new Date().toISOString();
        }
      } catch (swapErr) {
        console.log(
          `[server] Frame-0 cover swap skipped for ${clip.id}:`,
          swapErr instanceof Error ? swapErr.message.slice(0, 120) : String(swapErr)
        );
      }
    }

    const updated = dbStore.updateClip(clip.id, {
      coverThumbnailUrl: coverUrl,
      coverThumbnailMeta: meta,
      renderedVideoUrl: nextRenderedUrl,
      lastRenderedAt: nextLastRenderedAt,
    });

    res.status(201).json({ clip: updated, coverUrl, meta, renderedVideoUrl: nextRenderedUrl });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to generate cover thumbnail.',
    });
  }
});

app.post('/api/clips/:id/autofocus', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }

  try {
    let mediaPath = resolvePublicMediaToDisk(project.videoUrl);
    let seekStart = clip.startTime;
    const clipDur = Math.max(2, clip.endTime - clip.startTime);

    if (!mediaPath) {
      mediaPath = await extractClipPreviewSource(
        project.videoUrl,
        clip.id,
        clip.startTime,
        clip.endTime,
        project.sourceUrl
      );
      seekStart = 0;
    }

    const analysis = await detectOptimalVisualFraming(mediaPath, seekStart, clipDur);
    const nextReframe = {
      ...clip.reframe,
      layoutMode: analysis.recommendedLayout,
      focalX: analysis.focalX,
      focalY: analysis.focalY,
      splitBottomFocalX: analysis.splitBottomFocalX,
      facecamBox: analysis.facecamBox ?? null,
      secondaryFacecamBox: analysis.secondaryFacecamBox ?? null,
      subjectBox: analysis.subjectBox ?? null,
      focalTrack: analysis.focalTrack ?? [],
      framingSummary: analysis.summary,
      sourceCropTopPct: analysis.sourceCropTopPct ?? clip.reframe.sourceCropTopPct ?? 0,
      sourceCropBottomPct: analysis.sourceCropBottomPct ?? clip.reframe.sourceCropBottomPct ?? 100,
      hasBurnedInSubtitles: analysis.hasBurnedInSubtitles ?? clip.reframe.hasBurnedInSubtitles ?? false,
      cleanSourceSubtitles: clip.reframe.cleanSourceSubtitles ?? true,
    };

    const updated = dbStore.updateClip(clip.id, { reframe: nextReframe });
    res.json({ clip: updated ?? { ...clip, reframe: nextReframe }, analysis });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'AI Vision autofocus failed.',
    });
  }
});

app.get('/api/clips/:id/preview-source', async (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project || (!project.videoUrl && !project.sourceUrl)) {
    res.status(404).json({ error: 'Source video not available yet.' });
    return;
  }
  const qStart = Number(req.query.start);
  const qEnd = Number(req.query.end);
  const startTime = Number.isFinite(qStart) && qStart >= 0 ? qStart : clip.startTime;
  const endTime = Number.isFinite(qEnd) && qEnd > startTime + 1 ? qEnd : clip.endTime;

  try {
    const previewPath = await extractClipPreviewSource(
      project.videoUrl,
      clip.id,
      startTime,
      endTime,
      project.sourceUrl,
      {
        sourceCropTopPct: clip.reframe.sourceCropTopPct,
        sourceCropBottomPct: clip.reframe.sourceCropBottomPct,
        cleanSourceSubtitles: clip.reframe.cleanSourceSubtitles,
      }
    );
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.sendFile(previewPath, { acceptRanges: true });
  } catch (err) {
    const renderedDisk = resolvePublicMediaToDisk(clip.renderedVideoUrl);
    if (renderedDisk && fs.existsSync(renderedDisk)) {
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.sendFile(renderedDisk, { acceptRanges: true });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to extract clip preview.',
    });
  }
});

app.get('/api/clips/:id/subtitles', (req, res) => {
  const clip = dbStore.getClip(req.params.id);
  if (!clip) {
    res.status(404).json({ error: 'Clip not found.' });
    return;
  }
  const project = dbStore.getProject(clip.projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  const format = req.query.format === 'vtt' ? 'vtt' : 'srt';
  const content =
    format === 'vtt'
      ? generateVtt(project.transcript, clip.startTime, clip.endTime, clip.captionStyle.wordsPerLine)
      : generateSrt(project.transcript, clip.startTime, clip.endTime, clip.captionStyle.wordsPerLine);

  const safeSlug = clip.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || clip.id;

  res.setHeader('Content-Type', format === 'vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}.${format}"`);
  res.send(content);
});

// Brand Templates
app.get('/api/brand-templates', (_req, res) => {
  res.json(dbStore.listBrandTemplates());
});

app.post('/api/brand-templates', (req, res) => {
  const body = req.body as Partial<BrandTemplate>;
  const name = String(body.name || '').trim();
  if (!name) {
    res.status(400).json({ error: 'Brand template name is required.' });
    return;
  }
  const tpl: BrandTemplate = {
    id: `brand-${uuidv4().slice(0, 8)}`,
    name: name.slice(0, 60),
    watermarkText: String(body.watermarkText || '').slice(0, 40),
    watermarkPosition: body.watermarkPosition || 'top-right',
    aspectRatio: body.aspectRatio || '9:16',
    captionPreset: body.captionPreset || 'hormozi',
    highlightColor: body.highlightColor || '#FACC15',
    textColor: body.textColor || '#FFFFFF',
    uppercase: body.uppercase !== false,
    introTitleCard: Boolean(body.introTitleCard),
    createdAt: new Date().toISOString(),
  };
  res.status(201).json(dbStore.createBrandTemplate(tpl));
});

app.delete('/api/brand-templates/:id', (req, res) => {
  const deleted = dbStore.deleteBrandTemplate(req.params.id);
  if (!deleted) {
    res.status(404).json({ error: 'Brand template not found.' });
    return;
  }
  res.json({ ok: true });
});

// Concurrent Worker Queue APIs & SSE
app.get('/api/queue', (_req, res) => {
  res.json(taskQueue.getSnapshot());
});

app.get('/api/queue/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const send = (snapshot: QueueStateSnapshot) => {
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  send(taskQueue.getSnapshot());
  taskQueue.on('update', send);

  const heartbeat = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    taskQueue.off('update', send);
  });
});

app.post('/api/queue/config', (req, res) => {
  const { concurrency, paused } = req.body as { concurrency?: number; paused?: boolean };
  let snapshot = taskQueue.getSnapshot();
  if (typeof concurrency === 'number') {
    snapshot = taskQueue.setConcurrency(concurrency);
  }
  if (typeof paused === 'boolean') {
    snapshot = taskQueue.setPaused(paused);
  }
  res.json(snapshot);
});

app.post('/api/queue/jobs/:id/retry', (req, res) => {
  const job = taskQueue.retryJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Job not found.' });
    return;
  }
  res.json(job);
});

app.post('/api/queue/jobs/:id/cancel', (req, res) => {
  const job = taskQueue.cancelJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Job not found.' });
    return;
  }
  res.json(job);
});

app.post('/api/queue/clear', (_req, res) => {
  res.json(taskQueue.clearCompleted());
});

app.get('/api/queue/celery-blueprint', (_req, res) => {
  res.json(getCeleryRedisBlueprint());
});

async function startServer() {
  const PORT = Number(process.env.PORT || 3000);

  // Never let unknown /api/* routes or uncaught middleware errors fall through to SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });
  app.use(
    '/api',
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const msg = err instanceof Error ? err.message : 'Internal server error.';
      if (!res.headersSent) {
        res.status(500).json({ error: msg });
      }
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    // Serve a clean zero-WebSocket /@vite/client stub so HMR-disabled Cloud Run iframes
    // never log "[vite] failed to connect to websocket" or Unhandled Rejection errors.
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  const noop = () => {};
  return {
    data: {},
    accept: noop,
    acceptExports: noop,
    dispose: noop,
    prune: noop,
    invalidate: noop,
    on: noop,
    off: noop,
    send: noop,
  };
}
export function injectQuery(url) { return url; }
export class ErrorOverlay extends HTMLElement {}
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ClipForge Studio server running at http://0.0.0.0:${PORT}`);
    void ensureYtDlpBinary();
    void mintYouTubePoTokens().catch(() => null);
  });
}

void startServer();
