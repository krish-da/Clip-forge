import {
  computeApiRetryDelayMs,
  isHtmlPayload,
  shouldRetryApiResponse,
} from '../shared/apiResilience';
import {
  DEFAULT_UPLOAD_CHUNK_BYTES,
  DEFAULT_UPLOAD_CONCURRENCY,
  computeChunkPlan,
  computeUploadPercent,
  computeUploadSpeedAndEta,
  type ChunkedUploadProgress,
} from '../shared/chunkedUpload';
import type {
  AspectRatioMode,
  BRollLibraryAsset,
  BrandTemplate,
  CampaignComplianceReport,
  CaptionLanguageMode,
  Clip,
  CoverThumbnailMeta,
  EditorWebResearchFocus,
  EditorWebResearchResult,
  HookArchetype,
  HookDesignConfig,
  HuggingFaceCoverModel,
  Project,
  QueueJob,
  QueueStateSnapshot,
  ReelSeoPack,
  SceneDetectionResult,
  SceneDetectionSensitivity,
  TranscriptSegment,
  TranslatedCaptionSegment,
  WatermarkPosition,
} from '../shared/types';

export interface CoverModelsResponse {
  hfConfigured: boolean;
  models: Array<{
    id: HuggingFaceCoverModel;
    label: string;
    description: string;
  }>;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const maxAttempts = 4;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const mergedHeaders = new Headers(init?.headers ?? undefined);
    if (!mergedHeaders.has('Accept')) {
      mergedHeaders.set('Accept', 'application/json');
    }
    if (!mergedHeaders.has('X-Requested-With')) {
      mergedHeaders.set('X-Requested-With', 'XMLHttpRequest');
    }

    let res: Response;
    try {
      res = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...init,
        headers: mergedHeaders,
      });
    } catch (networkErr) {
      lastError =
        networkErr instanceof Error
          ? networkErr
          : new Error(`Network error while requesting ${url}`);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, computeApiRetryDelayMs(attempt)));
        continue;
      }
      throw lastError;
    }

    const contentType = res.headers.get('content-type') || '';
    const rawText = await res.text();
    let data: unknown = null;
    let isJsonParsed = false;

    if (rawText.trim().length > 0) {
      try {
        data = JSON.parse(rawText);
        isJsonParsed = true;
      } catch {
        isJsonParsed = false;
      }
    }

    if (
      shouldRetryApiResponse({
        status: res.status,
        contentType,
        rawText,
        isJsonParsed,
        attempt,
        maxAttempts,
      })
    ) {
      await new Promise((r) => setTimeout(r, computeApiRetryDelayMs(attempt)));
      continue;
    }

    if (!isJsonParsed && rawText.trim().length > 0) {
      if (!res.ok) {
        throw new Error(`Request failed (${res.status})`);
      }
      if (isHtmlPayload(contentType, rawText)) {
        throw new Error(
          `Preview server temporarily returned HTML for ${url}. Refresh the page once and try again.`
        );
      }
      throw new Error(
        `Expected JSON from ${url} (received ${contentType || 'non-JSON response'})`
      );
    }

    if (!res.ok) {
      const errMsg =
        data &&
        typeof data === 'object' &&
        'error' in data &&
        typeof (data as { error?: unknown }).error === 'string'
          ? (data as { error: string }).error
          : `Request failed (${res.status})`;
      throw new Error(errMsg);
    }

    if (data === null) {
      throw new Error(`Empty JSON response from ${url}`);
    }

    return data as T;
  }

  throw lastError ?? new Error(`Request failed for ${url}`);
}

async function requestJsonArray<T>(url: string, init?: RequestInit): Promise<T[]> {
  const data = await requestJson<unknown>(url, init);
  if (!Array.isArray(data)) {
    throw new Error(`Expected array response from ${url}`);
  }
  return data as T[];
}

export interface HealthInfo {
  ok: boolean;
  geminiReady: boolean;
  youtubeApiReady: boolean;
  apifyReady: boolean;
  ytDlpReady?: boolean;
  cookiesLoaded?: boolean;
  brokerMode: 'local-sqlite' | 'redis-celery';
}

export interface ExtractorStatus {
  ytDlpReady: boolean;
  ytDlpVersion: string | null;
  cookiesLoaded: boolean;
  cookiesAuthValid?: boolean;
  cookiesExpired?: boolean;
  cookiesRotated?: boolean;
  expiredCookieNames?: string[];
  cookiesPath: string | null;
  cookiesFullPath?: string | null;
  proxyConfigured: boolean;
  poTokenReady?: boolean;
  multiClientFallback?: boolean;
  surgicalRangeSlicing: boolean;
  modeLabel: string;
}

export const api = {
  getHealth: () => requestJson<HealthInfo>('/api/health'),

  getExtractorStatus: () => requestJson<ExtractorStatus>('/api/extractor/status'),

  uploadYouTubeCookies: (content: string) =>
    requestJson<{
      saved: boolean;
      lineCount: number;
      liveCheck?: { verified: boolean; rotated: boolean; message: string };
      status: ExtractorStatus;
    }>('/api/extractor/cookies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    }),

  clearYouTubeCookies: () =>
    requestJson<{ ok: boolean; status: ExtractorStatus }>('/api/extractor/cookies', {
      method: 'DELETE',
    }),

  getBRollLibrary: () => requestJsonArray<BRollLibraryAsset>('/api/assets/broll'),

  uploadBRollAsset: (formData: FormData) =>
    requestJson<BRollLibraryAsset>('/api/assets/broll/upload', {
      method: 'POST',
      body: formData,
    }),

  deleteBRollAsset: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/assets/broll/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  uploadLogoAsset: async (file: File) => {
    const readAsDataUrl = (blob: Blob): Promise<string> =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Could not read the selected logo file.'));
        reader.readAsDataURL(blob);
      });

    // Preserve raw PNG/SVG bytes directly; normalize exotic formats (AVIF/WebP/HEIC/extensionless) via canvas when browser can decode them
    const isNativePng =
      file.type === 'image/png' || file.name.toLowerCase().endsWith('.png');
    const isSvg =
      file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');

    let dataUrl = await readAsDataUrl(file);

    const needsCanvasNormalize =
      (!isNativePng && !isSvg) || file.size > 10 * 1024 * 1024;

    if (needsCanvasNormalize && typeof document !== 'undefined') {
      try {
        const objectUrl = URL.createObjectURL(file);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Canvas decode skipped'));
            el.src = objectUrl;
          });
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const maxDim = 2048;
            const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
              dataUrl = canvas.toDataURL('image/png');
            }
          }
        } finally {
          URL.revokeObjectURL(objectUrl);
        }
      } catch {
        // Keep raw dataUrl so server-side ImageMagick/FFmpeg handles conversion
      }
    }

    return requestJson<{ logoUrl: string; filename?: string; source: string }>(
      '/api/assets/logo-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dataUrl,
          filename: file.name || 'logo.png',
        }),
      }
    );
  },

  importLogoFromUrl: (url: string) =>
    requestJson<{ logoUrl: string; source: string }>('/api/assets/logo-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }),

  listProjects: () => requestJsonArray<Project>('/api/projects'),

  getProject: (id: string) =>
    requestJson<{ project: Project; clips: Clip[] }>(`/api/projects/${encodeURIComponent(id)}`),

  createProjectFromUrl: (body: {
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
  }) =>
    requestJson<{ project: Project; job: QueueJob }>('/api/projects/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  createProjectFromUpload: (formData: FormData) =>
    requestJson<{ project: Project; job: QueueJob }>('/api/projects/upload', {
      method: 'POST',
      body: formData,
    }),

  createProjectFromChunkedUpload: async (
    params: {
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
  ): Promise<{ project: Project; job: QueueJob }> => {
    const plan = computeChunkPlan(params.file.size, DEFAULT_UPLOAD_CHUNK_BYTES);
    onProgress?.({
      loadedBytes: 0,
      totalBytes: plan.totalBytes,
      percent: 0,
      chunkIndex: 0,
      totalChunks: plan.totalChunks,
      phase: 'init',
    });

    const init = await requestJson<{ uploadId: string; chunkSize: number; totalChunks: number }>(
      '/api/uploads/chunked/init',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: params.file.name,
          totalSize: params.file.size,
          chunkSize: plan.chunkSize,
          clipPrompt: params.clipPrompt,
          targetClipLength: params.targetClipLength,
          aspectRatio: params.aspectRatio,
          brandTemplateId: params.brandTemplateId,
          language: params.language,
          maxClips: params.maxClips,
          campaignInstructions: params.campaignInstructions,
          watermarkLogoUrl: params.watermarkLogoUrl ?? null,
          watermarkPosition: params.watermarkPosition,
        }),
      }
    );

    const serverPlan = computeChunkPlan(params.file.size, init.chunkSize);
    const inFlightBytes = new Map<number, number>();
    let completedChunks = 0;
    let settledBytes = 0;
    const uploadStartedAt = Date.now();
    let lastEmitAt = 0;

    const emitProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmitAt < 120) return;
      lastEmitAt = now;
      let activeSum = 0;
      for (const b of inFlightBytes.values()) activeSum += b;
      const loaded = Math.min(serverPlan.totalBytes, settledBytes + activeSum);
      const { speedBps, etaSeconds } = computeUploadSpeedAndEta(
        loaded,
        serverPlan.totalBytes,
        now - uploadStartedAt
      );
      onProgress?.({
        loadedBytes: loaded,
        totalBytes: serverPlan.totalBytes,
        percent: computeUploadPercent(loaded, serverPlan.totalBytes),
        chunkIndex: completedChunks,
        totalChunks: serverPlan.totalChunks,
        speedBps,
        etaSeconds,
        phase: 'uploading',
      });
    };

    const sendChunkXhr = (url: string, blob: Blob, sliceIndex: number): Promise<void> =>
      new Promise((resolve, reject) => {
        if (typeof XMLHttpRequest === 'undefined') {
          requestJson<{ ok: boolean }>(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: blob,
          })
            .then(() => resolve())
            .catch(reject);
          return;
        }
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
        xhr.timeout = 120_000;
        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable) {
            inFlightBytes.set(sliceIndex, evt.loaded);
            emitProgress(false);
          }
        };
        xhr.onload = () => {
          const text = xhr.responseText || '';
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const parsed = JSON.parse(text) as { ok?: boolean; error?: string };
              if (parsed && parsed.ok) {
                resolve();
                return;
              }
            } catch {
              // Proxy HTML interstitial or non-JSON -> retry cleanly
            }
          }
          let msg = `Chunk upload failed (${xhr.status})`;
          try {
            const parsed = JSON.parse(text) as { error?: string };
            if (parsed?.error) msg = parsed.error;
          } catch {
            // keep default msg
          }
          reject(new Error(msg));
        };
        xhr.onerror = () => reject(new Error('Network error while uploading chunk.'));
        xhr.ontimeout = () => reject(new Error('Chunk upload timed out.'));
        xhr.send(blob);
      });

    try {
      const concurrency = Math.min(DEFAULT_UPLOAD_CONCURRENCY, serverPlan.slices.length);
      let cursor = 0;
      let firstFailure: unknown = null;

      const workers = Array.from({ length: concurrency }, async () => {
        while (!firstFailure) {
          const nextIdx = cursor++;
          if (nextIdx >= serverPlan.slices.length) break;
          const slice = serverPlan.slices[nextIdx];
          const blob = params.file.slice(slice.start, slice.end);
          const url = `/api/uploads/chunked/${encodeURIComponent(init.uploadId)}/chunk?index=${slice.index}`;

          let attempt = 0;
          let chunkOk = false;
          let lastErr: unknown = null;

          while (attempt < 4 && !chunkOk && !firstFailure) {
            attempt++;
            inFlightBytes.set(slice.index, 0);
            try {
              await sendChunkXhr(url, blob, slice.index);
              chunkOk = true;
            } catch (err) {
              lastErr = err;
              inFlightBytes.delete(slice.index);
              if (attempt < 4) {
                await new Promise((r) => setTimeout(r, 500 * attempt));
              }
            }
          }

          if (!chunkOk) {
            firstFailure =
              lastErr instanceof Error
                ? lastErr
                : new Error(`Failed uploading chunk ${slice.index + 1}/${serverPlan.totalChunks}.`);
            break;
          }

          inFlightBytes.delete(slice.index);
          settledBytes += slice.size;
          completedChunks += 1;
          emitProgress(true);
        }
      });

      await Promise.all(workers);
      if (firstFailure) {
        throw firstFailure;
      }

      onProgress?.({
        loadedBytes: serverPlan.totalBytes,
        totalBytes: serverPlan.totalBytes,
        percent: 100,
        chunkIndex: serverPlan.totalChunks,
        totalChunks: serverPlan.totalChunks,
        phase: 'finalizing',
      });

      const completed = await requestJson<{ project: Project; job: QueueJob }>(
        `/api/uploads/chunked/${encodeURIComponent(init.uploadId)}/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );

      onProgress?.({
        loadedBytes: serverPlan.totalBytes,
        totalBytes: serverPlan.totalBytes,
        percent: 100,
        chunkIndex: serverPlan.totalChunks,
        totalChunks: serverPlan.totalChunks,
        phase: 'done',
      });

      return completed;
    } catch (err) {
      void fetch(`/api/uploads/chunked/${encodeURIComponent(init.uploadId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => {});
      throw err;
    }
  },

  updateTranscript: (projectId: string, transcript: TranscriptSegment[]) =>
    requestJson<Project>(`/api/projects/${encodeURIComponent(projectId)}/transcript`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript }),
    }),

  generateMoreClips: (
    projectId: string,
    body: {
      clipPrompt: string;
      targetClipLength: Project['targetClipLength'];
      count: number;
    }
  ) =>
    requestJson<{ job: QueueJob }>(`/api/projects/${encodeURIComponent(projectId)}/more-clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  deleteProject: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  getClip: (id: string) =>
    requestJson<{ clip: Clip; project: Project }>(`/api/clips/${encodeURIComponent(id)}`),

  updateClip: (id: string, patch: Partial<Clip>) =>
    requestJson<Clip>(`/api/clips/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  splitClip: (id: string, splitTime: number) =>
    requestJson<{ left: Clip; right: Clip }>(`/api/clips/${encodeURIComponent(id)}/split`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ splitTime }),
    }),

  deleteClip: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/clips/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  enhanceClipCopy: (id: string, mode: 'hook' | 'social' | 'voiceover') =>
    requestJson<{
      title?: string;
      hookLine?: string;
      socialCaption?: string;
      hashtags?: string[];
      voiceOverScript?: string;
    }>(`/api/clips/${encodeURIComponent(id)}/enhance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    }),

  generateVoiceOver: (id: string, text: string, voiceName: string) =>
    requestJson<{ job: QueueJob }>(`/api/clips/${encodeURIComponent(id)}/voiceover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voiceName }),
    }),

  renderClip: (id: string) =>
    requestJson<{ job: QueueJob }>(`/api/clips/${encodeURIComponent(id)}/render`, {
      method: 'POST',
    }),

  autoEditClip: (id: string) =>
    requestJson<{ job: QueueJob }>(`/api/clips/${encodeURIComponent(id)}/auto-edit`, {
      method: 'POST',
    }),

  researchClipSeo: (id: string) =>
    requestJson<{ clip: Clip; seoPack: ReelSeoPack }>(
      `/api/clips/${encodeURIComponent(id)}/research-seo`,
      { method: 'POST' }
    ),

  editorWebResearch: (
    id: string,
    body: { query: string; focus: EditorWebResearchFocus; referenceUrls?: string[] }
  ) =>
    requestJson<{ clip: Clip; result: EditorWebResearchResult }>(
      `/api/clips/${encodeURIComponent(id)}/web-research`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    ),

  designClipHook: (id: string, body?: { archetype?: HookArchetype }) =>
    requestJson<{ clip: Clip; hookConfig: HookDesignConfig }>(
      `/api/clips/${encodeURIComponent(id)}/design-hook`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }
    ),

  verifyClipCompliance: (id: string, autoFix = true) =>
    requestJson<{ clip: Clip; campaignCompliance: CampaignComplianceReport }>(
      `/api/clips/${encodeURIComponent(id)}/verify-compliance`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoFix }),
      }
    ),

  detectClipScenes: (id: string, body?: { sensitivity?: SceneDetectionSensitivity }) =>
    requestJson<{ clip: Clip; sceneDetection: SceneDetectionResult }>(
      `/api/clips/${encodeURIComponent(id)}/detect-scenes`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }
    ),

  translateClipCaptions: (
    id: string,
    body?: { languageMode?: CaptionLanguageMode; force?: boolean }
  ) =>
    requestJson<{ clip: Clip; translatedCaptions: TranslatedCaptionSegment[] }>(
      `/api/clips/${encodeURIComponent(id)}/translate-captions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }
    ),

  listCoverModels: () => requestJson<CoverModelsResponse>('/api/assets/cover-models'),

  generateClipCover: (
    id: string,
    body?: { model?: HuggingFaceCoverModel; headline?: string; subBadge?: string; prompt?: string }
  ) =>
    requestJson<{
      clip: Clip;
      coverUrl: string;
      meta: CoverThumbnailMeta;
      renderedVideoUrl?: string | null;
    }>(
      `/api/clips/${encodeURIComponent(id)}/generate-cover`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'black-forest-labs/FLUX.1-dev',
          ...(body ?? {}),
        }),
      }
    ),

  generateClickbaitCover: (
    clipId: string,
    options?: { model?: HuggingFaceCoverModel; headline?: string; subBadge?: string; prompt?: string }
  ) =>
    requestJson<{
      clip: Clip;
      coverUrl: string;
      meta: CoverThumbnailMeta;
      renderedVideoUrl?: string | null;
    }>(
      `/api/clips/${encodeURIComponent(clipId)}/generate-cover`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: options?.model ?? 'black-forest-labs/FLUX.1-dev',
          ...(options ?? {}),
        }),
      }
    ),

  autofocusClip: (id: string) =>
    requestJson<{
      clip: Clip;
      analysis: {
        focalX: number;
        focalY: number;
        recommendedLayout: string;
        subjectConfidence: number;
        summary: string;
      };
    }>(`/api/clips/${encodeURIComponent(id)}/autofocus`, {
      method: 'POST',
    }),

  listBrandTemplates: () => requestJsonArray<BrandTemplate>('/api/brand-templates'),

  createBrandTemplate: (body: Omit<BrandTemplate, 'id' | 'createdAt'>) =>
    requestJson<BrandTemplate>('/api/brand-templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  deleteBrandTemplate: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/brand-templates/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  getQueue: () => requestJson<QueueStateSnapshot>('/api/queue'),

  updateQueueConfig: (body: { concurrency?: number; paused?: boolean }) =>
    requestJson<QueueStateSnapshot>('/api/queue/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  retryJob: (id: string) =>
    requestJson<QueueJob>(`/api/queue/jobs/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    }),

  cancelJob: (id: string) =>
    requestJson<QueueJob>(`/api/queue/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }),

  clearCompletedJobs: () =>
    requestJson<QueueStateSnapshot>('/api/queue/clear', {
      method: 'POST',
    }),

  getCeleryBlueprint: () =>
    requestJson<{ dockerCompose: string; celeryWorkerPy: string }>('/api/queue/celery-blueprint'),

  subscribeQueueEvents: (onUpdate: (snap: QueueStateSnapshot) => void): (() => void) => {
    const es = new EventSource('/api/queue/events');
    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as QueueStateSnapshot;
        onUpdate(parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    };
    return () => es.close();
  },
};
