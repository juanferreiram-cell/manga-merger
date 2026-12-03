// User interface for Manga Merger. All processing happens locally; there are no network calls.
import { formatBytes, safeFileName, UserError, baseName } from './util.js';
import { sortChapters } from './natsort.js';
import { discover, inputsFromFileList, inputsFromContainerFile, suggestTitle } from './sources.js';
import {
  writeCbz, estimateBytes, planParts, partManifestBase, newSeriesId, validateCover,
  analyzeParts, joinParts, verifyWrittenFile,
} from './build.js';
import { BlobSink, FileSink } from './zip-write.js';

const $ = (id) => document.getElementById(id);
const GB = 1024 ** 3;
const CBZ_TYPE = { description: 'Cómic CBZ', accept: { 'application/vnd.comicbook+zip': ['.cbz'] } };
const canSaveFile = typeof window.showSaveFilePicker === 'function';
const canSaveDir = typeof window.showDirectoryPicker === 'function';
const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

const state = {
  chapters: [], notes: [], ignored: [], rootLabel: '', titleEdited: false,
  cover: null, // { file, ext, url }
  busy: false, seriesId: newSeriesId(), partsDone: new Map(), urls: [], lastPartUrl: null,
  join: null,
};

// ------------------------------------------------------------------ helpers
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('data-')) e.setAttribute(k, v);
    else e[k] = v;
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
}

function msg(container, kind, text, items = [], itemsTitle = '') {
  const box = el('div', { class: `msg ${kind}`, text });
  if (items.length) {
    const d = el('details', {}, el('summary', { text: itemsTitle || `Ver detalles (${items.length})` }));
    const ul = el('ul');
    items.slice(0, 500).forEach((t) => ul.append(el('li', { text: t })));
    if (items.length > 500) ul.append(el('li', { text: `… y ${items.length - 500} más` }));
    d.append(ul);
    box.append(d);
  }
  container.append(box);
  return box;
}

function errorText(err) {
  if (err && err.name === 'CancelledError') return 'Operación cancelada. No se ha guardado ningún archivo incompleto.';
  if (err instanceof UserError) return err.message;
  if (err && (err.name === 'NotReadableError' || err.name === 'NotFoundError')) {
    return 'No se pudo leer un archivo (¿se movió, se borró o se perdió el permiso?). Vuelve a seleccionarlo.';
  }
  if (err && (err.name === 'QuotaExceededError' || /quota|memory|allocation|Array buffer/i.test(err.message || ''))) {
    return 'El navegador se quedó sin memoria o espacio. Prueba «Generar por partes» con un tamaño menor, o usa un PC.';
  }
  return `Error inesperado: ${err && err.message ? err.message : err}`;
}

function progress(id) {
  const root = $(id);
  const bar = root.querySelector('.bar span');
  const text = root.querySelector('.ptext');
  const cancel = root.querySelector('.cancel');
  let ac = null;
  cancel.addEventListener('click', () => { if (ac) { ac.abort(); cancel.disabled = true; text.textContent = 'Cancelando…'; } });
  return {
    start() {
      ac = new AbortController();
      root.hidden = false; cancel.disabled = false; bar.style.width = '0%'; text.textContent = 'Preparando…';
      return ac.signal;
    },
    update(done, total, label) {
      const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
      bar.style.width = pct.toFixed(1) + '%';
      text.textContent = `${pct.toFixed(0)} % · ${formatBytes(done)} de ${formatBytes(total)}${label ? ' · ' + label : ''}`;
    },
    stop() { root.hidden = true; ac = null; },
  };
}
const scanP = progress('scan');
const makeP = progress('make');
const joinP = progress('join');

function setBusy(b) {
  state.busy = b;
  document.querySelectorAll('main button:not(.cancel), main input, main select').forEach((x) => {
    if (b) { x.dataset.wasDisabled = x.disabled ? '1' : ''; x.disabled = true; }
    else { x.disabled = x.dataset.wasDisabled === '1'; }
  });
  if (!b) refreshButtons();
}
window.addEventListener('beforeunload', (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

function included() { return state.chapters.filter((c) => c.include && !c.error); }
function title() { return safeFileName($('title').value || state.rootLabel || 'Manga'); }

function downloadLink(container, blob, name) {
  const url = URL.createObjectURL(blob);
  state.urls.push(url);
  const a = el('a', { class: 'download', href: url, download: name, text: `⬇ Descargar ${name} (${formatBytes(blob.size)})` });
  container.append(a);
  return { a, url };
}
function revokeAll() { state.urls.forEach((u) => URL.revokeObjectURL(u)); state.urls = []; }

// ------------------------------------------------------------------ tabs & compat
function showTab(which) {
  const create = which === 'create';
  $('tab-create').setAttribute('aria-selected', String(create));
  $('tab-join').setAttribute('aria-selected', String(!create));
  $('panel-create').hidden = !create;
  $('panel-join').hidden = create;
}
$('tab-create').addEventListener('click', () => showTab('create'));
$('tab-join').addEventListener('click', () => showTab('join'));

(function compat() {
  const problems = [];
  if (typeof DecompressionStream === 'undefined') problems.push('Este navegador no puede descomprimir CBZ comprimidos (falta DecompressionStream). Actualiza Chrome, Edge, Firefox o Safari.');
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') problems.push('Este navegador no permite leer CBR/RAR (falta WebAssembly o Web Workers).');
  if (location.protocol === 'file:') problems.push('Abre la página desde su dirección web (https://…). Abierta como archivo local, la lectura de CBR/RAR no funciona.');
  if (problems.length) { $('compat').hidden = false; $('compat').textContent = problems.join('\n'); }
  const dirOk = 'webkitdirectory' in document.createElement('input');
  const note = $('folder-note');
  if (!dirOk) {
    $('btn-folder').disabled = true; $('btn-jfolder').disabled = true;
    note.hidden = false;
    note.textContent = 'Este navegador no permite elegir carpetas. Usa «Seleccionar archivos» (marca todos los CBZ) o «Importar ZIP de la carpeta».';
  } else if (isMobile) {
    note.hidden = false;
    note.textContent = 'En algunos móviles el botón de carpeta solo deja elegir archivos sueltos. Si te pasa, usa «Importar ZIP de la carpeta» o «Seleccionar archivos».';
  }
  if (canSaveFile) { $('direct-wrap').hidden = false; $('jdirect-wrap').hidden = false; }
})();

// ------------------------------------------------------------------ import
$('btn-folder').addEventListener('click', () => $('in-folder').click());
$('btn-files').addEventListener('click', () => $('in-files').click());
$('btn-zip').addEventListener('click', () => $('in-zip').click());

$('in-folder').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  const root = files[0] && files[0].webkitRelativePath ? files[0].webkitRelativePath.split('/')[0] : '';
  importItems(() => inputsFromFileList(files), root, files.length);
});
$('in-files').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  importItems(() => inputsFromFileList(files), '', files.length);
});
$('in-zip').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  importItems(async () => {
    const { items, warnings } = await inputsFromContainerFile(file);
    state.notes.push(...warnings);
    return items;
  }, file.name.replace(/\.zip$/i, ''), 1, { allowContainer: false });
});

async function importItems(getItems, rootLabel, count, opts = {}) {
  const out = $('scan-msg');
  out.replaceChildren();
  if (!count) { msg(out, 'warn', 'No se seleccionó ningún archivo. Si elegiste una carpeta en el móvil y aparece vacía, prueba con «Importar ZIP de la carpeta».'); return; }
  setBusy(true);
  const signal = scanP.start();
  try {
    state.notes = [];
    const items = await getItems();
    const res = await discover(items, {
      rootLabel, signal, allowContainer: opts.allowContainer !== false,
      onStep: (d, t, label) => scanP.update(d, t, label ? `Analizando ${baseName(label)}` : ''),
    });
    if (!res.chapters.length) {
      msg(out, 'error', 'No se encontró ningún capítulo (CBZ, ZIP, CBR, RAR o carpeta con imágenes).', res.ignored, 'Archivos ignorados');
      return;
    }
    state.chapters = res.chapters;
    state.notes.push(...res.notes);
    state.ignored = res.ignored;
    state.rootLabel = rootLabel;
    for (const c of state.chapters) c.autoOff = !c.include;
    applySort();
    if (!state.titleEdited || !$('title').value) {
      $('title').value = suggestTitle(state.chapters, rootLabel) || rootLabel || '';
      state.titleEdited = false;
    }
    if (!state.cover && res.coverCandidates.length) {
      const cand = res.coverCandidates[0];
      if (cand.file) state.notes.push(`Puedes usar «${baseName(cand.path)}» como portada con «Elegir portada».`);
    }
    const bad = state.chapters.filter((c) => c.error).length;
    msg(out, bad ? 'warn' : 'ok', `Se encontraron ${state.chapters.length} capítulos${bad ? `, ${bad} con errores (marcados en rojo, no se incluirán)` : ''}.`);
    ['chapters-card', 'meta-card', 'gen-card'].forEach((id) => { $(id).hidden = false; });
    renderAll();
  } catch (err) {
    msg(out, err.name === 'CancelledError' ? 'warn' : 'error', err.name === 'CancelledError' ? 'Análisis cancelado.' : errorText(err));
  } finally {
    scanP.stop();
    setBusy(false);
  }
}

// ------------------------------------------------------------------ chapter list
function applySort() {
  state.chapters = sortChapters(state.chapters, $('sort').value, (c) => c.path);
}
$('sort').addEventListener('change', () => { applySort(); invalidate(); renderAll(); });
$('btn-all').addEventListener('click', () => { state.chapters.forEach((c) => { c.include = !c.error; }); invalidate(); renderAll(); });
$('btn-none').addEventListener('click', () => { state.chapters.forEach((c) => { c.include = false; }); invalidate(); renderAll(); });
$('filter').addEventListener('change', () => {
  const v = $('filter').value;
  state.chapters.forEach((c) => {
    if (c.error) return;
    const inDir = v === '*' || c.path.startsWith(v + '/');
    c.include = inDir && !c.autoOff;
  });
  invalidate(); renderAll();
});

function renderFilter() {
  const dirs = [...new Set(state.chapters.map((c) => c.path.split('/').slice(0, -1).join('/')))];
  const wrap = $('filter-wrap');
  wrap.hidden = dirs.length < 2;
  if (dirs.length < 2) return;
  const sel = $('filter');
  const prev = sel.value;
  sel.replaceChildren(el('option', { value: '*', text: `Todas (${dirs.length} carpetas)` }));
  dirs.slice(0, 200).forEach((d) => sel.append(el('option', { value: d, text: d || '(raíz)' })));
  sel.value = dirs.includes(prev) ? prev : '*';
}

function renderList() {
  const ol = $('list');
  const frag = document.createDocumentFragment();
  let n = 0;
  state.chapters.forEach((c, i) => {
    const on = c.include && !c.error;
    if (on) n++;
    const kind = { zip: 'CBZ', rar: 'CBR', folder: 'Carpeta' }[c.kind] || c.kind;
    const cb = el('input', { type: 'checkbox', checked: on, disabled: !!c.error, 'data-i': String(i), title: 'Incluir' });
    cb.dataset.act = 'toggle';
    const why = c.error || c.note || (c.warnings.length ? c.warnings.join(' ') : '');
    const name = el('div', { class: 'name' },
      el('span', { class: 'badge', text: kind }), c.label,
      el('span', { class: 'path', text: c.path }),
      why ? el('span', { class: 'why', text: why }) : null);
    const info = el('div', { class: 'info', text: c.error ? '—' : `${c.pages.length} pág. · ${formatBytes(c.pageBytes)}` });
    const up = el('button', { type: 'button', text: '↑', title: 'Subir', disabled: i === 0 });
    up.dataset.act = 'up'; up.dataset.i = String(i);
    const down = el('button', { type: 'button', text: '↓', title: 'Bajar', disabled: i === state.chapters.length - 1 });
    down.dataset.act = 'down'; down.dataset.i = String(i);
    frag.append(el('li', { class: (on ? '' : 'off ') + (c.error ? 'bad' : '') },
      cb, el('span', { class: 'num', text: on ? String(n) : '' }), name, info, el('div', { class: 'mv' }, up, down)));
  });
  ol.replaceChildren(frag);
}

$('list').addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  if (!t || state.busy) return;
  const i = Number(t.dataset.i);
  const arr = state.chapters;
  if (t.dataset.act === 'toggle') { arr[i].include = t.checked; }
  else if (t.dataset.act === 'up' && i > 0) { [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; }
  else if (t.dataset.act === 'down' && i < arr.length - 1) { [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]]; }
  else return;
  invalidate();
  renderAll();
  if (t.dataset.act !== 'toggle') {
    const j = t.dataset.act === 'up' ? i - 1 : i + 1;
    const btn = $('list').querySelector(`button[data-act="${t.dataset.act}"][data-i="${j}"]`);
    if (btn && !btn.disabled) btn.focus();
  }
});

function renderSummary() {
  const inc = included();
  const pages = inc.reduce((s, c) => s + c.pages.length, 0);
  $('summary').textContent = `${inc.length} de ${state.chapters.length} capítulos incluidos · ${pages} páginas · ${formatBytes(inc.reduce((s, c) => s + c.pageBytes, 0))}`;
  const notes = $('notes');
  notes.replaceChildren();
  const warnings = [];
  state.chapters.forEach((c) => c.warnings.forEach((w) => warnings.push(`${c.label}: ${w}`)));
  if (state.notes.length) msg(notes, 'warn', 'Avisos de la importación', state.notes, `Ver avisos (${state.notes.length})`);
  if (warnings.length) msg(notes, 'warn', 'Algunos capítulos tienen avisos', warnings);
  const ignoredInside = state.chapters.reduce((s, c) => s + c.ignored.length, 0);
  if (state.ignored.length || ignoredInside) {
    const n = state.ignored.length + ignoredInside;
    msg(notes, 'warn', `Se ignoró ${n === 1 ? '1 archivo que no es imagen ni capítulo' : `${n} archivos que no son imágenes ni capítulos`} (por ejemplo ComicInfo.xml).`, state.ignored);
  }
  // Same chapter number twice usually means two scanlators: warn, the user decides.
  const nums = new Map();
  inc.forEach((c) => {
    const m = c.label.match(/(?:chapter|cap[ií]tulo|ch|cap)\.?\s*(\d+(?:\.\d+)?)/i);
    if (m) { const k = parseFloat(m[1]); nums.set(k, (nums.get(k) || 0) + 1); }
  });
  const dups = [...nums].filter(([, v]) => v > 1).map(([k]) => k);
  if (dups.length) msg(notes, 'warn', `Hay números de capítulo repetidos (${dups.slice(0, 15).join(', ')}${dups.length > 15 ? '…' : ''}). Puede que tengas el mismo capítulo de dos grupos: desmarca el que sobre.`);
}

function renderEstimate() {
  const inc = included();
  const coverSize = state.cover ? state.cover.file.size : 0;
  const est = estimateBytes(inc, coverSize);
  const pages = inc.reduce((s, c) => s + c.pages.length, 0);
  $('estimate').textContent = inc.length
    ? `Tamaño estimado: ${formatBytes(est)} · ${inc.length} capítulos · ${pages} páginas${state.cover ? ' + portada' : ''}`
    : 'No hay capítulos incluidos.';
  const adv = $('advice');
  adv.replaceChildren();
  if (!inc.length) return;
  if (est >= 4 * GB) {
    msg(adv, 'warn', 'El CBZ superaría 4 GB. La memoria del Kindle usa FAT32 y no admite archivos de más de 4 GB: te recomendamos «Generar por partes» (por ejemplo de 2 GB).');
    $('parts-box').open = true;
  } else if ((!canSaveFile || isMobile) && est > 1.5 * GB) {
    msg(adv, 'warn', `En este navegador el CBZ se prepara completo antes de descargarse. Con ${formatBytes(est)} puede quedarse sin memoria o espacio. Si falla o va muy lento, usa «Generar por partes» o un PC con Chrome/Edge.`);
    $('parts-box').open = true;
  }
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(({ quota, usage }) => {
      if (quota && !canSaveFile && quota - usage < est * 1.1) {
        msg(adv, 'warn', `El navegador indica unos ${formatBytes(quota - usage)} de espacio temporal disponible: puede no ser suficiente para ${formatBytes(est)}.`);
      }
    }).catch(() => {});
  }
}

function partName(i, n) {
  return `${title()} - Parte ${String(i).padStart(Math.max(3, String(n).length), '0')}.cbz`;
}

function currentParts() {
  return planParts(included(), Number($('part-size').value), state.cover ? state.cover.file.size : 0);
}

function renderParts() {
  const parts = currentParts();
  const ol = $('parts-list');
  ol.replaceChildren();
  parts.forEach((p) => {
    const first = p.chapters[0].label;
    const last = p.chapters[p.chapters.length - 1].label;
    const done = state.partsDone.get(p.index);
    const btn = el('button', { type: 'button', text: done ? 'Generar de nuevo' : 'Generar' });
    btn.dataset.part = String(p.index);
    ol.append(el('li', {},
      el('div', { class: 'pinfo' },
        el('b', { text: partName(p.index, parts.length) }),
        el('div', { class: 'hint', text: `${p.chapters.length} capítulos (${first} → ${last}) · páginas ${p.firstPage}–${p.lastPage} · ~${formatBytes(p.bytes)}${done ? ' · ✔ generada' : ''}` })),
      btn));
  });
  $('btn-parts-all').hidden = !(canSaveDir && $('direct').checked);
  $('btn-parts-all').textContent = `Generar las ${parts.length} partes en una carpeta`;
}

function renderOutName() { $('out-name').textContent = title() + '.cbz'; }

function refreshButtons() {
  const has = included().length > 0;
  $('btn-make').disabled = !has || state.busy;
  $('btn-parts-all').disabled = !has || state.busy;
}

function renderAll() {
  renderFilter(); renderList(); renderSummary(); renderEstimate(); renderParts(); renderOutName(); refreshButtons();
}

/** Any change to the content makes previously generated parts incompatible. */
function invalidate() {
  state.seriesId = newSeriesId();
  if (state.partsDone.size) {
    state.partsDone.clear();
    msg($('make-msg'), 'warn', 'Cambiaste la lista, el título o la portada: las partes ya generadas no podrán unirse con las nuevas. Genera de nuevo todas las partes.');
  }
}

$('title').addEventListener('input', () => { state.titleEdited = true; invalidate(); renderOutName(); renderParts(); });
$('part-size').addEventListener('change', () => { invalidate(); renderParts(); });
$('direct').addEventListener('change', renderParts);

// ------------------------------------------------------------------ cover
$('btn-cover').addEventListener('click', () => $('in-cover').click());
$('in-cover').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const ext = await validateCover(file);
    if (state.cover) URL.revokeObjectURL(state.cover.url);
    state.cover = { file, ext, url: URL.createObjectURL(file) };
    $('cover-box').replaceChildren(el('img', { src: state.cover.url, alt: 'Portada elegida' }));
    $('cover-info').textContent = `${file.name} · ${formatBytes(file.size)} · se añadirá sin cambios como primera imagen.`;
    $('btn-cover').textContent = 'Cambiar portada';
    $('btn-cover-remove').hidden = false;
  } catch (err) {
    $('cover-info').textContent = errorText(err);
  }
  invalidate(); renderEstimate(); renderParts();
});
$('btn-cover-remove').addEventListener('click', () => {
  if (state.cover) URL.revokeObjectURL(state.cover.url);
  state.cover = null;
  $('cover-box').replaceChildren(el('span', {}, 'Sin portada:', el('br'), 'se usará la primera página'));
  $('cover-info').textContent = 'Se añade una sola vez como primera imagen, sin modificarla.';
  $('btn-cover').textContent = 'Elegir portada';
  $('btn-cover-remove').hidden = true;
  invalidate(); renderEstimate(); renderParts();
});

// ------------------------------------------------------------------ output helpers
/** Must be called synchronously inside the click handler (browsers require a user gesture). */
function askSaveHandle(useDirect, name) {
  if (!useDirect || !canSaveFile) return null;
  return window.showSaveFilePicker({ suggestedName: name, types: [CBZ_TYPE] });
}

async function openSink(handlePromise) {
  if (!handlePromise) return { sink: new BlobSink(), handle: null };
  const handle = await handlePromise; // throws AbortError if the user closes the dialog
  const writable = await handle.createWritable();
  return { sink: new FileSink(writable), handle };
}

/** After streaming to disk: verify the real file; delete it if it is not right. */
async function finishFile(handle, verifyList) {
  const file = await handle.getFile();
  try {
    await verifyWrittenFile(file, verifyList);
  } catch (err) {
    try { await handle.remove(); } catch { /* not supported everywhere */ }
    throw err;
  }
  return file;
}

function reportSuccess(container, { pages, entries, warnings, bytes, name, kind }) {
  const lines = [`✔ ${kind} verificado: ${name}`, `${entries} imágenes${pages != null ? ` (${pages} páginas${entries > pages ? ' + portada' : ''})` : ''} · ${formatBytes(bytes)}`,
    'Comprobado: orden, número de entradas y CRC de cada imagen (bytes originales sin modificar).'];
  msg(container, 'ok', lines.join('\n'), warnings || [], 'Avisos');
}

// ------------------------------------------------------------------ generate single
$('btn-make').addEventListener('click', async () => {
  const name = title() + '.cbz';
  const chapters = included();
  if (!chapters.length) return;
  let handlePromise;
  try { handlePromise = askSaveHandle($('direct').checked, name); } catch (err) { handlePromise = null; }
  const out = $('make-msg');
  out.replaceChildren();
  revokeAll();
  setBusy(true);
  const signal = makeP.start();
  try {
    const { sink, handle } = await openSink(handlePromise);
    const res = await writeCbz({
      chapters, firstPage: 1, sink, signal, label: name,
      cover: state.cover ? { file: state.cover.file, ext: state.cover.ext } : null,
      onProgress: (d, t, l) => makeP.update(d, t, l),
    });
    if (res.blob) {
      reportSuccess(out, { pages: res.pages, entries: res.entries.length, warnings: res.warnings, bytes: res.blob.size, name, kind: 'CBZ' });
      downloadLink(out, res.blob, name).a.click();
    } else {
      const file = await finishFile(handle, res.verifyList);
      reportSuccess(out, { pages: res.pages, entries: res.entries.length, warnings: res.warnings, bytes: file.size, name: handle.name, kind: 'CBZ guardado' });
    }
  } catch (err) {
    if (err && err.name === 'AbortError') msg(out, 'warn', 'No se eligió dónde guardar el archivo.');
    else msg(out, err.name === 'CancelledError' ? 'warn' : 'error', errorText(err));
  } finally {
    makeP.stop();
    setBusy(false);
  }
});

// ------------------------------------------------------------------ generate parts
async function makePart(p, parts, sink, signal) {
  const pages = included().reduce((s, c) => s + c.pages.length, 0);
  const manifest = partManifestBase({
    seriesId: state.seriesId, title: $('title').value.trim() || title(), part: p, parts,
    hasCover: !!state.cover, totalPages: pages,
  });
  return writeCbz({
    chapters: p.chapters, firstPage: p.firstPage, sink, signal, manifest, label: partName(p.index, parts.length),
    cover: p.index === 1 && state.cover ? { file: state.cover.file, ext: state.cover.ext } : null,
    onProgress: (d, t, l) => makeP.update(d, t, `Parte ${p.index}/${parts.length} · ${l}`),
  });
}

$('parts-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-part]');
  if (!b || state.busy) return;
  const parts = currentParts();
  const p = parts[Number(b.dataset.part) - 1];
  const name = partName(p.index, parts.length);
  let handlePromise;
  try { handlePromise = askSaveHandle($('direct').checked, name); } catch { handlePromise = null; }
  const out = $('make-msg');
  out.replaceChildren();
  setBusy(true);
  const signal = makeP.start();
  try {
    const { sink, handle } = await openSink(handlePromise);
    const res = await makePart(p, parts, sink, signal);
    if (res.blob) {
      // Keep at most one generated part in memory: release the previous one.
      if (state.lastPartUrl) { URL.revokeObjectURL(state.lastPartUrl); state.urls = state.urls.filter((u) => u !== state.lastPartUrl); }
      reportSuccess(out, { entries: res.entries.length, warnings: res.warnings, bytes: res.blob.size, name, kind: `Parte ${p.index} de ${parts.length}` });
      const { a, url } = downloadLink(out, res.blob, name);
      state.lastPartUrl = url;
      a.click();
    } else {
      const file = await finishFile(handle, res.verifyList);
      reportSuccess(out, { entries: res.entries.length, warnings: res.warnings, bytes: file.size, name: handle.name, kind: `Parte ${p.index} de ${parts.length}` });
    }
    state.partsDone.set(p.index, true);
    if (state.partsDone.size === parts.length) msg(out, 'ok', `Ya generaste las ${parts.length} partes.`);
  } catch (err) {
    if (err && err.name === 'AbortError') msg(out, 'warn', 'No se eligió dónde guardar el archivo.');
    else msg(out, err.name === 'CancelledError' ? 'warn' : 'error', errorText(err));
  } finally {
    makeP.stop();
    setBusy(false);
    renderParts();
  }
});

async function uniqueName(dir, name) {
  let candidate = name;
  for (let k = 2; k < 1000; k++) {
    try { await dir.getFileHandle(candidate); } catch { return candidate; }
    candidate = name.replace(/\.cbz$/i, ` (${k}).cbz`);
  }
  throw new UserError('Demasiados archivos con el mismo nombre en esa carpeta.');
}

$('btn-parts-all').addEventListener('click', async () => {
  if (!canSaveDir) return;
  let dirPromise;
  try { dirPromise = window.showDirectoryPicker({ mode: 'readwrite' }); } catch { return; }
  const out = $('make-msg');
  out.replaceChildren();
  setBusy(true);
  const signal = makeP.start();
  const parts = currentParts();
  try {
    const dir = await dirPromise;
    for (const p of parts) {
      const name = await uniqueName(dir, partName(p.index, parts.length));
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      let res;
      try {
        res = await makePart(p, parts, new FileSink(writable), signal);
      } catch (err) {
        try { await handle.remove(); } catch { /* ignore */ }
        throw err;
      }
      await finishFile(handle, res.verifyList);
      state.partsDone.set(p.index, true);
      renderParts();
    }
    msg(out, 'ok', `✔ ${parts.length} partes guardadas y verificadas en la carpeta «${dir.name}».`);
  } catch (err) {
    if (err && err.name === 'AbortError') msg(out, 'warn', 'No se eligió ninguna carpeta.');
    else msg(out, err.name === 'CancelledError' ? 'warn' : 'error', errorText(err) + (state.partsDone.size ? `\nLas partes ya terminadas (${state.partsDone.size}) son válidas.` : ''));
  } finally {
    makeP.stop();
    setBusy(false);
    renderParts();
  }
});

// ------------------------------------------------------------------ join parts
$('btn-jfiles').addEventListener('click', () => $('in-jfiles').click());
$('btn-jfolder').addEventListener('click', () => $('in-jfolder').click());
$('in-jfiles').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; loadParts(f); });
$('in-jfolder').addEventListener('change', (e) => {
  const f = [...e.target.files].filter((x) => /\.(cbz|zip)$/i.test(x.name));
  e.target.value = '';
  loadParts(f);
});

async function loadParts(files) {
  const out = $('join-msg');
  out.replaceChildren();
  $('join-card').hidden = true;
  $('join-out').replaceChildren();
  state.join = null;
  if (!files.length) { msg(out, 'warn', 'No se seleccionó ningún archivo CBZ.'); return; }
  setBusy(true);
  try {
    const info = await analyzeParts(files);
    state.join = info;
    msg(out, 'ok', `✔ ${info.parts.length} partes correctas de «${info.title}»: no falta ni sobra ninguna.`);
    $('join-summary').textContent = `${info.title} · ${info.parts.length} partes · ${info.totalPages} páginas${info.hasCover ? ' + portada' : ''} · ${formatBytes(info.bytes)}`;
    $('join-card').hidden = false;
    if (info.bytes >= 4 * GB) msg(out, 'warn', 'El CBZ completo superará 4 GB: no se podrá copiar a la memoria FAT32 del Kindle. Quizá prefieras conservar las partes.');
  } catch (err) {
    msg(out, 'error', errorText(err));
  } finally {
    setBusy(false);
  }
}

$('btn-join').addEventListener('click', async () => {
  const info = state.join;
  if (!info) return;
  const name = safeFileName(info.title) + '.cbz';
  let handlePromise;
  try { handlePromise = askSaveHandle($('jdirect').checked, name); } catch { handlePromise = null; }
  const out = $('join-out');
  out.replaceChildren();
  revokeAll();
  setBusy(true);
  const signal = joinP.start();
  try {
    const { sink, handle } = await openSink(handlePromise);
    const res = await joinParts(info, { sink, signal, label: name, onProgress: (d, t, l) => joinP.update(d, t, l) });
    if (res.blob) {
      reportSuccess(out, { pages: info.totalPages, entries: res.entries.length, bytes: res.blob.size, name, kind: 'CBZ unido' });
      downloadLink(out, res.blob, name).a.click();
    } else {
      const file = await finishFile(handle, res.verifyList);
      reportSuccess(out, { pages: info.totalPages, entries: res.entries.length, bytes: file.size, name: handle.name, kind: 'CBZ unido y guardado' });
    }
  } catch (err) {
    if (err && err.name === 'AbortError') msg(out, 'warn', 'No se eligió dónde guardar el archivo.');
    else msg(out, err.name === 'CancelledError' ? 'warn' : 'error', errorText(err) +
      (err.name === 'CancelledError' ? '' : '\nSi este dispositivo no puede con el archivo completo, abre esta página en un PC o conserva las partes por separado.'));
  } finally {
    joinP.stop();
    setBusy(false);
  }
});

// Expose a tiny hook for automated tests (no effect on normal use).
window.__mangaMerger = { state };
