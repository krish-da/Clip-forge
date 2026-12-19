/**
 * Pure resilience helpers for API fetch requests behind Cloud Run / preview proxies.
 * Distinguishes transient proxy HTML interstitials (auth refresh, server restart, 502/503/504)
 * from real application JSON errors so the client recovers automatically without surfacing
 * unhandled errors to the user.
 */

export function isHtmlPayload(contentType: string, rawText: string): boolean {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
    return true;
  }
  const trimmed = (rawText || '').trimStart().toLowerCase();
  return (
    trimmed.startsWith('<!doctype html') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<head') ||
    trimmed.startsWith('<body')
  );
}

export interface RetryDecisionInput {
  status: number;
  contentType: string;
  rawText: string;
  isJsonParsed: boolean;
  attempt: number;
  maxAttempts: number;
}

export function shouldRetryApiResponse(input: RetryDecisionInput): boolean {
  if (input.attempt >= input.maxAttempts) {
    return false;
  }

  // Proxy / gateway HTML interstitial (e.g. Cloud Run restart or session refresh) never reached our JSON API
  if (!input.isJsonParsed && isHtmlPayload(input.contentType, input.rawText)) {
    return true;
  }

  // Transient upstream gateway / restart status codes when not returning structured app JSON
  if (
    !input.isJsonParsed &&
    (input.status === 502 || input.status === 503 || input.status === 504 || input.status === 408)
  ) {
    return true;
  }

  return false;
}

export function computeApiRetryDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(5, Math.floor(attempt)));
  return safeAttempt === 1 ? 450 : safeAttempt === 2 ? 1100 : 2000;
}
