import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  Captions,
  Check,
  CheckCircle2,
  Clapperboard,
  Copy,
  Crop,
  Download,
  Film,
  Globe,
  Image as ImageIcon,
  Languages,
  Lock,
  Mic,
  Palette,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  ScanLine,
  Scissors,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  Wand2,
} from 'lucide-react';
import { api, type CoverModelsResponse } from '../api/client';
import {
  buildWordTimings,
  clampReframeCoordinates,
  formatTimecode,
  getActiveWordAtTime,
  sliceTranscriptForRange,
} from '../shared/clipLogic';
import {
  CLIP_CATEGORY_LABELS,
  evaluateZoomAtTime,
} from '../shared/editorialEngine';
import { buildZoomKeyframesFromSceneCuts } from '../shared/sceneDetection';
import { mapTranslatedTextToWordTimings } from '../shared/subtitleSync';
import { transliterateToEnglishPronunciation } from '../shared/transliteration';
import { AUDIO_MASTERING_PROFILES } from '../shared/audioMastering';
import { HOOK_ARCHETYPES, buildSmartHookConfig, scoreHookStrength } from '../shared/hookSystem';
import { computeShortsFeedAndEngagementScore } from '../shared/shortsAlgorithm';
import type {
  AspectRatioMode,
  AudioDesignConfig,
  AudioMasteringProfile,
  BRollDisplayMode,
  BRollLibraryAsset,
  BrandTemplate,
  CaptionLanguageMode,
  CaptionPreset,
  Clip,
  ColorPreset,
  EditDecisionList,
  EditorWebResearchFocus,
  EditorWebResearchResult,
  HookArchetype,
  HuggingFaceCoverModel,
  MusicMood,
  OnScreenTextPreset,
  Project,
  QueueJob,
  ReframeLayoutMode,
  RenderQuality,
  SceneCutPoint,
  SceneDetectionSensitivity,
  TranscriptSegment,
  WatermarkPosition,
} from '../shared/types';
import { EditorTimeline } from './EditorTimeline';
import { buildSafeDownloadFilename, downloadMediaFile } from '../utils/download';

interface ProReelEditorProps {
  project: Project;
  clip: Clip;
  brandTemplates: BrandTemplate[];
  bRollLibrary: BRollLibraryAsset[];
  activeJobs: QueueJob[];
  onBack: () => void;
  onAutoEditClip: (clipId: string) => Promise<void>;
  onUploadBRoll: (formData: FormData) => Promise<BRollLibraryAsset>;
  onDeleteBRoll: (id: string) => Promise<void>;
  onClipSaved: (updated: Clip) => void;
  onTranscriptSaved: (updatedProject: Project) => void;
  onSplitCompleted: (left: Clip, right: Clip) => void;
}

type InspectorTab = 'director' | 'captions' | 'reframe' | 'broll' | 'audio' | 'color' | 'brand' | 'research';

const HIGHLIGHT_COLORS = ['#FACC15', '#818CF8', '#34D399', '#38BDF8', '#FB7185', '#FFFFFF'];

export function ProReelEditor({
  project,
  clip: initialClip,
  brandTemplates,
  bRollLibrary,
  activeJobs,
  onBack,
  onAutoEditClip,
  onUploadBRoll,
  onDeleteBRoll,
  onClipSaved,
  onTranscriptSaved,
  onSplitCompleted,
}: ProReelEditorProps) {
  const [draft, setDraft] = useState<Clip>(initialClip);
  const [history, setHistory] = useState<Clip[]>([]);
  const [future, setFuture] = useState<Clip[]>([]);
  const [transcript, setTranscript] = useState<TranscriptSegment[]>(project.transcript);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('director');
  const [currentTime, setCurrentTime] = useState<number>(initialClip.startTime);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showSafeZones, setShowSafeZones] = useState(false);
  const [selectedBRollId, setSelectedBRollId] = useState<string | null>(
    initialClip.bRoll[0]?.id ?? null
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [aiBusy, setAiBusy] = useState<string | null>(null);
  const [bRollLabel, setBRollLabel] = useState('');
  const [bRollTags, setBRollTags] = useState('');
  const [bRollLicense, setBRollLicense] = useState('User Uploaded Media (Owned)');
  const [uploadingBRoll, setUploadingBRoll] = useState(false);
  const [translatingCaptions, setTranslatingCaptions] = useState(false);
  const [coverModels, setCoverModels] = useState<CoverModelsResponse['models']>([
    {
      id: 'black-forest-labs/FLUX.1-dev',
      label: 'FLUX.1 Dev (Max Quality AI)',
      description: 'Flagship 12B Black Forest Labs FLUX.1-dev photorealistic AI cover art via HF ZeroGPU.',
    },
    {
      id: 'black-forest-labs/FLUX.1-schnell',
      label: 'FLUX.1 Schnell (Ultra-Fast AI)',
      description: 'Ultra-fast 4-step 12B FLUX.1 Schnell AI artwork via Hugging Face ZeroGPU.',
    },
    {
      id: 'stabilityai/stable-diffusion-3.5-large-turbo',
      label: 'SD 3.5 Large Turbo (8B AI)',
      description: 'Stability AI flagship 8.1B SD 3.5 Large Turbo vivid clickbait generator.',
    },
    {
      id: 'stabilityai/stable-diffusion-xl-base-1.0',
      label: 'SDXL 1.0 Base',
      description: 'SDXL 1.0 creator thumbnail artwork with automatic FLUX ZeroGPU failover.',
    },
  ]);
  const [hfConfigured, setHfConfigured] = useState<boolean>(false);
  const [selectedCoverModel, setSelectedCoverModel] = useState<HuggingFaceCoverModel>(
    'black-forest-labs/FLUX.1-dev'
  );
  const [coverHeadline, setCoverHeadline] = useState(initialClip.coverThumbnailMeta?.headline ?? '');
  const [coverPrompt, setCoverPrompt] = useState(initialClip.coverThumbnailMeta?.prompt ?? '');
  const [generatingCover, setGeneratingCover] = useState(false);
  const [runningAutofocus, setRunningAutofocus] = useState(false);
  const [sceneSensitivity, setSceneSensitivity] = useState<SceneDetectionSensitivity>(
    initialClip.sceneDetection?.sensitivity ?? 'balanced'
  );
  const [detectingScenes, setDetectingScenes] = useState(false);
  const [activeCutPointId, setActiveCutPointId] = useState<string | null>(null);
  const [splittingCutId, setSplittingCutId] = useState<string | null>(null);
  const [logoUploading, setLogoUploading] = useState(false);
  const [logoUrlDraft, setLogoUrlDraft] = useState('');
  const [verifyingCompliance, setVerifyingCompliance] = useState(false);
  const [designingHook, setDesigningHook] = useState(false);
  const [researchQuery, setResearchQuery] = useState('');
  const [researchFocus, setResearchFocus] = useState<EditorWebResearchFocus>('hooks');
  const [researchRefUrl, setResearchRefUrl] = useState('');
  const [runningResearch, setRunningResearch] = useState(false);
  const [researchResults, setResearchResults] = useState<EditorWebResearchResult[]>(
    initialClip.webResearchHistory ?? []
  );
  const [runningSeoResearch, setRunningSeoResearch] = useState(false);
  const [editorMessage, setEditorMessage] = useState<{
    kind: 'info' | 'error';
    text: string;
  } | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const splitVideoRef = useRef<HTMLVideoElement>(null);
  const voAudioRef = useRef<HTMLAudioElement>(null);
  const bRollFileRef = useRef<HTMLInputElement>(null);
  const logoFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api
      .listCoverModels()
      .then((res) => {
        if (res.models?.length) setCoverModels(res.models);
        setHfConfigured(Boolean(res.hfConfigured));
      })
      .catch(() => {});
  }, []);

  // Sync incoming updates (e.g. after background AI Auto-Edit, render, or voiceover job completes)
  useEffect(() => {
    setDraft((prev) => {
      if (prev.id !== initialClip.id) {
        setCurrentTime(initialClip.startTime);
        setHistory([]);
        setFuture([]);
        setCoverHeadline(initialClip.coverThumbnailMeta?.headline ?? '');
        setCoverPrompt(initialClip.coverThumbnailMeta?.prompt ?? '');
        return initialClip;
      }
      const renderChanged = initialClip.lastRenderedAt !== prev.lastRenderedAt;
      if (initialClip.coverThumbnailMeta?.headline && !prev.coverThumbnailUrl) {
        setCoverHeadline(initialClip.coverThumbnailMeta.headline);
        setCoverPrompt(initialClip.coverThumbnailMeta.prompt ?? '');
      }
      return {
        ...prev,
        title: renderChanged ? initialClip.title : prev.title,
        hookLine: renderChanged ? initialClip.hookLine : prev.hookLine,
        rationale: renderChanged ? initialClip.rationale : prev.rationale,
        socialCaption: renderChanged ? initialClip.socialCaption : prev.socialCaption,
        hashtags: renderChanged ? initialClip.hashtags : prev.hashtags,
        captionStyle: renderChanged ? initialClip.captionStyle : prev.captionStyle,
        reframe: renderChanged ? initialClip.reframe : prev.reframe,
        brand: renderChanged ? initialClip.brand : prev.brand,
        renderedVideoUrl: initialClip.renderedVideoUrl,
        lastRenderedAt: initialClip.lastRenderedAt,
        category: initialClip.category ?? prev.category,
        strengthScore: initialClip.strengthScore ?? prev.strengthScore,
        editPlan: initialClip.editPlan ?? prev.editPlan,
        qcReport: initialClip.qcReport ?? prev.qcReport,
        translatedCaptions: initialClip.translatedCaptions ?? prev.translatedCaptions,
        coverThumbnailUrl: initialClip.coverThumbnailUrl ?? prev.coverThumbnailUrl,
        coverThumbnailMeta: initialClip.coverThumbnailMeta ?? prev.coverThumbnailMeta,
        onScreenText: renderChanged ? initialClip.onScreenText : prev.onScreenText,
        onScreenTextCategory: renderChanged
          ? initialClip.onScreenTextCategory
          : prev.onScreenTextCategory,
        onScreenTextStyle: renderChanged
          ? initialClip.onScreenTextStyle
          : prev.onScreenTextStyle,
        campaignCompliance: initialClip.campaignCompliance ?? prev.campaignCompliance,
        seoPack: renderChanged ? initialClip.seoPack : prev.seoPack,
        viralityScore: initialClip.viralityScore,
        breakdown: initialClip.breakdown,
        hookConfig: renderChanged ? initialClip.hookConfig : (initialClip.hookConfig ?? prev.hookConfig),
        renderQuality: renderChanged ? initialClip.renderQuality : (initialClip.renderQuality ?? prev.renderQuality),
        editingPolicy: initialClip.editingPolicy ?? prev.editingPolicy,
        webResearchHistory: initialClip.webResearchHistory ?? prev.webResearchHistory,
        sceneDetection: initialClip.sceneDetection ?? prev.sceneDetection,
        bRoll: initialClip.bRoll.length > prev.bRoll.length ? initialClip.bRoll : prev.bRoll,
        audio: {
          ...prev.audio,
          voiceOverUrl: initialClip.audio.voiceOverUrl ?? prev.audio.voiceOverUrl,
        },
      };
    });
  }, [initialClip]);

  const mutateDraft = (updater: (prev: Clip) => Clip) => {
    setDraft((prev) => {
      const next = updater(prev);
      setHistory((h) => [...h.slice(-24), prev]);
      setFuture([]);
      return next;
    });
  };

  const handleUndo = () => {
    if (history.length === 0) return;
    const previous = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    setFuture((f) => [draft, ...f]);
    setDraft(previous);
  };

  const handleRedo = () => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setHistory((h) => [...h, draft]);
    setDraft(next);
  };

  const [previewUseRenderedFallback, setPreviewUseRenderedFallback] = useState(false);

  const clipPreviewUrl = useMemo(() => {
    if (previewUseRenderedFallback && draft.renderedVideoUrl) {
      return draft.renderedVideoUrl;
    }
    if (!project.videoUrl && !project.sourceUrl) {
      return draft.renderedVideoUrl ?? null;
    }
    const s = Number(draft.startTime.toFixed(1));
    const e = Number(draft.endTime.toFixed(1));
    return `/api/clips/${encodeURIComponent(draft.id)}/preview-source?start=${s}&end=${e}`;
  }, [
    previewUseRenderedFallback,
    draft.renderedVideoUrl,
    project.videoUrl,
    project.sourceUrl,
    draft.id,
    draft.startTime,
    draft.endTime,
  ]);

  const editorPosterUrl = draft.coverThumbnailUrl ?? project.thumbnailUrl ?? undefined;

  // Playback timer synced directly to real H.264 <video> relative timecode (0 .. clipDuration)
  useEffect(() => {
    const vid = videoRef.current;
    const splitVid = splitVideoRef.current;
    if (vid) {
      vid.playbackRate = playbackRate;
      vid.volume = Math.max(0, Math.min(1, draft.audio.originalVolume));
    }
    if (splitVid) {
      splitVid.playbackRate = playbackRate;
      splitVid.muted = true;
    }
  }, [playbackRate, draft.audio.originalVolume, draft.reframe.layoutMode]);

  useEffect(() => {
    const vid = videoRef.current;
    const splitVid = splitVideoRef.current;
    if (!isPlaying) {
      vid?.pause();
      splitVid?.pause();
      voAudioRef.current?.pause();
      return;
    }

    const relStart = Math.max(0, currentTime - draft.startTime);
    if (vid && clipPreviewUrl) {
      if (Math.abs(vid.currentTime - relStart) > 0.35) {
        vid.currentTime = relStart;
      }
      void vid.play().catch(() => {});
    }
    if (splitVid && clipPreviewUrl) {
      if (Math.abs(splitVid.currentTime - relStart) > 0.35) {
        splitVid.currentTime = relStart;
      }
      void splitVid.play().catch(() => {});
    }

    const vo = voAudioRef.current;
    if (vo && draft.audio.voiceOverUrl) {
      if (relStart < 10) {
        vo.currentTime = relStart;
        vo.volume = Math.max(0, Math.min(1, draft.audio.voiceOverVolume));
        void vo.play().catch(() => {});
      }
    }

    let rafId = 0;
    let lastTickMs = performance.now();

    const tick = (nowMs: number) => {
      const dtSec = Math.min(0.1, Math.max(0.008, (nowMs - lastTickMs) / 1000));
      lastTickMs = nowMs;
      const activeVid = videoRef.current;
      const activeSplit = splitVideoRef.current;
      const clipSpan = Math.max(1, draft.endTime - draft.startTime);

      if (activeVid && !activeVid.paused && activeVid.readyState >= 2) {
        const rel = activeVid.currentTime;
        if (activeVid.ended || rel >= clipSpan - 0.04) {
          activeVid.currentTime = 0;
          if (activeSplit) activeSplit.currentTime = 0;
          setCurrentTime(draft.startTime);
        } else {
          if (activeSplit && Math.abs(activeSplit.currentTime - rel) > 0.2) {
            activeSplit.currentTime = rel;
          }
          const nextAbs = Number((draft.startTime + rel).toFixed(3));
          setCurrentTime((prev) => (Math.abs(prev - nextAbs) >= 0.015 ? nextAbs : prev));
        }
      } else {
        setCurrentTime((t) => {
          const next = t + dtSec * playbackRate;
          if (next >= draft.endTime) {
            if (activeVid) activeVid.currentTime = 0;
            if (activeSplit) activeSplit.currentTime = 0;
            return draft.startTime;
          }
          return Number(next.toFixed(3));
        });
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    playbackRate,
    draft.startTime,
    draft.endTime,
    draft.audio.voiceOverUrl,
    draft.audio.voiceOverVolume,
    draft.reframe.layoutMode,
    clipPreviewUrl,
  ]);

  const handleSeek = (absTime: number) => {
    const clamped = Math.max(draft.startTime, Math.min(draft.endTime, absTime));
    const rel = Math.max(0, clamped - draft.startTime);
    setCurrentTime(clamped);
    if (videoRef.current) {
      videoRef.current.currentTime = rel;
    }
    if (splitVideoRef.current) {
      splitVideoRef.current.currentTime = rel;
    }
  };

  const captionLanguageMode: CaptionLanguageMode = draft.captionStyle.languageMode ?? 'original';

  const englishPreviewSegments = useMemo<TranscriptSegment[]>(() => {
    const byId = new Map(transcript.map((s) => [s.id, s]));
    if (draft.translatedCaptions && draft.translatedCaptions.length > 0) {
      return draft.translatedCaptions.map((t) => {
        const orig =
          byId.get(t.id) ??
          transcript.find((s) => Math.abs(s.start - t.start) <= 0.35 && Math.abs(s.end - t.end) <= 0.6);
        const mappedWords = mapTranslatedTextToWordTimings(
          t.englishText,
          orig?.words ?? [],
          t.start,
          t.end
        );
        return {
          id: t.id,
          start: mappedWords[0]?.start ?? t.start,
          end: mappedWords[mappedWords.length - 1]?.end ?? t.end,
          speaker: orig?.speaker || 'Speaker',
          text: t.englishText,
          words: mappedWords,
        };
      });
    }
    return transcript.map((seg) => {
      const roman = seg.romanizedText?.trim() || transliterateToEnglishPronunciation(seg.text);
      const mappedWords = mapTranslatedTextToWordTimings(roman, seg.words ?? [], seg.start, seg.end);
      return {
        ...seg,
        text: roman,
        words: mappedWords,
      };
    });
  }, [draft.translatedCaptions, transcript]);

  const activeCaption = useMemo(() => {
    if (!draft.captionStyle.enabled) return null;
    const useEnglishPrimary =
      (captionLanguageMode === 'english' || captionLanguageMode === 'bilingual') &&
      englishPreviewSegments.length > 0;
    const sourceSegments = useEnglishPrimary ? englishPreviewSegments : transcript;
    return getActiveWordAtTime(sourceSegments, currentTime, draft.captionStyle.wordsPerLine);
  }, [
    transcript,
    englishPreviewSegments,
    captionLanguageMode,
    currentTime,
    draft.captionStyle.enabled,
    draft.captionStyle.wordsPerLine,
  ]);

  const activeOriginalSubline = useMemo(() => {
    if (!draft.captionStyle.enabled || captionLanguageMode !== 'bilingual') return null;
    const matchTranslated = draft.translatedCaptions?.find(
      (seg) => currentTime >= seg.start - 0.05 && currentTime <= seg.end + 0.08
    );
    if (matchTranslated) {
      const orig = matchTranslated.originalText.trim();
      const eng = matchTranslated.englishText.trim();
      if (!orig || orig.toLowerCase() === eng.toLowerCase()) return null;
      return orig.length > 68 ? `${orig.slice(0, 65).trimEnd()}...` : orig;
    }
    const matchRaw = transcript.find(
      (seg) => currentTime >= seg.start - 0.05 && currentTime <= seg.end + 0.08
    );
    if (!matchRaw) return null;
    const orig = matchRaw.text.trim();
    const roman = (matchRaw.romanizedText || transliterateToEnglishPronunciation(orig)).trim();
    if (!orig || orig.toLowerCase() === roman.toLowerCase()) return null;
    return orig.length > 68 ? `${orig.slice(0, 65).trimEnd()}...` : orig;
  }, [draft.captionStyle.enabled, captionLanguageMode, draft.translatedCaptions, transcript, currentTime]);

  const relTime = Math.max(0, currentTime - draft.startTime);
  const activeBRoll = useMemo(
    () =>
      draft.bRoll.find(
        (b) => relTime >= b.startOffset && relTime <= b.startOffset + b.duration
      ) ?? null,
    [draft.bRoll, relTime]
  );

  // Live smooth keyframed dynamic zoom matching FFmpeg Stage 4 output!
  const liveZoomScale = useMemo(() => {
    if (draft.editPlan?.dynamicZoomEnabled && draft.editPlan.zoomKeyframes.length > 0) {
      return evaluateZoomAtTime(draft.editPlan.zoomKeyframes, relTime, draft.reframe.zoom);
    }
    return draft.reframe.zoom;
  }, [draft.editPlan, relTime, draft.reframe.zoom]);

  const [copiedPinnedComment, setCopiedPinnedComment] = useState(false);

  const liveShortsFeed = useMemo(
    () =>
      computeShortsFeedAndEngagementScore({
        title: draft.title,
        seoTitle: draft.seoPack?.seoTitle,
        hookLine: draft.hookLine,
        transcriptExcerpt: draft.transcriptExcerpt,
        onScreenText: draft.onScreenText,
        durationSec: Math.max(1, draft.endTime - draft.startTime),
        category: draft.category,
        viralityScore: draft.strengthScore?.total ?? draft.viralityScore,
        hookEnabled: draft.hookConfig?.enabled,
        hookScore: draft.hookConfig?.score,
        zoomKeyframeCount: draft.editPlan?.dynamicZoomEnabled
          ? draft.editPlan.zoomKeyframes.length
          : 0,
        savedSecondsByCutting: draft.editPlan?.intelligentCuttingEnabled
          ? draft.editPlan.savedSecondsByCutting
          : 0,
        endingCta: draft.editPlan?.endingCta,
        pinnedComment: draft.seoPack?.pinnedComment,
        instagramCaption: draft.seoPack?.instagram?.caption,
        instagramHashtags: draft.seoPack?.instagram?.hashtags,
        hashtags: draft.seoPack?.hashtags ?? draft.hashtags,
        seoDescription: draft.seoPack?.seoDescription ?? draft.socialCaption,
      }),
    [draft]
  );

  const emphasisWordSet = useMemo(() => {
    const list = draft.editPlan?.captionDirectives?.emphasisWords ?? [];
    return new Set(list.map((w) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')));
  }, [draft.editPlan]);

  const clipSegments = useMemo(
    () => sliceTranscriptForRange(transcript, draft.startTime, draft.endTime),
    [transcript, draft.startTime, draft.endTime]
  );

  // CSS live color grading filter matching FFmpeg export presets
  const cssFilter = useMemo(() => {
    const brightness = 1 + draft.color.exposure / 100;
    const contrast = 1 + draft.color.contrast / 100;
    const saturate = 1 + draft.color.saturation / 100;
    let presetExtra = '';
    if (draft.color.preset === 'cinema-teal') presetExtra = 'hue-rotate(-6deg) contrast(1.06)';
    if (draft.color.preset === 'crisp-broadcast') presetExtra = 'contrast(1.08) saturate(1.1)';
    if (draft.color.preset === 'warm-film') presetExtra = 'sepia(0.16) saturate(1.08)';
    if (draft.color.preset === 'noir-contrast') presetExtra = 'grayscale(0.92) contrast(1.22)';
    return `brightness(${brightness.toFixed(2)}) contrast(${contrast.toFixed(2)}) saturate(${saturate.toFixed(2)}) ${presetExtra}`;
  }, [draft.color]);

  const renderJob = activeJobs.find(
    (j) =>
      j.clipId === draft.id &&
      (j.type === 'render_reel' || j.type === 'auto_edit_clip') &&
      (j.status === 'running' || j.status === 'queued')
  );
  const autoEditJob = activeJobs.find(
    (j) =>
      j.clipId === draft.id &&
      j.type === 'auto_edit_clip' &&
      (j.status === 'running' || j.status === 'queued')
  );
  const voJob = activeJobs.find(
    (j) =>
      j.clipId === draft.id &&
      j.type === 'generate_voiceover' &&
      (j.status === 'running' || j.status === 'queued')
  );

  const handleSave = async () => {
    setSaving(true);
    setEditorMessage(null);
    try {
      const updated = await api.updateClip(draft.id, draft);
      onClipSaved(updated);
      const updatedProj = await api.updateTranscript(project.id, transcript);
      onTranscriptSaved(updatedProj);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to save changes.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleExportMp4 = async () => {
    setEditorMessage(null);
    try {
      const saved = await api.updateClip(draft.id, draft);
      onClipSaved(saved);
      await api.updateTranscript(project.id, transcript);
      await api.renderClip(draft.id);
      setEditorMessage({
        kind: 'info',
        text: 'FFmpeg MP4 render queued on high-priority worker.',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to queue MP4 export.',
      });
    }
  };

  const handleRazorSplit = async () => {
    setEditorMessage(null);
    try {
      await api.updateClip(draft.id, draft);
      const res = await api.splitClip(draft.id, currentTime);
      onSplitCompleted(res.left, res.right);
      setDraft(res.left);
      setEditorMessage({
        kind: 'info',
        text: `Split into "${res.left.title}" and "${res.right.title}".`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Move playhead at least 3s from edges to split.',
      });
    }
  };

  const handleAiCopyEnhance = async (mode: 'hook' | 'social' | 'voiceover') => {
    setAiBusy(mode);
    setEditorMessage(null);
    try {
      const res = await api.enhanceClipCopy(draft.id, mode);
      mutateDraft((prev) => ({
        ...prev,
        title: res.title || prev.title,
        hookLine: res.hookLine || prev.hookLine,
        socialCaption: res.socialCaption || prev.socialCaption,
        hashtags: res.hashtags && res.hashtags.length > 0 ? res.hashtags : prev.hashtags,
        audio: res.voiceOverScript
          ? { ...prev.audio, voiceOverText: res.voiceOverScript }
          : prev.audio,
      }));
      setEditorMessage({ kind: 'info', text: `Gemini enhanced ${mode} copy.` });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'AI enhancement failed.',
      });
    } finally {
      setAiBusy(null);
    }
  };

  const handleGenerateVoiceOver = async () => {
    setEditorMessage(null);
    if (project.campaignBrief?.forbidAiVoiceover || project.campaignBrief?.originalAudioOnly) {
      setEditorMessage({
        kind: 'error',
        text: 'Campaign rules forbid AI voiceovers — original video audio only.',
      });
      return;
    }
    const script = (draft.audio.voiceOverText || draft.hookLine).trim();
    if (!script) {
      setEditorMessage({ kind: 'error', text: 'Enter a voice-over script first.' });
      return;
    }
    try {
      await api.updateClip(draft.id, draft);
      await api.generateVoiceOver(draft.id, script, draft.audio.voiceOverVoice || 'Kore');
      setEditorMessage({
        kind: 'info',
        text: 'Gemini TTS voice-over queued. Track A1 will attach automatically.',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Voice-over request failed.',
      });
    }
  };

  const handleEditorLogoUpload = async (file: File | undefined) => {
    if (!file) return;
    setLogoUploading(true);
    setEditorMessage(null);
    try {
      const res = await api.uploadLogoAsset(file);
      mutateDraft((p) => ({
        ...p,
        brand: {
          ...p.brand,
          watermarkLogoUrl: res.logoUrl,
          watermarkPosition:
            p.brand.watermarkPosition === 'none' ? 'bottom-right' : p.brand.watermarkPosition,
          watermarkScale: p.brand.watermarkScale ?? 0.18,
          watermarkOpacity: p.brand.watermarkOpacity ?? 0.94,
        },
      }));
      setEditorMessage({
        kind: 'info',
        text: `Logo watermark attached (${res.filename || file.name}). Click Export MP4 to burn it in.`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Logo upload failed.',
      });
    } finally {
      setLogoUploading(false);
    }
  };

  const handleEditorLogoUrlAttach = async () => {
    const trimmed = logoUrlDraft.trim();
    if (!trimmed) return;
    setLogoUploading(true);
    setEditorMessage(null);
    try {
      const res = await api.importLogoFromUrl(trimmed);
      mutateDraft((p) => ({
        ...p,
        brand: {
          ...p.brand,
          watermarkLogoUrl: res.logoUrl,
          watermarkPosition:
            p.brand.watermarkPosition === 'none' ? 'bottom-right' : p.brand.watermarkPosition,
          watermarkScale: p.brand.watermarkScale ?? 0.18,
          watermarkOpacity: p.brand.watermarkOpacity ?? 0.94,
        },
      }));
      setLogoUrlDraft('');
      setEditorMessage({
        kind: 'info',
        text: 'Logo watermark fetched from URL. Click Export MP4 to burn it into the reel.',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to fetch logo URL.',
      });
    } finally {
      setLogoUploading(false);
    }
  };

  const handleEditorVerifyCompliance = async () => {
    setVerifyingCompliance(true);
    setEditorMessage(null);
    try {
      await api.updateClip(draft.id, draft);
      const res = await api.verifyClipCompliance(draft.id, true);
      setDraft(res.clip);
      onClipSaved(res.clip);
      setEditorMessage({
        kind: res.campaignCompliance.passed ? 'info' : 'error',
        text: res.campaignCompliance.passed
          ? `All campaign rules verified (${res.campaignCompliance.score}%).`
          : `Compliance check (${res.campaignCompliance.score}%) found items to review.`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Compliance check failed.',
      });
    } finally {
      setVerifyingCompliance(false);
    }
  };

  const handleAddBRoll = (asset: BRollLibraryAsset) => {
    const newId = `br-${Date.now()}`;
    const maxOffset = Math.max(0, draft.endTime - draft.startTime - 3);
    const startOffset = Number(Math.min(maxOffset, relTime).toFixed(1));
    mutateDraft((prev) => ({
      ...prev,
      bRoll: [
        ...prev.bRoll,
        {
          id: newId,
          label: asset.label,
          assetUrl: asset.assetUrl,
          startOffset,
          duration: 3.5,
          mode: 'full',
          opacity: 1,
        },
      ],
    }));
    setSelectedBRollId(newId);
  };

  const handleEditSegmentText = (segId: string, nextText: string) => {
    setTranscript((prev) =>
      prev.map((seg) =>
        seg.id === segId
          ? {
              ...seg,
              text: nextText,
              words: buildWordTimings(nextText, seg.start, seg.end),
            }
          : seg
      )
    );
  };

  const applyBrandTemplate = (tpl: BrandTemplate) => {
    mutateDraft((prev) => ({
      ...prev,
      reframe: { ...prev.reframe, aspectRatio: tpl.aspectRatio },
      captionStyle: {
        ...prev.captionStyle,
        preset: tpl.captionPreset,
        highlightColor: tpl.highlightColor,
        textColor: tpl.textColor,
        uppercase: tpl.uppercase,
      },
      brand: {
        brandTemplateId: tpl.id,
        watermarkText: tpl.watermarkText,
        watermarkPosition: tpl.watermarkPosition,
        introTitleCard: tpl.introTitleCard,
      },
    }));
    setEditorMessage({ kind: 'info', text: `Applied brand kit "${tpl.name}".` });
  };

  const ensureEditPlanPatch = (
    updater: (plan: EditDecisionList) => EditDecisionList
  ) => {
    mutateDraft((prev) => {
      const basePlan: EditDecisionList = prev.editPlan ?? {
        version: 1,
        generatedBy: 'local-editorial-engine',
        generatedAt: new Date().toISOString(),
        directorSummary: 'Custom editorial configuration',
        narrativeArc: 'Hook → Context → Payoff',
        endingCta: 'Follow for more breakdowns.',
        intelligentCuttingEnabled: false,
        cutSegments: [{ start: 0, end: Math.max(1, prev.endTime - prev.startTime), keep: true, reason: 'keep' }],
        savedSecondsByCutting: 0,
        preservedDramaticPauses: 0,
        dynamicZoomEnabled: true,
        zoomKeyframes: [],
        captionDirectives: {
          emphasisWords: [],
          safePositionY: prev.captionStyle.positionY,
          maxWordsPerLine: prev.captionStyle.wordsPerLine,
        },
        bRollCues: [],
        audioDesign: {
          musicMood: 'none',
          musicVolume: 0.14,
          duckMusicUnderSpeech: true,
          humRemoval: true,
          denoise: true,
          sfxEnabled: false,
          sfxCues: [],
        },
      };
      return {
        ...prev,
        editPlan: updater(basePlan),
      };
    });
  };

  const handleRunAiDirector = async () => {
    setEditorMessage(null);
    try {
      const saved = await api.updateClip(draft.id, draft);
      onClipSaved(saved);
      await onAutoEditClip(draft.id);
      setEditorMessage({
        kind: 'info',
        text: '5-Stage AI Senior Editor queued: Multimodal Analysis → EDL → Render → QC.',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to start AI Auto-Edit.',
      });
    }
  };

  const handleUploadCustomBRoll = async (e: React.FormEvent) => {
    e.preventDefault();
    const file = bRollFileRef.current?.files?.[0];
    if (!file) {
      setEditorMessage({ kind: 'error', text: 'Select a JPG, PNG, or WebP graphic first.' });
      return;
    }
    setUploadingBRoll(true);
    setEditorMessage(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('label', bRollLabel.trim() || file.name.replace(/\.[^.]+$/, ''));
      fd.append('tags', bRollTags.trim());
      fd.append('license', bRollLicense.trim() || 'User Uploaded Media (Owned)');
      await onUploadBRoll(fd);
      setBRollLabel('');
      setBRollTags('');
      if (bRollFileRef.current) bRollFileRef.current.value = '';
      setEditorMessage({
        kind: 'info',
        text: 'Custom B-roll uploaded to library & indexed for Contextual B-Roll Intelligence.',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'B-roll upload failed.',
      });
    } finally {
      setUploadingBRoll(false);
    }
  };

  const handleChangeCaptionLanguage = async (
    nextMode: CaptionLanguageMode,
    forceRefresh = false
  ) => {
    mutateDraft((p) => ({
      ...p,
      captionStyle: { ...p.captionStyle, languageMode: nextMode },
    }));

    if (
      nextMode === 'original' ||
      (!forceRefresh && draft.translatedCaptions && draft.translatedCaptions.length > 0)
    ) {
      return;
    }

    setTranslatingCaptions(true);
    setEditorMessage(null);
    try {
      const res = await api.translateClipCaptions(draft.id, {
        languageMode: nextMode,
        force: forceRefresh,
      });
      setDraft((prev) => ({
        ...prev,
        translatedCaptions: res.translatedCaptions,
        captionStyle: { ...prev.captionStyle, languageMode: nextMode },
      }));
      onClipSaved(res.clip);
      setEditorMessage({
        kind: 'info',
        text:
          nextMode === 'bilingual'
            ? `Translated ${res.translatedCaptions.length} cues for English + ${project.language || 'Original'} bilingual subtitles.`
            : `Translated ${res.translatedCaptions.length} cues to punchy English subtitles.`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Subtitle translation failed.',
      });
    } finally {
      setTranslatingCaptions(false);
    }
  };

  const handleGenerateCover = async () => {
    setGeneratingCover(true);
    setEditorMessage(null);
    try {
      const res = await api.generateClipCover(draft.id, {
        model: selectedCoverModel,
        headline: coverHeadline.trim() || undefined,
        prompt: coverPrompt.trim() || undefined,
      });
      setDraft((prev) => ({
        ...prev,
        coverThumbnailUrl: res.coverUrl,
        coverThumbnailMeta: res.meta,
        renderedVideoUrl: res.clip.renderedVideoUrl ?? res.renderedVideoUrl ?? prev.renderedVideoUrl,
        lastRenderedAt: res.clip.lastRenderedAt ?? prev.lastRenderedAt,
      }));
      setCoverHeadline(res.meta.headline);
      setCoverPrompt(res.meta.prompt);
      onClipSaved(res.clip);
      setEditorMessage({
        kind: 'info',
        text:
          res.clip.renderedVideoUrl
            ? `New AI cover generated (${res.meta.model}) & baked into reel Frame 0 (0.00–0.10s).`
            : `AI cover generated with ${res.meta.model}.`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Cover thumbnail generation failed.',
      });
    } finally {
      setGeneratingCover(false);
    }
  };

  const handleRunAiAutofocus = async () => {
    setRunningAutofocus(true);
    setEditorMessage(null);
    try {
      const res = await api.autofocusClip(draft.id);
      setDraft((prev) => ({
        ...prev,
        reframe: res.clip.reframe,
      }));
      onClipSaved(res.clip);
      setEditorMessage({
        kind: 'info',
        text: `AI Autofocus updated: ${res.analysis.summary} (${res.analysis.recommendedLayout}).`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'AI Vision autofocus failed.',
      });
    } finally {
      setRunningAutofocus(false);
    }
  };

  const handleDetectScenes = async (overrideSensitivity?: SceneDetectionSensitivity) => {
    const sens = overrideSensitivity ?? sceneSensitivity;
    setDetectingScenes(true);
    setEditorMessage(null);
    try {
      const res = await api.detectClipScenes(draft.id, { sensitivity: sens });
      setDraft((prev) => ({
        ...prev,
        sceneDetection: res.sceneDetection,
      }));
      onClipSaved(res.clip);
      setActiveCutPointId(res.sceneDetection.cutPoints[0]?.id ?? null);
      setEditorMessage({
        kind: 'info',
        text: res.sceneDetection.summary,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'AI scene detection failed.',
      });
    } finally {
      setDetectingScenes(false);
    }
  };

  const handleSplitAtCutPoint = async (cut: SceneCutPoint) => {
    if (cut.absTime - draft.startTime < 3 || draft.endTime - cut.absTime < 3) {
      setEditorMessage({
        kind: 'error',
        text: 'Cut point must be at least 3s from clip start and end to split into two clips. Use Set In/Out instead.',
      });
      return;
    }
    setSplittingCutId(cut.id);
    setEditorMessage(null);
    try {
      const res = await api.splitClip(draft.id, cut.absTime);
      setEditorMessage({
        kind: 'info',
        text: `Split clip at ${formatTimecode(cut.relTime, true)} (${cut.label}).`,
      });
      onSplitCompleted(res.left, res.right);
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Split at cut point failed.',
      });
    } finally {
      setSplittingCutId(null);
    }
  };

  const handleTrimToCutPoint = (cut: SceneCutPoint, edge: 'in' | 'out') => {
    if (edge === 'in') {
      if (draft.endTime - cut.absTime < 2.5) {
        setEditorMessage({
          kind: 'error',
          text: 'Clip must remain at least 2.5 seconds long after trimming.',
        });
        return;
      }
      mutateDraft((p) => ({
        ...p,
        startTime: Number(cut.absTime.toFixed(2)),
        duration: Number((p.endTime - cut.absTime).toFixed(2)),
      }));
      handleSeek(cut.absTime);
      setEditorMessage({
        kind: 'info',
        text: `Trimmed clip In-point to ${formatTimecode(cut.relTime, true)} (${cut.label}).`,
      });
    } else {
      if (cut.absTime - draft.startTime < 2.5) {
        setEditorMessage({
          kind: 'error',
          text: 'Clip must remain at least 2.5 seconds long after trimming.',
        });
        return;
      }
      mutateDraft((p) => ({
        ...p,
        endTime: Number(cut.absTime.toFixed(2)),
        duration: Number((cut.absTime - p.startTime).toFixed(2)),
      }));
      handleSeek(Math.max(draft.startTime, cut.absTime - 0.4));
      setEditorMessage({
        kind: 'info',
        text: `Trimmed clip Out-point to ${formatTimecode(cut.relTime, true)} (${cut.label}).`,
      });
    }
  };

  const handleSyncCutsToZoomEdl = () => {
    const cuts = draft.sceneDetection?.cutPoints ?? [];
    if (cuts.length === 0) return;
    const syncedKeyframes = buildZoomKeyframesFromSceneCuts(
      cuts,
      Math.max(1, draft.endTime - draft.startTime),
      draft.reframe.focalX,
      draft.reframe.focalY
    );
    ensureEditPlanPatch((plan) => ({
      ...plan,
      dynamicZoomEnabled: true,
      zoomKeyframes: syncedKeyframes,
    }));
    setEditorMessage({
      kind: 'info',
      text: `Synced ${cuts.length} AI scene cut${cuts.length === 1 ? '' : 's'} into ${syncedKeyframes.length} dynamic camera zoom keyframes.`,
    });
  };

  const previewAspectClass =
    draft.reframe.aspectRatio === '9:16'
      ? 'aspect-[9/16] h-[380px] xl:h-[420px]'
      : draft.reframe.aspectRatio === '1:1'
        ? 'aspect-square h-[360px] xl:h-[400px]'
        : 'aspect-video w-full max-w-[620px]';

  const handleDesignSmartHook = async (preferredArch?: HookArchetype) => {
    setDesigningHook(true);
    setEditorMessage(null);
    try {
      const res = await api.designClipHook(draft.id, { archetype: preferredArch });
      mutateDraft((p) => ({
        ...p,
        hookConfig: res.hookConfig,
        brand: { ...p.brand, introTitleCard: res.hookConfig.enabled },
      }));
      setEditorMessage({
        kind: 'info',
        text: `Smart hook designed (${res.hookConfig.score ?? 85}/100): "${res.hookConfig.headline}"`,
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Smart hook design failed.',
      });
    } finally {
      setDesigningHook(false);
    }
  };

  const handleRunWebResearch = async (overrideQuery?: string, overrideFocus?: EditorWebResearchFocus) => {
    const q = (overrideQuery ?? researchQuery).trim();
    const f = overrideFocus ?? researchFocus;
    if (!q) {
      setEditorMessage({ kind: 'error', text: 'Enter a topic or question to research on the web.' });
      return;
    }
    setRunningResearch(true);
    setEditorMessage(null);
    try {
      const urls = researchRefUrl.trim() ? [researchRefUrl.trim()] : [];
      const res = await api.editorWebResearch(draft.id, { query: q, focus: f, referenceUrls: urls });
      setResearchResults((prev) => [res.result, ...prev].slice(0, 8));
      onClipSaved(res.clip);
      setEditorMessage({
        kind: 'info',
        text:
          res.result.engine === 'gemini-web-search'
            ? `Web research complete (${res.result.sources.length} source(s) cited).`
            : 'Research summary ready.',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Web research failed.',
      });
    } finally {
      setRunningResearch(false);
    }
  };

  const handleRunSeoFromEditor = async () => {
    setRunningSeoResearch(true);
    setEditorMessage(null);
    try {
      const res = await api.researchClipSeo(draft.id);
      mutateDraft((p) => ({ ...p, seoPack: res.seoPack, hashtags: res.seoPack?.hashtags ?? p.hashtags }));
      onClipSaved(res.clip);
      setEditorMessage({
        kind: 'info',
        text: 'Dual-platform YouTube Shorts & Instagram Reels SEO updated via live web research!',
      });
    } catch (err) {
      setEditorMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'AI Web SEO failed.',
      });
    } finally {
      setRunningSeoResearch(false);
    }
  };

  const inspectorTabs: Array<{ id: InspectorTab; label: string; icon: typeof Captions }> = [
    { id: 'director', label: 'Director', icon: Wand2 },
    { id: 'captions', label: 'Captions', icon: Captions },
    { id: 'reframe', label: 'Reframe', icon: Crop },
    { id: 'broll', label: 'B-Roll', icon: Clapperboard },
    { id: 'audio', label: 'Audio', icon: AudioLines },
    { id: 'color', label: 'Color', icon: Palette },
    { id: 'brand', label: 'Cover', icon: ImageIcon },
    { id: 'research', label: 'Web', icon: Globe },
  ];

  return (
    <div className="flex min-h-[calc(100vh-4rem)] lg:h-[calc(100vh-4rem)] flex-col bg-[#09090B]">
      {/* Pro Editor Top Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#101014] px-5 py-2.5">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Clips
          </button>

          <label htmlFor="editor-clip-title" className="sr-only">
            Clip title
          </label>
          <input
            id="editor-clip-title"
            type="text"
            value={draft.title}
            onChange={(e) => mutateDraft((p) => ({ ...p, title: e.target.value }))}
            className="w-64 truncate rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-semibold text-white hover:border-white/[0.1] focus:border-indigo-500 focus:bg-[#09090B] focus:outline-none sm:w-80"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Quick Aspect Switcher */}
          <div className="inline-flex rounded-lg border border-white/[0.08] bg-[#09090B] p-0.5">
            {(['9:16', '1:1', '16:9'] as AspectRatioMode[]).map((ar) => (
              <button
                key={ar}
                type="button"
                onClick={() =>
                  mutateDraft((p) => ({ ...p, reframe: { ...p.reframe, aspectRatio: ar } }))
                }
                className={`rounded-md px-2.5 py-1 font-mono text-xs transition-colors ${
                  draft.reframe.aspectRatio === ar
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {ar}
              </button>
            ))}
          </div>

          <button
            type="button"
            aria-label="Undo edit"
            disabled={history.length === 0}
            onClick={handleUndo}
            className="rounded-lg border border-white/[0.08] p-2 text-zinc-300 hover:bg-white/[0.06] disabled:opacity-30"
          >
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Redo edit"
            disabled={future.length === 0}
            onClick={handleRedo}
            className="rounded-lg border border-white/[0.08] p-2 text-zinc-300 hover:bg-white/[0.06] disabled:opacity-30"
          >
            <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setShowSafeZones((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
              showSafeZones
                ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-200'
                : 'border-white/[0.08] text-zinc-300 hover:bg-white/[0.06]'
            }`}
          >
            <Shield className="h-3.5 w-3.5" aria-hidden="true" />
            Safe Zones
          </button>

          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-white whitespace-nowrap hover:bg-white/[0.06]"
          >
            {savedNotice ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                Saved
              </>
            ) : (
              <>
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                {saving ? 'Saving...' : 'Save'}
              </>
            )}
          </button>

          {draft.renderedVideoUrl && !renderJob && (
            <button
              type="button"
              onClick={() => {
                setEditorMessage({ kind: 'info', text: 'Downloading high-quality MP4 reel...' });
                void downloadMediaFile(
                  draft.renderedVideoUrl!,
                  buildSafeDownloadFilename(draft.title, 'mp4')
                )
                  .then(() => setEditorMessage({ kind: 'info', text: 'MP4 reel saved to your Downloads.' }))
                  .catch((err) =>
                    setEditorMessage({
                      kind: 'error',
                      text: err instanceof Error ? err.message : 'Download failed.',
                    })
                  );
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Download MP4
            </button>
          )}

          <button
            type="button"
            onClick={handleExportMp4}
            disabled={Boolean(renderJob)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-1.5 text-xs font-semibold text-[#09090B] whitespace-nowrap hover:bg-zinc-200 disabled:opacity-60"
          >
            <Film className="h-3.5 w-3.5" aria-hidden="true" />
            {renderJob ? `Rendering ${renderJob.progress}%` : 'Export MP4'}
          </button>
        </div>
      </div>

      {editorMessage && (
        <div
          role={editorMessage.kind === 'error' ? 'alert' : 'status'}
          className={`border-b px-5 py-2 text-xs ${
            editorMessage.kind === 'error'
              ? 'border-red-500/30 bg-red-500/10 text-red-200'
              : 'border-indigo-500/30 bg-indigo-500/10 text-indigo-200'
          }`}
        >
          {editorMessage.text}
        </div>
      )}

      {/* Main Split Workspace: Center Preview Stage + Right Pro Inspector */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-12">
        {/* Preview Monitor */}
        <div className="flex flex-col items-center justify-center bg-[#09090B] p-4 lg:col-span-7 xl:col-span-8">
          <div
            data-testid="reel-preview-stage"
            className={`relative overflow-hidden rounded-xl border border-white/[0.12] bg-black shadow-2xl ${previewAspectClass}`}
          >
            {/* Video Layer (Real Moving H.264 Video in Facecam+Game, Split-Screen, Fit-Blur, or Auto-Track) */}
            {draft.reframe.layoutMode === 'facecam-gameplay' &&
            draft.reframe.aspectRatio === '9:16' &&
            clipPreviewUrl ? (
              <div className="flex h-full w-full flex-col">
                <div className="relative h-[40%] w-full overflow-hidden border-b border-black">
                  <video
                    ref={videoRef}
                    src={clipPreviewUrl}
                    playsInline
                    preload="auto"
                    onLoadedMetadata={(e) => {
                      const tracks = e.currentTarget.textTracks;
                      for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                      e.currentTarget.currentTime = Math.max(0.05, currentTime - draft.startTime);
                    }}
                    className="h-full w-full object-cover"
                    style={{
                      objectPosition: `${Math.round(((draft.reframe.facecamBox?.x ?? 0.72) + (draft.reframe.facecamBox?.w ?? 0.26) / 2) * 100)}% ${Math.round(((draft.reframe.facecamBox?.y ?? 0.65) + (draft.reframe.facecamBox?.h ?? 0.32) / 2) * 100)}%`,
                      transform: 'scale(1.65)',
                      filter: cssFilter,
                    }}
                  />
                </div>
                <div className="relative h-[60%] w-full overflow-hidden">
                  <video
                    ref={splitVideoRef}
                    src={clipPreviewUrl}
                    muted
                    playsInline
                    preload="auto"
                    onLoadedMetadata={(e) => {
                      const tracks = e.currentTarget.textTracks;
                      for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                      e.currentTarget.currentTime = Math.max(0.05, currentTime - draft.startTime);
                    }}
                    className="h-full w-full object-cover"
                    style={{
                      objectPosition: '50% 50%',
                      filter: cssFilter,
                    }}
                  />
                </div>
              </div>
            ) : draft.reframe.layoutMode === 'split-screen' &&
            draft.reframe.aspectRatio === '9:16' &&
            clipPreviewUrl ? (
              <div className="grid h-full w-full grid-rows-2">
                <div className="relative overflow-hidden border-b border-black">
                  <video
                    ref={videoRef}
                    src={clipPreviewUrl}
                    playsInline
                    preload="auto"
                    onLoadedMetadata={(e) => {
                      const tracks = e.currentTarget.textTracks;
                      for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                      e.currentTarget.currentTime = Math.max(0.05, currentTime - draft.startTime);
                    }}
                    className="h-full w-full object-cover"
                    style={{
                      objectPosition: `${draft.reframe.focalX}% ${draft.reframe.focalY}%`,
                      transform: `scale(${draft.reframe.zoom})`,
                      filter: cssFilter,
                    }}
                  />
                </div>
                <div className="relative overflow-hidden">
                  <video
                    ref={splitVideoRef}
                    src={clipPreviewUrl}
                    muted
                    playsInline
                    preload="auto"
                    onLoadedMetadata={(e) => {
                      const tracks = e.currentTarget.textTracks;
                      for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                      e.currentTarget.currentTime = Math.max(0.05, currentTime - draft.startTime);
                    }}
                    className="h-full w-full object-cover"
                    style={{
                      objectPosition: `${draft.reframe.splitBottomFocalX}% ${draft.reframe.focalY}%`,
                      transform: `scale(${draft.reframe.zoom})`,
                      filter: cssFilter,
                    }}
                  />
                </div>
              </div>
            ) : clipPreviewUrl ? (
              <video
                ref={videoRef}
                src={clipPreviewUrl}
                poster={editorPosterUrl}
                playsInline
                preload="auto"
                onError={() => {
                  if (!previewUseRenderedFallback && draft.renderedVideoUrl) {
                    setPreviewUseRenderedFallback(true);
                  }
                }}
                onLoadedMetadata={(e) => {
                  const tracks = e.currentTarget.textTracks;
                  for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                  e.currentTarget.currentTime = Math.max(0.05, currentTime - draft.startTime);
                }}
                className={`h-full w-full ${
                  draft.reframe.layoutMode === 'fit-blur' ? 'object-contain bg-zinc-950' : 'object-cover'
                }`}
                style={{
                  objectPosition: `${draft.reframe.focalX}% ${draft.reframe.focalY}%`,
                  transform: `scale(${liveZoomScale})`,
                  transition: 'transform 120ms ease-out',
                  filter: cssFilter,
                }}
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center p-6 text-center text-xs text-zinc-400">
                Source video stream is loading...
              </div>
            )}

            {/* Hidden Voice-Over Audio Sync Element */}
            {draft.audio.voiceOverUrl && (
              <audio ref={voAudioRef} src={draft.audio.voiceOverUrl} preload="auto" />
            )}

            {/* Track V2: Active B-Roll Cutaway Overlay */}
            {activeBRoll && (
              <div
                className={
                  activeBRoll.mode === 'full'
                    ? 'pointer-events-none absolute inset-0 z-10'
                    : activeBRoll.mode === 'top-split'
                      ? 'pointer-events-none absolute inset-x-0 top-0 z-10 h-1/2 border-b border-black'
                      : 'pointer-events-none absolute right-3 top-10 z-10 h-36 w-24 overflow-hidden rounded-lg border border-white/25 shadow-xl'
                }
                style={{ opacity: activeBRoll.opacity }}
              >
                <img
                  src={activeBRoll.assetUrl}
                  alt={activeBRoll.label}
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                />
              </div>
            )}

            {/* Smart Hook Overlay / Intro Title Card (mirrors ASS HookHeadline placement & policy) */}
            {draft.editingPolicy?.allowHookBanner !== false &&
              !draft.onScreenText &&
              (draft.hookConfig
                ? draft.hookConfig.enabled &&
                  draft.hookConfig.archetype !== 'none' &&
                  relTime < draft.hookConfig.durationSec
                : draft.brand.introTitleCard && relTime < 2) && (
                <div
                  className={`pointer-events-none absolute inset-x-4 z-20 flex flex-col items-center gap-1 ${
                    draft.hookConfig?.position === 'seam' ? 'top-[42%]' : 'top-[9%]'
                  }`}
                >
                  {draft.hookConfig?.eyebrow && (
                    <span className="rounded bg-black/80 px-2 py-0.5 text-[9px] font-bold uppercase tracking-widest text-zinc-200">
                      {draft.hookConfig.eyebrow}
                    </span>
                  )}
                  <span
                    className="rounded-md px-3 py-1.5 text-center text-[11px] font-extrabold uppercase tracking-wide text-[#09090B] shadow-lg"
                    style={{
                      backgroundColor:
                        draft.hookConfig?.accentColor || draft.captionStyle.highlightColor || '#FACC15',
                    }}
                  >
                    {draft.hookConfig?.headline || draft.title}
                  </span>
                </div>
              )}

            {/* Live Campaign On-Screen Context Text (box-free bold two-tone floating stroked typography matching FFmpeg render 1:1) */}
            {draft.onScreenText &&
              draft.onScreenText.trim().length > 0 &&
              (() => {
                const ostStyle = draft.onScreenTextStyle ?? {
                  preset: 'editorial-cyan' as OnScreenTextPreset,
                  fontSize: 1,
                  positionY: 10.5,
                };
                const preset = ostStyle.preset ?? 'editorial-cyan';
                const fontScale = Math.max(0.75, Math.min(1.35, ostStyle.fontSize ?? 1));
                const posY = Math.max(5, Math.min(26, ostStyle.positionY ?? 10.5));
                const theme =
                  preset === 'neon-amber'
                    ? { bar: '#FBBF24', primary: '#FFFBEB', accent: '#FBBF24', uppercase: false }
                    : preset === 'crimson-impact'
                      ? { bar: '#FB7185', primary: '#FFFFFF', accent: '#FB7185', uppercase: true }
                      : preset === 'clean-cinema'
                        ? { bar: '#E5C07B', primary: '#F4F4F5', accent: '#E5C07B', uppercase: false }
                        : { bar: '#38BDF8', primary: '#FFFFFF', accent: '#38BDF8', uppercase: false };
                return (
                  <div
                    data-testid="live-onscreen-text-overlay"
                    className="pointer-events-none absolute inset-x-3 z-20 flex flex-col items-center text-center"
                    style={{ top: `${posY}%` }}
                  >
                    <span
                      className="mb-1.5 block h-[3px] w-11 rounded-full shadow-[0_2px_8px_rgba(0,0,0,0.85)]"
                      style={{ backgroundColor: theme.bar }}
                    />
                    <p
                      className={`max-w-[90%] font-black leading-[1.18] tracking-tight ${
                        theme.uppercase ? 'uppercase' : ''
                      }`}
                      style={{
                        fontSize: `${Math.round(12 * fontScale * 10) / 10}px`,
                        textShadow:
                          '-1.5px -1.5px 0 #09090B, 1.5px -1.5px 0 #09090B, -1.5px 1.5px 0 #09090B, 1.5px 1.5px 0 #09090B, 0 3px 10px rgba(0,0,0,0.92)',
                      }}
                    >
                      {draft.onScreenText
                        .trim()
                        .split(/\s+/)
                        .map((word, idx) => {
                          const lettersOnly = word.replace(/[^A-Za-z0-9]/g, '');
                          const isAccent =
                            (lettersOnly.length >= 3 &&
                              lettersOnly === lettersOnly.toUpperCase() &&
                              /[A-Z]/.test(lettersOnly)) ||
                            /^\d{2,4}[A-Za-z%]*$/.test(lettersOnly) ||
                            /^(brutal|insane|aura|demolish|killer|badass|incredible|amazing|legendary|wild|unreal|shocking|secret|osaka|yakuza|mafia|showman)$/i.test(
                              lettersOnly
                            );
                          return (
                            <span
                              key={`${word}-${idx}`}
                              style={{ color: isAccent ? theme.accent : theme.primary }}
                            >
                              {idx > 0 ? ' ' : ''}
                              {word}
                            </span>
                          );
                        })}
                    </p>
                  </div>
                );
              })()}

            {/* Live Brand Watermark (Logo PNG OR Text — sleek YouTube-sized safe zone) */}
            {(() => {
              const activeLogoUrl = draft.brand.watermarkLogoUrl || project.watermarkLogoUrl;
              const pos = draft.brand.watermarkPosition || 'bottom-right';
              if (pos === 'none') return null;
              const posClasses =
                pos === 'top-left'
                  ? 'left-3 top-4'
                  : pos === 'top-right'
                    ? 'right-3 top-4'
                    : pos === 'bottom-left'
                      ? 'bottom-10 left-3'
                      : pos === 'bottom-right'
                        ? 'bottom-10 right-3'
                        : 'bottom-10 left-1/2 -translate-x-1/2';

              if (activeLogoUrl) {
                const rawScale = draft.brand.watermarkScale ?? 0.18;
                const scalePct = Math.max(
                  10,
                  Math.min(36, Math.round(rawScale <= 1 ? rawScale * 100 : rawScale))
                );
                const opacity = Math.max(0.25, Math.min(1, draft.brand.watermarkOpacity ?? 0.92));
                return (
                  <img
                    data-testid="live-logo-watermark"
                    src={activeLogoUrl}
                    alt="Reel logo watermark preview"
                    className={`pointer-events-none absolute z-20 max-h-[10%] object-contain drop-shadow-[0_2px_6px_rgba(0,0,0,0.9)] ${posClasses}`}
                    style={{ width: `${scalePct}%`, opacity }}
                  />
                );
              }

              if (draft.brand.watermarkText) {
                return (
                  <span
                    className={`pointer-events-none absolute z-20 text-[11px] font-semibold tracking-wider text-white/75 drop-shadow ${posClasses}`}
                  >
                    {draft.brand.watermarkText}
                  </span>
                );
              }
              return null;
            })()}

            {/* Live Word-by-Word Stylish & Bilingual Kinetic Caption Layer */}
            {activeCaption && (
              <div
                data-testid="live-caption-overlay"
                className="pointer-events-none absolute inset-x-3 z-20 flex flex-col items-center gap-1"
                style={{ top: `${draft.captionStyle.positionY}%`, transform: 'translateY(-50%)' }}
              >
                <div
                  className={`flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center leading-tight ${
                    draft.captionStyle.preset === 'broadcast'
                      ? 'rounded-md border-l-2 border-indigo-400 bg-black/85 px-3 py-1.5'
                      : draft.captionStyle.preset === 'editorial-box'
                        ? 'rounded-xl border border-white/15 bg-black/75 px-3.5 py-2 backdrop-blur-sm shadow-lg'
                        : draft.captionStyle.preset === 'minimal'
                          ? 'rounded-md bg-black/50 px-2.5 py-1'
                          : ''
                  }`}
                >
                  {activeCaption.words.map((w, idx) => {
                    const isActiveWord = idx === activeCaption.activeWordIndex;
                    const cleanWord = w.word
                      .toLowerCase()
                      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
                    const isEditorialEmphasis = emphasisWordSet.has(cleanWord);
                    const displayWord = draft.captionStyle.uppercase
                      ? w.word.toUpperCase()
                      : w.word;
                    const isNeon = draft.captionStyle.preset === 'neon-pop';
                    const neonColor =
                      draft.captionStyle.highlightColor === '#FACC15'
                        ? '#22D3EE'
                        : draft.captionStyle.highlightColor;
                    const activeColor = isNeon ? neonColor : draft.captionStyle.highlightColor;
                    return (
                      <span
                        key={`${w.word}-${idx}`}
                        className={`font-extrabold transition-transform ${
                          isActiveWord &&
                          (draft.captionStyle.preset === 'kinetic' ||
                            draft.captionStyle.preset === 'hormozi' ||
                            isNeon)
                            ? 'animate-caption-pop inline-block scale-105'
                            : ''
                        } ${
                          isActiveWord && draft.captionStyle.preset === 'karaoke'
                            ? 'rounded px-1.5 bg-indigo-500/95 text-white'
                            : ''
                        }`}
                        style={{
                          fontSize: `${Math.max(13, Math.round(draft.captionStyle.fontSize * 0.68))}px`,
                          color:
                            (isActiveWord || isEditorialEmphasis) &&
                            draft.captionStyle.preset !== 'karaoke'
                              ? activeColor
                              : draft.captionStyle.textColor,
                          textShadow: isNeon
                            ? isActiveWord
                              ? `0 0 10px ${neonColor}, 0 2px 6px rgba(0,0,0,0.95)`
                              : '0 2px 6px rgba(0,0,0,0.95)'
                            : draft.captionStyle.preset === 'hormozi' ||
                                draft.captionStyle.preset === 'kinetic'
                              ? '0 2px 6px rgba(0,0,0,0.98), 0 0 3px rgba(0,0,0,1)'
                              : '0 1px 4px rgba(0,0,0,0.9)',
                        }}
                      >
                        {displayWord}
                      </span>
                    );
                  })}
                </div>

                {/* Bilingual Secondary Track: Original Native Language Sub-Line */}
                {activeOriginalSubline && (
                  <div
                    data-testid="live-bilingual-subline"
                    className="max-w-[94%] rounded-md bg-black/75 px-2.5 py-0.5 text-center text-[11px] font-medium leading-snug text-zinc-100 shadow"
                  >
                    {activeOriginalSubline}
                  </div>
                )}
              </div>
            )}

            {/* TikTok / Reels / Shorts Safe Zone Guides */}
            {showSafeZones && (
              <div className="pointer-events-none absolute inset-0 z-30 border border-dashed border-indigo-400/50">
                <div className="absolute inset-x-0 top-0 h-[12%] border-b border-dashed border-amber-400/50 bg-amber-500/10" />
                <div className="absolute bottom-0 right-0 top-[45%] w-[18%] border-l border-dashed border-amber-400/50 bg-amber-500/10" />
                <div className="absolute inset-x-0 bottom-0 h-[20%] border-t border-dashed border-amber-400/50 bg-amber-500/10" />
                <span className="absolute left-2 top-1.5 font-mono text-[10px] text-amber-300">
                  Social UI Safe Frame
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Right Pro Inspector Panel */}
        <aside className="flex min-h-0 flex-col border-l border-white/[0.08] bg-[#121216] lg:col-span-5 xl:col-span-4">
          {/* Inspector Tabs */}
          <div
            role="tablist"
            aria-label="Reel editor inspector"
            className="grid shrink-0 grid-cols-4 border-b border-white/[0.08] bg-[#0F0F13] sm:grid-cols-8"
          >
            {inspectorTabs.map((tab) => {
              const Icon = tab.icon;
              const active = inspectorTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setInspectorTab(tab.id)}
                  className={`flex flex-col items-center justify-center gap-1 border-b-2 py-2 text-[10px] font-medium transition-colors ${
                    active
                      ? 'border-white text-white bg-[#16161C]'
                      : 'border-transparent text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </div>

          {/* Inspector Content */}
          <div
            role="tabpanel"
            aria-label={`${inspectorTab} inspector`}
            className="flex-1 space-y-4 overflow-y-auto p-4"
          >
            {inspectorTab === 'director' && (
              <>
                <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-white">
                        AI Senior Editor (5-Stage EDL + QC)
                      </p>
                      <p className="mt-0.5 text-[11px] text-indigo-200/85">
                        Multimodal pause/scene analysis, intelligent cutting, smooth zoom keyframes,
                        ducked audio mastering, and automated QC verification.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(autoEditJob)}
                    onClick={handleRunAiDirector}
                    className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-2 text-xs font-semibold text-[#09090B] hover:bg-zinc-200 disabled:opacity-60"
                  >
                    <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {autoEditJob
                      ? `${autoEditJob.stage} (${autoEditJob.progress}%)`
                      : draft.editPlan
                        ? 'Re-Run AI Senior Editor & QC'
                        : 'Auto-Edit Reel with AI Director'}
                  </button>
                </div>

                {/* Strict Instruction Policy Lock Banner (only shown when predefined tools are locked off) */}
                {draft.editingPolicy && draft.editingPolicy.appliedOverrides.length > 0 && (
                  <div
                    data-testid="editing-policy-banner"
                    className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-[11px] text-amber-100"
                  >
                    <p className="inline-flex items-center gap-1.5 font-semibold text-amber-300">
                      <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      Strict Instruction Mode ({draft.editingPolicy.appliedOverrides.length} locked off)
                    </p>
                    <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[10px] text-amber-100/90">
                      {draft.editingPolicy.appliedOverrides.slice(0, 6).map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Export Resolution Quality (4K Ultra HD default / 1080p Fast) */}
                <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-white">Output Render Quality</span>
                    <span className="font-mono text-[10px] text-emerald-400">
                      {(draft.renderQuality ?? '4k') === '4k'
                        ? draft.reframe.aspectRatio === '16:9'
                          ? '3840×2160 · 28 Mbps'
                          : draft.reframe.aspectRatio === '1:1'
                            ? '2160×2160 · 28 Mbps'
                            : '2160×3840 · 28 Mbps'
                        : '1080p · 16 Mbps'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(['4k', '1080p'] as RenderQuality[]).map((q) => {
                      const active = (draft.renderQuality ?? '4k') === q;
                      return (
                        <button
                          key={q}
                          type="button"
                          onClick={() => mutateDraft((p) => ({ ...p, renderQuality: q }))}
                          className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                            active
                              ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200'
                              : 'border-white/[0.08] bg-[#121216] text-zinc-400 hover:text-white'
                          }`}
                        >
                          {q === '4k' ? '4K Ultra HD (Best)' : '1080p HD (Faster)'}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Smart Pro Hook Designer */}
                {(() => {
                  const hookLocked = draft.editingPolicy?.allowHookBanner === false;
                  const activeHook =
                    draft.hookConfig ??
                    buildSmartHookConfig({
                      title: draft.title,
                      hookLine: draft.hookLine,
                      category: draft.category,
                      clipDurationSec: draft.duration,
                      accentColor: draft.captionStyle.highlightColor,
                      editingPolicy: draft.editingPolicy,
                    });
                  const liveScore = scoreHookStrength({
                    headline: activeHook.headline,
                    eyebrow: activeHook.eyebrow,
                    archetype: activeHook.archetype,
                  });
                  return (
                    <div
                      data-testid="smart-hook-panel"
                      className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                          <Sparkles className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
                          Smart Pro Hook System
                        </span>
                        {hookLocked ? (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-400/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                            Locked Off
                          </span>
                        ) : (
                          <span className="font-mono text-[10px] font-semibold text-emerald-400">
                            {liveScore.score}/100
                          </span>
                        )}
                      </div>

                      {hookLocked ? (
                        <p className="text-[11px] text-amber-200/80">
                          {draft.editingPolicy?.prohibitedReasons.allowHookBanner ||
                            'Opening hook overlays are disabled per your instructions.'}
                        </p>
                      ) : (
                        <>
                          <div className="grid grid-cols-2 gap-1.5">
                            {HOOK_ARCHETYPES.map((arch) => {
                              const selected = activeHook.archetype === arch.id;
                              return (
                                <button
                                  key={arch.id}
                                  type="button"
                                  onClick={() =>
                                    mutateDraft((p) => ({
                                      ...p,
                                      hookConfig: {
                                        ...activeHook,
                                        archetype: arch.id,
                                        enabled: arch.id !== 'none',
                                      },
                                      brand: { ...p.brand, introTitleCard: arch.id !== 'none' },
                                    }))
                                  }
                                  className={`rounded-lg border px-2 py-1.5 text-left transition-colors ${
                                    selected
                                      ? 'border-amber-400/50 bg-amber-500/15 text-amber-100'
                                      : 'border-white/[0.08] bg-[#121216] text-zinc-400 hover:text-white'
                                  }`}
                                >
                                  <span className="block truncate text-[11px] font-medium">
                                    {arch.label}
                                  </span>
                                </button>
                              );
                            })}
                          </div>

                          {activeHook.archetype !== 'none' && (
                            <div className="space-y-2 pt-1">
                              <input
                                type="text"
                                aria-label="Hook eyebrow label"
                                value={activeHook.eyebrow ?? ''}
                                onChange={(e) =>
                                  mutateDraft((p) => ({
                                    ...p,
                                    hookConfig: { ...activeHook, eyebrow: e.target.value, enabled: true },
                                  }))
                                }
                                placeholder="Eyebrow badge (e.g. WAIT FOR IT)"
                                className="w-full rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1.5 text-[11px] text-white placeholder-zinc-500"
                              />
                              <input
                                type="text"
                                aria-label="Hook headline"
                                value={activeHook.headline}
                                onChange={(e) =>
                                  mutateDraft((p) => ({
                                    ...p,
                                    hookConfig: { ...activeHook, headline: e.target.value, enabled: true },
                                  }))
                                }
                                placeholder="Curiosity-gap headline (4-8 words)"
                                className="w-full rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1.5 text-xs font-medium text-white placeholder-zinc-500"
                              />
                              <div className="flex items-center gap-2">
                                <input
                                  type="text"
                                  aria-label="Hook accent word"
                                  value={activeHook.accentWord ?? ''}
                                  onChange={(e) =>
                                    mutateDraft((p) => ({
                                      ...p,
                                      hookConfig: { ...activeHook, accentWord: e.target.value },
                                    }))
                                  }
                                  placeholder="Accent word"
                                  className="min-w-0 flex-1 rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1 text-[11px] text-amber-200 placeholder-zinc-500"
                                />
                                <button
                                  type="button"
                                  disabled={designingHook}
                                  onClick={() => void handleDesignSmartHook(activeHook.archetype)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                                >
                                  <Wand2 className="h-3 w-3" aria-hidden="true" />
                                  {designingHook ? 'Designing...' : 'AI Smart Hook'}
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* Campaign Rules, On-Screen Text & Compliance Self-Check */}
                <div
                  data-testid="editor-campaign-panel"
                  className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                      <ShieldCheck
                        className={`h-3.5 w-3.5 ${
                          draft.campaignCompliance?.passed ? 'text-emerald-400' : 'text-indigo-400'
                        }`}
                        aria-hidden="true"
                      />
                      On-Screen Text &amp; Campaign Rules
                    </span>
                    {project.campaignBrief && (
                      <button
                        type="button"
                        disabled={verifyingCompliance}
                        onClick={() => void handleEditorVerifyCompliance()}
                        className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-2.5 w-2.5 ${verifyingCompliance ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        {verifyingCompliance ? 'Checking...' : 'Verify Rules'}
                      </button>
                    )}
                  </div>

                  <div>
                    <label htmlFor="ed-onscreen-text" className="block text-[11px] text-zinc-400">
                      Burned On-Screen Text Overlay
                    </label>
                    <input
                      id="ed-onscreen-text"
                      type="text"
                      value={draft.onScreenText ?? ''}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          onScreenText: e.target.value,
                        }))
                      }
                      placeholder="Optional hook / campaign line burned on top of reel..."
                      className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  {/* Designer Context Text Style Controls (Zero-Box Floating Typography Distinct from Spoken Subtitles) */}
                  <div className="space-y-2.5 rounded-lg border border-white/[0.06] bg-[#121216] p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                        Context Text Style (Floating Designer)
                      </span>
                      <span className="font-mono text-[10px] text-zinc-500">No Black Box</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {(
                        [
                          {
                            id: 'editorial-cyan',
                            label: 'Editorial Cyan',
                            dot: '#38BDF8',
                          },
                          {
                            id: 'neon-amber',
                            label: 'Neon Amber',
                            dot: '#FBBF24',
                          },
                          {
                            id: 'crimson-impact',
                            label: 'Crimson Impact',
                            dot: '#FB7185',
                          },
                          {
                            id: 'clean-cinema',
                            label: 'Clean Cinema',
                            dot: '#E5C07B',
                          },
                        ] as const
                      ).map((item) => {
                        const active = (draft.onScreenTextStyle?.preset ?? 'editorial-cyan') === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            data-testid={`ost-style-${item.id}`}
                            onClick={() =>
                              mutateDraft((p) => ({
                                ...p,
                                onScreenTextStyle: {
                                  preset: item.id,
                                  fontSize: p.onScreenTextStyle?.fontSize ?? 1,
                                  positionY: p.onScreenTextStyle?.positionY ?? 10.5,
                                },
                              }))
                            }
                            className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                              active
                                ? 'border-white/40 bg-zinc-800 text-white'
                                : 'border-white/[0.08] bg-[#09090B] text-zinc-400 hover:text-white'
                            }`}
                          >
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: item.dot }}
                            />
                            <span className="truncate">{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 pt-0.5">
                      <div>
                        <div className="flex justify-between text-[10px]">
                          <label htmlFor="ost-size" className="text-zinc-400">
                            Text Size
                          </label>
                          <span className="font-mono text-zinc-300 tabular-nums">
                            {Math.round((draft.onScreenTextStyle?.fontSize ?? 1) * 100)}%
                          </span>
                        </div>
                        <input
                          id="ost-size"
                          type="range"
                          min={0.75}
                          max={1.35}
                          step={0.05}
                          value={draft.onScreenTextStyle?.fontSize ?? 1}
                          onChange={(e) =>
                            mutateDraft((p) => ({
                              ...p,
                              onScreenTextStyle: {
                                preset: p.onScreenTextStyle?.preset ?? 'editorial-cyan',
                                fontSize: Number(e.target.value),
                                positionY: p.onScreenTextStyle?.positionY ?? 10.5,
                              },
                            }))
                          }
                          className="mt-1 w-full accent-sky-400"
                        />
                      </div>
                      <div>
                        <div className="flex justify-between text-[10px]">
                          <label htmlFor="ost-pos-y" className="text-zinc-400">
                            Top Position
                          </label>
                          <span className="font-mono text-zinc-300 tabular-nums">
                            {Math.round(draft.onScreenTextStyle?.positionY ?? 10.5)}%
                          </span>
                        </div>
                        <input
                          id="ost-pos-y"
                          type="range"
                          min={5}
                          max={26}
                          step={0.5}
                          value={draft.onScreenTextStyle?.positionY ?? 10.5}
                          onChange={(e) =>
                            mutateDraft((p) => ({
                              ...p,
                              onScreenTextStyle: {
                                preset: p.onScreenTextStyle?.preset ?? 'editorial-cyan',
                                fontSize: p.onScreenTextStyle?.fontSize ?? 1,
                                positionY: Number(e.target.value),
                              },
                            }))
                          }
                          className="mt-1 w-full accent-sky-400"
                        />
                      </div>
                    </div>
                  </div>

                  {project.campaignBrief &&
                    project.campaignBrief.onScreenTextCategories.length > 0 && (
                      <div>
                        <label
                          htmlFor="ed-campaign-line-select"
                          className="block text-[11px] text-zinc-400"
                        >
                          Quick-Pick Approved Campaign Line
                        </label>
                        <select
                          id="ed-campaign-line-select"
                          value={draft.onScreenText ?? ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (!val) return;
                            const foundCat = project.campaignBrief?.onScreenTextCategories.find(
                              (c) => c.lines.includes(val)
                            );
                            mutateDraft((p) => ({
                              ...p,
                              onScreenText: val,
                              onScreenTextCategory: foundCat?.category ?? p.onScreenTextCategory,
                            }));
                          }}
                          className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1.5 text-xs text-white focus:border-indigo-500 focus:outline-none"
                        >
                          <option value="">Choose approved scene line...</option>
                          {project.campaignBrief.onScreenTextCategories.map((cat) => (
                            <optgroup key={cat.category} label={cat.category}>
                              {cat.lines.map((line) => (
                                <option key={line} value={line}>
                                  {line}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      </div>
                    )}

                  {draft.campaignCompliance && (
                    <div className="space-y-1 border-t border-white/[0.06] pt-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-zinc-400">Compliance Audit</span>
                        <span
                          className={`font-mono font-semibold ${
                            draft.campaignCompliance.passed ? 'text-emerald-400' : 'text-amber-300'
                          }`}
                        >
                          {draft.campaignCompliance.passed ? 'PASS' : 'REVIEW'} ·{' '}
                          {draft.campaignCompliance.score}%
                        </span>
                      </div>
                      {draft.campaignCompliance.checks.map((chk) => (
                        <div
                          key={chk.id}
                          className="flex items-start justify-between gap-2 text-[10px]"
                        >
                          <span className="text-zinc-300">{chk.rule}</span>
                          <span
                            className={`text-right font-mono ${
                              chk.passed ? 'text-emerald-400' : 'text-amber-300'
                            }`}
                          >
                            {chk.detail}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* AI Scene Detection & Automatic Cut-Point Suggestions */}
                <div
                  data-testid="scene-detection-panel"
                  className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                        <ScanLine className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        AI Scene Detection &amp; Cut Points
                      </span>
                      <p className="mt-0.5 text-[11px] text-zinc-400">
                        Detects visual shot cuts and semantic topic shifts to suggest exact splits,
                        trims, and zoom beats.
                      </p>
                    </div>
                  </div>

                  {/* Sensitivity Selector + Run Scan */}
                  <div className="flex items-center gap-2">
                    <div
                      role="group"
                      aria-label="Scene detection sensitivity"
                      className="grid flex-1 grid-cols-3 rounded-lg border border-white/[0.08] bg-[#121216] p-0.5"
                    >
                      {(['strict', 'balanced', 'high'] as const).map((level) => (
                        <button
                          key={level}
                          type="button"
                          aria-pressed={sceneSensitivity === level}
                          onClick={() => setSceneSensitivity(level)}
                          className={`rounded-md px-2 py-1 text-[10px] font-medium capitalize transition-colors ${
                            sceneSensitivity === level
                              ? 'bg-white text-[#09090B]'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {level}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      disabled={detectingScenes}
                      onClick={() => void handleDetectScenes()}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-60"
                    >
                      <ScanLine className="h-3.5 w-3.5" aria-hidden="true" />
                      {detectingScenes
                        ? 'Scanning...'
                        : draft.sceneDetection
                          ? 'Re-Scan'
                          : 'Detect Scenes'}
                    </button>
                  </div>

                  {draft.sceneDetection && (
                    <div className="space-y-2.5 border-t border-white/[0.06] pt-2.5">
                      <div className="grid grid-cols-3 gap-1.5 text-center">
                        <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-2 py-1">
                          <span className="block font-mono text-xs font-semibold text-emerald-300 tabular-nums">
                            {draft.sceneDetection.hybridCount}
                          </span>
                          <span className="text-[10px] text-zinc-400">Hybrid</span>
                        </div>
                        <div className="rounded-lg border border-sky-500/20 bg-sky-500/5 px-2 py-1">
                          <span className="block font-mono text-xs font-semibold text-sky-300 tabular-nums">
                            {draft.sceneDetection.visualTransitionCount}
                          </span>
                          <span className="text-[10px] text-zinc-400">Visual</span>
                        </div>
                        <div className="rounded-lg border border-violet-500/20 bg-violet-500/5 px-2 py-1">
                          <span className="block font-mono text-xs font-semibold text-violet-300 tabular-nums">
                            {draft.sceneDetection.semanticShiftCount}
                          </span>
                          <span className="text-[10px] text-zinc-400">Semantic</span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between text-[10px] text-zinc-400">
                        <span>
                          {draft.sceneDetection.engine === 'multimodal-gemini-ffmpeg'
                            ? 'Gemini Semantic + FFmpeg Visual'
                            : 'Local NLP + FFmpeg Visual'}
                        </span>
                        <span className="font-mono tabular-nums">
                          {draft.sceneDetection.processingMs}ms
                        </span>
                      </div>

                      {draft.sceneDetection.cutPoints.length === 0 ? (
                        <p className="rounded-lg border border-white/[0.06] bg-[#121216] p-2.5 text-[11px] text-zinc-400">
                          {draft.sceneDetection.summary} Try <strong className="text-zinc-200">High</strong>{' '}
                          sensitivity for subtle beats.
                        </p>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={handleSyncCutsToZoomEdl}
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-2.5 py-1.5 text-[11px] font-medium text-indigo-200 hover:bg-indigo-500/20"
                          >
                            <Sparkles className="h-3 w-3" aria-hidden="true" />
                            Sync {draft.sceneDetection.cutPoints.length} Cut Points to Zoom EDL
                          </button>

                          <div className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
                            {draft.sceneDetection.cutPoints.map((cut) => {
                              const isSelected = activeCutPointId === cut.id;
                              const canSplit =
                                cut.absTime - draft.startTime >= 3 &&
                                draft.endTime - cut.absTime >= 3;
                              const sourceTagStyle =
                                cut.source === 'hybrid'
                                  ? 'text-emerald-300 border-emerald-500/30 bg-emerald-500/10'
                                  : cut.source === 'visual'
                                    ? 'text-sky-300 border-sky-500/30 bg-sky-500/10'
                                    : 'text-violet-300 border-violet-500/30 bg-violet-500/10';
                              return (
                                <div
                                  key={cut.id}
                                  data-testid="scene-cut-card"
                                  className={`rounded-lg border p-2 transition-colors ${
                                    isSelected
                                      ? 'border-white/30 bg-[#18181F]'
                                      : 'border-white/[0.07] bg-[#121216]'
                                  }`}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="font-mono text-[11px] font-semibold text-white tabular-nums">
                                        {formatTimecode(cut.relTime, true)}
                                      </span>
                                      <span
                                        className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${sourceTagStyle}`}
                                      >
                                        {cut.source}
                                      </span>
                                    </div>
                                    <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
                                      {cut.confidence}%
                                    </span>
                                  </div>

                                  <p className="mt-1 truncate text-[11px] font-medium text-zinc-100">
                                    {cut.label}
                                  </p>
                                  <p className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-zinc-400">
                                    {cut.reason}
                                  </p>

                                  <div className="mt-2 flex flex-wrap items-center gap-1">
                                    <button
                                      type="button"
                                      aria-label={`Jump to cut ${formatTimecode(cut.relTime, true)}`}
                                      onClick={() => {
                                        setActiveCutPointId(cut.id);
                                        handleSeek(cut.absTime);
                                      }}
                                      className="rounded border border-white/[0.1] bg-[#1A1A22] px-2 py-0.5 text-[10px] font-medium text-zinc-200 hover:bg-white/[0.1]"
                                    >
                                      Jump
                                    </button>
                                    <button
                                      type="button"
                                      disabled={!canSplit || splittingCutId === cut.id}
                                      aria-label={`Split clip at ${formatTimecode(cut.relTime, true)}`}
                                      onClick={() => void handleSplitAtCutPoint(cut)}
                                      className="inline-flex items-center gap-1 rounded border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-200 hover:bg-indigo-500/25 disabled:opacity-40"
                                    >
                                      <Scissors className="h-2.5 w-2.5" aria-hidden="true" />
                                      {splittingCutId === cut.id ? 'Splitting...' : 'Split'}
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`Set In at ${formatTimecode(cut.relTime, true)}`}
                                      onClick={() => handleTrimToCutPoint(cut, 'in')}
                                      className="rounded border border-white/[0.08] bg-[#141419] px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-white/[0.08]"
                                    >
                                      Set In
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`Set Out at ${formatTimecode(cut.relTime, true)}`}
                                      onClick={() => handleTrimToCutPoint(cut, 'out')}
                                      className="rounded border border-white/[0.08] bg-[#141419] px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-white/[0.08]"
                                    >
                                      Set Out
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>

                {/* 100-Point Clip Strength Breakdown */}
                {draft.strengthScore && (
                  <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="text-xs font-semibold text-white">
                          100-Point Clip Strength
                        </span>
                        {draft.category && (
                          <p className="text-[11px] text-indigo-300">
                            {CLIP_CATEGORY_LABELS[draft.category]}
                          </p>
                        )}
                      </div>
                      <span className="font-mono text-lg font-bold text-white tabular-nums">
                        {draft.strengthScore.total}
                        <span className="text-xs font-normal text-zinc-500">/100</span>
                      </span>
                    </div>

                    {draft.strengthScore.repetitionPenalty > 0 && (
                      <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          -{draft.strengthScore.repetitionPenalty}pt penalty:{' '}
                          {draft.strengthScore.repetitionNote}
                        </span>
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-x-3 gap-y-2 pt-1">
                      {(
                        [
                          ['Hook Strength', draft.strengthScore.hookStrength, 20],
                          ['Value & Payoff', draft.strengthScore.valuePayoff, 20],
                          ['Context Clarity', draft.strengthScore.contextClarity, 15],
                          ['Curiosity & Emotion', draft.strengthScore.curiosityEmotion, 10],
                          ['Visual Interest', draft.strengthScore.visualInterest, 10],
                          ['Speech & Pacing', draft.strengthScore.speechPacing, 10],
                          ['Audience Fit', draft.strengthScore.audienceRelevance, 10],
                          ['Platform & Length', draft.strengthScore.platformSuitability, 5],
                        ] as const
                      ).map(([label, score, max]) => (
                        <div key={label}>
                          <div className="flex justify-between text-[11px]">
                            <span className="text-zinc-400">{label}</span>
                            <span className="font-mono text-zinc-200 tabular-nums">
                              {score}/{max}
                            </span>
                          </div>
                          <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full bg-indigo-400"
                              style={{ width: `${Math.round((score / max) * 100)}%` }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Live Shorts Feed & Average Engagement Score */}
                <div
                  data-testid="editor-shorts-feed-card"
                  className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-semibold text-white">
                        Shorts Feed &amp; Engagement
                      </span>
                      <p className="text-[10px] text-zinc-400">
                        Stayed ~{liveShortsFeed.viewedVsSwipedEstPct}% · APV ~{liveShortsFeed.expectedApvPct}% · Loop: {liveShortsFeed.loopReadiness}
                      </p>
                    </div>
                    <span
                      className={`font-mono text-lg font-bold tabular-nums ${
                        liveShortsFeed.shortsFeedScore >= 82
                          ? 'text-emerald-400'
                          : liveShortsFeed.shortsFeedScore >= 68
                            ? 'text-indigo-300'
                            : 'text-amber-300'
                      }`}
                    >
                      {liveShortsFeed.shortsFeedScore}
                      <span className="text-xs font-normal text-zinc-500">/100</span>
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 font-mono text-[10px] tabular-nums">
                    <div className="rounded-lg border border-white/[0.06] bg-[#121216] px-2 py-1.5">
                      <span className="block text-zinc-500">Retention</span>
                      <span className="font-semibold text-zinc-100">{liveShortsFeed.retentionScore}/100</span>
                    </div>
                    <div className="rounded-lg border border-white/[0.06] bg-[#121216] px-2 py-1.5">
                      <span className="block text-zinc-500">Engagement</span>
                      <span className="font-semibold text-zinc-100">{liveShortsFeed.engagementScore}/100</span>
                    </div>
                    <div className="rounded-lg border border-white/[0.06] bg-[#121216] px-2 py-1.5">
                      <span className="block text-zinc-500">SEO Sync</span>
                      <span className="font-semibold text-zinc-100">{liveShortsFeed.seoAlignmentScore}/100</span>
                    </div>
                  </div>

                  {liveShortsFeed.optimizationTips.length > 0 && (
                    <ul className="space-y-1 border-t border-white/[0.06] pt-2 text-[10px] text-amber-300/90">
                      {liveShortsFeed.optimizationTips.slice(0, 2).map((tip, i) => (
                        <li key={i}>• {tip}</li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Machine-Readable EDL Controls: Intelligent Cutting + Dynamic Zoom */}
                {draft.editPlan && (
                  <div className="space-y-3 rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
                    <div>
                      <span className="text-xs font-semibold text-white">
                        Edit Decision List (EDL)
                      </span>
                      <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                        {draft.editPlan.directorSummary}
                      </p>
                      <p className="mt-1.5 text-[11px] text-zinc-300">
                        <span className="text-zinc-500">Arc:</span> {draft.editPlan.narrativeArc}
                      </p>
                    </div>

                    <div className="space-y-2 border-t border-white/[0.06] pt-2.5">
                      <label className="flex items-center justify-between text-xs text-zinc-200">
                        <span>
                          Intelligent Cutting
                          <span className="block text-[10px] text-zinc-500">
                            Trims fillers &amp; long dead air ({draft.editPlan.savedSecondsByCutting.toFixed(1)}s saved), keeps{' '}
                            {draft.editPlan.preservedDramaticPauses} dramatic pause(s)
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={draft.editPlan.intelligentCuttingEnabled}
                          onChange={(e) =>
                            ensureEditPlanPatch((plan) => ({
                              ...plan,
                              intelligentCuttingEnabled: e.target.checked,
                            }))
                          }
                          className="accent-indigo-500"
                        />
                      </label>

                      <label className="flex items-center justify-between text-xs text-zinc-200">
                        <span>
                          Dynamic Camera Zoom
                          <span className="block text-[10px] text-zinc-500">
                            Live zoom: {liveZoomScale.toFixed(2)}x · {draft.editPlan.zoomKeyframes.length} smooth keyframes
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={draft.editPlan.dynamicZoomEnabled}
                          onChange={(e) =>
                            ensureEditPlanPatch((plan) => ({
                              ...plan,
                              dynamicZoomEnabled: e.target.checked,
                            }))
                          }
                          className="accent-indigo-500"
                        />
                      </label>
                    </div>

                    {draft.editPlan.zoomKeyframes.length > 0 && (
                      <div className="space-y-1.5 border-t border-white/[0.06] pt-2.5">
                        <span className="block text-[11px] font-medium text-zinc-400">
                          Zoom Keyframes (click beat to preview)
                        </span>
                        {draft.editPlan.zoomKeyframes.map((kf, idx) => (
                          <div
                            key={`kf-${idx}`}
                            className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#121216] px-2.5 py-1.5"
                          >
                            <button
                              type="button"
                              onClick={() => handleSeek(draft.startTime + kf.startOffset + 0.1)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <p className="truncate text-[11px] font-medium text-zinc-200">
                                {kf.startOffset.toFixed(1)}s–{kf.endOffset.toFixed(1)}s ·{' '}
                                <span className="text-indigo-300">{kf.momentType}</span>
                              </p>
                              <p className="truncate text-[10px] text-zinc-500">{kf.reason}</p>
                            </button>
                            <input
                              type="number"
                              min={1.0}
                              max={1.25}
                              step={0.02}
                              aria-label={`Zoom scale for keyframe ${idx + 1}`}
                              value={kf.scale}
                              onChange={(e) => {
                                const val = Math.max(1, Math.min(1.25, Number(e.target.value) || 1));
                                ensureEditPlanPatch((plan) => ({
                                  ...plan,
                                  zoomKeyframes: plan.zoomKeyframes.map((item, i) =>
                                    i === idx ? { ...item, scale: Number(val.toFixed(2)) } : item
                                  ),
                                }));
                              }}
                              className="w-16 rounded border border-white/[0.1] bg-[#09090B] px-1.5 py-0.5 text-right font-mono text-[11px] text-white tabular-nums"
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Stage 5 Automated Quality Control (QC) Report */}
                {draft.qcReport && (
                  <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                        <CheckCircle2
                          className={`h-3.5 w-3.5 ${
                            draft.qcReport.passed ? 'text-emerald-400' : 'text-amber-400'
                          }`}
                          aria-hidden="true"
                        />
                        Stage 5 Automated QC
                      </span>
                      <span
                        className={`font-mono text-xs font-semibold tabular-nums ${
                          draft.qcReport.passed ? 'text-emerald-400' : 'text-amber-300'
                        }`}
                      >
                        {draft.qcReport.passed ? 'PASS' : 'REVIEW'} · {draft.qcReport.score}/100
                      </span>
                    </div>

                    {draft.qcReport.autoFixedNote && (
                      <p className="text-[11px] text-indigo-300">{draft.qcReport.autoFixedNote}</p>
                    )}

                    <div className="space-y-1.5 pt-1">
                      {draft.qcReport.checks.map((chk) => (
                        <div
                          key={chk.id}
                          className="flex items-start justify-between gap-2 text-[11px]"
                        >
                          <span className="text-zinc-300">{chk.label}</span>
                          <span
                            className={`text-right font-mono text-[10px] ${
                              chk.status === 'pass'
                                ? 'text-emerald-400'
                                : chk.status === 'warn'
                                  ? 'text-amber-300'
                                  : 'text-red-400'
                            }`}
                          >
                            {chk.detail}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {inspectorTab === 'captions' && (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-white">Dynamic Captions</span>
                  <label className="flex items-center gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft.captionStyle.enabled}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          captionStyle: { ...p.captionStyle, enabled: e.target.checked },
                        }))
                      }
                      className="accent-indigo-500"
                    />
                    Enabled
                  </label>
                </div>

                {/* Subtitle Pronunciation Mode: Original / EN Pronounce / EN + Original */}
                <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                      <Languages className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                      Subtitle Script &amp; Pronunciation
                    </span>
                    {draft.translatedCaptions && draft.translatedCaptions.length > 0 && (
                      <button
                        type="button"
                        disabled={translatingCaptions}
                        onClick={() => void handleChangeCaptionLanguage(captionLanguageMode, true)}
                        className="inline-flex items-center gap-1 text-[10px] font-medium text-indigo-400 hover:text-indigo-300 disabled:opacity-50"
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        Refine Pronunciation
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        ['original', 'Original'],
                        ['english', 'EN Pronounce'],
                        ['bilingual', 'EN + Original'],
                      ] as Array<[CaptionLanguageMode, string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        disabled={translatingCaptions}
                        onClick={() => void handleChangeCaptionLanguage(mode)}
                        className={`rounded-lg border px-2 py-1.5 text-center text-[11px] font-medium transition-colors disabled:opacity-60 ${
                          captionLanguageMode === mode
                            ? 'border-indigo-400/70 bg-indigo-500/20 text-white'
                            : 'border-white/[0.08] bg-[#121216] text-zinc-400 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] leading-snug text-zinc-400">
                    {translatingCaptions
                      ? 'Generating spoken English pronunciation (Hinglish / Romanized)...'
                      : captionLanguageMode === 'bilingual'
                        ? `Dual-track: spoken English pronunciation on top + ${project.language || 'original'} script below (not translated meaning).`
                        : captionLanguageMode === 'english'
                          ? `Spoken English pronunciation synced (exact Romanized words spoken, not meaning translation).`
                          : `Using original ${project.language || 'source'} script captions.`}
                  </p>
                </div>

                <div>
                  <span className="block text-xs text-zinc-400">Stylish Reel Preset</span>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    {(
                      [
                        ['hormozi', 'Hormozi Bold'],
                        ['neon-pop', 'Neon Pop'],
                        ['karaoke', 'Karaoke Sweep'],
                        ['editorial-box', 'Editorial Glass'],
                        ['kinetic', 'Kinetic Pop'],
                        ['broadcast', 'Broadcast Bar'],
                        ['minimal', 'Minimal Studio'],
                      ] as Array<[CaptionPreset, string]>
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() =>
                          mutateDraft((p) => ({
                            ...p,
                            captionStyle: { ...p.captionStyle, preset: id },
                          }))
                        }
                        className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                          draft.captionStyle.preset === id
                            ? 'border-white/40 bg-zinc-800 text-white'
                            : 'border-white/[0.08] bg-[#09090B] text-zinc-400 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <span className="block text-xs text-zinc-400">Active Word Color</span>
                  <div className="mt-2 flex items-center gap-2">
                    {HIGHLIGHT_COLORS.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        aria-label={`Caption highlight ${hex}`}
                        onClick={() =>
                          mutateDraft((p) => ({
                            ...p,
                            captionStyle: { ...p.captionStyle, highlightColor: hex },
                          }))
                        }
                        className={`h-6 w-6 rounded-full border-2 ${
                          draft.captionStyle.highlightColor === hex
                            ? 'border-white scale-110'
                            : 'border-transparent'
                        }`}
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <div className="flex justify-between text-xs">
                      <label htmlFor="cap-size" className="text-zinc-400">
                        Font Size
                      </label>
                      <span className="font-mono text-zinc-300 tabular-nums">
                        {draft.captionStyle.fontSize}px
                      </span>
                    </div>
                    <input
                      id="cap-size"
                      type="range"
                      min={18}
                      max={40}
                      value={draft.captionStyle.fontSize}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          captionStyle: { ...p.captionStyle, fontSize: Number(e.target.value) },
                        }))
                      }
                      className="mt-1.5 w-full accent-indigo-500"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <label htmlFor="cap-pos-y" className="text-zinc-400">
                        Vertical Y
                      </label>
                      <span className="font-mono text-zinc-300 tabular-nums">
                        {draft.captionStyle.positionY}%
                      </span>
                    </div>
                    <input
                      id="cap-pos-y"
                      type="range"
                      min={18}
                      max={88}
                      value={draft.captionStyle.positionY}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          captionStyle: { ...p.captionStyle, positionY: Number(e.target.value) },
                        }))
                      }
                      className="mt-1.5 w-full accent-indigo-500"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft.captionStyle.uppercase}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          captionStyle: { ...p.captionStyle, uppercase: e.target.checked },
                        }))
                      }
                      className="accent-indigo-500"
                    />
                    Uppercase Text
                  </label>

                  <div className="flex items-center gap-2">
                    <label htmlFor="cap-words-line" className="text-xs text-zinc-400">
                      Words/Line
                    </label>
                    <select
                      id="cap-words-line"
                      value={draft.captionStyle.wordsPerLine}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          captionStyle: {
                            ...p.captionStyle,
                            wordsPerLine: Number(e.target.value),
                          },
                        }))
                      }
                      className="rounded border border-white/[0.1] bg-[#09090B] px-2 py-1 text-xs text-white"
                    >
                      <option value={2}>2</option>
                      <option value={3}>3</option>
                      <option value={4}>4</option>
                      <option value={5}>5</option>
                      <option value={6}>6</option>
                    </select>
                  </div>
                </div>

                {/* Text-based Caption Editor */}
                <div className="border-t border-white/[0.08] pt-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">
                      Edit Clip Transcript Words
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void downloadMediaFile(
                          `/api/clips/${encodeURIComponent(draft.id)}/subtitles?format=vtt`,
                          buildSafeDownloadFilename(draft.title, 'vtt')
                        ).catch((err) =>
                          setEditorMessage({
                            kind: 'error',
                            text: err instanceof Error ? err.message : 'VTT export failed.',
                          })
                        );
                      }}
                      className="text-[11px] text-indigo-400 hover:underline"
                    >
                      Export VTT
                    </button>
                  </div>
                  <div className="mt-2.5 space-y-2.5">
                    {clipSegments.map((seg) => (
                      <div key={seg.id}>
                        <label
                          htmlFor={`seg-edit-${seg.id}`}
                          className="block text-[11px] text-zinc-500"
                        >
                          {seg.speaker}
                        </label>
                        <textarea
                          id={`seg-edit-${seg.id}`}
                          rows={2}
                          value={seg.text}
                          onChange={(e) => handleEditSegmentText(seg.id, e.target.value)}
                          className="mt-1 w-full rounded-lg border border-white/[0.08] bg-[#09090B] p-2 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}

            {inspectorTab === 'reframe' && (
              <>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="block text-xs font-semibold text-white">
                      ReframeAnything Layout Mode
                    </span>
                    <button
                      type="button"
                      disabled={runningAutofocus}
                      onClick={() => void handleRunAiAutofocus()}
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-400/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-200 transition-colors hover:bg-indigo-500/25 disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      {runningAutofocus ? 'Scanning...' : 'AI Auto-Frame'}
                    </button>
                  </div>
                  {draft.reframe.framingSummary && (
                    <p className="mt-1 text-[11px] text-emerald-300/90">
                      {draft.reframe.framingSummary}
                    </p>
                  )}
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    {(
                      [
                        ['auto-track', 'Active Track'],
                        ['facecam-gameplay', 'Facecam + Game'],
                        ['split-screen', 'Split Screen'],
                        ['fit-blur', 'Fit Frame'],
                      ] as Array<[ReframeLayoutMode, string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() =>
                          mutateDraft((p) => ({
                            ...p,
                            reframe: { ...p.reframe, layoutMode: mode },
                          }))
                        }
                        className={`rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors ${
                          draft.reframe.layoutMode === mode
                            ? 'border-white/40 bg-zinc-800 text-white'
                            : 'border-white/[0.08] bg-[#09090B] text-zinc-400 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <label className="mt-2.5 flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-[11px] text-zinc-200">
                    <div>
                      <span className="font-medium text-white">Auto-Remove Source Subtitles</span>
                      <p className="text-[10px] text-zinc-400">
                        Strips soft subtitle tracks &amp; crops out burned-in trailer captions so only your designed subtitles appear
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={draft.reframe.cleanSourceSubtitles !== false}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          reframe: {
                            ...p.reframe,
                            cleanSourceSubtitles: e.target.checked,
                          },
                        }))
                      }
                      className="h-4 w-4 rounded accent-indigo-500"
                    />
                  </label>
                  {draft.reframe.cleanSourceSubtitles !== false && (
                    <div className="mt-2 rounded-lg border border-white/[0.06] bg-[#09090B] px-3 py-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <label htmlFor="reframe-bottom-trim" className="text-zinc-300">
                          Bottom Subtitle Trim
                        </label>
                        <span className="font-mono text-zinc-200 tabular-nums">
                          {Math.round(draft.reframe.sourceCropBottomPct ?? 100)}%{' '}
                          <span className="text-zinc-500">
                            ({Math.round(100 - (draft.reframe.sourceCropBottomPct ?? 100))}% cut)
                          </span>
                        </span>
                      </div>
                      <input
                        id="reframe-bottom-trim"
                        data-testid="bottom-subtitle-trim-slider"
                        type="range"
                        min={70}
                        max={100}
                        step={1}
                        value={Math.round(draft.reframe.sourceCropBottomPct ?? 100)}
                        onChange={(e) =>
                          mutateDraft((p) => ({
                            ...p,
                            reframe: {
                              ...p.reframe,
                              sourceCropBottomPct: Number(e.target.value),
                            },
                          }))
                        }
                        className="mt-1.5 w-full accent-indigo-500"
                      />
                    </div>
                  )}
                </div>

                <div className="space-y-4">
                  <div>
                    <div className="flex justify-between text-xs">
                      <label htmlFor="reframe-x" className="text-zinc-400">
                        Subject Pan X (Top / Primary)
                      </label>
                      <span className="font-mono text-zinc-200 tabular-nums">
                        {draft.reframe.focalX}%
                      </span>
                    </div>
                    <input
                      id="reframe-x"
                      type="range"
                      min={0}
                      max={100}
                      value={draft.reframe.focalX}
                      onChange={(e) => {
                        const c = clampReframeCoordinates(
                          Number(e.target.value),
                          draft.reframe.focalY,
                          draft.reframe.zoom
                        );
                        mutateDraft((p) => ({ ...p, reframe: { ...p.reframe, ...c } }));
                      }}
                      className="mt-1.5 w-full accent-indigo-500"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <label htmlFor="reframe-y" className="text-zinc-400">
                        Subject Tilt Y
                      </label>
                      <span className="font-mono text-zinc-200 tabular-nums">
                        {draft.reframe.focalY}%
                      </span>
                    </div>
                    <input
                      id="reframe-y"
                      type="range"
                      min={0}
                      max={100}
                      value={draft.reframe.focalY}
                      onChange={(e) => {
                        const c = clampReframeCoordinates(
                          draft.reframe.focalX,
                          Number(e.target.value),
                          draft.reframe.zoom
                        );
                        mutateDraft((p) => ({ ...p, reframe: { ...p.reframe, ...c } }));
                      }}
                      className="mt-1.5 w-full accent-indigo-500"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <label htmlFor="reframe-zoom" className="text-zinc-400">
                        Optical Zoom
                      </label>
                      <span className="font-mono text-zinc-200 tabular-nums">
                        {draft.reframe.zoom.toFixed(2)}x
                      </span>
                    </div>
                    <input
                      id="reframe-zoom"
                      type="range"
                      min={1}
                      max={2.2}
                      step={0.04}
                      value={draft.reframe.zoom}
                      onChange={(e) => {
                        const c = clampReframeCoordinates(
                          draft.reframe.focalX,
                          draft.reframe.focalY,
                          Number(e.target.value)
                        );
                        mutateDraft((p) => ({ ...p, reframe: { ...p.reframe, ...c } }));
                      }}
                      className="mt-1.5 w-full accent-indigo-500"
                    />
                  </div>

                  {draft.reframe.layoutMode === 'split-screen' && (
                    <div>
                      <div className="flex justify-between text-xs">
                        <label htmlFor="reframe-split-x" className="text-zinc-400">
                          Split Bottom Speaker X
                        </label>
                        <span className="font-mono text-zinc-200 tabular-nums">
                          {draft.reframe.splitBottomFocalX}%
                        </span>
                      </div>
                      <input
                        id="reframe-split-x"
                        type="range"
                        min={0}
                        max={100}
                        value={draft.reframe.splitBottomFocalX}
                        onChange={(e) =>
                          mutateDraft((p) => ({
                            ...p,
                            reframe: {
                              ...p.reframe,
                              splitBottomFocalX: Number(e.target.value),
                            },
                          }))
                        }
                        className="mt-1.5 w-full accent-indigo-500"
                      />
                    </div>
                  )}

                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() =>
                        mutateDraft((p) => ({
                          ...p,
                          reframe: { ...p.reframe, focalX: 25, focalY: 45, zoom: 1.1 },
                        }))
                      }
                      className="flex-1 rounded-lg border border-white/[0.08] py-1.5 text-xs text-zinc-300 hover:bg-white/[0.05]"
                    >
                      Speaker Left
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        mutateDraft((p) => ({
                          ...p,
                          reframe: { ...p.reframe, focalX: 50, focalY: 45, zoom: 1.0 },
                        }))
                      }
                      className="flex-1 rounded-lg border border-white/[0.08] py-1.5 text-xs text-zinc-300 hover:bg-white/[0.05]"
                    >
                      Center
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        mutateDraft((p) => ({
                          ...p,
                          reframe: { ...p.reframe, focalX: 75, focalY: 45, zoom: 1.1 },
                        }))
                      }
                      className="flex-1 rounded-lg border border-white/[0.08] py-1.5 text-xs text-zinc-300 hover:bg-white/[0.05]"
                    >
                      Speaker Right
                    </button>
                  </div>
                </div>
              </>
            )}

            {inspectorTab === 'broll' && (
              <>
                <div>
                  <span className="block text-xs font-semibold text-white">
                    Contextual B-Roll Library ({bRollLibrary.length}) — Insert at {relTime.toFixed(1)}s
                  </span>
                  <div className="mt-2.5 grid grid-cols-3 gap-2">
                    {bRollLibrary.map((asset) => (
                      <div
                        key={asset.id}
                        className="group relative overflow-hidden rounded-lg border border-white/[0.08] bg-[#09090B] hover:border-white/30"
                      >
                        <button
                          type="button"
                          onClick={() => handleAddBRoll(asset)}
                          className="block w-full text-left"
                        >
                          <div className="relative aspect-[9/14] overflow-hidden">
                            <img
                              src={asset.assetUrl}
                              alt={asset.label}
                              referrerPolicy="no-referrer"
                              className="h-full w-full object-cover transition-transform group-hover:scale-105"
                            />
                            <span className="absolute right-1.5 top-1.5 rounded bg-black/70 p-1 text-white">
                              <Plus className="h-3 w-3" aria-hidden="true" />
                            </span>
                            {asset.source === 'user' && (
                              <span className="absolute left-1.5 bottom-1.5 rounded bg-indigo-600/90 px-1.5 py-0.5 text-[9px] font-medium text-white">
                                Yours
                              </span>
                            )}
                          </div>
                          <p className="truncate px-2 pt-1.5 text-[11px] font-medium text-zinc-200">
                            {asset.label}
                          </p>
                          <p className="truncate px-2 pb-1.5 text-[9px] text-zinc-500">
                            {asset.license}
                          </p>
                        </button>
                        {asset.source === 'user' && (
                          <button
                            type="button"
                            aria-label={`Delete uploaded B-roll ${asset.label}`}
                            onClick={() => void onDeleteBRoll(asset.id)}
                            className="absolute left-1.5 top-1.5 rounded bg-black/75 p-1 text-zinc-300 hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Upload User Media to Contextual B-Roll Library */}
                <form
                  onSubmit={handleUploadCustomBRoll}
                  className="space-y-2 rounded-xl border border-white/[0.08] bg-[#09090B] p-3"
                >
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-white">
                    <Upload className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                    Upload Your Own B-Roll Graphic
                  </span>
                  <input
                    ref={bRollFileRef}
                    type="file"
                    accept=".jpg,.jpeg,.png,.webp"
                    className="block w-full text-[11px] text-zinc-400 file:mr-2 file:rounded file:border-0 file:bg-zinc-800 file:px-2.5 file:py-1 file:text-[11px] file:font-medium file:text-white hover:file:bg-zinc-700"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={bRollLabel}
                      onChange={(e) => setBRollLabel(e.target.value)}
                      placeholder="Label (e.g. Risk Chart)"
                      className="rounded border border-white/[0.1] bg-[#121216] px-2 py-1 text-xs text-white placeholder:text-zinc-500"
                    />
                    <input
                      type="text"
                      value={bRollTags}
                      onChange={(e) => setBRollTags(e.target.value)}
                      placeholder="Concept tags (money, risk)"
                      className="rounded border border-white/[0.1] bg-[#121216] px-2 py-1 text-xs text-white placeholder:text-zinc-500"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={bRollLicense}
                      onChange={(e) => setBRollLicense(e.target.value)}
                      placeholder="License note"
                      className="flex-1 rounded border border-white/[0.1] bg-[#121216] px-2 py-1 text-[11px] text-zinc-300"
                    />
                    <button
                      type="submit"
                      disabled={uploadingBRoll}
                      className="rounded-lg bg-white px-3 py-1 text-xs font-semibold text-[#09090B] hover:bg-zinc-200 disabled:opacity-50"
                    >
                      {uploadingBRoll ? 'Uploading...' : 'Add Asset'}
                    </button>
                  </div>
                </form>

                <div className="border-t border-white/[0.08] pt-4">
                  <span className="block text-xs font-semibold text-white">
                    Timeline B-Roll Clips ({draft.bRoll.length})
                  </span>
                  {draft.bRoll.length === 0 ? (
                    <p className="mt-2 text-xs text-zinc-500">
                      Click any visual above to drop a cutaway onto Track V2.
                    </p>
                  ) : (
                    <div className="mt-2.5 space-y-3">
                      {draft.bRoll.map((item) => (
                        <div
                          key={item.id}
                          className={`rounded-lg border p-3 ${
                            selectedBRollId === item.id
                              ? 'border-emerald-500/40 bg-emerald-500/5'
                              : 'border-white/[0.08] bg-[#09090B]'
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-medium text-white">{item.label}</span>
                            <button
                              type="button"
                              aria-label={`Remove B-Roll ${item.label}`}
                              onClick={() =>
                                mutateDraft((p) => ({
                                  ...p,
                                  bRoll: p.bRoll.filter((b) => b.id !== item.id),
                                }))
                              }
                              className="text-zinc-500 hover:text-red-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>

                          <div className="mt-2.5 grid grid-cols-3 gap-2">
                            <div>
                              <label className="block text-[10px] text-zinc-500">Start (s)</label>
                              <input
                                type="number"
                                step={0.5}
                                min={0}
                                value={item.startOffset}
                                onChange={(e) =>
                                  mutateDraft((p) => ({
                                    ...p,
                                    bRoll: p.bRoll.map((b) =>
                                      b.id === item.id
                                        ? { ...b, startOffset: Math.max(0, Number(e.target.value)) }
                                        : b
                                    ),
                                  }))
                                }
                                className="mt-1 w-full rounded border border-white/[0.1] bg-[#121216] px-2 py-1 font-mono text-xs text-white"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-zinc-500">Dur (s)</label>
                              <input
                                type="number"
                                step={0.5}
                                min={1}
                                value={item.duration}
                                onChange={(e) =>
                                  mutateDraft((p) => ({
                                    ...p,
                                    bRoll: p.bRoll.map((b) =>
                                      b.id === item.id
                                        ? { ...b, duration: Math.max(1, Number(e.target.value)) }
                                        : b
                                    ),
                                  }))
                                }
                                className="mt-1 w-full rounded border border-white/[0.1] bg-[#121216] px-2 py-1 font-mono text-xs text-white"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-zinc-500">Mode</label>
                              <select
                                value={item.mode}
                                onChange={(e) =>
                                  mutateDraft((p) => ({
                                    ...p,
                                    bRoll: p.bRoll.map((b) =>
                                      b.id === item.id
                                        ? { ...b, mode: e.target.value as BRollDisplayMode }
                                        : b
                                    ),
                                  }))
                                }
                                className="mt-1 w-full rounded border border-white/[0.1] bg-[#121216] px-1.5 py-1 text-xs text-white"
                              >
                                <option value="full">Full</option>
                                <option value="pip">PiP</option>
                                <option value="top-split">Top Split</option>
                              </select>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {inspectorTab === 'audio' && (
              <>
                <div className="space-y-3">
                  <span className="block text-xs font-semibold text-white">
                    Broadcast Audio Engineering
                  </span>
                  <label className="flex items-center justify-between rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-xs text-zinc-200">
                    <span>Voice Loudness Mastering (-14 LUFS)</span>
                    <input
                      type="checkbox"
                      disabled={draft.editingPolicy?.allowAudioProcessing === false}
                      checked={
                        draft.editingPolicy?.allowAudioProcessing === false
                          ? false
                          : draft.audio.enhanceAudio
                      }
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          audio: {
                            ...p.audio,
                            enhanceAudio: e.target.checked,
                            voiceProfile: e.target.checked
                              ? p.audio.voiceProfile === 'raw-original'
                                ? 'natural-broadcast'
                                : p.audio.voiceProfile ?? 'natural-broadcast'
                              : 'raw-original',
                          },
                        }))
                      }
                      className="accent-indigo-500"
                    />
                  </label>

                  <div className="space-y-1.5">
                    <span className="block text-[11px] font-medium text-zinc-300">
                      Voice Clarity &amp; Engagement Profile
                    </span>
                    <div className="grid grid-cols-2 gap-1.5">
                      {AUDIO_MASTERING_PROFILES.map((prof) => {
                        const locked =
                          draft.editingPolicy?.allowAudioProcessing === false &&
                          prof.id !== 'raw-original';
                        const active =
                          (draft.audio.voiceProfile ?? 'natural-broadcast') === prof.id;
                        return (
                          <button
                            key={prof.id}
                            type="button"
                            disabled={locked}
                            onClick={() =>
                              mutateDraft((p) => ({
                                ...p,
                                audio: {
                                  ...p.audio,
                                  voiceProfile: prof.id as AudioMasteringProfile,
                                  enhanceAudio: prof.id !== 'raw-original',
                                },
                              }))
                            }
                            className={`rounded-lg border px-2 py-1.5 text-left transition-colors disabled:opacity-40 ${
                              active
                                ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-100'
                                : 'border-white/[0.08] bg-[#09090B] text-zinc-400 hover:text-white'
                            }`}
                          >
                            <span className="block truncate text-[11px] font-medium">
                              {prof.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex items-center justify-between rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 py-2 text-[11px] text-zinc-200">
                      <span>60Hz Hum Notch</span>
                      <input
                        type="checkbox"
                        checked={draft.editPlan?.audioDesign?.humRemoval ?? true}
                        onChange={(e) =>
                          ensureEditPlanPatch((plan) => ({
                            ...plan,
                            audioDesign: { ...plan.audioDesign, humRemoval: e.target.checked },
                          }))
                        }
                        className="accent-indigo-500"
                      />
                    </label>
                    <label className="flex items-center justify-between rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 py-2 text-[11px] text-zinc-200">
                      <span>Noise Reduction</span>
                      <input
                        type="checkbox"
                        checked={draft.editPlan?.audioDesign?.denoise ?? true}
                        onChange={(e) =>
                          ensureEditPlanPatch((plan) => ({
                            ...plan,
                            audioDesign: { ...plan.audioDesign, denoise: e.target.checked },
                          }))
                        }
                        className="accent-indigo-500"
                      />
                    </label>
                  </div>

                  {/* Mood-Matched Background Music + Sidechain Auto-Ducking + Restrained SFX */}
                  <div className="space-y-2.5 rounded-lg border border-white/[0.08] bg-[#09090B] p-3">
                    {(project.campaignBrief?.forbidBackgroundMusic ||
                      project.campaignBrief?.originalAudioOnly ||
                      draft.editingPolicy?.allowBackgroundMusic === false ||
                      draft.editingPolicy?.allowAudioProcessing === false) && (
                      <p className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] font-medium text-amber-200">
                        Policy active: Background music disabled — original audio preserved.
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="ed-music-mood" className="text-xs text-zinc-300">
                        Mood Music Bed
                      </label>
                      <select
                        id="ed-music-mood"
                        disabled={Boolean(
                          project.campaignBrief?.forbidBackgroundMusic ||
                            project.campaignBrief?.originalAudioOnly ||
                            draft.editingPolicy?.allowBackgroundMusic === false ||
                            draft.editingPolicy?.allowAudioProcessing === false
                        )}
                        value={
                          project.campaignBrief?.forbidBackgroundMusic ||
                          project.campaignBrief?.originalAudioOnly ||
                          draft.editingPolicy?.allowBackgroundMusic === false ||
                          draft.editingPolicy?.allowAudioProcessing === false
                            ? 'none'
                            : (draft.editPlan?.audioDesign?.musicMood ?? 'none')
                        }
                        onChange={(e) =>
                          ensureEditPlanPatch((plan) => ({
                            ...plan,
                            audioDesign: {
                              ...plan.audioDesign,
                              musicMood: e.target.value as MusicMood,
                            },
                          }))
                        }
                        className="rounded border border-white/[0.1] bg-[#121216] px-2 py-1 text-xs text-white disabled:opacity-50"
                      >
                        <option value="none">None (Original Audio Only)</option>
                        <option value="ambient-focus">Ambient Focus</option>
                        <option value="cinematic-pulse">Cinematic Pulse</option>
                        <option value="upbeat-tech">Upbeat Tech</option>
                        <option value="dramatic-tension">Dramatic Tension</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-3 text-[11px] text-zinc-300">
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          disabled={Boolean(
                            project.campaignBrief?.forbidBackgroundMusic ||
                              project.campaignBrief?.originalAudioOnly ||
                              draft.editingPolicy?.allowBackgroundMusic === false ||
                              draft.editingPolicy?.allowAudioProcessing === false
                          )}
                          checked={draft.editPlan?.audioDesign?.duckMusicUnderSpeech ?? true}
                          onChange={(e) =>
                            ensureEditPlanPatch((plan) => ({
                              ...plan,
                              audioDesign: {
                                ...plan.audioDesign,
                                duckMusicUnderSpeech: e.target.checked,
                              },
                            }))
                          }
                          className="accent-indigo-500 disabled:opacity-45"
                        />
                        Auto-Duck Under Speech
                      </label>
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          disabled={Boolean(
                            project.campaignBrief?.originalAudioOnly ||
                              draft.editingPolicy?.allowSfx === false ||
                              draft.editingPolicy?.allowAudioProcessing === false
                          )}
                          checked={
                            draft.editingPolicy?.allowSfx === false
                              ? false
                              : (draft.editPlan?.audioDesign?.sfxEnabled ?? false)
                          }
                          onChange={(e) =>
                            ensureEditPlanPatch((plan) => ({
                              ...plan,
                              audioDesign: {
                                ...plan.audioDesign,
                                sfxEnabled: e.target.checked,
                              } as AudioDesignConfig,
                            }))
                          }
                          className="accent-indigo-500 disabled:opacity-45"
                        />
                        Subtle Beat SFX ({draft.editPlan?.audioDesign?.sfxCues?.length ?? 0})
                      </label>
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <label htmlFor="orig-vol" className="text-zinc-400">
                        Original Track Volume
                      </label>
                      <span className="font-mono text-zinc-200 tabular-nums">
                        {Math.round(draft.audio.originalVolume * 100)}%
                      </span>
                    </div>
                    <input
                      id="orig-vol"
                      type="range"
                      min={0}
                      max={1.5}
                      step={0.05}
                      value={draft.audio.originalVolume}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          audio: { ...p.audio, originalVolume: Number(e.target.value) },
                        }))
                      }
                      className="mt-1.5 w-full accent-indigo-500"
                    />
                  </div>
                </div>

                {/* Gemini TTS AI Voice-Over Studio */}
                <div className="border-t border-white/[0.08] pt-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">
                      AI Voice-Over (Gemini TTS)
                    </span>
                    <button
                      type="button"
                      disabled={
                        aiBusy === 'voiceover' ||
                        Boolean(
                          project.campaignBrief?.forbidAiVoiceover ||
                            project.campaignBrief?.originalAudioOnly ||
                            draft.editingPolicy?.allowAiVoiceover === false ||
                            draft.editingPolicy?.strictOriginalAudioOnly
                        )
                      }
                      onClick={() => handleAiCopyEnhance('voiceover')}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 hover:text-indigo-300 disabled:opacity-40"
                    >
                      <Sparkles className="h-3 w-3" aria-hidden="true" />
                      {aiBusy === 'voiceover' ? 'Drafting...' : 'AI Draft Script'}
                    </button>
                  </div>

                  {(project.campaignBrief?.forbidAiVoiceover ||
                    project.campaignBrief?.originalAudioOnly ||
                    draft.editingPolicy?.allowAiVoiceover === false ||
                    draft.editingPolicy?.strictOriginalAudioOnly) && (
                    <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
                      Policy active: AI voiceovers &amp; narration are disabled to keep 100%
                      original audio.
                    </p>
                  )}

                  <textarea
                    rows={3}
                    disabled={Boolean(
                      project.campaignBrief?.forbidAiVoiceover ||
                        project.campaignBrief?.originalAudioOnly ||
                        draft.editingPolicy?.allowAiVoiceover === false ||
                        draft.editingPolicy?.strictOriginalAudioOnly
                    )}
                    value={draft.audio.voiceOverText}
                    onChange={(e) =>
                      mutateDraft((p) => ({
                        ...p,
                        audio: { ...p.audio, voiceOverText: e.target.value },
                      }))
                    }
                    placeholder="Write a 3-second intro hook narration to mix over the opening..."
                    className="w-full rounded-lg border border-white/[0.1] bg-[#09090B] p-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none disabled:opacity-45"
                  />

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label htmlFor="vo-voice" className="block text-[11px] text-zinc-400">
                        Voice Persona
                      </label>
                      <select
                        id="vo-voice"
                        disabled={Boolean(
                          project.campaignBrief?.forbidAiVoiceover ||
                            project.campaignBrief?.originalAudioOnly ||
                            draft.editingPolicy?.allowAiVoiceover === false ||
                            draft.editingPolicy?.strictOriginalAudioOnly
                        )}
                        value={draft.audio.voiceOverVoice}
                        onChange={(e) =>
                          mutateDraft((p) => ({
                            ...p,
                            audio: { ...p.audio, voiceOverVoice: e.target.value },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-2.5 py-1.5 text-xs text-white disabled:opacity-45"
                      >
                        <option value="Kore">Kore (Crisp Host)</option>
                        <option value="Puck">Puck (Energetic)</option>
                        <option value="Charon">Charon (Deep Broadcast)</option>
                        <option value="Fenrir">Fenrir (Documentary)</option>
                        <option value="Zephyr">Zephyr (Warm Studio)</option>
                      </select>
                    </div>
                    <div className="flex items-end">
                      <button
                        type="button"
                        disabled={
                          Boolean(voJob) ||
                          Boolean(
                            project.campaignBrief?.forbidAiVoiceover ||
                              project.campaignBrief?.originalAudioOnly ||
                              draft.editingPolicy?.allowAiVoiceover === false ||
                              draft.editingPolicy?.strictOriginalAudioOnly
                          )
                        }
                        onClick={handleGenerateVoiceOver}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-zinc-200 disabled:opacity-45"
                      >
                        <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                        {voJob ? `Synthesizing ${voJob.progress}%` : 'Generate VO'}
                      </button>
                    </div>
                  </div>

                  {draft.audio.voiceOverUrl && (
                    <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 p-3">
                      <p className="text-[11px] font-medium text-indigo-200">
                        Voice-Over Attached to Track A1
                      </p>
                      <audio controls src={draft.audio.voiceOverUrl} className="mt-2 h-8 w-full" />
                    </div>
                  )}
                </div>
              </>
            )}

            {inspectorTab === 'color' && (
              <>
                <div>
                  <span className="block text-xs font-semibold text-white">Color Grade LUT</span>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    {(
                      [
                        ['neutral', 'Neutral Studio'],
                        ['crisp-broadcast', 'Crisp Broadcast'],
                        ['cinema-teal', 'Cinema Teal'],
                        ['warm-film', 'Warm Film'],
                        ['noir-contrast', 'Noir Contrast'],
                      ] as Array<[ColorPreset, string]>
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() =>
                          mutateDraft((p) => ({ ...p, color: { ...p.color, preset: id } }))
                        }
                        className={`rounded-lg border px-3 py-2 text-left text-xs font-medium ${
                          draft.color.preset === id
                            ? 'border-white/40 bg-zinc-800 text-white'
                            : 'border-white/[0.08] bg-[#09090B] text-zinc-400 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-3">
                  {(
                    [
                      ['exposure', 'Exposure', -30, 30],
                      ['contrast', 'Contrast', -30, 40],
                      ['saturation', 'Saturation', -50, 50],
                    ] as const
                  ).map(([field, label, min, max]) => (
                    <div key={field}>
                      <div className="flex justify-between text-xs">
                        <label htmlFor={`color-${field}`} className="text-zinc-400">
                          {label}
                        </label>
                        <span className="font-mono text-zinc-200 tabular-nums">
                          {draft.color[field] > 0 ? `+${draft.color[field]}` : draft.color[field]}
                        </span>
                      </div>
                      <input
                        id={`color-${field}`}
                        type="range"
                        min={min}
                        max={max}
                        value={draft.color[field]}
                        onChange={(e) =>
                          mutateDraft((p) => ({
                            ...p,
                            color: { ...p.color, [field]: Number(e.target.value) },
                          }))
                        }
                        className="mt-1 w-full accent-indigo-500"
                      />
                    </div>
                  ))}
                </div>

                {/* Gemini Hook & Social Copywriter */}
                <div className="border-t border-white/[0.08] pt-4 space-y-3">
                  <span className="block text-xs font-semibold text-white">
                    AI Hook &amp; Social Copywriter
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={aiBusy !== null}
                      onClick={() => handleAiCopyEnhance('hook')}
                      className="flex-1 rounded-lg border border-white/[0.12] bg-[#09090B] py-2 text-xs font-medium text-white hover:bg-white/[0.06] disabled:opacity-50"
                    >
                      {aiBusy === 'hook' ? 'Rewriting...' : 'Rewrite Hook'}
                    </button>
                    <button
                      type="button"
                      disabled={aiBusy !== null}
                      onClick={() => handleAiCopyEnhance('social')}
                      className="flex-1 rounded-lg border border-white/[0.12] bg-[#09090B] py-2 text-xs font-medium text-white hover:bg-white/[0.06] disabled:opacity-50"
                    >
                      {aiBusy === 'social' ? 'Writing...' : 'Social Caption'}
                    </button>
                  </div>
                  <textarea
                    rows={3}
                    value={draft.socialCaption}
                    onChange={(e) =>
                      mutateDraft((p) => ({ ...p, socialCaption: e.target.value }))
                    }
                    className="w-full rounded-lg border border-white/[0.08] bg-[#09090B] p-2.5 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </>
            )}

            {inspectorTab === 'brand' && (
              <>
                {/* Hugging Face AI Cover Thumbnail Studio */}
                <div className="space-y-3 rounded-xl border border-indigo-500/30 bg-[#09090B] p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                        <ImageIcon className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                        AI Cover Thumbnail (Hugging Face)
                      </span>
                      <p className="mt-0.5 text-[11px] text-zinc-400">
                        Generates high-CTR vertical reel cover art with viral typography.
                      </p>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="cover-hf-model" className="block text-[11px] text-zinc-400">
                      Hugging Face Image Model
                    </label>
                    <select
                      id="cover-hf-model"
                      value={selectedCoverModel}
                      onChange={(e) =>
                        setSelectedCoverModel(e.target.value as HuggingFaceCoverModel)
                      }
                      className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1.5 text-xs text-white focus:border-indigo-500 focus:outline-none"
                    >
                      {coverModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="cover-headline" className="block text-[11px] text-zinc-400">
                      Cover Headline (optional — auto-directed if blank)
                    </label>
                    <input
                      id="cover-headline"
                      type="text"
                      value={coverHeadline}
                      onChange={(e) => setCoverHeadline(e.target.value)}
                      placeholder="e.g. 50 NEW FEATURES"
                      className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#121216] px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="cover-prompt" className="block text-[11px] text-zinc-400">
                      Visual Scene Prompt (optional)
                    </label>
                    <textarea
                      id="cover-prompt"
                      rows={2}
                      value={coverPrompt}
                      onChange={(e) => setCoverPrompt(e.target.value)}
                      placeholder="Auto-crafted from clip hook & topic for FLUX.1 / SDXL..."
                      className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#121216] p-2 text-xs text-zinc-200 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  <button
                    type="button"
                    disabled={generatingCover}
                    onClick={() => void handleGenerateCover()}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-2 text-xs font-semibold text-[#09090B] hover:bg-zinc-200 disabled:opacity-60"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    {generatingCover
                      ? 'Generating Cover Thumbnail...'
                      : draft.coverThumbnailUrl
                        ? 'Regenerate Cover Thumbnail'
                        : 'Generate Cover Thumbnail'}
                  </button>

                  {!hfConfigured && (
                    <p className="text-[10px] leading-relaxed text-zinc-500">
                      Live FLUX.1 / SDXL uses server <code className="text-zinc-300">HF_TOKEN</code>{' '}
                      when configured; otherwise Studio Peak-Frame Compositor builds a sharp 1080p
                      poster directly from your reel.
                    </p>
                  )}

                  {draft.coverThumbnailUrl && (
                    <div className="space-y-2 border-t border-white/[0.08] pt-3">
                      <div className="relative mx-auto aspect-[9/16] max-h-[260px] overflow-hidden rounded-lg border border-white/[0.12] bg-black">
                        <img
                          data-testid="generated-cover-preview"
                          src={draft.coverThumbnailUrl}
                          alt={`Cover thumbnail for ${draft.title}`}
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-400">
                        <span className="truncate">
                          {draft.coverThumbnailMeta?.provider === 'gemini-image-edit'
                            ? `Gemini Image: ${draft.coverThumbnailMeta.model.split('/').pop()}`
                            : draft.coverThumbnailMeta?.provider === 'ai-frame-editor'
                              ? 'AI Frame Editor Cover'
                              : draft.coverThumbnailMeta?.provider === 'huggingface' ||
                                  draft.coverThumbnailMeta?.provider === 'huggingface-zerogpu'
                                ? `HF AI: ${draft.coverThumbnailMeta.model.split('/').pop()}`
                                : draft.coverThumbnailMeta?.provider === 'pollinations-flux'
                                  ? 'Pollinations Flux Cover'
                                  : 'Studio Compositor Cover'}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void downloadMediaFile(
                              draft.coverThumbnailUrl!,
                              buildSafeDownloadFilename(`${draft.title}-cover`, 'jpg')
                            ).catch((err) =>
                              setEditorMessage({
                                kind: 'error',
                                text: err instanceof Error ? err.message : 'Cover download failed.',
                              })
                            );
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/25"
                        >
                          <Download className="h-3 w-3" aria-hidden="true" />
                          Download Cover JPG
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="border-t border-white/[0.08] pt-4">
                  <span className="block text-xs font-semibold text-white">
                    Apply Saved Brand Kit
                  </span>
                  <div className="mt-2 space-y-2">
                    {brandTemplates.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => applyBrandTemplate(tpl)}
                        className={`flex w-full items-center justify-between rounded-lg border px-3 py-2.5 text-left text-xs transition-colors ${
                          draft.brand.brandTemplateId === tpl.id
                            ? 'border-white/40 bg-zinc-800 text-white'
                            : 'border-white/[0.08] bg-[#09090B] text-zinc-300 hover:border-white/20'
                        }`}
                      >
                        <div>
                          <p className="font-medium text-white">{tpl.name}</p>
                          <p className="text-[11px] text-zinc-500">
                            {tpl.aspectRatio} · {tpl.captionPreset}
                          </p>
                        </div>
                        <span
                          className="h-3.5 w-3.5 rounded-full"
                          style={{ backgroundColor: tpl.highlightColor }}
                        />
                      </button>
                    ))}
                  </div>
                </div>

                {/* Logo Watermark Overlay Controls */}
                <div className="border-t border-white/[0.08] pt-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">Logo Watermark Overlay</span>
                    {(draft.brand.watermarkLogoUrl || project.watermarkLogoUrl) && (
                      <button
                        type="button"
                        onClick={() =>
                          mutateDraft((p) => ({
                            ...p,
                            brand: {
                              ...p.brand,
                              watermarkLogoUrl: null,
                              watermarkPosition: 'none',
                            },
                          }))
                        }
                        className="text-[11px] text-zinc-400 hover:text-red-400"
                      >
                        Remove
                      </button>
                    )}
                  </div>

                  <input
                    ref={logoFileInputRef}
                    type="file"
                    accept="image/*,.png,.webp,.svg,.jpg,.jpeg,.avif,.gif,.bmp,.jfif"
                    aria-label="Upload reel watermark logo"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      void handleEditorLogoUpload(f);
                    }}
                    className="sr-only"
                  />

                  {(draft.brand.watermarkLogoUrl || project.watermarkLogoUrl) && (
                    <div className="flex items-center gap-3 rounded-lg border border-white/[0.1] bg-[#09090B] p-2">
                      <div className="flex h-9 w-20 shrink-0 items-center justify-center rounded border border-white/[0.08] bg-zinc-950 p-1">
                        <img
                          src={draft.brand.watermarkLogoUrl || project.watermarkLogoUrl || ''}
                          alt="Active logo watermark"
                          className="max-h-full max-w-full object-contain"
                        />
                      </div>
                      <p className="truncate font-mono text-[10px] text-zinc-400">
                        {draft.brand.watermarkLogoUrl || project.watermarkLogoUrl}
                      </p>
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={logoUploading}
                      onClick={() => logoFileInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#09090B] px-3 py-1.5 text-xs font-medium text-white hover:bg-white/[0.06] disabled:opacity-50"
                    >
                      <Upload className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                      {logoUploading ? 'Uploading...' : 'Upload Logo PNG'}
                    </button>
                    <input
                      type="url"
                      value={logoUrlDraft}
                      onChange={(e) => setLogoUrlDraft(e.target.value)}
                      placeholder="Direct logo PNG URL..."
                      className="flex-1 rounded-lg border border-white/[0.1] bg-[#09090B] px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500"
                    />
                    <button
                      type="button"
                      disabled={logoUploading || !logoUrlDraft.trim()}
                      onClick={() => void handleEditorLogoUrlAttach()}
                      className="rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
                    >
                      Set
                    </button>
                  </div>

                  <div>
                    <label htmlFor="ed-watermark-pos" className="block text-xs text-zinc-400">
                      Watermark Position
                    </label>
                    <select
                      id="ed-watermark-pos"
                      value={draft.brand.watermarkPosition}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          brand: {
                            ...p.brand,
                            watermarkPosition: e.target.value as WatermarkPosition,
                          },
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-1.5 text-xs text-white"
                    >
                      <option value="bottom-right">Bottom Right (Recommended)</option>
                      <option value="bottom-center">Bottom Center</option>
                      <option value="bottom-left">Bottom Left</option>
                      <option value="top-right">Top Right</option>
                      <option value="top-left">Top Left</option>
                      <option value="none">Hidden</option>
                    </select>
                  </div>

                  {(draft.brand.watermarkLogoUrl || project.watermarkLogoUrl) && (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <div className="flex justify-between text-[11px]">
                          <label htmlFor="ed-logo-scale" className="text-zinc-400">
                            Logo Width
                          </label>
                          <span className="font-mono text-zinc-200 tabular-nums">
                            {Math.round(
                              ((draft.brand.watermarkScale ?? 0.18) <= 1
                                ? (draft.brand.watermarkScale ?? 0.18) * 100
                                : (draft.brand.watermarkScale ?? 18))
                            )}
                            %
                          </span>
                        </div>
                        <input
                          id="ed-logo-scale"
                          type="range"
                          min={10}
                          max={36}
                          value={Math.round(
                            (draft.brand.watermarkScale ?? 0.18) <= 1
                              ? (draft.brand.watermarkScale ?? 0.18) * 100
                              : (draft.brand.watermarkScale ?? 18)
                          )}
                          onChange={(e) =>
                            mutateDraft((p) => ({
                              ...p,
                              brand: {
                                ...p.brand,
                                watermarkScale: Number(e.target.value) / 100,
                              },
                            }))
                          }
                          className="mt-1 w-full accent-indigo-500"
                        />
                      </div>
                      <div>
                        <div className="flex justify-between text-[11px]">
                          <label htmlFor="ed-logo-opacity" className="text-zinc-400">
                            Opacity
                          </label>
                          <span className="font-mono text-zinc-200 tabular-nums">
                            {Math.round((draft.brand.watermarkOpacity ?? 0.94) * 100)}%
                          </span>
                        </div>
                        <input
                          id="ed-logo-opacity"
                          type="range"
                          min={25}
                          max={100}
                          value={Math.round((draft.brand.watermarkOpacity ?? 0.94) * 100)}
                          onChange={(e) =>
                            mutateDraft((p) => ({
                              ...p,
                              brand: {
                                ...p.brand,
                                watermarkOpacity: Number(e.target.value) / 100,
                              },
                            }))
                          }
                          className="mt-1 w-full accent-indigo-500"
                        />
                      </div>
                    </div>
                  )}

                  <div>
                    <label htmlFor="ed-watermark" className="block text-xs text-zinc-400">
                      Fallback Watermark Text
                    </label>
                    <input
                      id="ed-watermark"
                      type="text"
                      value={draft.brand.watermarkText}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          brand: { ...p.brand, watermarkText: e.target.value },
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-1.5 text-xs text-white"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft.brand.introTitleCard}
                      onChange={(e) =>
                        mutateDraft((p) => ({
                          ...p,
                          brand: { ...p.brand, introTitleCard: e.target.checked },
                        }))
                      }
                      className="accent-indigo-500"
                    />
                    Show 2-second Intro Title Card
                  </label>
                </div>
              </>
            )}

            {inspectorTab === 'research' && (
              <div data-testid="editor-web-research-panel" className="space-y-3">
                <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                      <Globe className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
                      Live Web Research &amp; Trends
                    </span>
                    <button
                      type="button"
                      disabled={runningSeoResearch}
                      onClick={() => void handleRunSeoFromEditor()}
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-400/40 bg-emerald-500/15 px-2 py-1 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                    >
                      {runningSeoResearch ? 'Updating...' : 'AI Web SEO'}
                    </button>
                  </div>
                  <p className="text-[11px] text-sky-100/80">
                    Search the live web for trending hooks, edit pacing, YouTube Shorts &amp; Instagram Reels SEO keywords, or inspect any reference URL.
                  </p>

                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ['hooks', 'Hooks'],
                        ['trends', 'Trends'],
                        ['seo', 'SEO'],
                        ['edit-design', 'Edit Design'],
                        ['general', 'General'],
                      ] as Array<[EditorWebResearchFocus, string]>
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setResearchFocus(id)}
                        className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${
                          researchFocus === id
                            ? 'border-sky-400/60 bg-sky-500/25 text-white'
                            : 'border-white/[0.1] bg-[#09090B] text-zinc-400 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <input
                    type="text"
                    aria-label="Web research query"
                    value={researchQuery}
                    onChange={(e) => setResearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleRunWebResearch();
                    }}
                    placeholder="e.g. Best viral hook style for this topic right now"
                    className="w-full rounded-lg border border-white/[0.12] bg-[#09090B] px-3 py-2 text-xs text-white placeholder-zinc-500"
                  />
                  <input
                    type="url"
                    aria-label="Optional reference URL"
                    value={researchRefUrl}
                    onChange={(e) => setResearchRefUrl(e.target.value)}
                    placeholder="Optional URL to inspect (article, video guide, etc.)"
                    className="w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-1.5 text-[11px] text-zinc-200 placeholder-zinc-500"
                  />
                  <button
                    type="button"
                    disabled={runningResearch}
                    onClick={() => void handleRunWebResearch()}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-sky-400 px-3 py-2 text-xs font-semibold text-[#09090B] hover:bg-sky-300 disabled:opacity-60"
                  >
                    {runningResearch ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {runningResearch ? 'Searching Web...' : 'Search Web for This Clip'}
                  </button>
                </div>

                {/* Live Shorts Feed Score & Engagement Catalyst Pack */}
                <div
                  data-testid="editor-seo-engagement-card"
                  className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5 space-y-2 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">Shorts Feed &amp; Engagement Pack</span>
                    <span className="font-mono text-xs font-bold text-emerald-400 tabular-nums">
                      {liveShortsFeed.shortsFeedScore}/100 · APV ~{liveShortsFeed.expectedApvPct}%
                    </span>
                  </div>
                  {draft.seoPack?.pinnedComment && (
                    <div className="flex items-start justify-between gap-2 rounded-lg border border-amber-400/20 bg-amber-500/[0.06] p-2">
                      <div className="min-w-0">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                          Pinned Comment (1st Hour)
                        </span>
                        <p className="mt-0.5 text-[11px] text-zinc-100">{draft.seoPack.pinnedComment}</p>
                      </div>
                      <button
                        type="button"
                        aria-label="Copy pinned comment"
                        onClick={() => {
                          const text = draft.seoPack?.pinnedComment || '';
                          void navigator.clipboard?.writeText(text).catch(() => {});
                          setCopiedPinnedComment(true);
                          setTimeout(() => setCopiedPinnedComment(false), 1800);
                        }}
                        className="shrink-0 rounded p-1 text-amber-200/80 hover:bg-white/[0.08] hover:text-white"
                      >
                        {copiedPinnedComment ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  )}
                  {draft.seoPack?.engagementTriggers && (
                    <div className="space-y-0.5 text-[10px] text-zinc-400">
                      <p>
                        <span className="font-semibold text-fuchsia-300">IG Send Cue:</span>{' '}
                        {draft.seoPack.engagementTriggers.dmSharePrompt}
                      </p>
                      <p>
                        <span className="font-semibold text-sky-300">Save Cue:</span>{' '}
                        {draft.seoPack.engagementTriggers.savePrompt}
                      </p>
                    </div>
                  )}
                </div>

                {/* Quick Research Prompts */}
                <div className="flex flex-wrap gap-1.5">
                  {[
                    ['hooks', `Best 3-sec viral hooks for "${draft.title.slice(0, 32)}"`],
                    ['trends', `Trending YouTube Shorts & Instagram Reels format for ${draft.category || 'highlights'}`],
                    ['seo', `Top US/CA/UK search keywords for "${draft.title.slice(0, 28)}"`],
                  ].map(([f, q]) => (
                    <button
                      key={q}
                      type="button"
                      disabled={runningResearch}
                      onClick={() => {
                        setResearchFocus(f as EditorWebResearchFocus);
                        setResearchQuery(q);
                        void handleRunWebResearch(q, f as EditorWebResearchFocus);
                      }}
                      className="rounded border border-white/[0.08] bg-[#09090B] px-2 py-1 text-left text-[10px] text-zinc-300 hover:border-sky-400/40 hover:text-white"
                    >
                      {q.slice(0, 44)}
                    </button>
                  ))}
                </div>

                {/* Research Results */}
                {researchResults.map((res, rIdx) => (
                  <div
                    key={`${res.researchedAt}-${rIdx}`}
                    className="space-y-2 rounded-xl border border-white/[0.08] bg-[#09090B] p-3 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-white">{res.query}</span>
                      <span className="shrink-0 rounded border border-sky-400/25 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[9px] uppercase text-sky-300">
                        {res.focus}
                      </span>
                    </div>
                    <p className="leading-relaxed text-zinc-300">{res.summary}</p>
                    {res.recommendations.length > 0 && (
                      <ul className="list-disc space-y-0.5 pl-4 text-zinc-400">
                        {res.recommendations.map((rec, i) => (
                          <li key={i}>{rec}</li>
                        ))}
                      </ul>
                    )}
                    {res.hookIdeas && res.hookIdeas.length > 0 && (
                      <div className="space-y-1">
                        <span className="block text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                          Ready Hook Ideas (Click to Apply)
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {res.hookIdeas.map((idea, i) => (
                            <button
                              key={i}
                              type="button"
                              disabled={draft.editingPolicy?.allowHookBanner === false}
                              onClick={() => {
                                const built = buildSmartHookConfig({
                                  title: idea,
                                  hookLine: idea,
                                  category: draft.category,
                                  clipDurationSec: draft.duration,
                                  accentColor: draft.captionStyle.highlightColor,
                                  editingPolicy: draft.editingPolicy,
                                });
                                mutateDraft((p) => ({
                                  ...p,
                                  hookConfig: built,
                                  brand: { ...p.brand, introTitleCard: built.enabled },
                                }));
                                setEditorMessage({ kind: 'info', text: `Applied hook: "${idea}"` });
                              }}
                              className="rounded border border-amber-400/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200 hover:bg-amber-500/20 disabled:opacity-40"
                            >
                              + {idea}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {res.sources.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 border-t border-white/[0.06] pt-2">
                        {res.sources.slice(0, 6).map((src, i) => (
                          <a
                            key={i}
                            href={src.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="max-w-[190px] truncate rounded border border-sky-400/20 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-sky-500/20"
                          >
                            {src.title || src.url.replace(/^https?:\/\//, '')}
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Bottom Synchronized 4-Track Pro Timeline */}
      <EditorTimeline
        clip={draft}
        projectDuration={project.duration}
        transcript={transcript}
        currentTime={currentTime}
        isPlaying={isPlaying}
        playbackRate={playbackRate}
        selectedBRollId={selectedBRollId}
        sceneCutPoints={draft.sceneDetection?.cutPoints}
        activeCutPointId={activeCutPointId}
        onSelectCutPoint={(cut) => {
          setActiveCutPointId(cut.id);
          handleSeek(cut.absTime);
        }}
        onTogglePlay={() => setIsPlaying((p) => !p)}
        onSeek={handleSeek}
        onChangeRate={setPlaybackRate}
        onSetInPoint={() => {
          if (currentTime < draft.endTime - 2) {
            mutateDraft((p) => ({
              ...p,
              startTime: Number(currentTime.toFixed(2)),
              duration: Number((p.endTime - currentTime).toFixed(2)),
            }));
          }
        }}
        onSetOutPoint={() => {
          if (currentTime > draft.startTime + 2) {
            mutateDraft((p) => ({
              ...p,
              endTime: Number(currentTime.toFixed(2)),
              duration: Number((currentTime - p.startTime).toFixed(2)),
            }));
          }
        }}
        onRazorSplit={handleRazorSplit}
        onSelectBRoll={setSelectedBRollId}
        onUpdateTrim={(startTime, endTime) =>
          mutateDraft((p) => ({
            ...p,
            startTime,
            endTime,
            duration: Number((endTime - startTime).toFixed(2)),
          }))
        }
      />
    </div>
  );
}
