import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Image as ImageIcon,
  KeyRound,
  Link2,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api, type ExtractorStatus } from '../api/client';
import { formatTimecode } from '../shared/clipLogic';
import { formatFileSize, type ChunkedUploadProgress } from '../shared/chunkedUpload';
import type {
  AspectRatioMode,
  BrandTemplate,
  Project,
  WatermarkPosition,
} from '../shared/types';

interface StudioHomeProps {
  projects: Project[];
  brandTemplates: BrandTemplate[];
  onSubmitUrl: (payload: {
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
  }) => Promise<void>;
  onSubmitFile: (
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
    onProgress?: (progress: ChunkedUploadProgress) => void
  ) => Promise<void>;
  onOpenProject: (projectId: string) => void;
  onQuickAutoEdit: () => void;
}

export function StudioHome({
  projects,
  brandTemplates,
  onSubmitUrl,
  onSubmitFile,
  onOpenProject,
  onQuickAutoEdit,
}: StudioHomeProps) {
  const [inputMode, setInputMode] = useState<'url' | 'upload'>('url');
  const [videoUrl, setVideoUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [clipPrompt, setClipPrompt] = useState('');
  const [targetClipLength, setTargetClipLength] = useState<Project['targetClipLength']>('10-30');
  const [aspectRatio, setAspectRatio] = useState<AspectRatioMode>('9:16');
  const [brandTemplateId, setBrandTemplateId] = useState<string>('');
  const [language, setLanguage] = useState('English');
  const [maxClips, setMaxClips] = useState<number>(6);
  const [campaignInstructions, setCampaignInstructions] = useState('');
  const [watermarkLogoUrl, setWatermarkLogoUrl] = useState('');
  const [logoUrlInput, setLogoUrlInput] = useState('');
  const [watermarkPosition, setWatermarkPosition] = useState<WatermarkPosition>('bottom-right');
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoNotice, setLogoNotice] = useState<string | null>(null);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<ChunkedUploadProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [extractorStatus, setExtractorStatus] = useState<ExtractorStatus | null>(null);
  const [cookieBusy, setCookieBusy] = useState(false);
  const [cookieNotice, setCookieNotice] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cookieFileRef = useRef<HTMLInputElement>(null);
  const logoFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .getExtractorStatus()
      .then(setExtractorStatus)
      .catch(() => {});
  }, []);

  const handleLogoFileUpload = async (file: File | undefined) => {
    if (!file) return;
    setLogoBusy(true);
    setLogoError(null);
    setLogoNotice(null);
    try {
      const res = await api.uploadLogoAsset(file);
      setWatermarkLogoUrl(res.logoUrl);
      setLogoUrlInput('');
      setLogoNotice(`Attached logo "${res.filename || file.name}" for automatic reel watermarking.`);
    } catch (err) {
      setLogoError(err instanceof Error ? err.message : 'Logo upload failed.');
    } finally {
      setLogoBusy(false);
    }
  };

  const handleLogoUrlImport = async () => {
    const trimmed = logoUrlInput.trim();
    if (!trimmed) {
      setLogoError('Paste a direct PNG/WebP/SVG logo URL first, or upload the logo file.');
      return;
    }
    setLogoBusy(true);
    setLogoError(null);
    setLogoNotice(null);
    try {
      const res = await api.importLogoFromUrl(trimmed);
      setWatermarkLogoUrl(res.logoUrl);
      setLogoNotice('Logo fetched and attached for automatic reel watermarking.');
    } catch (err) {
      setLogoError(err instanceof Error ? err.message : 'Could not fetch logo from that link.');
    } finally {
      setLogoBusy(false);
    }
  };

  const handleQuickCookieUpload = async (file: File | undefined) => {
    if (!file) return;
    setCookieBusy(true);
    setCookieNotice(null);
    setErrorMsg(null);
    try {
      const content = await file.text();
      const res = await api.uploadYouTubeCookies(content);
      setExtractorStatus(res.status);
      if (res.liveCheck?.rotated) {
        setErrorMsg(res.liveCheck.message);
      } else {
        setCookieNotice(
          res.liveCheck?.message || `Loaded ${res.lineCount} YouTube session cookies.`
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Invalid cookies.txt file.');
    } finally {
      setCookieBusy(false);
    }
  };

  const handleQuickCookieClear = async () => {
    setCookieBusy(true);
    setCookieNotice(null);
    setErrorMsg(null);
    try {
      const res = await api.clearYouTubeCookies();
      setExtractorStatus(res.status);
      setCookieNotice('Cleared cookies.txt from local storage.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to clear cookies.txt.');
    } finally {
      setCookieBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (inputMode === 'url') {
      if (!videoUrl.trim()) {
        setErrorMsg('Paste a YouTube, Twitch, Vimeo, Loom, or Google Drive link first.');
        return;
      }
      setSubmitting(true);
      try {
        await onSubmitUrl({
          url: videoUrl.trim(),
          clipPrompt: clipPrompt.trim(),
          targetClipLength,
          aspectRatio,
          brandTemplateId: brandTemplateId || null,
          language,
          maxClips,
          campaignInstructions: campaignInstructions.trim() || undefined,
          watermarkLogoUrl: watermarkLogoUrl.trim() || logoUrlInput.trim() || null,
          watermarkPosition,
        });
        setVideoUrl('');
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to start clipping job.');
      } finally {
        setSubmitting(false);
      }
    } else {
      if (!selectedFile) {
        setErrorMsg('Select a local video or audio file (.mp4, .mov, .webm, .mp3, .wav).');
        return;
      }
      setSubmitting(true);
      setUploadProgress(null);
      try {
        const resolvedLogo = watermarkLogoUrl.trim() || logoUrlInput.trim() || null;
        await onSubmitFile(
          {
            file: selectedFile,
            clipPrompt: clipPrompt.trim(),
            targetClipLength,
            aspectRatio,
            brandTemplateId: brandTemplateId || null,
            language,
            maxClips,
            campaignInstructions: campaignInstructions.trim() || undefined,
            watermarkLogoUrl: resolvedLogo,
            watermarkPosition,
          },
          (progress) => setUploadProgress(progress)
        );
        setSelectedFile(null);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Upload failed.');
      } finally {
        setSubmitting(false);
        setUploadProgress(null);
      }
    }
  };

  const safeProjects = Array.isArray(projects) ? projects : [];

  return (
    <main className="mx-auto max-w-[1440px] px-6 pb-16 pt-12">
      {/* Focused Hero: 1 Crisp Meaningful Slogan + Direct Action Bar */}
      <section className="mx-auto max-w-3xl text-center">
        <h1
          className="mx-auto max-w-2xl text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-[3.1rem] lg:leading-[1.08]"
          style={{ textWrap: 'balance' }}
        >
          One link. Score-ranked viral reels with AI covers.
        </h1>

        <form onSubmit={handleSubmit} className="mx-auto mt-8 text-left">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Source input mode"
              className="inline-flex items-center rounded-lg border border-white/[0.08] bg-[#121216] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={inputMode === 'url'}
                onClick={() => {
                  setInputMode('url');
                  setErrorMsg(null);
                }}
                className={`flex items-center gap-2 rounded-md px-3.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  inputMode === 'url'
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                Video Link
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inputMode === 'upload'}
                onClick={() => {
                  setInputMode('upload');
                  setErrorMsg(null);
                }}
                className={`flex items-center gap-2 rounded-md px-3.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  inputMode === 'upload'
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Local File
              </button>
            </div>

            <div className="flex items-center gap-3">
              <label htmlFor="quick-clip-count" className="sr-only">
                Number of clips
              </label>
              <select
                id="quick-clip-count"
                value={maxClips}
                onChange={(e) => setMaxClips(Number(e.target.value))}
                className="rounded-lg border border-white/[0.08] bg-[#121216] px-2.5 py-1.5 text-xs font-medium text-zinc-200 focus:border-indigo-500 focus:outline-none"
              >
                <option value={4}>4 clips</option>
                <option value={6}>6 clips</option>
                <option value={10}>10 clips</option>
                <option value={15}>15 clips</option>
                <option value={25}>25 clips</option>
              </select>

              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                aria-expanded={showAdvanced}
                className="flex items-center gap-1.5 text-xs font-medium text-zinc-400 whitespace-nowrap shrink-0 transition-colors hover:text-white"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                {showAdvanced ? 'Hide Options' : 'Options'}
              </button>
            </div>
          </div>

          {/* Primary Input Bar + Auto-Edit Secondary Action */}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="flex flex-1 items-center gap-2 rounded-xl border border-white/[0.12] bg-[#121216] p-2 transition-colors focus-within:border-indigo-500/70">
              {inputMode === 'url' ? (
                <>
                  <label htmlFor="video-url-input" className="sr-only">
                    Video link
                  </label>
                  <input
                    id="video-url-input"
                    type="url"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    placeholder="Paste YouTube, Twitch, Vimeo, or stream URL..."
                    className="w-full bg-transparent px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:outline-none"
                  />
                </>
              ) : (
                <div className="flex w-full items-center justify-between gap-3 px-2 py-1">
                  <input
                    ref={fileInputRef}
                    id="local-video-upload"
                    type="file"
                    accept="video/*,audio/*,.mp4,.mov,.webm,.mkv,.mp3,.wav,.m4a"
                    onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex flex-1 items-center gap-2.5 truncate text-left text-sm text-zinc-300 hover:text-white"
                  >
                    <Upload className="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
                    <span className="truncate">
                      {selectedFile
                        ? `${selectedFile.name} (${(selectedFile.size / (1024 * 1024)).toFixed(1)} MB)`
                        : 'Select MP4, MOV, MKV, WebM, MP3, or WAV (up to 16 GB)'}
                    </span>
                  </button>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="rounded-lg bg-white px-5 py-2.5 text-sm font-semibold text-[#09090B] whitespace-nowrap shrink-0 transition-colors hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting
                  ? uploadProgress
                    ? `Uploading ${uploadProgress.percent}%`
                    : 'Queuing...'
                  : 'Generate Clips'}
              </button>
            </div>

            <button
              type="button"
              onClick={onQuickAutoEdit}
              className="rounded-xl border border-white/[0.14] bg-transparent px-5 py-3.5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:border-white/30 hover:bg-white/[0.04]"
            >
              Pro Editor
            </button>
          </div>

          {uploadProgress && (
            <div
              data-testid="chunked-upload-progress"
              className="mt-3 rounded-lg border border-indigo-500/30 bg-indigo-500/5 px-3.5 py-2.5"
            >
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-indigo-200">
                  {uploadProgress.phase === 'finalizing'
                    ? 'Finalizing video file & starting AI clipping...'
                    : `Fast parallel upload (${formatFileSize(uploadProgress.loadedBytes)} / ${formatFileSize(uploadProgress.totalBytes)})${
                        uploadProgress.speedBps && uploadProgress.speedBps > 0
                          ? ` · ${formatFileSize(uploadProgress.speedBps)}/s${
                              uploadProgress.etaSeconds && uploadProgress.etaSeconds > 0
                                ? ` · ~${uploadProgress.etaSeconds}s left`
                                : ''
                            }`
                          : ''
                      }`}
                </span>
                <span className="font-mono text-indigo-300">{uploadProgress.percent}%</span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full rounded-full bg-indigo-500 transition-all duration-150"
                  style={{ width: `${uploadProgress.percent}%` }}
                />
              </div>
            </div>
          )}

          {/* Compulsory Campaign Rules + Logo Watermark Input Panel */}
          <div
            data-testid="campaign-rules-panel"
            className="mt-4 rounded-xl border border-white/[0.1] bg-[#121216] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ClipboardCheck className="h-4 w-4 text-indigo-400" aria-hidden="true" />
                <label
                  htmlFor="campaign-instructions-input"
                  className="text-xs font-semibold text-white"
                >
                  Campaign Instructions &amp; Mandatory Rules
                </label>
              </div>
              <span className="text-[11px] text-zinc-400">
                Enforced across editing, on-screen text, captions, tags &amp; self-audited
              </span>
            </div>

            <textarea
              id="campaign-instructions-input"
              rows={3}
              value={campaignInstructions}
              onChange={(e) => setCampaignInstructions(e.target.value)}
              placeholder="Paste any content-reward or brand brief here (required @tags per platform, exact caption, #Ad line, approved on-screen text lines, original audio only / no AI voice rules)..."
              className="mt-2 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-xs leading-relaxed text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
            />

            {/* Logo Watermark Row: Upload PNG/WebP OR Paste Direct Logo Link + Position */}
            <div className="mt-3 flex flex-col gap-2.5 border-t border-white/[0.06] pt-3 sm:flex-row sm:items-center">
              <input
                ref={logoFileRef}
                type="file"
                accept="image/*,.png,.webp,.svg,.jpg,.jpeg,.avif,.gif,.bmp,.jfif"
                aria-label="Upload watermark logo file"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  void handleLogoFileUpload(f);
                }}
                className="sr-only"
              />

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={logoBusy}
                  onClick={() => logoFileRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#09090B] px-3 py-1.5 text-xs font-medium text-zinc-200 whitespace-nowrap transition-colors hover:border-indigo-400/50 hover:text-white disabled:opacity-50"
                >
                  <ImageIcon className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                  {logoBusy ? 'Loading...' : watermarkLogoUrl ? 'Replace Logo' : 'Upload Logo PNG'}
                </button>
              </div>

              <div className="flex flex-1 items-center gap-1.5">
                <label htmlFor="logo-url-input" className="sr-only">
                  Logo watermark image URL
                </label>
                <input
                  id="logo-url-input"
                  type="url"
                  value={logoUrlInput}
                  onChange={(e) => setLogoUrlInput(e.target.value)}
                  placeholder="Or paste direct PNG/WebP logo link..."
                  className="w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={logoBusy || !logoUrlInput.trim()}
                  onClick={() => void handleLogoUrlImport()}
                  className="rounded-lg border border-white/[0.1] bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-white whitespace-nowrap transition-colors hover:bg-zinc-700 disabled:opacity-40"
                >
                  Attach Link
                </button>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <label htmlFor="watermark-position-select" className="sr-only">
                  Logo watermark position
                </label>
                <select
                  id="watermark-position-select"
                  value={watermarkPosition}
                  onChange={(e) => setWatermarkPosition(e.target.value as WatermarkPosition)}
                  className="rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="bottom-right">Logo: Bottom Right</option>
                  <option value="bottom-center">Logo: Bottom Center</option>
                  <option value="bottom-left">Logo: Bottom Left</option>
                  <option value="top-right">Logo: Top Right</option>
                  <option value="top-left">Logo: Top Left</option>
                </select>
              </div>
            </div>

            {watermarkLogoUrl && (
              <div className="mt-2.5 flex items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-20 shrink-0 items-center justify-center overflow-hidden rounded border border-white/[0.12] bg-[#09090B] p-1">
                    <img
                      src={watermarkLogoUrl}
                      alt="Attached watermark logo preview"
                      className="max-h-full max-w-full object-contain"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-emerald-300">
                      Watermark logo attached ({watermarkPosition.replace('-', ' ')})
                    </p>
                    <p className="truncate font-mono text-[10px] text-zinc-400">
                      {watermarkLogoUrl}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Remove watermark logo"
                  onClick={() => {
                    setWatermarkLogoUrl('');
                    setLogoNotice(null);
                  }}
                  className="rounded p-1 text-zinc-400 hover:bg-white/[0.08] hover:text-white"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {logoNotice && !watermarkLogoUrl && (
              <p className="mt-2 text-[11px] text-emerald-300">{logoNotice}</p>
            )}
            {logoError && (
              <p role="alert" className="mt-2 text-[11px] text-amber-300">
                {logoError}
              </p>
            )}
          </div>

          {/* Minimal Utility Footer Row */}
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
            <span>4K Ultra HD · 320k broadcast audio · YT + IG web SEO · Strict instruction rules</span>
            {inputMode === 'url' && (
              <div className="flex items-center gap-2 shrink-0">
                <input
                  ref={cookieFileRef}
                  type="file"
                  accept=".txt,text/plain"
                  aria-label="Upload YouTube cookies.txt"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    void handleQuickCookieUpload(f);
                  }}
                  className="sr-only"
                />
                {extractorStatus?.cookiesLoaded ? (
                  <>
                    {extractorStatus.cookiesRotated ||
                    extractorStatus.cookiesExpired ||
                    extractorStatus.cookiesAuthValid === false ? (
                      <span className="inline-flex items-center gap-1.5 text-amber-400 font-medium">
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                        {extractorStatus.cookiesRotated
                          ? 'cookies.txt rotated by YouTube (re-export in Incognito)'
                          : extractorStatus.cookiesExpired
                            ? 'cookies.txt expired'
                            : 'cookies.txt incomplete'}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-emerald-400 font-medium">
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        cookies.txt active
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={cookieBusy}
                      onClick={() => cookieFileRef.current?.click()}
                      className="text-zinc-400 underline underline-offset-2 hover:text-white disabled:opacity-50"
                    >
                      Replace
                    </button>
                    <button
                      type="button"
                      disabled={cookieBusy}
                      onClick={handleQuickCookieClear}
                      aria-label="Remove YouTube cookies.txt"
                      className="text-zinc-500 hover:text-red-400 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={cookieBusy}
                    onClick={() => cookieFileRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-[#121216] px-2.5 py-1 text-xs font-medium text-zinc-300 transition-colors hover:border-indigo-500/50 hover:text-white disabled:opacity-50"
                  >
                    <KeyRound className="h-3 w-3 text-indigo-400" aria-hidden="true" />
                    {cookieBusy ? 'Uploading...' : 'Upload cookies.txt'}
                  </button>
                )}
              </div>
            )}
          </div>

          {cookieNotice && (
            <div className="mt-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-200">
              {cookieNotice}
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-200"
            >
              {errorMsg}
            </div>
          )}

          {/* Expandable Options */}
          {showAdvanced && (
            <div className="mt-4 grid grid-cols-1 gap-4 rounded-xl border border-white/[0.08] bg-[#121216] p-5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sm:col-span-2 lg:col-span-4">
                <label
                  htmlFor="clip-prompt-input"
                  className="block text-xs font-medium text-zinc-300"
                >
                  AI Clip Focus (optional)
                </label>
                <input
                  id="clip-prompt-input"
                  type="text"
                  value={clipPrompt}
                  onChange={(e) => setClipPrompt(e.target.value)}
                  placeholder="e.g. Funny reactions, clutch plays, bold claims, or key takeaways"
                  className="mt-1.5 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="clip-length-select" className="block text-xs font-medium text-zinc-300">
                  Clip Duration
                </label>
                <select
                  id="clip-length-select"
                  value={targetClipLength}
                  onChange={(e) =>
                    setTargetClipLength(e.target.value as Project['targetClipLength'])
                  }
                  className="mt-1.5 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="10-30">10s – 30s</option>
                  <option value="30-60">30s – 60s</option>
                  <option value="60-90">60s – 90s</option>
                  <option value="auto">Auto (14s – 45s)</option>
                </select>
              </div>

              <div>
                <label htmlFor="aspect-ratio-select" className="block text-xs font-medium text-zinc-300">
                  Aspect Ratio
                </label>
                <select
                  id="aspect-ratio-select"
                  value={aspectRatio}
                  onChange={(e) => setAspectRatio(e.target.value as AspectRatioMode)}
                  className="mt-1.5 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="9:16">9:16 Vertical</option>
                  <option value="1:1">1:1 Square</option>
                  <option value="16:9">16:9 Landscape</option>
                </select>
              </div>

              <div>
                <label htmlFor="brand-kit-select" className="block text-xs font-medium text-zinc-300">
                  Brand Kit
                </label>
                <select
                  id="brand-kit-select"
                  value={brandTemplateId}
                  onChange={(e) => setBrandTemplateId(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">Default Studio</option>
                  {brandTemplates.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="language-select" className="block text-xs font-medium text-zinc-300">
                  Language
                </label>
                <select
                  id="language-select"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                >
                  <option value="English">English</option>
                  <option value="Hindi">Hindi</option>
                  <option value="Spanish">Spanish</option>
                  <option value="French">French</option>
                  <option value="German">German</option>
                  <option value="Portuguese">Portuguese</option>
                  <option value="Japanese">Japanese</option>
                </select>
              </div>
            </div>
          )}
        </form>
      </section>

      {/* Recent Projects Grid */}
      <section className="mt-12 border-t border-white/[0.08] pt-8">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-lg font-bold tracking-tight text-white">Recent Projects</h2>
          <span className="font-mono text-xs text-zinc-400 tabular-nums">
            {safeProjects.length} {safeProjects.length === 1 ? 'project' : 'projects'}
          </span>
        </div>

        {safeProjects.length === 0 ? (
          <div className="mt-5 rounded-xl border border-white/[0.08] bg-[#121216] p-10 text-center">
            <p className="text-sm font-medium text-zinc-300">No projects yet — paste a link above to begin.</p>
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {safeProjects.slice(0, 6).map((project) => (
              <article
                key={project.id}
                className="group flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#121216] transition-colors hover:border-white/[0.18]"
              >
                <div className="relative aspect-video w-full overflow-hidden bg-gradient-to-br from-zinc-900 to-zinc-800">
                  {project.thumbnailUrl ? (
                    <img
                      src={project.thumbnailUrl}
                      alt={project.title}
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-xs text-zinc-500">
                      Processing video...
                    </div>
                  )}
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
                  <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between text-xs text-zinc-200">
                    <span className="font-mono tabular-nums">
                      {project.duration > 0 ? formatTimecode(project.duration) : 'Analyzing'}
                    </span>
                    <span className="font-mono tabular-nums">
                      {project.clipCount} {project.clipCount === 1 ? 'clip' : 'clips'}
                    </span>
                  </div>
                </div>

                <div className="flex flex-1 flex-col justify-between p-5">
                  <div>
                    <h3 className="line-clamp-2 text-base font-semibold leading-snug text-white">
                      {project.title}
                    </h3>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                      <span className="capitalize">{project.platform}</span>
                      <span aria-hidden="true">·</span>
                      <span>{project.language}</span>
                      <span aria-hidden="true">·</span>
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
                          : project.status === 'processing'
                            ? 'Processing'
                            : project.status === 'queued'
                              ? 'Queued'
                              : 'Failed'}
                      </span>
                    </div>
                  </div>

                  <div className="mt-5 flex items-center justify-between border-t border-white/[0.06] pt-4">
                    <span className="font-mono text-xs text-zinc-500 tabular-nums">
                      {(project.transcriptCount ?? project.transcript.length).toLocaleString()} cues
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenProject(project.id)}
                      className="rounded-lg bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-[#09090B] whitespace-nowrap transition-colors hover:bg-white"
                    >
                      Open Clips
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
