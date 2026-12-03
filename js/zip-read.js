// Minimal, defensive ZIP reader that works on any Blob/File without loading it whole.
// Supports stored (0) and deflate (8) entries, ZIP64, UTF-8 names. Rejects encryption.
import { crc32Update } from './crc32.js';
import { UserError, throwIfAborted, crcOfBlob } from './util.js';

export const LIMITS = {
  maxEntries: 200000,
  maxCentralDir: 64 * 1024 * 1024,
  maxEntrySize: 256 * 1024 * 1024, // a single page larger than this is not a manga page
};

const utf8 = new TextDecoder('utf-8', { fatal: true });
const latin = new TextDecoder('windows-1252');

async function readBytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

function u64(dv, o) {
  const lo = dv.getUint32(o, true);
  const hi = dv.getUint32(o + 4, true);
  const v = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(v)) throw new UserError('El ZIP declara tamaños imposibles.');
  return v;
}

function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return utf8.decode(bytes);
  try { return utf8.decode(bytes); } catch { return latin.decode(bytes); }
}

/** Normalizes an entry name; returns { path, unsafe }. */
export function normalizeEntryName(raw) {
  let p = raw.replace(/\\/g, '/');
  const unsafe = /^([a-zA-Z]:|\/)/.test(p) || p.split('/').some((s) => s === '..') || /[\u0000]/.test(p);
  p = p.replace(/^[a-zA-Z]:/, '').replace(/^\/+/, '');
  p = p.split('/').filter((s) => s && s !== '.' && s !== '..').join('/');
  return { path: p.normalize('NFC'), unsafe };
}

export class ZipReader {
  constructor(blob, label) {
    this.blob = blob;
    this.label = label || 'archivo';
    this.entries = [];
    this.warnings = [];
    this.cdOffset = 0;
  }

  static async open(blob, label) {
    const z = new ZipReader(blob, label);
    await z._readDirectory();
    return z;
  }

  _bad(msg) {
    return new UserError(`«${this.label}» no es un ZIP/CBZ válido o está dañado: ${msg}`);
  }

  async _readDirectory() {
    const size = this.blob.size;
    if (size < 22) throw this._bad('demasiado pequeño');
    const tailLen = Math.min(size, 65535 + 22 + 20);
    const tailStart = size - tailLen;
    const tail = await readBytes(this.blob, tailStart, size);
    const tv = new DataView(tail.buffer);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tv.getUint32(i, true) === 0x06054b50 && i + 22 + tv.getUint16(i + 20, true) === tail.length) { eocd = i; break; }
    }
    if (eocd < 0) {
      // Maybe it is really a RAR renamed as .cbz
      const head = await readBytes(this.blob, 0, 8);
      if (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) {
        throw new UserError(`«${this.label}» es en realidad un archivo RAR con extensión de ZIP.`, 'rar-in-zip');
      }
      throw this._bad('no se encontró el directorio central (¿descarga incompleta?)');
    }
    if (tv.getUint16(eocd + 4, true) !== 0 || tv.getUint16(eocd + 6, true) !== 0) {
      throw new UserError(`«${this.label}» es un ZIP dividido en varios volúmenes; no está soportado.`);
    }
    let count = tv.getUint16(eocd + 10, true);
    let cdSize = tv.getUint32(eocd + 12, true);
    let cdOffset = tv.getUint32(eocd + 16, true);
    const eocdAbs = tailStart + eocd;
    let cdEndLimit = eocdAbs;

    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const loc = eocd - 20;
      if (loc < 0 || tv.getUint32(loc, true) !== 0x07064b50) throw this._bad('falta el localizador ZIP64');
      const z64off = u64(tv, loc + 8);
      if (z64off + 56 > eocdAbs) throw this._bad('registro ZIP64 fuera de rango');
      const z = await readBytes(this.blob, z64off, z64off + 56);
      const zv = new DataView(z.buffer);
      if (zv.getUint32(0, true) !== 0x06064b50) throw this._bad('registro ZIP64 inválido');
      count = u64(zv, 32);
      cdSize = u64(zv, 40);
      cdOffset = u64(zv, 48);
      cdEndLimit = z64off;
    }
    if (count > LIMITS.maxEntries) throw this._bad('contiene demasiadas entradas');
    if (cdSize > LIMITS.maxCentralDir) throw this._bad('directorio central demasiado grande');
    if (cdOffset + cdSize > cdEndLimit) throw this._bad('directorio central fuera de rango');
    this.cdOffset = cdOffset;

    const cd = await readBytes(this.blob, cdOffset, cdOffset + cdSize);
    const v = new DataView(cd.buffer);
    let p = 0;
    const seen = new Set();
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw this._bad('entrada del directorio central dañada');
      const flags = v.getUint16(p + 8, true);
      const method = v.getUint16(p + 10, true);
      const crc = v.getUint32(p + 16, true);
      let csize = v.getUint32(p + 20, true);
      let usize = v.getUint32(p + 24, true);
      const nameLen = v.getUint16(p + 28, true);
      const extraLen = v.getUint16(p + 30, true);
      const commentLen = v.getUint16(p + 32, true);
      let localOffset = v.getUint32(p + 42, true);
      const end = p + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length) throw this._bad('nombre de entrada fuera de rango');
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
      let rawName = decodeName(nameBytes, (flags & 0x800) !== 0);
      // Extra fields: ZIP64 sizes and Info-ZIP Unicode path.
      let e = p + 46 + nameLen;
      const eEnd = e + extraLen;
      while (e + 4 <= eEnd) {
        const id = v.getUint16(e, true);
        const len = v.getUint16(e + 2, true);
        const d = e + 4;
        if (d + len > eEnd) break;
        if (id === 0x0001) {
          let q = d;
          if (usize === 0xffffffff && q + 8 <= d + len) { usize = u64(v, q); q += 8; }
          if (csize === 0xffffffff && q + 8 <= d + len) { csize = u64(v, q); q += 8; }
          if (localOffset === 0xffffffff && q + 8 <= d + len) { localOffset = u64(v, q); q += 8; }
        } else if (id === 0x7075 && len > 5 && cd[d] === 1) {
          try { rawName = utf8.decode(cd.subarray(d + 5, d + len)); } catch { /* keep original */ }
        }
        e = d + len;
      }
      p = end;
      if (rawName.endsWith('/') || rawName.endsWith('\\')) continue; // directory
      const { path, unsafe } = normalizeEntryName(rawName);
      const entry = { name: path, rawName, flags, method, crc, csize, usize, localOffset, nameLen };
      if (unsafe) {
        this.warnings.push(`Entrada con ruta peligrosa ignorada: «${rawName}»`);
        continue;
      }
      if (!path) continue;
      if (seen.has(path)) {
        this.warnings.push(`Entrada duplicada ignorada: «${path}»`);
        continue;
      }
      seen.add(path);
      this.entries.push(entry);
    }
    // Overlapping entries are the signature of "zip bombs"; refuse them.
    const sorted = [...this.entries].sort((a, b) => a.localOffset - b.localOffset);
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      const minEnd = a.localOffset + 30 + a.nameLen + a.csize;
      const limit = i + 1 < sorted.length ? sorted[i + 1].localOffset : cdOffset;
      if (minEnd > limit) throw this._bad('entradas solapadas (posible archivo malicioso)');
    }
  }

  isEncrypted(entry) {
    return (entry.flags & 1) !== 0 || entry.method === 99;
  }

  /** Validates that an entry can be read (without reading it). Throws a UserError otherwise. */
  checkEntry(entry) {
    if (this.isEncrypted(entry)) throw new UserError(`«${this.label}» está protegido con contraseña; no está soportado.`, 'encrypted');
    if (entry.method !== 0 && entry.method !== 8) {
      throw new UserError(`«${this.label}» usa un método de compresión no soportado (${entry.method}) en «${entry.name}».`);
    }
    if (entry.usize > LIMITS.maxEntrySize) {
      throw new UserError(`«${entry.name}» en «${this.label}» declara ${entry.usize} bytes; es demasiado grande para una página.`);
    }
    if (entry.method === 0 && entry.csize !== entry.usize) throw this._bad(`tamaños incoherentes en «${entry.name}»`);
  }

  async _dataStart(entry) {
    const h = await readBytes(this.blob, entry.localOffset, entry.localOffset + 30);
    const hv = new DataView(h.buffer);
    if (h.length < 30 || hv.getUint32(0, true) !== 0x04034b50) throw this._bad(`cabecera local dañada en «${entry.name}»`);
    const start = entry.localOffset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
    if (start + entry.csize > this.cdOffset) throw this._bad(`datos fuera de rango en «${entry.name}»`);
    return start;
  }

  /**
   * Returns the exact original bytes of an entry as a Blob, verified against its CRC-32.
   * Stored entries are returned as a slice of the source (no copy kept in memory).
   * Result: { blob, crc, size, head }
   */
  async read(entry, signal, onBytes) {
    this.checkEntry(entry);
    throwIfAborted(signal);
    const start = await this._dataStart(entry);
    const raw = this.blob.slice(start, start + entry.csize);
    if (entry.method === 0) {
      const r = await crcOfBlob(raw, signal, onBytes);
      if (r.crc !== entry.crc) throw this._bad(`CRC incorrecto en «${entry.name}» (datos dañados)`);
      return { blob: raw, crc: r.crc, size: r.size, head: r.head };
    }
    if (typeof DecompressionStream === 'undefined') {
      throw new UserError('Este navegador no puede descomprimir ZIP (falta DecompressionStream). Actualiza el navegador.');
    }
    const reader = raw.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const chunks = [];
    let total = 0;
    let crc = 0;
    let head = null;
    try {
      for (;;) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > entry.usize) throw this._bad(`«${entry.name}» se descomprime a más de lo declarado (posible bomba)`);
        crc = crc32Update(crc, value);
        if (!head) head = value.slice(0, 16);
        chunks.push(value);
        if (onBytes) onBytes(value.length);
      }
    } catch (err) {
      try { await reader.cancel(); } catch { /* ignore */ }
      if (err instanceof UserError || err.name === 'CancelledError') throw err;
      throw this._bad(`no se pudo descomprimir «${entry.name}»`);
    }
    if (total !== entry.usize) throw this._bad(`tamaño incorrecto en «${entry.name}»`);
    if (crc !== entry.crc) throw this._bad(`CRC incorrecto en «${entry.name}» (datos dañados)`);
    return { blob: new Blob(chunks), crc, size: total, head: head || new Uint8Array(0) };
  }

  /** Reads a small entry (e.g. a manifest) as text. */
  async readText(entry, maxBytes = 4 * 1024 * 1024) {
    if (entry.usize > maxBytes) throw this._bad(`«${entry.name}» es demasiado grande`);
    const r = await this.read(entry);
    return await r.blob.text();
  }
}
