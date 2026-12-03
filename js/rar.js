// CBR/RAR support through libarchive.js (libarchive compiled to WebAssembly, runs in a Web Worker,
// entirely in the browser). One worker per archive; it is terminated afterwards to free memory.
// Limitations (documented in the README): password-protected and multi-volume RAR are rejected;
// the whole chapter archive is loaded into the worker's memory while it is read.
import { Archive } from '../vendor/libarchive/libarchive.js';
import { UserError, throwIfAborted } from './util.js';
import { normalizeEntryName } from './zip-read.js';

const WORKER_URL = new URL('../vendor/libarchive/worker-bundle.js', import.meta.url);
const MAX_RAR_SIZE = 1024 * 1024 * 1024; // a single chapter archive bigger than 1 GB is refused
const TIMEOUT_MS = 120000;

let busy = Promise.resolve(); // libarchive.js keeps options globally: run one archive at a time

function withTimeout(promise, label, onTimeout) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => { onTimeout(); rej(new UserError(`«${label}»: el lector RAR no respondió (archivo dañado o demasiado grande).`)); }, TIMEOUT_MS);
    }),
  ]);
}

async function withArchive(file, label, signal, fn) {
  const run = async () => {
    throwIfAborted(signal);
    if (file.size > MAX_RAR_SIZE) throw new UserError(`«${label}» ocupa más de 1 GB; es demasiado grande para leerlo como un solo capítulo RAR.`);
    let worker = null;
    Archive.init({
      getWorker: () => {
        worker = new Worker(WORKER_URL, { type: 'module' });
        return worker;
      },
    });
    const kill = () => { try { worker && worker.terminate(); } catch { /* ignore */ } };
    const onAbort = () => kill();
    signal && signal.addEventListener('abort', onAbort);
    try {
      const archive = await withTimeout(Archive.open(file), label, kill);
      try {
        const enc = await withTimeout(archive.hasEncryptedData(), label, kill);
        if (enc === true) throw new UserError(`«${label}» está protegido con contraseña; no está soportado.`, 'encrypted');
        return await fn(archive, kill);
      } finally {
        await archive.close();
      }
    } catch (err) {
      throwIfAborted(signal);
      if (err instanceof UserError) throw err;
      throw new UserError(`No se pudo leer «${label}» como RAR: ${err && err.message ? err.message : err}`);
    } finally {
      signal && signal.removeEventListener('abort', onAbort);
      kill();
    }
  };
  const p = busy.then(run, run);
  busy = p.catch(() => {});
  return p;
}

function flatten(arr) {
  const out = [];
  const warnings = [];
  for (const { file, path } of arr) {
    const raw = (path || '') + file.name;
    const { path: p, unsafe } = normalizeEntryName(raw);
    if (unsafe) { warnings.push(`Entrada con ruta peligrosa ignorada: «${raw}»`); continue; }
    out.push({ name: p, file });
  }
  return { entries: out, warnings };
}

// ---- Structural check of the RAR block chain (no decompression).
// libarchive stops silently at a damaged block, which would drop pages without an error.
// Walking the headers ourselves tells us whether the archive is complete, how many files it
// really contains, and whether it is encrypted or split into volumes.

function readVint(b, p) {
  let v = 0, mul = 1;
  for (let i = 0; i < 10; i++) {
    if (p + i >= b.length) return null;
    const x = b[p + i];
    v += (x & 0x7f) * mul;
    mul *= 128;
    if (!(x & 0x80)) return { v, len: i + 1 };
  }
  return null;
}

const MAX_BLOCKS = 100000;

export async function rarStructure(blob) {
  const size = blob.size;
  const read = async (s, n) => new Uint8Array(await blob.slice(s, Math.min(size, s + n)).arrayBuffer());
  const sig = await read(0, 8);
  const res = { version: 0, files: 0, complete: false, encryptedHeaders: false, encryptedFiles: false, multiVolume: false };
  if (sig[6] === 0x01 && sig[7] === 0x00) {
    res.version = 5;
    let pos = 8;
    for (let n = 0; n < MAX_BLOCKS; n++) {
      if (pos === size) { res.complete = true; break; }
      const h = await read(pos, 64);
      const hs = readVint(h, 4);
      if (!hs) break;
      const body = pos + 4 + hs.len;
      const hb = await read(body, Math.min(hs.v, 65536));
      if (body + hs.v > size || hb.length < 2) break;
      let q = 0;
      const type = readVint(hb, q); if (!type) break; q += type.len;
      const flags = readVint(hb, q); if (!flags) break; q += flags.len;
      let extra = 0;
      if (flags.v & 1) { const e = readVint(hb, q); if (!e) break; extra = e.v; q += e.len; }
      let data = 0;
      if (flags.v & 2) { const d = readVint(hb, q); if (!d) break; data = d.v; q += d.len; }
      if (type.v === 1) {
        const af = readVint(hb, q);
        if (af && af.v & 1) res.multiVolume = true;
      } else if (type.v === 2) {
        const ff = readVint(hb, q);
        if (ff && !(ff.v & 1)) res.files++;
        if (flags.v & 0x18) res.multiVolume = true; // data continues from/to another volume
        // Extra area records: type 1 = file encryption
        for (let x = hs.v - extra; extra && x < hs.v && x < hb.length;) {
          const rs = readVint(hb, x); if (!rs) break;
          const rt = readVint(hb, x + rs.len); if (!rt) break;
          if (rt.v === 1) res.encryptedFiles = true;
          x += rs.len + rs.v;
        }
      } else if (type.v === 4) {
        res.encryptedHeaders = true; return res;
      } else if (type.v === 5) {
        res.complete = true; break;
      }
      pos = body + hs.v + data;
      if (pos > size) break;
    }
    return res;
  }
  if (sig[6] === 0x00) {
    res.version = 4;
    let pos = 7;
    for (let n = 0; n < MAX_BLOCKS; n++) {
      if (pos === size) { res.complete = true; break; }
      const h = await read(pos, 40);
      if (h.length < 7) break;
      const dv = new DataView(h.buffer);
      const type = h[2];
      const flags = dv.getUint16(3, true);
      const hsize = dv.getUint16(5, true);
      if (hsize < 7) break;
      let add = 0;
      if ((flags & 0x8000) || type === 0x74 || type === 0x7a) {
        if (h.length < 11) break;
        add = dv.getUint32(7, true);
        if (type === 0x74 && (flags & 0x100) && h.length >= 36) add += dv.getUint32(32, true) * 0x100000000;
      }
      if (type === 0x73) {
        if (flags & 0x0001) res.multiVolume = true;
        if (flags & 0x0080) { res.encryptedHeaders = true; return res; }
      } else if (type === 0x74) {
        if ((flags & 0xe0) !== 0xe0) res.files++;
        if (flags & 0x03) res.multiVolume = true;
        if (flags & 0x04) res.encryptedFiles = true;
      } else if (type === 0x7b) {
        res.complete = true; break;
      }
      pos += hsize + add;
      if (pos > size) break;
    }
    return res;
  }
  return res;
}

/** Lists the files of a RAR archive: { entries: [{name, size}], warnings }. */
export async function listRar(file, label, signal) {
  const st = await rarStructure(file);
  if (st.encryptedHeaders || st.encryptedFiles) throw new UserError(`«${label}» está protegido con contraseña; no está soportado.`, 'encrypted');
  if (st.multiVolume) throw new UserError(`«${label}» es un RAR dividido en varios volúmenes; no está soportado.`);
  if (!st.version) throw new UserError(`«${label}» no es un RAR reconocible.`);
  if (!st.complete) throw new UserError(`«${label}» está incompleto o dañado (el RAR termina antes de tiempo).`);
  return withArchive(file, label, signal, async (archive, kill) => {
    const arr = await withTimeout(archive.getFilesArray(), label, kill);
    const { entries, warnings } = flatten(arr);
    if (arr.length !== st.files) {
      throw new UserError(`«${label}»: solo se pudieron leer ${arr.length} de ${st.files} archivos del RAR (dañado o con un formato no soportado).`);
    }
    return { entries: entries.map((e) => ({ name: e.name, size: e.file.size })), warnings };
  });
}

/** Extracts all files of a RAR archive into memory: Map(name -> File). */
export async function extractRar(file, label, signal) {
  return withArchive(file, label, signal, async (archive, kill) => {
    await withTimeout(archive.extractFiles(), label, kill);
    const arr = await archive.getFilesArray();
    const { entries } = flatten(arr);
    if (arr.some((e) => !(e.file instanceof File))) throw new UserError(`«${label}»: no se pudieron extraer todas las páginas.`);
    const map = new Map();
    for (const e of entries) map.set(e.name, e.file);
    return map;
  });
}
