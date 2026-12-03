// Small shared helpers: errors, sizes, safe names, image detection.
import { crc32Update } from './crc32.js';

/** Error with a message meant for the user (Spanish). */
export class UserError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'UserError';
    this.detail = detail || '';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Operación cancelada.');
    this.name = 'CancelledError';
  }
}

export function throwIfAborted(signal) {
  if (signal && signal.aborted) throw new CancelledError();
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(n < 10 ? 2 : 1)) + ' ' + u[i];
}

export const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif']);
export const COVER_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);
export const ARCHIVE_EXTS = new Set(['cbz', 'zip', 'cbr', 'rar']);

export function extOf(name) {
  const base = name.split('/').pop();
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

export function baseName(path) {
  return path.split('/').filter(Boolean).pop() || '';
}

export function stripExt(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

/** Files that operating systems or tools leave behind and are never pages. */
export function isJunkPath(path) {
  const parts = path.split('/');
  const base = parts[parts.length - 1];
  return (
    parts.some((p) => p === '__MACOSX' || p === '.thumbnails') ||
    base.startsWith('._') ||
    base.startsWith('.') ||
    /^(thumbs\.db|desktop\.ini)$/i.test(base)
  );
}

/** Detects the real image type from the first bytes. Returns null when it is not an image we know. */
export function sniffImage(b) {
  if (!b || b.length < 4) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'avif';
  return null;
}

const EXT_KIND = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp', avif: 'avif' };
export function extMatchesKind(ext, kind) {
  return EXT_KIND[ext] === kind;
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/** Makes a title safe to use as a file name on Windows, Android and FAT32 (Kindle). */
export function safeFileName(title) {
  let s = String(title || '').normalize('NFC');
  s = s.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
  if (s.length > 120) s = s.slice(0, 120).trim();
  if (!s || WIN_RESERVED.test(s)) s = 'Manga';
  return s;
}

const READ_CHUNK = 4 * 1024 * 1024;

/**
 * Reads a Blob completely, in chunks, computing its CRC-32 without keeping the data.
 * Returns { crc, size, head } where head holds the first bytes (for type detection).
 */
export async function crcOfBlob(blob, signal, onBytes) {
  let crc = 0;
  let head = null;
  for (let off = 0; off < blob.size; off += READ_CHUNK) {
    throwIfAborted(signal);
    const buf = new Uint8Array(await blob.slice(off, Math.min(off + READ_CHUNK, blob.size)).arrayBuffer());
    if (!head) head = buf.slice(0, 16);
    crc = crc32Update(crc, buf);
    if (onBytes) onBytes(buf.length);
  }
  return { crc, size: blob.size, head: head || new Uint8Array(0) };
}

export function hex32(n) {
  return (n >>> 0).toString(16).padStart(8, '0');
}

export function randomId() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
}
