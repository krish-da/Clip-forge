import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type CoverModelsResponse } from './api/client';
import { BrandKitsView } from './components/BrandKitsView';
import { ProReelEditor } from './components/ProReelEditor';
import { ProjectWorkspace } from './components/ProjectWorkspace';
import { ProjectsView } from './components/ProjectsView';
import { QueueMonitor } from './components/QueueMonitor';
import { StudioHome } from './components/StudioHome';
import { TopBar, type AppView } from './components/TopBar';
import type {
  AspectRatioMode,
  BRollLibraryAsset,
  BrandTemplate,
  Clip,
  HuggingFaceCoverModel,
  Project,
  QueueStateSnapshot,
  WatermarkPosition,
} from './shared/types';

const INITIAL_QUEUE: QueueStateSnapshot = {
  concurrency: 4,
  paused: false,
  brokerMode: 'local-sqlite',
  activeWorkers: 0,
  queuedCount: 0,
  completedCount: 0,
  failedCount: 0,
  jobs: [],
};

export default function App() {
  const [view, setView] = useState<AppView>('studio');
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [projectClips, setProjectClips] = useState<Clip[]>([]);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [brandTemplates, setBrandTemplates] = useState<BrandTemplate[]>([]);
  const [bRollLibrary, setBRollLibrary] = useState<BRollLibraryAsset[]>([]);
  const [queue, setQueue] = useState<QueueStateSnapshot>(INITIAL_QUEUE);
  const [coverModels, setCoverModels] = useState<CoverModelsResponse['models']>([]);
  const [selectedCoverModel, setSelectedCoverModel] = useState<HuggingFaceCoverModel>(
    'black-forest-labs/FLUX.1-dev'
  );
  const [generatingCoverIds, setGeneratingCoverIds] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<string | null>(null);

  const selectedProjectIdRef = useRef<string | null>(null);
  selectedProjectIdRef.current = selectedProject?.id ?? null;

  const autoCoverRequestedRef = useRef<Set<string>>(new Set());
  const prevCompletedCountRef = useRef<number>(0);
  const prevFailedCountRef = useRef<number>(0);
  const lastLiveRefreshRef = useRef<number>(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(message);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast((curr) => (curr === message ? null : curr));
    }, 3500);
  }, []);

  const refreshProjects = useCallback(async () => {
    try {
      const list = await api.listProjects();
      if (Array.isArray(list)) {
        setProjects(list);
        return list;
      }
    } catch {
      // Keep previous valid projects state on transient refresh failure
    }
    return [];
  }, []);

  const refreshSelectedProject = useCallback(async (projectId: string) => {
    const data = await api.getProject(projectId);
    if (data?.project) {
      setSelectedProject(data.project);
    }
    if (Array.isArray(data?.clips)) {
      setProjectClips(data.clips);
    }
    return {
      project: data.project,
      clips: Array.isArray(data?.clips) ? data.clips : [],
    };
  }, []);

  useEffect(() => {
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const bootstrap = async (attempt = 0) => {
      try {
        const [projList, brands, broll, qSnap, coverMeta] = await Promise.all([
          api.listProjects(),
          api.listBrandTemplates(),
          api.getBRollLibrary(),
          api.getQueue(),
          api.listCoverModels().catch(() => ({ hfConfigured: false, models: [] })),
        ]);
        if (!active) return;
        setProjects(Array.isArray(projList) ? projList : []);
        setBrandTemplates(Array.isArray(brands) ? brands : []);
        setBRollLibrary(Array.isArray(broll) ? broll : []);
        if (Array.isArray(coverMeta?.models) && coverMeta.models.length > 0) {
          setCoverModels(coverMeta.models);
        }
        if (qSnap && Array.isArray(qSnap.jobs)) {
          setQueue(qSnap);
          prevCompletedCountRef.current = qSnap.completedCount ?? 0;
          prevFailedCountRef.current = qSnap.failedCount ?? 0;
        }
        setLoading(false);
      } catch {
        if (!active) return;
        if (attempt < 2) {
          retryTimer = setTimeout(() => {
            if (active) void bootstrap(attempt + 1);
          }, 1200);
        } else {
          setLoading(false);
        }
      }
    };
    void bootstrap();

    const unsubscribe = api.subscribeQueueEvents((snap) => {
      if (!snap || !Array.isArray(snap.jobs)) return;
      setQueue(snap);
      const countChanged =
        snap.completedCount !== prevCompletedCountRef.current ||
        snap.failedCount !== prevFailedCountRef.current;

      if (countChanged) {
        prevCompletedCountRef.current = snap.completedCount;
        prevFailedCountRef.current = snap.failedCount;
        void refreshProjects();
        if (selectedProjectIdRef.current) {
          void refreshSelectedProject(selectedProjectIdRef.current).catch(() => {});
        }
        return;
      }

      // Stream partial clip renders into the open project as workers finish each MP4
      const activeProjectId = selectedProjectIdRef.current;
      if (activeProjectId) {
        const hasActiveProjectJob = snap.jobs.some(
          (j) => j.projectId === activeProjectId && j.status === 'running' && j.progress >= 25
        );
        const now = Date.now();
        if (hasActiveProjectJob && now - lastLiveRefreshRef.current > 2500) {
          lastLiveRefreshRef.current = now;
          void refreshSelectedProject(activeProjectId).catch(() => {});
        }
      }
    });

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe();
    };
  }, [refreshProjects, refreshSelectedProject]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [view, selectedProject?.id, selectedClipId]);

  const handleOpenProject = useCallback(
    async (projectId: string) => {
      try {
        const data = await refreshSelectedProject(projectId);
        setSelectedProject(data.project);
        setProjectClips(data.clips);
        setView('project');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not load project.';
        showToast(msg);
        void refreshProjects();
      }
    },
    [refreshSelectedProject, refreshProjects, showToast]
  );

  const handleOpenEditor = useCallback(
    async (clipId: string) => {
      setSelectedClipId(clipId);
      setView('editor');
    },
    []
  );

  const handleQuickAutoEdit = useCallback(async () => {
    const targetProject = selectedProject ?? projects[0];
    if (!targetProject) {
      setView('studio');
      showToast('Import a video link or file first to launch the Pro Reel Editor.');
      return;
    }
    try {
      const data = await refreshSelectedProject(targetProject.id);
      if (data.clips.length > 0) {
        setSelectedClipId(data.clips[0].id);
        setView('editor');
      } else {
        setView('project');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not open editor right now.';
      showToast(msg);
      void refreshProjects();
    }
  }, [projects, selectedProject, refreshSelectedProject, refreshProjects, showToast]);

  const handleSubmitUrl = async (payload: {
    url: string;
    clipPrompt: string;
    targetClipLength: Project['targetClipLength'];
    aspectRatio: AspectRatioMode;
    brandTemplateId: string | null;
    language: string;
    maxClips: number;
    campaignInstructions?: string;
    watermarkLogoUrl?: string | null;
    watermarkPosition?: WatermarkPosition;
  }) => {
    const { project } = await api.createProjectFromUrl(payload);
    await refreshProjects();
    await handleOpenProject(project.id);
    showToast(`Queued "${project.title}" on concurrent worker pool.`);
  };

  const handleSubmitFile = async (
    payload: {
      file: File;
      clipPrompt: string;
      targetClipLength: Project['targetClipLength'];
      aspectRatio: AspectRatioMode;
      brandTemplateId: string | null;
      language: string;
      maxClips: number;
      campaignInstructions?: string;
      watermarkLogoUrl?: string | null;
      watermarkPosition?: WatermarkPosition;
    },
    onProgress?: (progress: {
      loadedBytes: number;
      totalBytes: number;
      percent: number;
      chunkIndex: number;
      totalChunks: number;
      phase: 'init' | 'uploading' | 'finalizing' | 'done';
    }) => void
  ) => {
    const { project } = await api.createProjectFromChunkedUpload(payload, onProgress);
    await refreshProjects();
    await handleOpenProject(project.id);
    showToast(`Uploaded "${project.title}" for fast parallel transcription & clipping.`);
  };

  const handleDeleteProject = async (id: string) => {
    try {
      await api.deleteProject(id);
      await refreshProjects();
      if (selectedProject?.id === id) {
        setSelectedProject(null);
        setProjectClips([]);
        setView('projects');
      }
      showToast('Project deleted from local database.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to delete project.');
    }
  };

  const handleRenderClip = async (clipId: string) => {
    try {
      await api.renderClip(clipId);
      showToast('FFmpeg MP4 export + QC queued on high-priority worker.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not queue export.');
    }
  };

  const handleAutoEditClip = async (clipId: string) => {
    try {
      await api.autoEditClip(clipId);
      showToast('AI Auto-Edit queued.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not queue AI Auto-Edit.');
    }
  };

  const handleVerifyCompliance = useCallback(
    async (clipId: string) => {
      try {
        const res = await api.verifyClipCompliance(clipId, true);
        if (res?.clip) {
          setProjectClips((prev) => prev.map((c) => (c.id === res.clip.id ? res.clip : c)));
        }
        const rep = res?.campaignCompliance;
        if (rep) {
          showToast(
            rep.passed
              ? `Campaign rules verified (${rep.score}% · all checks passed).`
              : `Compliance checked (${rep.score}%) — review highlighted rule items.`
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Compliance check failed.');
      }
    },
    [showToast]
  );

  const handleGenerateCover = useCallback(
    async (clipId: string, modelOverride?: HuggingFaceCoverModel) => {
      const targetModel = modelOverride ?? selectedCoverModel;
      setGeneratingCoverIds((prev) => ({ ...prev, [clipId]: true }));
      try {
        const res = await api.generateClickbaitCover(clipId, { model: targetModel });
        if (res?.clip) {
          setProjectClips((prev) =>
            prev.map((c) => (c.id === res.clip.id ? res.clip : c))
          );
          showToast(
            res.meta.provider === 'gemini-image-edit'
              ? 'Generated AI-edited real-frame clickbait cover.'
              : 'Generated best-frame AI clickbait cover.'
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Cover generation failed.');
      } finally {
        setGeneratingCoverIds((prev) => {
          const next = { ...prev };
          delete next[clipId];
          return next;
        });
      }
    },
    [selectedCoverModel, showToast]
  );

  // Auto-generate SDXL clickbait covers for any rendered clip in the open workspace missing a cover
  useEffect(() => {
    if (view !== 'project' || !selectedProject) return;
    const isProjectBusy = queue.jobs.some(
      (j) =>
        j.projectId === selectedProject.id &&
        (j.status === 'running' || j.status === 'queued')
    );
    if (isProjectBusy) return;

    const missingCover = projectClips.find(
      (c) =>
        Boolean(c.renderedVideoUrl) &&
        !c.coverThumbnailUrl &&
        !autoCoverRequestedRef.current.has(c.id) &&
        !generatingCoverIds[c.id]
    );
    if (!missingCover) return;

    autoCoverRequestedRef.current.add(missingCover.id);
    void handleGenerateCover(missingCover.id, selectedCoverModel).catch(() => {});
  }, [view, selectedProject, projectClips, queue.jobs, generatingCoverIds, handleGenerateCover, selectedCoverModel]);

  const handleUploadBRoll = async (formData: FormData): Promise<BRollLibraryAsset> => {
    const created = await api.uploadBRollAsset(formData);
    setBRollLibrary((prev) => [created, ...prev]);
    showToast(`Added "${created.label}" to Contextual B-Roll Library.`);
    return created;
  };

  const handleDeleteBRoll = async (id: string) => {
    await api.deleteBRollAsset(id);
    setBRollLibrary((prev) => prev.filter((item) => item.id !== id));
    showToast('Removed custom B-roll asset.');
  };

  const handleDeleteClip = async (clipId: string) => {
    await api.deleteClip(clipId);
    setProjectClips((prev) => prev.filter((c) => c.id !== clipId));
    await refreshProjects();
    showToast('Clip removed.');
  };

  const handleGenerateMoreClips = async (payload: {
    clipPrompt: string;
    targetClipLength: Project['targetClipLength'];
    count: number;
  }) => {
    if (!selectedProject) return;
    await api.generateMoreClips(selectedProject.id, payload);
    showToast('Unlimited ClipAnything pass queued.');
  };

  const handleCreateBrand = async (payload: Omit<BrandTemplate, 'id' | 'createdAt'>) => {
    const created = await api.createBrandTemplate(payload);
    setBrandTemplates((prev) => [created, ...prev]);
    showToast(`Saved brand kit "${created.name}".`);
  };

  const handleDeleteBrand = async (id: string) => {
    await api.deleteBrandTemplate(id);
    setBrandTemplates((prev) => prev.filter((b) => b.id !== id));
    showToast('Brand kit deleted.');
  };

  const activeJobsCount = queue.activeWorkers + queue.queuedCount;

  const activeClip = useMemo(
    () => projectClips.find((c) => c.id === selectedClipId) ?? projectClips[0] ?? null,
    [projectClips, selectedClipId]
  );

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-100">
      <TopBar
        activeView={view}
        activeJobsCount={activeJobsCount}
        onNavigate={(next) => setView(next)}
        onNewProject={() => setView('studio')}
      />

      {loading ? (
        <main className="mx-auto max-w-[1440px] px-6 py-20">
          <div className="mx-auto max-w-3xl space-y-4">
            <div className="h-10 w-2/3 mx-auto rounded-lg bg-zinc-900 animate-pulse" />
            <div className="h-14 w-full rounded-xl bg-zinc-900 animate-pulse" />
            <div className="grid grid-cols-3 gap-5 pt-10">
              <div className="h-56 rounded-xl bg-zinc-900 animate-pulse" />
              <div className="h-56 rounded-xl bg-zinc-900 animate-pulse" />
              <div className="h-56 rounded-xl bg-zinc-900 animate-pulse" />
            </div>
          </div>
        </main>
      ) : (
        <>
          {view === 'studio' && (
            <StudioHome
              projects={projects}
              brandTemplates={brandTemplates}
              onSubmitUrl={handleSubmitUrl}
              onSubmitFile={handleSubmitFile}
              onOpenProject={handleOpenProject}
              onQuickAutoEdit={handleQuickAutoEdit}
            />
          )}

          {view === 'projects' && (
            <ProjectsView
              projects={projects}
              onOpenProject={handleOpenProject}
              onDeleteProject={handleDeleteProject}
              onCreateNew={() => setView('studio')}
            />
          )}

          {view === 'project' && selectedProject && (
            <ProjectWorkspace
              project={selectedProject}
              clips={projectClips}
              activeJobs={queue.jobs}
              coverModels={coverModels}
              selectedCoverModel={selectedCoverModel}
              generatingCoverIds={generatingCoverIds}
              onChangeCoverModel={setSelectedCoverModel}
              onBack={() => setView('projects')}
              onEditClip={handleOpenEditor}
              onRenderClip={handleRenderClip}
              onAutoEditClip={handleAutoEditClip}
              onGenerateCover={handleGenerateCover}
              onVerifyCompliance={handleVerifyCompliance}
              onDeleteClip={handleDeleteClip}
              onGenerateMoreClips={handleGenerateMoreClips}
            />
          )}

          {view === 'editor' && selectedProject && activeClip && (
            <ProReelEditor
              project={selectedProject}
              clip={activeClip}
              brandTemplates={brandTemplates}
              bRollLibrary={bRollLibrary}
              activeJobs={queue.jobs}
              onBack={() => setView('project')}
              onAutoEditClip={handleAutoEditClip}
              onUploadBRoll={handleUploadBRoll}
              onDeleteBRoll={handleDeleteBRoll}
              onClipSaved={(updated) => {
                setProjectClips((prev) =>
                  prev.map((c) => (c.id === updated.id ? updated : c))
                );
              }}
              onTranscriptSaved={(updatedProj) => {
                setSelectedProject(updatedProj);
              }}
              onSplitCompleted={(left, right) => {
                setProjectClips((prev) => {
                  const mapped = prev.map((c) => (c.id === left.id ? left : c));
                  return [...mapped, right];
                });
                void refreshProjects();
              }}
            />
          )}

          {view === 'queue' && (
            <QueueMonitor
              queue={queue}
              onUpdateConfig={async (cfg) => {
                const next = await api.updateQueueConfig(cfg);
                setQueue(next);
              }}
              onRetryJob={async (id) => {
                await api.retryJob(id);
                showToast('Task re-queued.');
              }}
              onCancelJob={async (id) => {
                await api.cancelJob(id);
                showToast('Task cancelled.');
              }}
              onClearCompleted={async () => {
                const next = await api.clearCompletedJobs();
                setQueue(next);
                showToast('Cleared finished queue history.');
              }}
              onOpenProject={handleOpenProject}
            />
          )}

          {view === 'brands' && (
            <BrandKitsView
              templates={brandTemplates}
              onCreate={handleCreateBrand}
              onDelete={handleDeleteBrand}
            />
          )}
        </>
      )}

      {/* Subtle Floating Toast Notification */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 rounded-lg border border-white/[0.15] bg-[#18181F] px-4 py-2.5 text-xs font-medium text-white shadow-xl"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
