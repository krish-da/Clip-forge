import type { WordTiming } from './types.ts';

export interface RawSubtitleCue {
  text: string;
  start: number;
  dur: number;
  words?: WordTiming[];
}

/**
 * Strips invisible YouTube json3 formatting markers (zero-width spaces, BOM, bidi controls),
 * speaker chevrons (`>>`), censor bracket remnants (`[__]`, `__]`), and non-speech tags
 * (`[Music]`, `[Applause]`, `[Laughter]`) into clean spoken text.
 */
export function sanitizeSubtitleText(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(
      /^\s*\[?\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*(?:-|–|—|-->|to)\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?\]?\s*[:\-–—]?\s*/i,
      ''
    )
    .replace(/(?:^|\s)>>+\s*/g, ' ')
    .replace(/\[?\s*_{2,}\s*\]?/g, ' ')
    .replace(/\[\s*(?:music|applause|laughter|cheering|clapping|inaudible|silence|foreign|bleep)\s*\]/gi, ' ')
    .replace(/\(\s*(?:music|applause|laughter|cheering)\s*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeForCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Removes duplicate shadow/outline YouTube json3 caption layers (identical text at the same or
 * consecutive timestamp) and trims rolling-caption prefix overlaps so every spoken phrase appears once,
 * while preserving exact per-word millisecond timestamps whenever present.
 */
export function deduplicateRollingSubtitleCues(entries: RawSubtitleCue[]): RawSubtitleCue[] {
  const cleaned: RawSubtitleCue[] = [];

  for (const entry of entries) {
    const text = sanitizeSubtitleText(entry.text);
    if (!text) continue;
    const norm = normalizeForCompare(text);
    if (!norm) continue;
    const entryWords =
      Array.isArray(entry.words) && entry.words.length > 0 ? entry.words : undefined;

    const prev = cleaned[cleaned.length - 1];
    if (prev) {
      const prevNorm = normalizeForCompare(prev.text);

      // 1. Exact duplicate (e.g., YouTube styled caption shadow + foreground layer or repeated cue)
      if (norm === prevNorm && Math.abs(entry.start - prev.start) <= 6) {
        prev.dur = Math.max(prev.dur, entry.start + entry.dur - prev.start);
        if (!prev.words && entryWords) prev.words = entryWords;
        continue;
      }

      // 2. Current cue is entirely contained inside the previous cue within a short window
      if (Math.abs(entry.start - prev.start) <= 4 && prevNorm.includes(norm)) {
        continue;
      }

      // 3. Rolling 2-line caption: new cue starts with previous cue's full text -> keep only new suffix
      if (Math.abs(entry.start - prev.start) <= 8 && norm.startsWith(prevNorm + ' ')) {
        const prevWordCount = prev.text.split(/\s+/).filter(Boolean).length;
        const currWords = text.split(/\s+/).filter(Boolean);
        const suffix = currWords.slice(prevWordCount).join(' ').trim();
        if (!suffix) continue;
        const suffixWords =
          entryWords && entryWords.length === currWords.length
            ? entryWords.slice(prevWordCount)
            : undefined;
        const suffixStart = suffixWords?.[0]?.start ?? entry.start;
        const suffixEnd = suffixWords?.[suffixWords.length - 1]?.end ?? entry.start + entry.dur;
        cleaned.push({
          text: suffix,
          start: suffixStart,
          dur: Math.max(0.25, suffixEnd - suffixStart),
          ...(suffixWords ? { words: suffixWords } : {}),
        });
        continue;
      }

      // 4. Word-level suffix/prefix overlap (rolling caption where last K words of prev == first K words of curr)
      if (entry.start - prev.start <= 6) {
        const prevWords = prev.text.split(/\s+/).filter(Boolean);
        const currWords = text.split(/\s+/).filter(Boolean);
        const maxOverlap = Math.min(prevWords.length, currWords.length, 8);
        let overlapLen = 0;
        for (let k = maxOverlap; k >= 2; k--) {
          const prevTail = normalizeForCompare(prevWords.slice(-k).join(' '));
          const currHead = normalizeForCompare(currWords.slice(0, k).join(' '));
          if (prevTail && prevTail === currHead) {
            overlapLen = k;
            break;
          }
        }
        if (overlapLen > 0) {
          const suffix = currWords.slice(overlapLen).join(' ').trim();
          if (!suffix) continue;
          const suffixWords =
            entryWords && entryWords.length === currWords.length
              ? entryWords.slice(overlapLen)
              : undefined;
          const suffixStart = suffixWords?.[0]?.start ?? entry.start;
          const suffixEnd = suffixWords?.[suffixWords.length - 1]?.end ?? entry.start + entry.dur;
          cleaned.push({
            text: suffix,
            start: suffixStart,
            dur: Math.max(0.25, suffixEnd - suffixStart),
            ...(suffixWords ? { words: suffixWords } : {}),
          });
          continue;
        }
      }
    }

    cleaned.push({
      text,
      start: entry.start,
      dur: entry.dur,
      ...(entryWords ? { words: entryWords } : {}),
    });
  }

  return cleaned;
}
