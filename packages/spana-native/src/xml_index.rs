//! Zero-copy, single-pass structural XML indexer inspired by `gpucc`'s flat byte-indexing
//! architecture: scans raw UTF-8 XML bytes with 64-bit SWAR word skipping into a flat token
//! index of `(start, end)` spans, then streams Spana's `RawNode[]` JSON directly into a single
//! pre-sized byte buffer without allocating intermediate `String`, `BTreeMap`, or AST trees.

#[derive(Clone, Copy)]
struct Span {
    start: u32,
    end: u32,
}

#[derive(Clone, Copy)]
struct AttrSpan {
    key: Span,
    val: Span,
}

#[derive(Clone, Copy)]
enum TagKind {
    Open,
    Empty,
    Close,
}

#[derive(Clone, Copy)]
struct TagToken {
    kind: TagKind,
    name: Span,
    attr_start: u32,
    attr_len: u32,
}

/// 64-bit SWAR helper: finds the first occurrence of byte `needle` in `bytes[pos..]`
/// by testing 8 bytes per loop iteration.
#[inline(always)]
fn find_byte_swar(bytes: &[u8], mut pos: usize, needle: u8) -> Option<usize> {
    let len = bytes.len();
    let mask = u64::from_ne_bytes([needle; 8]);
    while pos + 8 <= len {
        let word = u64::from_ne_bytes(bytes[pos..pos + 8].try_into().unwrap());
        let xored = word ^ mask;
        let has_zero = xored.wrapping_sub(0x0101_0101_0101_0101) & !xored & 0x8080_8080_8080_8080;
        if has_zero != 0 {
            #[cfg(target_endian = "little")]
            let offset = (has_zero.trailing_zeros() >> 3) as usize;
            #[cfg(target_endian = "big")]
            let offset = (has_zero.leading_zeros() >> 3) as usize;
            return Some(pos + offset);
        }
        pos += 8;
    }
    while pos < len {
        if bytes[pos] == needle {
            return Some(pos);
        }
        pos += 1;
    }
    None
}

#[inline(always)]
fn is_xml_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

#[inline(always)]
fn is_name_delim(b: u8) -> bool {
    is_xml_ws(b) || b == b'/' || b == b'>' || b == b'='
}

/// Pass 1: Build flat structural index (`tags` + `attrs`) with zero heap strings.
/// Returns `None` on malformed XML or unsupported constructs so caller can fall back cleanly.
fn index_xml(bytes: &[u8]) -> Option<(Vec<TagToken>, Vec<AttrSpan>)> {
    let len = bytes.len();
    let mut tags = Vec::with_capacity((len / 48).max(16));
    let mut attrs = Vec::with_capacity((len / 24).max(32));
    let mut pos = 0usize;

    while let Some(lt) = find_byte_swar(bytes, pos, b'<') {
        pos = lt + 1;
        if pos >= len {
            return None;
        }
        let next = bytes[pos];

        // XML declaration / processing instruction: <? ... ?>
        if next == b'?' {
            pos += 1;
            loop {
                let q = find_byte_swar(bytes, pos, b'?')?;
                if q + 1 < len && bytes[q + 1] == b'>' {
                    pos = q + 2;
                    break;
                }
                pos = q + 1;
            }
            continue;
        }

        // Comment <!-- ... -->, CDATA <![CDATA[ ... ]]>, or DOCTYPE <!DOCTYPE ... >
        if next == b'!' {
            if pos + 3 <= len && &bytes[pos..pos + 3] == b"!--" {
                pos += 3;
                loop {
                    let d = find_byte_swar(bytes, pos, b'-')?;
                    if d + 2 < len && bytes[d + 1] == b'-' && bytes[d + 2] == b'>' {
                        pos = d + 3;
                        break;
                    }
                    pos = d + 1;
                }
                continue;
            }
            if pos + 8 <= len && &bytes[pos..pos + 8] == b"![CDATA[" {
                pos += 8;
                loop {
                    let b = find_byte_swar(bytes, pos, b']')?;
                    if b + 2 < len && bytes[b + 1] == b']' && bytes[b + 2] == b'>' {
                        pos = b + 3;
                        break;
                    }
                    pos = b + 1;
                }
                continue;
            }
            // Fall back to quick-xml for DOCTYPE / entity declarations
            return None;
        }

        // Closing tag: </name>
        if next == b'/' {
            pos += 1;
            let name_start = pos;
            while pos < len && !is_xml_ws(bytes[pos]) && bytes[pos] != b'>' {
                pos += 1;
            }
            let name_end = pos;
            if name_end == name_start {
                return None;
            }
            while pos < len && is_xml_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len || bytes[pos] != b'>' {
                return None;
            }
            pos += 1;
            tags.push(TagToken {
                kind: TagKind::Close,
                name: Span {
                    start: name_start as u32,
                    end: name_end as u32,
                },
                attr_start: 0,
                attr_len: 0,
            });
            continue;
        }

        // Start or empty tag: <name attr="val" ... [/]>
        let name_start = pos;
        while pos < len && !is_name_delim(bytes[pos]) {
            pos += 1;
        }
        let name_end = pos;
        if name_end == name_start {
            return None;
        }

        let attr_start = attrs.len() as u32;
        let mut is_empty = false;

        loop {
            while pos < len && is_xml_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len {
                return None;
            }
            let b = bytes[pos];
            if b == b'>' {
                pos += 1;
                break;
            }
            if b == b'/' {
                if pos + 1 >= len || bytes[pos + 1] != b'>' {
                    return None;
                }
                is_empty = true;
                pos += 2;
                break;
            }

            // Attribute key
            let key_start = pos;
            while pos < len && !is_name_delim(bytes[pos]) {
                pos += 1;
            }
            let key_end = pos;
            if key_end == key_start {
                return None;
            }
            while pos < len && is_xml_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len || bytes[pos] != b'=' {
                return None;
            }
            pos += 1;
            while pos < len && is_xml_ws(bytes[pos]) {
                pos += 1;
            }
            if pos >= len {
                return None;
            }
            let quote = bytes[pos];
            if quote != b'"' && quote != b'\'' {
                return None;
            }
            pos += 1;
            let val_start = pos;
            let val_end = find_byte_swar(bytes, pos, quote)?;
            pos = val_end + 1;

            attrs.push(AttrSpan {
                key: Span {
                    start: key_start as u32,
                    end: key_end as u32,
                },
                val: Span {
                    start: val_start as u32,
                    end: val_end as u32,
                },
            });
        }

        let attr_len = (attrs.len() as u32) - attr_start;
        tags.push(TagToken {
            kind: if is_empty { TagKind::Empty } else { TagKind::Open },
            name: Span {
                start: name_start as u32,
                end: name_end as u32,
            },
            attr_start,
            attr_len,
        });
    }

    Some((tags, attrs))
}

#[inline(always)]
fn push_json_escaped_raw(out: &mut Vec<u8>, slice: &[u8]) {
    let mut start = 0usize;
    for (i, &b) in slice.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x08 => Some(b"\\b"),
            0x0c => Some(b"\\f"),
            0x00..=0x1f => None, // handled below
            _ => continue,
        };
        if start < i {
            out.extend_from_slice(&slice[start..i]);
        }
        if let Some(e) = esc {
            out.extend_from_slice(e);
        } else {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[(b >> 4) as usize],
                HEX[(b & 0xf) as usize],
            ]);
        }
        start = i + 1;
    }
    if start < slice.len() {
        out.extend_from_slice(&slice[start..]);
    }
}

/// Write an XML attribute value directly as a JSON string (with inline XML entity unescaping
/// and JSON escaping, zero intermediate String allocation in the common non-entity case).
#[inline(always)]
fn push_xml_attr_as_json(out: &mut Vec<u8>, raw: &[u8]) -> Option<()> {
    out.push(b'"');
    if find_byte_swar(raw, 0, b'&').is_none() {
        push_json_escaped_raw(out, raw);
        out.push(b'"');
        return Some(());
    }

    let mut pos = 0usize;
    let len = raw.len();
    while pos < len {
        let Some(amp) = find_byte_swar(raw, pos, b'&') else {
            push_json_escaped_raw(out, &raw[pos..]);
            break;
        };
        if amp > pos {
            push_json_escaped_raw(out, &raw[pos..amp]);
        }
        let semi = find_byte_swar(raw, amp + 1, b';')?;
        let ent = &raw[amp + 1..semi];
        match ent {
            b"amp" => out.push(b'&'),
            b"lt" => out.push(b'<'),
            b"gt" => out.push(b'>'),
            b"quot" => out.extend_from_slice(b"\\\""),
            b"apos" => out.push(b'\''),
            _ if ent.starts_with(b"#") => {
                let code = if ent.len() >= 2 && (ent[1] == b'x' || ent[1] == b'X') {
                    let s = std::str::from_utf8(&ent[2..]).ok()?;
                    u32::from_str_radix(s, 16).ok()?
                } else {
                    let s = std::str::from_utf8(&ent[1..]).ok()?;
                    s.parse::<u32>().ok()?
                };
                let ch = char::from_u32(code)?;
                let mut utf8 = [0u8; 4];
                let s = ch.encode_utf8(&mut utf8);
                push_json_escaped_raw(out, s.as_bytes());
            }
            _ => return None, // Unknown custom entity -> fall back to quick-xml
        }
        pos = semi + 1;
    }
    out.push(b'"');
    Some(())
}

/// Pass 2: Stream Spana `RawNode[]` JSON directly from the flat structural index.
/// Matches `spana_tokenize_xml`'s wrapper unwrapping (`hierarchy` / `AppiumAUT`) and JSON shape.
pub fn tokenize_xml_fast(xml_str: &str, wrapper: &str) -> Option<Vec<u8>> {
    let bytes = xml_str.as_bytes();
    let (tags, attrs) = index_xml(bytes)?;

    // Check if there is a single top-level element whose tag matches `wrapper`, so we can
    // unwrap it in-place with zero tree building.
    let mut unwrap_outer = false;
    if !wrapper.is_empty() && tags.len() >= 2 {
        let first = tags[0];
        let last = tags[tags.len() - 1];
        if matches!(first.kind, TagKind::Open)
            && matches!(last.kind, TagKind::Close)
            && &bytes[first.name.start as usize..first.name.end as usize] == wrapper.as_bytes()
        {
            // Verify depth stays >= 1 for all interior tokens (meaning first..last is the single root).
            let mut depth = 0i32;
            let mut single_root = true;
            for (idx, tok) in tags.iter().enumerate() {
                match tok.kind {
                    TagKind::Open => depth += 1,
                    TagKind::Close => {
                        depth -= 1;
                        if depth == 0 && idx + 1 < tags.len() {
                            single_root = false;
                            break;
                        }
                        if depth < 0 {
                            return None;
                        }
                    }
                    TagKind::Empty => {
                        if depth == 0 {
                            single_root = false;
                            break;
                        }
                    }
                }
            }
            if single_root && depth == 0 {
                unwrap_outer = true;
            }
        }
    }

    let slice = if unwrap_outer {
        &tags[1..tags.len() - 1]
    } else {
        &tags[..]
    };

    // Pre-size output buffer to avoid repeated reallocations (~1.25x XML length is typical).
    let mut out = Vec::with_capacity(bytes.len() + (bytes.len() >> 2) + 64);
    out.push(b'[');

    // Track whether each open level (including root array at index 0) has already emitted a sibling.
    let mut has_sibling = Vec::with_capacity(32);
    has_sibling.push(false);
    // Reusable scratch buffer for deduplicating/sorting attributes only when a tag has >1 attr.
    let mut attr_order: Vec<usize> = Vec::with_capacity(32);

    for tok in slice {
        match tok.kind {
            TagKind::Open | TagKind::Empty => {
                if let Some(prev) = has_sibling.last_mut() {
                    if *prev {
                        out.push(b',');
                    } else {
                        *prev = true;
                    }
                }
                out.extend_from_slice(b"{\"tagName\":\"");
                push_json_escaped_raw(
                    &mut out,
                    &bytes[tok.name.start as usize..tok.name.end as usize],
                );
                out.extend_from_slice(b"\",\"attrs\":{");

                let a_start = tok.attr_start as usize;
                let a_len = tok.attr_len as usize;
                if a_len == 1 {
                    let a = attrs[a_start];
                    out.push(b'"');
                    push_json_escaped_raw(&mut out, &bytes[a.key.start as usize..a.key.end as usize]);
                    out.extend_from_slice(b"\":");
                    push_xml_attr_as_json(&mut out, &bytes[a.val.start as usize..a.val.end as usize])?;
                } else if a_len > 1 {
                    // Match BTreeMap lexicographical key order & last-write-wins dedup
                    attr_order.clear();
                    for i in a_start..a_start + a_len {
                        attr_order.push(i);
                    }
                    attr_order.sort_by(|&i, &j| {
                        let ki = &bytes[attrs[i].key.start as usize..attrs[i].key.end as usize];
                        let kj = &bytes[attrs[j].key.start as usize..attrs[j].key.end as usize];
                        ki.cmp(kj).then_with(|| i.cmp(&j))
                    });
                    let mut wrote = 0usize;
                    for idx_pos in 0..attr_order.len() {
                        let i = attr_order[idx_pos];
                        let ki = &bytes[attrs[i].key.start as usize..attrs[i].key.end as usize];
                        // Last-write-wins if duplicate key exists
                        if idx_pos + 1 < attr_order.len() {
                            let next_i = attr_order[idx_pos + 1];
                            let kn = &bytes[attrs[next_i].key.start as usize..attrs[next_i].key.end as usize];
                            if ki == kn {
                                continue;
                            }
                        }
                        if wrote > 0 {
                            out.push(b',');
                        }
                        out.push(b'"');
                        push_json_escaped_raw(&mut out, ki);
                        out.extend_from_slice(b"\":");
                        push_xml_attr_as_json(
                            &mut out,
                            &bytes[attrs[i].val.start as usize..attrs[i].val.end as usize],
                        )?;
                        wrote += 1;
                    }
                }

                if matches!(tok.kind, TagKind::Empty) {
                    out.extend_from_slice(b"},\"children\":[]}");
                } else {
                    out.extend_from_slice(b"},\"children\":[");
                    has_sibling.push(false);
                }
            }
            TagKind::Close => {
                if has_sibling.len() <= 1 {
                    return None; // Unmatched close tag -> fall back
                }
                has_sibling.pop();
                out.extend_from_slice(b"]}");
            }
        }
    }

    // Close any unclosed tags cleanly (matching quick-xml loop behavior)
    while has_sibling.len() > 1 {
        has_sibling.pop();
        out.extend_from_slice(b"]}");
    }
    out.push(b']');
    Some(out)
}
