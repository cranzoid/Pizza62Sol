/**
 * Matching a typed street against Hamilton's real street names.
 *
 * The owner found the till's address suggestions getting streets wrong: a
 * customer at 43 Isabel Avenue says "Isabella Street", and staff hear and type
 * "Isabella" or "Isabelle". Azure Maps' typeahead has no idea what was meant —
 * for "43 isabella" it offered 43 King Street East — and for the correct
 * "43 isabel avenue" it offered nothing at all.
 *
 * So the till also checks what was typed against the full list of Hamilton
 * street names (lib/hamilton-streets.ts, from OpenStreetMap), tolerating the
 * mistakes people make on the phone: a letter or two wrong, a missing or
 * doubled letter, Street for Avenue, "St" for Street, a direction left off.
 * Streets nearer the store win ties, because that is where deliveries go.
 *
 * Pure and synchronous: about 4,400 names, compared in well under a
 * millisecond per keystroke.
 */
import { HAMILTON_STREETS } from "@/lib/hamilton-streets";

const TYPES: Record<string, string> = {
  st: "street", str: "street", street: "street",
  ave: "avenue", av: "avenue", avenue: "avenue", avn: "avenue",
  rd: "road", road: "road",
  dr: "drive", drv: "drive", drive: "drive",
  cres: "crescent", cr: "crescent", cresc: "crescent", crescent: "crescent",
  ct: "court", crt: "court", court: "court",
  ln: "lane", lane: "lane",
  pl: "place", place: "place",
  blvd: "boulevard", boul: "boulevard", boulevard: "boulevard",
  way: "way", wy: "way",
  trl: "trail", tr: "trail", trail: "trail",
  cir: "circle", circ: "circle", circle: "circle",
  ter: "terrace", terr: "terrace", terrace: "terrace",
  pkwy: "parkway", parkway: "parkway",
  hwy: "highway", highway: "highway",
  sq: "square", square: "square",
  gt: "gate", gate: "gate",
  grv: "grove", grove: "grove",
  hts: "heights", heights: "heights",
  line: "line", path: "path", row: "row", walk: "walk", common: "common", close: "close",
  gdns: "gardens", gardens: "gardens", mews: "mews", hill: "hill",
};

const DIRECTIONS: Record<string, string> = {
  n: "north", north: "north", s: "south", south: "south",
  e: "east", east: "east", w: "west", west: "west",
};

type Parts = {
  core: string;
  type: string | null;
  direction: string | null;
  /** Name and type run together, for "Parkrow" (Park Row) and "Woodstreet" (Wood Street). */
  whole: string;
};

const TYPE_WORDS = [...new Set(Object.values(TYPES))];

/** "strrt", "avenuse", "cresent", "0lace": a street type with a slip in it. */
function misspeltType(word: string): string | null {
  if (word.length < 4 || /^\d+$/.test(word)) return null;
  const cap = word.length >= 5 ? 2 : 1;
  let found: string | null = null;
  let best = cap + 1;
  let tied = false;
  for (const type of TYPE_WORDS) {
    if (type.length < 4 || Math.abs(type.length - word.length) > cap) continue;
    const distance = editDistance(word, type, cap);
    if (distance < best) { best = distance; found = type; tied = false; }
    else if (distance === best) tied = true;
  }
  // Two types equally close could be either, so it is left as part of the name.
  return found && !tied ? found : null;
}

/**
 * Whatever follows the street is not part of it: ", Hamilton ON L8G 2H3",
 * "#712", "apt 105 code 1977" — all seen in real orders.
 */
const stripTrailing = (street: string) =>
  street
    .split(",")[0]
    .replace(/\s#.*$/, "")
    .replace(/\s(apt|apartment|unit|suite|ste|buzz|buzzer|code|floor|fl)\b.*$/i, "")
    .trim();

/** Letters and digits only, so "Mac Nab", "MacNab" and "St. Clair" compare as typed. */
const compact = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function splitStreet(street: string, typed = true): Parts {
  const words = stripTrailing(street).toLowerCase().replace(/[.]/g, " ").split(/\s+/).filter(Boolean);
  let direction: string | null = null;
  let type: string | null = null;
  if (words.length > 1 && DIRECTIONS[words[words.length - 1]]) direction = DIRECTIONS[words.pop()!];
  const whole = compact(words.join(" "));
  // "Highway 8" keeps its word: only a type *after* the name is a type.
  if (words.length > 1) {
    const last = words[words.length - 1];
    type = TYPES[last] ?? (typed ? misspeltType(last) : null);
    if (type) words.pop();
  }
  return { core: compact(words.join(" ")), type, direction, whole };
}

// OpenStreetMap sometimes has the same street twice ("St Clair Avenue" and
// "St. Clair Avenue"). The list is nearest-first, so the nearer spelling stays.
const STREETS = (() => {
  const seen = new Set<string>();
  const streets: Array<{ name: string; km: number } & Parts> = [];
  for (const [name, km] of HAMILTON_STREETS) {
    const parts = splitStreet(name, false);
    const key = `${parts.core}|${parts.type}|${parts.direction}`;
    if (seen.has(key)) continue;
    seen.add(key);
    streets.push({ name, km, ...parts });
  }
  return streets;
})();

/** "43 Isabella St" → number "43", street "Isabella St". The number may carry a letter (12A). */
export function splitAddress(typed: string): { number: string; street: string } {
  const text = typed.trim().replace(/\s+/g, " ");
  // "12A Barton", "12 Barton", and "94Frederick" (the space forgotten).
  const match = /^(\d+[A-Za-z]?)(?:\s+|$)(.*)$/.exec(text) ?? /^(\d+)([A-Za-z]{2}.*)$/.exec(text);
  return match ? { number: match[1].toUpperCase(), street: match[2] } : { number: "", street: text };
}

/** Optimal string alignment distance: insertions, deletions, substitutions and swapped neighbours. */
function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => {
    const row = new Array<number>(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    let best = Infinity;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      best = Math.min(best, d[i][j]);
    }
    if (best > cap) return cap + 1;
  }
  return d[a.length][b.length];
}

/** First letters that sound the same, so "Kocrane" can still be Cochrane. */
const SOUND_ALIKE = new Set(["ck", "kc"]);
const sameStart = (a: string, b: string) => a[0] === b[0] || SOUND_ALIKE.has(`${a[0]}${b[0]}`);

/** How many mistakes a word this long may hold and still be recognised. */
const allowance = (length: number) => (length <= 3 ? 0 : length <= 5 ? 1 : length <= 9 ? 2 : 3);

export type StreetMatch = {
  /** The street's real name, e.g. "Isabel Avenue". */
  name: string;
  /** Straight-line km from the store to the nearest part of the street. */
  km: number;
  /** True when what was typed is a misspelling of this name, not just its start. */
  corrected: boolean;
  /** Lower is better. */
  score: number;
};

/**
 * Real Hamilton streets that what was typed could mean, best first.
 *
 * Exact and "still typing" (prefix) matches rank first; spelling corrections
 * after them. A different street type ("Street" for "Avenue") or a missing
 * direction costs a little; a contradicting direction (East for West) costs a
 * lot, because Main Street East and Main Street West are kilometres apart.
 */
export function matchStreets(street: string, limit = 5): StreetMatch[] {
  const typed = splitStreet(street);
  if (typed.core.length < 3) return [];
  const results: StreetMatch[] = [];
  for (const candidate of STREETS) {
    if (!candidate.core) continue;
    let score: number;
    let corrected = false;
    if (candidate.core === typed.core || (typed.whole.length >= 6 && candidate.whole === typed.whole)) score = 0;
    else if (candidate.core.startsWith(typed.core)) score = 1 + Math.min(1, (candidate.core.length - typed.core.length) * 0.05);
    else {
      const cap = allowance(typed.core.length);
      if (!cap) continue;
      const whole = editDistance(typed.core, candidate.core, cap);
      // Still typing, with a slip already in it: compare against the same
      // number of letters of the name.
      const start = typed.core.length >= 5 && candidate.core.length > typed.core.length
        ? editDistance(typed.core, candidate.core.slice(0, typed.core.length), 1)
        : cap + 1;
      if (whole > cap && start > 1) continue;
      // The first letter is almost never the misheard one — unless it sounds
      // the same (a C heard as a K).
      if (!sameStart(typed.core, candidate.core)) continue;
      score = whole <= cap ? 2 + whole * 0.6 : 2.8 + start * 0.6;
      corrected = true;
    }
    if (typed.type && candidate.type !== typed.type) score += 0.5;
    if (typed.direction && candidate.direction && candidate.direction !== typed.direction) score += 2;
    if (typed.direction && !candidate.direction) score += 0.3;
    score += Math.min(candidate.km, 40) * 0.02;
    results.push({ name: candidate.name, km: candidate.km, corrected, score });
  }
  return results.sort((left, right) => left.score - right.score).slice(0, limit);
}

/**
 * The address with its street spelled as Hamilton spells it, when what was
 * typed is clearly a misspelling of one real street. Null when it is already
 * right, matches nothing, or could be more than one street.
 */
export function correctStreetSpelling(line1: string): { line1: string; street: string } | null {
  const { number, street } = splitAddress(line1);
  if (!street) return null;
  const [best, next] = matchStreets(street, 2);
  if (!best?.corrected || best.score >= 4) return null;
  if (next && next.score - best.score < 0.4) return null;
  // Already the right street, typed with a different type word or casing.
  if (splitStreet(street).core === splitStreet(best.name, false).core) return null;
  return { line1: [number, best.name].filter(Boolean).join(" "), street: best.name };
}

/** Whether a street name (as Maps or a past order spells it) is plausibly what was typed. */
export function streetResembles(typedStreet: string, candidateStreet: string): boolean {
  const typed = splitStreet(typedStreet).core;
  const candidate = splitStreet(candidateStreet, false).core;
  if (!typed || !candidate) return false;
  if (candidate.startsWith(typed) || typed.startsWith(candidate)) return true;
  const cap = allowance(typed.length);
  return cap > 0 && sameStart(typed, candidate)
    && (editDistance(typed, candidate, cap) <= cap
      || (candidate.length > typed.length && editDistance(typed, candidate.slice(0, typed.length), 1) <= 1));
}
