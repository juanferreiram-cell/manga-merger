// Natural, deterministic ordering for chapter and page names.
// "2" < "10", leading zeros ignored for value, decimals ("10.5") fall between 10 and 11,
// Unicode text compared with a Spanish collator after NFC normalization.

const collator = new Intl.Collator('es', { sensitivity: 'base', ignorePunctuation: false });
const TOKEN = /(\d+)|(\D+)/g;

function tokens(s) {
  const out = [];
  s.normalize('NFC').replace(TOKEN, (m, num, txt) => {
    out.push(num !== undefined ? { n: num } : { t: txt });
    return m;
  });
  return out;
}

function cmpDigits(a, b) {
  const x = a.replace(/^0+(?=\d)/, '');
  const y = b.replace(/^0+(?=\d)/, '');
  if (x.length !== y.length) return x.length - y.length;
  if (x !== y) return x < y ? -1 : 1;
  return 0;
}

/** Compares two single names (no path separators) naturally. */
export function natCompareName(a, b) {
  const ta = tokens(a);
  const tb = tokens(b);
  const n = Math.min(ta.length, tb.length);
  for (let i = 0; i < n; i++) {
    const x = ta[i];
    const y = tb[i];
    let c;
    if (x.n !== undefined && y.n !== undefined) c = cmpDigits(x.n, y.n);
    else if (x.n !== undefined) c = -1; // numbers before text
    else if (y.n !== undefined) c = 1;
    else c = collator.compare(x.t, y.t);
    if (c) return c;
  }
  if (ta.length !== tb.length) return ta.length - tb.length;
  // Same value: deterministic tie-breaks (fewer leading zeros first, then raw code points).
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compares two "a/b/c" paths segment by segment. */
export function natComparePath(a, b) {
  const pa = a.split('/');
  const pb = b.split('/');
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const c = natCompareName(pa[i], pb[i]);
    if (c) return c;
  }
  return pa.length - pb.length;
}

const CH_PATTERNS = [
  /(?<!\p{L})(?:chapter|chap|cap[ií]tulo|cap|ch|episode|episodio|ep|chapitre|kapitel)\s*\.?\s*[-_#:]?\s*(\d+(?:[.,]\d+)?)/iu,
  /(?<![\p{L}\d])c(\d+(?:\.\d+)?)/iu,
  /#\s*(\d+(?:\.\d+)?)/u,
];
const VOL_PATTERN = /(?<!\p{L})(?:volume|volumen|vol|tomo|v)\s*\.?\s*(\d+)/iu;

/**
 * Extracts chapter (and volume) numbers from a chapter name, e.g.
 * "Grupo_Vol.2 Ch.10.5 - Título" -> { vol: 2, ch: 10.5 }. ch is null when not found.
 */
export function parseChapterNumber(name) {
  const s = name.normalize('NFC');
  let ch = null;
  for (const re of CH_PATTERNS) {
    const m = s.match(re);
    if (m) { ch = parseFloat(m[1].replace(',', '.')); break; }
  }
  if (ch === null) {
    // Names that are just a number, possibly after a "Scanlator_" prefix.
    const tail = s.includes('_') ? s.slice(s.lastIndexOf('_') + 1) : s;
    const m = tail.trim().match(/^(\d+(?:[.,]\d+)?)$/);
    if (m) ch = parseFloat(m[1].replace(',', '.'));
  }
  const v = s.match(VOL_PATTERN);
  const vol = v ? parseInt(v[1], 10) : null;
  return { vol, ch: Number.isFinite(ch) ? ch : null };
}

/**
 * Sorts chapter-like items. mode 'auto' uses detected chapter numbers (falling back to
 * natural path order for items without a number, which go last); mode 'name' is purely natural.
 * getPath(item) returns the path used for natural order.
 */
export function sortChapters(items, mode, getPath) {
  const decorated = items.map((it, i) => {
    const path = getPath(it);
    const label = path.split('/').pop().replace(/\.(cbz|zip|cbr|rar)$/i, '');
    return { it, i, path, ...parseChapterNumber(label) };
  });
  const byPath = (a, b) => natComparePath(a.path, b.path) || a.i - b.i;
  if (mode !== 'auto') return decorated.sort(byPath).map((d) => d.it);

  const numbered = decorated.filter((d) => d.ch !== null);
  const seen = new Set();
  let repeated = false;
  for (const d of numbered) { if (seen.has(d.ch)) repeated = true; seen.add(d.ch); }
  const useVol = repeated && numbered.length > 0 && numbered.every((d) => d.vol !== null);

  return decorated
    .sort((a, b) => {
      const an = a.ch !== null, bn = b.ch !== null;
      if (an !== bn) return an ? -1 : 1;
      if (an) {
        if (useVol && a.vol !== b.vol) return a.vol - b.vol;
        if (a.ch !== b.ch) return a.ch - b.ch;
      }
      return byPath(a, b);
    })
    .map((d) => d.it);
}
