import { useMemo, useRef } from 'react';
import {
  ChevronFirst,
  ChevronLast,
  Pause,
  Play,
  Scissors,
  SkipBack,
  SkipForward,
  Volume2,
} from 'lucide-react';
import { formatTimecode, sliceTranscriptForRange } from '../shared/clipLogic';
import type { Clip, SceneCutPoint, TranscriptSegment } from '../shared/types';

interface EditorTimelineProps {
  clip: Clip;
  projectDuration: number;
  transcript: TranscriptSegment[];
  currentTime: number; // absolute time in seconds
  isPlaying: boolean;
  playbackRate: number;
  selectedBRollId: string | null;
  sceneCutPoints?: SceneCutPoint[];
  activeCutPointId?: string | null;
  onSelectCutPoint?: (cut: SceneCutPoint) => void;
  onTogglePlay: () => void;
  onSeek: (absTime: number) => void;
  onChangeRate: (rate: number) => void;
  onSetInPoint: () => void;
  onSetOutPoint: () => void;
  onRazorSplit: () => void;
  onSelectBRoll: (id: string | null) => void;
  onUpdateTrim: (startTime: number, endTime: number) => void;
}

export function EditorTimeline({
  clip,
  projectDuration,
  transcript,
  currentTime,
  isPlaying,
  playbackRate,
  selectedBRollId,
  sceneCutPoints = [],
  activeCutPointId = null,
  onSelectCutPoint,
  onTogglePlay,
  onSeek,
  onChangeRate,
  onSetInPoint,
  onSetOutPoint,
  onRazorSplit,
  onSelectBRoll,
  onUpdateTrim,
}: EditorTimelineProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const clipDuration = Math.max(1, clip.endTime - clip.startTime);
  const relPlayhead = Math.max(0, Math.min(clipDuration, currentTime - clip.startTime));
  const playheadPct = (relPlayhead / clipDuration) * 100;

  const captionBlocks = useMemo(
    () => sliceTranscriptForRange(transcript, clip.startTime, clip.endTime),
    [transcript, clip.startTime, clip.endTime]
  );

  // Deterministic visual audio waveform heights for track A1
  const waveformBars = useMemo(() => {
    const count = 84;
    const bars: number[] = [];
    for (let i = 0; i < count; i++) {
      const seed = Math.sin(i * 0.65 + clip.startTime) * 0.5 + Math.cos(i * 1.4) * 0.3;
      bars.push(Math.round(28 + Math.abs(seed) * 65));
    }
    return bars;
  }, [clip.startTime]);

  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    onSeek(Number((clip.startTime + ratio * clipDuration).toFixed(2)));
  };

  return (
    <section
      aria-label="Multi-track pro reel timeline"
      className="shrink-0 border-t border-white/[0.08] bg-[#0E0E12] px-5 py-2.5"
    >
      {/* Transport & NLE Tool Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] pb-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Jump to clip start"
            onClick={() => onSeek(clip.startTime)}
            className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-white"
          >
            <ChevronFirst className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Seek backward 3 seconds"
            onClick={() => onSeek(Math.max(clip.startTime, currentTime - 3))}
            className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-white"
          >
            <SkipBack className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
            onClick={onTogglePlay}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white text-[#09090B] transition-colors hover:bg-zinc-200"
          >
            {isPlaying ? (
              <Pause className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Play className="h-4 w-4 translate-x-0.5" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            aria-label="Seek forward 3 seconds"
            onClick={() => onSeek(Math.min(clip.endTime, currentTime + 3))}
            className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-white"
          >
            <SkipForward className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Jump to clip end"
            onClick={() => onSeek(clip.endTime)}
            className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-white"
          >
            <ChevronLast className="h-4 w-4" aria-hidden="true" />
          </button>

          <span className="ml-2 font-mono text-xs text-white tabular-nums">
            {formatTimecode(relPlayhead, true)}{' '}
            <span className="text-zinc-500">/ {formatTimecode(clipDuration, true)}</span>
          </span>
        </div>

        {/* Pro Trim & Razor Split Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onSetInPoint}
            className="rounded-md border border-white/[0.1] bg-[#16161C] px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-white/[0.08]"
          >
            Set In [
          </button>
          <button
            type="button"
            onClick={onSetOutPoint}
            className="rounded-md border border-white/[0.1] bg-[#16161C] px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-white/[0.08]"
          >
            Set Out ]
          </button>
          <button
            type="button"
            onClick={onRazorSplit}
            className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-3 py-1 text-xs font-medium text-indigo-200 hover:bg-indigo-500/25"
          >
            <Scissors className="h-3.5 w-3.5" aria-hidden="true" />
            Split at Playhead
          </button>

          <div className="ml-2 flex items-center gap-1.5 border-l border-white/[0.08] pl-3">
            <label htmlFor="trim-start-input" className="text-[11px] text-zinc-500">
              In
            </label>
            <input
              id="trim-start-input"
              type="number"
              min={0}
              max={Math.max(0, clip.endTime - 3)}
              step={0.5}
              value={clip.startTime}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0 && v < clip.endTime - 2) {
                  onUpdateTrim(v, clip.endTime);
                }
              }}
              className="w-20 rounded border border-white/[0.08] bg-[#09090B] px-2 py-1 font-mono text-xs text-white tabular-nums"
            />
            <label htmlFor="trim-end-input" className="text-[11px] text-zinc-500">
              Out
            </label>
            <input
              id="trim-end-input"
              type="number"
              min={clip.startTime + 3}
              max={Math.max(clip.endTime, projectDuration || 3600)}
              step={0.5}
              value={clip.endTime}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > clip.startTime + 2) {
                  onUpdateTrim(clip.startTime, v);
                }
              }}
              className="w-20 rounded border border-white/[0.08] bg-[#09090B] px-2 py-1 font-mono text-xs text-white tabular-nums"
            />
          </div>

          <label htmlFor="playback-rate-select" className="sr-only">
            Playback speed
          </label>
          <select
            id="playback-rate-select"
            value={playbackRate}
            onChange={(e) => onChangeRate(Number(e.target.value))}
            className="rounded-md border border-white/[0.08] bg-[#09090B] px-2 py-1 font-mono text-xs text-zinc-300"
          >
            <option value={0.5}>0.5x</option>
            <option value={1}>1.0x</option>
            <option value={1.25}>1.25x</option>
            <option value={1.5}>1.5x</option>
            <option value={2}>2.0x</option>
          </select>
        </div>
      </div>

      {/* 4 Synchronized Tracks */}
      <div className="mt-2 flex gap-3">
        {/* Track Labels */}
        <div className="w-24 shrink-0 space-y-1 pt-4 font-mono text-[11px] text-zinc-500">
          <div className="flex h-7 items-center">V2 B-Roll</div>
          <div className="flex h-7 items-center">T1 Captions</div>
          <div className="flex h-7 items-center text-zinc-300">V1 Video</div>
          <div className="flex h-7 items-center gap-1">
            <Volume2 className="h-3 w-3" aria-hidden="true" />
            <span>A1 Audio</span>
          </div>
        </div>

        {/* Interactive Timeline Lanes */}
        <div className="relative flex-1 overflow-hidden">
          {/* Time Ruler */}
          <div className="mb-1 flex justify-between font-mono text-[10px] text-zinc-500 tabular-nums">
            {[0, 0.25, 0.5, 0.75, 1].map((frac) => (
              <span key={frac}>{formatTimecode(clipDuration * frac)}</span>
            ))}
          </div>

          <div
            ref={trackRef}
            onClick={handleTrackClick}
            className="relative cursor-pointer select-none space-y-1"
            data-testid="timeline-tracks"
          >
            {/* V2 B-Roll Track */}
            <div className="relative h-7 rounded bg-[#141419] border border-white/[0.05]">
              {clip.bRoll.map((item) => {
                const leftPct = Math.max(0, Math.min(96, (item.startOffset / clipDuration) * 100));
                const widthPct = Math.max(6, Math.min(100 - leftPct, (item.duration / clipDuration) * 100));
                const selected = selectedBRollId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectBRoll(item.id);
                      onSeek(clip.startTime + item.startOffset);
                    }}
                    className={`absolute top-0.5 bottom-0.5 truncate rounded px-2 text-left text-[11px] font-medium transition-colors ${
                      selected
                        ? 'bg-emerald-500 text-[#09090B]'
                        : 'bg-emerald-500/25 text-emerald-200 hover:bg-emerald-500/35'
                    }`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            {/* T1 Captions Track */}
            <div className="relative h-7 overflow-hidden rounded bg-[#141419] border border-white/[0.05]">
              {captionBlocks.map((seg, idx) => {
                const relStart = Math.max(0, seg.start - clip.startTime);
                const nextSeg = captionBlocks[idx + 1];
                const nextRelStart = nextSeg
                  ? Math.max(relStart + 0.4, nextSeg.start - clip.startTime - 0.1)
                  : clipDuration;
                const relEnd = Math.min(clipDuration, nextRelStart, seg.end - clip.startTime);
                if (relEnd <= relStart + 0.1) return null;
                const leftPct = (relStart / clipDuration) * 100;
                const widthPct = Math.max(2, ((relEnd - relStart) / clipDuration) * 100 - 0.4);
                return (
                  <div
                    key={seg.id}
                    className="absolute top-0.5 bottom-0.5 truncate rounded bg-amber-400/20 px-1.5 text-[10px] leading-5 text-amber-200 border border-amber-400/25"
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    title={seg.text}
                  >
                    {seg.text}
                  </div>
                );
              })}
            </div>

            {/* V1 Primary Video Track + EDL Zoom Keyframes, Intelligent Cuts & AI Scene Cut Markers */}
            <div className="relative flex h-7 items-center justify-between overflow-hidden rounded border border-indigo-500/40 bg-indigo-500/15 px-3">
              {clip.editPlan?.intelligentCuttingEnabled &&
                clip.editPlan.cutSegments
                  .filter((s) => !s.keep)
                  .map((seg, i) => {
                    const leftPct = Math.max(0, Math.min(98, (seg.start / clipDuration) * 100));
                    const widthPct = Math.max(1.2, ((seg.end - seg.start) / clipDuration) * 100);
                    return (
                      <span
                        key={`cut-${i}`}
                        title={seg.note || `Trimmed (${seg.reason})`}
                        className="pointer-events-none absolute inset-y-0 bg-red-500/35 border-x border-red-400/50"
                        style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                      />
                    );
                  })}
              {clip.editPlan?.dynamicZoomEnabled &&
                clip.editPlan.zoomKeyframes
                  .filter((kf) => kf.scale > 1.01)
                  .map((kf, i) => {
                    const leftPct = Math.max(1, Math.min(97, (kf.startOffset / clipDuration) * 100));
                    return (
                      <span
                        key={`zkf-${i}`}
                        title={`Zoom ${kf.scale.toFixed(2)}x (${kf.momentType}): ${kf.reason}`}
                        className="pointer-events-none absolute top-1 h-1.5 w-1.5 -translate-x-1/2 rotate-45 bg-amber-300 shadow"
                        style={{ left: `${leftPct}%` }}
                      />
                    );
                  })}
              <span className="relative z-10 truncate text-xs font-medium text-indigo-100">
                {clip.title}
              </span>
              <span className="relative z-10 font-mono text-[11px] text-indigo-300 tabular-nums">
                {clip.reframe.aspectRatio} · {clip.reframe.layoutMode}
                {sceneCutPoints.length > 0 ? ` · ${sceneCutPoints.length} AI cuts` : ''}
              </span>
            </div>

            {/* A1 Audio & AI Voice-Over Waveform Track */}
            <div className="relative flex h-7 items-center gap-[2px] overflow-hidden rounded border border-white/[0.06] bg-[#141419] px-2">
              {waveformBars.map((h, i) => (
                <span
                  key={i}
                  className="flex-1 rounded-full bg-zinc-600/80"
                  style={{ height: `${Math.round(h * 0.65)}%` }}
                />
              ))}
              {clip.audio.voiceOverUrl && (
                <div className="absolute inset-y-1 left-1 w-1/3 rounded border border-indigo-400/50 bg-indigo-500/35 px-2 text-[10px] leading-7 font-medium text-white truncate">
                  AI Voice-Over ({clip.audio.voiceOverVoice})
                </div>
              )}
            </div>

            {/* Clickable AI Scene Cut-Point Markers spanning tracks */}
            {sceneCutPoints.map((cut) => {
              const leftPct = Math.max(1, Math.min(99, (cut.relTime / clipDuration) * 100));
              const isSelected = activeCutPointId === cut.id;
              const markerColor =
                cut.source === 'hybrid'
                  ? 'bg-emerald-400 border-emerald-200'
                  : cut.source === 'visual'
                    ? 'bg-sky-400 border-sky-200'
                    : 'bg-violet-400 border-violet-200';
              const lineColor =
                cut.source === 'hybrid'
                  ? 'border-emerald-400/70'
                  : cut.source === 'visual'
                    ? 'border-sky-400/60'
                    : 'border-violet-400/60';
              return (
                <button
                  key={cut.id}
                  type="button"
                  data-testid="timeline-scene-cut-marker"
                  aria-label={`Jump to ${cut.source} cut at ${formatTimecode(cut.relTime, true)}: ${cut.label}`}
                  title={`${cut.label} (${cut.confidence}% · ${cut.source}) — ${cut.reason}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectCutPoint?.(cut);
                    onSeek(cut.absTime);
                  }}
                  className="group absolute -top-1 bottom-0 z-10 w-3 -translate-x-1/2 cursor-pointer focus:outline-none"
                  style={{ left: `${leftPct}%` }}
                >
                  <span
                    className={`mx-auto block h-2.5 w-2.5 rotate-45 border transition-transform group-hover:scale-125 ${markerColor} ${
                      isSelected ? 'scale-125 ring-2 ring-white/80' : ''
                    }`}
                  />
                  <span
                    className={`mx-auto block h-[calc(100%-10px)] w-0 border-l border-dashed ${lineColor}`}
                  />
                </button>
              );
            })}

            {/* Vertical Scrubber Playhead */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-2 bottom-0 z-20 w-0.5 bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)]"
              style={{ left: `${playheadPct}%` }}
            >
              <div className="h-2.5 w-2.5 -translate-x-[4px] rounded-full bg-white" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
