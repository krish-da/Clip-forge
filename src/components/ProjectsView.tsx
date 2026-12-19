import { useMemo, useState } from 'react';
import { FolderOpen, Search, Trash2 } from 'lucide-react';
import { formatTimecode } from '../shared/clipLogic';
import type { Project } from '../shared/types';

interface ProjectsViewProps {
  projects: Project[];
  onOpenProject: (id: string) => void;
  onDeleteProject: (id: string) => Promise<void>;
  onCreateNew: () => void;
}

export function ProjectsView({
  projects,
  onOpenProject,
  onDeleteProject,
  onCreateNew,
}: ProjectsViewProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'ready' | 'processing'>('all');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const safeProjects = Array.isArray(projects) ? projects : [];
    return safeProjects.filter((p) => {
      if (statusFilter === 'ready' && p.status !== 'ready') return false;
      if (statusFilter === 'processing' && p.status !== 'processing' && p.status !== 'queued') {
        return false;
      }
      if (query.trim()) {
        const q = query.toLowerCase();
        return (
          p.title.toLowerCase().includes(q) ||
          p.platform.toLowerCase().includes(q) ||
          p.language.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [projects, query, statusFilter]);

  const handleDelete = async (id: string) => {
    setDeleteError(null);
    setDeletingId(id);
    try {
      await onDeleteProject(id);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete project.');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <main className="mx-auto max-w-[1440px] px-6 py-10">
      <div className="flex flex-col justify-between gap-4 border-b border-white/[0.08] pb-6 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Projects</h1>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500"
              aria-hidden="true"
            />
            <label htmlFor="project-search" className="sr-only">
              Search projects
            </label>
            <input
              id="project-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search projects..."
              className="w-56 rounded-lg border border-white/[0.1] bg-[#121216] py-2 pl-9 pr-3 text-sm text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div className="inline-flex rounded-lg border border-white/[0.08] bg-[#121216] p-1">
            {(['all', 'ready', 'processing'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setStatusFilter(tab)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium capitalize whitespace-nowrap transition-colors ${
                  statusFilter === tab ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>
      </div>

      {deleteError && (
        <p
          role="alert"
          className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300"
        >
          {deleteError}
        </p>
      )}

      {filtered.length === 0 ? (
        <div className="mt-8 rounded-xl border border-white/[0.08] bg-[#121216] p-12 text-center">
          <p className="text-sm font-medium text-zinc-200">No matching projects found</p>
          <p className="mt-1 text-xs text-zinc-400">
            Adjust your filter or ingest a new video stream in the Studio.
          </p>
          <button
            type="button"
            onClick={onCreateNew}
            className="mt-5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-zinc-200"
          >
            Import First Video
          </button>
        </div>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-xl border border-white/[0.08] bg-[#121216]">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead>
              <tr className="border-b border-white/[0.08] text-xs font-medium text-zinc-400">
                <th className="px-5 py-3.5">Project</th>
                <th className="px-4 py-3.5">Source</th>
                <th className="px-4 py-3.5 text-right">Duration</th>
                <th className="px-4 py-3.5 text-right">Clips</th>
                <th className="px-4 py-3.5">Status</th>
                <th className="px-5 py-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {filtered.map((project) => (
                <tr key={project.id} className="transition-colors hover:bg-white/[0.02]">
                  <td className="px-5 py-3.5">
                    <div className="flex items-center gap-3.5">
                      {project.thumbnailUrl ? (
                        <img
                          src={project.thumbnailUrl}
                          alt={project.title}
                          referrerPolicy="no-referrer"
                          className="h-11 w-20 shrink-0 rounded-md object-cover bg-zinc-900"
                        />
                      ) : (
                        <div className="flex h-11 w-20 shrink-0 items-center justify-center rounded-md bg-zinc-900 text-[10px] text-zinc-500">
                          Video
                        </div>
                      )}
                      <div className="min-w-0">
                        <p className="truncate font-medium text-white max-w-md">{project.title}</p>
                        <p className="mt-0.5 text-xs text-zinc-500 font-mono tabular-nums">
                          {project.language} · {(project.transcriptCount ?? project.transcript.length).toLocaleString()} cues
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3.5 text-xs capitalize text-zinc-300">
                    {project.platform}
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono text-xs text-zinc-300 tabular-nums">
                    {project.duration > 0 ? formatTimecode(project.duration) : '--:--'}
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono text-xs text-zinc-200 tabular-nums">
                    {project.clipCount}
                  </td>
                  <td className="px-4 py-3.5 text-xs">
                    <span
                      className={
                        project.status === 'ready'
                          ? 'text-emerald-400'
                          : project.status === 'failed'
                            ? 'text-red-400'
                            : 'text-amber-400'
                      }
                    >
                      {project.status === 'ready'
                        ? 'Ready'
                        : project.status === 'failed'
                          ? 'Failed'
                          : 'Processing'}
                    </span>
                  </td>
                  <td className="px-5 py-3.5 text-right">
                    <div className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenProject(project.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] px-3 py-1.5 text-xs font-medium text-white whitespace-nowrap hover:bg-white/[0.06]"
                      >
                        <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        Open
                      </button>
                      <button
                        type="button"
                        disabled={deletingId === project.id}
                        aria-label={`Delete project ${project.title}`}
                        onClick={() => handleDelete(project.id)}
                        className="rounded-lg border border-white/[0.08] p-1.5 text-zinc-400 hover:border-red-500/40 hover:text-red-400 disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
