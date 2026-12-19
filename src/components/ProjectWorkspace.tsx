import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Maximize2,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api, type CoverModelsResponse } from '../api/client';
import { formatTimecode } from '../shared/clipLogic';
import { CLIP_CATEGORY_LABELS, clipsOverlapOrRepeat } from '../shared/editorialEngine';
import { buildSeoPackForClip, formatFullSeoCopyText } from '../shared/seoPack';
import { computeShortsFeedAndEngagementScore } from '../shared/shortsAlgorithm';
import {
  containsNonLatinScript,
  transliterateToEnglishPronunciation,
} from '../shared/transliteration';
import type { Clip, HuggingFaceCoverModel, Project, QueueJob, ReelSeoPack } from '../shared/types';
import { buildSafeDownloadFilename, downloadMediaFile } from '../utils/download';

interface ProjectWorkspaceProps {
  project: Project;
  clips: Clip[];
  activeJobs: QueueJob[];
  coverModels: CoverModelsResponse['models'];
  selectedCoverModel: HuggingFaceCoverModel;
  generatingCoverIds: Record<string, boolean>;
  onChangeCoverModel: (model: HuggingFaceCoverModel) => void;
  onBack: () => void;
  onEditClip: (clipId: string) => void;
  onRenderClip: (clipId: string) => Promise<void>;
  onAutoEditClip: (clipId: string) => Promise<void>;
  onGenerateCover: (clipId: string, model?: HuggingFaceCoverModel) => Promise<void>;
  onVerifyCompliance: (clipId: string) => Promise<void>;
  onDeleteClip: (clipId: string) => Promise<void>;
  onGenerateMoreClips: (payload: {
    clipPrompt: string;
    targetClipLength: Project['targetClipLength'];
    count: number;
  }) => Promise<void>;
}

export function ProjectWorkspace({
  project,
  clips,
  activeJobs,
  coverModels,
  selectedCoverModel,
  generatingCoverIds,
  onChangeCoverModel,
  onBack,
  onEditClip,
  onRenderClip,
  onGenerateCover,
  onVerifyCompliance,
  onDeleteClip,
  onGenerateMoreClips,
}: ProjectWorkspaceProps) {
  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [sortBy, setSortBy] = useState<'virality' | 'chronological'>('virality');
  const [morePrompt, setMorePrompt] = useState(project.clipPrompt || '');
  const [moreLength, setMoreLength] = useState<Project['targetClipLength']>(
    project.targetClipLength
  );
  const [moreCount, setMoreCount] = useState(4);
  const [generatingMore, setGeneratingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [renderingId, setRenderingId] = useState<string | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedRubricIds, setExpandedRubricIds] = useState<Record<string, boolean>>({});
  const [expandedComplianceIds, setExpandedComplianceIds] = useState<Record<string, boolean>>({});
  const [failedVideoUrls, setFailedVideoUrls] = useState<Record<string, boolean>>({});
  const [previewCoverClipId, setPreviewCoverClipId] = useState<string | null>(null);
  const [dismissedFailedJobId, setDismissedFailedJobId] = useState<string | null>(null);
  const [seoTabByClip, setSeoTabByClip] = useState<Record<string, 'youtube' | 'instagram'>>({});
  const [seoOverrides, setSeoOverrides] = useState<Record<string, ReelSeoPack>>({});
  const [researchingSeoIds, setResearchingSeoIds] = useState<Record<string, boolean>>({});
  const [seoErrorByClip, setSeoErrorByClip] = useState<Record<string, string>>({});

  const handleResearchClipSeo = async (clipId: string) => {
    setResearchingSeoIds((prev) => ({ ...prev, [clipId]: true }));
    setSeoErrorByClip((prev) => {
      const next = { ...prev };
      delete next[clipId];
      return next;
    });
    try {
      const res = await api.researchClipSeo(clipId);
      if (res.seoPack) {
        setSeoOverrides((prev) => ({ ...prev, [clipId]: res.seoPack }));
      }
    } catch (err) {
      setSeoErrorByClip((prev) => ({
        ...prev,
        [clipId]: err instanceof Error ? err.message : 'SEO web research failed.',
      }));
    } finally {
      setResearchingSeoIds((prev) => ({ ...prev, [clipId]: false }));
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch {
      // Fallback textarea copy inside sandboxed iframe
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    }
  };

  const handleSafeDownload = async (key: string, url: string, filename: string) => {
    setMoreError(null);
    setDownloadingKey(key);
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloadingKey((curr) => (curr === key ? null : curr));
    }
  };

  const hasNonLatinTranscript = useMemo(
    () => project.transcript.some((seg) => containsNonLatinScript(seg.text)),
    [project.transcript]
  );
  const [transcriptDisplayMode, setTranscriptDisplayMode] = useState<
    'pronounce' | 'original' | 'both'
  >(hasNonLatinTranscript ? 'pronounce' : 'original');

  // Strict zero-duplicate client-side safeguard + score-first or chronological ordering
  const sortedClips = useMemo(() => {
    const scoreRanked = [...clips].sort((a, b) => {
      const diff =
        (b.strengthScore?.total ?? b.viralityScore) -
        (a.strengthScore?.total ?? a.viralityScore);
      if (diff !== 0) return diff;
      return a.startTime - b.startTime;
    });

    const unique: Clip[] = [];
    for (const c of scoreRanked) {
      const clashes = unique.some((u) =>
        clipsOverlapOrRepeat(
          {
            startTime: c.startTime,
            endTime: c.endTime,
            title: c.title,
            transcriptText: c.transcriptExcerpt,
          },
          {
            startTime: u.startTime,
            endTime: u.endTime,
            title: u.title,
            transcriptText: u.transcriptExcerpt,
          }
        )
      );
      if (!clashes) unique.push(c);
    }

    if (sortBy === 'chronological') {
      return [...unique].sort((a, b) => a.startTime - b.startTime);
    }
    return unique;
  }, [clips, sortBy]);

  const [transcriptLimit, setTranscriptLimit] = useState(120);

  const filteredTranscript = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return project.transcript;
    return project.transcript.filter((seg) => {
      const roman = (seg.romanizedText || transliterateToEnglishPronunciation(seg.text)).toLowerCase();
      return (
        seg.text.toLowerCase().includes(q) ||
        roman.includes(q) ||
        seg.speaker.toLowerCase().includes(q)
      );
    });
  }, [project.transcript, transcriptQuery]);

  const visibleTranscript = useMemo(
    () => filteredTranscript.slice(0, transcriptLimit),
    [filteredTranscript, transcriptLimit]
  );

  const projectJobs = activeJobs.filter(
    (j) => j.projectId === project.id && (j.status === 'running' || j.status === 'queued')
  );
  const latestFailedJob = activeJobs.find(
    (j) => j.projectId === project.id && j.status === 'failed' && j.error
  );

  const handleGenerateMore = async (e: React.FormEvent) => {
    e.preventDefault();
    setMoreError(null);
    setGeneratingMore(true);
    try {
      await onGenerateMoreClips({
        clipPrompt: morePrompt.trim(),
        targetClipLength: moreLength,
        count: moreCount,
      });
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : 'Failed to queue additional clips.');
    } finally {
      setGeneratingMore(false);
    }
  };

  const handleQuickRender = async (clipId: string) => {
    setMoreError(null);
    setRenderingId(clipId);
    try {
      await onRenderClip(clipId);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : 'Failed to queue MP4 export.');
    } finally {
      setRenderingId(null);
    }
  };

  const handleDeleteClipClick = async (clipId: string) => {
    setMoreError(null);
    try {
      await onDeleteClip(clipId);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : 'Failed to delete clip.');
    }
  };

  const handleGenerateCoverClick = async (clipId: string) => {
    setMoreError(null);
    try {
      await onGenerateCover(clipId, selectedCoverModel);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : 'Failed to generate cover thumbnail.');
    }
  };

  const handleVerifyComplianceClick = async (clipId: string) => {
    setMoreError(null);
    setVerifyingId(clipId);
    try {
      await onVerifyCompliance(clipId);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : 'Compliance check failed.');
    } finally {
      setVerifyingId(null);
    }
  };

  const toggleRubric = (clipId: string) => {
    setExpandedRubricIds((prev) => ({ ...prev, [clipId]: !prev[clipId] }));
  };

  const toggleCompliance = (clipId: string) => {
    setExpandedComplianceIds((prev) => ({ ...prev, [clipId]: !prev[clipId] }));
  };

  return (
    <main className="mx-auto max-w-[1440px] px-6 py-8">
      {/* Header & Controls */}
      <div className="flex flex-col justify-between gap-4 border-b border-white/[0.08] pb-6 lg:flex-row lg:items-center">
        <div className="min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Projects
          </button>
          <h1 className="mt-2 truncate text-2xl font-bold tracking-tight text-white">
            {project.title}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span className="capitalize">{project.platform}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {project.duration > 0 ? formatTimecode(project.duration) : 'Analyzing'}
            </span>
            <span aria-hidden="true">·</span>
            <span>{project.language}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-zinc-200">
              {sortedClips.length} {sortedClips.length === 1 ? 'reel' : 'reels'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {coverModels.length > 0 && (
            <div className="flex items-center gap-2">
              <label htmlFor="workspace-cover-model" className="text-xs text-zinc-400 whitespace-nowrap">
                Cover Model
              </label>
              <select
                id="workspace-cover-model"
                value={selectedCoverModel}
                onChange={(e) => onChangeCoverModel(e.target.value as HuggingFaceCoverModel)}
                className="rounded-lg border border-white/[0.08] bg-[#121216] px-2.5 py-1.5 text-xs font-medium text-zinc-200 focus:border-indigo-500 focus:outline-none"
              >
                {coverModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="inline-flex rounded-lg border border-white/[0.08] bg-[#121216] p-1">
            <button
              type="button"
              onClick={() => setSortBy('virality')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                sortBy === 'virality' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
              }`}
            >
              Top Score First
            </button>
            <button
              type="button"
              onClick={() => setSortBy('chronological')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                sortBy === 'chronological'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              Timeline Order
            </button>
          </div>
        </div>
      </div>

      {/* Active Campaign Rules & Logo Watermark Summary Strip */}
      {(project.campaignBrief || project.watermarkLogoUrl) && (
        <section
          data-testid="active-campaign-banner"
          aria-label="Active campaign rules"
          className="mt-5 flex flex-col gap-3 rounded-xl border border-indigo-500/30 bg-[#121216] p-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-center gap-3.5">
            {project.watermarkLogoUrl && (
              <div className="flex h-11 w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-white/[0.12] bg-[#09090B] p-1.5">
                <img
                  src={project.watermarkLogoUrl}
                  alt="Campaign watermark logo"
                  className="max-h-full max-w-full object-contain"
                />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  Campaign Rules Active
                </span>
                {project.campaignBrief?.requiredDisclosures.length ? (
                  <span className="font-mono text-[11px] font-semibold text-amber-300">
                    {project.campaignBrief.requiredDisclosures.join(' ')}
                    {project.campaignBrief.disclosureOnOwnLine ? ' (own line)' : ''}
                  </span>
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-zinc-400">
                {project.campaignBrief?.requiredTagsByPlatform.map((pt, i) => (
                  <span key={`${pt.platform}-${i}`}>
                    {pt.platform}: <strong className="text-zinc-200">{pt.handles.join(', ')}</strong>
                  </span>
                ))}
                {project.campaignBrief?.originalAudioOnly && (
                  <span className="text-emerald-300">Original audio only</span>
                )}
                {project.campaignBrief?.forbidAiVoiceover && (
                  <span className="text-emerald-300">No AI voiceovers</span>
                )}
                {project.watermarkLogoUrl && (
                  <span className="text-indigo-300">
                    Logo watermark ({(project.watermarkPosition || 'bottom-right').replace('-', ' ')})
                  </span>
                )}
              </div>
            </div>
          </div>
          {project.campaignBrief?.exactCaptionRequired && (
            <span className="shrink-0 font-mono text-[11px] text-emerald-400">
              Exact caption locked
            </span>
          )}
        </section>
      )}

      {/* Live Processing Banner */}
      {projectJobs.length > 0 && (
        <div
          role="status"
          className="mt-6 space-y-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 p-4"
        >
          {projectJobs.map((job) => (
            <div
              key={job.id}
              className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <p className="text-sm font-medium text-white">{job.title}</p>
                <p className="text-xs text-indigo-200">
                  {job.stage} {job.workerId ? `· ${job.workerId}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-3 sm:w-56">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-indigo-950">
                  <div
                    className="h-full bg-indigo-400 transition-all duration-300"
                    style={{ width: `${job.progress}%` }}
                  />
                </div>
                <span className="font-mono text-xs text-white tabular-nums">{job.progress}%</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {project.status === 'failed' &&
        clips.length === 0 &&
        latestFailedJob &&
        latestFailedJob.id !== dismissedFailedJobId &&
        projectJobs.length === 0 && (
          <div
            role="alert"
            className="mt-6 flex items-start justify-between gap-4 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200"
          >
            <div className="min-w-0">
              <p className="font-semibold text-red-100">Processing failed: {latestFailedJob.title}</p>
              <p className="mt-1 text-xs text-red-200/90">{latestFailedJob.error}</p>
            </div>
            <button
              type="button"
              onClick={() => setDismissedFailedJobId(latestFailedJob.id)}
              aria-label="Dismiss error banner"
              className="shrink-0 rounded-md p-1 text-red-300/80 transition-colors hover:bg-red-500/20 hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

      {/* Find More Distinct Clips Bar */}
      <form
        onSubmit={handleGenerateMore}
        className="mt-6 flex flex-col gap-3 rounded-xl border border-white/[0.08] bg-[#121216] p-4 lg:flex-row lg:items-center"
      >
        <div className="flex flex-1 items-center gap-2.5">
          <Sparkles className="h-4 w-4 shrink-0 text-indigo-400" aria-hidden="true" />
          <label htmlFor="more-clips-prompt" className="sr-only">
            ClipAnything prompt for generating additional clips
          </label>
          <input
            id="more-clips-prompt"
            type="text"
            value={morePrompt}
            onChange={(e) => setMorePrompt(e.target.value)}
            placeholder="Find more non-overlapping clips (e.g. funniest reactions, clutch plays, top insights)..."
            className="w-full bg-transparent text-sm text-white placeholder:text-zinc-500 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <label htmlFor="more-clips-length" className="sr-only">
            Target clip length
          </label>
          <select
            id="more-clips-length"
            value={moreLength}
            onChange={(e) => setMoreLength(e.target.value as Project['targetClipLength'])}
            className="rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
          >
            <option value="10-30">10s – 30s</option>
            <option value="30-60">30s – 60s</option>
            <option value="60-90">60s – 90s</option>
            <option value="auto">Auto length</option>
          </select>

          <label htmlFor="more-clips-count" className="sr-only">
            Number of additional clips
          </label>
          <select
            id="more-clips-count"
            value={moreCount}
            onChange={(e) => setMoreCount(Number(e.target.value))}
            className="rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
          >
            <option value={2}>+2 clips</option>
            <option value={4}>+4 clips</option>
            <option value={6}>+6 clips</option>
            <option value={10}>+10 clips</option>
          </select>

          <button
            type="submit"
            disabled={generatingMore || project.transcript.length === 0 || projectJobs.length > 0}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] whitespace-nowrap transition-colors hover:bg-zinc-200 disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {generatingMore ? 'Queuing...' : 'Find More Clips'}
          </button>
        </div>
      </form>
      {moreError && (
        <p role="alert" className="mt-2 text-xs text-red-400">
          {moreError}
        </p>
      )}

      {/* Adaptive Stream Window Strip */}
      {project.streamAnalysis && project.streamAnalysis.totalWindows > 0 && (
        <section
          aria-label="Adaptive stream window analysis"
          className="mt-5 rounded-xl border border-white/[0.08] bg-[#121216] p-4"
        >
          <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-400">
              <span className="font-semibold text-zinc-200">Stream Windows</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-white tabular-nums">
                {project.streamAnalysis.totalWindows}
              </span>
              <span>splits ({project.streamAnalysis.windowSizeSec}s)</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-emerald-300 tabular-nums">
                {project.streamAnalysis.scannedWindows} scanned
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-zinc-400 tabular-nums">
                {project.streamAnalysis.skippedWindows} quiet skipped
              </span>
            </div>
            <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-500 tabular-nums">
              <span>
                {project.streamAnalysis.extractionMode === 'surgical-range-lossless'
                  ? 'Surgical Range Slicing'
                  : 'Fast Seek'}
              </span>
              <span aria-hidden="true">·</span>
              <span>{project.streamAnalysis.processingMs}ms</span>
            </div>
          </div>

          <div
            className="mt-3 flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-[#09090B]"
            title="Emerald = Hot viral peak, Indigo = Candidate scanned, Dark = Quiet skipped"
          >
            {project.streamAnalysis.windows.slice(0, 120).map((win) => (
              <div
                key={win.index}
                title={`Window #${win.index + 1} (${formatTimecode(win.startTime)}–${formatTimecode(win.endTime)}) · Score ${win.signalScore}/100`}
                className={`h-full flex-1 ${
                  win.decision === 'hot'
                    ? 'bg-emerald-400'
                    : win.decision === 'candidate'
                      ? 'bg-indigo-400/80'
                      : 'bg-zinc-800'
                }`}
              />
            ))}
          </div>
        </section>
      )}

      {/* 2-Column Workspace: Reels + Covers (8 cols) + Synced Stream Transcript (4 cols) */}
      <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-12">
        <section aria-label="Generated viral reels and covers" className="space-y-6 lg:col-span-8">
          {sortedClips.length === 0 ? (
            <div className="rounded-xl border border-white/[0.08] bg-[#121216] p-12 text-center">
              <p className="text-sm font-medium text-zinc-200">
                {project.status === 'processing' || project.status === 'queued'
                  ? 'Analyzing stream & rendering top-scored reels...'
                  : 'No clips generated yet'}
              </p>
            </div>
          ) : (
            sortedClips.map((clip, index) => {
              const clipJob = activeJobs.find(
                (j) => j.clipId === clip.id && (j.status === 'running' || j.status === 'queued')
              );
              const isGeneratingCover = Boolean(generatingCoverIds[clip.id]);
              const strength = clip.strengthScore;
              const displayScore = strength ? strength.total : clip.viralityScore;
              const scoreMax = strength ? 100 : 99;
              const categoryLabel = clip.category ? CLIP_CATEGORY_LABELS[clip.category] : null;
              const rubricExpanded = Boolean(expandedRubricIds[clip.id]);
              const seo =
                clip.seoPack ??
                buildSeoPackForClip({
                  title: clip.title,
                  hookLine: clip.hookLine,
                  projectTitle: project.title,
                  transcriptExcerpt: clip.transcriptExcerpt,
                  socialCaption: clip.socialCaption,
                  onScreenText: clip.onScreenText,
                  category: clip.category,
                  viralityScore: displayScore,
                  durationSec: clip.duration,
                  endingCta: clip.editPlan?.endingCta,
                  hookEnabled: clip.hookConfig?.enabled,
                  hookScore: clip.hookConfig?.score,
                  zoomKeyframeCount: clip.editPlan?.dynamicZoomEnabled
                    ? clip.editPlan.zoomKeyframes.length
                    : 0,
                  savedSecondsByCutting: clip.editPlan?.intelligentCuttingEnabled
                    ? clip.editPlan.savedSecondsByCutting
                    : 0,
                  aiHashtags: clip.hashtags,
                });

              return (
                <article
                  key={clip.id}
                  data-testid={`clip-card-${clip.id}`}
                  className="grid grid-cols-1 gap-6 rounded-xl border border-white/[0.08] bg-[#121216] p-5 sm:grid-cols-12"
                >
                  {/* Primary Left Media Slot: Playable 9:16 Rendered Reel with Resilient Fallback */}
                  <div className="sm:col-span-4">
                    <div className="relative aspect-[9/16] w-full overflow-hidden rounded-lg border border-white/[0.08] bg-black">
                      {clip.renderedVideoUrl && !failedVideoUrls[clip.renderedVideoUrl] ? (
                        <video
                          key={clip.renderedVideoUrl}
                          src={clip.renderedVideoUrl}
                          poster={clip.coverThumbnailUrl || undefined}
                          controls
                          playsInline
                          preload="metadata"
                          onLoadedMetadata={(e) => {
                            const tracks = e.currentTarget.textTracks;
                            for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                          }}
                          onError={() => {
                            if (clip.renderedVideoUrl) {
                              setFailedVideoUrls((prev) => ({
                                ...prev,
                                [clip.renderedVideoUrl!]: true,
                              }));
                            }
                          }}
                          className="h-full w-full object-cover"
                        />
                      ) : project.videoUrl || project.sourceUrl ? (
                        <video
                          key={`preview-${clip.id}-${clip.startTime}`}
                          src={`/api/clips/${encodeURIComponent(clip.id)}/preview-source?start=${clip.startTime}&end=${clip.endTime}`}
                          poster={clip.coverThumbnailUrl || undefined}
                          controls
                          playsInline
                          preload="metadata"
                          onLoadedMetadata={(e) => {
                            const tracks = e.currentTarget.textTracks;
                            for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled';
                          }}
                          className="h-full w-full object-cover"
                          style={{
                            objectPosition: `${clip.reframe.focalX}% ${clip.reframe.focalY}%`,
                          }}
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center p-3 text-center text-xs text-zinc-400">
                          Rendering...
                        </div>
                      )}
                      {clip.renderedVideoUrl && failedVideoUrls[clip.renderedVideoUrl] && (
                        <button
                          type="button"
                          onClick={() => void handleQuickRender(clip.id)}
                          className="absolute left-2 top-2 rounded-md border border-amber-400/50 bg-black/80 px-2 py-1 text-[10px] font-semibold text-amber-200 hover:bg-black"
                        >
                          Re-Render MP4
                        </button>
                      )}
                    </div>
                    <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-zinc-400 tabular-nums">
                      <span>
                        {formatTimecode(clip.startTime)} – {formatTimecode(clip.endTime)}
                      </span>
                      <span>{formatTimecode(clip.duration)}</span>
                    </div>
                  </div>

                  {/* Right Column: Clip Details, Rubric, Compact Side Cover Strip & Actions */}
                  <div className="flex flex-col justify-between sm:col-span-8">
                    <div>
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-zinc-500 tabular-nums">
                            <span>#{index + 1}</span>
                            {categoryLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans font-medium text-indigo-300">
                                  {categoryLabel}
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span>
                              {clip.reframe.aspectRatio} · {clip.captionStyle.preset}
                              {clip.captionStyle.languageMode === 'bilingual'
                                ? ' · EN+Orig'
                                : clip.captionStyle.languageMode === 'english'
                                  ? ' · EN'
                                  : ''}
                            </span>
                            {clip.qcReport && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span
                                  className={`inline-flex items-center gap-1 font-sans font-medium ${
                                    clip.qcReport.passed ? 'text-emerald-400' : 'text-amber-300'
                                  }`}
                                >
                                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                                  QC {clip.qcReport.score}
                                </span>
                              </>
                            )}
                          </div>
                          <h2 className="mt-1 text-lg font-bold leading-snug text-white">
                            {clip.title}
                          </h2>
                        </div>
                        <div className="shrink-0 text-right">
                          <p className="font-mono text-2xl font-bold text-white tabular-nums">
                            {displayScore}
                            <span className="text-xs font-normal text-zinc-500">/{scoreMax}</span>
                          </p>
                          <p className="text-[11px] text-zinc-400">Score</p>
                        </div>
                      </div>

                      {strength && strength.repetitionPenalty > 0 && (
                        <div className="mt-2 flex items-center gap-1.5 text-xs text-amber-300">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            -{strength.repetitionPenalty}pt penalty: {strength.repetitionNote}
                          </span>
                        </div>
                      )}

                      <p className="mt-2.5 line-clamp-2 text-sm leading-relaxed text-zinc-300">
                        {clip.rationale}
                      </p>

                      {/* Compact 100-Point Rubric */}
                      {strength ? (
                        <div className="mt-4 border-y border-white/[0.06] py-3">
                          <div className="grid grid-cols-4 gap-3">
                            {(
                              [
                                ['Hook', strength.hookStrength, 20],
                                ['Value', strength.valuePayoff, 20],
                                ['Context', strength.contextClarity, 15],
                                ['Emotion', strength.curiosityEmotion, 10],
                              ] as const
                            ).map(([label, score, max]) => (
                              <div key={label}>
                                <div className="flex items-center justify-between text-xs">
                                  <span className="text-zinc-400">{label}</span>
                                  <span className="font-mono font-medium text-white tabular-nums">
                                    {score}/{max}
                                  </span>
                                </div>
                                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                                  <div
                                    className="h-full bg-indigo-400"
                                    style={{ width: `${Math.round((score / max) * 100)}%` }}
                                  />
                                </div>
                              </div>
                            ))}
                          </div>

                          {rubricExpanded && (
                            <div className="mt-3 grid grid-cols-4 gap-3 border-t border-white/[0.05] pt-2.5">
                              {(
                                [
                                  ['Visual', strength.visualInterest, 10],
                                  ['Pacing', strength.speechPacing, 10],
                                  ['Audience', strength.audienceRelevance, 10],
                                  ['Platform', strength.platformSuitability, 5],
                                ] as const
                              ).map(([label, score, max]) => (
                                <div key={label}>
                                  <div className="flex items-center justify-between text-xs">
                                    <span className="text-zinc-400">{label}</span>
                                    <span className="font-mono font-medium text-white tabular-nums">
                                      {score}/{max}
                                    </span>
                                  </div>
                                  <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                                    <div
                                      className="h-full bg-emerald-400"
                                      style={{ width: `${Math.round((score / max) * 100)}%` }}
                                    />
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
                            <span>
                              {clip.editPlan
                                ? `${clip.editPlan.zoomKeyframes?.length ?? 0} zoom moves · ${
                                    (clip.editPlan.audioDesign?.musicMood ?? 'none') === 'none'
                                      ? `${clip.audio?.voiceProfile === 'raw-original' ? 'Original audio' : '320k broadcast audio'} · ${(clip.renderQuality ?? '4k').toUpperCase()} master`
                                      : `${clip.editPlan.audioDesign?.musicMood} bed`
                                  }`
                                : `${clip.audio?.voiceProfile === 'raw-original' ? 'Original audio' : '320k broadcast audio'} · ${(clip.renderQuality ?? '4k').toUpperCase()} master`}
                            </span>
                            <button
                              type="button"
                              onClick={() => toggleRubric(clip.id)}
                              className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
                            >
                              {rubricExpanded ? 'Hide 8-Factor Rubric' : 'Full 8-Factor Rubric'}
                              {rubricExpanded ? (
                                <ChevronUp className="h-3 w-3" aria-hidden="true" />
                              ) : (
                                <ChevronDown className="h-3 w-3" aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="mt-4 grid grid-cols-4 gap-3 border-y border-white/[0.06] py-3">
                          {(
                            [
                              ['Hook', clip.breakdown.hook],
                              ['Flow', clip.breakdown.flow],
                              ['Engage', clip.breakdown.engagement],
                              ['Trend', clip.breakdown.trend],
                            ] as const
                          ).map(([label, score]) => (
                            <div key={label}>
                              <div className="flex items-center justify-between text-xs">
                                <span className="text-zinc-400">{label}</span>
                                <span className="font-mono font-medium text-white tabular-nums">
                                  {score}
                                </span>
                              </div>
                              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                                <div
                                  className="h-full bg-indigo-400"
                                  style={{ width: `${score}%` }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      <p className="mt-3 line-clamp-2 text-xs leading-relaxed text-zinc-400">
                        “{clip.transcriptExcerpt}”
                      </p>

                      {/* Burned On-Screen Campaign Text Line */}
                      {clip.onScreenText && (
                        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-indigo-500/25 bg-indigo-500/10 px-3 py-1.5 text-xs">
                          <div className="min-w-0">
                            <span className="font-mono text-[10px] uppercase tracking-wider text-indigo-300">
                              On-Screen Text
                              {clip.onScreenTextCategory ? ` · ${clip.onScreenTextCategory}` : ''}
                            </span>
                            <p className="truncate font-medium text-white">“{clip.onScreenText}”</p>
                          </div>
                        </div>
                      )}

                      {/* Automated Campaign Compliance Self-Check */}
                      {(clip.campaignCompliance || project.campaignBrief) && (
                        <div
                          data-testid={`clip-compliance-${clip.id}`}
                          className={`mt-3 rounded-lg border p-2.5 text-xs ${
                            clip.campaignCompliance?.passed
                              ? 'border-emerald-500/30 bg-emerald-500/5'
                              : 'border-amber-500/35 bg-amber-500/5'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => toggleCompliance(clip.id)}
                              className="inline-flex items-center gap-1.5 text-left font-medium text-white"
                            >
                              {clip.campaignCompliance?.passed ? (
                                <ShieldCheck
                                  className="h-3.5 w-3.5 shrink-0 text-emerald-400"
                                  aria-hidden="true"
                                />
                              ) : (
                                <AlertTriangle
                                  className="h-3.5 w-3.5 shrink-0 text-amber-400"
                                  aria-hidden="true"
                                />
                              )}
                              <span>
                                {clip.campaignCompliance
                                  ? clip.campaignCompliance.passed
                                    ? `Campaign Verified (${clip.campaignCompliance.score}% · ${clip.campaignCompliance.passedCount}/${clip.campaignCompliance.totalCount} passed)`
                                    : `Compliance Review (${clip.campaignCompliance.score}%)`
                                  : 'Campaign Rules Pending Verification'}
                              </span>
                              {expandedComplianceIds[clip.id] ? (
                                <ChevronUp className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                              )}
                            </button>

                            <button
                              type="button"
                              disabled={verifyingId === clip.id}
                              onClick={() => void handleVerifyComplianceClick(clip.id)}
                              className="inline-flex items-center gap-1 rounded border border-white/[0.12] bg-[#121216] px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-white/30 hover:text-white disabled:opacity-50"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${verifyingId === clip.id ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              {verifyingId === clip.id ? 'Checking...' : 'Verify & Auto-Fix'}
                            </button>
                          </div>

                          {clip.campaignCompliance && expandedComplianceIds[clip.id] && (
                            <div className="mt-2.5 space-y-1.5 border-t border-white/[0.06] pt-2">
                              {clip.campaignCompliance.checks.map((chk) => (
                                <div
                                  key={chk.id}
                                  className="flex items-start justify-between gap-3 text-[11px]"
                                >
                                  <span className="text-zinc-200">{chk.rule}</span>
                                  <span
                                    className={`text-right font-mono text-[10px] ${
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
                      )}

                      {/* Short Compact AI Clickbait Cover Strip on the Side */}
                      <div
                        data-testid={`clip-cover-strip-${clip.id}`}
                        className="mt-3.5 flex items-center gap-3 rounded-lg border border-white/[0.08] bg-[#09090B] p-2.5"
                      >
                        {clip.coverThumbnailUrl ? (
                          <button
                            type="button"
                            onClick={() => setPreviewCoverClipId(clip.id)}
                            aria-label={`Preview full AI cover for ${clip.title}`}
                            className="group relative aspect-[9/16] w-12 shrink-0 overflow-hidden rounded border border-white/[0.12] bg-black"
                          >
                            <img
                              data-testid={`clip-cover-img-${clip.id}`}
                              key={clip.coverThumbnailUrl}
                              src={clip.coverThumbnailUrl}
                              alt={`AI clickbait cover for ${clip.title}`}
                              className="h-full w-full object-cover transition-transform group-hover:scale-105"
                            />
                            <span className="absolute inset-0 flex items-center justify-center bg-black/50 opacity-0 transition-opacity group-hover:opacity-100">
                              <Maximize2 className="h-3.5 w-3.5 text-white" aria-hidden="true" />
                            </span>
                          </button>
                        ) : (
                          <div className="flex aspect-[9/16] w-12 shrink-0 items-center justify-center rounded border border-dashed border-white/[0.14] bg-[#121216]">
                            <ImageIcon className="h-4 w-4 text-zinc-600" aria-hidden="true" />
                          </div>
                        )}

                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-[11px] font-semibold text-amber-300">
                                Cinematic Cover
                              </span>
                              {clip.coverThumbnailMeta?.episodeBanner && (
                                <span
                                  className="rounded px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-white"
                                  style={{
                                    backgroundColor:
                                      clip.coverThumbnailMeta.bannerColor || '#DC2626',
                                  }}
                                >
                                  {clip.coverThumbnailMeta.episodeBanner}
                                </span>
                              )}
                              {clip.coverThumbnailMeta?.provider && (
                                <span className="font-mono text-[10px] text-emerald-400">
                                  {clip.coverThumbnailMeta.provider === 'gemini-image-edit'
                                    ? 'Gemini Cinema'
                                    : clip.coverThumbnailMeta.provider === 'huggingface-zerogpu' ||
                                        clip.coverThumbnailMeta.provider === 'huggingface' ||
                                        clip.coverThumbnailMeta.provider === 'pollinations-flux'
                                      ? 'AI FLUX'
                                      : 'Studio Cinema'}
                                </span>
                              )}
                            </div>
                            <span className="font-mono text-[10px] text-zinc-400">
                              9:16 Poster · 0.1s intro
                            </span>
                          </div>

                          <p className="mt-0.5 truncate text-[11px] text-zinc-400">
                            {isGeneratingCover
                              ? 'Generating AI artwork from full clip script...'
                              : clip.coverThumbnailMeta?.headline ||
                                'Click thumbnail to inspect fullscreen'}
                          </p>

                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={isGeneratingCover}
                              onClick={() => handleGenerateCoverClick(clip.id)}
                              className="inline-flex items-center gap-1 rounded border border-amber-400/30 bg-amber-400/10 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-400/20 disabled:opacity-50"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${isGeneratingCover ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              {isGeneratingCover
                                ? 'Generating...'
                                : clip.coverThumbnailUrl
                                  ? 'Regenerate'
                                  : 'Generate Cover'}
                            </button>
                            {clip.coverThumbnailUrl && (
                              <button
                                type="button"
                                disabled={downloadingKey === `jpg-${clip.id}`}
                                onClick={() =>
                                  void handleSafeDownload(
                                    `jpg-${clip.id}`,
                                    clip.coverThumbnailUrl!,
                                    buildSafeDownloadFilename(`${clip.title}-cover`, 'jpg')
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded border border-white/[0.08] px-2 py-1 text-[11px] font-medium text-zinc-300 hover:border-white/20 hover:text-white disabled:opacity-50"
                              >
                                <Download className="h-3 w-3 text-amber-300" aria-hidden="true" />
                                {downloadingKey === `jpg-${clip.id}` ? 'Saving...' : 'JPG'}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Dual-Platform SEO & Viral Growth Pack (YouTube Shorts + Instagram Reels + Live Web Research) */}
                      {(() => {
                        const activeSeo = seoOverrides[clip.id] ?? seo;
                        const activeSeoTab = seoTabByClip[clip.id] ?? 'youtube';
                        const isResearchingSeo = Boolean(researchingSeoIds[clip.id]);
                        const seoErr = seoErrorByClip[clip.id];
                        const ig = activeSeo.instagram;
                        const activeFeed =
                          activeSeo.shortsFeed ??
                          computeShortsFeedAndEngagementScore({
                            title: clip.title,
                            seoTitle: activeSeo.seoTitle,
                            hookLine: clip.hookLine,
                            transcriptExcerpt: clip.transcriptExcerpt,
                            onScreenText: clip.onScreenText,
                            durationSec: clip.duration,
                            category: clip.category,
                            viralityScore: displayScore,
                            hookEnabled: clip.hookConfig?.enabled,
                            hookScore: clip.hookConfig?.score,
                            zoomKeyframeCount: clip.editPlan?.dynamicZoomEnabled
                              ? clip.editPlan.zoomKeyframes.length
                              : 0,
                            savedSecondsByCutting: clip.editPlan?.intelligentCuttingEnabled
                              ? clip.editPlan.savedSecondsByCutting
                              : 0,
                            endingCta: clip.editPlan?.endingCta,
                            pinnedComment: activeSeo.pinnedComment,
                            instagramCaption: activeSeo.instagram?.caption,
                            instagramHashtags: activeSeo.instagram?.hashtags,
                            hashtags: activeSeo.hashtags,
                            seoDescription: activeSeo.seoDescription,
                          });
                        return (
                          <div
                            data-testid={`clip-seo-pack-${clip.id}`}
                            className="mt-3 rounded-lg border border-white/[0.08] bg-[#09090B] p-3 text-xs"
                          >
                            <div className="flex flex-col gap-2 border-b border-white/[0.06] pb-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`shrink-0 whitespace-nowrap font-mono text-xs font-bold ${
                                    activeSeo.viralGrade === 'S+' || activeSeo.viralGrade === 'A+'
                                      ? 'text-emerald-400'
                                      : activeSeo.viralGrade === 'A'
                                        ? 'text-indigo-300'
                                        : 'text-amber-300'
                                  }`}
                                >
                                  Viral Potential {activeSeo.viralGrade}
                                  {activeSeo.webResearch?.viralPotentialScore
                                    ? ` (${activeSeo.webResearch.viralPotentialScore})`
                                    : ''}
                                </span>
                                <span className="shrink-0 whitespace-nowrap rounded border border-sky-400/25 bg-sky-400/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wide text-sky-300">
                                  Tier-1: US · CA · UK
                                </span>
                                {activeSeo.webResearch?.engine === 'gemini-web-search' && (
                                  <span className="inline-flex shrink-0 items-center gap-1 rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wide text-emerald-300">
                                    <Globe className="h-2.5 w-2.5" aria-hidden="true" />
                                    Web Researched
                                  </span>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isResearchingSeo}
                                  onClick={() => void handleResearchClipSeo(clip.id)}
                                  className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-sky-400/35 bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                                >
                                  {isResearchingSeo ? (
                                    <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Globe className="h-3 w-3" aria-hidden="true" />
                                  )}
                                  {isResearchingSeo ? 'Researching...' : 'AI Web SEO'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopyText(
                                      `seo-all-${clip.id}`,
                                      formatFullSeoCopyText(activeSeo)
                                    )
                                  }
                                  aria-label={`Copy all SEO metadata for ${clip.title}`}
                                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-white/[0.1] bg-[#121216] px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-white/25 hover:text-white"
                                >
                                  {copiedKey === `seo-all-${clip.id}` ? (
                                    <>
                                      <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                                      Copied
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="h-3 w-3 text-zinc-400" aria-hidden="true" />
                                      Copy All
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>

                            {/* Platform Tabs: YouTube Shorts | Instagram Reels */}
                            <div className="mt-2 flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  setSeoTabByClip((prev) => ({ ...prev, [clip.id]: 'youtube' }))
                                }
                                className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                  activeSeoTab === 'youtube'
                                    ? 'border-rose-400/40 bg-rose-500/15 text-rose-200'
                                    : 'border-white/[0.08] bg-[#121216] text-zinc-400 hover:text-zinc-200'
                                }`}
                              >
                                YouTube Shorts
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setSeoTabByClip((prev) => ({ ...prev, [clip.id]: 'instagram' }))
                                }
                                className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                  activeSeoTab === 'instagram'
                                    ? 'border-fuchsia-400/40 bg-fuchsia-500/15 text-fuchsia-200'
                                    : 'border-white/[0.08] bg-[#121216] text-zinc-400 hover:text-zinc-200'
                                }`}
                              >
                                Instagram Reels
                              </button>
                              {activeSeo.tier1PostingWindow && (
                                <span className="ml-auto hidden truncate text-[10px] text-zinc-500 sm:inline">
                                  {activeSeo.tier1PostingWindow}
                                </span>
                              )}
                            </div>

                            {seoErr && (
                              <p className="mt-1.5 text-[11px] text-rose-300">{seoErr}</p>
                            )}

                            {/* Shorts Feed Score & Retention Telemetry Strip */}
                            <div
                              data-testid={`clip-shorts-feed-${clip.id}`}
                              className="mt-2 rounded-md border border-white/[0.06] bg-[#121216] px-2.5 py-2"
                            >
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums">
                                <span
                                  className={`font-bold ${
                                    activeFeed.shortsFeedScore >= 82
                                      ? 'text-emerald-400'
                                      : activeFeed.shortsFeedScore >= 68
                                        ? 'text-indigo-300'
                                        : 'text-amber-300'
                                  }`}
                                >
                                  Shorts Feed {activeFeed.shortsFeedScore}/100
                                </span>
                                <span className="text-zinc-300">
                                  Stayed ~{activeFeed.viewedVsSwipedEstPct}%
                                </span>
                                <span className="text-zinc-300">
                                  APV ~{activeFeed.expectedApvPct}%
                                </span>
                                <span
                                  className={
                                    activeFeed.loopReadiness === 'high'
                                      ? 'text-emerald-300'
                                      : activeFeed.loopReadiness === 'medium'
                                        ? 'text-sky-300'
                                        : 'text-zinc-400'
                                  }
                                >
                                  Loop: {activeFeed.loopReadiness}
                                </span>
                              </div>
                              {activeFeed.optimizationTips.length > 0 && (
                                <p className="mt-1 text-[10px] leading-snug text-amber-300/90">
                                  Boost tip: {activeFeed.optimizationTips[0]}
                                </p>
                              )}
                            </div>

                            {activeSeoTab === 'youtube' ? (
                              <div className="mt-2 space-y-2">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                      Title (Caption)
                                    </span>
                                    <p className="mt-0.5 whitespace-pre-line text-xs font-medium text-zinc-100">
                                      {activeSeo.seoTitle}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopyText(`seo-title-${clip.id}`, activeSeo.seoTitle)
                                    }
                                    aria-label={`Copy SEO title for ${clip.title}`}
                                    className="shrink-0 rounded p-1 text-zinc-500 hover:bg-white/[0.06] hover:text-white"
                                  >
                                    {copiedKey === `seo-title-${clip.id}` ? (
                                      <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                                    ) : (
                                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                    )}
                                  </button>
                                </div>

                                {activeSeo.platformCaptions && activeSeo.platformCaptions.length > 0 && (
                                  <div className="space-y-1.5 rounded-md border border-indigo-500/20 bg-[#121216] p-2">
                                    <span className="block text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
                                      Platform-Specific Compliant Captions
                                    </span>
                                    {activeSeo.platformCaptions.map((variant, vIdx) => (
                                      <div
                                        key={`${variant.platform}-${vIdx}`}
                                        className="flex items-start justify-between gap-2 border-t border-white/[0.05] pt-1.5 first:border-0 first:pt-0"
                                      >
                                        <div className="min-w-0">
                                          <span className="text-[10px] font-semibold text-emerald-300">
                                            {variant.platform}
                                            {variant.requiredHandles.length > 0
                                              ? ` (${variant.requiredHandles.join(', ')})`
                                              : ''}
                                          </span>
                                          <p className="mt-0.5 whitespace-pre-line text-[11px] leading-snug text-zinc-200">
                                            {variant.caption}
                                          </p>
                                        </div>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleCopyText(
                                              `plat-cap-${clip.id}-${vIdx}`,
                                              variant.caption
                                            )
                                          }
                                          aria-label={`Copy ${variant.platform} caption for ${clip.title}`}
                                          className="shrink-0 rounded p-1 text-zinc-400 hover:bg-white/[0.06] hover:text-white"
                                        >
                                          {copiedKey === `plat-cap-${clip.id}-${vIdx}` ? (
                                            <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                                          ) : (
                                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                          )}
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                )}

                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                      {project.campaignBrief?.exactCaptionRequired
                                        ? 'Required Caption / Description (Exact Copy)'
                                        : 'Description'}
                                    </span>
                                    <p
                                      className={`mt-0.5 whitespace-pre-line text-[11px] leading-relaxed ${
                                        project.campaignBrief?.exactCaptionRequired
                                          ? 'text-zinc-200'
                                          : 'line-clamp-3 text-zinc-400'
                                      }`}
                                    >
                                      {activeSeo.seoDescription}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopyText(
                                        `seo-desc-${clip.id}`,
                                        activeSeo.seoDescription
                                      )
                                    }
                                    aria-label={`Copy SEO description for ${clip.title}`}
                                    className="shrink-0 rounded p-1 text-zinc-500 hover:bg-white/[0.06] hover:text-white"
                                  >
                                    {copiedKey === `seo-desc-${clip.id}` ? (
                                      <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                                    ) : (
                                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                    )}
                                  </button>
                                </div>

                                {activeSeo.pinnedComment && (
                                  <div className="flex items-start justify-between gap-2 rounded-md border border-amber-400/20 bg-amber-500/[0.06] p-2">
                                    <div className="min-w-0">
                                      <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                                        Pinned Comment Catalyst (Post in 1st Hour)
                                      </span>
                                      <p className="mt-0.5 text-[11px] leading-snug text-zinc-100">
                                        {activeSeo.pinnedComment}
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleCopyText(
                                          `pinned-comment-${clip.id}`,
                                          activeSeo.pinnedComment || ''
                                        )
                                      }
                                      aria-label={`Copy pinned comment for ${clip.title}`}
                                      className="shrink-0 rounded p-1 text-amber-200/80 hover:bg-white/[0.08] hover:text-white"
                                    >
                                      {copiedKey === `pinned-comment-${clip.id}` ? (
                                        <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                                      ) : (
                                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                      )}
                                    </button>
                                  </div>
                                )}

                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                      YT Tags &amp; Hashtags
                                    </span>
                                    <p className="mt-0.5 truncate text-[11px] text-zinc-400">
                                      {activeSeo.seoTags.join(', ')}
                                    </p>
                                    <p className="mt-0.5 truncate font-mono text-[11px] text-indigo-300/90">
                                      {activeSeo.hashtags.join(' ')}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopyText(
                                        `seo-tags-${clip.id}`,
                                        `${activeSeo.seoTags.join(', ')}\n${activeSeo.hashtags.join(' ')}`
                                      )
                                    }
                                    aria-label={`Copy SEO tags for ${clip.title}`}
                                    className="shrink-0 rounded p-1 text-zinc-500 hover:bg-white/[0.06] hover:text-white"
                                  >
                                    {copiedKey === `seo-tags-${clip.id}` ? (
                                      <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                                    ) : (
                                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                    )}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="mt-2 space-y-2">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="text-[10px] font-semibold uppercase tracking-wider text-fuchsia-300/90">
                                      IG Reels Hook (First 125 Chars)
                                    </span>
                                    <p className="mt-0.5 text-xs font-medium text-zinc-100">
                                      {ig?.captionHook || activeSeo.seoTitle}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopyText(
                                        `ig-cap-${clip.id}`,
                                        ig?.caption || activeSeo.seoDescription
                                      )
                                    }
                                    aria-label={`Copy Instagram caption for ${clip.title}`}
                                    className="shrink-0 rounded p-1 text-zinc-500 hover:bg-white/[0.06] hover:text-white"
                                  >
                                    {copiedKey === `ig-cap-${clip.id}` ? (
                                      <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                                    ) : (
                                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                    )}
                                  </button>
                                </div>
                                <div>
                                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                    Full IG Caption (Search-Indexed + DM Share/Save CTA)
                                  </span>
                                  <p className="mt-0.5 whitespace-pre-line text-[11px] leading-relaxed text-zinc-300">
                                    {ig?.caption || activeSeo.seoDescription}
                                  </p>
                                </div>
                                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                  <div>
                                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                      IG Search Keywords
                                    </span>
                                    <p className="mt-0.5 text-[11px] text-zinc-400">
                                      {(ig?.keywords ?? activeSeo.seoTags.slice(0, 6)).join(', ')}
                                    </p>
                                  </div>
                                  <div>
                                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                      Clean Niche Hashtags (3–5)
                                    </span>
                                    <p className="mt-0.5 font-mono text-[11px] text-fuchsia-300/90">
                                      {(ig?.hashtags ?? activeSeo.hashtags.slice(0, 4)).join(' ')}
                                    </p>
                                  </div>
                                </div>
                                {activeSeo.engagementTriggers && (
                                  <div className="rounded border border-fuchsia-400/20 bg-fuchsia-500/[0.06] px-2 py-1.5 text-[10px] leading-snug text-zinc-300 space-y-0.5">
                                    <p>
                                      <span className="font-semibold text-fuchsia-300">DM Send Cue:</span>{' '}
                                      {activeSeo.engagementTriggers.dmSharePrompt}
                                    </p>
                                    <p>
                                      <span className="font-semibold text-fuchsia-300">Save Cue:</span>{' '}
                                      {activeSeo.engagementTriggers.savePrompt}
                                    </p>
                                  </div>
                                )}
                                {ig?.audioTip && (
                                  <p className="rounded border border-white/[0.06] bg-[#121216] px-2 py-1 text-[10px] text-zinc-400">
                                    Audio Tip: {ig.audioTip}
                                  </p>
                                )}
                              </div>
                            )}

                            {/* Grounded Web Trend Insights & Citations */}
                            {activeSeo.webResearch &&
                              (activeSeo.webResearch.trendInsights.length > 0 ||
                                activeSeo.webResearch.sources.length > 0) && (
                                <div className="mt-2.5 space-y-1.5 border-t border-white/[0.06] pt-2">
                                  {activeSeo.webResearch.trendInsights.length > 0 && (
                                    <div className="space-y-0.5">
                                      <span className="text-[10px] font-semibold uppercase tracking-wider text-sky-300">
                                        Live Trend Research Insights
                                      </span>
                                      <ul className="list-disc space-y-0.5 pl-4 text-[10px] text-zinc-400">
                                        {activeSeo.webResearch.trendInsights.map((ins, i) => (
                                          <li key={i}>{ins}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}
                                  {activeSeo.webResearch.sources.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5">
                                      {activeSeo.webResearch.sources.slice(0, 5).map((src, i) => (
                                        <a
                                          key={i}
                                          href={src.url}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="max-w-[200px] truncate rounded border border-sky-400/20 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-sky-500/20"
                                        >
                                          {src.title || src.url.replace(/^https?:\/\//, '')}
                                        </a>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                          </div>
                        );
                      })()}
                    </div>

                    {/* Clean Non-Duplicate Action Bar */}
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onEditClip(clip.id)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-2 text-xs font-semibold text-[#09090B] whitespace-nowrap transition-colors hover:bg-zinc-200"
                        >
                          <Scissors className="h-3.5 w-3.5" aria-hidden="true" />
                          Edit Reel
                        </button>

                        {clip.renderedVideoUrl ? (
                          <button
                            type="button"
                            disabled={downloadingKey === `mp4-${clip.id}`}
                            onClick={() =>
                              void handleSafeDownload(
                                `mp4-${clip.id}`,
                                clip.renderedVideoUrl!,
                                buildSafeDownloadFilename(clip.title, 'mp4')
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 whitespace-nowrap hover:bg-emerald-500/20 disabled:opacity-60"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            {downloadingKey === `mp4-${clip.id}` ? 'Saving MP4...' : 'Reel MP4'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(clipJob) || renderingId === clip.id}
                            onClick={() => handleQuickRender(clip.id)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] px-3 py-2 text-xs font-medium text-white whitespace-nowrap hover:bg-white/[0.06] disabled:opacity-50"
                          >
                            <Film className="h-3.5 w-3.5" aria-hidden="true" />
                            {clipJob ? `Rendering ${clipJob.progress}%` : 'Export MP4'}
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={downloadingKey === `srt-${clip.id}`}
                          onClick={() =>
                            void handleSafeDownload(
                              `srt-${clip.id}`,
                              `/api/clips/${encodeURIComponent(clip.id)}/subtitles?format=srt`,
                              buildSafeDownloadFilename(clip.title, 'srt')
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] px-3 py-2 text-xs font-medium text-zinc-300 whitespace-nowrap hover:border-white/20 hover:text-white disabled:opacity-50"
                        >
                          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                          {downloadingKey === `srt-${clip.id}` ? 'Saving...' : 'SRT'}
                        </button>
                      </div>

                      <button
                        type="button"
                        aria-label={`Delete clip ${clip.title}`}
                        onClick={() => void handleDeleteClipClick(clip.id)}
                        className="rounded-lg p-2 text-zinc-500 hover:bg-white/[0.05] hover:text-red-400"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </section>

        {/* Right Column: Searchable Stream Transcript with English Pronunciation */}
        <aside className="lg:col-span-4">
          <div className="sticky top-20 rounded-xl border border-white/[0.08] bg-[#121216] p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-white">Stream Transcript</h2>
              <span className="font-mono text-xs text-zinc-500 tabular-nums">
                {project.transcript.length.toLocaleString()} cues
              </span>
            </div>

            <div
              role="group"
              aria-label="Stream transcript pronunciation mode"
              className="mt-3 grid grid-cols-3 gap-1 rounded-lg border border-white/[0.08] bg-[#09090B] p-1"
            >
              {(
                [
                  ['pronounce', 'EN Pronounce'],
                  ['original', 'Original'],
                  ['both', 'EN + Orig'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setTranscriptDisplayMode(mode)}
                  className={`rounded-md px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    transcriptDisplayMode === mode
                      ? 'bg-zinc-800 text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative mt-3">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500"
                aria-hidden="true"
              />
              <label htmlFor="transcript-search" className="sr-only">
                Search transcript
              </label>
              <input
                id="transcript-search"
                type="search"
                value={transcriptQuery}
                onChange={(e) => {
                  setTranscriptQuery(e.target.value);
                  setTranscriptLimit(120);
                }}
                placeholder="Search pronunciation or original..."
                className="w-full rounded-lg border border-white/[0.08] bg-[#09090B] py-2 pl-8 pr-3 text-xs text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="mt-4 max-h-[600px] space-y-4 overflow-y-auto pr-1">
              {filteredTranscript.length === 0 ? (
                <p className="py-8 text-center text-xs text-zinc-500">
                  No matching transcript lines.
                </p>
              ) : (
                <>
                  {visibleTranscript.map((seg) => {
                    const roman =
                      seg.romanizedText?.trim() || transliterateToEnglishPronunciation(seg.text);
                    const differs = roman.toLowerCase() !== seg.text.trim().toLowerCase();

                    return (
                      <div key={seg.id} className="border-b border-white/[0.05] pb-3 last:border-0">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-medium text-indigo-400">{seg.speaker}</span>
                          <span className="font-mono text-zinc-500 tabular-nums">
                            {formatTimecode(seg.start)} – {formatTimecode(seg.end)}
                          </span>
                        </div>
                        {transcriptDisplayMode === 'original' ? (
                          <p className="mt-1 text-xs leading-relaxed text-zinc-200">{seg.text}</p>
                        ) : transcriptDisplayMode === 'pronounce' ? (
                          <p className="mt-1 text-xs leading-relaxed text-zinc-200">{roman}</p>
                        ) : (
                          <>
                            <p className="mt-1 text-xs font-medium leading-relaxed text-zinc-100">
                              {roman}
                            </p>
                            {differs && (
                              <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">
                                {seg.text}
                              </p>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                  {filteredTranscript.length > visibleTranscript.length && (
                    <button
                      type="button"
                      onClick={() => setTranscriptLimit((n) => n + 150)}
                      className="w-full rounded-lg border border-white/[0.08] bg-[#09090B] py-2 text-xs font-medium text-zinc-300 transition-colors hover:border-white/20 hover:text-white"
                    >
                      Load 150 more ({(filteredTranscript.length - visibleTranscript.length).toLocaleString()} remaining)
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </aside>
      </div>

      {/* Full-Size AI Clickbait Cover Preview Lightbox */}
      {(() => {
        const modalClip = previewCoverClipId
          ? sortedClips.find((c) => c.id === previewCoverClipId)
          : null;
        if (!modalClip || !modalClip.coverThumbnailUrl) return null;
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`AI Clickbait Cover preview for ${modalClip.title}`}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
            onClick={() => setPreviewCoverClipId(null)}
          >
            <div
              className="w-full max-w-md rounded-2xl border border-white/[0.12] bg-[#121216] p-4 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-3 pb-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-white">{modalClip.title}</p>
                  <p className="truncate font-mono text-[11px] text-zinc-400">
                    {modalClip.coverThumbnailMeta?.model || 'AI Clickbait Cover'}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close cover preview"
                  onClick={() => setPreviewCoverClipId(null)}
                  className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/[0.08] hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
              <div className="mx-auto aspect-[9/16] max-h-[65vh] overflow-hidden rounded-xl border border-white/[0.1] bg-black">
                <img
                  src={modalClip.coverThumbnailUrl}
                  alt={`Full AI cover for ${modalClip.title}`}
                  className="h-full w-full object-contain"
                />
              </div>
              {modalClip.coverThumbnailMeta?.prompt && (
                <p className="mt-3 line-clamp-3 text-[11px] leading-relaxed text-zinc-400">
                  {modalClip.coverThumbnailMeta.prompt}
                </p>
              )}
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={Boolean(generatingCoverIds[modalClip.id])}
                  onClick={() => void handleGenerateCoverClick(modalClip.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/35 bg-amber-400/10 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-400/20 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${generatingCoverIds[modalClip.id] ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  Regenerate
                </button>
                <button
                  type="button"
                  disabled={downloadingKey === `modal-jpg-${modalClip.id}`}
                  onClick={() =>
                    void handleSafeDownload(
                      `modal-jpg-${modalClip.id}`,
                      modalClip.coverThumbnailUrl!,
                      buildSafeDownloadFilename(`${modalClip.title}-cover`, 'jpg')
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-zinc-200 disabled:opacity-60"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  {downloadingKey === `modal-jpg-${modalClip.id}` ? 'Saving JPG...' : 'Download JPG'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </main>
  );
}
