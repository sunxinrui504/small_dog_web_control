import { VOICE_ALIASES } from '../config/commands.js';

/** Normalize recognized text for matching. */
function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Levenshtein distance (small strings only). */
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[m][n];
}

/**
 * Map a recognized phrase to a command id.
 * Strategy: exact alias match first, then whole-phrase fuzzy match,
 * then per-word fuzzy match (tolerates near-homophones from the
 * small offline model, e.g. "set" -> sit, "pea" -> pee).
 * Returns { id, matched } or null.
 */
export function matchCommand(text) {
  const norm = normalize(text);
  if (!norm) return null;

  for (const [id, aliases] of Object.entries(VOICE_ALIASES)) {
    for (const alias of aliases) {
      if (norm === alias) return { id, matched: alias };
    }
  }

  let partial = null;
  for (const [id, aliases] of Object.entries(VOICE_ALIASES)) {
    for (const alias of aliases) {
      if (norm.endsWith(` ${alias}`) || norm.startsWith(`${alias} `)) {
        if (!partial || alias.length > partial.matched.length) partial = { id, matched: alias };
      }
    }
  }
  if (partial) return partial;

  let best = null;
  for (const [id, aliases] of Object.entries(VOICE_ALIASES)) {
    for (const alias of aliases) {
      const budget = alias.length <= 4 ? 1 : 2;
      const d = levenshtein(norm, alias);
      if (d <= budget && (!best || d < best.d)) best = { id, matched: alias, d };
    }
  }
  if (best) return best;

  const words = norm.split(' ');
  for (const [id, aliases] of Object.entries(VOICE_ALIASES)) {
    for (const alias of aliases) {
      if (alias.includes(' ')) continue;
      const budget = alias.length <= 4 ? 1 : 2;
      for (const w of words) {
        if (w.length >= 3 && levenshtein(w, alias) <= budget) {
          return { id, matched: alias };
        }
      }
    }
  }
  return null;
}

/** Does the phrase contain the wake word (fuzzy)? */
export function matchWakeWord(text, wakeWord) {
  const norm = normalize(text);
  const wake = normalize(wakeWord);
  if (!norm || !wake) return false;
  if (norm.includes(wake)) return true;
  const wakeWords = wake.split(' ');
  const spoken = norm.split(' ');
  return spoken.some((w) => w.length >= 3 && levenshtein(w, wakeWords[0]) <= 1);
}

/** Grammar JSON for the Vosk recognizer: all aliases + [unk]. */
export function buildCommandGrammar() {
  const phrases = new Set(['[unk]']);
  for (const aliases of Object.values(VOICE_ALIASES)) {
    for (const a of aliases) phrases.add(a);
  }
  return JSON.stringify([...phrases]);
}

export function buildWakeGrammar(wakeWord) {
  return JSON.stringify([normalize(wakeWord), '[unk]']);
}