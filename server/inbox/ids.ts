import { randomInt } from 'node:crypto';
import { MACRO_WORDS, MICRO_WORDS } from './words.generated.js';

/** Macro: two words, then 1-6 digits with no leading zero. */
export const MACRO_ID_RE = /^[a-z]+-[a-z]+-[1-9][0-9]{0,5}$/;
/** Micro: a macro id, a hyphen, one word. */
export const MICRO_ID_RE = /^([a-z]+-[a-z]+-[1-9][0-9]{0,5})-([a-z]+)$/;
export const MAX_MICROS = 100;
export const MAX_MACRO_NUMBER = 999_999;

export type ParsedId =
  | { kind: 'macro'; id: string }
  | { kind: 'micro'; id: string; parent: string; word: string };

export function parseId(raw: unknown): ParsedId | null {
  if (typeof raw !== 'string') return null;
  if (MACRO_ID_RE.test(raw)) return { kind: 'macro', id: raw };
  const m = MICRO_ID_RE.exec(raw);
  if (m) return { kind: 'micro', id: raw, parent: m[1], word: m[2] };
  return null;
}

export function randomWordPair(rand: (n: number) => number = randomInt): [string, string] {
  const a = MACRO_WORDS[rand(MACRO_WORDS.length)];
  let b = MACRO_WORDS[rand(MACRO_WORDS.length)];
  while (b === a) b = MACRO_WORDS[rand(MACRO_WORDS.length)];
  return [a, b];
}

export function microWord(index: number): string | null {
  return index >= 0 && index < MAX_MICROS && index < MICRO_WORDS.length ? MICRO_WORDS[index] : null;
}

/** Levenshtein distance, small inputs only (ids are short). */
export function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

/** Up to `max` existing ids that look like `raw`. Read-only helper: never used to resolve a write. */
export function suggest(raw: string, candidates: Iterable<string>, max = 3): string[] {
  const norm = String(raw).toLowerCase().trim().replace(/[\s_]+/g, '-');
  const squash = norm.replace(/-/g, '');
  const scored: Array<[number, string]> = [];
  for (const c of candidates) {
    const d = Math.min(editDistance(norm, c), editDistance(squash, c.replace(/-/g, '')));
    if (d <= 3) scored.push([d, c]);
  }
  scored.sort((x, y) => x[0] - y[0] || x[1].localeCompare(y[1]));
  return scored.slice(0, max).map((s) => s[1]);
}
