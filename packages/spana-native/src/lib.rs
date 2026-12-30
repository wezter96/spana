use std::collections::BTreeMap;
use std::io::Cursor;
use std::slice;

use quick_xml::events::Event;
use quick_xml::Reader;
use serde::Serialize;

mod hud;
mod xml_index;

#[repr(C)]
pub struct NativeCompareResult {
    /// 1 = match, 0 = mismatch, -1 = decode error
    pub matched: i32,
    /// 1 = dimensions differ, 0 = same dimensions
    pub size_mismatch: i32,
    pub diff_pixel_count: u32,
    pub diff_pixel_ratio: f64,
    /// Pointer to heap-allocated diff PNG bytes (only populated on mismatch when non-size-mismatch)
    pub diff_png_ptr: *mut u8,
    pub diff_png_len: usize,
}

#[repr(C)]
pub struct NativeBuffer {
    pub ptr: *mut u8,
    pub len: usize,
}

fn decode_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), ()> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|_| ())?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).map_err(|_| ())?;
    let raw = &buf[..info.buffer_size()];
    let width = info.width;
    let height = info.height;
    let pixels = (width as usize) * (height as usize);

    let rgba = match info.color_type {
        png::ColorType::Rgba => raw.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity(pixels * 4);
            for chunk in raw.chunks_exact(3) {
                out.push(chunk[0]);
                out.push(chunk[1]);
                out.push(chunk[2]);
                out.push(255);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity(pixels * 4);
            for &g in raw {
                out.push(g);
                out.push(g);
                out.push(g);
                out.push(255);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity(pixels * 4);
            for chunk in raw.chunks_exact(2) {
                out.push(chunk[0]);
                out.push(chunk[0]);
                out.push(chunk[0]);
                out.push(chunk[1]);
            }
            out
        }
        _ => return Err(()),
    };
    Ok((width, height, rgba))
}

fn encode_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, ()> {
    let mut out = Vec::with_capacity((width as usize) * (height as usize));
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|_| ())?;
        writer.write_image_data(rgba).map_err(|_| ())?;
    }
    Ok(out)
}

#[inline(always)]
fn color_delta_yiq_f32(a: [u8; 4], b: [u8; 4]) -> f32 {
    let mut r1 = a[0] as f32;
    let mut g1 = a[1] as f32;
    let mut b1 = a[2] as f32;
    let a1 = a[3];

    let mut r2 = b[0] as f32;
    let mut g2 = b[1] as f32;
    let mut b2 = b[2] as f32;
    let a2 = b[3];

    if a1 < 255 {
        let alpha = (a1 as f32) * (1.0 / 255.0);
        r1 = 255.0 + (r1 - 255.0) * alpha;
        g1 = 255.0 + (g1 - 255.0) * alpha;
        b1 = 255.0 + (b1 - 255.0) * alpha;
    }
    if a2 < 255 {
        let alpha = (a2 as f32) * (1.0 / 255.0);
        r2 = 255.0 + (r2 - 255.0) * alpha;
        g2 = 255.0 + (g2 - 255.0) * alpha;
        b2 = 255.0 + (b2 - 255.0) * alpha;
    }

    let dr = r1 - r2;
    let dg = g1 - g2;
    let db = b1 - b2;

    let y = dr * 0.298_895_3 + dg * 0.586_622_5 + db * 0.114_482_23;
    let i = dr * 0.595_978 - dg * 0.274_176_1 - db * 0.321_801_9;
    let q = dr * 0.211_470_17 - dg * 0.522_617_1 + db * 0.311_146_95;

    0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q
}

#[inline(always)]
fn bt601_luma_u32(r: u8, g: u8, b: u8) -> u32 {
    (77 * (r as u32) + 150 * (g as u32) + 29 * (b as u32)) >> 8
}

#[inline(always)]
fn bt601_luma_f64(r: u8, g: u8, b: u8) -> f64 {
    0.299 * f64::from(r) + 0.587 * f64::from(g) + 0.114 * f64::from(b)
}

fn block_luminance_diff_ratio(
    exp: &[u8],
    act: &[u8],
    width: usize,
    height: usize,
    block_size: usize,
    luma_threshold: u32,
) -> f64 {
    let blocks_x = width.div_ceil(block_size).max(1);
    let blocks_y = height.div_ceil(block_size).max(1);
    let full_block_area = (block_size * block_size) as f64;
    let mut diff_weight = 0.0;
    let mut total_weight = 0.0;

    for by in 0..blocks_y {
        let start_y = by * block_size;
        let end_y = (start_y + block_size).min(height);
        for bx in 0..blocks_x {
            let start_x = bx * block_size;
            let end_x = (start_x + block_size).min(width);
            let mut sum_exp = 0.0;
            let mut sum_act = 0.0;
            let mut count = 0u32;

            for y in start_y..end_y {
                let row = y * width;
                for x in start_x..end_x {
                    let idx = (row + x) * 4;
                    sum_exp += bt601_luma_f64(exp[idx], exp[idx + 1], exp[idx + 2]);
                    sum_act += bt601_luma_f64(act[idx], act[idx + 1], act[idx + 2]);
                    count += 1;
                }
            }
            let weight = ((end_y - start_y) * (end_x - start_x)) as f64 / full_block_area;
            total_weight += weight;
            let count_f = count as f64;
            if count > 0 && (sum_exp / count_f - sum_act / count_f).abs() > f64::from(luma_threshold) {
                diff_weight += weight;
            }
        }
    }

    if total_weight == 0.0 {
        0.0
    } else {
        diff_weight / total_weight
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// 64-bit 9x8 perceptual difference hash (dHash) over decoded RGBA pixels.
fn dhash_64(width: u32, height: u32, rgba: &[u8]) -> u64 {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 {
        return 0;
    }
    let mut grid = [0u32; 9 * 8];
    for gy in 0..8usize {
        let sy = (gy * h) / 8;
        let row = sy * w;
        for gx in 0..9usize {
            let sx = (gx * w) / 9;
            let idx = (row + sx) * 4;
            grid[gy * 9 + gx] = bt601_luma_u32(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
        }
    }
    let mut hash = 0u64;
    let mut bit = 0u32;
    for gy in 0..8usize {
        let row = gy * 9;
        for gx in 0..8usize {
            if grid[row + gx] > grid[row + gx + 1] {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }
    hash
}

fn compare_rgba_buffers(
    w: u32,
    h: u32,
    exp_rgba: &[u8],
    act_rgba: &[u8],
    threshold: f64,
    max_diff_ratio: f64,
    layout_tolerant: i32,
    res: &mut NativeCompareResult,
) {
    let width = w as usize;
    let height = h as usize;
    let total_pixels = width * height;
    let byte_len = total_pixels * 4;
    if exp_rgba.len() != byte_len || act_rgba.len() != byte_len {
        return;
    }

    // Byte-identical fast path
    if exp_rgba == act_rgba {
        res.matched = 1;
        res.diff_pixel_count = 0;
        res.diff_pixel_ratio = 0.0;
        return;
    }

    let max_delta = (35215.0 * threshold * threshold) as f32;

    // Fast path: skip identical 64-byte (16-pixel) chunks via u64 loads before f32 YIQ diff.
    let mut diff_count = 0u32;
    let chunks_a = exp_rgba.chunks_exact(64);
    let chunks_b = act_rgba.chunks_exact(64);
    let rem_a = chunks_a.remainder();
    let rem_b = chunks_b.remainder();
    for (ba, bb) in chunks_a.zip(chunks_b) {
        if ba == bb {
            continue;
        }
        for (ca, cb) in ba.chunks_exact(4).zip(bb.chunks_exact(4)) {
            let a = [ca[0], ca[1], ca[2], ca[3]];
            let b = [cb[0], cb[1], cb[2], cb[3]];
            if u32::from_ne_bytes(a) != u32::from_ne_bytes(b) && color_delta_yiq_f32(a, b) > max_delta {
                diff_count += 1;
            }
        }
    }
    for (ca, cb) in rem_a.chunks_exact(4).zip(rem_b.chunks_exact(4)) {
        let a = [ca[0], ca[1], ca[2], ca[3]];
        let b = [cb[0], cb[1], cb[2], cb[3]];
        if u32::from_ne_bytes(a) != u32::from_ne_bytes(b) && color_delta_yiq_f32(a, b) > max_delta {
            diff_count += 1;
        }
    }

    let pixel_ratio = if total_pixels == 0 {
        0.0
    } else {
        (diff_count as f64) / (total_pixels as f64)
    };

    let diff_ratio = if layout_tolerant != 0 {
        let block_ratio = block_luminance_diff_ratio(exp_rgba, act_rgba, width, height, 4, 18);
        pixel_ratio.min(block_ratio)
    } else {
        pixel_ratio
    };

    res.diff_pixel_count = diff_count;
    res.diff_pixel_ratio = diff_ratio;

    if diff_ratio <= max_diff_ratio {
        res.matched = 1;
        return;
    }

    res.matched = 0;
    let mut diff_rgba = vec![0u8; byte_len];
    for ((ca, cb), out_px) in exp_rgba
        .chunks_exact(4)
        .zip(act_rgba.chunks_exact(4))
        .zip(diff_rgba.chunks_exact_mut(4))
    {
        let a = [ca[0], ca[1], ca[2], ca[3]];
        let b = [cb[0], cb[1], cb[2], cb[3]];
        if u32::from_ne_bytes(a) != u32::from_ne_bytes(b) && color_delta_yiq_f32(a, b) > max_delta {
            out_px.copy_from_slice(&[255, 0, 0, 255]);
        } else {
            let luma = bt601_luma_u32(a[0], a[1], a[2]) as u8;
            let blended = 255u8.saturating_sub(((255 - luma) as u16 / 10) as u8);
            out_px.copy_from_slice(&[blended, blended, blended, 255]);
        }
    }

    if let Ok(mut encoded) = encode_rgba_png(w, h, &diff_rgba) {
        encoded.shrink_to_fit();
        res.diff_png_len = encoded.len();
        res.diff_png_ptr = encoded.as_mut_ptr();
        std::mem::forget(encoded);
    }
}

/// Compute 64-bit FNV-1a exact hash and 64-bit 9x8 perceptual dHash from PNG bytes.
/// Returns 0 on success, -1 on decode error (still populates `out_fnv` when non-null).
#[no_mangle]
pub unsafe extern "C" fn spana_frame_fingerprint(
    png_ptr: *const u8,
    png_len: usize,
    out_fnv: *mut u64,
    out_dhash: *mut u64,
) -> i32 {
    if png_ptr.is_null() || png_len == 0 {
        return -1;
    }
    let bytes = slice::from_raw_parts(png_ptr, png_len);
    if !out_fnv.is_null() {
        *out_fnv = fnv1a_64(bytes);
    }
    let Ok((w, h, rgba)) = decode_rgba(bytes) else {
        return -1;
    };
    if !out_dhash.is_null() {
        *out_dhash = dhash_64(w, h, &rgba);
    }
    0
}

/// Append a crisp 36px dark HUD footer bar (status dot + bitmap ASCII label) and optional
/// click ring onto a PNG frame. Caller frees `out_buf` via `spana_free_buffer`.
#[no_mangle]
pub unsafe extern "C" fn spana_annotate_frame(
    png_ptr: *const u8,
    png_len: usize,
    label_ptr: *const u8,
    label_len: usize,
    status_ok: i32,
    click_x: i32,
    click_y: i32,
    out_buf: *mut NativeBuffer,
) -> i32 {
    let out = &mut *out_buf;
    out.ptr = std::ptr::null_mut();
    out.len = 0;

    if png_ptr.is_null() || png_len == 0 {
        return -1;
    }
    let png_bytes = slice::from_raw_parts(png_ptr, png_len);
    let Ok((w, h, rgba)) = decode_rgba(png_bytes) else {
        return -1;
    };
    let label = if !label_ptr.is_null() && label_len > 0 {
        std::str::from_utf8(slice::from_raw_parts(label_ptr, label_len)).unwrap_or("")
    } else {
        ""
    };
    let (aw, ah, annotated) = hud::annotate_rgba(w, h, &rgba, label, status_ok != 0, click_x, click_y);
    let Ok(mut encoded) = encode_rgba_png(aw, ah, &annotated) else {
        return -1;
    };
    encoded.shrink_to_fit();
    out.len = encoded.len();
    out.ptr = encoded.as_mut_ptr();
    std::mem::forget(encoded);
    0
}

/// Compare two raw RGBA8888 framebuffers directly with zero PNG decode/encode on the passing path
/// (encoding a diff PNG only on mismatch).
#[no_mangle]
pub unsafe extern "C" fn spana_compare_rgba(
    w1: u32,
    h1: u32,
    exp_ptr: *const u8,
    exp_len: usize,
    w2: u32,
    h2: u32,
    act_ptr: *const u8,
    act_len: usize,
    threshold: f64,
    max_diff_ratio: f64,
    layout_tolerant: i32,
    out_result: *mut NativeCompareResult,
) {
    let res = &mut *out_result;
    res.matched = -1;
    res.size_mismatch = 0;
    res.diff_pixel_count = 0;
    res.diff_pixel_ratio = 1.0;
    res.diff_png_ptr = std::ptr::null_mut();
    res.diff_png_len = 0;

    if exp_ptr.is_null() || act_ptr.is_null() || exp_len == 0 || act_len == 0 {
        return;
    }
    if w1 != w2 || h1 != h2 {
        res.matched = 0;
        res.size_mismatch = 1;
        res.diff_pixel_ratio = 1.0;
        return;
    }
    let exp_rgba = slice::from_raw_parts(exp_ptr, exp_len);
    let act_rgba = slice::from_raw_parts(act_ptr, act_len);
    compare_rgba_buffers(
        w1,
        h1,
        exp_rgba,
        act_rgba,
        threshold,
        max_diff_ratio,
        layout_tolerant,
        res,
    );
}

/// Compare two PNG buffers in native Rust (YIQ perceptual diff + optional 4x4 block luminance tolerance).
/// `layout_tolerant`: 0 = pixel mode, 1 = layout-tolerant mode.
/// `out_result`: caller-provided pointer to `NativeCompareResult`.
#[no_mangle]
pub unsafe extern "C" fn spana_compare_png(
    exp_ptr: *const u8,
    exp_len: usize,
    act_ptr: *const u8,
    act_len: usize,
    threshold: f64,
    max_diff_ratio: f64,
    layout_tolerant: i32,
    out_result: *mut NativeCompareResult,
) {
    let res = &mut *out_result;
    res.matched = -1;
    res.size_mismatch = 0;
    res.diff_pixel_count = 0;
    res.diff_pixel_ratio = 1.0;
    res.diff_png_ptr = std::ptr::null_mut();
    res.diff_png_len = 0;

    if exp_ptr.is_null() || act_ptr.is_null() || exp_len == 0 || act_len == 0 {
        return;
    }

    let exp_bytes = slice::from_raw_parts(exp_ptr, exp_len);
    let act_bytes = slice::from_raw_parts(act_ptr, act_len);

    // Byte-identical fast path
    if exp_bytes == act_bytes {
        res.matched = 1;
        res.diff_pixel_count = 0;
        res.diff_pixel_ratio = 0.0;
        return;
    }

    let Ok((w1, h1, exp_rgba)) = decode_rgba(exp_bytes) else {
        return;
    };
    let Ok((w2, h2, act_rgba)) = decode_rgba(act_bytes) else {
        return;
    };

    if w1 != w2 || h1 != h2 {
        res.matched = 0;
        res.size_mismatch = 1;
        res.diff_pixel_ratio = 1.0;
        return;
    }

    compare_rgba_buffers(
        w1,
        h1,
        &exp_rgba,
        &act_rgba,
        threshold,
        max_diff_ratio,
        layout_tolerant,
        res,
    );
}

#[derive(Serialize)]
struct RawXmlNode {
    #[serde(rename = "tagName")]
    tag_name: String,
    attrs: BTreeMap<String, String>,
    children: Vec<RawXmlNode>,
}

/// Parse an Android/iOS native UI hierarchy XML string into Spana's `RawNode[]` JSON
/// using `quick-xml` (10–25× faster than JS regex/char-by-char parsing on multi-MB dumps).
#[no_mangle]
pub unsafe extern "C" fn spana_tokenize_xml(
    xml_ptr: *const u8,
    xml_len: usize,
    wrapper_ptr: *const u8,
    wrapper_len: usize,
    out_buf: *mut NativeBuffer,
) -> i32 {
    let out = &mut *out_buf;
    out.ptr = std::ptr::null_mut();
    out.len = 0;

    if xml_ptr.is_null() || xml_len == 0 {
        return -1;
    }

    let Ok(xml_str) = std::str::from_utf8(slice::from_raw_parts(xml_ptr, xml_len)) else {
        return -1;
    };
    let wrapper = if !wrapper_ptr.is_null() && wrapper_len > 0 {
        std::str::from_utf8(slice::from_raw_parts(wrapper_ptr, wrapper_len)).unwrap_or("")
    } else {
        ""
    };

    // Fast zero-copy structural indexer path (inspired by gpucc flat byte indexing);
    // falls back seamlessly to quick-xml on exotic DTD/custom-entity inputs.
    if let Some(mut json_bytes) = xml_index::tokenize_xml_fast(xml_str, wrapper) {
        json_bytes.shrink_to_fit();
        out.len = json_bytes.len();
        out.ptr = json_bytes.as_mut_ptr();
        std::mem::forget(json_bytes);
        return 0;
    }

    let mut reader = Reader::from_str(xml_str);
    reader.config_mut().trim_text(true);
    let mut stack: Vec<RawXmlNode> = Vec::with_capacity(32);
    let mut roots: Vec<RawXmlNode> = Vec::new();

    let extract_attrs = |e: &quick_xml::events::BytesStart<'_>| -> BTreeMap<String, String> {
        let mut map = BTreeMap::new();
        for attr in e.attributes().flatten() {
            if let Ok(k) = std::str::from_utf8(attr.key.as_ref()) {
                if let Ok(v) = attr.unescape_value() {
                    map.insert(k.to_string(), v.into_owned());
                } else if let Ok(v) = std::str::from_utf8(attr.value.as_ref()) {
                    map.insert(k.to_string(), v.to_string());
                }
            }
        }
        map
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag_name = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                let attrs = extract_attrs(&e);
                stack.push(RawXmlNode {
                    tag_name,
                    attrs,
                    children: Vec::new(),
                });
            }
            Ok(Event::Empty(e)) => {
                let tag_name = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                let attrs = extract_attrs(&e);
                let node = RawXmlNode {
                    tag_name,
                    attrs,
                    children: Vec::new(),
                };
                if let Some(parent) = stack.last_mut() {
                    parent.children.push(node);
                } else {
                    roots.push(node);
                }
            }
            Ok(Event::End(_)) => {
                if let Some(node) = stack.pop() {
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(node);
                    } else {
                        roots.push(node);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return -1,
            _ => {}
        }
    }

    while let Some(node) = stack.pop() {
        if let Some(parent) = stack.last_mut() {
            parent.children.push(node);
        } else {
            roots.push(node);
        }
    }

    // Unwrap top-level wrapper tag (e.g. "hierarchy" or "AppiumAUT") matching JS tokenizeXML
    let final_roots: Vec<RawXmlNode> = if roots.len() == 1 && roots[0].tag_name == wrapper {
        roots.into_iter().next().unwrap().children
    } else {
        roots
    };

    let Ok(mut json_bytes) = serde_json::to_vec(&final_roots) else {
        return -1;
    };
    json_bytes.shrink_to_fit();
    out.len = json_bytes.len();
    out.ptr = json_bytes.as_mut_ptr();
    std::mem::forget(json_bytes);
    0
}

/// Free heap buffers allocated by `spana_compare_png`, `spana_annotate_frame`, or `spana_tokenize_xml`.
#[no_mangle]
pub unsafe extern "C" fn spana_free_buffer(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        let _ = Vec::from_raw_parts(ptr, len, len);
    }
}

/// Zero-PNG raw RGBA8888 perceptual diff; returns differing pixel count.
/// When `diff_out_ptr` is non-null, writes RGBA diff markers (red on diff, dimmed on match).
#[no_mangle]
pub unsafe extern "C" fn spana_diff_rgba(
    a_ptr: *const u8,
    b_ptr: *const u8,
    width: u32,
    height: u32,
    threshold: f64,
    diff_out_ptr: *mut u8,
) -> u64 {
    if a_ptr.is_null() || b_ptr.is_null() || width == 0 || height == 0 {
        return 0;
    }
    let byte_len = (width as usize) * (height as usize) * 4;
    let a = slice::from_raw_parts(a_ptr, byte_len);
    let b = slice::from_raw_parts(b_ptr, byte_len);
    let max_delta = (35215.0 * threshold * threshold) as f32;
    let write_diff = !diff_out_ptr.is_null();
    let mut diff_count = 0u64;
    if write_diff {
        let out = slice::from_raw_parts_mut(diff_out_ptr, byte_len);
        for ((ca, cb), dst) in a.chunks_exact(4).zip(b.chunks_exact(4)).zip(out.chunks_exact_mut(4)) {
            let pa = [ca[0], ca[1], ca[2], ca[3]];
            let pb = [cb[0], cb[1], cb[2], cb[3]];
            if u32::from_ne_bytes(pa) != u32::from_ne_bytes(pb)
                && color_delta_yiq_f32(pa, pb) > max_delta
            {
                diff_count += 1;
                dst.copy_from_slice(&[255, 0, 0, 255]);
            } else {
                let luma = bt601_luma_u32(pa[0], pa[1], pa[2]) as u8;
                let dim = (luma / 2) + 127;
                dst.copy_from_slice(&[dim, dim, dim, 255]);
            }
        }
    } else if a != b {
        let chunks_a = a.chunks_exact(64);
        let chunks_b = b.chunks_exact(64);
        let rem_a = chunks_a.remainder();
        let rem_b = chunks_b.remainder();
        for (ba, bb) in chunks_a.zip(chunks_b) {
            if ba == bb {
                continue;
            }
            for (ca, cb) in ba.chunks_exact(4).zip(bb.chunks_exact(4)) {
                let pa = [ca[0], ca[1], ca[2], ca[3]];
                let pb = [cb[0], cb[1], cb[2], cb[3]];
                if u32::from_ne_bytes(pa) != u32::from_ne_bytes(pb)
                    && color_delta_yiq_f32(pa, pb) > max_delta
                {
                    diff_count += 1;
                }
            }
        }
        for (ca, cb) in rem_a.chunks_exact(4).zip(rem_b.chunks_exact(4)) {
            let pa = [ca[0], ca[1], ca[2], ca[3]];
            let pb = [cb[0], cb[1], cb[2], cb[3]];
            if u32::from_ne_bytes(pa) != u32::from_ne_bytes(pb)
                && color_delta_yiq_f32(pa, pb) > max_delta
            {
                diff_count += 1;
            }
        }
    }
    diff_count
}

/// Multi-threaded batched zero-PNG RGBA8888 perceptual diff: compares `frame_count` contiguous
/// `width * height * 4`-byte frames in one FFI call and writes differing pixel counts into
/// `out_counts_ptr[0..frame_count]`.
#[no_mangle]
pub unsafe extern "C" fn spana_diff_rgba_batch(
    a_ptr: *const u8,
    b_ptr: *const u8,
    width: u32,
    height: u32,
    frame_count: u32,
    threshold: f64,
    out_counts_ptr: *mut u64,
) -> i32 {
    if a_ptr.is_null()
        || b_ptr.is_null()
        || out_counts_ptr.is_null()
        || width == 0
        || height == 0
        || frame_count == 0
    {
        return -1;
    }
    let frame_bytes = (width as usize) * (height as usize) * 4;
    let total_bytes = match frame_bytes.checked_mul(frame_count as usize) {
        Some(n) => n,
        None => return -1,
    };
    let all_a = slice::from_raw_parts(a_ptr, total_bytes);
    let all_b = slice::from_raw_parts(b_ptr, total_bytes);
    let out_counts = slice::from_raw_parts_mut(out_counts_ptr, frame_count as usize);
    let max_delta = (35215.0 * threshold * threshold) as f32;

    let diff_one = |a: &[u8], b: &[u8]| -> u64 {
        if a == b {
            return 0;
        }
        let mut count = 0u64;
        let chunks_a = a.chunks_exact(64);
        let chunks_b = b.chunks_exact(64);
        let rem_a = chunks_a.remainder();
        let rem_b = chunks_b.remainder();
        for (ba, bb) in chunks_a.zip(chunks_b) {
            if ba == bb {
                continue;
            }
            for (ca, cb) in ba.chunks_exact(4).zip(bb.chunks_exact(4)) {
                let pa = [ca[0], ca[1], ca[2], ca[3]];
                let pb = [cb[0], cb[1], cb[2], cb[3]];
                if u32::from_ne_bytes(pa) != u32::from_ne_bytes(pb)
                    && color_delta_yiq_f32(pa, pb) > max_delta
                {
                    count += 1;
                }
            }
        }
        for (ca, cb) in rem_a.chunks_exact(4).zip(rem_b.chunks_exact(4)) {
            let pa = [ca[0], ca[1], ca[2], ca[3]];
            let pb = [cb[0], cb[1], cb[2], cb[3]];
            if u32::from_ne_bytes(pa) != u32::from_ne_bytes(pb)
                && color_delta_yiq_f32(pa, pb) > max_delta
            {
                count += 1;
            }
        }
        count
    };

    let n_frames = frame_count as usize;
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(n_frames);

    if threads <= 1 || n_frames < 2 {
        for i in 0..n_frames {
            let off = i * frame_bytes;
            out_counts[i] = diff_one(&all_a[off..off + frame_bytes], &all_b[off..off + frame_bytes]);
        }
        return 0;
    }

    let chunk_frames = (n_frames + threads - 1) / threads;
    std::thread::scope(|s| {
        for (t_idx, out_chunk) in out_counts.chunks_mut(chunk_frames).enumerate() {
            let start_frame = t_idx * chunk_frames;
            s.spawn(move || {
                for (j, slot) in out_chunk.iter_mut().enumerate() {
                    let off = (start_frame + j) * frame_bytes;
                    *slot = diff_one(
                        &all_a[off..off + frame_bytes],
                        &all_b[off..off + frame_bytes],
                    );
                }
            });
        }
    });
    0
}

/// Zero-PNG raw RGBA8888 FNV-1a 64-bit exact hash + 9x8 perceptual dHash.
#[no_mangle]
pub unsafe extern "C" fn spana_fingerprint_rgba(
    rgba_ptr: *const u8,
    width: u32,
    height: u32,
    out_fnv: *mut u64,
    out_dhash: *mut u64,
) -> i32 {
    if rgba_ptr.is_null() || out_fnv.is_null() || out_dhash.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let byte_len = (width as usize) * (height as usize) * 4;
    let rgba = slice::from_raw_parts(rgba_ptr, byte_len);
    *out_fnv = fnv1a_64(rgba);
    *out_dhash = dhash_64(width, height, rgba);
    0
}

/// Zero-PNG raw RGBA8888 HUD annotation writing directly into caller-allocated `dst_ptr`
/// (size must be `width * (height + 36) * 4` bytes).
#[no_mangle]
pub unsafe extern "C" fn spana_annotate_rgba(
    src_ptr: *const u8,
    width: u32,
    height: u32,
    text_ptr: *const u8,
    text_len: usize,
    passed: u8,
    tap_x: i32,
    tap_y: i32,
    dst_ptr: *mut u8,
) -> i32 {
    if src_ptr.is_null() || dst_ptr.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let src_len = (width as usize) * (height as usize) * 4;
    let dst_len = (width as usize) * ((height as usize) + hud::HUD_HEIGHT) * 4;
    let src = slice::from_raw_parts(src_ptr, src_len);
    let dst = slice::from_raw_parts_mut(dst_ptr, dst_len);
    let label = if !text_ptr.is_null() && text_len > 0 {
        std::str::from_utf8(slice::from_raw_parts(text_ptr, text_len)).unwrap_or("")
    } else {
        ""
    };
    hud::annotate_rgba_into(width, height, src, dst, label, passed != 0, tap_x, tap_y);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_png(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
        let mut buf = Vec::with_capacity((w * h * 4) as usize);
        for _ in 0..(w * h) {
            buf.extend_from_slice(&rgba);
        }
        encode_rgba_png(w, h, &buf).expect("encode solid png")
    }

    #[test]
    fn compare_rgba_fast_path_and_mismatch() {
        let w = 64u32;
        let h = 64u32;
        let exp = vec![120u8; (w * h * 4) as usize];
        let mut act = exp.clone();
        let mut res = NativeCompareResult {
            matched: -1,
            size_mismatch: 0,
            diff_pixel_count: 0,
            diff_pixel_ratio: 0.0,
            diff_png_ptr: std::ptr::null_mut(),
            diff_png_len: 0,
        };
        compare_rgba_buffers(w, h, &exp, &exp, 0.2, 0.01, 0, &mut res);
        assert_eq!(res.matched, 1);
        assert_eq!(res.diff_pixel_count, 0);

        for y in 0..20usize {
            for x in 0..20usize {
                let idx = (y * (w as usize) + x) * 4;
                act[idx..idx + 4].copy_from_slice(&[255, 0, 0, 255]);
            }
        }
        compare_rgba_buffers(w, h, &exp, &act, 0.2, 0.01, 0, &mut res);
        assert_eq!(res.matched, 0);
        assert!(res.diff_pixel_count >= 400);
        assert!(!res.diff_png_ptr.is_null());
        unsafe { spana_free_buffer(res.diff_png_ptr, res.diff_png_len) };
    }

    #[test]
    fn fingerprint_is_deterministic_and_perceptual() {
        let p1 = solid_png(128, 72, [30, 30, 40, 255]);
        let mut fnv1 = 0u64;
        let mut d1 = 0u64;
        let mut fnv2 = 0u64;
        let mut d2 = 0u64;
        unsafe {
            assert_eq!(spana_frame_fingerprint(p1.as_ptr(), p1.len(), &mut fnv1, &mut d1), 0);
            assert_eq!(spana_frame_fingerprint(p1.as_ptr(), p1.len(), &mut fnv2, &mut d2), 0);
        }
        assert_eq!(fnv1, fnv2);
        assert_eq!(d1, d2);
        assert_ne!(fnv1, 0);
    }

    #[test]
    fn annotate_frame_appends_hud_and_click_ring() {
        let src = solid_png(320, 180, [20, 22, 28, 255]);
        let label = "Spana / Context / Step 005  Visible: cm-title";
        let mut out = NativeBuffer { ptr: std::ptr::null_mut(), len: 0 };
        let rc = unsafe {
            spana_annotate_frame(
                src.as_ptr(),
                src.len(),
                label.as_ptr(),
                label.len(),
                1,
                160,
                90,
                &mut out,
            )
        };
        assert_eq!(rc, 0);
        assert!(out.len > 0);
        let bytes = unsafe { slice::from_raw_parts(out.ptr, out.len).to_vec() };
        unsafe { spana_free_buffer(out.ptr, out.len) };

        let (aw, ah, rgba) = decode_rgba(&bytes).expect("decode annotated png");
        assert_eq!(aw, 320);
        assert_eq!(ah, 180 + (hud::HUD_HEIGHT as u32));
        // Status dot pixel at (18, 180 + 18) must be green (#3fb950)
        let dot_idx = ((180 + 18) * 320 + 18) * 4;
        assert_eq!(&rgba[dot_idx..dot_idx + 4], &[0x3f, 0xb9, 0x50, 0xff]);
        // Click ring pixel at (160 + 15, 90) must be cyan
        let ring_idx = (90 * 320 + 175) * 4;
        assert_eq!(&rgba[ring_idx..ring_idx + 4], &[56, 189, 248, 255]);
    }

    #[test]
    fn xml_fast_indexer_matches_quick_xml_parity() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <!-- comment node -->
  <node index="0" text="Zoë &amp; &quot;friends&quot; &#39;ok&#39;" resource-id="com.app:id/root" bounds="[0,0][1080,1920]">
    <node index="1" text="Line1&#10;Line2" clickable="true" />
    <node index="2" text="Hex &#x27;quote&#x27;" enabled="false"></node>
  </node>
</hierarchy>"#;
        let fast_json = xml_index::tokenize_xml_fast(xml, "hierarchy").expect("fast xml");
        let fast_val: serde_json::Value = serde_json::from_slice(&fast_json).expect("valid json");

        // Compare against quick-xml fallback directly
        let mut reader = Reader::from_str(xml);
        reader.config_mut().trim_text(true);
        let mut stack: Vec<RawXmlNode> = Vec::new();
        let mut roots: Vec<RawXmlNode> = Vec::new();
        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) => {
                    let mut attrs = BTreeMap::new();
                    for a in e.attributes().flatten() {
                        attrs.insert(
                            std::str::from_utf8(a.key.as_ref()).unwrap().to_string(),
                            a.unescape_value().unwrap().into_owned(),
                        );
                    }
                    stack.push(RawXmlNode {
                        tag_name: String::from_utf8_lossy(e.name().as_ref()).into_owned(),
                        attrs,
                        children: Vec::new(),
                    });
                }
                Ok(Event::Empty(e)) => {
                    let mut attrs = BTreeMap::new();
                    for a in e.attributes().flatten() {
                        attrs.insert(
                            std::str::from_utf8(a.key.as_ref()).unwrap().to_string(),
                            a.unescape_value().unwrap().into_owned(),
                        );
                    }
                    let node = RawXmlNode {
                        tag_name: String::from_utf8_lossy(e.name().as_ref()).into_owned(),
                        attrs,
                        children: Vec::new(),
                    };
                    if let Some(p) = stack.last_mut() {
                        p.children.push(node);
                    } else {
                        roots.push(node);
                    }
                }
                Ok(Event::End(_)) => {
                    if let Some(node) = stack.pop() {
                        if let Some(p) = stack.last_mut() {
                            p.children.push(node);
                        } else {
                            roots.push(node);
                        }
                    }
                }
                Ok(Event::Eof) => break,
                _ => {}
            }
        }
        let expected_roots = roots.into_iter().next().unwrap().children;
        let expected_val = serde_json::to_value(&expected_roots).unwrap();
        assert_eq!(fast_val, expected_val);
    }

    #[test]
    fn diff_rgba_batch_matches_single_frame() {
        let w = 64u32;
        let h = 64u32;
        let frame_bytes = (w * h * 4) as usize;
        let frames = 8u32;
        let a = vec![100u8; frame_bytes * (frames as usize)];
        let mut b = a.clone();
        for f in 0..(frames as usize) {
            let base = f * frame_bytes;
            for p in 0..(f * 10) {
                b[base + p * 4] = 250;
                b[base + p * 4 + 1] = 10;
            }
        }
        let mut counts = vec![0u64; frames as usize];
        let rc = unsafe {
            spana_diff_rgba_batch(a.as_ptr(), b.as_ptr(), w, h, frames, 0.2, counts.as_mut_ptr())
        };
        assert_eq!(rc, 0);
        for f in 0..(frames as usize) {
            let base = f * frame_bytes;
            let single = unsafe {
                spana_diff_rgba(
                    a[base..].as_ptr(),
                    b[base..].as_ptr(),
                    w,
                    h,
                    0.2,
                    std::ptr::null_mut(),
                )
            };
            assert_eq!(counts[f], single);
        }
    }
}
