//! Spike: what Harper's five off-by-default rules cost (.scratch/read-once/issues/01).
//!
//! `cargo run --release --no-default-features --bin offrules -- <novel.txt> <today|all|every>`
//! - `today`: SpellCheck and the five off by default (grammarmod.ts `OFF_BY_DEFAULT`) switched off,
//!   as the Grammar checker asks today.
//! - `all`: every rule on except SpellCheck, as it would ask after issue 02: the five switched on.
//!   Harper itself ships BoringWords off (and six more the app has no switch for), so the five are
//!   switched on by name rather than just left out of `off`.
//! - `every`: every rule Harper registers on, those six included, except SpellCheck.
//!
//! Harper is set up as the app's grammar.rs sets it up (SpellCheck off, the app's own CommaSplice
//! added, read from app/src-tauri), on one thread, and each finding is made into the app's `Found`,
//! so the JSON sizes are what `grammar_check` would send. Times without the counting allocator;
//! add `--features count-memory` for heap figures (slower, so its times aren't the ones to quote).
//! The last line printed is the run's figures as JSON; the lints per rule go to `offrules-<run>.txt`.

#[path = "../../../../app/src-tauri/src/comma_splice.rs"]
#[allow(dead_code)]
mod comma_splice;

use harper_core::linting::{LintGroup, Suggestion};
use harper_core::parsers::PlainEnglish;
use harper_core::spell::FstDictionary;
use harper_core::{Dialect, Document};
use serde::Serialize;
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

#[cfg_attr(not(feature = "count-memory"), allow(dead_code))]
struct Counting;
static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() {
            let now = CURRENT.fetch_add(layout.size(), Relaxed) + layout.size();
            PEAK.fetch_max(now, Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        unsafe { System.dealloc(p, layout) };
        CURRENT.fetch_sub(layout.size(), Relaxed);
    }
}
#[cfg(feature = "count-memory")]
#[global_allocator]
static GLOBAL: Counting = Counting;

const SPELLING: &str = "SpellCheck";
/// grammarmod.ts `OFF_BY_DEFAULT`.
const FIVE: [&str; 5] = ["LongSentences", "OxfordComma", "BoringWords", "Excellent", "SentenceCapitalization"];
/// grammarmod.ts `BATCH`: paragraphs per `grammar_check` call.
const BATCH: usize = 40;
/// How many changed passages are re-checked after the first check.
const RECHECKS: usize = 100;

// ---- As app/src-tauri/src/grammar.rs ----

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct Found {
    from: usize,
    to: usize,
    rule: String,
    kind: String,
    message: String,
    suggestions: Vec<Fix>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct Fix {
    kind: FixKind,
    text: String,
}

#[derive(Serialize, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum FixKind {
    Replace,
    Insert,
    Remove,
}

fn utf16_starts(text: &str) -> Vec<usize> {
    let mut utf16 = Vec::with_capacity(text.len() + 1);
    let mut at = 0;
    for c in text.chars() {
        utf16.push(at);
        at += c.len_utf16();
    }
    utf16.push(at);
    utf16
}

fn lint(group: &mut LintGroup, dictionary: &FstDictionary, text: &str) -> Vec<Found> {
    let document = Document::new(text, &PlainEnglish, dictionary);
    let utf16 = utf16_starts(text);
    let last = utf16.len() - 1;
    let mut found = Vec::new();
    for (rule, lints) in group.organized_lints(&document) {
        for lint in lints {
            let (start, end) = (lint.span.start.min(last), lint.span.end.min(last));
            if start >= end {
                continue;
            }
            found.push(Found {
                from: utf16[start],
                to: utf16[end],
                rule: rule.clone(),
                kind: format!("{:?}", lint.lint_kind),
                message: plain(&lint.message),
                suggestions: lint.suggestions.iter().map(fix).collect(),
            });
        }
    }
    found.sort_by(|a, b| (a.from, a.to, &a.rule).cmp(&(b.from, b.to, &b.rule)));
    found
}

fn fix(s: &Suggestion) -> Fix {
    match s {
        Suggestion::ReplaceWith(c) => Fix { kind: FixKind::Replace, text: c.iter().collect() },
        Suggestion::InsertAfter(c) => Fix { kind: FixKind::Insert, text: c.iter().collect() },
        Suggestion::Remove => Fix { kind: FixKind::Remove, text: String::new() },
    }
}

fn plain(message: &str) -> String {
    message.replace("**", "").replace('`', "")
}

// ---- The measurement ----

fn heap() -> usize {
    CURRENT.load(Relaxed)
}
fn median(v: &mut [f64]) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 }
}
fn pct(v: &[f64], p: f64) -> f64 {
    // v sorted
    v[((v.len() - 1) as f64 * p).round() as usize]
}

fn main() {
    let path = std::env::args().nth(1).expect("novel");
    let run = std::env::args().nth(2).expect("today|all|every");
    let off: Vec<&str> = match run.as_str() {
        "today" => std::iter::once(SPELLING).chain(FIVE).collect(),
        "all" | "every" => vec![SPELLING],
        _ => panic!("today|all|every"),
    };
    let raw = std::fs::read_to_string(&path).unwrap().replace("\r\n", "\n");
    let start = raw.find("*** START OF").and_then(|i| raw[i..].find('\n').map(|j| i + j + 1)).unwrap_or(0);
    let end = raw.find("*** END OF").unwrap_or(raw.len());
    let paragraphs: Vec<String> = raw[start..end]
        .split("\n\n")
        .map(|p| p.split_whitespace().collect::<Vec<_>>().join(" ").replace('_', ""))
        .filter(|p| !p.is_empty())
        .collect();
    let words: usize = paragraphs.iter().map(|p| p.split_whitespace().count()).sum();

    let base = heap();
    PEAK.store(base, Relaxed);

    // Load, as grammar.rs `rules_for` builds the rules for a dialect.
    let t = Instant::now();
    let dictionary = FstDictionary::curated();
    let mut group = LintGroup::new_curated(dictionary.clone(), Dialect::British);
    group.config.set_rule_enabled(SPELLING, false);
    if group.add(comma_splice::NAME, comma_splice::CommaSplice) {
        group.config.set_rule_enabled(comma_splice::NAME, true);
    }
    let on: Vec<String> = match run.as_str() {
        "all" => FIVE.iter().map(|r| r.to_string()).collect(),
        "every" => group.iter_keys().map(String::from).collect(),
        _ => vec![],
    };
    for rule in &on {
        group.config.set_rule_enabled(rule, true);
    }
    for rule in &off {
        group.config.set_rule_enabled(rule, false);
    }
    let load_ms = t.elapsed().as_secs_f64() * 1000.0;
    let rules_on = group.iter_keys().filter(|k| group.config.is_rule_enabled(k)).count();
    let after_load = heap() - base;

    // The first check: every paragraph, one at a time, through the one group.
    let mut each: Vec<f64> = Vec::with_capacity(paragraphs.len());
    let mut found: Vec<Vec<Found>> = Vec::with_capacity(paragraphs.len());
    let t = Instant::now();
    for p in &paragraphs {
        let t = Instant::now();
        found.push(lint(&mut group, &dictionary, p));
        each.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let first_s = t.elapsed().as_secs_f64();
    let after_first = heap() - base;
    let peak_first = PEAK.load(Relaxed) - base;

    // A re-check of one changed passage: RECHECKS paragraphs spread over the novel, each with a
    // sentence typed at its end, checked alone (as one `grammar_check` of one paragraph).
    let mut recheck: Vec<f64> = Vec::with_capacity(RECHECKS);
    let mut recheck_bytes = 0usize;
    for k in 0..RECHECKS {
        let i = (k * paragraphs.len()) / RECHECKS + paragraphs.len() / (2 * RECHECKS);
        let changed = format!("{} She smiled once more.", paragraphs[i]);
        let t = Instant::now();
        let f = lint(&mut group, &dictionary, &changed);
        recheck.push(t.elapsed().as_secs_f64() * 1000.0);
        recheck_bytes += serde_json::to_vec(&Some(vec![f])).unwrap().len();
    }
    let retained = heap() - base;
    let peak = PEAK.load(Relaxed) - base;

    // Lints per rule, and what would cross IPC.
    let mut by_rule: BTreeMap<String, usize> = BTreeMap::new();
    for f in found.iter().flatten() {
        *by_rule.entry(f.rule.clone()).or_default() += 1;
    }
    let total: usize = by_rule.values().sum();
    let calls = found.chunks(BATCH).count();
    let ipc_bytes: usize = found.chunks(BATCH).map(|b| serde_json::to_vec(&Some(b)).unwrap().len()).sum();
    let five: Vec<&Found> = found.iter().flatten().filter(|f| FIVE.contains(&f.rule.as_str())).collect();
    let five_bytes = serde_json::to_vec(&five).unwrap().len();
    let paragraphs_with_five = found.iter().filter(|fs| fs.iter().any(|f| FIVE.contains(&f.rule.as_str()))).count();
    let five_by_rule: BTreeMap<&str, (usize, usize)> = FIVE
        .iter()
        .map(|r| {
            let of: Vec<&&Found> = five.iter().filter(|f| f.rule == *r).collect();
            (*r, (of.len(), serde_json::to_vec(&of).unwrap().len()))
        })
        .collect();

    // The findings are held here only to count them; in the app they leave Rust as JSON. What
    // they take is measured so it can be told apart from Harper's own memory.
    let five_count = five.len();
    let before_drop = heap();
    drop(five);
    drop(found);
    let findings_held = before_drop - heap();

    let mut sorted_each = each.clone();
    let each_median = median(&mut sorted_each);
    let each_p95 = pct(&sorted_each, 0.95);
    let each_max = *sorted_each.last().unwrap();
    let mut sorted_re = recheck.clone();
    let re_median = median(&mut sorted_re);

    std::fs::write(
        format!("offrules-{run}.txt"),
        by_rule.iter().map(|(r, n)| format!("{r}={n}")).collect::<Vec<_>>().join("\n"),
    )
    .unwrap();

    let mb = |b: usize| b as f64 / 1_048_576.0;
    println!("{run}: {} paragraphs, {words} words, {rules_on} rules on, off = {off:?}", paragraphs.len());
    println!("load {load_ms:.0} ms; first check {first_s:.2} s ({:.2} ms a passage on average, median {each_median:.2}, p95 {each_p95:.2}, max {each_max:.1})", first_s * 1000.0 / paragraphs.len() as f64);
    println!("re-check of one changed passage: median {re_median:.2} ms (min {:.2}, max {:.2}, {RECHECKS} passages)", sorted_re[0], sorted_re[RECHECKS - 1]);
    if cfg!(feature = "count-memory") {
        println!("of which the findings held by this spike: {:.2} MB", mb(findings_held));
        println!("heap +{:.1} MB after load, +{:.1} MB after the first check (peak {:.1}), +{:.1} MB retained at the end (peak {:.1})", mb(after_load), mb(after_first), mb(peak_first), mb(retained), mb(peak));
    }
    println!("{total} lints; IPC for the first check {ipc_bytes} bytes in {calls} calls; re-checks {recheck_bytes} bytes");
    println!("the five: {} findings in {paragraphs_with_five} paragraphs, {five_bytes} bytes as JSON; {five_by_rule:?}", five_count);
    let summary = serde_json::json!({
        "run": run, "counted": cfg!(feature = "count-memory"),
        "paragraphs": paragraphs.len(), "words": words, "rules_on": rules_on,
        "load_ms": load_ms, "first_s": first_s, "each_mean_ms": first_s * 1000.0 / paragraphs.len() as f64,
        "each_median_ms": each_median, "each_p95_ms": each_p95, "each_max_ms": each_max,
        "recheck_median_ms": re_median, "recheck_min_ms": sorted_re[0], "recheck_max_ms": sorted_re[RECHECKS - 1],
        "heap_after_load": after_load, "heap_after_first": after_first, "peak_first": peak_first, "retained": retained, "peak": peak, "findings_held": findings_held,
        "lints": total, "ipc_bytes": ipc_bytes, "recheck_ipc_bytes": recheck_bytes,
        "five": five_count, "five_bytes": five_bytes, "paragraphs_with_five": paragraphs_with_five,
        "five_by_rule": five_by_rule, "by_rule": by_rule,
    });
    println!("{summary}");
}
