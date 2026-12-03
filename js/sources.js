// Turns what the user selected (a folder, loose files or a ZIP of a whole folder) into a list
// of chapters, each with its pages in natural order. Nothing is copied: pages keep references
// to the original File objects or archive entries until the moment they are written.
import {
  UserError, IMAGE_EXTS, ARCHIVE_EXTS, extOf, baseName, stripExt, isJunkPath, crcOfBlob, throwIfAborted,
} from './util.js';
import { natComparePath } from './natsort.js';
import { ZipReader } from './zip-read.js';
import { listRar, extractRar } from './rar.js';

const COVER_NAME = /^(cover|folder|poster|portada|thumb|thumbnail)\.[a-z]+$/i;
let nextId = 1;

/** Input item: { path: 'a/b/c.cbz', size, getBlob: async () => Blob } */
export function inputsFromFileList(fileList) {
  const items = [];
  for (const f of fileList) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/').normalize('NFC');
    items.push({ path: rel, size: f.size, getBlob: async () => f, file: f });
  }
  return items;
}

async function sniffKind(blob) {
  const b = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5 || b[2] === 7)) return 'zip';
  if (b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21 && b[4] === 0x1a && b[5] === 0x07) return 'rar';
  if (b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf) return '7z';
  return 'unknown';
}

function dirOf(path) {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(0, i) : '';
}

function newChapter(path, kind, size) {
  const label = kind === 'folder' ? baseName(path) : stripExt(baseName(path));
  return {
    id: nextId++, path, label, kind, size,
    pages: [], pageBytes: 0, ignored: [], warnings: [], error: null,
    include: true, note: '', openSession: null,
  };
}

function finishPages(ch) {
  ch.pages.sort((a, b) => natComparePath(a.name, b.name));
  ch.pageBytes = ch.pages.reduce((s, p) => s + p.size, 0);
  if (!ch.error && ch.pages.length === 0) ch.error = 'No contiene imágenes.';
  if (ch.error) ch.include = false;
}

/** Splits a list of names into pages / ignored names. */
function classify(names) {
  const pages = [];
  const ignored = [];
  const archives = [];
  for (const n of names) {
    if (isJunkPath(n.name)) continue;
    const ext = extOf(n.name);
    if (IMAGE_EXTS.has(ext)) pages.push(n);
    else if (ARCHIVE_EXTS.has(ext)) archives.push(n);
    else ignored.push(n.name);
  }
  return { pages, ignored, archives };
}

async function analyzeZipChapter(ch, blob, signal) {
  const zr = await ZipReader.open(blob, baseName(ch.path));
  ch.warnings.push(...zr.warnings);
  const { pages, ignored, archives } = classify(zr.entries);
  ch.ignored = ignored;
  if (archives.length) ch.warnings.push(`${archives.length} archivo(s) comprimido(s) dentro del capítulo ignorado(s).`);
  for (const e of pages) {
    zr.checkEntry(e); // encryption / unsupported method / absurd size -> whole chapter rejected
    ch.pages.push({ name: e.name, ext: extOf(e.name), size: e.usize, entry: e });
  }
  ch.openSession = async () => ({
    read: (page, sig, onBytes) => zr.read(page.entry, sig, onBytes),
    close() {},
  });
  throwIfAborted(signal);
  return zr;
}

async function analyzeRarChapter(ch, blob, signal) {
  const { entries, warnings } = await listRar(blob, baseName(ch.path), signal);
  ch.warnings.push(...warnings);
  const { pages, ignored } = classify(entries);
  ch.ignored = ignored;
  for (const e of pages) ch.pages.push({ name: e.name, ext: extOf(e.name), size: e.size });
  ch.openSession = async (sig) => {
    const map = await extractRar(blob, baseName(ch.path), sig);
    return {
      async read(page, s, onBytes) {
        const f = map.get(page.name);
        if (!f) throw new UserError(`Falta la página «${page.name}» al extraer «${baseName(ch.path)}».`);
        if (f.size !== page.size) throw new UserError(`La página «${page.name}» de «${baseName(ch.path)}» cambió de tamaño al extraerla (archivo dañado).`);
        const r = await crcOfBlob(f, s, onBytes);
        return { blob: f, crc: r.crc, size: r.size, head: r.head };
      },
      close() { map.clear(); },
    };
  };
}

async function analyzeArchive(ch, item, signal) {
  const blob = await item.getBlob();
  const kind = await sniffKind(blob);
  if (kind === 'zip') { ch.kind = 'zip'; return analyzeZipChapter(ch, blob, signal); }
  if (kind === 'rar') { ch.kind = 'rar'; return analyzeRarChapter(ch, blob, signal); }
  if (kind === '7z') throw new UserError('Es un archivo 7-Zip (CB7); no está soportado.');
  throw new UserError('No es un archivo ZIP/CBZ ni RAR/CBR reconocible (¿dañado o incompleto?).');
}

function folderChapter(path, images, rootLabel) {
  const ch = newChapter(path, 'folder', 0);
  if (!path) ch.label = rootLabel || 'Imágenes sueltas';
  for (const it of images) {
    ch.pages.push({ name: it.path, ext: extOf(it.path), size: it.size, item: it });
  }
  ch.size = ch.pages.reduce((s, p) => s + p.size, 0);
  ch.openSession = async () => ({
    async read(page, sig, onBytes) {
      const blob = await page.item.getBlob(sig);
      const r = await crcOfBlob(blob, sig, onBytes);
      if (r.size !== page.size) throw new UserError(`La imagen «${page.name}» cambió mientras se procesaba.`);
      return { blob, crc: r.crc, size: r.size, head: r.head };
    },
    close() {},
  });
  return ch;
}

/** Turns the entries of a ZIP that contains a whole folder into input items. */
function inputsFromContainer(zr, prefix) {
  return zr.entries.map((e) => ({
    path: prefix ? `${prefix}/${e.name}` : e.name,
    size: e.usize,
    entry: e,
    getBlob: async (sig) => (await zr.read(e, sig)).blob,
  }));
}

/**
 * Main entry point. items: input items. Returns
 * { chapters, ignored: [...], notes: [...], coverCandidates: [...], rootLabel }
 * onStep(done, total, label) reports progress.
 */
export async function discover(items, { rootLabel = '', signal, onStep, allowContainer = true } = {}) {
  const result = { chapters: [], ignored: [], notes: [], coverCandidates: [], rootLabel };
  const archives = [];
  const imagesByDir = new Map();
  for (const it of items) {
    if (isJunkPath(it.path)) continue;
    const ext = extOf(it.path);
    if (ARCHIVE_EXTS.has(ext)) archives.push(it);
    else if (IMAGE_EXTS.has(ext)) {
      const d = dirOf(it.path);
      if (!imagesByDir.has(d)) imagesByDir.set(d, []);
      imagesByDir.get(d).push(it);
    } else if (/\.tmp$|_tmp$/i.test(it.path)) {
      result.notes.push(`Descarga incompleta ignorada: «${it.path}»`);
    } else {
      result.ignored.push(it.path);
    }
  }

  // Directories that contain chapters (archives or image sub-folders).
  const parentsOfChapters = new Set();
  for (const a of archives) parentsOfChapters.add(dirOf(a.path));
  for (const d of imagesByDir.keys()) if (d) parentsOfChapters.add(dirOf(d));

  const chapters = [];
  for (const [dir, imgs] of imagesByDir) {
    // A lone "cover.jpg" next to chapters is a cover, not a chapter.
    if (parentsOfChapters.has(dir) && imgs.length <= 3 && imgs.every((i) => COVER_NAME.test(baseName(i.path)))) {
      result.coverCandidates.push(...imgs);
      result.notes.push(`Imagen de portada encontrada (no se usa como capítulo): «${imgs.map((i) => i.path).join('», «')}»`);
      continue;
    }
    const ch = folderChapter(dir, imgs, rootLabel);
    if (/_tmp$/i.test(dir)) { ch.include = false; ch.note = 'Descarga incompleta de Mihon (_tmp): excluido.'; }
    finishPages(ch);
    chapters.push(ch);
  }

  let done = 0;
  const total = archives.length;
  for (const a of archives) {
    throwIfAborted(signal);
    onStep && onStep(done, total, a.path);
    const ch = newChapter(a.path, 'zip', a.size);
    try {
      const zr = await analyzeArchive(ch, a, signal);
      // A ZIP holding several chapters (sub-folders or inner archives) is a container: expand it.
      const dirs = new Set(ch.pages.map((p) => dirOf(p.name)));
      const inner = zr ? classify(zr.entries).archives : [];
      if (allowContainer && zr && (inner.length > 0 || dirs.size > 1)) {
        const sub = await discover(inputsFromContainer(zr, stripExt(a.path)), {
          rootLabel: stripExt(baseName(a.path)), signal, allowContainer: false,
        });
        chapters.push(...sub.chapters);
        result.ignored.push(...sub.ignored);
        result.notes.push(`«${a.path}» contiene una carpeta completa: se importaron ${sub.chapters.length} capítulo(s).`, ...sub.notes);
        result.coverCandidates.push(...sub.coverCandidates);
        done++;
        continue;
      }
    } catch (err) {
      if (err.name === 'CancelledError') throw err;
      ch.error = err instanceof UserError ? err.message : `Error inesperado: ${err.message || err}`;
    }
    finishPages(ch);
    chapters.push(ch);
    done++;
  }
  onStep && onStep(total, total, '');

  // Exact duplicates: same chapter name in the same folder (e.g. "Ch 1.cbz" and folder "Ch 1").
  const byKey = new Map();
  for (const ch of chapters.sort((a, b) => natComparePath(a.path, b.path))) {
    const key = `${dirOf(ch.path)}/${ch.label}`.normalize('NFC').toLowerCase();
    if (byKey.has(key) && ch.include) {
      const first = byKey.get(key);
      if (first.include) {
        ch.include = false;
        ch.note = `Duplicado de «${baseName(first.path)}»: excluido (puedes incluirlo manualmente).`;
      }
    } else if (!byKey.has(key)) byKey.set(key, ch);
  }
  result.chapters = chapters;
  return result;
}

/** Suggests a title: the deepest folder that contains every chapter. */
export function suggestTitle(chapters, rootLabel) {
  const paths = chapters.filter((c) => !c.error).map((c) => c.path.split('/').slice(0, -1));
  if (!paths.length) return rootLabel || '';
  let common = paths[0];
  for (const p of paths) {
    let i = 0;
    while (i < common.length && i < p.length && common[i] === p[i]) i++;
    common = common.slice(0, i);
  }
  return common.length ? common[common.length - 1] : (rootLabel || '');
}

/** Opens a ZIP chosen as "ZIP de la carpeta completa" and returns input items. */
export async function inputsFromContainerFile(file) {
  const zr = await ZipReader.open(file, file.name);
  const items = inputsFromContainer(zr, stripExt(file.name));
  return { items, warnings: zr.warnings };
}
