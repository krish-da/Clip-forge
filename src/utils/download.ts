export function buildSafeDownloadFilename(title: string, ext: string): string {
  const cleanExt = ext.replace(/^\.+/, '').toLowerCase() || 'bin';
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${slug || 'clipforge-reel'}.${cleanExt}`;
}

const RANGE_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB chunks safely bypass Cloud Run's 32 MiB single-response ceiling

async function fetchBlobInRangeChunks(url: string): Promise<{ blob: Blob; contentType: string } | null> {
  const probe = await fetch(url, {
    credentials: 'include',
    headers: { Range: `bytes=0-${RANGE_CHUNK_BYTES - 1}` },
  });
  const contentType = (probe.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    throw new Error(
      'Received an authentication HTML page instead of the media file. Refresh the preview window and click Download again.'
    );
  }
  if (probe.status === 200) {
    const blob = await probe.blob();
    return { blob, contentType };
  }
  if (probe.status !== 206) {
    return null;
  }

  const contentRange = probe.headers.get('content-range') || '';
  const totalMatch = contentRange.match(/\/(\d+)$/);
  const totalSize = totalMatch ? Number(totalMatch[1]) : 0;
  const firstBuf = await probe.arrayBuffer();
  const chunks: ArrayBuffer[] = [firstBuf];
  let offset = firstBuf.byteLength;

  if (totalSize > 0) {
    while (offset < totalSize) {
      const end = Math.min(totalSize - 1, offset + RANGE_CHUNK_BYTES - 1);
      const part = await fetch(url, {
        credentials: 'include',
        headers: { Range: `bytes=${offset}-${end}` },
      });
      if (part.status !== 206 && part.status !== 200) {
        throw new Error(`Chunked download failed at byte ${offset} (HTTP ${part.status}).`);
      }
      const buf = await part.arrayBuffer();
      if (buf.byteLength === 0) break;
      chunks.push(buf);
      offset += buf.byteLength;
    }
  }

  const mime = contentType.split(';')[0].trim() || 'application/octet-stream';
  return { blob: new Blob(chunks, { type: mime }), contentType: mime };
}

/**
 * Iframe-safe authenticated binary downloader.
 * Uses chunked HTTP Range requests for video files (and credentials: 'include' Blob downloads)
 * so Cloud Run / AI Studio iframe auth proxies NEVER truncate large MP4s or inject __cookie_check.html.
 */
export async function downloadMediaFile(url: string, fallbackFilename: string): Promise<void> {
  const isVideo = /\.mp4(\?|$)/i.test(url) || fallbackFilename.toLowerCase().endsWith('.mp4');
  const sep = url.includes('?') ? '&' : '?';
  const fetchUrl = url.includes('download=1') ? url : `${url}${sep}download=1`;

  let blob: Blob | null = null;
  let filename = fallbackFilename;

  if (isVideo) {
    const chunked = await fetchBlobInRangeChunks(url.split('#')[0]).catch(() => null);
    if (chunked && chunked.blob.size >= 1024) {
      blob = chunked.blob;
    }
  }

  if (!blob) {
    const res = await fetch(fetchUrl, { credentials: 'include' });
    if (!res.ok) {
      throw new Error(`Download failed (HTTP ${res.status}). Re-render the clip and try again.`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
      throw new Error(
        'Received an authentication HTML page instead of the media file. Refresh the preview window and click Download again.'
      );
    }

    blob = await res.blob();
    const disp = res.headers.get('content-disposition') || '';
    const nameMatch = disp.match(/filename\*?=(?:UTF-8''|")?([^";\n]+)"?/i);
    if (nameMatch?.[1]) {
      try {
        filename = decodeURIComponent(nameMatch[1].trim());
      } catch {
        filename = nameMatch[1].trim();
      }
    }
  }

  if (blob.size < 32) {
    throw new Error('Downloaded file was empty. Re-render the clip and try again.');
  }

  // Guard against saving corrupted/HTML payloads as .mp4 (valid ISO BMFF MP4 has "ftyp" at bytes 4..7)
  if (isVideo && blob.size >= 12) {
    const headerBytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const boxType = String.fromCharCode(
      headerBytes[4],
      headerBytes[5],
      headerBytes[6],
      headerBytes[7]
    );
    if (boxType !== 'ftyp') {
      throw new Error('Downloaded MP4 stream was incomplete. Please re-render the reel and try again.');
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 10000);
}
