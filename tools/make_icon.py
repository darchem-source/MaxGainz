#!/usr/bin/env python3
"""Draws the Max Gainz app icon (a ring around a barbell, Nocturne colours) and writes
icon.png (1024), icon-512.png and icon-192.png, then refreshes the two 180 px copies that
index.html embeds (apple-touch-icon and the sign-in screen image).

Pure standard library: shapes are drawn from their distance to each pixel, so edges are
smooth at every size. Usage: python3 tools/make_icon.py"""
import math, os, re, struct, zlib, base64

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG, ACCENT, INK = (0x16, 0x18, 0x26), (0x91, 0x84, 0xd9), (0xe9, 0xe9, 0xed)
RING_R, RING_W, BAR_W = 0.335, 0.026, 0.028
# barbell: bar, two inner plates, two outer plates (segments in 0..1 space, centre 0.5)
SEGS = [((0.325, 0.5), (0.675, 0.5)),
        ((0.397, 0.405), (0.397, 0.595)), ((0.603, 0.405), (0.603, 0.595)),
        ((0.349, 0.443), (0.349, 0.557)), ((0.651, 0.443), (0.651, 0.557))]

def seg_dist(px, py, a, b):
    ax, ay = a; bx, by = b
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)

def mix(c, d, a): return tuple(c[i] + (d[i] - c[i]) * a for i in range(3))

def render(size):
    rows = []
    for y in range(size):
        row = bytearray([0])
        v = (y + 0.5) / size
        for x in range(size):
            u = (x + 0.5) / size
            col = mix(BG, ACCENT, max(0.0, 0.17 * (1 - math.hypot(u - 0.5, v - 0.47) / 0.6)))   # soft glow
            d = abs(math.hypot(u - 0.5, v - 0.5) - RING_R) - RING_W / 2                          # ring
            col = mix(col, ACCENT, 0.30 * math.exp(-(max(d, 0.0) / 0.028) ** 2))                 # its halo
            col = mix(col, ACCENT, max(0.0, min(1.0, 0.5 - d * size)))
            db = min(seg_dist(u, v, a, b) for a, b in SEGS) - BAR_W / 2                          # barbell
            col = mix(col, INK, max(0.0, min(1.0, 0.5 - db * size)))
            row += bytes(int(round(c)) for c in col)
        rows.append(bytes(row))
    def chunk(tag, data): return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(b''.join(rows), 9)) + chunk(b'IEND', b''))

def main():
    for name, size in (('icon.png', 1024), ('icon-512.png', 512), ('icon-192.png', 192)):
        # write beside the target, then swap it in: a synced folder can stall on a direct overwrite
        dst = os.path.join(ROOT, name); tmp = dst + '.new'
        with open(tmp, 'wb') as f: f.write(render(size))
        os.replace(tmp, dst); print('wrote', name)
    uri = 'data:image/png;base64,' + base64.b64encode(render(180)).decode()
    p = os.path.join(ROOT, 'index.html'); html = open(p, encoding='utf-8').read()
    pat = re.compile(r'(<link rel="apple-touch-icon" href="|<div class="splash-logo">\s*<img src=")data:image/png;base64,[A-Za-z0-9+/=]+')
    html, n = pat.subn(lambda m: m.group(1) + uri, html)
    if n != 2: raise SystemExit(f'expected 2 embedded icons in index.html, found {n}')
    open(p, 'w', encoding='utf-8').write(html); print('refreshed 2 embedded icons in index.html')

if __name__ == '__main__': main()
