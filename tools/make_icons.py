"""Generate PWA PNG icons using only Python stdlib (zlib + struct)."""
import os
import struct
import zlib

BG = (0x0E, 0x10, 0x13, 255)       # #0E1013
CARD = (0x17, 0x1A, 0x1F, 255)     # #171A1F
BORDER = (0x26, 0x2A, 0x31, 255)   # #262A31
LIME = (0xC6, 0xF4, 0x32, 255)     # #C6F432 (турник)
ORANGE = (0xFF, 0x8A, 0x3D, 255)   # #FF8A3D (брусья)


def make_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def write_png(path: str, width: int, height: int, pixels: bytearray) -> None:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0
        raw.extend(pixels[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    png = b"\x89PNG\r\n\x1a\n" + make_chunk(b"IHDR", ihdr) + make_chunk(b"IDAT", idat) + make_chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def in_round_rect(x: float, y: float, x0: float, y0: float, x1: float, y1: float, r: float) -> bool:
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    dx = x - cx
    dy = y - cy
    return (dx * dx + dy * dy) <= (r * r)


def render_icon(size: int) -> bytearray:
    buf = bytearray(size * size * 4)
    s = float(size)

    # Outer card inset (for crisp silhouette)
    pad = s * 0.08
    radius = s * 0.20
    border_w = max(2.0, s * 0.025)

    # Stylized pull-up bar (lime horizontal bar) + dip bars / uprights (orange)
    # Upright columns
    col_w = s * 0.085
    col_top = s * 0.30
    col_bot = s * 0.72
    left_x0 = s * 0.26
    left_x1 = left_x0 + col_w
    right_x1 = s * 0.74
    right_x0 = right_x1 - col_w
    col_r = col_w * 0.45

    # Horizontal pull-up bar (slightly wider than uprights)
    bar_x0 = s * 0.17
    bar_x1 = s * 0.83
    bar_h = s * 0.085
    bar_y0 = s * 0.28
    bar_y1 = bar_y0 + bar_h
    bar_r = bar_h * 0.5

    # Two parallel dip handles extending inside from uprights at lower height
    dip_h = s * 0.072
    dip_y0 = s * 0.56
    dip_y1 = dip_y0 + dip_h
    dip_r = dip_h * 0.5
    dip_lx1 = s * 0.44
    dip_rx0 = s * 0.56

    for y in range(size):
        py = y + 0.5
        for x in range(size):
            px = x + 0.5
            color = BG

            if in_round_rect(px, py, pad, pad, s - pad, s - pad, radius):
                if in_round_rect(
                    px, py, pad + border_w, pad + border_w, s - pad - border_w, s - pad - border_w, max(0.0, radius - border_w)
                ):
                    color = CARD
                else:
                    color = BORDER

            # Draw uprights and dip handles (orange)
            if (
                in_round_rect(px, py, left_x0, col_top, left_x1, col_bot, col_r)
                or in_round_rect(px, py, right_x0, col_top, right_x1, col_bot, col_r)
                or in_round_rect(px, py, left_x0, dip_y0, dip_lx1, dip_y1, dip_r)
                or in_round_rect(px, py, dip_rx0, dip_y0, right_x1, dip_y1, dip_r)
            ):
                color = ORANGE

            # Draw top pull-up bar on top (lime)
            if in_round_rect(px, py, bar_x0, bar_y0, bar_x1, bar_y1, bar_r):
                color = LIME

            idx = (y * size + x) * 4
            buf[idx : idx + 4] = bytes(color)

    return buf


def main() -> None:
    out_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "icons")
    os.makedirs(out_dir, exist_ok=True)
    for size in (180, 192, 512):
        path = os.path.join(out_dir, f"icon-{size}.png")
        write_png(path, size, size, render_icon(size))
        print(f"Generated {path}")


if __name__ == "__main__":
    main()
