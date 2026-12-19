/**
 * Pure chunked upload planner & progress utilities.
 * Keeps every HTTP chunk well below Google Cloud Run's 32 MB HTTP/1.1 request body limit
 * so multi-GB local videos (up to 16 GB / 15+ hour streams) NEVER fail with HTTP 413.
 */

export const DEFAULT_UPLOAD_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MiB per HTTP chunk (safely below Cloud Run 32 MiB limit)
export const MAX_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB max server chunk cap
export const DEFAULT_UPLOAD_CONCURRENCY = 6; // 6 parallel streams = ~10-15x faster multi-GB uploads
export const MAX_TOTAL_UPLOAD_BYTES = 16 * 1024 * 1024 * 1024; // 16 GiB

export interface ChunkSlice {
  index: number;
  start: number;
  end: number;
  size: number;
}

export interface ChunkPlan {
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  slices: ChunkSlice[];
}

export interface ChunkedUploadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  chunkIndex: number;
  totalChunks: number;
  speedBps?: number;
  etaSeconds?: number;
  phase: 'init' | 'uploading' | 'finalizing' | 'done';
}

export function computeChunkPlan(
  totalBytes: number,
  chunkSize: number = DEFAULT_UPLOAD_CHUNK_BYTES
): ChunkPlan {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    throw new Error('File is empty or has an invalid byte size.');
  }
  if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
    throw new Error('File exceeds the 16 GB maximum supported upload size.');
  }
  // For files <= 16 MiB, upload in 1 single fast request instead of splitting unnecessarily
  const autoChunk =
    totalBytes <= MAX_UPLOAD_CHUNK_BYTES ? totalBytes : chunkSize || DEFAULT_UPLOAD_CHUNK_BYTES;
  const safeChunkSize = Math.max(
    256 * 1024,
    Math.min(MAX_UPLOAD_CHUNK_BYTES, Math.floor(autoChunk))
  );
  const totalChunks = Math.max(1, Math.ceil(totalBytes / safeChunkSize));
  const slices: ChunkSlice[] = [];
  for (let index = 0; index < totalChunks; index++) {
    const start = index * safeChunkSize;
    const end = Math.min(totalBytes, start + safeChunkSize);
    slices.push({
      index,
      start,
      end,
      size: end - start,
    });
  }
  return {
    totalBytes,
    chunkSize: safeChunkSize,
    totalChunks,
    slices,
  };
}

export function computeUploadPercent(loadedBytes: number, totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  const clamped = Math.max(0, Math.min(totalBytes, loadedBytes));
  return Math.min(100, Math.round((clamped / totalBytes) * 100));
}

export function computeUploadSpeedAndEta(
  loadedBytes: number,
  totalBytes: number,
  elapsedMs: number
): { speedBps: number; etaSeconds: number } {
  const safeElapsedSec = Math.max(0.25, elapsedMs / 1000);
  const speedBps = Math.max(0, Math.round(loadedBytes / safeElapsedSec));
  const remaining = Math.max(0, totalBytes - loadedBytes);
  const etaSeconds = speedBps > 0 ? Math.ceil(remaining / speedBps) : 0;
  return { speedBps, etaSeconds };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}
