/**
 * Pure Multi-Key Gemini API Failover Pool:
 * - Reads primary (`GEMINI_API_KEY`), backup (`GEMINI_API_KEY_BACKUP`), and optional
 *   comma-separated `GEMINI_API_KEYS` environment variables.
 * - Deduplicates valid keys and filters placeholders (`MY_GEMINI_API_KEY`).
 * - Tracks per-key rate-limit/quota cooldowns (429 / RESOURCE_EXHAUSTED / 503) so
 *   requests automatically rotate to healthy backup keys without stalling.
 * - Never exposes raw API key strings in logs or error summaries.
 */

export interface GeminiKeyEntry {
  id: string;
  key: string;
  label: string;
}

const PLACEHOLDER_KEYS = new Set(['MY_GEMINI_API_KEY', 'YOUR_GEMINI_API_KEY', 'REPLACE_ME']);

export function parseGeminiApiKeysFromEnv(
  env: Record<string, string | undefined>
): GeminiKeyEntry[] {
  const candidates: Array<{ raw?: string; source: string }> = [
    { raw: env.GEMINI_API_KEY, source: 'primary' },
    { raw: env.GEMINI_API_KEY_BACKUP, source: 'backup' },
  ];

  if (env.GEMINI_API_KEYS) {
    const parts = env.GEMINI_API_KEYS.split(/[,\n;]+/);
    parts.forEach((p, idx) => {
      candidates.push({ raw: p, source: `pool-${idx + 1}` });
    });
  }

  const seen = new Set<string>();
  const entries: GeminiKeyEntry[] = [];

  for (const item of candidates) {
    const cleaned = (item.raw ?? '').trim().replace(/^["']|["']$/g, '');
    if (!cleaned || cleaned.length < 12 || PLACEHOLDER_KEYS.has(cleaned)) {
      continue;
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    const index = entries.length + 1;
    entries.push({
      id: `key-${index}`,
      key: cleaned,
      label: `key#${index} (${item.source})`,
    });
  }

  return entries;
}

export class GeminiKeyPool {
  private readonly cooldownUntil = new Map<string, number>();

  /**
   * Returns keys ordered with healthy (non-cooled-down) keys first, followed by
   * the soonest-to-expire cooled-down keys as a last resort.
   */
  public getOrderedKeys(
    entries: GeminiKeyEntry[],
    now = Date.now()
  ): GeminiKeyEntry[] {
    if (entries.length <= 1) return [...entries];
    return [...entries].sort((a, b) => {
      const aExp = this.cooldownUntil.get(a.id) ?? 0;
      const bExp = this.cooldownUntil.get(b.id) ?? 0;
      const aCooling = aExp > now ? 1 : 0;
      const bCooling = bExp > now ? 1 : 0;
      if (aCooling !== bCooling) return aCooling - bCooling;
      return aExp - bExp;
    });
  }

  public markKeyRateLimited(id: string, cooldownMs = 60_000, now = Date.now()): void {
    this.cooldownUntil.set(id, now + Math.max(5_000, cooldownMs));
  }

  public markKeyHealthy(id: string): void {
    this.cooldownUntil.delete(id);
  }

  public isKeyCoolingDown(id: string, now = Date.now()): boolean {
    return (this.cooldownUntil.get(id) ?? 0) > now;
  }

  public reset(): void {
    this.cooldownUntil.clear();
  }
}

export function isRateLimitOrKeyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    /quota|rate.?limit|too many requests|API_KEY_INVALID|API key not valid/i.test(msg)
  );
}
