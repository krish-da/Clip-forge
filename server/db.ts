import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clipsOverlapOrRepeat } from '../src/shared/editorialEngine.ts';
import type {
  BRollLibraryAsset,
  BrandTemplate,
  CampaignBriefSpec,
  CampaignComplianceReport,
  Clip,
  ClipCategory,
  ClipStrengthScore,
  CoverThumbnailMeta,
  EditDecisionList,
  JobPriority,
  JobStatus,
  JobType,
  Project,
  QualityControlReport,
  QueueJob,
  ReelSeoPack,
  SceneDetectionResult,
  StreamAnalysisReport,
  TranscriptSegment,
  TranslatedCaptionSegment,
  WatermarkPosition,
} from '../src/shared/types.ts';

export const DATA_DIR = path.resolve(process.cwd(), 'data');
export const MEDIA_DIR = path.resolve(DATA_DIR, 'media');
export const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
export const RENDERS_DIR = path.resolve(DATA_DIR, 'renders');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(RENDERS_DIR, { recursive: true });

export const ASSET_PATHS = {
  brollCity: '/src/assets/images/broll_city_dusk_1795285146773.jpg',
  brollStudio: '/src/assets/images/broll_studio_gear_1795285148136.jpg',
  brollServer: '/src/assets/images/broll_server_aisle_1795285146963.jpg',
};

const DB_PATH = process.env.CLIPFORGE_DB_PATH
  ? path.resolve(process.env.CLIPFORGE_DB_PATH)
  : path.resolve(DATA_DIR, 'clipforge.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);

// Auto-repair any index drift from container snapshots/restarts before running queries
try {
  const checks = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>;
  const healthy = checks.length === 1 && checks[0]?.integrity_check === 'ok';
  if (!healthy) {
    console.log('[db] SQLite index drift detected on startup — running REINDEX repair');
    db.exec('REINDEX;');
  }
} catch (repairErr) {
  console.log('[db] Startup integrity check notice:', repairErr instanceof Error ? repairErr.message : String(repairErr));
}

db.exec(`
  PRAGMA journal_mode = DELETE;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    source_type TEXT NOT NULL,
    platform TEXT NOT NULL,
    source_url TEXT,
    video_url TEXT,
    thumbnail_url TEXT NOT NULL,
    duration REAL NOT NULL DEFAULT 0,
    language TEXT NOT NULL DEFAULT 'English',
    clip_prompt TEXT NOT NULL DEFAULT '',
    target_clip_length TEXT NOT NULL DEFAULT '10-30',
    status TEXT NOT NULL DEFAULT 'queued',
    transcript_json TEXT NOT NULL DEFAULT '[]',
    stream_analysis_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS clips (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    hook_line TEXT NOT NULL,
    rationale TEXT NOT NULL,
    social_caption TEXT NOT NULL,
    hashtags_json TEXT NOT NULL DEFAULT '[]',
    start_time REAL NOT NULL,
    end_time REAL NOT NULL,
    duration REAL NOT NULL,
    virality_score INTEGER NOT NULL,
    breakdown_json TEXT NOT NULL,
    transcript_excerpt TEXT NOT NULL,
    caption_style_json TEXT NOT NULL,
    reframe_json TEXT NOT NULL,
    broll_json TEXT NOT NULL DEFAULT '[]',
    audio_json TEXT NOT NULL,
    color_json TEXT NOT NULL,
    brand_json TEXT NOT NULL,
    rendered_video_url TEXT,
    last_rendered_at TEXT,
    category TEXT,
    strength_score_json TEXT,
    edit_plan_json TEXT,
    qc_report_json TEXT,
    translated_captions_json TEXT,
    cover_thumbnail_url TEXT,
    cover_thumbnail_meta_json TEXT,
    scene_detection_json TEXT,
    seo_pack_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS brand_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    watermark_text TEXT NOT NULL DEFAULT '',
    watermark_position TEXT NOT NULL DEFAULT 'top-right',
    aspect_ratio TEXT NOT NULL DEFAULT '9:16',
    caption_preset TEXT NOT NULL DEFAULT 'hormozi',
    highlight_color TEXT NOT NULL DEFAULT '#FACC15',
    text_color TEXT NOT NULL DEFAULT '#FFFFFF',
    uppercase INTEGER NOT NULL DEFAULT 1,
    intro_title_card INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS broll_assets (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    category TEXT NOT NULL,
    asset_url TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    license TEXT NOT NULL DEFAULT 'Royalty-Free Studio License',
    source TEXT NOT NULL DEFAULT 'stock',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    project_id TEXT NOT NULL,
    clip_id TEXT,
    title TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'queued',
    progress INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT 'Queued',
    worker_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    error TEXT,
    result_url TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT
  );
`);

// Safe additive migration for pre-existing databases (preserves all existing projects & clips)
const existingClipCols = new Set(
  (db.prepare(`PRAGMA table_info(clips)`).all() as Array<{ name: string }>).map((c) => c.name)
);
const clipMigrations: Array<[string, string]> = [
  ['category', 'TEXT'],
  ['strength_score_json', 'TEXT'],
  ['edit_plan_json', 'TEXT'],
  ['qc_report_json', 'TEXT'],
  ['translated_captions_json', 'TEXT'],
  ['cover_thumbnail_url', 'TEXT'],
  ['cover_thumbnail_meta_json', 'TEXT'],
  ['scene_detection_json', 'TEXT'],
  ['seo_pack_json', 'TEXT'],
  ['on_screen_text', 'TEXT'],
  ['on_screen_text_category', 'TEXT'],
  ['on_screen_text_style_json', 'TEXT'],
  ['campaign_compliance_json', 'TEXT'],
  ['hook_config_json', 'TEXT'],
  ['render_quality', 'TEXT'],
  ['editing_policy_json', 'TEXT'],
  ['web_research_json', 'TEXT'],
];
for (const [col, colType] of clipMigrations) {
  if (!existingClipCols.has(col)) {
    db.exec(`ALTER TABLE clips ADD COLUMN ${col} ${colType}`);
  }
}

const existingProjectCols = new Set(
  (db.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>).map((c) => c.name)
);
const projectMigrations: Array<[string, string]> = [
  ['stream_analysis_json', 'TEXT'],
  ['campaign_instructions', 'TEXT'],
  ['campaign_brief_json', 'TEXT'],
  ['watermark_logo_url', 'TEXT'],
  ['watermark_position', 'TEXT'],
];
for (const [col, colType] of projectMigrations) {
  if (!existingProjectCols.has(col)) {
    db.exec(`ALTER TABLE projects ADD COLUMN ${col} ${colType}`);
  }
}

// Seed licensed built-in studio B-roll assets if absent
const defaultStockBRoll: BRollLibraryAsset[] = [
  {
    id: 'broll-city',
    label: 'City Dusk Skyline',
    category: 'Business & Finance',
    assetUrl: ASSET_PATHS.brollCity,
    tags: [
      'city', 'skyline', 'business', 'finance', 'money', 'market', 'growth',
      'economy', 'startup', 'risk', 'map', 'world', 'urban', 'traffic', 'open-world',
    ],
    license: 'ClipForge Studio Royalty-Free (CC0)',
    source: 'stock',
  },
  {
    id: 'broll-studio',
    label: 'Studio Production Desk',
    category: 'Creator & Audio',
    assetUrl: ASSET_PATHS.brollStudio,
    tags: [
      'studio', 'podcast', 'audio', 'microphone', 'editing', 'creator',
      'camera', 'film', 'production', 'interview', 'gameplay', 'setup', 'stream',
    ],
    license: 'ClipForge Studio Royalty-Free (CC0)',
    source: 'stock',
  },
  {
    id: 'broll-server',
    label: 'AI Compute Infrastructure',
    category: 'Tech & Engineering',
    assetUrl: ASSET_PATHS.brollServer,
    tags: [
      'ai', 'tech', 'server', 'data', 'cloud', 'code', 'engine', 'graphics',
      'physics', 'system', 'network', 'hardware', 'gpu', 'future', 'npc',
    ],
    license: 'ClipForge Studio Royalty-Free (CC0)',
    source: 'stock',
  },
];

const insertStockStmt = db.prepare(
  `INSERT OR IGNORE INTO broll_assets (id, label, category, asset_url, tags_json, license, source, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
);
const seedTs = new Date().toISOString();
for (const asset of defaultStockBRoll) {
  insertStockStmt.run(
    asset.id,
    asset.label,
    asset.category,
    asset.assetUrl,
    JSON.stringify(asset.tags),
    asset.license,
    asset.source,
    seedTs
  );
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToProject(row: Record<string, unknown>, clipCount: number): Project {
  const rawLen = String(row.target_clip_length || '10-30');
  const normalizedLen =
    rawLen === '30-60' || rawLen === '60-90' || rawLen === 'auto' ? rawLen : '10-30';
    const parsedTranscript = parseJsonSafe<TranscriptSegment[]>(row.transcript_json, []);
    return {
    id: String(row.id),
    title: String(row.title),
    sourceType: row.source_type === 'upload' ? 'upload' : 'url',
    platform: String(row.platform) as Project['platform'],
    sourceUrl: row.source_url ? String(row.source_url) : null,
    videoUrl: row.video_url ? String(row.video_url) : null,
    thumbnailUrl: String(row.thumbnail_url),
    duration: Number(row.duration || 0),
    language: String(row.language || 'English'),
    clipPrompt: String(row.clip_prompt || ''),
    targetClipLength: normalizedLen,
    status: String(row.status || 'ready') as Project['status'],
    transcript: parsedTranscript,
    transcriptCount: parsedTranscript.length,
    streamAnalysis: row.stream_analysis_json
      ? parseJsonSafe<StreamAnalysisReport | null>(row.stream_analysis_json, null)
      : null,
    campaignInstructions: row.campaign_instructions ? String(row.campaign_instructions) : null,
    campaignBrief: row.campaign_brief_json
      ? parseJsonSafe<CampaignBriefSpec | null>(row.campaign_brief_json, null)
      : null,
    watermarkLogoUrl: row.watermark_logo_url ? String(row.watermark_logo_url) : null,
    watermarkPosition: row.watermark_position
      ? (String(row.watermark_position) as WatermarkPosition)
      : 'bottom-right',
    clipCount,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToClip(row: Record<string, unknown>): Clip {
  const strengthScore = row.strength_score_json
    ? parseJsonSafe<ClipStrengthScore | undefined>(row.strength_score_json, undefined)
    : undefined;
  const editPlan = row.edit_plan_json
    ? parseJsonSafe<EditDecisionList | undefined>(row.edit_plan_json, undefined)
    : undefined;
  const qcReport = row.qc_report_json
    ? parseJsonSafe<QualityControlReport | undefined>(row.qc_report_json, undefined)
    : undefined;
  const translatedCaptions = row.translated_captions_json
    ? parseJsonSafe<TranslatedCaptionSegment[] | undefined>(row.translated_captions_json, undefined)
    : undefined;
  const coverThumbnailMeta = row.cover_thumbnail_meta_json
    ? parseJsonSafe<CoverThumbnailMeta | null>(row.cover_thumbnail_meta_json, null)
    : null;
  const sceneDetection = row.scene_detection_json
    ? parseJsonSafe<SceneDetectionResult | null>(row.scene_detection_json, null)
    : null;
  const seoPack = row.seo_pack_json
    ? parseJsonSafe<ReelSeoPack | null>(row.seo_pack_json, null)
    : null;
  const campaignCompliance = row.campaign_compliance_json
    ? parseJsonSafe<CampaignComplianceReport | null>(row.campaign_compliance_json, null)
    : null;
  const hookConfig = row.hook_config_json
    ? parseJsonSafe<Clip['hookConfig']>(row.hook_config_json, null)
    : null;
  const editingPolicy = row.editing_policy_json
    ? parseJsonSafe<Clip['editingPolicy']>(row.editing_policy_json, null)
    : null;
  const webResearchHistory = row.web_research_json
    ? parseJsonSafe<NonNullable<Clip['webResearchHistory']>>(row.web_research_json, [])
    : [];
  const renderQuality: Clip['renderQuality'] =
    row.render_quality === '1080p' ? '1080p' : '4k';

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    hookLine: String(row.hook_line),
    rationale: String(row.rationale),
    socialCaption: String(row.social_caption),
    hashtags: parseJsonSafe<string[]>(row.hashtags_json, []),
    startTime: Number(row.start_time),
    endTime: Number(row.end_time),
    duration: Number(row.duration),
    viralityScore: Number(row.virality_score),
    breakdown: parseJsonSafe(row.breakdown_json, { hook: 85, flow: 85, engagement: 85, trend: 85 }),
    transcriptExcerpt: String(row.transcript_excerpt),
    captionStyle: parseJsonSafe(row.caption_style_json, {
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
    }),
    reframe: parseJsonSafe(row.reframe_json, {
      aspectRatio: '9:16',
      layoutMode: 'auto-track',
      focalX: 50,
      focalY: 45,
      zoom: 1.0,
      splitBottomFocalX: 75,
    }),
    bRoll: parseJsonSafe(row.broll_json, []),
    audio: parseJsonSafe(row.audio_json, {
      originalVolume: 1,
      enhanceAudio: true,
      removeSilences: false,
      voiceOverUrl: null,
      voiceOverText: '',
      voiceOverVoice: 'Kore',
      voiceOverVolume: 1,
      duckOriginalUnderVo: true,
    }),
    color: parseJsonSafe(row.color_json, {
      preset: 'neutral',
      exposure: 0,
      contrast: 0,
      saturation: 0,
    }),
    brand: parseJsonSafe(row.brand_json, {
      brandTemplateId: null,
      watermarkText: '',
      watermarkPosition: 'none',
      introTitleCard: false,
    }),
    renderedVideoUrl: row.rendered_video_url ? String(row.rendered_video_url) : null,
    lastRenderedAt: row.last_rendered_at ? String(row.last_rendered_at) : null,
    category: row.category ? (String(row.category) as ClipCategory) : undefined,
    strengthScore,
    editPlan,
    qcReport,
    translatedCaptions,
    coverThumbnailUrl: row.cover_thumbnail_url ? String(row.cover_thumbnail_url) : null,
    coverThumbnailMeta,
    sceneDetection,
    seoPack,
    onScreenText: row.on_screen_text ? String(row.on_screen_text) : null,
    onScreenTextCategory: row.on_screen_text_category ? String(row.on_screen_text_category) : null,
    onScreenTextStyle: row.on_screen_text_style_json
      ? parseJsonSafe(row.on_screen_text_style_json, null)
      : null,
    campaignCompliance,
    hookConfig,
    renderQuality,
    editingPolicy,
    webResearchHistory,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToBRollAsset(row: Record<string, unknown>): BRollLibraryAsset {
  return {
    id: String(row.id),
    label: String(row.label),
    category: String(row.category),
    assetUrl: String(row.asset_url),
    tags: parseJsonSafe<string[]>(row.tags_json, []),
    license: String(row.license || 'Royalty-Free Studio License'),
    source: row.source === 'user' ? 'user' : 'stock',
  };
}

function rowToBrandTemplate(row: Record<string, unknown>): BrandTemplate {
  return {
    id: String(row.id),
    name: String(row.name),
    watermarkText: String(row.watermark_text || ''),
    watermarkPosition: String(row.watermark_position || 'top-right') as BrandTemplate['watermarkPosition'],
    aspectRatio: String(row.aspect_ratio || '9:16') as BrandTemplate['aspectRatio'],
    captionPreset: String(row.caption_preset || 'hormozi') as BrandTemplate['captionPreset'],
    highlightColor: String(row.highlight_color || '#FACC15'),
    textColor: String(row.text_color || '#FFFFFF'),
    uppercase: Boolean(row.uppercase),
    introTitleCard: Boolean(row.intro_title_card),
    createdAt: String(row.created_at),
  };
}

function rowToJob(row: Record<string, unknown>): QueueJob {
  return {
    id: String(row.id),
    type: String(row.type) as JobType,
    projectId: String(row.project_id),
    clipId: row.clip_id ? String(row.clip_id) : null,
    title: String(row.title),
    priority: String(row.priority || 'normal') as JobPriority,
    status: String(row.status || 'queued') as JobStatus,
    progress: Number(row.progress || 0),
    stage: String(row.stage || 'Queued'),
    workerId: row.worker_id ? String(row.worker_id) : null,
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.max_attempts || 3),
    error: row.error ? String(row.error) : null,
    resultUrl: row.result_url ? String(row.result_url) : null,
    createdAt: String(row.created_at),
    startedAt: row.started_at ? String(row.started_at) : null,
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

export const dbStore = {
  listProjectsSummary(): Project[] {
    const rows = db
      .prepare(
        `SELECT p.id, p.title, p.source_type, p.platform, p.source_url, p.video_url,
                p.thumbnail_url, p.duration, p.language, p.clip_prompt, p.target_clip_length,
                p.status, p.stream_analysis_json, p.campaign_instructions, p.campaign_brief_json,
                p.watermark_logo_url, p.watermark_position, p.created_at, p.updated_at,
                json_array_length(p.transcript_json) AS transcript_count,
                (SELECT COUNT(*) FROM clips c WHERE c.project_id = p.id) AS clip_count
         FROM projects p
         ORDER BY p.created_at DESC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => {
      const proj = rowToProject({ ...r, transcript_json: '[]' }, Number(r.clip_count || 0));
      proj.transcriptCount = Number(r.transcript_count || 0);
      return proj;
    });
  },

  getProject(id: string): Project | null {
    const row = db
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM clips c WHERE c.project_id = p.id) AS clip_count
         FROM projects p WHERE p.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return rowToProject(row, Number(row.clip_count || 0));
  },

  createProject(project: Omit<Project, 'clipCount'>): Project {
    db.prepare(
      `INSERT INTO projects (
        id, title, source_type, platform, source_url, video_url, thumbnail_url,
        duration, language, clip_prompt, target_clip_length, status, transcript_json,
        stream_analysis_json, campaign_instructions, campaign_brief_json,
        watermark_logo_url, watermark_position, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      project.id,
      project.title,
      project.sourceType,
      project.platform,
      project.sourceUrl,
      project.videoUrl,
      project.thumbnailUrl,
      project.duration,
      project.language,
      project.clipPrompt,
      project.targetClipLength,
      project.status,
      JSON.stringify(project.transcript),
      project.streamAnalysis ? JSON.stringify(project.streamAnalysis) : null,
      project.campaignInstructions ?? null,
      project.campaignBrief ? JSON.stringify(project.campaignBrief) : null,
      project.watermarkLogoUrl ?? null,
      project.watermarkPosition ?? 'bottom-right',
      project.createdAt,
      project.updatedAt
    );
    return { ...project, clipCount: 0 };
  },

  updateProject(
    id: string,
    patch: Partial<
      Pick<
        Project,
        | 'title'
        | 'videoUrl'
        | 'thumbnailUrl'
        | 'duration'
        | 'status'
        | 'transcript'
        | 'clipPrompt'
        | 'streamAnalysis'
        | 'campaignInstructions'
        | 'campaignBrief'
        | 'watermarkLogoUrl'
        | 'watermarkPosition'
      >
    >
  ): Project | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated: Project = {
      ...existing,
      ...patch,
      updatedAt: now,
    };
    db.prepare(
      `UPDATE projects
       SET title = ?, video_url = ?, thumbnail_url = ?, duration = ?, status = ?,
           transcript_json = ?, clip_prompt = ?, stream_analysis_json = ?,
           campaign_instructions = ?, campaign_brief_json = ?,
           watermark_logo_url = ?, watermark_position = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      updated.title,
      updated.videoUrl,
      updated.thumbnailUrl,
      updated.duration,
      updated.status,
      JSON.stringify(updated.transcript),
      updated.clipPrompt,
      updated.streamAnalysis ? JSON.stringify(updated.streamAnalysis) : null,
      updated.campaignInstructions ?? null,
      updated.campaignBrief ? JSON.stringify(updated.campaignBrief) : null,
      updated.watermarkLogoUrl ?? null,
      updated.watermarkPosition ?? 'bottom-right',
      updated.updatedAt,
      id
    );
    return updated;
  },

  deleteProject(id: string): boolean {
    const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  },

  listClips(projectId: string): Clip[] {
    const rows = db
      .prepare('SELECT * FROM clips WHERE project_id = ? ORDER BY virality_score DESC, start_time ASC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map(rowToClip);
  },

  getClip(id: string): Clip | null {
    const row = db.prepare('SELECT * FROM clips WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToClip(row) : null;
  },

  createClip(clip: Clip): Clip {
    db.prepare(
      `INSERT INTO clips (
        id, project_id, title, hook_line, rationale, social_caption, hashtags_json,
        start_time, end_time, duration, virality_score, breakdown_json,
        transcript_excerpt, caption_style_json, reframe_json, broll_json,
        audio_json, color_json, brand_json, rendered_video_url, last_rendered_at,
        category, strength_score_json, edit_plan_json, qc_report_json,
        translated_captions_json, cover_thumbnail_url, cover_thumbnail_meta_json,
        scene_detection_json, seo_pack_json, on_screen_text, on_screen_text_category,
        on_screen_text_style_json, campaign_compliance_json,
        hook_config_json, render_quality, editing_policy_json, web_research_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      clip.id,
      clip.projectId,
      clip.title,
      clip.hookLine,
      clip.rationale,
      clip.socialCaption,
      JSON.stringify(clip.hashtags),
      clip.startTime,
      clip.endTime,
      clip.duration,
      clip.viralityScore,
      JSON.stringify(clip.breakdown),
      clip.transcriptExcerpt,
      JSON.stringify(clip.captionStyle),
      JSON.stringify(clip.reframe),
      JSON.stringify(clip.bRoll),
      JSON.stringify(clip.audio),
      JSON.stringify(clip.color),
      JSON.stringify(clip.brand),
      clip.renderedVideoUrl,
      clip.lastRenderedAt,
      clip.category ?? null,
      clip.strengthScore ? JSON.stringify(clip.strengthScore) : null,
      clip.editPlan ? JSON.stringify(clip.editPlan) : null,
      clip.qcReport ? JSON.stringify(clip.qcReport) : null,
      clip.translatedCaptions ? JSON.stringify(clip.translatedCaptions) : null,
      clip.coverThumbnailUrl ?? null,
      clip.coverThumbnailMeta ? JSON.stringify(clip.coverThumbnailMeta) : null,
      clip.sceneDetection ? JSON.stringify(clip.sceneDetection) : null,
      clip.seoPack ? JSON.stringify(clip.seoPack) : null,
      clip.onScreenText ?? null,
      clip.onScreenTextCategory ?? null,
      clip.onScreenTextStyle ? JSON.stringify(clip.onScreenTextStyle) : null,
      clip.campaignCompliance ? JSON.stringify(clip.campaignCompliance) : null,
      clip.hookConfig ? JSON.stringify(clip.hookConfig) : null,
      clip.renderQuality ?? '4k',
      clip.editingPolicy ? JSON.stringify(clip.editingPolicy) : null,
      clip.webResearchHistory ? JSON.stringify(clip.webResearchHistory) : null,
      clip.createdAt,
      clip.updatedAt
    );
    return clip;
  },

  /**
   * Atomically checks existing project clips before inserting so NO duplicate or
   * heavily overlapping clip (same timestamp range) can ever be persisted.
   */
  createClipIfUnique(clip: Clip): Clip | null {
    const existing = this.listClips(clip.projectId);
    const clashes = existing.some((ex) =>
      clipsOverlapOrRepeat(
        {
          startTime: clip.startTime,
          endTime: clip.endTime,
          title: clip.title,
          transcriptText: clip.transcriptExcerpt,
        },
        {
          startTime: ex.startTime,
          endTime: ex.endTime,
          title: ex.title,
          transcriptText: ex.transcriptExcerpt,
        }
      )
    );
    if (clashes) {
      return null;
    }
    return this.createClip(clip);
  },

  /**
   * Removes any duplicate/overlapping clips in a project, preserving the highest-scored clip.
   */
  deduplicateProjectClips(projectId: string): number {
    const clips = this.listClips(projectId).sort((a, b) => {
      const scoreDiff =
        (b.strengthScore?.total ?? b.viralityScore) -
        (a.strengthScore?.total ?? a.viralityScore);
      if (scoreDiff !== 0) return scoreDiff;
      const renderDiff = Number(Boolean(b.renderedVideoUrl)) - Number(Boolean(a.renderedVideoUrl));
      if (renderDiff !== 0) return renderDiff;
      return a.startTime - b.startTime;
    });

    const kept: Clip[] = [];
    let removed = 0;
    for (const c of clips) {
      const clashes = kept.some((k) =>
        clipsOverlapOrRepeat(
          {
            startTime: c.startTime,
            endTime: c.endTime,
            title: c.title,
            transcriptText: c.transcriptExcerpt,
          },
          {
            startTime: k.startTime,
            endTime: k.endTime,
            title: k.title,
            transcriptText: k.transcriptExcerpt,
          }
        )
      );
      if (clashes) {
        this.deleteClip(c.id);
        removed += 1;
      } else {
        kept.push(c);
      }
    }
    return removed;
  },

  updateClip(id: string, patch: Partial<Clip>): Clip | null {
    const existing = this.getClip(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const next: Clip = {
      ...existing,
      ...patch,
      captionStyle: patch.captionStyle
        ? { ...existing.captionStyle, ...patch.captionStyle }
        : existing.captionStyle,
      reframe: patch.reframe
        ? { ...existing.reframe, ...patch.reframe }
        : existing.reframe,
      audio: patch.audio
        ? { ...existing.audio, ...patch.audio }
        : existing.audio,
      color: patch.color
        ? { ...existing.color, ...patch.color }
        : existing.color,
      brand: patch.brand
        ? { ...existing.brand, ...patch.brand }
        : existing.brand,
      id: existing.id,
      projectId: existing.projectId,
      duration:
        patch.startTime !== undefined || patch.endTime !== undefined
          ? Number(
              Math.max(
                1,
                (patch.endTime ?? existing.endTime) - (patch.startTime ?? existing.startTime)
              ).toFixed(2)
            )
          : existing.duration,
      updatedAt: now,
    };

    db.prepare(
      `UPDATE clips SET
        title = ?, hook_line = ?, rationale = ?, social_caption = ?, hashtags_json = ?,
        start_time = ?, end_time = ?, duration = ?, virality_score = ?, breakdown_json = ?,
        transcript_excerpt = ?, caption_style_json = ?, reframe_json = ?, broll_json = ?,
        audio_json = ?, color_json = ?, brand_json = ?, rendered_video_url = ?, last_rendered_at = ?,
        category = ?, strength_score_json = ?, edit_plan_json = ?, qc_report_json = ?,
        translated_captions_json = ?, cover_thumbnail_url = ?, cover_thumbnail_meta_json = ?,
        scene_detection_json = ?, seo_pack_json = ?, on_screen_text = ?, on_screen_text_category = ?,
        on_screen_text_style_json = ?, campaign_compliance_json = ?,
        hook_config_json = ?, render_quality = ?, editing_policy_json = ?, web_research_json = ?,
        updated_at = ?
       WHERE id = ?`
    ).run(
      next.title,
      next.hookLine,
      next.rationale,
      next.socialCaption,
      JSON.stringify(next.hashtags),
      next.startTime,
      next.endTime,
      next.duration,
      next.viralityScore,
      JSON.stringify(next.breakdown),
      next.transcriptExcerpt,
      JSON.stringify(next.captionStyle),
      JSON.stringify(next.reframe),
      JSON.stringify(next.bRoll),
      JSON.stringify(next.audio),
      JSON.stringify(next.color),
      JSON.stringify(next.brand),
      next.renderedVideoUrl,
      next.lastRenderedAt,
      next.category ?? null,
      next.strengthScore ? JSON.stringify(next.strengthScore) : null,
      next.editPlan ? JSON.stringify(next.editPlan) : null,
      next.qcReport ? JSON.stringify(next.qcReport) : null,
      next.translatedCaptions ? JSON.stringify(next.translatedCaptions) : null,
      next.coverThumbnailUrl ?? null,
      next.coverThumbnailMeta ? JSON.stringify(next.coverThumbnailMeta) : null,
      next.sceneDetection ? JSON.stringify(next.sceneDetection) : null,
      next.seoPack ? JSON.stringify(next.seoPack) : null,
      next.onScreenText ?? null,
      next.onScreenTextCategory ?? null,
      next.onScreenTextStyle ? JSON.stringify(next.onScreenTextStyle) : null,
      next.campaignCompliance ? JSON.stringify(next.campaignCompliance) : null,
      next.hookConfig ? JSON.stringify(next.hookConfig) : null,
      next.renderQuality ?? '4k',
      next.editingPolicy ? JSON.stringify(next.editingPolicy) : null,
      next.webResearchHistory ? JSON.stringify(next.webResearchHistory) : null,
      next.updatedAt,
      id
    );
    return next;
  },

  deleteClip(id: string): boolean {
    const result = db.prepare('DELETE FROM clips WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  },

  listBRollAssets(): BRollLibraryAsset[] {
    const rows = db
      .prepare(`SELECT * FROM broll_assets ORDER BY CASE WHEN source = 'user' THEN 0 ELSE 1 END, created_at DESC`)
      .all() as Record<string, unknown>[];
    return rows.map(rowToBRollAsset);
  },

  createBRollAsset(asset: BRollLibraryAsset): BRollLibraryAsset {
    db.prepare(
      `INSERT INTO broll_assets (id, label, category, asset_url, tags_json, license, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      asset.id,
      asset.label,
      asset.category,
      asset.assetUrl,
      JSON.stringify(asset.tags),
      asset.license,
      asset.source,
      new Date().toISOString()
    );
    return asset;
  },

  deleteBRollAsset(id: string): boolean {
    const result = db.prepare(`DELETE FROM broll_assets WHERE id = ? AND source = 'user'`).run(id);
    return Number(result.changes) > 0;
  },

  listBrandTemplates(): BrandTemplate[] {
    const rows = db
      .prepare('SELECT * FROM brand_templates ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map(rowToBrandTemplate);
  },

  createBrandTemplate(tpl: BrandTemplate): BrandTemplate {
    db.prepare(
      `INSERT INTO brand_templates (
        id, name, watermark_text, watermark_position, aspect_ratio,
        caption_preset, highlight_color, text_color, uppercase, intro_title_card, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tpl.id,
      tpl.name,
      tpl.watermarkText,
      tpl.watermarkPosition,
      tpl.aspectRatio,
      tpl.captionPreset,
      tpl.highlightColor,
      tpl.textColor,
      tpl.uppercase ? 1 : 0,
      tpl.introTitleCard ? 1 : 0,
      tpl.createdAt
    );
    return tpl;
  },

  deleteBrandTemplate(id: string): boolean {
    const result = db.prepare('DELETE FROM brand_templates WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  },

  listJobs(limit = 60): QueueJob[] {
    const rows = db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map(rowToJob);
  },

  getJob(id: string): (QueueJob & { payload: Record<string, unknown> }) | null {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      ...rowToJob(row),
      payload: parseJsonSafe<Record<string, unknown>>(row.payload_json, {}),
    };
  },

  createJob(job: QueueJob & { payload?: Record<string, unknown> }): QueueJob {
    db.prepare(
      `INSERT INTO jobs (
        id, type, project_id, clip_id, title, priority, status, progress, stage,
        worker_id, payload_json, attempts, max_attempts, error, result_url,
        created_at, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      job.id,
      job.type,
      job.projectId,
      job.clipId,
      job.title,
      job.priority,
      job.status,
      job.progress,
      job.stage,
      job.workerId,
      JSON.stringify(job.payload ?? {}),
      job.attempts,
      job.maxAttempts,
      job.error,
      job.resultUrl,
      job.createdAt,
      job.startedAt,
      job.completedAt
    );
    return job;
  },

  updateJob(id: string, patch: Partial<QueueJob>): QueueJob | null {
    const existing = this.getJob(id);
    if (!existing) return null;
    const next: QueueJob = {
      ...existing,
      ...patch,
      id: existing.id,
    };
    db.prepare(
      `UPDATE jobs SET
        status = ?, progress = ?, stage = ?, worker_id = ?, attempts = ?,
        error = ?, result_url = ?, started_at = ?, completed_at = ?
       WHERE id = ?`
    ).run(
      next.status,
      next.progress,
      next.stage,
      next.workerId,
      next.attempts,
      next.error,
      next.resultUrl,
      next.startedAt,
      next.completedAt,
      id
    );
    return next;
  },

  clearCompletedJobs(): number {
    const res = db
      .prepare(`DELETE FROM jobs WHERE status IN ('completed', 'cancelled', 'failed')`)
      .run();
    return Number(res.changes);
  },

  clearSupersededFailedIngestJobs(projectId: string): number {
    const res = db
      .prepare(
        `DELETE FROM jobs WHERE project_id = ? AND type = 'ingest_and_clip' AND status = 'failed'`
      )
      .run(projectId);
    return Number(res.changes);
  },

  resetStaleRunningJobs(): void {
    db.prepare(
      `UPDATE jobs
       SET status = 'queued',
           worker_id = NULL,
           attempts = 0,
           error = NULL,
           stage = 'Auto-resuming after restart'
       WHERE status = 'running'`
    ).run();
  },

  listStuckProcessingProjects(): Project[] {
    const rows = db
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM clips c WHERE c.project_id = p.id) AS clip_count
         FROM projects p
         WHERE p.status IN ('processing', 'queued')
           AND NOT EXISTS (
             SELECT 1 FROM jobs j
             WHERE j.project_id = p.id
               AND j.status IN ('queued', 'running')
           )
         ORDER BY p.updated_at DESC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => rowToProject(r, Number(r.clip_count || 0)));
  },
};

export function purgeSyntheticSeedData(): void {
  // Remove any legacy synthetic demo projects/jobs from earlier runs
  db.prepare(
    `DELETE FROM projects WHERE id IN ('proj-founders-podcast', 'proj-keynote-launch')`
  ).run();
  db.prepare(
    `DELETE FROM jobs WHERE id = 'job-seed-podcast' OR project_id IN ('proj-founders-podcast', 'proj-keynote-launch')`
  ).run();

  for (const legacyFile of ['demo-podcast.mp4', 'demo-keynote.mp4']) {
    const p = path.resolve(MEDIA_DIR, legacyFile);
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  // Enforce zero duplicate/overlapping clips and repair any project falsely marked failed despite ready clips
  const existingProjects = dbStore.listProjectsSummary();
  for (const proj of existingProjects) {
    const removed = dbStore.deduplicateProjectClips(proj.id);
    if (removed > 0) {
      console.log(`[db] Deduplicated ${removed} overlapping clip(s) in project ${proj.id}`);
    }
    const existingClips = dbStore.listClips(proj.id);
    if (existingClips.length > 0 && proj.status === 'failed') {
      dbStore.updateProject(proj.id, { status: 'ready' });
      dbStore.clearSupersededFailedIngestJobs(proj.id);
      console.log(
        `[db] Repaired project ${proj.id} status from failed -> ready (${existingClips.length} clips intact)`
      );
    }

    // Self-heal any clip whose renderedVideoUrl file is missing or corrupt (missing MP4 moov atom)
    const isPlayableMp4File = (filePath: string): boolean => {
      try {
        const stat = fs.statSync(filePath);
        if (stat.size < 20_000) return false;
        const fd = fs.openSync(filePath, 'r');
        try {
          const headLen = Math.min(65_536, stat.size);
          const headBuf = Buffer.alloc(headLen);
          fs.readSync(fd, headBuf, 0, headLen, 0);
          if (headBuf.includes(Buffer.from('moov'))) return true;
          const tailLen = Math.min(131_072, stat.size);
          const tailBuf = Buffer.alloc(tailLen);
          fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
          return tailBuf.includes(Buffer.from('moov'));
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return false;
      }
    };

    const renderFiles = fs.existsSync(RENDERS_DIR) ? fs.readdirSync(RENDERS_DIR) : [];
    for (const clip of existingClips) {
      if (clip.renderedVideoUrl && clip.renderedVideoUrl.startsWith('/renders/')) {
        const fname = path.basename(clip.renderedVideoUrl);
        const fullPath = path.resolve(RENDERS_DIR, fname);
        if (!isPlayableMp4File(fullPath)) {
          if (fs.existsSync(fullPath)) {
            try {
              fs.unlinkSync(fullPath);
            } catch {
              // non-fatal cleanup of broken MP4
            }
          }
          const matching = renderFiles
            .filter(
              (f) =>
                f !== fname &&
                f.startsWith(`reel-${clip.id}-`) &&
                f.endsWith('.mp4') &&
                isPlayableMp4File(path.resolve(RENDERS_DIR, f))
            )
            .sort()
            .reverse();
          dbStore.updateClip(clip.id, {
            renderedVideoUrl: matching[0] ? `/renders/${matching[0]}` : null,
          });
        }
      } else if (!clip.renderedVideoUrl) {
        const matching = renderFiles
          .filter(
            (f) =>
              f.startsWith(`reel-${clip.id}-`) &&
              f.endsWith('.mp4') &&
              isPlayableMp4File(path.resolve(RENDERS_DIR, f))
          )
          .sort()
          .reverse();
        if (matching[0]) {
          dbStore.updateClip(clip.id, { renderedVideoUrl: `/renders/${matching[0]}` });
        }
      }
    }
  }
}
