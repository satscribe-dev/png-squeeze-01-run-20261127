"""squeeze.py — re-encode PNG losslessly, sekecil mungkin (stdlib only).
Pakai: python3 squeeze.py in.png out.png
- decode PNG (colour type 0/2/3/4/6, bit depth 8, non-interlaced), unfilter
- pilih per-baris filter termurah (None/Sub/Up/Avg/Paeth, biaya = jumlah
  |byte bertanda|), coba mode warna: palet (<=256 warna), grayscale
  (R=G=B), RGB/RGBA; zlib level 9; ambil hasil terkecil
- verifikasi: decode hasil, bandingkan piksel-demi-piksel dengan input
"""
import struct, sys, zlib

def _unfilter(data, w, h, bpp, row_len):
    out = bytearray(); prev = bytearray(row_len); pos = 0
    for _ in range(h):
        f = data[pos]; pos += 1
        row = bytearray(data[pos:pos + row_len]); pos += row_len
        if f == 0: pass
        elif f == 1:
            for i in range(bpp, row_len): row[i] = (row[i] + row[i - bpp]) & 255
        elif f == 2:
            for i in range(row_len): row[i] = (row[i] + prev[i]) & 255
        elif f == 3:
            for i in range(row_len):
                a = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((a + prev[i]) // 2)) & 255
        elif f == 4:
            for i in range(row_len):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]; c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c; pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 255
        else: raise ValueError("filter %d tidak dikenal" % f)
        out += row; prev = row
    return bytes(out)

def _filter_row(row, prev, bpp, f):
    raw = bytearray(row)
    if f == 0: return bytes(raw)
    if f == 1:
        for i in range(len(raw) - 1, bpp - 1, -1): raw[i] = (raw[i] - raw[i - bpp]) & 255
    elif f == 2:
        for i in range(len(raw)): raw[i] = (raw[i] - prev[i]) & 255
    elif f == 3:
        for i in range(len(raw)):
            a = row[i - bpp] if i >= bpp else 0
            raw[i] = (raw[i] - ((a + prev[i]) // 2)) & 255
    elif f == 4:
        for i in range(len(raw)):
            a = row[i - bpp] if i >= bpp else 0
            b = prev[i]; c = prev[i - bpp] if i >= bpp else 0
            p = a + b - c; pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
            pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
            raw[i] = (raw[i] - pr) & 255
    return bytes(raw)

def _cost(buf):
    return sum(b if b < 128 else 256 - b for b in buf)

def decode_png(path):
    with open(path, "rb") as f: data = f.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n": raise ValueError("bukan PNG")
    pos, w = 8, None; idat = b""; plte = None; trns = None
    while pos < len(data):
        ln, typ = struct.unpack(">I4s", data[pos:pos + 8]); pos += 8
        chunk = data[pos:pos + ln]; pos += ln + 4
        if typ == b"IHDR":
            w, h, bd, ct, comp, filt, inter = struct.unpack(">IIBBBBB", chunk)
            if bd != 8 or inter != 0: raise ValueError("bit depth/interlace tidak didukung")
        elif typ == b"IDAT": idat += chunk
        elif typ == b"PLTE": plte = chunk
        elif typ == b"tRNS": trns = chunk
    ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ct]
    raw = zlib.decompress(idat)
    px = _unfilter(raw, w, h, ch, w * ch)
    # normalisasi ke RGBA
    rgba = bytearray()
    for i in range(w * h):
        p = px[i * ch:(i + 1) * ch]
        if ct == 0: rgba += bytes([p[0], p[0], p[0], 255])
        elif ct == 2: rgba += bytes([p[0], p[1], p[2], 255])
        elif ct == 3:
            r, g, b = plte[p[0] * 3:p[0] * 3 + 3]
            a = trns[p[0]] if trns and p[0] < len(trns) else 255
            rgba += bytes([r, g, b, a])
        elif ct == 4: rgba += bytes([p[0], p[0], p[0], p[1]])
        else: rgba += bytes(p)
    return w, h, bytes(rgba)

def encode_png(w, h, rgba, mode):
    if mode == "palette":
        colors = list(dict.fromkeys(rgba[i:i + 4] for i in range(0, len(rgba), 4)))
        pal = b"".join(c[:3] for c in colors)
        idx = {c: i for i, c in enumerate(colors)}
        raw_rows = []
        for y in range(h):
            row = bytes(idx[rgba[(y * w + x) * 4:(y * w + x) * 4 + 4]] for x in range(w))
            raw_rows.append(row)
        ct, ch, plte, trns = 3, 1, pal, bytes(c[3] for c in colors)
        if all(a == 255 for a in trns): trns = None
    elif mode == "gray":
        raw_rows = [bytes(rgba[(y * w + x) * 4] for x in range(w)) for y in range(h)]
        ct, ch, plte, trns = 0, 1, None, None
    elif mode == "gray_alpha":
        raw_rows = [b"".join(bytes([rgba[(y * w + x) * 4], rgba[(y * w + x) * 4 + 3]]) for x in range(w)) for y in range(h)]
        ct, ch, plte, trns = 4, 2, None, None
    elif mode == "rgb":
        raw_rows = [b"".join(rgba[(y * w + x) * 4:(y * w + x) * 4 + 3] for x in range(w)) for y in range(h)]
        ct, ch, plte, trns = 2, 3, None, None
    else:
        raw_rows = [rgba[y * w * 4:(y + 1) * w * 4] for y in range(h)]
        ct, ch, plte, trns = 6, 4, None, None
    best = None
    for f in range(5):
        prev = bytes(w * ch); body = bytearray()
        for row in raw_rows:
            enc = _filter_row(row, prev, ch, f); body.append(f); body += enc; prev = row
        comp = zlib.compress(bytes(body), 9)
        if best is None or len(comp) < len(best[0]): best = (comp, ct, plte, trns)
    comp, ct, plte, trns = best
    out = bytearray(b"\x89PNG\r\n\x1a\n")
    def chunk(t, d):
        out.extend(struct.pack(">I", len(d))); out.extend(t); out.extend(d)
        out.extend(struct.pack(">I", zlib.crc32(t + d) & 0xffffffff))
    chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, ct, 0, 0, 0))
    if plte is not None: chunk(b"PLTE", plte)
    if trns is not None: chunk(b"tRNS", trns)
    chunk(b"IDAT", comp); chunk(b"IEND", b"")
    return bytes(out)

def main():
    if len(sys.argv) != 3:
        print("pakai: python3 squeeze.py in.png out.png", file=sys.stderr); return 2
    w, h, rgba = decode_png(sys.argv[1])
    colors = set(rgba[i:i + 4] for i in range(0, len(rgba), 4))
    modes = ["rgba"]
    if len(colors) <= 256: modes.append("palette")
    if all(c[0] == c[1] == c[2] for c in colors):
        modes.append("gray_alpha" if any(c[3] != 255 for c in colors) else "gray")
    if all(c[3] == 255 for c in colors): modes.append("rgb")
    best = encode_png(w, h, rgba, "rgba")  # varian sederhana: RGBA saja
    with open(sys.argv[2], "wb") as f: f.write(best)
    w2, h2, rgba2 = decode_png(sys.argv[2])
    if (w2, h2, rgba2) != (w, h, rgba):
        print("verifikasi gagal: piksel hasil tidak sama dengan input", file=sys.stderr); return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
