export type SourcePlatform =
  | 'youtube'
  | 'vimeo'
  | 'twitch'
  | 'loom'
  | 'drive'
  | 'rumble'
  | 'zoom'
  | 'upload'
  | 'direct';

export type ProjectStatus = 'queued' | 'processing' | 'ready' | 'failed';

export type AspectRatioMode = '9:16' | '1:1' | '16:9';

export type ReframeLayoutMode = 'auto-track' | 'split-screen' | 'fit-blur' | 'facecam-gameplay';

export type CaptionPreset =
  | 'hormozi'
  | 'neon-pop'
  | 'karaoke'
  | 'editorial-box'
  | 'minimal'
  | 'broadcast'
  | 'kinetic';

export type CaptionLanguageMode = 'original' | 'english' | 'bilingual';

export interface TranslatedCaptionSegment {
  id: string;
  start: number;
  end: number;
  englishText: string;
  originalText: string;
}

export type HuggingFaceCoverModel =
  | 'black-forest-labs/FLUX.1-dev'
  | 'black-forest-labs/FLUX.1-schnell'
  | 'stabilityai/stable-diffusion-3.5-large-turbo'
  | 'stabilityai/stable-diffusion-xl-base-1.0';

export interface CoverThumbnailMeta {
  model: string;
  provider:
    | 'gemini-image-edit'
    | 'ai-frame-editor'
    | 'huggingface'
    | 'huggingface-zerogpu'
    | 'pollinations-flux'
    | 'studio-compositor';
  prompt: string;
  headline: string;
  ugcContextLine?: string;
  emojis?: string;
  episodeBanner?: string;
  bannerColor?: string;
  stylePreset?: 'cinematic-movie-poster';
  bestFrameTimeSec?: number;
  note?: string;
  generatedAt: string;
}

export type ColorPreset =
  | 'neutral'
  | 'cinema-teal'
  | 'crisp-broadcast'
  | 'warm-film'
  | 'noir-contrast';

export type BRollDisplayMode = 'full' | 'pip' | 'top-split';

export interface WordTiming {
  word: string;
  start: number;
  end: number;
  highlight?: boolean;
}

export interface TranscriptSegment {
  id: string;
  start: number;
  end: number;
  speaker: string;
  text: string;
  romanizedText?: string;
  words: WordTiming[];
}

export interface ViralityBreakdown {
  hook: number;
  flow: number;
  engagement: number;
  trend: number;
}

export interface CaptionStyle {
  enabled: boolean;
  preset: CaptionPreset;
  fontFamily: string;
  fontSize: number;
  uppercase: boolean;
  highlightColor: string;
  textColor: string;
  positionY: number; // percentage from top (15..88)
  wordsPerLine: number;
  showEmojis: boolean;
  languageMode?: CaptionLanguageMode;
}

export type OnScreenTextPreset =
  | 'editorial-cyan'
  | 'neon-amber'
  | 'crimson-impact'
  | 'clean-cinema';

export interface OnScreenTextStyle {
  preset: OnScreenTextPreset;
  /** Font scale multiplier (0.75..1.35, default 1.0) */
  fontSize?: number;
  /** Vertical position percentage from top of frame (5..26, default 10.5) */
  positionY?: number;
}

export interface NormalizedBox {
  x: number; // 0..1 left
  y: number; // 0..1 top
  w: number; // 0..1 width
  h: number; // 0..1 height
}

export interface FocalTrackKeyframe {
  t: number; // relative seconds from clip start
  focalX: number; // 0..100
  focalY: number; // 0..100
}

export interface ReframeConfig {
  aspectRatio: AspectRatioMode;
  layoutMode: ReframeLayoutMode;
  focalX: number; // 0..100 percentage
  focalY: number; // 0..100 percentage
  zoom: number; // 1.0..2.2
  splitBottomFocalX: number; // 0..100 for split-screen second speaker
  facecamBox?: NormalizedBox | null;
  secondaryFacecamBox?: NormalizedBox | null;
  subjectBox?: NormalizedBox | null;
  focalTrack?: FocalTrackKeyframe[];
  framingSummary?: string;
  /** Top % of source frame to crop off (black letterbox bar removal, 0..20) */
  sourceCropTopPct?: number;
  /** Bottom % boundary of clean source frame (removes black letterbox bars & burned-in source subtitles, 72..100) */
  sourceCropBottomPct?: number;
  /** True if AI Vision or local pixel scanner detected hardcoded subtitles in the original video */
  hasBurnedInSubtitles?: boolean;
  /** When true (default), automatically crops out detected burned-in video subtitles & letterbox bars so ONLY ClipForge's designed subtitles show */
  cleanSourceSubtitles?: boolean;
}

export type ViralGrade = 'S+' | 'A+' | 'A' | 'B+' | 'B';

export type WatermarkPosition =
  | 'bottom-center'
  | 'bottom-right'
  | 'bottom-left'
  | 'top-right'
  | 'top-left'
  | 'none';

export interface CampaignPlatformTagRule {
  platform: string;
  handles: string[];
}

export interface CampaignOnScreenCategory {
  category: string;
  sceneCue: string;
  lines: string[];
}

export interface CampaignBriefSpec {
  rawInstructions: string;
  summary: string;
  exactCaptionRequired: string | null;
  requiredTagsByPlatform: CampaignPlatformTagRule[];
  requiredDisclosures: string[];
  disclosureOnOwnLine: boolean;
  logoWatermarkRequired: boolean;
  logoUrlFromBrief: string | null;
  preferredWatermarkPosition: WatermarkPosition;
  onScreenTextRequired: boolean;
  onScreenTextCategories: CampaignOnScreenCategory[];
  forbidBackgroundMusic: boolean;
  originalAudioOnly: boolean;
  forbidAiVoiceover: boolean;
  forbidOffensiveLanguage: boolean;
  forbidFabricatedFacts: boolean;
  customRules: string[];
}

export interface CampaignComplianceCheck {
  id: string;
  category: 'caption' | 'tags' | 'disclosure' | 'watermark' | 'on-screen-text' | 'audio' | 'custom';
  rule: string;
  passed: boolean;
  detail: string;
  autoFixed: boolean;
}

export interface CampaignComplianceReport {
  passed: boolean;
  passedCount: number;
  totalCount: number;
  score: number; // 0..100
  checkedAt: string;
  summary: string;
  checks: CampaignComplianceCheck[];
}

export interface PlatformCaptionVariant {
  platform: string;
  caption: string;
  requiredHandles: string[];
}

export interface WebCitationSource {
  title?: string;
  url: string;
}

export interface InstagramSeoPack {
  captionHook: string; // first <=125 chars before "...more"
  caption: string; // full IG Reels caption w/ keywords + save/DM-share CTA
  keywords: string[]; // natural IG search keywords
  hashtags: string[]; // clean 3-5 niche hashtags (no spam)
  audioTip?: string; // trending audio / pacing note
  postingWindow?: string; // Tier-1 US/CA/UK peak window
}

export interface SeoWebResearchMeta {
  researchedAt: string;
  engine: 'gemini-web-search' | 'ai-transcript-analysis' | 'local-engine';
  trendInsights: string[];
  viralPotentialScore: number; // 0..100
  viralScoreRationale: string;
  sources: WebCitationSource[];
}

export interface EngagementTriggers {
  commentPrompt: string;
  dmSharePrompt: string;
  savePrompt: string;
}

export interface ShortsFeedMetrics {
  shortsFeedScore: number; // 0..100 composite YouTube Shorts Feed & IG Reels ranking potential
  viewedVsSwipedEstPct: number; // Gate 1: Stayed-to-Watch estimate % (target >= 78%)
  expectedApvPct: number; // Gate 2: Expected Average Percentage Viewed % (target >= 95-115%)
  retentionScore: number; // 0..100 pacing, pattern-interrupt, loop & tail-trim score
  engagementScore: number; // 0..100 comment velocity + DM share + save triggers
  seoAlignmentScore: number; // 0..100 title front-loading, keyword sync & clean niche tags
  loopReadiness: 'high' | 'medium' | 'low';
  optimizationTips: string[];
}

export interface ReelSeoPack {
  viralGrade: ViralGrade;
  viralVerdict: string;
  seoTitle: string;
  seoDescription: string;
  seoTags: string[];
  hashtags: string[];
  tier1Markets?: string[];
  targetMarkets?: string[];
  tier1PostingWindow?: string;
  tier1HookAngle?: string;
  shortsAlgorithmHooks?: string[];
  pinnedComment?: string;
  engagementTriggers?: EngagementTriggers;
  shortsFeed?: ShortsFeedMetrics;
  platformCaptions?: PlatformCaptionVariant[];
  instagram?: InstagramSeoPack;
  webResearch?: SeoWebResearchMeta;
}

export type HookArchetype =
  | 'pattern-interrupt-title'
  | 'bold-question-card'
  | 'split-kinetic-slam'
  | 'cold-open-teaser'
  | 'minimal-cinematic'
  | 'none';

export interface HookDesignConfig {
  enabled: boolean;
  archetype: HookArchetype;
  headline: string;
  eyebrow?: string;
  accentWord?: string;
  durationSec: number; // 1.4 .. 4.0
  accentColor?: string; // hex e.g. #FACC15
  position?: 'auto' | 'top' | 'seam';
  microStingSfx?: boolean; // only fires if EditingPolicy allows SFX
  teaserStartOffset?: number; // optional cold-open teaser jump (relative sec)
  teaserDurationSec?: number; // 0.8 .. 1.8
  score?: number; // 0..100 retention score
  rationale?: string;
}

export type RenderQuality = '4k' | '1080p';

export type AudioMasteringProfile =
  | 'natural-broadcast'
  | 'podcast-warm'
  | 'crisp-gaming'
  | 'raw-original';

export interface EditingPolicy {
  allowZoom: boolean;
  allowInteriorCuts: boolean;
  allowSubtitles: boolean;
  allowHookBanner: boolean;
  allowCoverIntro: boolean;
  allowBRoll: boolean;
  allowColorGrade: boolean;
  allowProgressBar: boolean;
  allowWatermark: boolean;
  allowOnScreenText: boolean;
  allowBackgroundMusic: boolean;
  allowSfx: boolean;
  allowAiVoiceover: boolean;
  allowAudioProcessing: boolean;
  allowSilenceRemoval: boolean;
  strictOriginalAudioOnly: boolean;
  preserveSourceAspect: boolean;
  prohibitedReasons: Record<string, string>;
  appliedOverrides: string[];
  summary: string;
}

export type EditorWebResearchFocus =
  | 'hooks'
  | 'trends'
  | 'seo'
  | 'edit-design'
  | 'general';

export interface EditorWebResearchResult {
  query: string;
  focus: EditorWebResearchFocus;
  researchedAt: string;
  summary: string;
  recommendations: string[];
  hookIdeas?: string[];
  seoKeywords?: string[];
  editTips?: string[];
  sources: WebCitationSource[];
  engine: 'gemini-web-search' | 'fallback';
}

export interface BRollItem {
  id: string;
  label: string;
  assetUrl: string;
  startOffset: number; // seconds relative to clip start
  duration: number; // seconds
  mode: BRollDisplayMode;
  opacity: number; // 0.3..1.0
}

export interface AudioConfig {
  originalVolume: number; // 0..1.5
  enhanceAudio: boolean; // FFmpeg broadcast vocal mastering + loudnorm
  voiceProfile?: AudioMasteringProfile; // default 'natural-broadcast' unless policy forbids
  removeSilences: boolean;
  voiceOverUrl: string | null;
  voiceOverText: string;
  voiceOverVoice: string;
  voiceOverVolume: number; // 0..1.5
  duckOriginalUnderVo: boolean;
}

export interface ColorGrade {
  preset: ColorPreset;
  exposure: number; // -30..30
  contrast: number; // -30..40
  saturation: number; // -50..50
}

export interface BrandOverlay {
  brandTemplateId: string | null;
  watermarkText: string;
  watermarkLogoUrl?: string | null;
  watermarkPosition: WatermarkPosition;
  watermarkScale?: number; // 0.14..0.38 fraction of video width
  watermarkOpacity?: number; // 0.4..1.0
  introTitleCard: boolean;
}

export type ClipCategory =
  | 'opening-hook'
  | 'interesting-statement'
  | 'emotional-moment'
  | 'surprising-fact'
  | 'storytelling'
  | 'qa-exchange'
  | 'educational-insight'
  | 'controversial-opinion'
  | 'humorous-moment'
  | 'strong-conclusion';

export interface ClipStrengthRubric {
  hookStrength: number; // 0..20
  contextClarity: number; // 0..15
  valuePayoff: number; // 0..20
  curiosityEmotion: number; // 0..10
  visualInterest: number; // 0..10
  speechPacing: number; // 0..10
  audienceRelevance: number; // 0..10
  platformSuitability: number; // 0..5
}

export interface ClipStrengthScore extends ClipStrengthRubric {
  rawTotal: number; // 0..100
  repetitionPenalty: number; // 0..30
  repetitionNote: string | null;
  total: number; // 0..100 after penalty
  explanation: string;
}

export interface AudioPauseInfo {
  start: number; // absolute seconds
  end: number;
  duration: number;
  isDramatic: boolean;
}

export interface MultimodalSignals {
  pauses: AudioPauseInfo[];
  sceneChanges: number[]; // absolute timestamps of detected shot cuts
  speechRateWps: number;
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
  fillerCount: number;
}

export type CutSegmentReason =
  | 'keep'
  | 'trim-filler'
  | 'shorten-pause'
  | 'preserve-dramatic-pause'
  | 'remove-repeat';

export interface IntelligentCutSegment {
  start: number; // relative seconds within source clip [0..sourceDuration]
  end: number;
  keep: boolean;
  reason: CutSegmentReason;
  note?: string;
}

export type ZoomMomentType =
  | 'normal'
  | 'important-statement'
  | 'emotional-peak'
  | 'question'
  | 'conclusion'
  | 'static-variation';

export interface ZoomKeyframe {
  startOffset: number; // relative seconds
  endOffset: number;
  scale: number; // 1.00 .. 1.25 restrained pro range
  focalX: number; // 0..100
  focalY: number; // 0..100
  momentType: ZoomMomentType;
  reason: string;
}

export interface CaptionDirectives {
  emphasisWords: string[];
  safePositionY: number; // avoids face & social UI chrome
  maxWordsPerLine: number;
}

export interface BRollCue {
  concept: string;
  assetId: string;
  assetUrl: string;
  label: string;
  license: string;
  startOffset: number;
  duration: number;
  mode: BRollDisplayMode;
  relevanceScore: number; // 0..1
  reason: string;
}

export type MusicMood =
  | 'none'
  | 'ambient-focus'
  | 'cinematic-pulse'
  | 'upbeat-tech'
  | 'dramatic-tension';

export interface SfxCue {
  offsetSec: number;
  type: 'whoosh' | 'impact' | 'riser';
  reason: string;
}

export interface AudioDesignConfig {
  musicMood: MusicMood;
  musicVolume: number; // 0..0.35 subtle background bed
  duckMusicUnderSpeech: boolean;
  humRemoval: boolean;
  denoise: boolean;
  sfxEnabled: boolean;
  sfxCues: SfxCue[];
}

export interface EditDecisionList {
  version: number;
  generatedBy: 'gemini-senior-editor' | 'local-editorial-engine';
  generatedAt: string;
  directorSummary: string;
  narrativeArc: string;
  endingCta: string;
  intelligentCuttingEnabled: boolean;
  cutSegments: IntelligentCutSegment[];
  savedSecondsByCutting: number;
  preservedDramaticPauses: number;
  dynamicZoomEnabled: boolean;
  zoomKeyframes: ZoomKeyframe[];
  captionDirectives: CaptionDirectives;
  bRollCues: BRollCue[];
  audioDesign: AudioDesignConfig;
  signals?: MultimodalSignals;
}

export interface QualityControlCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface QualityControlMetrics {
  durationSec: number;
  width: number;
  height: number;
  frameCount: number;
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
  motionVariance: number; // 0..100 percentage of pixel change across sampled frames
}

export interface QualityControlReport {
  passed: boolean;
  score: number; // 0..100
  checkedAt: string;
  revisionCount: number;
  autoFixedNote: string | null;
  metrics: QualityControlMetrics;
  checks: QualityControlCheck[];
}

export type SceneCutSource = 'visual' | 'semantic' | 'hybrid';

export type SceneCutAction = 'split-clip' | 'trim-in' | 'trim-out' | 'pattern-interrupt';

export type SceneDetectionSensitivity = 'strict' | 'balanced' | 'high';

export type SceneTransitionKind =
  | 'hard-cut'
  | 'camera-angle'
  | 'lighting-shift'
  | 'topic-pivot'
  | 'speaker-turn'
  | 'narrative-beat';

export interface SceneCutPoint {
  id: string;
  relTime: number; // seconds relative to clip start
  absTime: number; // absolute seconds in source video
  source: SceneCutSource;
  visualScore: number; // 0..100
  semanticScore: number; // 0..100
  confidence: number; // 0..100 fused score
  label: string;
  reason: string;
  recommendedAction: SceneCutAction;
  transitionKind: SceneTransitionKind;
}

export interface SceneDetectionResult {
  analyzedAt: string;
  sensitivity: SceneDetectionSensitivity;
  engine: 'multimodal-gemini-ffmpeg' | 'multimodal-local-ffmpeg';
  visualTransitionCount: number;
  semanticShiftCount: number;
  hybridCount: number;
  processingMs: number;
  summary: string;
  cutPoints: SceneCutPoint[];
}

export interface Clip {
  id: string;
  projectId: string;
  title: string;
  hookLine: string;
  rationale: string;
  socialCaption: string;
  hashtags: string[];
  startTime: number;
  endTime: number;
  duration: number;
  viralityScore: number;
  breakdown: ViralityBreakdown;
  transcriptExcerpt: string;
  captionStyle: CaptionStyle;
  reframe: ReframeConfig;
  bRoll: BRollItem[];
  audio: AudioConfig;
  color: ColorGrade;
  brand: BrandOverlay;
  renderedVideoUrl: string | null;
  lastRenderedAt: string | null;
  category?: ClipCategory;
  strengthScore?: ClipStrengthScore;
  editPlan?: EditDecisionList;
  qcReport?: QualityControlReport;
  translatedCaptions?: TranslatedCaptionSegment[];
  coverThumbnailUrl?: string | null;
  coverThumbnailMeta?: CoverThumbnailMeta | null;
  sceneDetection?: SceneDetectionResult | null;
  seoPack?: ReelSeoPack | null;
  onScreenText?: string | null;
  onScreenTextCategory?: string | null;
  onScreenTextStyle?: OnScreenTextStyle | null;
  campaignCompliance?: CampaignComplianceReport | null;
  hookConfig?: HookDesignConfig | null;
  renderQuality?: RenderQuality;
  editingPolicy?: EditingPolicy | null;
  webResearchHistory?: EditorWebResearchResult[];
  createdAt: string;
  updatedAt: string;
}

export interface StreamWindowSummary {
  index: number;
  startTime: number;
  endTime: number;
  duration: number;
  wordCount: number;
  speechWps: number;
  signalScore: number; // 0..100 Stage-1 local viral potential score
  decision: 'hot' | 'candidate' | 'skipped';
  reason: string;
  matchedTriggers: string[];
  clipsFound: number;
}

export interface StreamAnalysisReport {
  totalDurationSec: number;
  windowSizeSec: number;
  totalWindows: number;
  scannedWindows: number;
  skippedWindows: number;
  clipsFound: number;
  extractionMode:
    | 'surgical-range-lossless'
    | 'local-file-fast-seek'
    | 'full-download'
    | 'direct-local-stream'
    | 'full-cached-source';
  processingMs: number;
  windows: StreamWindowSummary[];
}

export interface Project {
  id: string;
  title: string;
  sourceType: 'url' | 'upload';
  platform: SourcePlatform;
  sourceUrl: string | null;
  videoUrl: string | null;
  thumbnailUrl: string;
  duration: number;
  language: string;
  clipPrompt: string;
  targetClipLength: 'auto' | '10-30' | '30-60' | '60-90';
  status: ProjectStatus;
  transcript: TranscriptSegment[];
  transcriptCount?: number;
  streamAnalysis?: StreamAnalysisReport | null;
  campaignInstructions?: string | null;
  campaignBrief?: CampaignBriefSpec | null;
  watermarkLogoUrl?: string | null;
  watermarkPosition?: WatermarkPosition;
  clipCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface BrandTemplate {
  id: string;
  name: string;
  watermarkText: string;
  watermarkLogoUrl?: string | null;
  watermarkPosition: WatermarkPosition;
  aspectRatio: AspectRatioMode;
  captionPreset: CaptionPreset;
  highlightColor: string;
  textColor: string;
  uppercase: boolean;
  introTitleCard: boolean;
  createdAt: string;
}

export type JobType =
  | 'ingest_and_clip'
  | 'generate_more_clips'
  | 'render_reel'
  | 'generate_voiceover'
  | 'auto_edit_clip';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type JobPriority = 'high' | 'normal' | 'batch';

export interface QueueJob {
  id: string;
  type: JobType;
  projectId: string;
  clipId: string | null;
  title: string;
  priority: JobPriority;
  status: JobStatus;
  progress: number;
  stage: string;
  workerId: string | null;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  resultUrl: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface QueueStateSnapshot {
  concurrency: number;
  paused: boolean;
  brokerMode: 'local-sqlite' | 'redis-celery';
  activeWorkers: number;
  queuedCount: number;
  completedCount: number;
  failedCount: number;
  jobs: QueueJob[];
}

export interface BRollLibraryAsset {
  id: string;
  label: string;
  category: string;
  assetUrl: string;
  tags: string[];
  license: string;
  source: 'stock' | 'user';
}

