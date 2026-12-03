// Builds CBZ files from analyzed chapters, splits them into parts and joins parts back.
// Page entries are named by their global position ("000001.jpg"), so a single CBZ and the
// parts of the same series contain exactly the same entries with exactly the same bytes.
import { ZipWriter } from './zip-write.js';
import { ZipReader } from './zip-read.js';
import { crc32 } from './crc32.js';
import {
  UserError, throwIfAborted, crcOfBlob, sniffImage, extMatchesKind, COVER_EXTS, extOf, randomId,
} from './util.js';

export const MANIFEST_NAME = 'mangamerger-part.json';
export const MANIFEST_FORMAT = 'manga-merger-part';
const PAD = 6;
const ENTRY_OVERHEAD = 30 + 46 + 2 * 12; // headers + names, per entry

export function pageEntryName(n, ext) {
  return String(n).padStart(PAD, '0') + '.' + ext.toLowerCase();
}

/** Expected output size of a set of chapters (+ optional cover). */
export function estimateBytes(chapters, coverSize = 0) {
  let bytes = coverSize ? coverSize + ENTRY_OVERHEAD : 0;
  for (const c of chapters) bytes += c.pageBytes + c.pages.length * ENTRY_OVERHEAD;
  return bytes + 22;
}

/**
 * Groups consecutive whole chapters into parts of about maxBytes each.
 * A chapter larger than maxBytes gets a part of its own (chapters are never split).
 */
export function planParts(chapters, maxBytes, coverSize = 0) {
  const parts = [];
  let cur = null;
  let page = 1;
  chapters.forEach((ch, i) => {
    const bytes = ch.pageBytes + ch.pages.length * ENTRY_OVERHEAD;
    if (!cur || (cur.bytes + bytes > maxBytes && cur.chapters.length > 0)) {
      cur = { index: parts.length + 1, chapters: [], bytes: parts.length === 0 && coverSize ? coverSize : 0, firstPage: page, lastPage: page - 1, firstChapter: i };
      parts.push(cur);
    }
    cur.chapters.push(ch);
    cur.bytes += bytes;
    page += ch.pages.length;
    cur.lastPage = page - 1;
  });
  return parts;
}

function checkImage(head, ext, where) {
  const kind = sniffImage(head);
  if (!kind) throw new UserError(`${where} no es una imagen válida (contenido dañado o desconocido).`);
  return extMatchesKind(ext, kind);
}

/** Validates a cover file: allowed extension and real image content. Returns its extension. */
export async function validateCover(file) {
  const ext = extOf(file.name);
  if (!COVER_EXTS.has(ext)) throw new UserError('La portada debe ser JPG, JPEG, PNG o WebP.');
  if (file.size === 0) throw new UserError('La portada está vacía.');
  if (file.size > 64 * 1024 * 1024) throw new UserError('La portada ocupa más de 64 MB.');
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const kind = sniffImage(head);
  if (!kind || !['jpeg', 'png', 'webp'].includes(kind)) throw new UserError('El archivo de portada no es una imagen JPG, PNG o WebP válida.');
  return ext;
}

/** After writing, re-read the central directory and compare it with what we meant to write. */
async function verifyOutput(blob, expected, label) {
  const zr = await ZipReader.open(blob, label);
  if (zr.warnings.length) throw new UserError(`Verificación fallida: ${zr.warnings[0]}`);
  if (zr.entries.length !== expected.length) {
    throw new UserError(`Verificación fallida: se esperaban ${expected.length} entradas y hay ${zr.entries.length}.`);
  }
  zr.entries.forEach((e, i) => {
    const x = expected[i];
    if (e.name !== x.name || e.usize !== x.size || e.crc !== x.crc || e.method !== 0) {
      throw new UserError(`Verificación fallida en la entrada ${i + 1} («${e.name}»).`);
    }
  });
}

/**
 * Writes one CBZ.
 * opts: { chapters, firstPage, cover: {file, ext} | null, sink, signal, onProgress(done,total,text),
 *         manifest: object | null (adds the part manifest), forceZip64, label }
 * Returns { blob (or null when streamed to a file), entries, pages, warnings }
 */
export async function writeCbz(opts) {
  const { chapters, cover, sink, signal, onProgress, manifest, label } = opts;
  let pageNo = opts.firstPage || 1;
  const total = (cover ? cover.file.size : 0) + chapters.reduce((s, c) => s + c.pageBytes, 0);
  let done = 0;
  const tick = (n) => { done += n; };
  const writer = new ZipWriter(sink, { forceZip64: opts.forceZip64 });
  const expected = [];
  const warnings = [];
  const chapterRanges = [];
  let session = null;
  try {
    if (cover) {
      onProgress && onProgress(done, total, 'Portada');
      const r = await crcOfBlob(cover.file, signal, tick);
      checkImage(r.head, cover.ext, 'La portada');
      const name = pageEntryName(0, cover.ext);
      await writer.add(name, cover.file, r.crc, r.size);
      expected.push({ name, size: r.size, crc: r.crc });
    }
    for (const ch of chapters) {
      throwIfAborted(signal);
      onProgress && onProgress(done, total, ch.label);
      session = await ch.openSession(signal);
      const first = pageNo;
      for (const page of ch.pages) {
        throwIfAborted(signal);
        const r = await session.read(page, signal, tick);
        if (r.size !== page.size) throw new UserError(`«${page.name}» (${ch.label}) tiene un tamaño distinto del esperado.`);
        if (r.size === 0) throw new UserError(`«${page.name}» (${ch.label}) está vacía.`);
        if (!checkImage(r.head, page.ext, `«${page.name}» (${ch.label})`)) {
          warnings.push(`«${page.name}» (${ch.label}): la extensión no coincide con el contenido; se conservó tal cual.`);
        }
        const name = pageEntryName(pageNo, page.ext);
        await writer.add(name, r.blob, r.crc, r.size);
        expected.push({ name, size: r.size, crc: r.crc });
        pageNo++;
        onProgress && onProgress(done, total, ch.label);
      }
      session.close();
      session = null;
      chapterRanges.push({ name: ch.label, firstPage: first, lastPage: pageNo - 1 });
    }
    if (manifest) {
      const m = { ...manifest, chapters: chapterRanges, entries: expected };
      const bytes = new TextEncoder().encode(JSON.stringify(m, null, 1));
      await writer.add(MANIFEST_NAME, bytes, crc32(bytes), bytes.length);
    }
    throwIfAborted(signal);
    const blob = await writer.finish();
    const check = manifest ? [...expected, { name: MANIFEST_NAME, size: writer.entries.at(-1).size, crc: writer.entries.at(-1).crc }] : expected;
    if (blob) await verifyOutput(blob, check, label || 'salida');
    onProgress && onProgress(total, total, 'Terminado');
    return { blob, entries: expected, verifyList: check, pages: pageNo - (opts.firstPage || 1), warnings };
  } catch (err) {
    if (session) try { session.close(); } catch { /* ignore */ }
    await writer.abort();
    throw err;
  }
}

/** Builds the manifest shared by every part of a series. */
export function partManifestBase({ seriesId, title, part, parts, hasCover, totalPages }) {
  return {
    format: MANIFEST_FORMAT,
    version: 1,
    app: 'Manga Merger',
    seriesId,
    title,
    partIndex: part.index,
    partCount: parts.length,
    hasCover,
    totalPages,
    firstPage: part.firstPage,
    lastPage: part.lastPage,
    parts: parts.map((p) => ({ index: p.index, firstPage: p.firstPage, lastPage: p.lastPage })),
  };
}

export function newSeriesId() {
  return randomId();
}

// ---------------------------------------------------------------- Join parts

function fail(msg) { return new UserError(msg); }

/**
 * Reads and validates a set of part files. Returns { title, parts: [{file, zr, manifest}], totalPages }
 * or throws a UserError listing what is wrong.
 */
export async function analyzeParts(files) {
  const problems = [];
  const parts = [];
  for (const file of files) {
    try {
      const zr = await ZipReader.open(file, file.name);
      const me = zr.entries.find((e) => e.name === MANIFEST_NAME);
      if (!me) { problems.push(`«${file.name}» no es una parte creada por Manga Merger (no tiene manifiesto).`); continue; }
      let m;
      try { m = JSON.parse(await zr.readText(me)); } catch { problems.push(`«${file.name}»: el manifiesto está dañado.`); continue; }
      if (m.format !== MANIFEST_FORMAT || m.version !== 1) { problems.push(`«${file.name}»: versión de manifiesto desconocida.`); continue; }
      parts.push({ file, zr, manifest: m });
    } catch (err) {
      problems.push(err instanceof UserError ? err.message : `«${file.name}»: ${err.message || err}`);
    }
  }
  if (problems.length) throw fail(problems.join('\n'));
  if (!parts.length) throw fail('No se seleccionó ninguna parte.');

  const series = new Set(parts.map((p) => p.manifest.seriesId));
  if (series.size > 1) {
    const titles = [...new Set(parts.map((p) => `«${p.manifest.title}»`))].join(', ');
    throw fail(`Las partes pertenecen a ${series.size} series distintas (${titles}). Selecciona solo las partes de un manga.`);
  }
  const ref = parts[0].manifest;
  const N = ref.partCount;
  if (!Number.isInteger(N) || N < 1 || N > 100000) throw fail('El manifiesto indica un número de partes inválido.');
  const refTable = JSON.stringify(ref.parts);
  const byIndex = new Map();
  for (const p of parts) {
    const m = p.manifest;
    if (m.partCount !== N || JSON.stringify(m.parts) !== refTable || m.title !== ref.title ||
        m.totalPages !== ref.totalPages || m.hasCover !== ref.hasCover) {
      problems.push(`«${p.file.name}»: su manifiesto no coincide con el resto de partes.`);
      continue;
    }
    if (byIndex.has(m.partIndex)) {
      problems.push(`Parte ${m.partIndex} duplicada: «${byIndex.get(m.partIndex).file.name}» y «${p.file.name}».`);
      continue;
    }
    byIndex.set(m.partIndex, p);
  }
  const missing = [];
  for (let i = 1; i <= N; i++) if (!byIndex.has(i)) missing.push(i);
  if (missing.length) problems.push(`Faltan ${missing.length} de ${N} partes: ${missing.slice(0, 30).join(', ')}${missing.length > 30 ? '…' : ''}.`);
  if (problems.length) throw fail(problems.join('\n'));

  // Page ranges must be contiguous: 1..totalPages, and each part's entries must match its manifest.
  let next = 1;
  const ordered = [];
  for (let i = 1; i <= N; i++) {
    const p = byIndex.get(i);
    const m = p.manifest;
    const row = ref.parts[i - 1];
    if (!row || row.index !== i || row.firstPage !== m.firstPage || row.lastPage !== m.lastPage || m.firstPage !== next) {
      problems.push(`Parte ${i}: rango de páginas incoherente.`);
    }
    next = m.lastPage + 1;
    const images = p.zr.entries.filter((e) => e.name !== MANIFEST_NAME);
    const ents = m.entries || [];
    if (images.length !== ents.length) {
      problems.push(`Parte ${i} («${p.file.name}»): tiene ${images.length} imágenes y el manifiesto indica ${ents.length}.`);
    } else {
      let expectPage = m.firstPage;
      images.forEach((e, k) => {
        const x = ents[k];
        if (e.name !== x.name || e.usize !== x.size || e.crc !== (x.crc >>> 0) || e.method !== 0) {
          problems.push(`Parte ${i}: la entrada «${e.name}» no coincide con el manifiesto.`);
          return;
        }
        const num = parseInt(e.name, 10);
        const isCover = num === 0;
        if (isCover) {
          if (!(i === 1 && k === 0 && ref.hasCover)) problems.push(`Parte ${i}: portada inesperada «${e.name}».`);
          return;
        }
        if (num !== expectPage) problems.push(`Parte ${i}: se esperaba la página ${expectPage} y aparece «${e.name}».`);
        expectPage++;
      });
      if (expectPage !== m.lastPage + 1) problems.push(`Parte ${i}: el número de páginas no coincide con su rango.`);
      if (i === 1 && ref.hasCover && !(images[0] && parseInt(images[0].name, 10) === 0)) problems.push('Parte 1: falta la portada.');
    }
    ordered.push(p);
  }
  if (next - 1 !== ref.totalPages) problems.push(`El total de páginas (${next - 1}) no coincide con el manifiesto (${ref.totalPages}).`);
  if (problems.length) throw fail(problems.slice(0, 40).join('\n'));
  const bytes = ordered.reduce((s, p) => s + p.zr.entries.filter((e) => e.name !== MANIFEST_NAME).reduce((a, e) => a + e.usize, 0), 0);
  return { title: ref.title, seriesId: ref.seriesId, parts: ordered, totalPages: ref.totalPages, hasCover: ref.hasCover, bytes };
}

/** Joins validated parts into one CBZ. Original bytes are copied; every CRC is re-checked. */
export async function joinParts(info, { sink, signal, onProgress, forceZip64, label }) {
  const writer = new ZipWriter(sink, { forceZip64 });
  const expected = [];
  const total = info.bytes;
  let done = 0;
  const tick = (n) => { done += n; };
  try {
    for (const p of info.parts) {
      for (const e of p.zr.entries) {
        if (e.name === MANIFEST_NAME) continue;
        throwIfAborted(signal);
        onProgress && onProgress(done, total, `Parte ${p.manifest.partIndex} de ${info.parts.length}`);
        const r = await p.zr.read(e, signal, tick);
        if (!sniffImage(r.head)) throw new UserError(`Parte ${p.manifest.partIndex}: «${e.name}» no es una imagen válida.`);
        await writer.add(e.name, r.blob, r.crc, r.size);
        expected.push({ name: e.name, size: r.size, crc: r.crc });
      }
    }
    throwIfAborted(signal);
    const blob = await writer.finish();
    if (blob) await verifyOutput(blob, expected, label || 'salida');
    onProgress && onProgress(total, total, 'Terminado');
    return { blob, entries: expected, verifyList: expected };
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

/** Used after streaming to a real file: re-open it and verify the structure. */
export async function verifyWrittenFile(file, expected) {
  await verifyOutput(file, expected, file.name);
}
