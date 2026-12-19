import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { InferenceClient } from '@huggingface/inference';
import type {
  AspectRatioMode,
  Clip,
  CoverThumbnailMeta,
  HuggingFaceCoverModel,
  Project,
} from '../src/shared/types.ts';
import {
  buildCinematicCoverDesignSpec,
  CINEMATIC_COVER_NEGATIVE_PROMPT,
  splitHeadlineForYellowWhiteHierarchy,
  trimHeadlineToWholeWords,
} from '../src/shared/cinematicCover.ts';
import { isSafeExternalHttpUrl } from '../src/shared/urlSecurity.ts';
import { MEDIA_DIR, RENDERS_DIR } from './db.ts';
import { editCoverFrameWithGeminiImage } from './gemini.ts';
import {
  extractBestRealCoverFrame,
  resolveBoldTtfFont,
  resolvePublicMediaToDisk,
  resolveSafeMediaPath,
} from './media.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_HF_COVER_MODEL: HuggingFaceCoverModel = 'black-forest-labs/FLUX.1-dev';

export const HUGGINGFACE_COVER_MODELS: Array<{
  id: HuggingFaceCoverModel;
  label: string;
  description: string;
}> = [
  {
    id: 'black-forest-labs/FLUX.1-dev',
    label: 'FLUX.1 Dev (Max Quality AI)',
    description:
      'Flagship 12B Black Forest Labs FLUX.1-dev photorealistic AI cover art via Hugging Face ZeroGPU.',
  },
  {
    id: 'black-forest-labs/FLUX.1-schnell',
    label: 'FLUX.1 Schnell (Ultra-Fast AI)',
    description:
      'Ultra-fast 4-step 12B FLUX.1 Schnell AI artwork via Hugging Face ZeroGPU (~8-12s).',
  },
  {
    id: 'stabilityai/stable-diffusion-3.5-large-turbo',
    label: 'SD 3.5 Large Turbo (8B AI)',
    description:
      'Stability AI flagship 8.1B SD 3.5 Large Turbo vivid cinematic clickbait generator via HF ZeroGPU.',
  },
  {
    id: 'stabilityai/stable-diffusion-xl-base-1.0',
    label: 'SDXL 1.0 Base',
    description: 'SDXL 1.0 creator thumbnail artwork with automatic FLUX ZeroGPU failover.',
  },
];

const VALID_HF_MODELS = new Set<string>(HUGGINGFACE_COVER_MODELS.map((m) => m.id));

export function getHuggingFaceToken(): string | null {
  const token = (process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY || '').trim();
  return token.length > 8 ? token : null;
}

export function isHuggingFaceConfigured(): boolean {
  return getHuggingFaceToken() !== null;
}

function getTargetCoverDimensions(aspectRatio: AspectRatioMode): {
  genW: number;
  genH: number;
  outW: number;
  outH: number;
} {
  if (aspectRatio === '1:1') {
    return { genW: 1024, genH: 1024, outW: 1080, outH: 1080 };
  }
  if (aspectRatio === '16:9') {
    return { genW: 1024, genH: 576, outW: 1920, outH: 1080 };
  }
  return { genW: 576, genH: 1024, outW: 1080, outH: 1920 };
}

async function resolveCoverFontPath(text: string): Promise<string | null> {
  const isDevanagari = /[\u0900-\u097F]/.test(text);
  const antonPath = path.resolve(process.cwd(), 'data', 'fonts', 'Anton-Regular.ttf');
  const candidates = isDevanagari
    ? [
        '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf',
        '/usr/share/fonts/opentype/noto/NotoSansDevanagari-Bold.otf',
        '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf',
      ]
    : [
        antonPath,
        '/usr/share/fonts/truetype/noto/NotoSansDisplay-Bold.ttf',
        '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
      ];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  try {
    const query = isDevanagari ? 'Noto Sans Devanagari:style=Bold' : 'Noto Sans:style=Bold';
    const { stdout } = await execFileAsync('fc-match', ['-f', '%{file}', query], { timeout: 4000 });
    const matched = stdout.trim();
    if (matched && fs.existsSync(matched)) return matched;
  } catch (err) {
    console.log(
      '[huggingface] Font lookup fallback:',
      err instanceof Error ? err.message.slice(0, 100) : String(err)
    );
  }
  return null;
}

interface ZeroGpuSpaceSpec {
  modelId: HuggingFaceCoverModel;
  baseUrl: string;
  buildPayload: (prompt: string, width: number, height: number) => unknown[];
  timeoutMs: number;
}

const NEGATIVE_PROMPT = CINEMATIC_COVER_NEGATIVE_PROMPT;

const ZEROGPU_SPACE_SPECS: Record<string, ZeroGpuSpaceSpec> = {
  'black-forest-labs/FLUX.1-dev': {
    modelId: 'black-forest-labs/FLUX.1-dev',
    baseUrl: 'https://black-forest-labs-flux-1-dev.hf.space',
    // /infer params: prompt, seed, randomize_seed, width, height, guidance_scale, num_inference_steps
    buildPayload: (prompt, width, height) => [prompt, 0, true, width, height, 3.5, 22],
    timeoutMs: 26_000,
  },
  'black-forest-labs/FLUX.1-schnell': {
    modelId: 'black-forest-labs/FLUX.1-schnell',
    baseUrl: 'https://black-forest-labs-flux-1-schnell.hf.space',
    // /infer params: prompt, seed, randomize_seed, width, height, num_inference_steps
    buildPayload: (prompt, width, height) => [prompt, 0, true, width, height, 4],
    timeoutMs: 18_000,
  },
  'stabilityai/stable-diffusion-3.5-large-turbo': {
    modelId: 'stabilityai/stable-diffusion-3.5-large-turbo',
    baseUrl: 'https://stabilityai-stable-diffusion-3-5-large-turbo.hf.space',
    // /infer params: prompt, negative_prompt, seed, randomize_seed, width, height, guidance_scale, num_inference_steps
    buildPayload: (prompt, width, height) => [prompt, NEGATIVE_PROMPT, 0, true, width, height, 0.0, 4],
    timeoutMs: 20_000,
  },
};

const EVALSTATE_FLUX_SPACE_SPEC: ZeroGpuSpaceSpec = {
  modelId: 'black-forest-labs/FLUX.1-schnell',
  baseUrl: 'https://evalstate-flux1-schnell.hf.space',
  // /infer params: prompt, seed, randomize_seed, width, height, num_inference_steps
  buildPayload: (prompt, width, height) => [prompt, 0, true, width, height, 4],
  timeoutMs: 24_000,
};

/**
 * Calls official Hugging Face ZeroGPU Gradio Spaces directly (authenticated with HF_TOKEN when available).
 * Zero watermarks, zero Inference Provider credit walls, native 9:16 FLUX.1-dev / FLUX.1-schnell / SD 3.5 Large Turbo!
 */
async function callHuggingFaceZeroGpuSpace(params: {
  spec: ZeroGpuSpaceSpec;
  prompt: string;
  width: number;
  height: number;
  token: string | null;
}): Promise<{ buffer: Buffer; ext: string }> {
  const { spec, prompt, width, height, token } = params;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs);

  try {
    const startRes = await fetch(`${spec.baseUrl}/gradio_api/call/infer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ data: spec.buildPayload(prompt, width, height) }),
      signal: controller.signal,
    });
    if (!startRes.ok) {
      throw new Error(`HF ZeroGPU init HTTP ${startRes.status}`);
    }
    const startJson = (await startRes.json()) as { event_id?: string };
    const eventId = startJson.event_id;
    if (!eventId) {
      throw new Error('HF ZeroGPU did not return event_id');
    }

    const sseHeaders: Record<string, string> = {};
    if (token) sseHeaders.Authorization = `Bearer ${token}`;

    const sseRes = await fetch(`${spec.baseUrl}/gradio_api/call/infer/${encodeURIComponent(eventId)}`, {
      method: 'GET',
      headers: sseHeaders,
      signal: controller.signal,
    });
    if (!sseRes.ok || !sseRes.body) {
      throw new Error(`HF ZeroGPU stream HTTP ${sseRes.status}`);
    }

    const sseText = await sseRes.text();
    const lines = sseText.split('\n');
    let currentEvent = '';
    let completedData = '';
    let errorData = '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (currentEvent === 'complete') {
          completedData = payload;
        } else if (currentEvent === 'error') {
          errorData = payload;
        }
      }
    }

    if (errorData) {
      throw new Error(`HF ZeroGPU error: ${errorData.slice(0, 140)}`);
    }
    if (!completedData) {
      throw new Error('HF ZeroGPU stream ended without image output');
    }

    let parsed: Array<{ url?: string; path?: string } | unknown> = [];
    try {
      parsed = JSON.parse(completedData) as Array<{ url?: string; path?: string } | unknown>;
    } catch {
      throw new Error('HF ZeroGPU returned malformed completion payload');
    }
    const first = parsed?.[0] as { url?: string; path?: string } | undefined;
    const fileUrl =
      first?.url ||
      (first?.path ? `${spec.baseUrl}/gradio_api/file=${first.path}` : null);
    if (!fileUrl || !isSafeExternalHttpUrl(fileUrl)) {
      throw new Error('HF ZeroGPU output missing valid public image URL');
    }

    const imgRes = await fetch(fileUrl, {
      headers: sseHeaders,
      signal: controller.signal,
    });
    if (!imgRes.ok) {
      throw new Error(`HF ZeroGPU image fetch HTTP ${imgRes.status}`);
    }
    const buf = Buffer.from(await imgRes.arrayBuffer());
    if (buf.length < 4000) {
      throw new Error('HF ZeroGPU returned empty image');
    }
    const ct = (imgRes.headers.get('content-type') || '').toLowerCase();
    const ext = ct.includes('png') ? '.png' : ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : '.webp';
    return { buffer: buf, ext };
  } finally {
    clearTimeout(timer);
  }
}

async function callHuggingFaceInferenceProvider(params: {
  model: HuggingFaceCoverModel;
  prompt: string;
  width: number;
  height: number;
  token: string;
}): Promise<{ buffer: Buffer; providerUsed: string }> {
  const { model, prompt, width, height, token } = params;
  const client = new InferenceClient(token);
  const isSchnell = model.includes('schnell');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
  try {
    const result = await client.textToImage(
      {
        model,
        provider: 'auto',
        inputs: prompt,
        parameters: {
          width,
          height,
          num_inference_steps: isSchnell ? 4 : 20,
          guidance_scale: isSchnell ? 0.0 : 7.0,
          ...(isSchnell ? {} : { negative_prompt: NEGATIVE_PROMPT }),
        },
      },
      { outputType: 'blob', signal: controller.signal }
    );
    const rawResult: unknown = result;
    const buf =
      rawResult instanceof Blob
        ? Buffer.from(await rawResult.arrayBuffer())
        : typeof rawResult === 'string'
          ? Buffer.from(rawResult.replace(/^data:image\/[a-z+]+;base64,/i, ''), 'base64')
          : null;
    if (!buf || buf.length < 4000) {
      throw new Error('Empty HF Inference response');
    }
    return { buffer: buf, providerUsed: 'auto' };
  } finally {
    clearTimeout(timer);
  }
}

// Fast cooldown state so shared Cloud Run IPs never waste 30s+ retrying blocked anonymous ZeroGPU Spaces
let zeroGpuAnonCooldownUntil = 0;
let nextPollinationsAllowedAt = 0;

/**
 * Free Unlimited Pollinations FLUX backup (with global 46s rate-limit gate + 6% bottom edge shave).
 */
async function callPollinationsFluxBackup(params: {
  prompt: string;
  width: number;
  height: number;
  waitForSlot?: boolean;
}): Promise<{ buffer: Buffer; ext: string }> {
  let now = Date.now();
  if (now < nextPollinationsAllowedAt) {
    const remainingMs = nextPollinationsAllowedAt - now;
    if (!params.waitForSlot || remainingMs > 50_000) {
      throw new Error(`Pollinations cooldown (${Math.ceil(remainingMs / 1000)}s remaining)`);
    }
    // Atomically reserve the next slot before sleeping so concurrent callers line up cleanly
    const targetStart = nextPollinationsAllowedAt + 800;
    nextPollinationsAllowedAt = targetStart + 47_000;
    await new Promise((r) => setTimeout(r, Math.max(200, targetStart - now)));
  } else {
    // Reserve slot immediately so concurrent parallel calls never collide into 402
    nextPollinationsAllowedAt = now + 47_000;
  }

  const { prompt, width, height } = params;
  const seed = Math.floor(Math.random() * 1_000_000);
  const encoded = encodeURIComponent(prompt.slice(0, 440));
  const url = `https://image.pollinations.ai/prompt/${encoded}?width=${width}&height=${height}&model=flux&nologo=true&seed=${seed}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 24_000);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !ct.startsWith('image/')) {
      const errTxt = await res.text().catch(() => '');
      if (res.status === 402 || res.status === 429) {
        nextPollinationsAllowedAt = Date.now() + 46_000;
      }
      throw new Error(`Pollinations FLUX HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4000) {
      throw new Error('Pollinations FLUX returned empty image');
    }
    nextPollinationsAllowedAt = Date.now() + 46_000;
    return { buffer: buf, ext: ct.includes('png') ? '.png' : '.jpg' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Free Unlimited Parallel AI Horde SDXL / Dreamshaper Engine (stablehorde.net):
 * Zero IP rate limits, supports full parallel generation across 4+ reels simultaneously (~9–16s per cover).
 */
async function callAiHordeImageEngine(params: {
  prompt: string;
  width: number;
  height: number;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; ext: string; modelUsed: string }> {
  const { prompt, timeoutMs = 26_000 } = params;
  // AI Horde anonymous workers require dimensions divisible by 64 and <= 1024px for instant queue priority
  const safeW = params.width > params.height ? 896 : params.width === params.height ? 768 : 512;
  const safeH = params.width > params.height ? 512 : params.width === params.height ? 768 : 896;
  const startedAt = Date.now();

  const submitRes = await fetch('https://stablehorde.net/api/v2/generate/async', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: process.env.AI_HORDE_API_KEY?.trim() || '0000000000',
      'Client-Agent': 'ClipForgeStudio:2.0:web',
    },
    body: JSON.stringify({
      prompt: `${prompt.slice(0, 480)} ### ${NEGATIVE_PROMPT}`,
      params: {
        width: safeW,
        height: safeH,
        steps: 20,
        cfg_scale: 7,
        sampler_name: 'k_dpmpp_2m',
        karras: true,
        n: 1,
      },
      models: [
        'AlbedoBase XL 3.1',
        'Dreamshaper',
        'Nova Anime XL',
        'Juggernaut XL',
        'Deliberate',
        'ICBINP - I Can\'t Believe It\'s Not Photography',
      ],
      nsfw: false,
      censor_nsfw: true,
      slow_workers: false,
      r2: true,
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!submitRes.ok) {
    const errText = await submitRes.text().catch(() => '');
    throw new Error(`AI Horde submit HTTP ${submitRes.status}: ${errText.slice(0, 100)}`);
  }

  const submitted = (await submitRes.json()) as { id?: string };
  if (!submitted.id) {
    throw new Error('AI Horde did not return job id');
  }

  const jobId = submitted.id;
  while (Date.now() - startedAt < timeoutMs) {
    await new Promise((r) => setTimeout(r, 1800));
    const checkRes = await fetch(`https://stablehorde.net/api/v2/generate/check/${encodeURIComponent(jobId)}`, {
      headers: { 'Client-Agent': 'ClipForgeStudio:2.0:web' },
      signal: AbortSignal.timeout(6000),
    });
    if (!checkRes.ok) continue;
    const check = (await checkRes.json()) as { done?: boolean; faulted?: boolean; is_possible?: boolean };
    if (check.faulted || check.is_possible === false) {
      throw new Error('AI Horde worker could not fulfill job');
    }
    if (check.done) {
      const statusRes = await fetch(`https://stablehorde.net/api/v2/generate/status/${encodeURIComponent(jobId)}`, {
        headers: { 'Client-Agent': 'ClipForgeStudio:2.0:web' },
        signal: AbortSignal.timeout(8000),
      });
      if (!statusRes.ok) throw new Error(`AI Horde status HTTP ${statusRes.status}`);
      const status = (await statusRes.json()) as {
        generations?: Array<{ img?: string; model?: string; censored?: boolean }>;
      };
      const gen = status.generations?.[0];
      if (!gen?.img || gen.censored) {
        throw new Error('AI Horde returned empty or censored image');
      }

      if (gen.img.startsWith('http://') || gen.img.startsWith('https://')) {
        if (!isSafeExternalHttpUrl(gen.img)) {
          throw new Error('AI Horde returned unsafe image URL');
        }
        const imgRes = await fetch(gen.img, { signal: AbortSignal.timeout(10_000) });
        if (!imgRes.ok) throw new Error(`AI Horde image download HTTP ${imgRes.status}`);
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length < 4000) throw new Error('AI Horde returned tiny image');
        const ct = (imgRes.headers.get('content-type') || '').toLowerCase();
        const ext = ct.includes('png') ? '.png' : ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : '.webp';
        return { buffer: buf, ext, modelUsed: gen.model || 'AlbedoBase XL 3.1' };
      }

      const buf = Buffer.from(gen.img, 'base64');
      if (buf.length < 4000) throw new Error('AI Horde returned tiny base64 image');
      return { buffer: buf, ext: '.webp', modelUsed: gen.model || 'AlbedoBase XL 3.1' };
    }
  }

  throw new Error('AI Horde timed out waiting for GPU worker');
}

function findCleanSurgicalSlice(clipId: string): string | null {
  const surgicalDir = path.resolve(MEDIA_DIR, 'surgical');
  if (!fs.existsSync(surgicalDir)) return null;
  const safeId = clipId.replace(/[^a-zA-Z0-9_-]/g, '');
  try {
    const match = fs
      .readdirSync(surgicalDir)
      .find((f) => f.startsWith(`slice-${safeId}-`) && f.endsWith('.mp4'));
    if (match) {
      const full = resolveSafeMediaPath(surgicalDir, match);
      if (fs.existsSync(full) && fs.statSync(full).size > 40_000) {
        return full;
      }
    }
  } catch {
    console.log('[huggingface] Surgical slice lookup skipped');
  }
  return null;
}

async function extractCleanClipFrameFallback(
  project: Project,
  clip: Clip,
  outW: number,
  outH: number,
  destPath: string
): Promise<boolean> {
  const sourceDisk = resolvePublicMediaToDisk(project.videoUrl);
  const surgicalDisk = sourceDisk ? null : findCleanSurgicalSlice(clip.id);
  const renderedDisk = sourceDisk || surgicalDisk ? null : resolvePublicMediaToDisk(clip.renderedVideoUrl);
  const inputPath = sourceDisk || surgicalDisk || renderedDisk;
  if (!inputPath) return false;

  const isSource = Boolean(sourceDisk);
  const seekSec = isSource
    ? Math.max(0, clip.startTime + Math.min(4.5, Math.max(1.2, clip.duration * 0.28)))
    : Math.min(3.5, Math.max(0.8, clip.duration * 0.28));

  const focalX = Math.max(0, Math.min(1, (clip.reframe.focalX ?? 50) / 100));
  const focalY = Math.max(0, Math.min(1, (clip.reframe.focalY ?? 45) / 100));
  const vf =
    isSource || Boolean(surgicalDisk)
      ? `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH}:(iw-${outW})*${focalX.toFixed(3)}:(ih-${outH})*${focalY.toFixed(3)},eq=contrast=1.14:saturation=1.22:brightness=0.02,unsharp=5:5:0.8:3:3:0.3`
      : `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},eq=contrast=1.12:saturation=1.18,unsharp=5:5:0.6:3:3:0.25`;

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekSec.toFixed(2),
        '-i',
        inputPath,
        '-frames:v',
        '1',
        '-vf',
        vf,
        '-q:v',
        '2',
        destPath,
      ],
      { timeout: 12_000 }
    );
    return fs.existsSync(destPath) && fs.statSync(destPath).size > 4000;
  } catch {
    console.log('[huggingface] Clean frame extraction routing to next cover source');
    return false;
  }
}

/**
 * Cinematic 9:16 Movie-Poster Cover Compositor:
 * - Preserves the upper 75% vivid, dramatic, and 100% unobstructed (foreground character + background action)
 * - Applies Hollywood movie-poster cinema contrast, warm/cool depth pop, and crisp micro-detail
 * - Smooth cinema bottom gradient over bottom ~36% for maximum mobile typography legibility
 * - Colored rectangular/rounded Episode Banner (`EPISODE 1`, `STORY EP 2`, `TRUE STORY`) directly above headline
 * - Large, bold, uppercase condensed headline (`Anton-Regular.ttf`) in vibrant Yellow (`#FFE600`) & White (`#FFFFFF`)
 *   with thick solid black outer outlines + deep 3D drop shadow (zero stroke bleed into inner letters!)
 * - Face-safe / Dual-Cam-safe optional brand logo placement
 */
async function compositeViralCoverTypography(params: {
  baseImagePath: string;
  outputPath: string;
  outW: number;
  outH: number;
  headline: string;
  episodeBanner: { label: string; bgColor: string; textColor: string };
  logoDiskPath?: string | null;
  hasDualFacecam?: boolean;
  cropBottomStrip?: boolean;
  skipHeavyColorGrade?: boolean;
}): Promise<void> {
  const {
    baseImagePath,
    outputPath,
    outW,
    outH,
    headline,
    episodeBanner,
    logoDiskPath = null,
    hasDualFacecam = false,
    cropBottomStrip = false,
    skipHeavyColorGrade = false,
  } = params;

  const posterAspect: AspectRatioMode = outW > outH ? '16:9' : outW === outH ? '1:1' : '9:16';
  const styledLines = splitHeadlineForYellowWhiteHierarchy(headline, posterAspect);
  const fullHeadlineText = styledLines.map((l) => l.text).join('\n');
  const displayFont = (await resolveCoverFontPath(fullHeadlineText)) || resolveBoldTtfFont(true);
  const bodyFont = resolveBoldTtfFont(false);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tempFiles: string[] = [];
  const logoTrimPath = resolveSafeMediaPath(RENDERS_DIR, `cov-logo-${stamp}.png`);
  const bannerPngPath = resolveSafeMediaPath(RENDERS_DIR, `cov-banner-${stamp}.png`);
  tempFiles.push(logoTrimPath, bannerPngPath);

  // Build crisp colored rectangular/rounded Episode Banner PNG with subtle cinema shadow
  let hasBannerPng = false;
  const cleanBannerLabel = episodeBanner.label.trim().toUpperCase().slice(0, 18);
  const bannerBg = /^#[0-9a-fA-F]{6}$/.test(episodeBanner.bgColor)
    ? episodeBanner.bgColor
    : '#DC2626';
  const bannerTextCol = /^#[0-9a-fA-F]{6}$/.test(episodeBanner.textColor)
    ? episodeBanner.textColor
    : '#FFFFFF';

  if (cleanBannerLabel) {
    try {
      const bannerPt = Math.max(28, Math.round(Math.min(outW, outH) * 0.039));
      const bannerTxtTmp = resolveSafeMediaPath(RENDERS_DIR, `cov-btxt-${stamp}.png`);
      tempFiles.push(bannerTxtTmp);
      await execFileAsync(
        'convert',
        [
          '-background', 'none',
          '-font', displayFont,
          '-pointsize', String(bannerPt),
          '-kerning', '3',
          '-gravity', 'Center',
          '-fill', bannerTextCol,
          '-stroke', 'none',
          `label:${cleanBannerLabel}`,
          '-trim', '+repage',
          'PNG32:' + bannerTxtTmp,
        ],
        { timeout: 6_000 }
      );
      if (fs.existsSync(bannerTxtTmp)) {
        const { stdout: bDim } = await execFileAsync('identify', ['-format', '%w %h', bannerTxtTmp], {
          timeout: 4_000,
        });
        const [bw, bh] = bDim.trim().split(/\s+/).map(Number);
        const padX = Math.round(bannerPt * 0.85);
        const padY = Math.round(bannerPt * 0.42);
        const rectW = Math.min(Math.round(outW * 0.72), Math.max(210, (bw || 220) + padX * 2));
        const rectH = Math.max(58, (bh || 34) + padY * 2);
        const cornerR = 10;

        await execFileAsync(
          'convert',
          [
            '-size', `${rectW}x${rectH}`,
            'xc:none',
            '-fill', bannerBg,
            '-stroke', 'rgba(255,255,255,0.9)',
            '-strokewidth', '3',
            '-draw', `roundrectangle 2,2 ${rectW - 3},${rectH - 3} ${cornerR},${cornerR}`,
            bannerTxtTmp,
            '-gravity', 'Center',
            '-geometry', '+0+0',
            '-compose', 'Over',
            '-composite',
            '(',
            '+clone',
            '-background', 'rgba(0,0,0,0.82)',
            '-shadow', '78x8+0+6',
            ')',
            '+swap',
            '-background', 'none',
            '-layers', 'merge',
            '+repage',
            'PNG32:' + bannerPngPath,
          ],
          { timeout: 8_000 }
        );
        hasBannerPng = fs.existsSync(bannerPngPath) && fs.statSync(bannerPngPath).size > 250;
      }
    } catch {
      hasBannerPng = false;
    }
  }

  // Optional trimmed brand logo (face-safe placement)
  let hasLogo = false;
  if (logoDiskPath && fs.existsSync(logoDiskPath)) {
    try {
      const logoTargetW = Math.max(115, Math.round(outW * 0.18));
      const logoTargetH = Math.round(logoTargetW * 0.6);
      await execFileAsync(
        'convert',
        [
          '-background', 'none',
          logoDiskPath,
          '-trim', '+repage',
          '-resize', `${logoTargetW}x${logoTargetH}`,
          '(',
          '+clone',
          '-background', 'black',
          '-shadow', '65x6+0+4',
          ')',
          '+swap',
          '-background', 'none',
          '-layers', 'merge',
          '+repage',
          'PNG32:' + logoTrimPath,
        ],
        { timeout: 6_000 }
      );
      hasLogo = fs.existsSync(logoTrimPath) && fs.statSync(logoTrimPath).size > 200;
    } catch {
      hasLogo = false;
    }
  }

  try {
    const longestLineChars = Math.max(...styledLines.map((l) => l.text.length), 6);
    const isPortrait = outH >= outW;
    // Scale condensed movie-poster Anton display type big & bold while guaranteeing zero horizontal edge clipping
    const baseSize = isPortrait
      ? styledLines.length >= 3
        ? Math.round(outW * 0.134)
        : Math.round(outW * 0.158)
      : Math.round(outH * 0.125);
    const widthFitSize = Math.round((outW * 0.88) / Math.max(5.5, longestLineChars * 0.56));
    const fontSize = Math.max(76, Math.min(baseSize, widthFitSize));

    const lineStep = Math.round(fontSize * 1.12);
    const bottomBasePad = isPortrait ? Math.round(outH * 0.088) : Math.round(outH * 0.085);
    const gradHeight = Math.round(outH * 0.37);
    const strokeW = Math.max(12, Math.round(fontSize * 0.165));

    const args: string[] = [baseImagePath];
    if (cropBottomStrip) {
      args.push('-gravity', 'North', '-crop', '100%x94%+0+0', '+repage');
    }
    args.push(
      '-filter', 'Lanczos',
      '-resize', `${outW}x${outH}^`,
      '-gravity', 'center',
      '-extent', `${outW}x${outH}`
    );

    if (!skipHeavyColorGrade) {
      // Rich Hollywood movie-poster color contrast + crisp photographic micro-detail
      args.push(
        '-modulate', '103,120,100',
        '-sigmoidal-contrast', '4.2,50%',
        '-unsharp', '0x1.1+1.05+0.02'
      );
    } else {
      args.push('-unsharp', '0x0.8+0.7+0.02');
    }

    // Smooth cinema bottom gradient over lower ~37% ONLY (upper 63%+ remains vivid & dramatic)
    args.push(
      '(',
      '-size', `${outW}x${gradHeight}`,
      'gradient:rgba(6,6,10,0.0)-rgba(6,6,10,0.92)',
      ')',
      '-gravity', 'South',
      '-composite'
    );

    // Colored rectangular/rounded Episode Banner directly above Line 1 of the headline
    const headlineTopFromBottom = bottomBasePad + styledLines.length * lineStep;
    const bannerOffsetFromBottom = headlineTopFromBottom + Math.round(fontSize * 0.14);
    if (hasBannerPng) {
      args.push(
        bannerPngPath,
        '-gravity', 'South',
        '-geometry', `+0+${bannerOffsetFromBottom}`,
        '-compose', 'Over',
        '-composite'
      );
    } else if (cleanBannerLabel) {
      const kickerPt = Math.round(Math.min(outW, outH) * 0.036);
      const cx = Math.round(outW / 2);
      const badgeHalfW = Math.min(Math.round(outW * 0.36), Math.max(145, Math.round(cleanBannerLabel.length * kickerPt * 0.42 + 44)));
      const badgeH = Math.round(kickerPt * 1.65);
      const badgeY2 = outH - bannerOffsetFromBottom;
      const badgeY1 = badgeY2 - badgeH;
      const textTopY = badgeY1 + Math.round(badgeH * 0.2);

      args.push(
        '-gravity', 'NorthWest',
        '-fill', bannerBg,
        '-stroke', '#FFFFFF',
        '-strokewidth', '3',
        '-draw', `roundrectangle ${cx - badgeHalfW},${badgeY1} ${cx + badgeHalfW},${badgeY2} 10,10`,
        '-gravity', 'North',
        '-font', bodyFont,
        '-pointsize', String(kickerPt),
        '-kerning', '3',
        '-fill', bannerTextCol,
        '-stroke', 'none',
        '-annotate', `+0+${textTopY}`,
        cleanBannerLabel
      );
    }

    // Large, bold, uppercase condensed Yellow (#FFE600) & White (#FFFFFF) Movie-Poster Headline
    // with thick solid black outer outlines + 3D cinema drop shadow (zero stroke bleed into inner letters!)
    args.push('-gravity', 'South', '-font', displayFont, '-pointsize', String(fontSize), '-kerning', '1');
    styledLines.forEach((lineObj, idx) => {
      const fromBottomIdx = styledLines.length - 1 - idx;
      const yOffset = bottomBasePad + fromBottomIdx * lineStep;
      const fill = lineObj.fillHex;

      args.push(
        // Pass 1: Deep cinematic hard drop shadow
        '-fill', 'rgba(0,0,0,0.92)',
        '-stroke', 'rgba(0,0,0,0.95)',
        '-strokewidth', String(strokeW + 8),
        '-annotate', `+6+${Math.max(8, yOffset - 9)}`,
        lineObj.text,
        // Pass 2: Thick crisp solid black outer outline
        '-fill', '#050507',
        '-stroke', '#050507',
        '-strokewidth', String(strokeW),
        '-annotate', `+0+${yOffset}`,
        lineObj.text,
        // Pass 3: Razor-sharp vibrant Yellow or Pure White inner fill
        '-fill', fill,
        '-stroke', 'none',
        '-strokewidth', '0',
        '-annotate', `+0+${yOffset}`,
        lineObj.text
      );
    });

    // Optional Brand Logo placed face-safely (below 34% divider on Dual-Cam VS so top-right guest face is never covered!)
    if (hasLogo) {
      const logoY = hasDualFacecam ? Math.round(outH * 0.365) : Math.round(outH * 0.035);
      args.push(
        logoTrimPath,
        '-gravity', 'NorthEast',
        '-geometry', `+${Math.round(outW * 0.038)}+${logoY}`,
        '-compose', 'Over',
        '-composite'
      );
    }

    args.push('-quality', '96', outputPath);
    await execFileAsync('convert', args, { timeout: 20_000 });
  } finally {
    for (const f of tempFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export async function generateReelCoverThumbnail(params: {
  project: Project;
  clip: Clip;
  model?: string;
  headline: string;
  subBadge?: string;
  episodeBanner?: string;
  bannerColor?: string;
  episodeNumber?: number;
  ugcContextLine?: string;
  emojis?: string;
  accentColor?: string;
  bestFrameIndex?: number;
  visualPrompt: string;
  waitForAiSlot?: boolean;
  overrideSourceDiskPath?: string | null;
  sourceTimeOffsetSec?: number;
}): Promise<{ coverUrl: string; meta: CoverThumbnailMeta }> {
  const {
    project,
    clip,
    model = DEFAULT_HF_COVER_MODEL,
    headline,
    subBadge,
    episodeBanner,
    bannerColor,
    episodeNumber,
    ugcContextLine,
    bestFrameIndex = 5,
    visualPrompt,
    overrideSourceDiskPath = null,
    sourceTimeOffsetSec = 0,
  } = params;

  const dims = getTargetCoverDimensions(clip.reframe.aspectRatio);
  const ts = Date.now();
  const finalFilename = `cover-${clip.id}-${ts}.jpg`;
  const finalPath = resolveSafeMediaPath(RENDERS_DIR, finalFilename);
  const rawFramePath = resolveSafeMediaPath(RENDERS_DIR, `cover-frame-${clip.id}-${ts}.jpg`);
  const geminiStillPath = resolveSafeMediaPath(RENDERS_DIR, `cover-gemstill-${clip.id}-${ts}.png`);
  const aiGenPath = resolveSafeMediaPath(RENDERS_DIR, `cover-aigen-${clip.id}-${ts}.png`);

  const designSpec = buildCinematicCoverDesignSpec({
    headline: headline || clip.title,
    sceneSummary: `${clip.title}. ${clip.hookLine}. ${clip.transcriptExcerpt.slice(0, 280)}`,
    category: clip.category,
    episodeNumber,
    rawBadge: episodeBanner || subBadge,
    aspectRatio: clip.reframe.aspectRatio,
    campaignSummary: project.campaignBrief?.summary ?? null,
  });

  const cleanHeadline = trimHeadlineToWholeWords(headline || designSpec.headline, 26) || designSpec.headline;
  const resolvedBanner = {
    ...designSpec.episodeBanner,
    ...(bannerColor && /^#[0-9a-fA-F]{6}$/.test(bannerColor) ? { bgColor: bannerColor } : {}),
  };
  const cleanUgcContext = (ugcContextLine || clip.onScreenText || clip.hookLine || '').trim().slice(0, 68);
  const effectivePrompt = (visualPrompt && visualPrompt.trim().length > 24 ? visualPrompt : designSpec.scenePrompt).trim();

  // Step 1: Extract the EXACT AI-selected best real 1080p frame from THIS reel
  // (automatically formatted for Single-Cam / Dual-Cam streams and stripped of black bars & old subtitles!)
  let bestFrameTimeSec: number | undefined;
  let hasRealFrame = false;

  const sourceVideoPath =
    overrideSourceDiskPath ||
    resolvePublicMediaToDisk(project.videoUrl) ||
    resolvePublicMediaToDisk(clip.renderedVideoUrl);
  const isFromRendered = !overrideSourceDiskPath && !resolvePublicMediaToDisk(project.videoUrl);
  const seekBaseStart = isFromRendered
    ? 0.25
    : Math.max(0, clip.startTime - sourceTimeOffsetSec);
  const clipDur = Math.max(3, clip.endTime - clip.startTime);

  if (sourceVideoPath && fs.existsSync(sourceVideoPath)) {
    const extracted = await extractBestRealCoverFrame({
      sourceDiskPath: sourceVideoPath,
      clipStartSec: seekBaseStart,
      clipDurationSec: clipDur,
      frameIndex: bestFrameIndex,
      reframe: clip.reframe,
      aspectRatio: clip.reframe.aspectRatio,
      outPath: rawFramePath,
    });
    if (extracted) {
      hasRealFrame = true;
      bestFrameTimeSec = extracted.frameTimeSec;
    }
  }

  if (!hasRealFrame) {
    hasRealFrame = await extractCleanClipFrameFallback(
      project,
      clip,
      dims.outW,
      dims.outH,
      rawFramePath
    );
  }

  const logoDiskPath = resolvePublicMediaToDisk(
    clip.brand.watermarkLogoUrl || project.watermarkLogoUrl
  );
  const hasDualFacecam = Boolean(
    clip.reframe.layoutMode === 'facecam-gameplay' && clip.reframe.secondaryFacecamBox
  );

  // Step 2: Build the ultra-realistic cinematic movie-poster base photo
  let basePhotoPath = rawFramePath;
  let cropBottomStrip = false;
  let skipHeavyColorGrade = false;
  let provider: CoverThumbnailMeta['provider'] = 'ai-frame-editor';
  let usedModelName = 'studio-cinematic-poster';
  let note = `Cinematic 9:16 movie-poster cover from real frame (${bestFrameTimeSec !== undefined ? `${bestFrameTimeSec.toFixed(1)}s` : `frame #${bestFrameIndex + 1}`})`;

  if (hasRealFrame && fs.existsSync(rawFramePath)) {
    // Tier 1: Gemini Native Image Editor transforms the real creator frame into a text-free Hollywood movie still
    // while keeping the creator's exact face/likeness 100% recognizable!
    try {
      const frameBuf = fs.readFileSync(rawFramePath);
      const edited = await editCoverFrameWithGeminiImage({
        sourceFrameJpeg: frameBuf,
        logoPngBuffer: null,
        headline: cleanHeadline,
        ugcContextLine: cleanUgcContext,
        subBadge: resolvedBanner.label,
        emojis: '',
        editPrompt: effectivePrompt,
        campaignSummary: project.campaignBrief?.summary ?? null,
        aspectRatio: clip.reframe.aspectRatio,
      });
      if (edited && edited.buffer.length > 5000) {
        fs.writeFileSync(geminiStillPath, edited.buffer);
        basePhotoPath = geminiStillPath;
        skipHeavyColorGrade = true;
        provider = 'gemini-image-edit';
        usedModelName = edited.model;
        note = `Gemini Cinematic Movie-Poster Still (${edited.model}) + Anton yellow/white typography`;
      }
    } catch (err) {
      console.log(
        '[cover] Gemini image edit skipped — routing to Studio Cinematic Movie-Poster Engine:',
        err instanceof Error ? err.message.slice(0, 90) : String(err)
      );
    }
  } else {
    // Only if NO video frame was available: generate a text-free photorealistic movie-poster scene via HF ZeroGPU / AI Horde
    let generatedBase = false;
    const hfToken = getHuggingFaceToken();
    const safeModel: HuggingFaceCoverModel = VALID_HF_MODELS.has(model)
      ? (model as HuggingFaceCoverModel)
      : DEFAULT_HF_COVER_MODEL;

    if (hfToken || Date.now() >= zeroGpuAnonCooldownUntil) {
      const spaceSpec = ZEROGPU_SPACE_SPECS[safeModel] || EVALSTATE_FLUX_SPACE_SPEC;
      try {
        const res = await callHuggingFaceZeroGpuSpace({
          spec: spaceSpec,
          prompt: designSpec.scenePrompt,
          width: dims.genW,
          height: dims.genH,
          token: hfToken,
        });
        fs.writeFileSync(aiGenPath, res.buffer);
        basePhotoPath = aiGenPath;
        generatedBase = true;
        skipHeavyColorGrade = true;
        provider = 'huggingface-zerogpu';
        usedModelName = spaceSpec.modelId;
        note = `FLUX Cinematic Movie-Poster Scene (${spaceSpec.modelId}) + Anton yellow/white typography`;
      } catch {
        if (!hfToken) {
          zeroGpuAnonCooldownUntil = Date.now() + 3 * 60_000;
        }
      }
    }

    if (!generatedBase && hfToken) {
      try {
        const res = await callHuggingFaceInferenceProvider({
          model: safeModel,
          prompt: designSpec.scenePrompt,
          width: dims.genW,
          height: dims.genH,
          token: hfToken,
        });
        fs.writeFileSync(aiGenPath, res.buffer);
        basePhotoPath = aiGenPath;
        generatedBase = true;
        skipHeavyColorGrade = true;
        provider = 'huggingface';
        usedModelName = `${safeModel} (${res.providerUsed})`;
        note = `HF Cinematic Movie-Poster Scene + Anton yellow/white typography`;
      } catch {
        // continue to AI Horde
      }
    }

    if (!generatedBase) {
      try {
        const horde = await callAiHordeImageEngine({
          prompt: designSpec.scenePrompt,
          width: dims.genW,
          height: dims.genH,
        });
        fs.writeFileSync(aiGenPath, horde.buffer);
        basePhotoPath = aiGenPath;
        generatedBase = true;
        skipHeavyColorGrade = true;
        provider = 'pollinations-flux';
        usedModelName = horde.modelUsed;
        note = `AI Horde Cinematic Movie-Poster (${horde.modelUsed}) + Anton typography`;
      } catch {
        try {
          const poll = await callPollinationsFluxBackup({
            prompt: designSpec.scenePrompt,
            width: dims.genW,
            height: dims.genH,
            waitForSlot: params.waitForAiSlot,
          });
          fs.writeFileSync(aiGenPath, poll.buffer);
          basePhotoPath = aiGenPath;
          cropBottomStrip = true;
          generatedBase = true;
          skipHeavyColorGrade = true;
          provider = 'pollinations-flux';
          usedModelName = 'FLUX Cinema';
          note = `FLUX Cinema Movie-Poster + Anton typography`;
        } catch {
          // Last-resort cinema backdrop
          await execFileAsync(
            'convert',
            [
              '-size', `${dims.outW}x${dims.outH}`,
              'radial-gradient:#1E1B4B-#09090B',
              '-quality', '95',
              rawFramePath,
            ],
            { timeout: 10_000 }
          );
          basePhotoPath = rawFramePath;
        }
      }
    }
  }

  // Step 3: Always apply razor-sharp Cinematic Movie-Poster Typography (Yellow/White Anton + Thick Black Outline + Episode Banner)
  try {
    await compositeViralCoverTypography({
      baseImagePath: basePhotoPath,
      outputPath: finalPath,
      outW: dims.outW,
      outH: dims.outH,
      headline: cleanHeadline,
      episodeBanner: resolvedBanner,
      logoDiskPath,
      hasDualFacecam,
      cropBottomStrip,
      skipHeavyColorGrade,
    });
  } catch (err) {
    console.log(
      '[huggingface] Cinematic cover compositor fallback:',
      err instanceof Error ? err.message.slice(0, 120) : String(err)
    );
    if (fs.existsSync(basePhotoPath)) {
      fs.copyFileSync(basePhotoPath, finalPath);
    }
  } finally {
    for (const tmp of [rawFramePath, geminiStillPath, aiGenPath]) {
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    coverUrl: `/renders/${finalFilename}`,
    meta: {
      model: usedModelName,
      provider,
      prompt: effectivePrompt,
      headline: cleanHeadline,
      episodeBanner: resolvedBanner.label,
      bannerColor: resolvedBanner.bgColor,
      stylePreset: 'cinematic-movie-poster',
      ugcContextLine: cleanUgcContext || undefined,
      bestFrameTimeSec,
      note,
      generatedAt: new Date().toISOString(),
    },
  };
}

const WHISPER_HALLUCINATION_PATTERNS: RegExp[] = [
  /amara\.org/i,
  /^undertekster av/i,
  /^subtitles by/i,
  /^captioned by/i,
  /^transcribed by/i,
  /^thank you for watching\.?$/i,
  /^thanks for watching\.?$/i,
  /^please subscribe\.?$/i,
  /^mbc\s*뉴스/i,
  /^\.+$/,
];

function sanitizeWhisperTranscriptText(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (WHISPER_HALLUCINATION_PATTERNS.some((re) => re.test(cleaned))) {
    return '';
  }
  return cleaned;
}

/**
 * Permanent unlimited AI speech-to-text backup using Hugging Face's official
 * ZeroGPU Whisper Large v3 Space (`hf-audio/whisper-large-v3`) with secondary
 * failover to `openai/whisper`. Supports 99 languages (English, Hindi, Hinglish, etc.).
 */
export async function transcribeAudioWithHuggingFaceWhisper(
  audioBuffer: Buffer,
  mimeType = 'audio/mpeg'
): Promise<string> {
  const token = getHuggingFaceToken();
  const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : 'mp3';
  const authHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const spaces: Array<{ baseUrl: string; endpoint: string; timeoutMs: number }> = [
    {
      baseUrl: 'https://hf-audio-whisper-large-v3.hf.space',
      endpoint: 'transcribe',
      timeoutMs: 42_000,
    },
    {
      baseUrl: 'https://openai-whisper.hf.space',
      endpoint: 'predict',
      timeoutMs: 35_000,
    },
  ];

  const errors: string[] = [];

  for (const space of spaces) {
    try {
      const form = new FormData();
      form.append(
        'files',
        new Blob([new Uint8Array(audioBuffer)], { type: mimeType }),
        `chunk-${Date.now()}.${ext}`
      );

      const uploadResp = await fetch(`${space.baseUrl}/gradio_api/upload`, {
        method: 'POST',
        headers: authHeaders,
        body: form,
        signal: AbortSignal.timeout(15_000),
      });
      if (!uploadResp.ok) {
        throw new Error(`Upload HTTP ${uploadResp.status}`);
      }
      const uploadedPaths = (await uploadResp.json()) as string[];
      const remotePath = Array.isArray(uploadedPaths) ? uploadedPaths[0] : '';
      if (!remotePath) {
        throw new Error('Upload returned empty path');
      }

      const callResp = await fetch(`${space.baseUrl}/gradio_api/call/${space.endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          data: [
            {
              path: remotePath,
              meta: { _type: 'gradio.FileData' },
            },
            'transcribe',
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!callResp.ok) {
        throw new Error(`Call HTTP ${callResp.status}`);
      }
      const callJson = (await callResp.json()) as { event_id?: string };
      if (!callJson.event_id) {
        throw new Error('Missing Gradio event_id');
      }

      const sseResp = await fetch(
        `${space.baseUrl}/gradio_api/call/${space.endpoint}/${callJson.event_id}`,
        {
          headers: authHeaders,
          signal: AbortSignal.timeout(space.timeoutMs),
        }
      );
      if (!sseResp.ok) {
        throw new Error(`SSE HTTP ${sseResp.status}`);
      }
      const sseText = await sseResp.text();
      if (sseText.includes('event: error')) {
        throw new Error('Whisper Space returned event: error');
      }

      const completeMatch = sseText.match(/event:\s*complete[\r\n]+data:\s*(\[[^\r\n]+\])/);
      if (!completeMatch) {
        throw new Error('Whisper Space did not complete within timeout');
      }
      const parsed = JSON.parse(completeMatch[1]) as unknown[];
      const transcriptText = typeof parsed[0] === 'string' ? parsed[0] : '';
      return sanitizeWhisperTranscriptText(transcriptText);
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 120) : String(err);
      errors.push(`${space.baseUrl}: ${msg}`);
      console.log(`[huggingface] Whisper Space ${space.baseUrl} routing to backup: ${msg}`);
    }
  }

  throw new Error(`Whisper transcription failed (${errors.join(' | ')})`);
}

