import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { AspectRatioMode, BrandTemplate, CaptionPreset } from '../shared/types';

interface BrandKitsViewProps {
  templates: BrandTemplate[];
  onCreate: (payload: Omit<BrandTemplate, 'id' | 'createdAt'>) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

const HIGHLIGHT_SWATCHES = ['#FACC15', '#818CF8', '#34D399', '#38BDF8', '#FB7185', '#FFFFFF'];

export function BrandKitsView({ templates, onCreate, onDelete }: BrandKitsViewProps) {
  const [name, setName] = useState('');
  const [watermarkText, setWatermarkText] = useState('@yourbrand');
  const [watermarkPosition, setWatermarkPosition] =
    useState<BrandTemplate['watermarkPosition']>('top-right');
  const [aspectRatio, setAspectRatio] = useState<AspectRatioMode>('9:16');
  const [captionPreset, setCaptionPreset] = useState<CaptionPreset>('hormozi');
  const [highlightColor, setHighlightColor] = useState('#FACC15');
  const [uppercase, setUppercase] = useState(true);
  const [introTitleCard, setIntroTitleCard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleDelete = async (id: string) => {
    setDeleteError(null);
    setDeletingId(id);
    try {
      await onDelete(id);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete brand kit.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Enter a brand kit name.');
      return;
    }
    setSaving(true);
    try {
      await onCreate({
        name: name.trim(),
        watermarkText: watermarkText.trim(),
        watermarkPosition,
        aspectRatio,
        captionPreset,
        highlightColor,
        textColor: '#FFFFFF',
        uppercase,
        introTitleCard,
      });
      setName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save brand kit.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="mx-auto max-w-[1440px] px-6 py-10">
      <div className="border-b border-white/[0.08] pb-6">
        <h1 className="text-2xl font-bold tracking-tight text-white">Brand Kits</h1>
      </div>

      <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Create Brand Kit Form */}
        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-white/[0.08] bg-[#121216] p-6 lg:col-span-5"
        >
          <h2 className="text-base font-semibold text-white">Create Brand Kit</h2>

          <div className="mt-5 space-y-4">
            <div>
              <label htmlFor="bk-name" className="block text-xs font-medium text-zinc-300">
                Template Name
              </label>
              <input
                id="bk-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Tech Podcast Daily 9:16"
                className="mt-1.5 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="bk-watermark" className="block text-xs font-medium text-zinc-300">
                  Watermark Handle
                </label>
                <input
                  id="bk-watermark"
                  type="text"
                  value={watermarkText}
                  onChange={(e) => setWatermarkText(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="bk-wm-pos" className="block text-xs font-medium text-zinc-300">
                  Watermark Position
                </label>
                <select
                  id="bk-wm-pos"
                  value={watermarkPosition}
                  onChange={(e) =>
                    setWatermarkPosition(e.target.value as BrandTemplate['watermarkPosition'])
                  }
                  className="mt-1.5 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="top-right">Top Right</option>
                  <option value="top-left">Top Left</option>
                  <option value="bottom-right">Bottom Right</option>
                  <option value="none">Hidden</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="bk-aspect" className="block text-xs font-medium text-zinc-300">
                  Default Aspect Ratio
                </label>
                <select
                  id="bk-aspect"
                  value={aspectRatio}
                  onChange={(e) => setAspectRatio(e.target.value as AspectRatioMode)}
                  className="mt-1.5 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="9:16">9:16 Vertical</option>
                  <option value="1:1">1:1 Square</option>
                  <option value="16:9">16:9 Landscape</option>
                </select>
              </div>

              <div>
                <label htmlFor="bk-preset" className="block text-xs font-medium text-zinc-300">
                  Caption Style
                </label>
                <select
                  id="bk-preset"
                  value={captionPreset}
                  onChange={(e) => setCaptionPreset(e.target.value as CaptionPreset)}
                  className="mt-1.5 w-full rounded-lg border border-white/[0.1] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="hormozi">Hormozi Bold</option>
                  <option value="neon-pop">Neon Pop</option>
                  <option value="karaoke">Karaoke Sweep</option>
                  <option value="editorial-box">Editorial Glass</option>
                  <option value="kinetic">Kinetic Pop</option>
                  <option value="broadcast">Broadcast Lower-Third</option>
                  <option value="minimal">Minimal Studio</option>
                </select>
              </div>
            </div>

            <div>
              <span className="block text-xs font-medium text-zinc-300">
                Active Word Highlight Color
              </span>
              <div className="mt-2 flex items-center gap-2.5">
                {HIGHLIGHT_SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    aria-label={`Select highlight color ${hex}`}
                    onClick={() => setHighlightColor(hex)}
                    className={`h-7 w-7 rounded-full border-2 transition-transform ${
                      highlightColor === hex ? 'scale-110 border-white' : 'border-transparent'
                    }`}
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
            </div>

            <div className="flex items-center gap-6 pt-1">
              <label className="flex items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={uppercase}
                  onChange={(e) => setUppercase(e.target.checked)}
                  className="rounded accent-indigo-500"
                />
                Uppercase Captions
              </label>
              <label className="flex items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={introTitleCard}
                  onChange={(e) => setIntroTitleCard(e.target.checked)}
                  className="rounded accent-indigo-500"
                />
                2s Intro Title Card
              </label>
            </div>

            {error && <p className="text-xs text-red-400">{error}</p>}

            <button
              type="submit"
              disabled={saving}
              className="mt-2 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-[#09090B] transition-colors hover:bg-zinc-200 disabled:opacity-60"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {saving ? 'Saving...' : 'Save Brand Kit'}
            </button>
          </div>
        </form>

        {/* Saved Brand Kits Gallery */}
        <section className="lg:col-span-7">
          {deleteError && (
            <p
              role="alert"
              className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300"
            >
              {deleteError}
            </p>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {templates.map((tpl) => (
              <article
                key={tpl.id}
                className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#121216] p-5"
              >
                <div>
                  {/* Live mini caption preview */}
                  <div className="relative flex h-32 items-center justify-center overflow-hidden rounded-lg bg-gradient-to-br from-zinc-900 via-[#14141A] to-zinc-950 p-4">
                    {tpl.watermarkText && tpl.watermarkPosition !== 'none' && (
                      <span
                        className={`absolute text-[10px] font-semibold tracking-wider text-white/60 ${
                          tpl.watermarkPosition === 'top-left'
                            ? 'left-3 top-2.5'
                            : tpl.watermarkPosition === 'bottom-right'
                              ? 'bottom-2.5 right-3'
                              : 'right-3 top-2.5'
                        }`}
                      >
                        {tpl.watermarkText}
                      </span>
                    )}
                    <p
                      className={`text-center text-lg font-extrabold tracking-tight ${
                        tpl.uppercase ? 'uppercase' : ''
                      }`}
                    >
                      <span className="text-white">STOP </span>
                      <span style={{ color: tpl.highlightColor }}>SCROLLING</span>
                      <span className="text-white"> NOW</span>
                    </p>
                  </div>

                  <h3 className="mt-4 text-base font-semibold text-white">{tpl.name}</h3>
                  <p className="mt-1 text-xs text-zinc-400">
                    {tpl.aspectRatio} · {tpl.captionPreset} ·{' '}
                    {tpl.uppercase ? 'Uppercase' : 'Title case'}
                    {tpl.introTitleCard ? ' · Intro card' : ''}
                  </p>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-white/[0.06] pt-3">
                  <span className="font-mono text-xs text-zinc-500">
                    {tpl.watermarkText || 'No watermark'}
                  </span>
                  <button
                    type="button"
                    disabled={deletingId === tpl.id}
                    aria-label={`Delete brand kit ${tpl.name}`}
                    onClick={() => void handleDelete(tpl.id)}
                    className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-red-400 disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
