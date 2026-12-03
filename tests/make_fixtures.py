"""Development-only helper: creates SYNTHETIC test manga (no real manga) in tests/fixtures/.

It is not part of the website. Needs Python 3 + Pillow; RAR fixtures need WinRAR's Rar.exe.
Usage: python tests/make_fixtures.py [--large]
"""
import hashlib
import io
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import zipfile

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "fixtures")
RAR = r"C:\Program Files\WinRAR\Rar.exe"


def img(label, fmt="JPEG", size=(120, 170)):
    """A tiny unique image (different pixels per label)."""
    h = hashlib.sha256(label.encode()).digest()
    im = Image.new("RGB", size, (h[0], h[1], h[2]))
    d = ImageDraw.Draw(im)
    d.text((5, 5), label[:40], fill=(255 - h[0], 255 - h[1], 255 - h[2]))
    for i in range(0, 30, 3):
        d.line((0, 40 + i * 4, size[0], 40 + h[i] % 120), fill=(h[i], h[i + 1], h[i + 2]))
    b = io.BytesIO()
    im.save(b, fmt, quality=80) if fmt == "JPEG" else im.save(b, fmt)
    return b.getvalue()


def sha(b):
    return hashlib.sha256(b).hexdigest()


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def make_zip(path, entries, method=zipfile.ZIP_DEFLATED):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with zipfile.ZipFile(path, "w", method) as z:
        for name, data in entries:
            z.writestr(name, data)


def make_rar(path, files, rar4=False, password=None, hide_names=True):
    """files: list of (name, bytes). Builds a RAR with Rar.exe from a temp folder."""
    tmp = path + "_src"
    shutil.rmtree(tmp, ignore_errors=True)
    for name, data in files:
        write(os.path.join(tmp, name), data)
    if os.path.exists(path):
        os.remove(path)
    args = [RAR, "a", "-ep1", "-r", "-idq", "-m3"]
    if rar4:
        args.append("-ma4")
    if password:
        args.append(("-hp" if hide_names else "-p") + password)
    args += [path, os.path.join(tmp, "*")]
    subprocess.run(args, check=True)
    shutil.rmtree(tmp)


def series():
    """Mihon-like nested tree with every chapter type. Returns the expected page order."""
    base = os.path.join(OUT, "Mihon", "downloads", "Fuente (ES)", "Serie Prueba")
    expected = []  # (chapter, page label, sha)

    def pages(ch, names, fmt="JPEG"):
        out = []
        for n in names:
            b = img(f"{ch}/{n}", fmt)
            out.append((n, b))
        return out

    # Chapter 1: deflated CBZ, pages 1, 2, 10 (natural order) + ComicInfo.xml (ignored)
    p = pages("ch1", ["10.jpg", "1.jpg", "2.jpg"])
    make_zip(os.path.join(base, "Chapter 1.cbz"), p + [("ComicInfo.xml", b"<ComicInfo/>")])
    expected += [("ch1", n, sha(b)) for n, b in sorted(p, key=lambda x: int(x[0].split(".")[0]))]

    # Chapter 2: stored CBZ with scanlator prefix, PNG pages with leading zeros
    p = pages("ch2", ["002.png", "001.png"], "PNG")
    make_zip(os.path.join(base, "GrupoB_Chapter 2.cbz"), p, zipfile.ZIP_STORED)
    expected += [("ch2", n, sha(b)) for n, b in sorted(p)]

    # Chapter 3: folder of images
    p = pages("ch3", ["page 2.jpg", "page 10.jpg", "page 1.jpg"])
    for n, b in p:
        write(os.path.join(base, "Chapter 3", n), b)
    expected += [("ch3", n, sha(b)) for n, b in sorted(p, key=lambda x: int(x[0].split()[1].split(".")[0]))]

    # Chapter 4: RAR5 (.cbr) and Chapter 5: RAR4 (.cbr)
    p4 = pages("ch4", ["01.jpg", "02.jpg"])
    make_rar(os.path.join(base, "Chapter 4.cbr"), p4)
    expected += [("ch4", n, sha(b)) for n, b in p4]
    p5 = pages("ch5", ["01.jpg", "02.jpg", "03.jpg"])
    make_rar(os.path.join(base, "Chapter 5.cbr"), p5, rar4=True)
    expected += [("ch5", n, sha(b)) for n, b in p5]

    # Chapter 6.5: decimal chapter, WebP pages inside a sub-folder of the archive
    p = pages("ch6.5", ["img/1.webp", "img/2.webp"], "WEBP")
    make_zip(os.path.join(base, "Chapter 6.5.cbz"), p)
    expected += [("ch6.5", n, sha(b)) for n, b in p]

    # Chapter 7: Unicode names
    p = pages("ch7", ["página 1.jpg", "página 2.jpg"])
    make_zip(os.path.join(base, "Capítulo 7 ñandú.cbz"), p)
    expected += [("ch7", n, sha(b)) for n, b in p]

    # Chapter 9_tmp: incomplete Mihon download -> excluded by default
    write(os.path.join(base, "Chapter 9_tmp", "1.jpg"), img("ch9tmp/1"))

    # Chapter 10 (2 < 10 check), Chapter 11 is a ZIP named .cbr
    p = pages("ch10", ["1.jpg", "2.jpg"])
    make_zip(os.path.join(base, "Chapter 10.cbz"), p)
    expected += [("ch10", n, sha(b)) for n, b in p]
    p = pages("ch11", ["1.jpg", "2.jpg"])
    make_zip(os.path.join(base, "Chapter 11.cbr"), p)
    expected += [("ch11", n, sha(b)) for n, b in p]

    # Extra: no number -> goes last
    p = pages("extra", ["1.jpg"])
    make_zip(os.path.join(base, "Extra.cbz"), p)
    expected += [("extra", n, sha(b)) for n, b in p]

    # cover.jpg next to the chapters: a cover candidate, not a chapter. Plus junk files.
    write(os.path.join(base, "cover.jpg"), img("serie-cover"))
    write(os.path.join(base, ".nomedia"), b"")
    write(os.path.join(base, "Thumbs.db"), b"junk")

    # A user cover to pick (PNG)
    cover = img("user-cover", "PNG", (300, 450))
    write(os.path.join(OUT, "portada.png"), cover)

    # Container ZIP of the whole manga folder (for "Importar ZIP de la carpeta")
    cz = os.path.join(OUT, "Serie Prueba.zip")
    with zipfile.ZipFile(cz, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _, files in os.walk(base):
            for f in files:
                full = os.path.join(root, f)
                z.write(full, os.path.relpath(full, os.path.dirname(base)).replace("\\", "/"))
    return expected, sha(cover)


def bad():
    """Broken and malicious archives."""
    d = os.path.join(OUT, "Malos")
    good = img("bad/ok")
    # Path traversal: the ../ entry must be ignored, the normal page kept
    make_zip(os.path.join(d, "Chapter 1 traversal.cbz"), [("../../evil.jpg", img("evil")), ("ok.jpg", good)])
    # CRC mismatch: flip a byte of stored data
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_STORED) as z:
        z.writestr("1.jpg", good)
    raw = bytearray(b.getvalue())
    raw[30 + len("1.jpg") + 100] ^= 0xFF
    write(os.path.join(d, "Chapter 2 crc.cbz"), bytes(raw))
    # Truncated archive (incomplete download)
    full = io.BytesIO()
    with zipfile.ZipFile(full, "w") as z:
        z.writestr("1.jpg", good)
    write(os.path.join(d, "Chapter 3 truncado.cbz"), full.getvalue()[: len(full.getvalue()) // 2])
    # Encrypted flag set (traditional PKWARE encryption marker)
    raw = bytearray(full.getvalue())
    raw[6] |= 1
    cd = raw.rfind(b"PK\x01\x02")
    raw[cd + 8] |= 1
    write(os.path.join(d, "Chapter 4 cifrado.cbz"), bytes(raw))
    # Not an archive at all
    write(os.path.join(d, "Chapter 5 basura.cbz"), os.urandom(5000))
    # Decompression bomb: 300 MB of zeros compressed (exceeds per-page limit)
    bomb = io.BytesIO()
    with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        with z.open("1.jpg", "w", force_zip64=True) as f:
            chunk = b"\0" * (1 << 20)
            for _ in range(300):
                f.write(chunk)
    write(os.path.join(d, "Chapter 6 bomba.cbz"), bomb.getvalue())
    # Lying sizes: declared small but inflates bigger (patch CD + local usize)
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("1.jpg", good + b"\0" * 100000)
    raw = bytearray(b.getvalue())
    struct.pack_into("<I", raw, 22, 1000)
    cd = raw.rfind(b"PK\x01\x02")
    struct.pack_into("<I", raw, cd + 24, 1000)
    write(os.path.join(d, "Chapter 7 miente.cbz"), bytes(raw))
    # Overlapping entries (classic zip bomb technique): two CD records, same data
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_STORED) as z:
        z.writestr("1.jpg", good)
        z.writestr("2.jpg", good)
    raw = bytearray(b.getvalue())
    cd2 = raw.rfind(b"PK\x01\x02")
    struct.pack_into("<I", raw, cd2 + 42, 0)
    write(os.path.join(d, "Chapter 8 solapado.cbz"), bytes(raw))
    # Not an image inside (text named .jpg)
    make_zip(os.path.join(d, "Chapter 9 falsa.cbz"), [("1.jpg", b"esto no es una imagen" * 20)])
    # Password-protected RAR and truncated RAR
    make_rar(os.path.join(d, "Chapter 10 cifrado.cbr"), [("1.jpg", good)], password="x")
    make_rar(os.path.join(d, "Chapter 11 rar.cbr"), [("1.jpg", good), ("2.jpg", img("bad/2"))])
    with open(os.path.join(d, "Chapter 11 rar.cbr"), "rb") as f:
        r = f.read()
    write(os.path.join(d, "Chapter 12 rar truncado.cbr"), r[: len(r) // 2])
    os.remove(os.path.join(d, "Chapter 11 rar.cbr"))
    make_rar(os.path.join(d, "Chapter 14 rar4.cbr"), [("1.jpg", good), ("2.jpg", img("bad/2"))], rar4=True)
    with open(os.path.join(d, "Chapter 14 rar4.cbr"), "rb") as f:
        r = f.read()
    write(os.path.join(d, "Chapter 14 rar4 truncado.cbr"), r[: len(r) - 400])
    os.remove(os.path.join(d, "Chapter 14 rar4.cbr"))
    make_rar(os.path.join(d, "Chapter 15 cifrado datos.cbr"), [("1.jpg", good)], password="x", hide_names=False)
    # A good chapter, so the folder still produces output
    make_zip(os.path.join(d, "Chapter 13 bueno.cbz"), [("1.jpg", good)])


def large(chapters=500, pages=12, page_kb=60):
    """Realistic-size series: 500 stored CBZ chapters (~360 MB). Pages are JPEG headers + noise."""
    d = os.path.join(OUT, "Grande", "Serie Grande")
    os.makedirs(d, exist_ok=True)
    rnd = random.Random(42)
    hashes = []
    for c in range(1, chapters + 1):
        entries = []
        for p in range(1, pages + 1):
            body = rnd.randbytes(page_kb * 1024)
            data = b"\xff\xd8\xff\xe0" + body
            entries.append((f"{p:03d}.jpg", data))
            hashes.append(sha(data))
        make_zip(os.path.join(d, f"Chapter {c}.cbz"), entries, zipfile.ZIP_STORED)
    return hashes


if __name__ == "__main__":
    shutil.rmtree(OUT, ignore_errors=True)
    exp, cover_sha = series()
    bad()
    info = {"series": [{"chapter": c, "page": p, "sha256": h} for c, p, h in exp], "cover_sha256": cover_sha}
    if "--large" in sys.argv:
        info["large"] = large()
    with open(os.path.join(OUT, "expected.json"), "w", encoding="utf-8") as f:
        json.dump(info, f, ensure_ascii=False, indent=1)
    print("fixtures ok:", len(exp), "series pages", "+ large" if "--large" in sys.argv else "")
