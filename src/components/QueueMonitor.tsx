import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Code2,
  Download,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { api, type ExtractorStatus } from '../api/client';
import type { QueueJob, QueueStateSnapshot } from '../shared/types';
import { buildSafeDownloadFilename, downloadMediaFile } from '../utils/download';

interface QueueMonitorProps {
  queue: QueueStateSnapshot;
  onUpdateConfig: (cfg: { concurrency?: number; paused?: boolean }) => Promise<void>;
  onRetryJob: (jobId: string) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  onClearCompleted: () => Promise<void>;
  onOpenProject: (projectId: string) => void;
}

export function QueueMonitor({
  queue,
  onUpdateConfig,
  onRetryJob,
  onCancelJob,
  onClearCompleted,
  onOpenProject,
}: QueueMonitorProps) {
  const [filter, setFilter] = useState<'all' | 'active' | 'completed' | 'failed'>('all');
  const [blueprint, setBlueprint] = useState<{
    dockerCompose: string;
    celeryWorkerPy: string;
  } | null>(null);
  const [loadingBlueprint, setLoadingBlueprint] = useState(false);
  const [extractor, setExtractor] = useState<ExtractorStatus | null>(null);
  const [cookiesMsg, setCookiesMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [uploadingCookies, setUploadingCookies] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const cookiesInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api
      .getExtractorStatus()
      .then(setExtractor)
      .catch(() => {});
  }, []);

  const handleCookiesFileSelected = async (file: File | null) => {
    if (!file) return;
    setUploadingCookies(true);
    setCookiesMsg(null);
    try {
      const content = await file.text();
      const res = await api.uploadYouTubeCookies(content);
      setExtractor(res.status);
      if (res.liveCheck?.rotated) {
        setCookiesMsg({
          kind: 'err',
          text: res.liveCheck.message,
        });
      } else {
        setCookiesMsg({
          kind: 'ok',
          text:
            res.liveCheck?.message ||
            `Loaded ${res.lineCount} YouTube session cookies — 100% free unlimited 4K extraction unlocked!`,
        });
      }
    } catch (err) {
      setCookiesMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save cookies.txt.',
      });
    } finally {
      setUploadingCookies(false);
      if (cookiesInputRef.current) cookiesInputRef.current.value = '';
    }
  };

  const handleClearCookies = async () => {
    setCookiesMsg(null);
    try {
      const res = await api.clearYouTubeCookies();
      setExtractor(res.status);
      setCookiesMsg({ kind: 'ok', text: 'Cleared cookies.txt from local storage.' });
    } catch (err) {
      setCookiesMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to clear cookies.txt.',
      });
    }
  };

  const visibleJobs = queue.jobs.filter((job) => {
    if (filter === 'active') return job.status === 'running' || job.status === 'queued';
    if (filter === 'completed') return job.status === 'completed';
    if (filter === 'failed') return job.status === 'failed' || job.status === 'cancelled';
    return true;
  });

  const runQueueAction = async (fn: () => Promise<void>, fallbackMessage: string) => {
    setQueueError(null);
    try {
      await fn();
    } catch (err) {
      setQueueError(err instanceof Error ? err.message : fallbackMessage);
    }
  };

  const handleOpenBlueprint = async () => {
    setLoadingBlueprint(true);
    setQueueError(null);
    try {
      const data = await api.getCeleryBlueprint();
      setBlueprint(data);
    } catch (err) {
      setQueueError(
        err instanceof Error ? err.message : 'Failed to load Celery worker configuration.'
      );
    } finally {
      setLoadingBlueprint(false);
    }
  };

  const downloadTextFile = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const statusColor = (status: QueueJob['status']) => {
    switch (status) {
      case 'completed':
        return 'text-emerald-400';
      case 'running':
        return 'text-indigo-400';
      case 'queued':
        return 'text-amber-400';
      case 'failed':
        return 'text-red-400';
      default:
        return 'text-zinc-500';
    }
  };

  return (
    <main className="mx-auto max-w-[1440px] px-6 py-10">
      <div className="flex flex-col justify-between gap-4 border-b border-white/[0.08] pb-6 lg:flex-row lg:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Processing Queue</h1>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() =>
              void runQueueAction(
                () => onUpdateConfig({ paused: !queue.paused }),
                'Failed to update queue state.'
              )
            }
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-[#121216] px-3.5 py-2 text-xs font-medium text-white whitespace-nowrap hover:bg-white/[0.06]"
          >
            {queue.paused ? (
              <>
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                Resume Workers
              </>
            ) : (
              <>
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                Pause Queue
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleOpenBlueprint}
            disabled={loadingBlueprint}
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-[#121216] px-3.5 py-2 text-xs font-medium text-white whitespace-nowrap hover:bg-white/[0.06]"
          >
            <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
            Celery + Redis Config
          </button>

          <button
            type="button"
            onClick={() =>
              void runQueueAction(onClearCompleted, 'Failed to clear finished tasks.')
            }
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.08] px-3.5 py-2 text-xs font-medium text-zinc-300 whitespace-nowrap hover:border-white/20 hover:text-white"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Clear Finished
          </button>
        </div>
      </div>

      {queueError && (
        <p
          role="alert"
          className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300"
        >
          {queueError}
        </p>
      )}

      {/* 4-column Worker Pool Summary & Concurrency Slider */}
      <section className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-white/[0.08] bg-[#121216] p-5">
          <p className="text-xs text-zinc-400">Active Workers</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-white tabular-nums">
            {queue.activeWorkers} / {queue.concurrency}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Broker: {queue.brokerMode === 'redis-celery' ? 'Redis + Celery' : 'Local SQLite Queue'}
          </p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#121216] p-5">
          <p className="text-xs text-zinc-400">Queued Tasks</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-white tabular-nums">
            {queue.queuedCount}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Priority lanes: high · normal · batch
          </p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#121216] p-5">
          <p className="text-xs text-zinc-400">Completed / Failed</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-white tabular-nums">
            {queue.completedCount}{' '}
            <span className="text-base font-normal text-zinc-500">/ {queue.failedCount}</span>
          </p>
          <p className="mt-1 text-xs text-zinc-500">Persisted across server restarts</p>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#121216] p-5">
          <div className="flex items-center justify-between">
            <label htmlFor="worker-concurrency-slider" className="text-xs text-zinc-400">
              Worker Concurrency
            </label>
            <span className="font-mono text-xs font-semibold text-white tabular-nums">
              {queue.concurrency} slots
            </span>
          </div>
          <input
            id="worker-concurrency-slider"
            type="range"
            min={1}
            max={8}
            step={1}
            value={queue.concurrency}
            onChange={(e) =>
              void runQueueAction(
                () => onUpdateConfig({ concurrency: Number(e.target.value) }),
                'Failed to update worker concurrency.'
              )
            }
            className="mt-3 w-full accent-indigo-500"
          />
          <p className="mt-1 text-xs text-zinc-500">
            Scale parallel FFmpeg &amp; Gemini workers (1–8)
          </p>
        </div>
      </section>

      {/* Free Unlimited Stream Extractor (yt-dlp + Zero-Loss Surgical Range Slicing) */}
      <section
        aria-label="Free stream extractor engine"
        className="mt-5 rounded-xl border border-white/[0.08] bg-[#121216] p-5"
      >
        <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-white">
                Free Unlimited Multi-Client Stream Engine
              </h2>
              {extractor?.ytDlpReady && (
                <span className="inline-flex items-center gap-1 font-mono text-xs text-emerald-400">
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  yt-dlp {extractor.ytDlpVersion || 'ready'}
                </span>
              )}
              {extractor?.cookiesLoaded &&
                extractor.cookiesAuthValid !== false &&
                !extractor.cookiesExpired &&
                !extractor.cookiesRotated && (
                  <span className="font-mono text-xs text-indigo-300">
                    · cookies.txt active
                  </span>
                )}
              {extractor?.cookiesLoaded && extractor.cookiesRotated && (
                <span className="font-mono text-xs text-amber-400">
                  · cookies.txt rotated by YouTube — export fresh in Incognito &amp; close Incognito
                </span>
              )}
              {extractor?.cookiesLoaded && !extractor.cookiesRotated && extractor.cookiesExpired && (
                <span className="font-mono text-xs text-amber-400">
                  · cookies.txt expired — replace with a fresh incognito export
                </span>
              )}
              {extractor?.cookiesLoaded &&
                !extractor.cookiesRotated &&
                !extractor.cookiesExpired &&
                extractor.cookiesAuthValid === false && (
                  <span className="font-mono text-xs text-amber-400">
                    · cookies.txt incomplete — re-upload signed-in cookies
                  </span>
                )}
            </div>
            <p className="mt-1 text-xs text-zinc-400">
              {extractor?.cookiesLoaded && extractor.cookiesRotated
                ? 'YouTube invalidated this cookie session because the browser tab rotated it. Export fresh cookies from a new Incognito window, immediately close Incognito, and click Replace — or upload local MP4/MKV files directly (supports up to 16 GB via 4 MB chunked upload).'
                : extractor?.cookiesLoaded && extractor.cookiesExpired
                  ? 'Saved cookies.txt session tokens expired. Multi-client yt-dlp fallback stays active automatically; upload a fresh incognito cookies.txt once to unlock cloud YouTube links.'
                  : extractor?.cookiesLoaded && extractor.cookiesAuthValid === false
                    ? 'Existing cookies.txt is missing YouTube login tokens (SID / LOGIN_INFO). Re-upload a fresh signed-in export once; read-only protection keeps it intact permanently.'
                    : 'Zero-Cobalt multi-client yt-dlp + Node JS runtime with 4K surgical byte-range slicing and 4 MB chunked local upload (up to 16 GB).'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <input
              ref={cookiesInputRef}
              id="yt-cookies-upload"
              type="file"
              accept=".txt,text/plain"
              onChange={(e) => void handleCookiesFileSelected(e.target.files?.[0] ?? null)}
              className="sr-only"
            />
            <button
              type="button"
              disabled={uploadingCookies}
              onClick={() => cookiesInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#09090B] px-3.5 py-2 text-xs font-medium text-white whitespace-nowrap hover:bg-white/[0.06] disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              {uploadingCookies
                ? 'Saving...'
                : extractor?.cookiesLoaded
                  ? 'Replace cookies.txt'
                  : 'Upload Free cookies.txt'}
            </button>
            {extractor?.cookiesLoaded && (
              <button
                type="button"
                onClick={() => void handleClearCookies()}
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] px-3 py-2 text-xs text-zinc-400 hover:border-red-500/40 hover:text-red-300"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                Remove
              </button>
            )}
          </div>
        </div>
        {cookiesMsg && (
          <p
            role={cookiesMsg.kind === 'err' ? 'alert' : 'status'}
            className={`mt-2.5 text-xs ${
              cookiesMsg.kind === 'err' ? 'text-red-400' : 'text-emerald-300'
            }`}
          >
            {cookiesMsg.text}
          </p>
        )}
      </section>

      {/* Filter Bar */}
      <div className="mt-8 flex items-center justify-between gap-4">
        <div className="inline-flex rounded-lg border border-white/[0.08] bg-[#121216] p-1">
          {(['all', 'active', 'completed', 'failed'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium capitalize whitespace-nowrap transition-colors ${
                filter === tab ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>
        <span className="font-mono text-xs text-zinc-500 tabular-nums">
          {visibleJobs.length} tasks shown
        </span>
      </div>

      {/* Live Job Table */}
      <div className="mt-4 overflow-x-auto rounded-xl border border-white/[0.08] bg-[#121216]">
        {visibleJobs.length === 0 ? (
          <div className="p-10 text-center text-sm text-zinc-400">
            No tasks in this queue filter.
          </div>
        ) : (
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead>
              <tr className="border-b border-white/[0.08] text-xs font-medium text-zinc-400">
                <th className="px-5 py-3">Task</th>
                <th className="px-4 py-3">Worker</th>
                <th className="px-4 py-3">Stage</th>
                <th className="px-4 py-3">Progress</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-5 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {visibleJobs.map((job) => (
                <tr key={job.id} className="hover:bg-white/[0.02]">
                  <td className="px-5 py-3.5">
                    <button
                      type="button"
                      onClick={() => onOpenProject(job.projectId)}
                      className="text-left font-medium text-white hover:underline"
                    >
                      {job.title}
                    </button>
                    <p className="mt-0.5 font-mono text-xs text-zinc-500">
                      {job.type} · priority {job.priority} · attempt {job.attempts}/{job.maxAttempts}
                    </p>
                    {job.error && (
                      <p className="mt-1 text-xs text-red-400">{job.error}</p>
                    )}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-zinc-400">
                    {job.workerId ?? 'unassigned'}
                  </td>
                  <td className="px-4 py-3.5 text-xs text-zinc-300 max-w-xs truncate">
                    {job.stage}
                  </td>
                  <td className="px-4 py-3.5 w-44">
                    <div className="flex items-center gap-2.5">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                        <div
                          className="h-full bg-indigo-500 transition-all duration-300"
                          style={{ width: `${job.progress}%` }}
                        />
                      </div>
                      <span className="w-9 text-right font-mono text-xs text-zinc-300 tabular-nums">
                        {job.progress}%
                      </span>
                    </div>
                  </td>
                  <td className={`px-4 py-3.5 text-xs font-medium capitalize ${statusColor(job.status)}`}>
                    {job.status}
                  </td>
                  <td className="px-5 py-3.5 text-right">
                    <div className="inline-flex items-center gap-2">
                      {job.resultUrl && job.status === 'completed' && (
                        <button
                          type="button"
                          onClick={() => {
                            void downloadMediaFile(
                              job.resultUrl!,
                              buildSafeDownloadFilename(job.title, 'mp4')
                            ).catch(() => {});
                          }}
                          className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 text-xs font-semibold text-[#09090B] hover:bg-zinc-200"
                        >
                          <Download className="h-3 w-3" aria-hidden="true" />
                          Download
                        </button>
                      )}
                      {(job.status === 'failed' || job.status === 'cancelled') && (
                        <button
                          type="button"
                          onClick={() =>
                            void runQueueAction(() => onRetryJob(job.id), 'Failed to retry task.')
                          }
                          aria-label={`Retry job ${job.title}`}
                          className="inline-flex items-center gap-1 rounded-md border border-white/[0.12] px-2.5 py-1 text-xs text-white hover:bg-white/[0.06]"
                        >
                          <RotateCcw className="h-3 w-3" aria-hidden="true" />
                          Retry
                        </button>
                      )}
                      {(job.status === 'queued' || job.status === 'running') && (
                        <button
                          type="button"
                          onClick={() =>
                            void runQueueAction(
                              () => onCancelJob(job.id),
                              'Failed to cancel task.'
                            )
                          }
                          aria-label={`Cancel job ${job.title}`}
                          className="inline-flex items-center gap-1 rounded-md border border-white/[0.12] px-2.5 py-1 text-xs text-zinc-300 hover:border-red-500/40 hover:text-red-400"
                        >
                          <XCircle className="h-3 w-3" aria-hidden="true" />
                          Cancel
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Celery + Redis Local Docker Blueprint Modal */}
      {blueprint && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Celery and Redis distributed worker configuration"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <div className="max-h-[85vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-white/[0.12] bg-[#121216] p-6">
            <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
              <div>
                <h2 className="text-lg font-bold text-white">
                  Celery + Redis External Worker Stack
                </h2>
                <p className="mt-1 text-xs text-zinc-400">
                  The local SQLite worker pool runs automatically out of the box. Use these ready-to-run files to scale across distributed Redis + Python Celery nodes locally.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Celery configuration modal"
                onClick={() => setBlueprint(null)}
                className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-5 space-y-5">
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs text-zinc-300">docker-compose.yml</span>
                  <button
                    type="button"
                    onClick={() => downloadTextFile('docker-compose.yml', blueprint.dockerCompose)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-400 hover:text-indigo-300"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Download
                  </button>
                </div>
                <pre className="mt-2 overflow-x-auto rounded-lg border border-white/[0.08] bg-[#09090B] p-4 font-mono text-xs text-zinc-300">
                  {blueprint.dockerCompose}
                </pre>
              </div>

              <div>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs text-zinc-300">worker/celery_worker.py</span>
                  <button
                    type="button"
                    onClick={() => downloadTextFile('celery_worker.py', blueprint.celeryWorkerPy)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-400 hover:text-indigo-300"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Download
                  </button>
                </div>
                <pre className="mt-2 overflow-x-auto rounded-lg border border-white/[0.08] bg-[#09090B] p-4 font-mono text-xs text-zinc-300">
                  {blueprint.celeryWorkerPy}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
