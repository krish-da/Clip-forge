import { Film } from 'lucide-react';

export type AppView = 'studio' | 'projects' | 'project' | 'editor' | 'queue' | 'brands';

interface TopBarProps {
  activeView: AppView;
  activeJobsCount: number;
  onNavigate: (view: AppView) => void;
  onNewProject: () => void;
}

export function TopBar({
  activeView,
  activeJobsCount,
  onNavigate,
  onNewProject,
}: TopBarProps) {
  const navItems: Array<{ id: AppView; label: string }> = [
    { id: 'studio', label: 'Studio' },
    { id: 'projects', label: 'Projects' },
    { id: 'queue', label: activeJobsCount > 0 ? `Queue (${activeJobsCount})` : 'Queue' },
    { id: 'brands', label: 'Brand Kits' },
  ];

  const isSelected = (id: AppView) => {
    if (id === 'projects' && (activeView === 'project' || activeView === 'editor')) {
      return true;
    }
    return activeView === id;
  };

  return (
    <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#09090B]/95 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-8 px-6">
        {/* Zone 1: Single-line Brand Wordmark */}
        <button
          type="button"
          onClick={() => onNavigate('studio')}
          className="flex shrink-0 items-center gap-2.5 text-lg font-bold tracking-tight text-white whitespace-nowrap transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-md"
        >
          <Film className="h-5 w-5 text-white" aria-hidden="true" />
          <span style={{ fontFamily: 'var(--font-display)' }}>ClipForge</span>
        </button>

        {/* Zone 2: 4 single-line text navigation links */}
        <nav aria-label="Primary navigation" className="flex items-center gap-7 overflow-x-auto">
          {navItems.map((item) => {
            const active = isSelected(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`relative py-2 text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded ${
                  active ? 'text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                {item.label}
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-white"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: 1 Primary CTA button */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={onNewProject}
            className="rounded-lg bg-white px-4 py-2 text-sm font-semibold text-[#09090B] whitespace-nowrap shrink-0 transition-colors hover:bg-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
          >
            New Project
          </button>
        </div>
      </div>
    </header>
  );
}
