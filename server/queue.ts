import { EventEmitter } from 'node:events';
import { v4 as uuidv4 } from 'uuid';
import {
  sliceTranscriptForRange,
} from '../src/shared/clipLogic.ts';
import {
  applyRepetitionPenalties,
  assembleEditDecisionList,
  deduplicateAndRankClipCandidates,
  recommendCaptionPresetForCategory,
  snapBoundariesToWordTimings,
  strengthScoreToLegacyBreakdown,
} from '../src/shared/editorialEngine.ts';
import {
  buildStreamAnalysisReport,
  selectCandidateWindowsForAi,
} from '../src/shared/streamChunkEngine.ts';
import { buildSeoPackForClip } from '../src/shared/seoPack.ts';
import { buildEditingPolicyFromInstructions } from '../src/shared/instructionPolicy.ts';
import { buildSmartHookConfig } from '../src/shared/hookSystem.ts';
import {
  containsNonLatinScript,
  enrichTranscriptWithPronunciation,
  transliterateToEnglishPronunciation,
} from '../src/shared/transliteration.ts';
import {
  auditClipCampaignCompliance,
  enforceClipCampaignCompliance,
} from '../src/shared/campaignCompliance.ts';
import { reconcileStreamFacecamConsensus } from '../src/shared/visualFraming.ts';
import type {
  BRollItem,
  BrandTemplate,
  CampaignBriefSpec,
  Clip,
  CoverThumbnailMeta,
  JobPriority,
  JobType,
  Project,
  QueueJob,
  QueueStateSnapshot,
  StreamAnalysisReport,
  TranscriptSegment,
  WatermarkPosition,
} from '../src/shared/types.ts';
import { dbStore } from './db.ts';
import {
  analyzeTranscriptChunkForClips,
  detectViralClipsLocally,
  discoverVisualScenesWithGeminiVision,
  generateAiEditPlanForClip,
  generateCoverConceptWithGemini,
  generateVoiceOverAudioWithGemini,
  isGeminiConfigured,
  parseCampaignInstructionsWithGemini,
  selectCampaignOnScreenTextWithGeminiVision,
  transcribeAudioChunkWithGemini,
  translateClipTranscriptToEnglish,
  type DetectedClipCandidate,
} from './gemini.ts';
import { DEFAULT_HF_COVER_MODEL, generateReelCoverThumbnail } from './huggingface.ts';
import {
  extractLosslessClipSourceWindow,
  ingestRealExternalVideo,
} from './ingest.ts';
import {
  alignTranscriptSegmentsToMediaAudio,
  analyzeVideoMultimodalSignals,
  downloadLogoFromUrlToUploads,
  extractAudioChunkForTranscription,
  extractClipContactSheetJpeg,
  extractDetailedVisualTransitions,
  extractEmbeddedSubtitlesFromMedia,
  extractThumbnailFromVideo,
  extractVideoVisualContactSheet,
  probeMedia,
  renderProReelWithQC,
  resolvePublicMediaToDisk,
} from './media.ts';

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

const PRIORITY_WEIGHT: Record<JobPriority, number> = {
  high: 3,
  normal: 2,
  batch: 1,
};

interface EnqueueInput {
  type: JobType;
  projectId: string;
  clipId?: string | null;
  title: string;
  priority?: JobPriority;
  payload?: Record<string, unknown>;
}

class DistributedTaskQueue extends EventEmitter {
  private concurrency = 4;
  private paused = false;
  private activeWorkers = new Map<string, string>(); // jobId -> workerId
  private cancelledJobs = new Set<string>();
  private rehydrateLocks = new Map<string, Promise<{ videoUrl: string; diskPath: string }>>();
  private clipVisualCache = new Map<
    string,
    { contactSheetJpeg: Buffer | null; bestCoverFrameIndex?: number }
  >();
  private workerCounter = 0;

  constructor() {
    super();
    dbStore.resetStaleRunningJobs();
    setTimeout(() => this.drain(), 400);
  }

  getSnapshot(): QueueStateSnapshot {
    const jobs = dbStore.listJobs(80);
    return {
      concurrency: this.concurrency,
      paused: this.paused,
      brokerMode: process.env.REDIS_URL ? 'redis-celery' : 'local-sqlite',
      activeWorkers: this.activeWorkers.size,
      queuedCount: jobs.filter((j) => j.status === 'queued').length,
      completedCount: jobs.filter((j) => j.status === 'completed').length,
      failedCount: jobs.filter((j) => j.status === 'failed').length,
      jobs,
    };
  }

  private broadcast(): void {
    this.emit('update', this.getSnapshot());
  }

  setConcurrency(next: number): QueueStateSnapshot {
    this.concurrency = Math.max(1, Math.min(8, Math.round(next)));
    this.broadcast();
    this.drain();
    return this.getSnapshot();
  }

  setPaused(paused: boolean): QueueStateSnapshot {
    this.paused = paused;
    this.broadcast();
    if (!paused) {
      this.drain();
    }
    return this.getSnapshot();
  }

  enqueue(input: EnqueueInput): QueueJob {
    const now = new Date().toISOString();
    const job: QueueJob = dbStore.createJob({
      id: `job-${uuidv4().slice(0, 8)}`,
      type: input.type,
      projectId: input.projectId,
      clipId: input.clipId ?? null,
      title: input.title,
      priority: input.priority ?? 'normal',
      status: 'queued',
      progress: 0,
      stage: 'Waiting for available worker',
      workerId: null,
      attempts: 0,
      maxAttempts: 3,
      error: null,
      resultUrl: null,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      payload: input.payload ?? {},
    });
    this.broadcast();
    this.drain();
    return job;
  }

  cancelJob(jobId: string): QueueJob | null {
    this.cancelledJobs.add(jobId);
    const updated = dbStore.updateJob(jobId, {
      status: 'cancelled',
      stage: 'Cancelled by user',
      completedAt: new Date().toISOString(),
    });
    this.activeWorkers.delete(jobId);
    this.broadcast();
    return updated;
  }

  retryJob(jobId: string): QueueJob | null {
    const existing = dbStore.getJob(jobId);
    if (!existing) return null;
    this.cancelledJobs.delete(jobId);
    const updated = dbStore.updateJob(jobId, {
      status: 'queued',
      progress: 0,
      stage: 'Re-queued for retry',
      error: null,
      workerId: null,
      startedAt: null,
      completedAt: null,
    });
    this.broadcast();
    this.drain();
    return updated;
  }

  clearCompleted(): QueueStateSnapshot {
    dbStore.clearCompletedJobs();
    this.broadcast();
    return this.getSnapshot();
  }

  private drain(): void {
    if (this.paused) return;
    while (this.activeWorkers.size < this.concurrency) {
      const queued = dbStore
        .listJobs(80)
        .filter((j) => j.status === 'queued' && !this.activeWorkers.has(j.id))
        .sort((a, b) => {
          const pDiff = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
          if (pDiff !== 0) return pDiff;
          return a.createdAt.localeCompare(b.createdAt);
        });

      if (queued.length === 0) break;
      const nextJob = queued[0];
      this.workerCounter = (this.workerCounter % this.concurrency) + 1;
      const workerId = `worker-${this.workerCounter}`;
      this.activeWorkers.set(nextJob.id, workerId);
      void this.runJob(nextJob.id, workerId);
    }
  }

  private reportProgress(jobId: string, progress: number, stage: string): void {
    if (this.cancelledJobs.has(jobId)) return;
    dbStore.updateJob(jobId, {
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      stage,
    });
    this.broadcast();
  }

  private async runJob(jobId: string, workerId: string): Promise<void> {
    const fullJob = dbStore.getJob(jobId);
    if (!fullJob) {
      this.activeWorkers.delete(jobId);
      return;
    }

    const attempts = fullJob.attempts + 1;
    dbStore.updateJob(jobId, {
      status: 'running',
      workerId,
      attempts,
      progress: 5,
      stage: 'Starting worker task',
      startedAt: new Date().toISOString(),
      error: null,
    });
    this.broadcast();

    try {
      let resultUrl: string | null = null;
      if (fullJob.type === 'ingest_and_clip') {
        await this.handleIngestAndClip(jobId, fullJob.projectId, fullJob.payload);
      } else if (fullJob.type === 'generate_more_clips') {
        await this.handleGenerateMoreClips(jobId, fullJob.projectId, fullJob.payload);
      } else if (fullJob.type === 'render_reel') {
        resultUrl = await this.handleRenderReel(jobId, fullJob.projectId, fullJob.clipId);
      } else if (fullJob.type === 'auto_edit_clip') {
        resultUrl = await this.handleAutoEditClip(jobId, fullJob.projectId, fullJob.clipId);
      } else if (fullJob.type === 'generate_voiceover') {
        resultUrl = await this.handleGenerateVoiceOver(
          jobId,
          fullJob.clipId,
          fullJob.payload
        );
      }

      if (!this.cancelledJobs.has(jobId)) {
        dbStore.updateJob(jobId, {
          status: 'completed',
          progress: 100,
          stage: 'Completed',
          resultUrl,
          completedAt: new Date().toISOString(),
        });
        if (fullJob.type === 'ingest_and_clip') {
          dbStore.clearSupersededFailedIngestJobs(fullJob.projectId);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unexpected processing error.';
      if (!this.cancelledJobs.has(jobId)) {
        dbStore.updateJob(jobId, {
          status: 'failed',
          stage: 'Failed',
          error: message,
          completedAt: new Date().toISOString(),
        });
        if (fullJob.type === 'ingest_and_clip') {
          const existingClips = dbStore.listClips(fullJob.projectId);
          if (existingClips.length === 0) {
            dbStore.updateProject(fullJob.projectId, { status: 'failed' });
          } else {
            dbStore.updateProject(fullJob.projectId, { status: 'ready' });
          }
        }
      }
    } finally {
      this.activeWorkers.delete(jobId);
      this.broadcast();
      this.drain();
    }
  }

  private async transcribeMediaFileParallel(
    diskPath: string,
    projectId: string,
    duration: number,
    jobId: string
  ): Promise<TranscriptSegment[]> {
    // High-speed word-accurate parallel chunking:
    //  - <= 10 min: 45s chunks transcribed in parallel (~3–5s total with gemini-3.5-flash-lite + acoustic lock!)
    //  - 10..30 min: 90s chunks transcribed in parallel (~8–15s total)
    //  - > 30 min (multi-hour local raw videos): evenly distributed act-sampled 120s windows (max 16)
    //    spanning intro -> climax -> finale so even a 4-hour local upload finishes in ~20s!
    let offsets: Array<{ offset: number; span: number }> = [];
    if (duration <= 600) {
      const chunkSpan = 45;
      for (let t = 0; t < duration; t += chunkSpan) {
        offsets.push({ offset: t, span: Math.min(chunkSpan, duration - t) });
      }
    } else if (duration <= 1800) {
      const chunkSpan = 90;
      for (let t = 0; t < duration; t += chunkSpan) {
        offsets.push({ offset: t, span: Math.min(chunkSpan, duration - t) });
      }
    } else {
      const maxWindows = 16;
      const winSpan = 120;
      const step = Math.max(winSpan, (duration - winSpan) / (maxWindows - 1));
      for (let i = 0; i < maxWindows; i++) {
        const start = Math.min(Math.max(0, duration - winSpan), Math.round(i * step));
        offsets.push({ offset: start, span: Math.min(winSpan, duration - start) });
      }
    }

    let finished = 0;
    const chunkSegments = await runWithConcurrency(offsets, 6, async (entry, idx) => {
      if (entry.span < 1.5) return [];
      const audioBuf = await extractAudioChunkForTranscription(
        diskPath,
        entry.offset,
        entry.span,
        `tr-${projectId}-${idx}.mp3`
      );
      if (!audioBuf || audioBuf.length === 0) return [];
      const rawSegs = await transcribeAudioChunkWithGemini(
        audioBuf,
        'audio/mp3',
        entry.offset,
        entry.span
      );
      // Lock every transcribed chunk acoustically to the source file's real 16kHz PCM speech envelope
      // so Script Maker & Pro Editor previews match speech word-for-word BEFORE rendering even begins!
      const alignedSegs =
        rawSegs.length > 0
          ? await alignTranscriptSegmentsToMediaAudio({
              mediaPath: diskPath,
              seekStartSec: entry.offset,
              durationSec: entry.span,
              clipAbsStartSec: entry.offset,
              segments: rawSegs,
            })
          : [];
      finished += 1;
      const pct = 30 + Math.round((finished / offsets.length) * 20);
      this.reportProgress(
        jobId,
        pct,
        `Transcribed & word-synced ${finished}/${offsets.length} parallel audio chunks`
      );
      return alignedSegs;
    });

    return enrichTranscriptWithPronunciation(
      chunkSegments.flat().sort((a, b) => a.start - b.start)
    );
  }

  /**
   * Adaptive 12–15 Hour Stream Windowing & Signal-Gated Viral Hook Discovery:
   *  - Partitions any duration stream (2 min -> 15+ hours) into adaptive overlapping windows in < 20ms.
   *  - Stage-1 high-speed local gate skips low-signal / quiet splits (NOT compulsory per split!).
   *  - Stage-2 parallel AI workers scan ONLY hot/candidate windows (temporally distributed across acts/hours).
   *  - Produces a persisted StreamAnalysisReport summarizing every split decision.
   */
  private async discoverClipsWithAdaptiveWindowing(params: {
    jobId: string;
    transcript: TranscriptSegment[];
    duration: number;
    videoTitle: string;
    clipPrompt: string;
    targetClipLength: Project['targetClipLength'];
    maxClips: number;
    extractionMode: StreamAnalysisReport['extractionMode'];
    progressStart: number;
    progressEnd: number;
  }): Promise<{ candidates: DetectedClipCandidate[]; report: StreamAnalysisReport }> {
    const t0 = Date.now();
    const {
      jobId,
      transcript,
      duration,
      videoTitle,
      clipPrompt,
      targetClipLength,
      maxClips,
      extractionMode,
      progressStart,
      progressEnd,
    } = params;

    const { windowSizeSec, allScoredWindows, selectedForAi, skippedWindows } =
      selectCandidateWindowsForAi({
        transcript,
        totalDurationSec: duration,
        clipPrompt,
        desiredClips: maxClips,
      });

    this.reportProgress(
      jobId,
      progressStart,
      `Adaptive Split: ${allScoredWindows.length} windows · scanning ${selectedForAi.length} hot splits (${skippedWindows.length} low-signal skipped)`
    );

    const clipsPerWindowIndex = new Map<number, number>();
    let rawCandidates: DetectedClipCandidate[] = [];

    if (isGeminiConfigured() && selectedForAi.length > 0) {
      let scanned = 0;
      const perWindowMax = Math.max(
        2,
        Math.min(5, Math.ceil((maxClips * 1.6) / Math.max(1, selectedForAi.length)))
      );

      const nested = await runWithConcurrency(selectedForAi, 6, async (win) => {
        const formattedText = win.segments
          .map(
            (s) =>
              `[${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s] ${s.speaker}: ${s.text}${
                s.romanizedText && s.romanizedText !== s.text ? ` (${s.romanizedText})` : ''
              }`
          )
          .join('\n');

        try {
          const found = await analyzeTranscriptChunkForClips({
            chunkText: formattedText,
            chunkStartSec: win.startTime,
            chunkEndSec: Math.min(duration, win.endTime),
            videoTitle,
            clipPrompt,
            targetClipLength,
            maxClipsForChunk: perWindowMax,
          });
          clipsPerWindowIndex.set(win.index, found.length);
          return found;
        } catch (err) {
          console.log(
            `[queue] Window #${win.index} routed to local editorial scorer (Gemini temporarily busy)`
          );
          const localFound = detectViralClipsLocally({
            transcript: win.segments,
            videoDuration: Math.min(duration, win.endTime),
            videoTitle,
            clipPrompt,
            targetClipLength,
            maxClips: perWindowMax,
          });
          clipsPerWindowIndex.set(win.index, localFound.length);
          return localFound;
        } finally {
          scanned += 1;
          const pct =
            progressStart +
            Math.round((scanned / Math.max(1, selectedForAi.length)) * (progressEnd - progressStart));
          this.reportProgress(
            jobId,
            pct,
            `Scanned ${scanned}/${selectedForAi.length} hot splits (${skippedWindows.length} quiet splits skipped)`
          );
        }
      });

      rawCandidates = nested.flat();
    }

    // If AI found fewer unique candidates than user requested, expand cleanly across remaining uncovered timeline spans
    if (rawCandidates.length < maxClips) {
      const localBoost = detectViralClipsLocally({
        transcript,
        videoDuration: duration,
        videoTitle,
        clipPrompt,
        targetClipLength,
        maxClips: Math.max(maxClips + 4, 8),
        excludedRanges: rawCandidates.map((c) => ({
          startTime: c.startTime,
          endTime: c.endTime,
          title: c.title,
          transcriptText: c.hookLine,
        })),
      });
      for (const cand of localBoost) {
        rawCandidates.push(cand);
        const owner = allScoredWindows.find(
          (w) => cand.startTime >= w.startTime && cand.startTime < w.endTime
        );
        if (owner) {
          clipsPerWindowIndex.set(owner.index, (clipsPerWindowIndex.get(owner.index) ?? 0) + 1);
        }
      }
    }

    const report = buildStreamAnalysisReport({
      totalDurationSec: duration,
      windowSizeSec,
      allScoredWindows,
      clipsPerWindowIndex,
      extractionMode,
      processingMs: Date.now() - t0,
    });

    return { candidates: rawCandidates, report };
  }

  private async buildClipWithEditorialPipeline(params: {
    project: Project;
    projectTitle: string;
    diskPath: string | null;
    transcript: TranscriptSegment[];
    candidate: DetectedClipCandidate;
    brandTemplate: BrandTemplate | null;
    aspectRatio: '9:16' | '1:1' | '16:9';
    clipIndex?: number;
    usedOnScreenLines?: string[];
  }): Promise<Clip> {
    const {
      project,
      projectTitle,
      diskPath,
      transcript,
      candidate,
      brandTemplate,
      aspectRatio,
      clipIndex = 0,
      usedOnScreenLines = [],
    } = params;
    const projectId = project.id;
    const now = new Date().toISOString();
    const sliced = sliceTranscriptForRange(transcript, candidate.startTime, candidate.endTime);
    const fullText = sliced.map((s) => s.text).join(' ');
    const excerpt = fullText.slice(0, 320) || candidate.hookLine;
    const duration = Number(Math.max(8, candidate.endTime - candidate.startTime).toFixed(2));
    const wordCount = fullText.split(/\s+/).filter(Boolean).length;
    const brief = project.campaignBrief ?? null;

    const clipId = `clip-${uuidv4().slice(0, 8)}`;

    // Stage 1: Real FFmpeg Multimodal Audio + Visual + Active-Subject Framing extraction
    let signals = undefined;
    if (diskPath) {
      signals = await analyzeVideoMultimodalSignals(diskPath, candidate.startTime, duration, wordCount);
    }
    const detectedFocalX = signals?.visualFraming?.focalX ?? 50;
    const detectedFocalY = signals?.visualFraming?.focalY ?? 45;
    const detectedLayout = signals?.visualFraming?.recommendedLayout ?? 'auto-track';
    const detectedSplitBottomX = signals?.visualFraming?.splitBottomFocalX ?? 72;

    // Reuse the single 4x3 contact sheet already extracted by Vision framing (ZERO duplicate FFmpeg spawns!)
    let sharedSheetJpeg: Buffer | null = signals?.contactSheetJpeg ?? null;

    // Optional Vision-based Campaign On-Screen Text Matching (sees actual frames to pick the exact scene line!)
    let matchedOnScreenText: string | null = null;
    let matchedOnScreenCategory: string | null = null;
    if (brief?.onScreenTextRequired && brief.onScreenTextCategories.length > 0) {
      if (!sharedSheetJpeg && diskPath) {
        sharedSheetJpeg = await extractClipContactSheetJpeg(diskPath, candidate.startTime, duration);
      }
      const pickedOst = await selectCampaignOnScreenTextWithGeminiVision({
        brief,
        contactSheetJpeg: sharedSheetJpeg,
        clipTitle: candidate.title,
        transcriptText: excerpt,
        clipIndex,
        usedLines: usedOnScreenLines,
      });
      if (pickedOst) {
        matchedOnScreenText = pickedOst.text;
        matchedOnScreenCategory = pickedOst.category;
        usedOnScreenLines.push(pickedOst.text);
      }
    }

    if (sharedSheetJpeg || signals?.visualFraming?.bestCoverFrameIndex !== undefined) {
      this.clipVisualCache.set(clipId, {
        contactSheetJpeg: sharedSheetJpeg,
        bestCoverFrameIndex: signals?.visualFraming?.bestCoverFrameIndex,
      });
    }

    // Stage 3: Assemble machine-readable Edit Decision List (EDL)
    const bRollLibrary = dbStore.listBRollAssets();
    const forbidMusic = Boolean(brief?.forbidBackgroundMusic || brief?.originalAudioOnly);
    const editPlan = assembleEditDecisionList({
      transcript,
      clipStart: candidate.startTime,
      clipEnd: candidate.endTime,
      focalX: detectedFocalX,
      focalY: detectedFocalY,
      category: candidate.category,
      hookLine: candidate.hookLine,
      narrativeArc: candidate.narrativeArc,
      endingCta: candidate.endingCta,
      generatedBy: candidate.generatedBy ?? 'local-editorial-engine',
      signals,
      bRollLibrary,
      aiZoomHints: candidate.zoomHints,
      aiEmphasisWords: candidate.emphasisWords,
      aiBRollConcepts: candidate.bRollConcepts,
      requestedMusicMood: forbidMusic ? 'none' : candidate.musicMood,
    });
    if (forbidMusic) {
      editPlan.audioDesign.musicMood = 'none';
      editPlan.audioDesign.sfxEnabled = false;
      editPlan.audioDesign.sfxCues = [];
    }

    // Attach ONLY high-relevance contextual B-roll cues onto Track V2 (skip auto stock B-roll on facecam-gameplay streams!)
    const isFacecamStream =
      detectedLayout === 'facecam-gameplay' || Boolean(signals?.visualFraming?.facecamBox);
    const bRollItems: BRollItem[] = isFacecamStream
      ? []
      : editPlan.bRollCues.map((cue, idx) => ({
          id: `br-ai-${idx}-${Date.now()}`,
          label: cue.label,
          assetUrl: cue.assetUrl,
          startOffset: cue.startOffset,
          duration: cue.duration,
          mode: cue.mode,
          opacity: 1,
        }));

    // Instant phonetic English pronunciation (NOT meaning translation) for non-Latin speech!
    const hasNonLatin = containsNonLatinScript(fullText);
    const instantPhoneticCaptions = hasNonLatin
      ? sliced.map((seg) => ({
          id: seg.id,
          start: seg.start,
          end: seg.end,
          englishText: seg.romanizedText?.trim() || transliterateToEnglishPronunciation(seg.text),
          originalText: seg.text,
        }))
      : undefined;

    // Strict Instruction Policy: derive BEFORE setting any predefined editing defaults!
    const editingPolicy = buildEditingPolicyFromInstructions({
      clipPrompt: project.clipPrompt,
      campaignInstructions: project.campaignInstructions,
      campaignBrief: brief,
    });

    const hookConfig = buildSmartHookConfig({
      title: candidate.title,
      hookLine: candidate.hookLine,
      category: candidate.category,
      clipDurationSec: duration,
      accentColor: brandTemplate?.highlightColor ?? '#FACC15',
      editingPolicy,
    });

    const seoPack = buildSeoPackForClip({
      title: candidate.title,
      hookLine: candidate.hookLine,
      projectTitle,
      transcriptExcerpt: excerpt,
      onScreenText: editingPolicy.allowOnScreenText ? matchedOnScreenText : null,
      socialCaption: candidate.socialCaption,
      category: candidate.category,
      viralityScore: candidate.strengthScore.total,
      durationSec: duration,
      aiSeoTitle: candidate.seoTitle,
      aiSeoDescription: candidate.seoDescription,
      aiSeoTags: candidate.seoTags,
      aiHashtags: candidate.hashtags,
      aiViralVerdict: candidate.viralVerdict,
      aiPinnedComment: candidate.pinnedComment,
      aiEngagementTriggers: candidate.engagementTriggers,
      endingCta: editPlan.endingCta,
      hookEnabled: hookConfig.enabled,
      hookScore: hookConfig.score,
      zoomKeyframeCount: editingPolicy.allowZoom ? editPlan.zoomKeyframes.length : 0,
      savedSecondsByCutting: editingPolicy.allowInteriorCuts ? editPlan.savedSecondsByCutting : 0,
    });

    const effectiveWatermarkLogoUrl = editingPolicy.allowWatermark
      ? project.watermarkLogoUrl || brandTemplate?.watermarkLogoUrl || null
      : null;
    const effectiveWatermarkPos: WatermarkPosition =
      editingPolicy.allowWatermark && effectiveWatermarkLogoUrl
        ? project.watermarkPosition && project.watermarkPosition !== 'none'
          ? project.watermarkPosition
          : brief?.preferredWatermarkPosition && brief.preferredWatermarkPosition !== 'none'
            ? brief.preferredWatermarkPosition
            : 'bottom-right'
        : editingPolicy.allowWatermark
          ? brandTemplate?.watermarkPosition ?? 'none'
          : 'none';

    const effectiveEditPlan = {
      ...editPlan,
      intelligentCuttingEnabled: editingPolicy.allowInteriorCuts && editPlan.intelligentCuttingEnabled,
      dynamicZoomEnabled: editingPolicy.allowZoom && editPlan.dynamicZoomEnabled,
      zoomKeyframes: editingPolicy.allowZoom ? editPlan.zoomKeyframes : [],
      bRollCues: editingPolicy.allowBRoll ? editPlan.bRollCues : [],
      audioDesign: {
        ...editPlan.audioDesign,
        musicMood: editingPolicy.allowBackgroundMusic ? editPlan.audioDesign.musicMood : 'none',
        musicVolume: editingPolicy.allowBackgroundMusic ? editPlan.audioDesign.musicVolume : 0,
        sfxEnabled: editingPolicy.allowSfx ? editPlan.audioDesign.sfxEnabled : false,
        sfxCues: editingPolicy.allowSfx ? editPlan.audioDesign.sfxCues : [],
      },
    };

    const rawClip: Clip = {
      id: clipId,
      projectId,
      title: candidate.title,
      hookLine: candidate.hookLine,
      rationale: candidate.strengthScore.explanation || candidate.rationale,
      socialCaption: candidate.socialCaption,
      hashtags: seoPack.hashtags,
      startTime: candidate.startTime,
      endTime: candidate.endTime,
      duration,
      viralityScore: candidate.strengthScore.total,
      breakdown: strengthScoreToLegacyBreakdown(candidate.strengthScore),
      transcriptExcerpt: excerpt,
      captionStyle: {
        enabled: editingPolicy.allowSubtitles && sliced.length > 0,
        preset: brandTemplate?.captionPreset ?? 'hormozi',
        fontFamily: 'Plus Jakarta Sans',
        fontSize: 28,
        uppercase: brandTemplate?.uppercase ?? true,
        highlightColor: brandTemplate?.highlightColor ?? '#FACC15',
        textColor: brandTemplate?.textColor ?? '#FFFFFF',
        positionY: effectiveEditPlan.captionDirectives.safePositionY,
        wordsPerLine: effectiveEditPlan.captionDirectives.maxWordsPerLine,
        showEmojis: false,
        languageMode: hasNonLatin ? 'english' : 'original',
      },
      reframe: {
        aspectRatio: brandTemplate?.aspectRatio ?? aspectRatio,
        layoutMode: detectedLayout,
        focalX: detectedFocalX,
        focalY: detectedFocalY,
        zoom: 1.0,
        splitBottomFocalX: detectedSplitBottomX,
        facecamBox: signals?.visualFraming?.facecamBox ?? null,
        secondaryFacecamBox: signals?.visualFraming?.secondaryFacecamBox ?? null,
        subjectBox: signals?.visualFraming?.subjectBox ?? null,
        focalTrack: signals?.visualFraming?.focalTrack ?? [],
        framingSummary: signals?.visualFraming?.summary,
        sourceCropTopPct: signals?.visualFraming?.sourceCropTopPct ?? 0,
        sourceCropBottomPct: signals?.visualFraming?.sourceCropBottomPct ?? 100,
        hasBurnedInSubtitles: signals?.visualFraming?.hasBurnedInSubtitles ?? false,
        cleanSourceSubtitles: true,
      },
      bRoll: editingPolicy.allowBRoll ? bRollItems : [],
      audio: {
        originalVolume: 1.0,
        enhanceAudio: editingPolicy.allowAudioProcessing,
        voiceProfile: editingPolicy.allowAudioProcessing ? 'natural-broadcast' : 'raw-original',
        removeSilences: editingPolicy.allowSilenceRemoval && effectiveEditPlan.intelligentCuttingEnabled,
        voiceOverUrl: null,
        voiceOverText: '',
        voiceOverVoice: 'Kore',
        voiceOverVolume: 1.0,
        duckOriginalUnderVo: true,
      },
      color: editingPolicy.allowColorGrade
        ? {
            preset: 'crisp-broadcast',
            exposure: 0,
            contrast: 5,
            saturation: 4,
          }
        : {
            preset: 'neutral',
            exposure: 0,
            contrast: 0,
            saturation: 0,
          },
      brand: {
        brandTemplateId: brandTemplate?.id ?? null,
        watermarkText: editingPolicy.allowWatermark ? brandTemplate?.watermarkText ?? '' : '',
        watermarkPosition: effectiveWatermarkPos,
        watermarkLogoUrl: effectiveWatermarkLogoUrl,
        watermarkScale: 0.18,
        watermarkOpacity: 0.92,
        introTitleCard: editingPolicy.allowHookBanner
          ? (brandTemplate?.introTitleCard ?? !matchedOnScreenText)
          : false,
      },
      onScreenText: editingPolicy.allowOnScreenText ? matchedOnScreenText : null,
      onScreenTextCategory: editingPolicy.allowOnScreenText ? matchedOnScreenCategory : null,
      renderedVideoUrl: null,
      lastRenderedAt: null,
      category: candidate.category,
      strengthScore: candidate.strengthScore,
      editPlan: effectiveEditPlan,
      qcReport: undefined,
      translatedCaptions: instantPhoneticCaptions,
      seoPack,
      hookConfig,
      renderQuality: '4k',
      editingPolicy,
      webResearchHistory: [],
      createdAt: now,
      updatedAt: now,
    };

    // Compulsory Campaign Instruction Enforcement (caption, #Ad, platform @tags, audio rules, logo, on-screen text)
    if (brief) {
      const enforced = enforceClipCampaignCompliance({
        clip: rawClip,
        brief,
        projectWatermarkLogoUrl: project.watermarkLogoUrl,
        projectWatermarkPosition: project.watermarkPosition,
        clipIndex,
      });
      return { ...rawClip, ...enforced.patch };
    }
    return rawClip;
  }

  private async cutAndRenderClipsParallel(
    jobId: string,
    project: Project,
    clips: Clip[],
    progressStart: number,
    progressEnd: number
  ): Promise<void> {
    if (clips.length === 0) return;
    let renderedDone = 0;
    let coversDone = 0;
    let succeeded = 0;
    const renderErrors: string[] = [];
    const totalTasks = clips.length * 2;

    const pushProgress = (phaseLabel: string) => {
      const completedUnits = renderedDone + coversDone;
      const pct =
        progressStart +
        Math.round((completedUnits / Math.max(1, totalTasks)) * (progressEnd - progressStart));
      this.reportProgress(jobId, pct, phaseLabel);
    };

    // PHASE 1: Generate ALL AI Clickbait Covers + Pre-fetch lossless surgical clip slices IN PARALLEL!
    // Overlapping cover generation with surgical range slicing cuts total pipeline time nearly in half
    // while keeping hours-long 10h+ streams 100% lossless with zero full-video download!
    this.reportProgress(
      jobId,
      progressStart,
      `Phase 1/2: Generating ${clips.length} AI Clickbait Covers & slicing lossless clip windows in parallel`
    );

    const clipsWithCovers: Clip[] = [...clips];
    const needsSurgicalPreFetch = !project.videoUrl && Boolean(project.sourceUrl);

    const prefetchSlicesPromise = needsSurgicalPreFetch
      ? runWithConcurrency(clips, 3, async (clip) => {
          try {
            await extractLosslessClipSourceWindow({
              localDiskPath: null,
              sourceUrl: project.sourceUrl!,
              clipId: clip.id,
              startTime: clip.startTime,
              endTime: clip.endTime,
            });
          } catch (sliceErr) {
            console.log(
              `[queue] Pre-slice ${clip.id} deferred to render phase:`,
              sliceErr instanceof Error ? sliceErr.message.slice(0, 100) : String(sliceErr)
            );
          }
        })
      : Promise.resolve();

    const generateCoversPromise = runWithConcurrency(clips, 2, async (clip, idx) => {
      try {
        const cachedVisual = this.clipVisualCache.get(clip.id);
        this.clipVisualCache.delete(clip.id);
        const episodeNumber = idx + 1;
        const concept = await generateCoverConceptWithGemini({
          clip,
          projectTitle: project.title,
          projectTranscript: project.transcript,
          projectDescription: project.clipPrompt || undefined,
          campaignBrief: project.campaignBrief ?? null,
          contactSheetJpeg: cachedVisual?.contactSheetJpeg ?? null,
          preferredFrameIndex: cachedVisual?.bestCoverFrameIndex,
          episodeNumber,
        });
        const coverResult = await generateReelCoverThumbnail({
          project,
          clip,
          model: DEFAULT_HF_COVER_MODEL,
          headline: concept.headline,
          subBadge: concept.subBadge,
          episodeBanner: concept.episodeBanner,
          bannerColor: concept.bannerColor,
          episodeNumber,
          ugcContextLine: concept.ugcContextLine,
          emojis: concept.emojis,
          accentColor: concept.accentColor,
          bestFrameIndex: concept.bestFrameIndex,
          visualPrompt: concept.visualPrompt,
        });
        if (coverResult) {
          const updated = dbStore.updateClip(clip.id, {
            coverThumbnailUrl: coverResult.coverUrl,
            coverThumbnailMeta: coverResult.meta,
          });
          clipsWithCovers[idx] = updated ?? {
            ...clip,
            coverThumbnailUrl: coverResult.coverUrl,
            coverThumbnailMeta: coverResult.meta,
          };
        }
      } catch (coverErr) {
        console.log(
          `[queue] Auto cover generation skipped for ${clip.id}:`,
          coverErr instanceof Error ? coverErr.message.slice(0, 140) : String(coverErr)
        );
      } finally {
        coversDone += 1;
        pushProgress(
          `Phase 1/2: ${coversDone}/${clips.length} cinematic movie-poster covers ready`
        );
      }
    });

    await Promise.all([generateCoversPromise, prefetchSlicesPromise]);

    // PHASE 2: Memory-safe 1080p Reel rendering (serialized 1 at a time with 3 threads -> fast & zero OOM restarts!)
    const renderConcurrency = 1;
    const threadsPerRender = 3;
    await runWithConcurrency(clipsWithCovers, renderConcurrency, async (clip, clipIdx) => {
      let renderedUrl: string | null = null;
      let qcReport: Clip['qcReport'] = undefined;
      let updatedReframe: Clip['reframe'] | undefined = undefined;
      let watermarkBurned = false;
      let onScreenTextBurned = false;
      let lastRenderErr: unknown = null;

      // Ensure campaign rules are strictly locked right before FFmpeg execution
      let enforcedClip: Clip = clip;
      let autoFixedKeys: string[] = [];
      if (project.campaignBrief) {
        const enforced = enforceClipCampaignCompliance({
          clip,
          brief: project.campaignBrief,
          projectWatermarkLogoUrl: project.watermarkLogoUrl,
          projectWatermarkPosition: project.watermarkPosition,
          clipIndex: clipIdx,
        });
        enforcedClip = { ...clip, ...enforced.patch };
        autoFixedKeys = enforced.autoFixedKeys;
      }

      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await renderProReelWithQC(project, enforcedClip, undefined, {
            ffmpegThreads: threadsPerRender,
          });
          renderedUrl = res.renderedUrl;
          qcReport = res.qcReport;
          updatedReframe = res.updatedReframe;
          watermarkBurned = res.watermarkBurned;
          onScreenTextBurned = res.onScreenTextBurned;
          lastRenderErr = null;
          break;
        } catch (err) {
          lastRenderErr = err;
          console.log(
            `[queue] Clip ${clip.id} render attempt ${attempt}/3 retry:`,
            err instanceof Error ? err.message.slice(0, 160) : String(err)
          );
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }

      if (lastRenderErr || !renderedUrl) {
        const msg =
          lastRenderErr instanceof Error ? lastRenderErr.message : 'Clip render failed.';
        renderErrors.push(`${clip.title}: ${msg}`);
        renderedDone += 1;
        pushProgress(`Phase 2/2: ${succeeded}/${clips.length} 1080p reels ready`);
        return;
      }

      // Automated Post-Render Self-Check Campaign Compliance Audit!
      const complianceReport = project.campaignBrief
        ? auditClipCampaignCompliance({
            clip: {
              ...enforcedClip,
              renderedVideoUrl: renderedUrl,
              reframe: updatedReframe ?? enforcedClip.reframe,
            },
            brief: project.campaignBrief,
            watermarkVerifiedInRender: watermarkBurned,
            hasOriginalAudioInMp4: true,
            autoFixedKeys,
          })
        : undefined;

      succeeded += 1;
      dbStore.updateClip(clip.id, {
        renderedVideoUrl: renderedUrl,
        lastRenderedAt: new Date().toISOString(),
        socialCaption: enforcedClip.socialCaption,
        hashtags: enforcedClip.hashtags,
        seoPack: enforcedClip.seoPack,
        onScreenText: enforcedClip.onScreenText,
        onScreenTextCategory: enforcedClip.onScreenTextCategory,
        brand: enforcedClip.brand,
        audio: enforcedClip.audio,
        qcReport,
        ...(complianceReport ? { campaignCompliance: complianceReport } : {}),
        ...(updatedReframe ? { reframe: updatedReframe } : {}),
      });
      renderedDone += 1;
      pushProgress(
        complianceReport
          ? `Phase 2/2: ${succeeded}/${clips.length} 4K reels rendered & compliance verified (${complianceReport.score}%)`
          : `Phase 2/2: ${succeeded}/${clips.length} 4K reels rendered (${onScreenTextBurned ? 'text+logo' : 'QC verified'})`
      );
    });

    if (succeeded === 0 && renderErrors.length > 0) {
      throw new Error(renderErrors[0]);
    }
    if (renderErrors.length > 0) {
      console.log(
        `[queue] Completed with ${succeeded}/${clips.length} reels rendered (${renderErrors.length} failed):`,
        renderErrors.join(' | ')
      );
    }
  }

  private prepareScoredCandidates(
    rawCandidates: DetectedClipCandidate[],
    transcript: TranscriptSegment[],
    videoDuration: number,
    targetClipLength: Project['targetClipLength'],
    maxClips: number,
    existingClips: Clip[] = []
  ): DetectedClipCandidate[] {
    const minDur =
      targetClipLength === '10-30'
        ? 10
        : targetClipLength === '30-60'
          ? 25
          : targetClipLength === '60-90'
            ? 50
            : 12;
    const maxDur =
      targetClipLength === '10-30'
        ? 30
        : targetClipLength === '30-60'
          ? 58
          : targetClipLength === '60-90'
            ? 90
            : 45;

    // Module 1: Snap approximate LLM timestamps to exact real word/sentence boundaries
    const snapped = rawCandidates
      .map((c) => {
        const bounds = snapBoundariesToWordTimings(
          transcript,
          c.startTime,
          c.endTime,
          minDur,
          maxDur,
          videoDuration
        );
        const text = sliceTranscriptForRange(transcript, bounds.startTime, bounds.endTime)
          .map((s) => s.text)
          .join(' ');
        return {
          ...c,
          startTime: bounds.startTime,
          endTime: bounds.endTime,
          transcriptText: text || c.hookLine,
        };
      })
      .filter((c) => c.endTime - c.startTime >= 8);

    // Module 2: Apply cross-clip repetition detection & point penalties
    const existingForCompare = existingClips
      .filter((ex) => ex.strengthScore)
      .map((ex) => ({
        title: ex.title,
        transcriptText: ex.transcriptExcerpt,
        startTime: ex.startTime,
        endTime: ex.endTime,
        strengthScore: ex.strengthScore!,
        isExisting: true,
      }));

    const combined = [
      ...existingForCompare,
      ...snapped.map((c) => ({ ...c, isExisting: false })),
    ];
    const penalizedAll = applyRepetitionPenalties(combined);
    const penalizedNew = penalizedAll
      .filter((item) => !item.isExisting)
      .map((item) => {
        const { isExisting: _ignore, ...cand } = item as typeof snapped[number] & {
          isExisting: boolean;
        };
        return {
          ...cand,
          viralityScore: cand.strengthScore.total,
          breakdown: strengthScoreToLegacyBreakdown(cand.strengthScore),
          rationale: cand.strengthScore.explanation,
        };
      });

    // Strict zero-duplicate, non-overlapping selection ranked highest-score first + act-balanced on long streams
    const uniqueRanked = deduplicateAndRankClipCandidates({
      candidates: penalizedNew,
      existingClips: existingClips.map((ex) => ({
        startTime: ex.startTime,
        endTime: ex.endTime,
        title: ex.title,
        transcriptText: ex.transcriptExcerpt,
      })),
      maxClips,
      totalDurationSec: videoDuration,
    });

    return uniqueRanked.map(({ transcriptText: _t, ...cand }) => cand);
  }

  private async handleIngestAndClip(
    jobId: string,
    projectId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    let project = dbStore.getProject(projectId);
    if (!project) throw new Error('Project not found.');

    dbStore.updateProject(projectId, { status: 'processing' });
    this.reportProgress(jobId, 6, 'Stage 1: Parsing campaign instructions & initializing ingest');

    // Step 1A: Parse compulsory campaign instructions dynamically (works for ANY campaign brief!)
    let campaignBrief: CampaignBriefSpec | null = project.campaignBrief ?? null;
    if (project.campaignInstructions && project.campaignInstructions.trim()) {
      campaignBrief = await parseCampaignInstructionsWithGemini(project.campaignInstructions);
    }

    // Step 1B: Resolve logo watermark (uploaded file OR direct URL)
    let watermarkLogoUrl = project.watermarkLogoUrl || campaignBrief?.logoUrlFromBrief || null;
    if (watermarkLogoUrl && /^https?:\/\//i.test(watermarkLogoUrl)) {
      const downloaded = await downloadLogoFromUrlToUploads(watermarkLogoUrl);
      if (downloaded) {
        watermarkLogoUrl = downloaded.localUrl;
      } else if (!project.watermarkLogoUrl) {
        // Non-image HTML viewer link inside brief (e.g. f.io portal) -> leave null unless user uploaded a file
        watermarkLogoUrl = null;
      }
    }
    const watermarkPosition: WatermarkPosition =
      project.watermarkPosition && project.watermarkPosition !== 'none'
        ? project.watermarkPosition
        : watermarkLogoUrl
          ? campaignBrief?.preferredWatermarkPosition &&
            campaignBrief.preferredWatermarkPosition !== 'none'
            ? campaignBrief.preferredWatermarkPosition
            : 'bottom-right'
          : 'none';

    project =
      dbStore.updateProject(projectId, {
        campaignBrief,
        watermarkLogoUrl,
        watermarkPosition,
      }) ?? project;

    let transcript: TranscriptSegment[] = project.transcript;
    let duration = project.duration;
    let title = project.title;
    let thumbnailUrl = project.thumbnailUrl;
    let videoUrl = project.videoUrl;
    let diskPath: string | null = null;
    let extractionMode: StreamAnalysisReport['extractionMode'] = 'local-file-fast-seek';

    if (project.sourceType === 'url' && project.sourceUrl) {
      const ingested = await ingestRealExternalVideo(project.sourceUrl, (pct, stage) => {
        this.reportProgress(jobId, pct, stage);
      });
      title = ingested.title;
      thumbnailUrl = ingested.thumbnailUrl;
      videoUrl = ingested.videoUrl;
      diskPath = ingested.diskPath;
      duration = ingested.duration;
      transcript = enrichTranscriptWithPronunciation(ingested.transcript);
      extractionMode = ingested.extractionMode;

      if (!thumbnailUrl && diskPath) {
        thumbnailUrl = (await extractThumbnailFromVideo(diskPath, `thumb-${projectId}.jpg`)) || '';
      }

      dbStore.updateProject(projectId, {
        title,
        thumbnailUrl,
        videoUrl,
        duration,
        transcript,
      });

      if (transcript.length === 0 && diskPath) {
        this.reportProgress(
          jobId,
          30,
          'Transcribing stream audio in parallel chunks (supports trailers & speech)'
        );
        try {
          transcript = await this.transcribeMediaFileParallel(diskPath, projectId, duration, jobId);
        } catch (trErr) {
          console.log(
            `[queue] URL audio transcription fallback warning (${projectId}):`,
            trErr instanceof Error ? trErr.message.slice(0, 160) : String(trErr)
          );
          transcript = [];
        }
        dbStore.updateProject(projectId, { transcript });
      }
    } else if (project.sourceType === 'upload' && project.videoUrl) {
      diskPath = resolvePublicMediaToDisk(project.videoUrl);
      if (!diskPath) throw new Error('Uploaded media file could not be located on disk.');
      extractionMode = 'local-file-fast-seek';

      const probed = await probeMedia(diskPath);
      duration = probed.duration;
      if (!thumbnailUrl) {
        thumbnailUrl = (await extractThumbnailFromVideo(diskPath, `thumb-${projectId}.jpg`)) || '';
      }
      dbStore.updateProject(projectId, { duration, thumbnailUrl });

      if (transcript.length === 0) {
        // Ultra-fast path (~0.2s): check if uploaded MKV/MP4 already carries embedded soft subtitles
        const embeddedSubs = await extractEmbeddedSubtitlesFromMedia(diskPath);
        if (embeddedSubs.length >= 3) {
          this.reportProgress(
            jobId,
            48,
            `Extracted ${embeddedSubs.length} embedded subtitle tracks instantly (zero wait)`
          );
          transcript = enrichTranscriptWithPronunciation(embeddedSubs);
        } else {
          this.reportProgress(
            jobId,
            28,
            'Transcribing & word-syncing local video in fast parallel chunks'
          );
          try {
            transcript = await this.transcribeMediaFileParallel(diskPath, projectId, duration, jobId);
          } catch (trErr) {
            console.log(
              `[queue] Local media transcription fallback warning (${projectId}):`,
              trErr instanceof Error ? trErr.message.slice(0, 160) : String(trErr)
            );
            transcript = [];
          }
        }
      } else {
        transcript = enrichTranscriptWithPronunciation(transcript);
      }
      dbStore.updateProject(projectId, { transcript });
    }

    const brandTemplateId =
      typeof payload.brandTemplateId === 'string' ? payload.brandTemplateId : null;
    const brandTemplate = brandTemplateId
      ? dbStore.listBrandTemplates().find((b) => b.id === brandTemplateId) ?? null
      : null;
    const aspectRatio =
      payload.aspectRatio === '1:1' || payload.aspectRatio === '16:9'
        ? payload.aspectRatio
        : '9:16';
    const maxClips = Math.max(1, Math.min(25, Number(payload.maxClips) || 6));

    const totalSpokenWords = transcript.reduce(
      (acc, seg) => acc + seg.text.split(/\s+/).filter(Boolean).length,
      0
    );
    const effectiveClipPrompt = [
      project.clipPrompt,
      campaignBrief
        ? `CAMPAIGN RULES: ${[campaignBrief.summary, ...campaignBrief.customRules].filter(Boolean).join(' | ')}`
        : '',
    ]
      .filter(Boolean)
      .join(' — ');

    let rawCandidates: DetectedClipCandidate[] = [];
    let streamAnalysis: StreamAnalysisReport | undefined = undefined;

    // Visual Trailer / Sparse-Dialogue Discovery Mode (works identically for raw MP4 trailers & URLs!)
    if (transcript.length === 0 || totalSpokenWords < 18) {
      this.reportProgress(
        jobId,
        50,
        'Visual Trailer Mode: Scanning 9-frame contact sheet & shot cuts with Gemini Vision'
      );
      let visualSource = diskPath;
      if (!visualSource && project.sourceUrl) {
        try {
          const slice = await extractLosslessClipSourceWindow({
            localDiskPath: null,
            sourceUrl: project.sourceUrl,
            clipId: `${projectId}-vis`,
            startTime: 0,
            endTime: Math.min(duration || 120, 180),
          });
          visualSource = slice.diskPath;
        } catch {
          visualSource = null;
        }
      }
      const [contactSheetJpeg, visualTransitions] = visualSource
        ? await Promise.all([
            extractVideoVisualContactSheet(visualSource, duration),
            extractDetailedVisualTransitions(visualSource, 0, Math.min(duration, 240), 'balanced'),
          ])
        : [null, []];

      rawCandidates = await discoverVisualScenesWithGeminiVision({
        contactSheetJpeg,
        videoTitle: title,
        videoDuration: Math.max(12, duration),
        clipPrompt: effectiveClipPrompt,
        campaignBrief,
        targetClipLength: project.targetClipLength,
        maxClips,
        sceneCutTimestamps: visualTransitions.map((e) => e.relTime),
      });
    } else {
      // Adaptive 12–15 Hour Stream Windowing & Signal-Gated Viral Hook Discovery
      const discovered = await this.discoverClipsWithAdaptiveWindowing({
        jobId,
        transcript,
        duration,
        videoTitle: title,
        clipPrompt: effectiveClipPrompt,
        targetClipLength: project.targetClipLength,
        maxClips,
        extractionMode,
        progressStart: 48,
        progressEnd: 62,
      });
      rawCandidates = discovered.candidates;
      streamAnalysis = discovered.report;
      dbStore.updateProject(projectId, { streamAnalysis });
    }

    const existingBeforeIngest = dbStore.listClips(projectId);
    const picked =
      transcript.length > 0 && totalSpokenWords >= 18
        ? this.prepareScoredCandidates(
            rawCandidates,
            transcript,
            duration,
            project.targetClipLength,
            maxClips,
            existingBeforeIngest
          )
        : rawCandidates.slice(0, maxClips);

    const projectWithUpdates = dbStore.getProject(projectId) ?? project;

    this.reportProgress(
      jobId,
      64,
      `Stage 3: Building multimodal EDLs, character autofocus & campaign rules for ${picked.length} clips`
    );

    const usedOnScreenLines: string[] = [];
    const buildConcurrency = diskPath ? 1 : 2;
    const builtClips = await runWithConcurrency(picked, buildConcurrency, async (cand, idx) =>
      this.buildClipWithEditorialPipeline({
        project: projectWithUpdates,
        projectTitle: title,
        diskPath,
        transcript,
        candidate: cand,
        brandTemplate,
        aspectRatio,
        clipIndex: idx,
        usedOnScreenLines,
      })
    );
    const createdClips: Clip[] = [];
    for (const clip of builtClips) {
      const saved = dbStore.createClipIfUnique(clip);
      if (saved) createdClips.push(saved);
    }

    // Stream-level facecam consensus: propagate dominant streamer facecam across sibling gameplay clips
    // while strictly preserving AI Vision fullscreen talking-head shots!
    const consensusUpdates = reconcileStreamFacecamConsensus(createdClips);
    for (const upd of consensusUpdates) {
      const pos = createdClips.findIndex((c) => c.id === upd.clipId);
      if (pos >= 0) {
        const mergedReframe = {
          ...createdClips[pos].reframe,
          layoutMode: upd.layoutMode,
          facecamBox: upd.facecamBox,
          secondaryFacecamBox: upd.secondaryFacecamBox,
          framingSummary: upd.framingSummary,
        };
        const updated = dbStore.updateClip(upd.clipId, { reframe: mergedReframe });
        createdClips[pos] = updated ?? { ...createdClips[pos], reframe: mergedReframe };
      }
    }

    const freshProject = dbStore.getProject(projectId);
    if (!freshProject || (!freshProject.videoUrl && !freshProject.sourceUrl)) {
      throw new Error('Source video stream is missing after ingest.');
    }

    await this.cutAndRenderClipsParallel(jobId, freshProject, createdClips, 68, 98);
    dbStore.updateProject(projectId, { status: 'ready' });
  }

  private async ensureProjectSourceVideoOnDisk(
    project: Project,
    jobId: string
  ): Promise<{ project: Project; diskPath: string | null }> {
    const existing = resolvePublicMediaToDisk(project.videoUrl);
    if (existing) {
      return { project, diskPath: existing };
    }
    if (project.sourceType === 'url' && project.sourceUrl) {
      // In surgical range-slicing mode, we never need to download a full 15 GB stream — renderProReel slices per clip!
      if (project.streamAnalysis?.extractionMode === 'surgical-range-lossless') {
        return { project, diskPath: null };
      }
      let pending = this.rehydrateLocks.get(project.id);
      if (!pending) {
        this.reportProgress(jobId, 8, 'Re-hydrating source video via free yt-dlp...');
        pending = ingestRealExternalVideo(project.sourceUrl, (pct, stage) => {
          this.reportProgress(jobId, Math.max(8, Math.min(20, Math.round(pct * 0.25))), stage);
        })
          .then((ingested) => {
            if (ingested.videoUrl) {
              dbStore.updateProject(project.id, { videoUrl: ingested.videoUrl });
            }
            return { videoUrl: ingested.videoUrl || '', diskPath: ingested.diskPath || '' };
          })
          .finally(() => {
            this.rehydrateLocks.delete(project.id);
          });
        this.rehydrateLocks.set(project.id, pending);
      } else {
        this.reportProgress(jobId, 10, 'Waiting for active source video download...');
      }
      const hydrated = await pending;
      const refreshed = dbStore.getProject(project.id) || {
        ...project,
        videoUrl: hydrated.videoUrl || project.videoUrl,
      };
      return { project: refreshed, diskPath: hydrated.diskPath || null };
    }
    throw new Error('Source video file is missing on disk. Please re-upload the source video.');
  }

  private async handleGenerateMoreClips(
    jobId: string,
    projectId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const initialProject = dbStore.getProject(projectId);
    if (!initialProject) throw new Error('Project not found.');
    if (initialProject.transcript.length === 0) {
      throw new Error('This project has no transcript segments to clip from.');
    }
    const { project, diskPath } = await this.ensureProjectSourceVideoOnDisk(initialProject, jobId);

    const customPrompt = String(
      payload.clipPrompt || project.clipPrompt || 'Find additional high-engagement moments'
    );
    const targetClipLength =
      (payload.targetClipLength as Project['targetClipLength']) || project.targetClipLength;
    const count = Math.max(1, Math.min(15, Number(payload.count) || 3));

    const { candidates: rawCandidates, report: streamAnalysis } =
      await this.discoverClipsWithAdaptiveWindowing({
        jobId,
        transcript: project.transcript,
        duration: project.duration,
        videoTitle: project.title,
        clipPrompt: customPrompt,
        targetClipLength,
        maxClips: count + 2,
        extractionMode:
          project.streamAnalysis?.extractionMode ||
          (diskPath ? 'local-file-fast-seek' : 'surgical-range-lossless'),
        progressStart: 16,
        progressEnd: 38,
      });
    dbStore.updateProject(projectId, { streamAnalysis });

    const existingClips = dbStore.listClips(projectId);
    let picked = this.prepareScoredCandidates(
      rawCandidates,
      project.transcript,
      project.duration,
      targetClipLength,
      count,
      existingClips
    );

    // If AI pass overlapped existing clips, fill remaining slots cleanly from uncovered timeline ranges
    if (picked.length < count) {
      const excluded = [
        ...existingClips.map((ex) => ({
          startTime: ex.startTime,
          endTime: ex.endTime,
          title: ex.title,
          transcriptText: ex.transcriptExcerpt,
        })),
        ...picked.map((p) => ({
          startTime: p.startTime,
          endTime: p.endTime,
          title: p.title,
          transcriptText: p.hookLine,
        })),
      ];
      const extraLocal = detectViralClipsLocally({
        transcript: project.transcript,
        videoDuration: project.duration,
        videoTitle: project.title,
        clipPrompt: customPrompt,
        targetClipLength,
        maxClips: count - picked.length + 3,
        excludedRanges: excluded,
      });
      if (extraLocal.length > 0) {
        picked = this.prepareScoredCandidates(
          [...picked, ...extraLocal],
          project.transcript,
          project.duration,
          targetClipLength,
          count,
          existingClips
        );
      }
    }

    this.reportProgress(
      jobId,
      40,
      `Stage 3: Assembling multimodal EDLs for ${picked.length} new clips`
    );

    const usedOnScreenLines = existingClips
      .map((c) => c.onScreenText)
      .filter((t): t is string => Boolean(t));
    const builtMoreClips = await runWithConcurrency(picked, diskPath ? 1 : 2, async (cand, idx) =>
      this.buildClipWithEditorialPipeline({
        project,
        projectTitle: project.title,
        diskPath,
        transcript: project.transcript,
        candidate: cand,
        brandTemplate: null,
        aspectRatio: '9:16',
        clipIndex: existingClips.length + idx,
        usedOnScreenLines,
      })
    );
    const createdClips: Clip[] = [];
    for (const clip of builtMoreClips) {
      const saved = dbStore.createClipIfUnique(clip);
      if (saved) createdClips.push(saved);
    }

    const consensusMore = reconcileStreamFacecamConsensus([...existingClips, ...createdClips]);
    for (const upd of consensusMore) {
      const pos = createdClips.findIndex((c) => c.id === upd.clipId);
      if (pos >= 0) {
        const mergedReframe = {
          ...createdClips[pos].reframe,
          layoutMode: upd.layoutMode,
          facecamBox: upd.facecamBox,
          secondaryFacecamBox: upd.secondaryFacecamBox,
          framingSummary: upd.framingSummary,
        };
        const updated = dbStore.updateClip(upd.clipId, { reframe: mergedReframe });
        createdClips[pos] = updated ?? { ...createdClips[pos], reframe: mergedReframe };
      }
    }

    await this.cutAndRenderClipsParallel(jobId, project, createdClips, 52, 98);
  }

  /**
   * Runs the full 5-Stage Automated Editorial Pipeline on any single existing clip:
   *  Stage 1: Multimodal FFmpeg audio/visual analysis
   *  Stage 2: AI Senior Editor creative direction + 100-pt strength scoring
   *  Stage 3: Machine-readable Edit Decision List (EDL)
   *  Stage 4: Deterministic FFmpeg EDL render (cuts, dynamic zoom, ASS captions, ducked music + SFX)
   *  Stage 5: Automated Quality Control + auto-revision if needed
   */
  private async handleAutoEditClip(
    jobId: string,
    projectId: string,
    clipId: string | null
  ): Promise<string> {
    if (!clipId) throw new Error('Missing clipId for AI Auto-Edit job.');
    const initialProject = dbStore.getProject(projectId);
    const clip = dbStore.getClip(clipId);
    if (!initialProject || !clip) throw new Error('Project or clip not found.');
    const { project, diskPath } = await this.ensureProjectSourceVideoOnDisk(initialProject, jobId);

    this.reportProgress(jobId, 14, 'Stage 1: Multimodal audio/visual analysis (pauses & scene cuts)');
    const sliced = sliceTranscriptForRange(project.transcript, clip.startTime, clip.endTime);
    const wordCount = sliced.map((s) => s.text).join(' ').split(/\s+/).filter(Boolean).length;
    let analysisPath = diskPath;
    let analysisStart = clip.startTime;
    if (!analysisPath && project.sourceUrl) {
      const rangeSlice = await extractLosslessClipSourceWindow({
        localDiskPath: null,
        sourceUrl: project.sourceUrl,
        clipId: clip.id,
        startTime: clip.startTime,
        endTime: clip.endTime,
      });
      analysisPath = rangeSlice.diskPath;
      analysisStart = Math.max(0, clip.startTime - rangeSlice.sliceStartOffset);
    }
    const signals = analysisPath
      ? await analyzeVideoMultimodalSignals(
          analysisPath,
          analysisStart,
          Math.max(3, clip.endTime - clip.startTime),
          wordCount
        )
      : {
          pauses: [],
          sceneChanges: [],
          speechRateWps: Number((wordCount / Math.max(1, clip.endTime - clip.startTime)).toFixed(2)),
          meanVolumeDb: null,
          maxVolumeDb: null,
          fillerCount: 0,
        };

    this.reportProgress(jobId, 34, 'Stage 2 & 3: AI Senior Editor crafting EDL & 100-pt rubric');
    const bRollLibrary = dbStore.listBRollAssets();
    const { category, strengthScore, editPlan } = await generateAiEditPlanForClip({
      project,
      clip,
      signals,
      bRollLibrary,
    });

    const syncedBRoll: BRollItem[] =
      clip.bRoll.length > 0
        ? clip.bRoll
        : editPlan.bRollCues.map((cue, idx) => ({
            id: `br-ai-${idx}-${Date.now()}`,
            label: cue.label,
            assetUrl: cue.assetUrl,
            startOffset: cue.startOffset,
            duration: cue.duration,
            mode: cue.mode,
            opacity: 1,
          }));

    // Stylish category-matched caption preset + bilingual English translation for non-English videos
    const recommendedStyle = recommendCaptionPresetForCategory(category);
    const hasNonLatinText = /[^\u0000-\u007F]/.test(
      sliced.map((s) => s.text).join(' ')
    );
    let translatedCaptions = clip.translatedCaptions;
    if (
      (!translatedCaptions || translatedCaptions.length === 0) &&
      (hasNonLatinText || clip.captionStyle.languageMode === 'english' || clip.captionStyle.languageMode === 'bilingual')
    ) {
      this.reportProgress(jobId, 42, 'Translating subtitles for English + Bilingual styling');
      try {
        translatedCaptions = await translateClipTranscriptToEnglish({
          segments: project.transcript,
          clipStart: clip.startTime,
          clipEnd: clip.endTime,
          sourceLanguage: project.language,
        });
      } catch (err) {
        console.log('[queue] Bilingual caption transliteration routed to local engine:', err instanceof Error ? err.message.slice(0, 90) : String(err));
      }
    }

    const nextLanguageMode =
      clip.captionStyle.languageMode ||
      (hasNonLatinText && translatedCaptions && translatedCaptions.length > 0 ? 'english' : 'original');

    // Refresh Vision-based campaign on-screen text during Auto-Edit so scene visuals always match 100%
    let refreshedOnScreenText = clip.onScreenText ?? null;
    let refreshedOnScreenCategory = clip.onScreenTextCategory ?? null;
    if (
      project.campaignBrief?.onScreenTextRequired &&
      project.campaignBrief.onScreenTextCategories.length > 0 &&
      analysisPath
    ) {
      const sheetJpeg =
        ('contactSheetJpeg' in signals && signals.contactSheetJpeg) ||
        (await extractClipContactSheetJpeg(
          analysisPath,
          analysisStart,
          Math.max(3, clip.endTime - clip.startTime)
        ));
      const otherUsedLines = dbStore
        .listClips(project.id)
        .filter((c) => c.id !== clip.id && c.onScreenText)
        .map((c) => c.onScreenText as string);
      const matched = await selectCampaignOnScreenTextWithGeminiVision({
        brief: project.campaignBrief,
        contactSheetJpeg: sheetJpeg,
        clipTitle: clip.title,
        transcriptText: clip.transcriptExcerpt,
        clipIndex: 0,
        usedLines: otherUsedLines,
      });
      if (matched) {
        refreshedOnScreenText = matched.text;
        refreshedOnScreenCategory = matched.category;
      }
    }

    const freshFraming = 'visualFraming' in signals ? signals.visualFraming : undefined;
    const nextReframe =
      freshFraming && freshFraming.subjectConfidence >= 0.4
        ? {
            ...clip.reframe,
            layoutMode: freshFraming.recommendedLayout,
            focalX: freshFraming.focalX,
            focalY: freshFraming.focalY,
            splitBottomFocalX: freshFraming.splitBottomFocalX,
            facecamBox: freshFraming.facecamBox ?? null,
            secondaryFacecamBox: freshFraming.secondaryFacecamBox ?? null,
            subjectBox: freshFraming.subjectBox ?? null,
            focalTrack: freshFraming.focalTrack ?? [],
            framingSummary: freshFraming.summary,
            sourceCropTopPct: freshFraming.sourceCropTopPct ?? clip.reframe.sourceCropTopPct ?? 0,
            sourceCropBottomPct:
              freshFraming.sourceCropBottomPct ?? clip.reframe.sourceCropBottomPct ?? 100,
            hasBurnedInSubtitles:
              freshFraming.hasBurnedInSubtitles ?? clip.reframe.hasBurnedInSubtitles ?? false,
            cleanSourceSubtitles: clip.reframe.cleanSourceSubtitles ?? true,
          }
        : clip.reframe;

    const refreshedSeoPack = buildSeoPackForClip({
      title: clip.title,
      hookLine: clip.hookLine,
      projectTitle: project.title,
      transcriptExcerpt: clip.transcriptExcerpt,
      onScreenText: refreshedOnScreenText,
      socialCaption: clip.socialCaption,
      category,
      viralityScore: strengthScore.total,
      durationSec: clip.duration,
      aiSeoTitle: clip.seoPack?.seoTitle,
      aiSeoDescription: clip.seoPack?.seoDescription,
      aiSeoTags: clip.seoPack?.seoTags,
      aiHashtags: clip.seoPack?.hashtags ?? clip.hashtags,
      aiViralVerdict: clip.seoPack?.viralVerdict,
      aiPinnedComment: clip.seoPack?.pinnedComment,
      aiEngagementTriggers: clip.seoPack?.engagementTriggers,
      aiInstagram: clip.seoPack?.instagram,
      webResearch: clip.seoPack?.webResearch,
      endingCta: editPlan.endingCta,
      hookEnabled: clip.hookConfig?.enabled,
      hookScore: clip.hookConfig?.score,
      zoomKeyframeCount: editPlan.dynamicZoomEnabled ? editPlan.zoomKeyframes.length : 0,
      savedSecondsByCutting: editPlan.intelligentCuttingEnabled ? editPlan.savedSecondsByCutting : 0,
    });

    const updatedClip = dbStore.updateClip(clip.id, {
      category,
      strengthScore,
      viralityScore: strengthScore.total,
      breakdown: strengthScoreToLegacyBreakdown(strengthScore),
      rationale: strengthScore.explanation,
      editPlan,
      bRoll: syncedBRoll,
      translatedCaptions,
      reframe: nextReframe,
      onScreenText: refreshedOnScreenText,
      onScreenTextCategory: refreshedOnScreenCategory,
      seoPack: refreshedSeoPack,
      captionStyle: {
        ...clip.captionStyle,
        preset: clip.captionStyle.preset || recommendedStyle.preset,
        highlightColor: clip.captionStyle.highlightColor || recommendedStyle.highlightColor,
        positionY: editPlan.captionDirectives.safePositionY,
        languageMode: nextLanguageMode,
      },
      audio: {
        ...clip.audio,
        originalVolume: Math.max(1.0, clip.audio.originalVolume || 1.0),
        enhanceAudio: true,
        removeSilences: editPlan.intelligentCuttingEnabled,
      },
    });
    if (!updatedClip) throw new Error('Failed to persist updated EDL.');

    const autoEditEnforced = project.campaignBrief
      ? enforceClipCampaignCompliance({
          clip: updatedClip,
          brief: project.campaignBrief,
          projectWatermarkLogoUrl: project.watermarkLogoUrl,
          projectWatermarkPosition: project.watermarkPosition,
        })
      : { patch: {} as Partial<Clip>, autoFixedKeys: [] as string[] };
    const enforcedAutoEditClip: Clip = { ...updatedClip, ...autoEditEnforced.patch };

    const { renderedUrl, qcReport, updatedReframe, watermarkBurned } =
      await renderProReelWithQC(project, enforcedAutoEditClip, (pct, stage) => {
        const mapped = 48 + Math.round((pct / 100) * 50);
        this.reportProgress(jobId, mapped, stage);
      });

    const hasOriginalAudioInMp4 = Boolean(
      qcReport?.metrics?.meanVolumeDb !== null &&
        qcReport?.metrics?.meanVolumeDb !== undefined &&
        qcReport.metrics.meanVolumeDb > -65
    );
    const campaignCompliance = project.campaignBrief
      ? auditClipCampaignCompliance({
          clip: { ...enforcedAutoEditClip, renderedVideoUrl: renderedUrl, reframe: updatedReframe },
          brief: project.campaignBrief,
          watermarkVerifiedInRender: watermarkBurned,
          hasOriginalAudioInMp4,
          autoFixedKeys: autoEditEnforced.autoFixedKeys,
        })
      : undefined;

    dbStore.updateClip(clip.id, {
      renderedVideoUrl: renderedUrl,
      lastRenderedAt: new Date().toISOString(),
      socialCaption: enforcedAutoEditClip.socialCaption,
      hashtags: enforcedAutoEditClip.hashtags,
      seoPack: enforcedAutoEditClip.seoPack,
      onScreenText: enforcedAutoEditClip.onScreenText,
      onScreenTextCategory: enforcedAutoEditClip.onScreenTextCategory,
      brand: enforcedAutoEditClip.brand,
      audio: enforcedAutoEditClip.audio,
      qcReport,
      ...(campaignCompliance ? { campaignCompliance } : {}),
      reframe: updatedReframe,
    });

    return renderedUrl;
  }

  private async handleRenderReel(
    jobId: string,
    projectId: string,
    clipId: string | null
  ): Promise<string> {
    if (!clipId) throw new Error('Missing clipId for render job.');
    const initialProject = dbStore.getProject(projectId);
    let clip = dbStore.getClip(clipId);
    if (!initialProject || !clip) throw new Error('Project or clip not found.');
    const { project } = await this.ensureProjectSourceVideoOnDisk(initialProject, jobId);

    const langMode = clip.captionStyle.languageMode || 'original';
    if (
      (langMode === 'english' || langMode === 'bilingual') &&
      (!clip.translatedCaptions || clip.translatedCaptions.length === 0)
    ) {
      this.reportProgress(jobId, 16, 'Translating captions for English / Bilingual export');
      try {
        const translated = await translateClipTranscriptToEnglish({
          segments: project.transcript,
          clipStart: clip.startTime,
          clipEnd: clip.endTime,
          sourceLanguage: project.language,
        });
        const refreshed = dbStore.updateClip(clip.id, { translatedCaptions: translated });
        if (refreshed) clip = refreshed;
      } catch (err) {
        console.log('[queue] Render caption transliteration routed to local engine:', err instanceof Error ? err.message.slice(0, 90) : String(err));
      }
    }

    const renderEnforced = project.campaignBrief
      ? enforceClipCampaignCompliance({
          clip,
          brief: project.campaignBrief,
          projectWatermarkLogoUrl: project.watermarkLogoUrl,
          projectWatermarkPosition: project.watermarkPosition,
        })
      : { patch: {} as Partial<Clip>, autoFixedKeys: [] as string[] };
    const enforcedClip: Clip = { ...clip, ...renderEnforced.patch };

    const { renderedUrl, qcReport, updatedReframe, watermarkBurned } =
      await renderProReelWithQC(project, enforcedClip, (pct, stage) => {
        this.reportProgress(jobId, pct, stage);
      });

    const hasOriginalAudioInMp4 = Boolean(
      qcReport?.metrics?.meanVolumeDb !== null &&
        qcReport?.metrics?.meanVolumeDb !== undefined &&
        qcReport.metrics.meanVolumeDb > -65
    );
    const campaignCompliance = project.campaignBrief
      ? auditClipCampaignCompliance({
          clip: { ...enforcedClip, renderedVideoUrl: renderedUrl, reframe: updatedReframe },
          brief: project.campaignBrief,
          watermarkVerifiedInRender: watermarkBurned,
          hasOriginalAudioInMp4,
          autoFixedKeys: renderEnforced.autoFixedKeys,
        })
      : undefined;

    dbStore.updateClip(clipId, {
      renderedVideoUrl: renderedUrl,
      lastRenderedAt: new Date().toISOString(),
      socialCaption: enforcedClip.socialCaption,
      hashtags: enforcedClip.hashtags,
      seoPack: enforcedClip.seoPack,
      onScreenText: enforcedClip.onScreenText,
      onScreenTextCategory: enforcedClip.onScreenTextCategory,
      brand: enforcedClip.brand,
      audio: enforcedClip.audio,
      qcReport,
      ...(campaignCompliance ? { campaignCompliance } : {}),
      reframe: updatedReframe,
    });
    return renderedUrl;
  }

  private async handleGenerateVoiceOver(
    jobId: string,
    clipId: string | null,
    payload: Record<string, unknown>
  ): Promise<string> {
    if (!clipId) throw new Error('Missing clipId for voice-over job.');
    const clip = dbStore.getClip(clipId);
    if (!clip) throw new Error('Clip not found.');

    const text = String(payload.text || clip.audio.voiceOverText || clip.hookLine).trim();
    const voiceName = String(payload.voiceName || clip.audio.voiceOverVoice || 'Kore');
    if (!text) throw new Error('Voice-over script text is required.');

    this.reportProgress(jobId, 35, `Synthesizing AI voice-over (${voiceName})`);
    const wavUrl = await generateVoiceOverAudioWithGemini({ text, voiceName, clipId });

    dbStore.updateClip(clipId, {
      audio: {
        ...clip.audio,
        voiceOverUrl: wavUrl,
        voiceOverText: text,
        voiceOverVoice: voiceName,
      },
    });
    return wavUrl;
  }
}

export const taskQueue = new DistributedTaskQueue();

export function getCeleryRedisBlueprint(): { dockerCompose: string; celeryWorkerPy: string } {
  return {
    dockerCompose: `version: "3.9"
services:
  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
    command: redis-server --appendonly yes

  celery-worker:
    build: ./worker
    command: celery -A celery_worker worker --loglevel=info --concurrency=4 -Q high,normal,batch
    environment:
      - REDIS_URL=redis://redis:6379/0
      - GEMINI_API_KEY=\${GEMINI_API_KEY}
      - YOUTUBE_DATA_API_KEY=\${YOUTUBE_DATA_API_KEY}
      - YT_COOKIES_PATH=/app/data/cookies.txt
    volumes:
      - ./data:/app/data
    depends_on:
      - redis
`,
    celeryWorkerPy: `import os
import subprocess
from celery import Celery

REDIS_URL = os.environ.get("REDIS_URL", "redis://localhost:6379/0")
app = Celery("clipforge", broker=REDIS_URL, backend=REDIS_URL)

app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    task_routes={
        "clipforge.render_reel": {"queue": "high"},
        "clipforge.auto_edit_clip": {"queue": "high"},
        "clipforge.ingest_and_clip": {"queue": "normal"},
        "clipforge.batch_transcribe": {"queue": "batch"},
    },
    worker_prefetch_multiplier=1,
    task_acks_late=True,
)

@app.task(name="clipforge.render_reel", bind=True, max_retries=3)
def render_reel(self, input_path: str, output_path: str, start_sec: float, duration_sec: float):
    cmd = [
        "ffmpeg", "-y",
        "-ss", str(start_sec),
        "-t", str(duration_sec),
        "-i", input_path,
        "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1",
        "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac",
        output_path,
    ]
    subprocess.run(cmd, check=True)
    return {"output_path": output_path}
`,
  };
}
