"""Development-only end-to-end tests for Manga Merger (not part of the website).

Serves the site on http://127.0.0.1 (local only), drives a real browser with Playwright and
checks the produced CBZ files with Python's zipfile. Requires: pip install playwright pillow,
fixtures from tests/make_fixtures.py (use --large for the performance test).

Usage: python tests/run_tests.py [--browser chrome|msedge|chromium|firefox] [--large] [--headed] [--url https://…]
"""
import functools
import hashlib
import http.server
import json
import os
import sys
import threading
import time
import zipfile

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIX = os.path.join(ROOT, "tests", "fixtures")
OUTDIR = os.path.join(ROOT, "tests", "out")
SERIES = os.path.join(FIX, "Mihon")
results = []
requests_seen = []


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  -> " + str(detail)), flush=True)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
        ".css": "text/css", ".html": "text/html; charset=utf-8", ".json": "application/json",
    }

    def log_message(self, *a):
        pass


def serve():
    h = functools.partial(Handler, directory=ROOT)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def sha(b):
    return hashlib.sha256(b).hexdigest()


def zip_pages(path):
    """Returns [(name, bytes)] of a CBZ, after testzip()."""
    with zipfile.ZipFile(path) as z:
        bad = z.testzip()
        assert bad is None, f"CRC error in {bad}"
        return [(i.filename, z.read(i), i.compress_type) for i in z.infolist()]


def wait_idle(page, timeout=600000):
    page.wait_for_function("() => !window.__mangaMerger.state.busy", timeout=timeout)


def pick_folder(page, input_id, folder):
    page.set_input_files(f"#{input_id}", folder)
    page.wait_for_timeout(200)
    wait_idle(page)


def download(page, click_selector, timeout=600000):
    with page.expect_download(timeout=timeout) as d:
        page.click(click_selector)
    dl = d.value
    path = os.path.join(OUTDIR, dl.suggested_filename)
    dl.save_as(path)
    wait_idle(page)
    return path


def text(page, sel):
    return page.inner_text(sel)


def new_page(browser, base):
    ctx = browser.new_context(accept_downloads=True)
    page = ctx.new_page()
    page.on("request", lambda r: requests_seen.append(r.url))
    page.on("pageerror", lambda e: print("  [pageerror]", e))
    page.goto(base + "/index.html")
    page.wait_for_function("() => !!window.__mangaMerger")
    # Use the download path everywhere (the "save directly" option needs a native dialog).
    page.evaluate("""() => { for (const id of ['direct','jdirect']) { const c = document.getElementById(id); c.checked = false; c.dispatchEvent(new Event('change')); } }""")
    return page


def run(browser_name, large, headed, url=None):
    os.makedirs(OUTDIR, exist_ok=True)
    for f in os.listdir(OUTDIR):
        os.remove(os.path.join(OUTDIR, f))
    expected = json.load(open(os.path.join(FIX, "expected.json"), encoding="utf-8"))
    srv, base = serve()
    if url:
        base = url.rstrip("/")
    with sync_playwright() as p:
        if browser_name == "firefox":
            browser = p.firefox.launch(headless=not headed)
        elif browser_name == "chromium":
            browser = p.chromium.launch(headless=not headed)
        else:
            browser = p.chromium.launch(channel=browser_name, headless=not headed)
        print("Browser:", browser_name, browser.version)

        # ---------------------------------------------------------- unit tests
        page = browser.new_page()
        page.goto(base + "/tests/unit.html")
        page.wait_for_function("() => window.__results", timeout=60000)
        for r in page.evaluate("() => window.__results"):
            check("unit: " + r["name"], r["ok"], r.get("error"))
        b64 = page.evaluate("""async () => { const b = new Uint8Array(await window.__zip64sample.arrayBuffer()); let s=''; for (const x of b) s += String.fromCharCode(x); return btoa(s); }""")
        import base64
        zpath = os.path.join(OUTDIR, "zip64.zip")
        open(zpath, "wb").write(base64.b64decode(b64))
        try:
            with zipfile.ZipFile(zpath) as z:
                ok = z.testzip() is None and len(z.namelist()) == 50
                ok = ok and any(i.extra and i.extra[:2] == b"\x01\x00" for i in z.infolist())
            check("ZIP64 output readable by Python zipfile", ok)
        except Exception as e:
            check("ZIP64 output readable by Python zipfile", False, e)
        page.close()

        # ---------------------------------------------------------- full series via folder (nested Mihon tree)
        page = new_page(browser, base)
        pick_folder(page, "in-folder", SERIES)
        st = page.evaluate("""() => window.__mangaMerger.state.chapters.map(c => ({label: c.label, include: c.include, error: c.error, kind: c.kind, pages: c.pages.length}))""")
        labels = [c["label"] for c in st if c["include"]]
        check("series: chapters detected in natural/numeric order",
              labels == ["Chapter 1", "GrupoB_Chapter 2", "Chapter 3", "Chapter 4", "Chapter 5", "Chapter 6.5",
                         "Capítulo 7 ñandú", "Chapter 10", "Chapter 11", "Extra"], labels)
        check("series: Mihon _tmp folder excluded", any(c["label"] == "Chapter 9_tmp" and not c["include"] for c in st))
        check("series: cover.jpg next to chapters is not a chapter", not any(c["label"] == "Serie Prueba" for c in st))
        check("series: RAR4 and RAR5 analyzed", all(c["pages"] > 0 and not c["error"] for c in st if c["label"] in ("Chapter 4", "Chapter 5")), st)
        check("series: suggested title", page.input_value("#title") == "Serie Prueba", page.input_value("#title"))
        out = download(page, "#btn-make")
        pages = zip_pages(out)
        exp = [e["sha256"] for e in expected["series"]]
        check("single CBZ: name from title", os.path.basename(out) == "Serie Prueba.cbz", out)
        check("single CBZ: page count", len(pages) == len(exp), (len(pages), len(exp)))
        check("single CBZ: exact bytes in exact order", [sha(b) for _, b, _ in pages] == exp)
        check("single CBZ: entries stored (no recompression)", all(t == zipfile.ZIP_STORED for *_, t in pages))
        check("single CBZ: no duplicate pages", len(set(sha(b) for _, b, _ in pages)) == len(pages))
        check("single CBZ: extensions preserved", [n.rsplit('.', 1)[1] for n, _, _ in pages][:6] == ["jpg", "jpg", "jpg", "png", "png", "jpg"], [n for n, _, _ in pages][:6])
        check("single CBZ: success message shown", "verificado" in text(page, "#make-msg"), text(page, "#make-msg"))

        # ---------------------------------------------------------- cover first
        page.set_input_files("#in-cover", os.path.join(FIX, "portada.png"))
        page.wait_for_timeout(300)
        out = download(page, "#btn-make")
        pages = zip_pages(out)
        check("cover: first entry is the chosen cover, bytes unchanged", pages[0][0] == "000000.png" and sha(pages[0][1]) == expected["cover_sha256"], pages[0][0])
        check("cover: appears exactly once", sum(1 for _, b, _ in pages if sha(b) == expected["cover_sha256"]) == 1)
        check("cover: then all pages in order", [sha(b) for _, b, _ in pages[1:]] == exp)
        single_with_cover = [(n, sha(b)) for n, b, _ in pages]

        # ---------------------------------------------------------- parts + rejoin
        page.evaluate("""() => { const s = document.getElementById('part-size'); const o = new Option('test', '25000'); s.add(o); s.value = '25000'; s.dispatchEvent(new Event('change')); }""")
        page.evaluate("() => document.getElementById('parts-box').open = true")
        n_parts = page.locator("#parts-list button[data-part]").count()
        check("parts: several parts planned", n_parts >= 3, n_parts)
        part_files = []
        for i in range(1, n_parts + 1):
            part_files.append(download(page, f"#parts-list button[data-part='{i}']"))
        check("parts: file names numbered", os.path.basename(part_files[0]) == "Serie Prueba - Parte 001.cbz", part_files[0])
        all_pages = []
        covers = 0
        for i, pf in enumerate(part_files):
            ps = zip_pages(pf)
            names = [n for n, _, _ in ps]
            check(f"parts: part {i+1} has manifest as last non-image entry", names[-1] == "mangamerger-part.json")
            m = json.loads(ps[-1][1])
            check(f"parts: part {i+1} manifest index/count", m["partIndex"] == i + 1 and m["partCount"] == n_parts)
            imgs = [(n, sha(b)) for n, b, _ in ps if n != "mangamerger-part.json"]
            covers += sum(1 for n, _ in imgs if n.startswith("000000."))
            all_pages += imgs
        check("parts: cover only once (in part 1)", covers == 1)
        check("parts: concatenation equals single CBZ (names and bytes)", all_pages == single_with_cover)

        page.click("#tab-join")
        page.set_input_files("#in-jfiles", part_files[::-1])  # reversed on purpose
        wait_idle(page)
        check("join: validation ok", "partes correctas" in text(page, "#join-msg"), text(page, "#join-msg"))
        joined = download(page, "#btn-join")
        jp = [(n, sha(b)) for n, b, _ in zip_pages(joined)]
        check("join: rejoined CBZ equals direct single CBZ", jp == single_with_cover)
        check("join: no manifest left in final CBZ", not any(n.endswith(".json") for n, _ in jp))

        page.set_input_files("#in-jfiles", part_files[:-1])
        wait_idle(page)
        check("join: missing part rejected", "Faltan 1" in text(page, "#join-msg"), text(page, "#join-msg"))
        page.set_input_files("#in-jfiles", part_files + [shutil_copy(part_files[1])])
        wait_idle(page)
        check("join: duplicate part rejected", "duplicada" in text(page, "#join-msg"), text(page, "#join-msg"))
        page.set_input_files("#in-jfiles", [part_files[0], out])
        wait_idle(page)
        check("join: non-part CBZ rejected", "no es una parte" in text(page, "#join-msg"), text(page, "#join-msg"))
        # A tampered part (one page byte changed) must be refused when joining
        tampered = tamper(part_files[1])
        page.set_input_files("#in-jfiles", [part_files[0], tampered] + part_files[2:])
        wait_idle(page)
        msg = text(page, "#join-msg")
        if "partes correctas" in msg:
            page.click("#btn-join")
            wait_idle(page)
            msg = text(page, "#join-out")
        check("join: corrupted part rejected (CRC)", "CRC" in msg and "Descargar" not in msg, msg)
        page.close()

        # ---------------------------------------------------------- container ZIP import
        page = new_page(browser, base)
        page.set_input_files("#in-zip", os.path.join(FIX, "Serie Prueba.zip"))
        page.wait_for_timeout(200)
        wait_idle(page)
        out = download(page, "#btn-make")
        check("container ZIP: same pages as folder import", [sha(b) for _, b, _ in zip_pages(out)] == exp)
        page.close()

        # ---------------------------------------------------------- "save directly to disk" (streaming FileSink)
        # The native save dialog cannot be automated, so it is replaced by the browser's private
        # file system (OPFS), which exposes the same FileSystemFileHandle / createWritable API.
        if browser_name != "firefox":
            ctx = browser.new_context(accept_downloads=True)
            ctx.add_init_script("""
              window.showSaveFilePicker = async (o) => (await navigator.storage.getDirectory()).getFileHandle(o.suggestedName, { create: true });
              window.showDirectoryPicker = async () => { const r = await navigator.storage.getDirectory(); return r.getDirectoryHandle('partes', { create: true }); };
            """)
            page = ctx.new_page()
            page.on("request", lambda r: requests_seen.append(r.url))
            page.goto(base + "/index.html")
            page.wait_for_function("() => !!window.__mangaMerger")
            pick_folder(page, "in-folder", SERIES)
            page.set_input_files("#in-cover", os.path.join(FIX, "portada.png"))
            page.wait_for_timeout(300)
            page.click("#btn-make")
            wait_idle(page)
            check("direct save: verified message", "guardado" in text(page, "#make-msg"), text(page, "#make-msg"))
            read_opfs = """async (path) => { let d = await navigator.storage.getDirectory(); const parts = path.split('/');
                for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
                const f = await (await d.getFileHandle(parts.at(-1))).getFile(); const b = new Uint8Array(await f.arrayBuffer());
                let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); }"""
            import base64
            p1 = os.path.join(OUTDIR, "opfs-single.cbz")
            open(p1, "wb").write(base64.b64decode(page.evaluate(read_opfs, "Serie Prueba.cbz")))
            check("direct save: file equals download version", [(n, sha(b)) for n, b, _ in zip_pages(p1)] == single_with_cover)
            page.evaluate("""() => { const s = document.getElementById('part-size'); s.add(new Option('t', '25000')); s.value = '25000'; s.dispatchEvent(new Event('change')); document.getElementById('parts-box').open = true; }""")
            page.click("#btn-parts-all")
            wait_idle(page)
            check("direct save: all parts into a folder", "partes guardadas y verificadas" in text(page, "#make-msg"), text(page, "#make-msg"))
            names = page.evaluate("async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('partes'); const out = []; for await (const k of d.keys()) out.push(k); return out.sort(); }")
            allp = []
            for nm in names:
                pp = os.path.join(OUTDIR, "opfs-" + nm)
                open(pp, "wb").write(base64.b64decode(page.evaluate(read_opfs, "partes/" + nm)))
                allp += [(n, sha(b)) for n, b, _ in zip_pages(pp) if n != "mangamerger-part.json"]
            check("direct save: parts concatenate to single CBZ", allp == single_with_cover, names)
            ctx.close()

        # ---------------------------------------------------------- files picker with mixed archives
        page = new_page(browser, base)
        sdir = os.path.join(SERIES, "downloads", "Fuente (ES)", "Serie Prueba")
        page.set_input_files("#in-files", [os.path.join(sdir, f) for f in ["Chapter 10.cbz", "Chapter 4.cbr", "GrupoB_Chapter 2.cbz"]])
        page.wait_for_timeout(200)
        wait_idle(page)
        labels = page.evaluate("() => window.__mangaMerger.state.chapters.map(c => c.label)")
        check("files picker: sorted 2, 4, 10", labels == ["GrupoB_Chapter 2", "Chapter 4", "Chapter 10"], labels)
        # manual reorder: move first chapter down
        page.click("#list li:nth-child(1) .mv button:nth-child(2)")
        labels = page.evaluate("() => window.__mangaMerger.state.chapters.map(c => c.label)")
        check("manual reorder down", labels == ["Chapter 4", "GrupoB_Chapter 2", "Chapter 10"], labels)
        page.close()

        # ---------------------------------------------------------- bad archives
        page = new_page(browser, base)
        pick_folder(page, "in-folder", os.path.join(FIX, "Malos"))
        st = page.evaluate("() => window.__mangaMerger.state.chapters.map(c => ({label: c.label, include: c.include, error: c.error, warnings: c.warnings, pages: c.pages.length}))")
        byl = {c["label"]: c for c in st}
        for c in st:
            print("   ", c["label"], "|", c["error"] or "", "|", "; ".join(c["warnings"]))
        check("traversal: ../ entry ignored, normal page kept", byl["Chapter 1 traversal"]["pages"] == 1 and any("peligrosa" in w for w in byl["Chapter 1 traversal"]["warnings"]))
        check("truncated ZIP rejected", byl["Chapter 3 truncado"]["error"])
        check("encrypted ZIP rejected", "contraseña" in (byl["Chapter 4 cifrado"]["error"] or ""))
        check("garbage .cbz rejected", byl["Chapter 5 basura"]["error"])
        check("decompression bomb rejected", byl["Chapter 6 bomba"]["error"] and "grande" in byl["Chapter 6 bomba"]["error"])
        check("overlapping entries rejected", "solapadas" in (byl["Chapter 8 solapado"]["error"] or ""))
        check("encrypted RAR (hidden names) rejected", "contraseña" in (byl["Chapter 10 cifrado"]["error"] or ""), byl["Chapter 10 cifrado"])
        check("encrypted RAR (data only) rejected", "contraseña" in (byl["Chapter 15 cifrado datos"]["error"] or ""), byl["Chapter 15 cifrado datos"])
        check("truncated RAR5 rejected at analysis", "incompleto" in (byl["Chapter 12 rar truncado"]["error"] or ""), byl["Chapter 12 rar truncado"])
        check("truncated RAR4 rejected at analysis", "incompleto" in (byl["Chapter 14 rar4 truncado"]["error"] or ""), byl["Chapter 14 rar4 truncado"])
        # Generating with the CRC-broken / lying / fake-image chapters included must fail clearly, never succeed
        for bad in ["Chapter 2 crc", "Chapter 7 miente", "Chapter 9 falsa"]:
            if byl[bad]["error"]:
                check(f"{bad}: rejected at analysis", True)
                continue
            page.evaluate(f"""() => {{ for (const c of window.__mangaMerger.state.chapters) c.include = (c.label === {json.dumps(bad)} || c.label === 'Chapter 13 bueno') && !c.error; }}""")
            page.evaluate("() => document.getElementById('btn-make').disabled = false")
            page.click("#btn-make")
            wait_idle(page)
            m = text(page, "#make-msg")
            check(f"{bad}: generation fails with clear error, no download", "Descargar" not in m and len(m) > 10, m)
        page.close()

        # ---------------------------------------------------------- cancellation + large series
        if large:
            gdir = os.path.join(FIX, "Grande")
            page = new_page(browser, base)
            t0 = time.time()
            pick_folder(page, "in-folder", gdir)
            n = page.evaluate("() => window.__mangaMerger.state.chapters.filter(c => c.include).length")
            check("large: 500 chapters detected", n == 500, n)
            print(f"   analysis of 500 chapters: {time.time() - t0:.1f}s")
            # cancel mid-way
            page.click("#btn-make")
            page.wait_for_function("() => { const t = document.querySelector('#make .ptext').textContent; const m = t.match(/(\\d+) %/); return m && +m[1] >= 10; }", timeout=120000)
            page.click("#make .cancel")
            wait_idle(page)
            m = text(page, "#make-msg")
            check("cancel: reported as cancelled, no download link", "cancelada" in m and "Descargar" not in m, m)
            t0 = time.time()
            out = download(page, "#btn-make", timeout=900000)
            dt = time.time() - t0
            pages = zip_pages(out)
            check("large: all 6000 pages, exact bytes and order", [sha(b) for _, b, _ in pages] == expected["large"], len(pages))
            print(f"   large single CBZ: {os.path.getsize(out)/1e6:.0f} MB in {dt:.1f}s")
            mem = page.evaluate("() => performance.memory ? performance.memory.usedJSHeapSize : null")
            print(f"   JS heap after large build: {mem/1e6 if mem else 'n/a'} MB")
            os.remove(out)
            page.close()
        else:
            # cancellation on the small series: cancel immediately
            page = new_page(browser, base)
            pick_folder(page, "in-folder", SERIES)
            page.click("#btn-make")
            page.click("#make .cancel")
            wait_idle(page)
            m = text(page, "#make-msg")
            check("cancel: no successful output after cancel", "Descargar" not in m, m)
            page.close()

        browser.close()
    srv.shutdown()
    foreign = [u for u in requests_seen if not (u.startswith(base) or u.startswith("blob:") or u.startswith("data:"))]
    check("privacy: no request left the local site", not foreign, foreign[:5])
    fails = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(fails)}/{len(results)} checks passed")
    return 0 if not fails else 1


def shutil_copy(path):
    import shutil
    dst = path.replace(".cbz", " (copia).cbz")
    shutil.copy(path, dst)
    return dst


def tamper(path):
    """Flips one byte inside the first image of a part (keeps the ZIP structure intact)."""
    raw = bytearray(open(path, "rb").read())
    with zipfile.ZipFile(path) as z:
        info = z.infolist()[0]
    off = info.header_offset + 30 + len(info.filename.encode()) + len(info.extra) + 50
    raw[off] ^= 0xFF
    dst = path.replace(".cbz", " (dañada).cbz")
    open(dst, "wb").write(raw)
    return dst


if __name__ == "__main__":
    args = sys.argv[1:]
    br = args[args.index("--browser") + 1] if "--browser" in args else "chrome"
    url = args[args.index("--url") + 1] if "--url" in args else None
    sys.exit(run(br, "--large" in args, "--headed" in args, url))
