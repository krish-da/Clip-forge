import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import { createColdStartToken, WebPoMinter } from 'bgutils-js/webpo';
import type { IntegrityTokenData, WebPoSignalOutput } from 'bgutils-js/shared-types';
import { JSDOM } from 'jsdom';

const YT_WAA_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const YT_WAA_API_KEY = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';
const YT_WEB_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface MintedPoTokenBundle {
  visitorData: string;
  gvsPoToken: string;
  playerPoToken: string;
  subsPoToken: string;
  source: 'botguard-vm' | 'cold-start-fallback';
  expiresAt: number;
}

interface CachedMinterState {
  minter: WebPoMinter;
  bgClient: BotGuardClient;
  visitorData: string;
  expiresAt: number;
}

let cachedMinter: CachedMinterState | null = null;
let inflightMinterInit: Promise<CachedMinterState | null> | null = null;
const videoTokenCache = new Map<string, MintedPoTokenBundle>();
const MAX_VIDEO_TOKEN_CACHE = 200;

function setBoundedVideoToken(key: string, bundle: MintedPoTokenBundle): void {
  if (videoTokenCache.has(key)) {
    videoTokenCache.delete(key);
  }
  while (videoTokenCache.size >= MAX_VIDEO_TOKEN_CACHE) {
    const oldestKey = videoTokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    videoTokenCache.delete(oldestKey);
  }
  videoTokenCache.set(key, bundle);
}

async function fetchYouTubeVisitorData(): Promise<string | null> {
  // 1. Lightweight InnerTube visitor_id endpoint
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://www.youtube.com',
        'User-Agent': YT_WEB_USER_AGENT,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250201.00.00',
            hl: 'en',
            gl: 'US',
          },
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const json = (await res.json()) as { responseContext?: { visitorData?: string } };
      if (json.responseContext?.visitorData) {
        return json.responseContext.visitorData;
      }
    }
  } catch {
    // Fall through to sw.js_data
  }

  // 2. Fallback: YouTube sw.js_data
  try {
    const res = await fetch('https://www.youtube.com/sw.js_data', {
      headers: { 'User-Agent': YT_WEB_USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const raw = (await res.text()).replace(/^\)\]\}'\s*/, '');
      const match = raw.match(/"(Cg[a-zA-Z0-9_%-]{16,})"/);
      if (match?.[1]) return match[1];
    }
  } catch {
    // ignore
  }

  return null;
}

async function fetchIntegrityToken(botguardResponse: string): Promise<IntegrityTokenData> {
  const res = await fetch('https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json+protobuf',
      'x-goog-api-key': YT_WAA_API_KEY,
      'x-user-agent': 'grpc-web-javascript/0.1',
      Origin: 'https://www.youtube.com',
      Referer: 'https://www.youtube.com/',
      'User-Agent': YT_WEB_USER_AGENT,
    },
    body: JSON.stringify([YT_WAA_REQUEST_KEY, botguardResponse]),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    throw new Error(`WAA GenerateIT failed with HTTP ${res.status}`);
  }

  const json = (await res.json()) as [string?, number?, number?, string?];
  return {
    integrityToken: json[0],
    estimatedTtlSecs: typeof json[1] === 'number' ? json[1] : 43200,
    mintRefreshThreshold: typeof json[2] === 'number' ? json[2] : 300,
    websafeFallbackToken: json[3],
  };
}

let jsdomEnvBootstrapped = false;

function ensureBotGuardDomShims(): void {
  if (jsdomEnvBootstrapped) return;
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://www.youtube.com/',
    referrer: 'https://www.youtube.com/',
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin,
  });
  jsdomEnvBootstrapped = true;
}

async function initBotGuardMinter(): Promise<CachedMinterState | null> {
  if (cachedMinter && cachedMinter.expiresAt > Date.now() + 60_000) {
    return cachedMinter;
  }
  if (inflightMinterInit) return inflightMinterInit;

  inflightMinterInit = (async (): Promise<CachedMinterState | null> => {
    try {
      const visitorData = await fetchYouTubeVisitorData();
      if (!visitorData) {
        console.log('[poToken] Could not fetch YouTube visitorData');
        return null;
      }

      ensureBotGuardDomShims();

      const challenge = await getChallenge({
        requestKey: YT_WAA_REQUEST_KEY,
        fetchFunction: fetch,
      });

      let interpreterJs =
        challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
      if (
        !interpreterJs &&
        challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue
      ) {
        const scriptUrl =
          challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        const normalizedUrl = scriptUrl.startsWith('//') ? `https:${scriptUrl}` : scriptUrl;
        const scriptRes = await fetch(normalizedUrl, {
          headers: { 'User-Agent': YT_WEB_USER_AGENT },
          signal: AbortSignal.timeout(10000),
        });
        if (scriptRes.ok) {
          interpreterJs = await scriptRes.text();
        }
      }

      if (!interpreterJs || !challenge.program || !challenge.globalName) {
        console.log('[poToken] Incomplete BotGuard challenge payload');
        return null;
      }

      // Execute inside Node's realm (with JSDOM window/document shims) so WebPoMinter's
      // `mintCallback instanceof Function` check passes without cross-realm mismatch.
      new Function(interpreterJs)();

      const bgClient = await BotGuardClient.create({
        program: challenge.program,
        globalName: challenge.globalName,
        globalObject: globalThis,
      });

      const webPoSignalOutput: WebPoSignalOutput = [];
      const botguardResponse = await bgClient.snapshot({ webPoSignalOutput }, 12000);
      const integrityData = await fetchIntegrityToken(botguardResponse);

      if (!integrityData.integrityToken) {
        console.log('[poToken] Empty WAA integrity token');
        return null;
      }

      const minter = await WebPoMinter.create(integrityData, webPoSignalOutput);
      const ttlMs = Math.max(
        10 * 60 * 1000,
        Math.min(11 * 3600 * 1000, ((integrityData.estimatedTtlSecs || 43200) - 300) * 1000)
      );

      // Shut down any previous expired VM cleanly before replacing
      if (cachedMinter?.bgClient) {
        try {
          await cachedMinter.bgClient.shutdown(1000);
        } catch {
          // ignore
        }
      }

      cachedMinter = {
        minter,
        bgClient,
        visitorData,
        expiresAt: Date.now() + ttlMs,
      };
      console.log(
        `[poToken] BotGuard WebPO minter ready (TTL ${Math.round(ttlMs / 60000)}m)`
      );
      return cachedMinter;
    } catch (err) {
      console.log(
        `[poToken] BotGuard VM init skipped: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    } finally {
      inflightMinterInit = null;
    }
  })();

  return inflightMinterInit;
}

/**
 * Mints cached cryptographic Google BotGuard Proof-of-Origin (PO) tokens for YouTube extraction.
 * Binds GVS and Player tokens to the videoId (per YouTube's 2025/2026 content-binding requirement)
 * and pairs with fresh visitorData.
 */
export async function mintYouTubePoTokens(
  videoId?: string | null,
  forceRefresh = false
): Promise<MintedPoTokenBundle | null> {
  const cacheKey = videoId?.trim() || '__session__';
  if (!forceRefresh) {
    const cached = videoTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached;
    }
  } else {
    cachedMinter = null;
    videoTokenCache.delete(cacheKey);
  }

  const state = await initBotGuardMinter();
  if (state) {
    try {
      const contentBinding = videoId?.trim() || state.visitorData;
      const gvsPoToken = await state.minter.mintAsWebsafeString(contentBinding);
      const playerPoToken = await state.minter.mintAsWebsafeString(state.visitorData);
      const bundle: MintedPoTokenBundle = {
        visitorData: state.visitorData,
        gvsPoToken,
        playerPoToken,
        subsPoToken: gvsPoToken,
        source: 'botguard-vm',
        expiresAt: Math.min(state.expiresAt, Date.now() + 45 * 60 * 1000),
      };
      setBoundedVideoToken(cacheKey, bundle);
      return bundle;
    } catch (err) {
      console.log(
        `[poToken] Minting failed, falling back to cold-start token: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  // Fallback: cold-start token bound to fresh visitorData if WAA challenge is temporarily unavailable
  const fallbackVisitor = await fetchYouTubeVisitorData();
  if (!fallbackVisitor) return null;
  const contentBinding = videoId?.trim() || fallbackVisitor;
  const coldGvs = createColdStartToken(contentBinding, 1);
  const coldPlayer = createColdStartToken(fallbackVisitor, 1);
  const fallbackBundle: MintedPoTokenBundle = {
    visitorData: fallbackVisitor,
    gvsPoToken: coldGvs,
    playerPoToken: coldPlayer,
    subsPoToken: coldGvs,
    source: 'cold-start-fallback',
    expiresAt: Date.now() + 15 * 60 * 1000,
  };
  setBoundedVideoToken(cacheKey, fallbackBundle);
  return fallbackBundle;
}

export function getPoTokenProviderStatus(): {
  ready: boolean;
  source: 'botguard-vm' | 'cold-start-fallback' | 'uninitialized';
} {
  if (cachedMinter && cachedMinter.expiresAt > Date.now()) {
    return { ready: true, source: 'botguard-vm' };
  }
  return { ready: false, source: 'uninitialized' };
}
