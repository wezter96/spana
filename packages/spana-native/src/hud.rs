//! Compact 5x7 ASCII bitmap font (scaled 2x) + dark bottom HUD strip & click-ring renderer.
//! Zero external font or image crate dependencies.

pub const HUD_HEIGHT: usize = 36;

/// Minimal 5x7 column-major? No — row-major: 7 rows, 5 LSBs per row (bit 4 = leftmost pixel).
fn glyph_5x7(ch: u8) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        b'A' => [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        b'B' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
        b'C' => [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
        b'D' => [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
        b'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
        b'F' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
        b'G' => [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
        b'H' => [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        b'I' => [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        b'J' => [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
        b'K' => [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
        b'L' => [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
        b'M' => [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
        b'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
        b'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        b'P' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
        b'Q' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
        b'R' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
        b'S' => [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
        b'T' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        b'U' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        b'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
        b'W' => [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
        b'X' => [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
        b'Y' => [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
        b'Z' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
        b'0' => [0b01110, 0b10011, 0b10101, 0b10101, 0b11001, 0b10001, 0b01110],
        b'1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        b'2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        b'3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        b'4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        b'5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        b'6' => [0b01110, 0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        b'7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        b'8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        b'9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
        b':' => [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
        b'.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        b',' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00100, 0b00100, 0b01000],
        b'/' => [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
        b'-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        b'_' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
        b'#' => [0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000],
        b'(' => [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
        b')' => [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
        b'[' => [0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110],
        b']' => [0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110],
        b'=' => [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
        b'+' => [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
        b'>' => [0b01000, 0b00100, 0b00010, 0b00001, 0b00010, 0b00100, 0b01000],
        b'<' => [0b00010, 0b00100, 0b01000, 0b10000, 0b01000, 0b00100, 0b00010],
        b'|' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        b'!' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100],
        b'?' => [0b01110, 0b10001, 0b00010, 0b00100, 0b00100, 0b00000, 0b00100],
        b'\'' => [0b00100, 0b00100, 0b01000, 0b00000, 0b00000, 0b00000, 0b00000],
        b'"' => [0b01010, 0b01010, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
        b' ' => [0; 7],
        _ => [0b00000, 0b00000, 0b00000, 0b01110, 0b00000, 0b00000, 0b00000],
    }
}

#[inline(always)]
fn set_pixel(buf: &mut [u8], width: usize, height: usize, x: isize, y: isize, rgba: [u8; 4]) {
    if x < 0 || y < 0 {
        return;
    }
    let ux = x as usize;
    let uy = y as usize;
    if ux >= width || uy >= height {
        return;
    }
    let idx = (uy * width + ux) * 4;
    buf[idx..idx + 4].copy_from_slice(&rgba);
}

pub fn annotate_rgba_into(
    width: u32,
    height: u32,
    src_rgba: &[u8],
    out: &mut [u8],
    label: &str,
    status_ok: bool,
    click_x: i32,
    click_y: i32,
) {
    let w = width as usize;
    let h = height as usize;
    let out_h = h + HUD_HEIGHT;
    out[..w * h * 4].copy_from_slice(&src_rgba[..w * h * 4]);

    // Optional 2px click target highlight ring inside the original frame area.
    if click_x >= 0 && click_y >= 0 && (click_x as usize) < w && (click_y as usize) < h {
        let ring = if status_ok {
            [56, 189, 248, 255]
        } else {
            [248, 81, 73, 255]
        };
        let outer_r = 16i32;
        let inner_r = 13i32;
        for dy in -outer_r..=outer_r {
            for dx in -outer_r..=outer_r {
                let d2 = dx * dx + dy * dy;
                if d2 >= inner_r * inner_r && d2 <= outer_r * outer_r {
                    set_pixel(out, w, h, (click_x + dx) as isize, (click_y + dy) as isize, ring);
                }
            }
        }
    }

    // Dark Profound-style bottom HUD strip (#111318) with 1px top border (#2b303b).
    let bg = [0x11u8, 0x13u8, 0x18u8, 0xffu8];
    let border = [0x2bu8, 0x30u8, 0x3bu8, 0xffu8];
    for x in 0..w {
        let idx = (h * w + x) * 4;
        out[idx..idx + 4].copy_from_slice(&border);
    }
    for y in (h + 1)..out_h {
        let row = y * w * 4;
        for x in 0..w {
            let idx = row + x * 4;
            out[idx..idx + 4].copy_from_slice(&bg);
        }
    }

    // Status dot at (18, h + 18), radius 5.
    let dot_color = if status_ok {
        [0x3fu8, 0xb9u8, 0x50u8, 0xffu8]
    } else {
        [0xf8u8, 0x51u8, 0x49u8, 0xffu8]
    };
    let dot_cx = 18isize;
    let dot_cy = (h + HUD_HEIGHT / 2) as isize;
    for dy in -5isize..=5 {
        for dx in -5isize..=5 {
            if dx * dx + dy * dy <= 25 {
                set_pixel(out, w, out_h, dot_cx + dx, dot_cy + dy, dot_color);
            }
        }
    }

    // Render crisp 2x scaled 5x7 glyphs (10x14 px, 2px gap = 12px advance).
    let text_color = [0xe6u8, 0xedu8, 0xf3u8, 0xffu8];
    let start_x = 34usize;
    let start_y = h + (HUD_HEIGHT - 14) / 2;
    let mut cursor_x = start_x;
    for ch in label.bytes() {
        if cursor_x + 12 >= w {
            break;
        }
        let rows = glyph_5x7(ch);
        for (ry, bits) in rows.iter().enumerate() {
            for rx in 0..5usize {
                if (bits & (1u8 << (4 - rx))) != 0 {
                    let px = (cursor_x + rx * 2) as isize;
                    let py = (start_y + ry * 2) as isize;
                    set_pixel(out, w, out_h, px, py, text_color);
                    set_pixel(out, w, out_h, px + 1, py, text_color);
                    set_pixel(out, w, out_h, px, py + 1, text_color);
                    set_pixel(out, w, out_h, px + 1, py + 1, text_color);
                }
            }
        }
        cursor_x += 12;
    }
}

pub fn annotate_rgba(
    width: u32,
    height: u32,
    src_rgba: &[u8],
    label: &str,
    status_ok: bool,
    click_x: i32,
    click_y: i32,
) -> (u32, u32, Vec<u8>) {
    let out_h = (height as usize) + HUD_HEIGHT;
    let mut out = vec![0u8; (width as usize) * out_h * 4];
    annotate_rgba_into(width, height, src_rgba, &mut out, label, status_ok, click_x, click_y);
    (width, out_h as u32, out)
}
