use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{self, BufRead, Write};
use std::sync::LazyLock;
use std::time::Instant;

static LATIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-z0-9][a-z0-9.+_-]*").unwrap());
static HAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Script=Han}+").unwrap());

#[derive(Deserialize)]
struct Request {
    text: String,
    query: String,
    #[serde(default = "default_budget")]
    budget: usize,
    #[serde(default = "default_iterations")]
    iterations: usize,
}

fn default_budget() -> usize { 1200 }
fn default_iterations() -> usize { 1 }

#[derive(Serialize)]
struct Reply {
    // [offset, length] pairs in UTF-16 units of the original text, so the caller can
    // slice its own string instead of receiving excerpt content over the pipe.
    excerpts: Vec<[u32; 2]>,
    elapsed_ns: u128,
    iterations: usize,
}

const CHUNK: usize = 600;
const LF: u16 = 10;

/// Query terms packed into one buffer; span i is `units[start..start + len]`.
struct Terms {
    units: Vec<u16>,
    spans: Vec<(u32, u32)>,
}

impl Terms {
    fn parse(query: &str) -> Self {
        let lower = query.to_lowercase();
        let mut units: Vec<u16> = Vec::new();
        let mut spans: Vec<(u32, u32)> = Vec::new();
        for word in LATIN.find_iter(&lower) {
            let start = units.len() as u32;
            units.extend(word.as_str().encode_utf16());
            spans.push((start, units.len() as u32 - start));
        }
        for word in HAN.find_iter(&lower) {
            // JS uses UTF-16 units, including for supplementary Han characters.
            let start = units.len() as u32;
            units.extend(word.as_str().encode_utf16());
            let end = units.len() as u32;
            if end - start < 2 {
                spans.push((start, end - start));
            } else {
                spans.extend((start..end - 1).map(|unit| (unit, 2)));
            }
        }
        let mut seen: HashSet<&[u16]> = HashSet::new();
        let packed = &units;
        spans.retain(|&(start, len)| seen.insert(&packed[start as usize..(start + len) as usize]));
        Self { units, spans }
    }

    fn get(&self, index: usize) -> &[u16] {
        let (start, len) = self.spans[index];
        &self.units[start as usize..(start + len) as usize]
    }

    /// Terms grouped by their first unit and sorted, so a single pass over a haystack
    /// tests every term at each position instead of rescanning once per term.
    fn buckets(&self) -> Vec<(u16, u32)> {
        let mut buckets: Vec<(u16, u32)> = self.spans.iter().enumerate()
            .filter(|&(_, &(_, len))| len > 0)
            .map(|(index, _)| (self.get(index)[0], index as u32))
            .collect();
        buckets.sort_unstable_by_key(|&(first, _)| first);
        buckets
    }
}

/// Whitespace as defined by ECMAScript `trim`, which differs from Rust's.
fn is_js_whitespace(unit: u16) -> bool {
    matches!(unit, 0x09..=0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029
        | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}

fn js_trim(units: &[u16], mut start: usize, mut end: usize) -> (usize, usize) {
    while start < end && is_js_whitespace(units[start]) {
        start += 1;
    }
    while end > start && is_js_whitespace(units[end - 1]) {
        end -= 1;
    }
    (start, end)
}

fn push_lower(character: char, out: &mut Vec<u16>) {
    let mut buffer = [0u16; 2];
    for lowered in character.to_lowercase() {
        out.extend_from_slice(lowered.encode_utf16(&mut buffer));
    }
}

/// Lowercases with the same per-code-point mapping as `String::to_lowercase`, without the
/// UTF-16 to UTF-8 round trip. Unpaired surrogates are kept as-is, the way JS keeps them.
fn lower_into(src: &[u16], out: &mut Vec<u16>) {
    out.clear();
    out.reserve(src.len());
    let mut index = 0;
    while index < src.len() {
        let unit = src[index];
        index += 1;
        if unit < 0x80 {
            out.push(if (0x41..=0x5A).contains(&unit) { unit + 32 } else { unit });
        } else if !(0xD800..=0xDFFF).contains(&unit) {
            // Any BMP value outside the surrogate range is a valid scalar value.
            push_lower(unsafe { char::from_u32_unchecked(unit as u32) }, out);
        } else if unit < 0xDC00 && index < src.len() && (0xDC00..=0xDFFF).contains(&src[index]) {
            let low = src[index];
            index += 1;
            let value = 0x1_0000 + (((unit as u32) - 0xD800) << 10) + ((low as u32) - 0xDC00);
            push_lower(unsafe { char::from_u32_unchecked(value) }, out);
        } else {
            out.push(unit);
        }
    }
}

fn count_terms(
    haystack: &[u16],
    terms: &Terms,
    buckets: &[(u16, u32)],
    seen: &mut [u32],
    generation: u32,
) -> u32 {
    let total = buckets.len();
    if total == 0 || haystack.is_empty() {
        return 0;
    }
    let mut found = 0u32;
    for (position, &unit) in haystack.iter().enumerate() {
        let mut slot = buckets.partition_point(|&(first, _)| first < unit);
        while slot < total && buckets[slot].0 == unit {
            let index = buckets[slot].1 as usize;
            if seen[index] != generation {
                let term = terms.get(index);
                if term.len() <= haystack.len() - position
                    && &haystack[position..position + term.len()] == term
                {
                    seen[index] = generation;
                    found += 1;
                }
            }
            slot += 1;
        }
        if found as usize == total {
            break;
        }
    }
    found
}

/// Lines split on runs of `\n`, trimmed, deduplicated, then chunked to 600 UTF-16 units.
fn split_paragraphs(units: &[u16]) -> Vec<(u32, u32)> {
    let mut paragraphs: Vec<(u32, u32)> = Vec::new();
    let mut seen_paragraphs: HashSet<&[u16]> = HashSet::new();
    let mut cursor = 0;
    loop {
        let mut end = cursor;
        while end < units.len() && units[end] != LF {
            end += 1;
        }
        let (start, stop) = js_trim(&units, cursor, end);
        if stop > start && seen_paragraphs.insert(&units[start..stop]) {
            let mut offset = start;
            while offset < stop {
                let len = CHUNK.min(stop - offset);
                paragraphs.push((offset as u32, len as u32));
                offset += len;
            }
        }
        if end >= units.len() {
            break;
        }
        cursor = end + 1;
    }
    paragraphs
}

fn select_evidence(text: &str, query: &str, budget: usize) -> Vec<[u32; 2]> {
    // One conversion for the whole text; paragraphs and chunks are ranges into it.
    let units: Vec<u16> = text.encode_utf16().collect();
    let paragraphs = split_paragraphs(&units);
    let count = paragraphs.len();
    if count == 0 {
        return Vec::new();
    }

    let terms = Terms::parse(query);
    let buckets = terms.buckets();
    let mut seen_terms = vec![0u32; terms.spans.len()];
    let mut lower = Vec::with_capacity(CHUNK);
    let mut scores = vec![0u32; count];
    for (index, &(offset, len)) in paragraphs.iter().enumerate() {
        lower_into(&units[offset as usize..(offset + len) as usize], &mut lower);
        scores[index] = count_terms(&lower, &terms, &buckets, &mut seen_terms, index as u32 + 1);
    }

    let mut ranked: Vec<u32> = (0..count as u32).collect();
    ranked.sort_unstable_by(|a, b| scores[*b as usize].cmp(&scores[*a as usize]).then(a.cmp(b)));

    let mut selected = vec![false; count];
    let mut used = 0;
    for &ranked_index in &ranked {
        let index = ranked_index as usize;
        let mut adjacent = [0usize; 3];
        let mut adjacent_count = 0;
        let mut size = 0;
        for neighbour in index.saturating_sub(1)..=(index + 1).min(count - 1) {
            if !selected[neighbour] {
                adjacent[adjacent_count] = neighbour;
                adjacent_count += 1;
                size += paragraphs[neighbour].1 as usize + 1;
            }
        }
        if used + size > budget {
            if !selected[index] && used + (paragraphs[index].1 as usize) < budget {
                selected[index] = true;
                used += paragraphs[index].1 as usize + 1;
            }
            continue;
        }
        for &neighbour in &adjacent[..adjacent_count] {
            selected[neighbour] = true;
        }
        used += size;
        if used >= budget {
            break;
        }
    }

    (0..count)
        .filter(|&index| selected[index])
        .map(|index| [paragraphs[index].0, paragraphs[index].1])
        .collect()
}

fn run(request: Request) -> Result<Reply, String> {
    if request.text.len() > 200_000 || request.query.encode_utf16().count() > 300
        || request.budget > 20_000 || !(1..=100_000).contains(&request.iterations) {
        return Err("request exceeds experiment limits".to_owned());
    }
    let start = Instant::now();
    let mut excerpts = Vec::new();
    for _ in 0..request.iterations {
        excerpts = std::hint::black_box(select_evidence(&request.text, &request.query, request.budget));
    }
    Ok(Reply { excerpts, elapsed_ns: start.elapsed().as_nanos(), iterations: request.iterations })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let line = line?;
        let response = if line.len() > 1_000_000 {
            serde_json::json!({"error": "protocol line exceeds 1 MB"})
        } else {
            match serde_json::from_str::<Request>(&line).map_err(|e| e.to_string()).and_then(run) {
                Ok(reply) => serde_json::to_value(reply)?,
                Err(error) => serde_json::json!({"error": error}),
            }
        };
        serde_json::to_writer(&mut stdout, &response)?;
        writeln!(&mut stdout)?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn excerpts(text: &str, query: &str, budget: usize) -> Vec<String> {
        let units: Vec<u16> = text.encode_utf16().collect();
        select_evidence(text, query, budget).into_iter()
            .map(|[offset, len]| String::from_utf16(&units[offset as usize..(offset + len) as usize]).unwrap())
            .collect()
    }

    #[test]
    fn keeps_context_order_and_deduplicates() {
        assert_eq!(excerpts("before\ntarget statement\nafter\nbefore", "target", 1200),
            vec!["before", "target statement", "after"]);
    }

    #[test]
    fn chinese_budget_and_empty() {
        assert_eq!(excerpts("无关\n发布版本\n后文", "版本", 6), vec!["发布版本"]);
        assert!(excerpts("", "query", 1200).is_empty());
        assert!(excerpts("text", "query", 0).is_empty());
    }

    #[test]
    fn trims_javascript_whitespace_only() {
        // U+FEFF is JS whitespace; U+0085 is Rust whitespace but not JS whitespace.
        assert_eq!(excerpts("\u{feff} kept \u{feff}\n\u{85}also", "kept", 1200), vec!["kept", "\u{85}also"]);
    }

    #[test]
    fn lowercases_like_string_to_lowercase() {
        let units: Vec<u16> = "İSTANBUL ßİ".encode_utf16().collect();
        let mut out = Vec::new();
        lower_into(&units, &mut out);
        assert_eq!(out, "İSTANBUL ßİ".to_lowercase().encode_utf16().collect::<Vec<_>>());
    }

    #[test]
    fn matches_terms_case_insensitively() {
        // "İstanbul" lowercases to "i" + U+0307 + "stanbul", so the terms are {i, stanbul}.
        assert_eq!(excerpts("nothing here\nİstanbul", "İSTANBUL", 10), vec!["İstanbul"]);
    }

    #[test]
    fn chunks_into_six_hundred_units_and_keeps_surrogate_pairs() {
        let text = format!("{}😀after\nnext", "a".repeat(599));
        let units: Vec<u16> = text.encode_utf16().collect();
        let emoji: Vec<u16> = "😀".encode_utf16().collect();
        // 599 + 2 + 5 = 606 units, so the second chunk starts inside the surrogate pair,
        // exactly as JS `slice` does.
        assert_eq!(select_evidence(&text, "after", 1200), vec![[0, 600], [600, 6], [607, 4]]);
        assert_eq!(units[599], emoji[0]);
        assert_eq!(units[600], emoji[1]);
    }

    #[test]
    #[ignore = "profiling helper, run with --release --ignored --nocapture"]
    fn profile_stages() {
        fn truncated(text: String) -> String {
            let units: Vec<u16> = text.encode_utf16().take(20_000).collect();
            String::from_utf16(&units).unwrap()
        }
        let english = truncated((0..300).map(|i| format!("Paragraph {i}: {}", if i % 7 == 0 {
            "Node.js release support schedule and maintenance details."
        } else {
            "Background information with other details and surrounding conditions."
        })).collect::<Vec<_>>().join("\n"));
        let chinese = truncated((0..900).map(|i| format!("段落{i}：{}", if i % 9 == 0 {
            "最新版本发布时间及维护支持条件。"
        } else {
            "其他背景信息以及需要保留的限制与上下文。"
        })).collect::<Vec<_>>().join("\n"));
        let long = truncated("release support details 中文说明 ".repeat(800));
        const N: u32 = 500;
        fn best(mut run: impl FnMut()) -> f64 {
            (0..5).map(|_| {
                let start = Instant::now();
                for _ in 0..N { run(); }
                start.elapsed().as_secs_f64() * 1e3 / f64::from(N)
            }).fold(f64::MAX, f64::min)
        }
        for (name, text, query) in [("English 20k", english, "Node.js release support schedule"),
            ("Chinese 20k", chinese, "最新版本 发布时间"), ("Long paragraph", long, "release")] {
            let units: Vec<u16> = text.encode_utf16().collect();
            let terms = Terms::parse(query);
            let buckets = terms.buckets();
            let paragraphs = split_paragraphs(&units);
            let mut lower = Vec::new();
            let mut seen = vec![0u32; terms.spans.len()];
            let encode = best(|| { std::hint::black_box(text.encode_utf16().collect::<Vec<u16>>()); });
            let split = best(|| { std::hint::black_box(split_paragraphs(std::hint::black_box(&units))); });
            let lowercase = best(|| {
                for &(offset, len) in &paragraphs {
                    lower_into(&units[offset as usize..(offset + len) as usize], &mut lower);
                    std::hint::black_box(&lower);
                }
            });
            let count = best(|| {
                for (index, &(offset, len)) in paragraphs.iter().enumerate() {
                    lower_into(&units[offset as usize..(offset + len) as usize], &mut lower);
                    std::hint::black_box(count_terms(&lower, &terms, &buckets, &mut seen, index as u32 + 1));
                }
            });
            let whole = best(|| { std::hint::black_box(select_evidence(&text, query, 1200)); });
            println!("{name}: paragraphs={} terms={} encode={encode:.4} split={split:.4} lower={lowercase:.4} count={:.4} whole={whole:.4} ms",
                paragraphs.len(), terms.spans.len(), count - lowercase);
        }
    }
}
