// Sequential ZIP writer: every entry is STORED (images are already compressed, and this keeps
// the original bytes untouched). CRC and size are known before each entry is written, so no
// data descriptors are needed. ZIP64 records are added only when the archive needs them.
import { UserError } from './util.js';

const enc = new TextEncoder();
const MAX32 = 0xffffffff;

function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

function setU64(dv, o, v) {
  dv.setUint32(o, v % 0x100000000, true);
  dv.setUint32(o + 4, Math.floor(v / 0x100000000), true);
}

/** Output that collects pieces in a Blob (works everywhere; File slices are not copied). */
export class BlobSink {
  constructor() { this.parts = []; }
  async write(piece) { this.parts.push(piece); }
  async close(type) { const b = new Blob(this.parts, { type }); this.parts = []; return b; }
  async abort() { this.parts = []; }
}

/** Output that streams to a file chosen with the File System Access API (desktop Chromium). */
export class FileSink {
  constructor(writable) { this.w = writable; }
  async write(piece) { await this.w.write(piece); }
  async close() { await this.w.close(); return null; }
  async abort() { try { await this.w.abort(); } catch { /* already closed */ } }
}

export class ZipWriter {
  /** options.forceZip64: write ZIP64 records even for small archives (tests). */
  constructor(sink, options = {}) {
    this.sink = sink;
    this.offset = 0;
    this.entries = [];
    this.names = new Set();
    this.forceZip64 = !!options.forceZip64;
    const { time, date } = dosDateTime(options.date || new Date());
    this.time = time;
    this.date = date;
  }

  async _put(piece) {
    await this.sink.write(piece);
    this.offset += piece.size !== undefined ? piece.size : piece.length;
  }

  /** Adds an entry whose CRC-32 and size are already verified. data is a Blob or Uint8Array. */
  async add(name, data, crc, size) {
    if (this.names.has(name)) throw new UserError(`Nombre de entrada duplicado en la salida: ${name}`);
    const realSize = data.size !== undefined ? data.size : data.length;
    if (realSize !== size) throw new UserError(`Tamaño inesperado al escribir ${name}.`);
    this.names.add(name);
    const nameBytes = enc.encode(name);
    const localOffset = this.offset;
    const zip64 = this.forceZip64 || size >= MAX32;
    const extraLen = zip64 ? 20 : 0;
    const h = new Uint8Array(30 + nameBytes.length + extraLen);
    const v = new DataView(h.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, zip64 ? 45 : 20, true);
    v.setUint16(6, 0x800, true); // UTF-8 names
    v.setUint16(8, 0, true); // stored
    v.setUint16(10, this.time, true);
    v.setUint16(12, this.date, true);
    v.setUint32(14, crc >>> 0, true);
    v.setUint32(18, zip64 ? MAX32 : size, true);
    v.setUint32(22, zip64 ? MAX32 : size, true);
    v.setUint16(26, nameBytes.length, true);
    v.setUint16(28, extraLen, true);
    h.set(nameBytes, 30);
    if (zip64) {
      const o = 30 + nameBytes.length;
      v.setUint16(o, 0x0001, true);
      v.setUint16(o + 2, 16, true);
      setU64(v, o + 4, size);
      setU64(v, o + 12, size);
    }
    await this._put(h);
    await this._put(data);
    this.entries.push({ name, nameBytes, crc: crc >>> 0, size, localOffset });
  }

  /** Writes the central directory and returns the sink's result (a Blob, or null for files). */
  async finish(type = 'application/vnd.comicbook+zip') {
    const cdStart = this.offset;
    for (const e of this.entries) {
      const needSize = this.forceZip64 || e.size >= MAX32;
      const needOff = this.forceZip64 || e.localOffset >= MAX32;
      const extraLen = needSize || needOff ? 4 + (needSize ? 16 : 0) + (needOff ? 8 : 0) : 0;
      const c = new Uint8Array(46 + e.nameBytes.length + extraLen);
      const v = new DataView(c.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, (3 << 8) | 45, true); // made by Unix, spec 4.5
      v.setUint16(6, needSize || needOff ? 45 : 20, true);
      v.setUint16(8, 0x800, true);
      v.setUint16(10, 0, true);
      v.setUint16(12, this.time, true);
      v.setUint16(14, this.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, needSize ? MAX32 : e.size, true);
      v.setUint32(24, needSize ? MAX32 : e.size, true);
      v.setUint16(28, e.nameBytes.length, true);
      v.setUint16(30, extraLen, true);
      v.setUint32(38, (0o100644 << 16) >>> 0, true); // regular file, rw-r--r--
      v.setUint32(42, needOff ? MAX32 : e.localOffset, true);
      c.set(e.nameBytes, 46);
      if (extraLen) {
        let o = 46 + e.nameBytes.length;
        v.setUint16(o, 0x0001, true);
        v.setUint16(o + 2, extraLen - 4, true);
        o += 4;
        if (needSize) { setU64(v, o, e.size); setU64(v, o + 8, e.size); o += 16; }
        if (needOff) { setU64(v, o, e.localOffset); }
      }
      await this._put(c);
    }
    const cdSize = this.offset - cdStart;
    const count = this.entries.length;
    const zip64 = this.forceZip64 || count >= 0xffff || cdStart >= MAX32 || cdSize >= MAX32;
    if (zip64) {
      const z64Start = this.offset;
      const z = new Uint8Array(56 + 20);
      const v = new DataView(z.buffer);
      v.setUint32(0, 0x06064b50, true);
      setU64(v, 4, 44);
      v.setUint16(12, (3 << 8) | 45, true);
      v.setUint16(14, 45, true);
      setU64(v, 24, count);
      setU64(v, 32, count);
      setU64(v, 40, cdSize);
      setU64(v, 48, cdStart);
      v.setUint32(56, 0x07064b50, true);
      setU64(v, 64, z64Start);
      v.setUint32(72, 1, true);
      await this._put(z);
    }
    const e = new Uint8Array(22);
    const v = new DataView(e.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, zip64 ? 0xffff : count, true);
    v.setUint16(10, zip64 ? 0xffff : count, true);
    v.setUint32(12, zip64 ? MAX32 : cdSize, true);
    v.setUint32(16, zip64 ? MAX32 : cdStart, true);
    await this._put(e);
    return await this.sink.close(type);
  }

  async abort() {
    await this.sink.abort();
  }
}
