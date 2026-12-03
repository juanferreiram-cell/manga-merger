// Browser unit tests for the core modules. Open tests/unit.html through a local web server.
import { crc32 } from '../js/crc32.js';
import { natCompareName, natComparePath, parseChapterNumber, sortChapters } from '../js/natsort.js';
import { ZipWriter, BlobSink } from '../js/zip-write.js';
import { ZipReader } from '../js/zip-read.js';
import { safeFileName, sniffImage } from '../js/util.js';
import { planParts, pageEntryName } from '../js/build.js';

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, error: String(e && e.stack || e) }); }
}
function eq(a, b, msg = '') {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg} expected ${y} got ${x}`);
}
const sortNames = (arr) => [...arr].sort(natCompareName);

await test('crc32 known vectors', () => {
  eq(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  eq(crc32(new Uint8Array(0)), 0);
  const big = new Uint8Array(1000003).map((_, i) => (i * 31) & 255);
  // slice-by-8 must equal the bytewise result: compare against splitting at odd boundaries
  let c = 0; const { crc32Update } = window.__crcmod;
  c = crc32Update(c, big.subarray(0, 7)); c = crc32Update(c, big.subarray(7, 500001)); c = crc32Update(c, big.subarray(500001));
  eq(c, crc32(big));
});

await test('natural order: 2 before 10, leading zeros, decimals', () => {
  eq(sortNames(['10.jpg', '2.jpg', '1.jpg']), ['1.jpg', '2.jpg', '10.jpg']);
  eq(sortNames(['010.jpg', '9.jpg', '0011.jpg']), ['9.jpg', '010.jpg', '0011.jpg']);
  eq(sortNames(['Chapter 10', 'Chapter 10.5', 'Chapter 11', 'Chapter 2']), ['Chapter 2', 'Chapter 10', 'Chapter 10.5', 'Chapter 11']);
  eq(sortNames(['página 2', 'Página 1', 'pagina 3']), ['Página 1', 'página 2', 'pagina 3']);
  eq(natComparePath('a/2/x.jpg', 'a/10/a.jpg') < 0, true);
  eq(natComparePath('img/10.jpg', 'img/9.jpg') > 0, true);
});

await test('natural order is deterministic and total', () => {
  const names = ['1', '01', '001', 'a', 'A', 'á', 'b1', 'b01', 'b1a', ''];
  const s1 = sortNames(names), s2 = sortNames([...names].reverse());
  eq(s1, s2);
});

await test('chapter number detection', () => {
  eq(parseChapterNumber('Chapter 12'), { vol: null, ch: 12 });
  eq(parseChapterNumber('GrupoX_Vol.2 Ch.10.5 - Título'), { vol: 2, ch: 10.5 });
  eq(parseChapterNumber('Capítulo 7 ñandú'), { vol: null, ch: 7 });
  eq(parseChapterNumber('v01 c003'), { vol: 1, ch: 3 });
  eq(parseChapterNumber('Scans_015'), { vol: null, ch: 15 });
  eq(parseChapterNumber('Extra').ch, null);
  eq(parseChapterNumber('Episodio 3,5').ch, 3.5);
});

await test('chapter sort: auto with scanlator prefixes, specials last', () => {
  const items = ['GrupoB_Chapter 2.cbz', 'Chapter 10.cbz', 'Extra.cbz', 'Chapter 1.cbz', 'GrupoA_Chapter 6.5.cbz', 'Chapter 3'];
  eq(sortChapters(items, 'auto', (x) => x), ['Chapter 1.cbz', 'GrupoB_Chapter 2.cbz', 'Chapter 3', 'GrupoA_Chapter 6.5.cbz', 'Chapter 10.cbz', 'Extra.cbz']);
  eq(sortChapters(['b/Ch 2', 'a/Ch 10', 'a/Ch 1'], 'name', (x) => x), ['a/Ch 1', 'a/Ch 10', 'b/Ch 2']);
});

await test('chapter sort: volumes restart chapter numbers', () => {
  const items = ['Vol.2 Ch.1', 'Vol.1 Ch.2', 'Vol.1 Ch.1', 'Vol.2 Ch.2'];
  eq(sortChapters(items, 'auto', (x) => x), ['Vol.1 Ch.1', 'Vol.1 Ch.2', 'Vol.2 Ch.1', 'Vol.2 Ch.2']);
});

async function roundTrip(force) {
  const sink = new BlobSink();
  const w = new ZipWriter(sink, { forceZip64: force });
  const files = [];
  for (let i = 0; i < 50; i++) {
    const data = new Uint8Array(1000 + i * 7).map((_, k) => (k * i + 3) & 255);
    files.push({ name: pageEntryName(i + 1, 'jpg'), data });
    await w.add(files[i].name, new Blob([data]), crc32(data), data.length);
  }
  const blob = await w.finish();
  const z = await ZipReader.open(blob, 't');
  eq(z.entries.map((e) => e.name), files.map((f) => f.name));
  for (let i = 0; i < files.length; i++) {
    const r = await z.read(z.entries[i]);
    const got = new Uint8Array(await r.blob.arrayBuffer());
    eq(got.length, files[i].data.length);
    if (got.some((v, k) => v !== files[i].data[k])) throw new Error('bytes differ');
  }
  return blob;
}
await test('zip writer/reader round trip', () => roundTrip(false));
await test('zip writer/reader round trip with ZIP64 records', async () => {
  const b = await roundTrip(true);
  window.__zip64sample = b; // the e2e runner also checks it with Python's zipfile
});

await test('duplicate output names are refused', async () => {
  const w = new ZipWriter(new BlobSink());
  const d = new Uint8Array([1, 2, 3]);
  await w.add('a.jpg', d, crc32(d), 3);
  let threw = false;
  try { await w.add('a.jpg', d, crc32(d), 3); } catch { threw = true; }
  eq(threw, true);
});

await test('safe file names', () => {
  eq(safeFileName('Fairy Tail: <Edición> / 1?'), 'Fairy Tail Edición 1');
  eq(safeFileName('CON'), 'Manga');
  eq(safeFileName('  ...  '), 'Manga');
  eq(safeFileName('a'.repeat(300)).length, 120);
  eq(safeFileName('Ñandú 東京'), 'Ñandú 東京');
});

await test('image sniffing', () => {
  eq(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  eq(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), 'png');
  eq(sniffImage(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  eq(sniffImage(new TextEncoder().encode('hola mundo')), null);
});

await test('parts: consecutive whole chapters, no loss', () => {
  const ch = (n, bytes) => ({ label: 'c' + n, pageBytes: bytes, pages: new Array(n % 3 + 1).fill({}) });
  const chapters = Array.from({ length: 20 }, (_, i) => ch(i, 100 + i * 50));
  const parts = planParts(chapters, 1000, 0);
  eq(parts.flatMap((p) => p.chapters), chapters);
  let page = 1;
  parts.forEach((p, i) => { eq(p.index, i + 1); eq(p.firstPage, page); page = p.lastPage + 1; });
  eq(page - 1, chapters.reduce((s, c) => s + c.pages.length, 0));
  // An oversize chapter gets its own part instead of being split
  const big = planParts([ch(0, 10), ch(1, 5000), ch(2, 10)], 1000);
  eq(big.map((p) => p.chapters.length), [1, 1, 1]);
});

window.__results = results;
const out = document.getElementById('out');
out.textContent = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : '\n  ' + r.error}`).join('\n');
document.title = results.every((r) => r.ok) ? 'ALL PASS' : 'FAILURES';
