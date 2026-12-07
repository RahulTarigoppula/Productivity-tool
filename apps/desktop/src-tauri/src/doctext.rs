//! The text inside Word, Excel and PowerPoint files, for folder search.
//!
//! Office files are ZIP archives of XML. Only the parts that hold text are unpacked (the document
//! body, headers and notes; shared strings and sheets; slides and their notes), they are scanned
//! as plain markup (nothing in them is run or followed) and each piece of text is handed to the
//! caller as it is found, with where it is ("Paragraph 3", "Budget!B4", "Slide 2"). Nothing is
//! kept: a large workbook is searched without building it in memory.
//!
//! A crafted file cannot make this unpack without end: the declared sizes in the archive are not
//! trusted, every part is read through a hard limit shared by the whole file, and archives with an
//! oversized table of contents are skipped before it is read.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Office files larger than this on disk are not searched.
pub const MAX_FILE: u64 = 100 * 1024 * 1024;
/// What one file may unpack to, all parts together (real bytes, not the archive's own claims).
pub const MAX_INFLATED: u64 = 50 * 1024 * 1024;
/// Archives listing more entries than this (or a bigger table of contents) are not opened.
const MAX_ENTRIES: u64 = 10_000;
const MAX_DIRECTORY: u64 = 16 * 1024 * 1024;
const MAX_SHEETS: usize = 256;
const MAX_SLIDES: usize = 2000;
/// Elements of a workbook's sheet list or a presentation's slide list looked at, matched or not.
const MAX_LISTED: usize = 20_000;
/// Relationships of one part read at most (a workbook or presentation has one per sheet or slide,
/// and a few more).
const MAX_RELS: usize = 20_000;
/// Shared strings of a workbook kept at most (cells that refer past them read as empty).
const MAX_SHARED: usize = 2_000_000;
/// Paragraphs nested inside one another that are told apart (deeper ones join the innermost).
const MAX_NESTING: usize = 64;

thread_local! {
    /// The cancel flag of the search running on this thread, if any.
    static CANCEL: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

/// Run `f` with `flag` as this thread's cancel flag: extraction on this thread stops soon after
/// the flag is set (the extraction returns `Stop::Done`).
pub fn with_cancel<T>(flag: Arc<AtomicBool>, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<Arc<AtomicBool>>);
    impl Drop for Reset {
        fn drop(&mut self) {
            let prev = self.0.take();
            CANCEL.with(|c| *c.borrow_mut() = prev);
        }
    }
    let prev = CANCEL.with(|c| c.borrow_mut().replace(flag));
    let _reset = Reset(prev);
    f()
}

/// Whether the search running on this thread has been cancelled.
pub fn cancelled() -> bool {
    CANCEL.with(|c| c.borrow().as_ref().is_some_and(|f| f.load(Ordering::Relaxed)))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Word,
    Excel,
    PowerPoint,
}

/// Which Office format a file is, from its extension (only the ZIP-based formats).
pub fn kind_of(path: &Path) -> Option<Kind> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "docx" | "docm" | "dotx" | "dotm" => Some(Kind::Word),
        "xlsx" | "xlsm" | "xltx" | "xltm" => Some(Kind::Excel),
        "pptx" | "pptm" | "potx" | "potm" | "ppsx" | "ppsm" => Some(Kind::PowerPoint),
        _ => None,
    }
}

/// Where a piece of text is in its file.
#[derive(Clone, Copy, Debug)]
pub enum Loc<'a> {
    Paragraph(usize),
    /// A part of a Word document other than its body ("Header", "Footnote", "Comment").
    Part(&'static str),
    Cell { sheet: &'a str, cell: &'a str },
    Slide(usize),
    Notes(usize),
}

impl fmt::Display for Loc<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Loc::Paragraph(n) => write!(f, "Paragraph {n}"),
            Loc::Part(p) => write!(f, "{p}"),
            Loc::Cell { sheet, cell } => write!(f, "{sheet}!{cell}"),
            Loc::Slide(n) => write!(f, "Slide {n}"),
            Loc::Notes(n) => write!(f, "Slide {n} notes"),
        }
    }
}

/// Called with each piece of text: (number to show as the hit's line, where it is, the text).
/// Returning false stops the extraction.
pub type Sink<'s> = dyn FnMut(usize, Loc<'_>, &str) -> bool + 's;

/// Why extraction ended early. Text handed out before it still counts.
#[derive(Debug, PartialEq)]
pub enum Stop {
    /// The caller has what it needs.
    Done,
    /// The file is not a readable Office file, or would unpack to too much.
    Bad(String),
}

impl From<zip::result::ZipError> for Stop {
    fn from(e: zip::result::ZipError) -> Self {
        Stop::Bad(e.to_string())
    }
}

/// Hand every piece of text in the Office file at `path` to `sink`.
pub fn extract_file(path: &Path, kind: Kind, sink: &mut Sink<'_>) -> Result<(), Stop> {
    let f = fs::File::open(path).map_err(|e| Stop::Bad(e.to_string()))?;
    let meta = f.metadata().map_err(|e| Stop::Bad(e.to_string()))?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(Stop::Bad("not a regular file, or too large".into()));
    }
    extract(std::io::BufReader::new(f), kind, sink)
}

/// Hand every piece of text in an Office file to `sink`.
pub fn extract<R: Read + Seek>(mut reader: R, kind: Kind, sink: &mut Sink<'_>) -> Result<(), Stop> {
    let eocd = check_directory(&mut reader)?;
    // While the ZIP reader loads the table of contents it sees no end record but the one checked:
    // it would otherwise fall back to an earlier one (whose counts were never checked) whenever
    // the checked one does not work out.
    let masking = Rc::new(Cell::new(true));
    let reader = OneEnd { inner: reader, pos: 0, eocd, on: masking.clone() };
    let archive = zip::ZipArchive::new(reader);
    masking.set(false);
    let archive = archive?;
    // Whatever record the reader took its counts from, the limit holds.
    if archive.len() as u64 > MAX_ENTRIES {
        return Err(Stop::Bad("the archive lists too many entries".into()));
    }
    let mut zip = Package { zip: archive, left: MAX_INFLATED };
    let r = match kind {
        Kind::Word => word(&mut zip, sink),
        Kind::Excel => excel(&mut zip, sink),
        Kind::PowerPoint => powerpoint(&mut zip, sink),
    };
    if cancelled() {
        return Err(Stop::Done);
    }
    r
}

const EOCD_SIG: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];
const ZIP64_LOCATOR_SIG: [u8; 4] = [0x50, 0x4b, 0x06, 0x07];

/// Refuse archives whose table of contents is too large to read safely (checked from the
/// end-of-archive record before the ZIP reader loads the table). Returns where that record is.
///
/// Only a plain archive is accepted: exactly one end record in the last 64 KB, ending exactly at
/// the end of the file, with no ZIP64 record in front of it. A crafted file can otherwise show a
/// decoy record with small counts here while the ZIP reader, finding the decoy inconsistent, uses
/// an earlier ZIP64 record listing millions of entries.
fn check_directory<R: Read + Seek>(r: &mut R) -> Result<u64, Stop> {
    let len = r.seek(SeekFrom::End(0)).map_err(|e| Stop::Bad(e.to_string()))?;
    let tail_len = len.min(22 + 65_535);
    let tail_start = len - tail_len;
    r.seek(SeekFrom::Start(tail_start)).map_err(|e| Stop::Bad(e.to_string()))?;
    let mut tail = vec![0u8; tail_len as usize];
    r.read_exact(&mut tail).map_err(|e| Stop::Bad(e.to_string()))?;
    r.seek(SeekFrom::Start(0)).map_err(|e| Stop::Bad(e.to_string()))?;
    let mut found = tail.windows(4).enumerate().filter(|(_, w)| *w == EOCD_SIG).map(|(i, _)| i);
    let at = found.next().ok_or_else(|| Stop::Bad("not a ZIP archive".into()))?;
    if found.next().is_some() {
        return Err(Stop::Bad("the archive has more than one end record".into()));
    }
    let rec = &tail[at..];
    if rec.len() < 22 {
        return Err(Stop::Bad("damaged ZIP archive".into()));
    }
    let u16_at = |o: usize| u16::from_le_bytes([rec[o], rec[o + 1]]) as u64;
    let u32_at = |o: usize| u32::from_le_bytes([rec[o], rec[o + 1], rec[o + 2], rec[o + 3]]) as u64;
    // The record and its comment must end exactly where the file does.
    if 22 + u16_at(20) != rec.len() as u64 {
        return Err(Stop::Bad("damaged ZIP archive".into()));
    }
    if at >= 20 && tail[at - 20..at - 16] == ZIP64_LOCATOR_SIG {
        return Err(Stop::Bad("the archive lists too many entries".into()));
    }
    let (disk, cd_disk) = (u16_at(4), u16_at(6));
    let entries = u16_at(10);
    let size = u32_at(12);
    let offset = u32_at(16);
    let eocd = tail_start + at as u64;
    // 0xFFFF / 0xFFFFFFFF in any field mean "see the ZIP64 record", whose counts are not checked
    // here: Office files that need one are not searched.
    if entries == 0xFFFF || entries > MAX_ENTRIES || size > MAX_DIRECTORY || offset == 0xFFFF_FFFF {
        return Err(Stop::Bad("the archive lists too many entries".into()));
    }
    if disk != 0 || cd_disk != 0 || u16_at(8) != entries || offset + size > eocd {
        return Err(Stop::Bad("damaged ZIP archive".into()));
    }
    Ok(eocd)
}

/// A reader in which every end-of-archive signature except the one at `eocd` reads as zeros
/// while `on` is set (only while the ZIP reader loads the table of contents: the parts' data must
/// come through unchanged).
struct OneEnd<R> {
    inner: R,
    pos: u64,
    eocd: u64,
    on: Rc<Cell<bool>>,
}

impl<R: Read + Seek> Read for OneEnd<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if self.on.get() && n > 0 {
            // A signature can start in this chunk and end in the next: its first byte is masked
            // here, so the bytes after the chunk are looked at (and the reader put back).
            let mut next = [0u8; 3];
            let mut got = 0;
            if (1..=3.min(n)).any(|k| buf[n - k..n] == EOCD_SIG[..k]) {
                while got < 3 {
                    match self.inner.read(&mut next[got..])? {
                        0 => break,
                        m => got += m,
                    }
                }
                self.inner.seek(SeekFrom::Current(-(got as i64)))?;
            }
            for i in 0..n {
                if buf[i] != EOCD_SIG[0] || self.pos + i as u64 == self.eocd {
                    continue;
                }
                let whole = (1..4).all(|k| {
                    let j = i + k;
                    let b = if j < n { Some(buf[j]) } else { next[..got].get(j - n).copied() };
                    b == Some(EOCD_SIG[k])
                });
                if whole {
                    buf[i] = 0;
                }
            }
        }
        self.pos += n as u64;
        Ok(n)
    }
}

impl<R: Seek> Seek for OneEnd<R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        self.pos = self.inner.seek(to)?;
        Ok(self.pos)
    }
}

struct Package<R: Read + Seek> {
    zip: zip::ZipArchive<R>,
    /// Bytes this file may still unpack to.
    left: u64,
}

impl<R: Read + Seek> Package<R> {
    fn names(&self) -> Vec<String> {
        self.zip.file_names().map(|s| s.to_string()).collect()
    }

    /// A part's text, or None if the archive has no such part. Reading more than the file's
    /// remaining allowance stops the whole extraction.
    fn part(&mut self, name: &str) -> Result<Option<String>, Stop> {
        if cancelled() {
            return Err(Stop::Done);
        }
        let f = match self.zip.by_name(name) {
            Ok(f) => f,
            Err(zip::result::ZipError::FileNotFound) => return Ok(None),
            // An unsupported compression method or an encrypted part: leave that part out.
            Err(zip::result::ZipError::UnsupportedArchive(_) | zip::result::ZipError::CompressionMethodNotSupported(_)) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut buf = Vec::new();
        f.take(self.left + 1).read_to_end(&mut buf).map_err(|e| Stop::Bad(e.to_string()))?;
        if buf.len() as u64 > self.left {
            self.left = 0;
            return Err(Stop::Bad("the file unpacks to more than search reads".into()));
        }
        self.left -= buf.len() as u64;
        // The bytes become the text as they are; only a part that is not valid UTF-8 is copied.
        Ok(Some(match String::from_utf8(buf) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        }))
    }

    /// The relationships of a part (at most MAX_RELS; the first one with an id wins).
    fn rels(&mut self, part: &str) -> Result<Rels, Stop> {
        let (dir, file) = part.rsplit_once('/').unwrap_or(("", part));
        let rels_path = if dir.is_empty() { format!("_rels/{file}.rels") } else { format!("{dir}/_rels/{file}.rels") };
        let mut out = Rels::default();
        let Some(xml) = self.part(&rels_path)? else { return Ok(out) };
        let mut seen = 0usize;
        for tok in Xml::new(&xml) {
            if let Tok::Start { name, attrs, .. } = tok {
                if local(name) == "Relationship" {
                    seen += 1;
                    if seen > MAX_RELS {
                        break;
                    }
                    if attr(attrs, "TargetMode").is_some_and(|m| m == "External") {
                        continue;
                    }
                    let id = attr(attrs, "Id").unwrap_or_default().into_owned();
                    let ty = attr(attrs, "Type").unwrap_or_default();
                    let target = attr(attrs, "Target").unwrap_or_default();
                    let target = resolve(dir, &target);
                    if ty.ends_with("/sharedStrings") && out.shared_strings.is_none() {
                        out.shared_strings = Some(target.clone());
                    }
                    if ty.ends_with("/notesSlide") && out.notes.is_none() {
                        out.notes = Some(target.clone());
                    }
                    out.by_id.entry(id).or_insert(target);
                }
            }
        }
        Ok(out)
    }
}

/// A part's relationships: target by id, and the targets of the types search follows.
#[derive(Default)]
struct Rels {
    by_id: HashMap<String, String>,
    shared_strings: Option<String>,
    notes: Option<String>,
}

/// A relationship target as a path inside the archive.
fn resolve(dir: &str, target: &str) -> String {
    let joined = if let Some(abs) = target.strip_prefix('/') { abs.to_string() } else if dir.is_empty() { target.to_string() } else { format!("{dir}/{target}") };
    let mut stack: Vec<&str> = Vec::new();
    for seg in joined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            s => stack.push(s),
        }
    }
    stack.join("/")
}

// ---------- Word ----------

fn word<R: Read + Seek>(zip: &mut Package<R>, sink: &mut Sink<'_>) -> Result<(), Stop> {
    let body = zip.part("word/document.xml")?.ok_or_else(|| Stop::Bad("not a Word document".into()))?;
    let mut n = 0;
    paragraphs(&body, "p", &mut |text| {
        n += 1;
        sink(n, Loc::Paragraph(n), text)
    })?;
    drop(body);
    // Headers, footers, footnotes, endnotes and comments, in a stable order.
    let mut names: Vec<(u8, String)> = zip
        .names()
        .into_iter()
        .filter_map(|name| {
            let file = name.strip_prefix("word/")?;
            let rank = if file.starts_with("header") {
                0
            } else if file.starts_with("footer") {
                1
            } else if file == "footnotes.xml" {
                2
            } else if file == "endnotes.xml" {
                3
            } else if file == "comments.xml" {
                4
            } else {
                return None;
            };
            (file.ends_with(".xml") && !file.contains('/')).then_some((rank, name))
        })
        .collect();
    names.sort();
    for (rank, name) in names {
        let label = ["Header", "Footer", "Footnote", "Endnote", "Comment"][rank as usize];
        let Some(xml) = zip.part(&name)? else { continue };
        paragraphs(&xml, "p", &mut |text| sink(1, Loc::Part(label), text))?;
    }
    Ok(())
}

/// Each non-empty paragraph's text (elements named `para`, text in `t`; tabs and line breaks
/// read as spaces). Paragraphs nested in another (a text box) come out on their own.
///
/// All open paragraphs share one buffer (each starts where the one around it had got to), so a
/// part of nothing but unclosed paragraphs costs no more than its text.
fn paragraphs(xml: &str, para: &str, each: &mut dyn FnMut(&str) -> bool) -> Result<(), Stop> {
    let mut buf = String::new();
    // Where each open paragraph (up to MAX_NESTING deep) starts in `buf`.
    let mut starts: Vec<usize> = Vec::new();
    let mut depth = 0usize;
    let mut in_t = false;
    let flush = |buf: &mut String, from: usize, each: &mut dyn FnMut(&str) -> bool| -> Result<(), Stop> {
        let t = buf[from..].trim();
        let go = t.is_empty() || each(t);
        buf.truncate(from);
        if go {
            Ok(())
        } else {
            Err(Stop::Done)
        }
    };
    for tok in Xml::new(xml) {
        match tok {
            Tok::Start { name, self_closing, .. } => match local(name) {
                n if n == para && !self_closing => {
                    depth += 1;
                    if starts.len() < MAX_NESTING {
                        starts.push(buf.len());
                    }
                }
                "t" if !self_closing => in_t = true,
                "tab" | "br" | "cr" if depth > 0 => buf.push(' '),
                _ => {}
            },
            Tok::End(name) => match local(name) {
                n if n == para && depth > 0 => {
                    depth -= 1;
                    if depth < starts.len() {
                        let from = starts.pop().unwrap_or(0);
                        flush(&mut buf, from, each)?;
                    }
                }
                "t" => in_t = false,
                _ => {}
            },
            Tok::Text(t) if in_t && depth > 0 => buf.push_str(&unescape(t)),
            Tok::CData(t) if in_t && depth > 0 => buf.push_str(t),
            _ => {}
        }
    }
    // Unclosed paragraphs at the end of a damaged part, innermost first.
    while let Some(from) = starts.pop() {
        flush(&mut buf, from, each)?;
    }
    Ok(())
}

// ---------- Excel ----------

fn excel<R: Read + Seek>(zip: &mut Package<R>, sink: &mut Sink<'_>) -> Result<(), Stop> {
    let book = zip.part("xl/workbook.xml")?.ok_or_else(|| Stop::Bad("not an Excel workbook".into()))?;
    let rels = zip.rels("xl/workbook.xml")?;
    let mut sheets: Vec<(String, String)> = Vec::new();
    let mut taken: HashSet<&str> = HashSet::new();
    let mut listed = 0usize;
    for tok in Xml::new(&book) {
        if let Tok::Start { name, attrs, .. } = tok {
            if local(name) == "sheet" {
                listed += 1;
                let id = attr_local(attrs, "id").unwrap_or_default();
                if let Some(target) = rels.by_id.get(id.as_ref()) {
                    if taken.insert(target.as_str()) {
                        let sheet_name = attr(attrs, "name").map(|n| n.into_owned()).unwrap_or_else(|| format!("Sheet{}", sheets.len() + 1));
                        sheets.push((sheet_name, target.clone()));
                    }
                }
                if sheets.len() >= MAX_SHEETS || listed >= MAX_LISTED {
                    break;
                }
            }
        }
    }
    drop(taken);
    drop(book);
    let shared_path = rels.shared_strings.clone().unwrap_or_else(|| "xl/sharedStrings.xml".into());
    drop(rels);
    let shared = match zip.part(&shared_path)? {
        Some(xml) => shared_strings(&xml),
        None => Shared::default(),
    };
    for (sheet, target) in &sheets {
        let Some(xml) = zip.part(target)? else { continue };
        cells(&xml, sheet, &shared, sink)?;
    }
    Ok(())
}

/// A workbook's shared strings: all their text in one buffer, and where each one ends.
#[derive(Default)]
struct Shared {
    text: String,
    ends: Vec<u32>,
}

impl Shared {
    fn get(&self, i: usize) -> Option<&str> {
        let end = *self.ends.get(i)? as usize;
        let start = if i == 0 { 0 } else { self.ends[i - 1] as usize };
        self.text.get(start..end)
    }
    fn end_one(&mut self) {
        self.ends.push(self.text.len() as u32);
    }
    /// Drop the text of a string that was never closed.
    fn discard_open(&mut self) {
        let last = self.ends.last().copied().unwrap_or(0) as usize;
        self.text.truncate(last);
    }
}

/// The workbook's shared strings, in order (rich-text runs joined; phonetic guides left out), at
/// most MAX_SHARED of them.
fn shared_strings(xml: &str) -> Shared {
    let mut out = Shared::default();
    // Text of a part is at most MAX_INFLATED bytes, so every offset fits in a u32.
    let mut open = false;
    let mut in_t = false;
    let mut in_phonetic = false;
    for tok in Xml::new(xml) {
        if out.ends.len() >= MAX_SHARED {
            break;
        }
        match tok {
            Tok::Start { name, self_closing, .. } => match local(name) {
                "si" => {
                    if open {
                        out.discard_open();
                    }
                    open = !self_closing;
                    if self_closing {
                        out.end_one();
                    }
                }
                "rPh" if !self_closing => in_phonetic = true,
                "t" if !self_closing => in_t = true,
                _ => {}
            },
            Tok::End(name) => match local(name) {
                "si" => {
                    out.end_one();
                    open = false;
                }
                "rPh" => in_phonetic = false,
                "t" => in_t = false,
                _ => {}
            },
            Tok::Text(t) if open && in_t && !in_phonetic => out.text.push_str(&unescape(t)),
            Tok::CData(t) if open && in_t && !in_phonetic => out.text.push_str(t),
            _ => {}
        }
    }
    out.ends.shrink_to_fit();
    out
}

fn col_name(mut i: usize) -> String {
    let mut s = Vec::new();
    i += 1;
    while i > 0 {
        let m = (i - 1) % 26;
        s.push(b'A' + m as u8);
        i = (i - 1) / 26;
    }
    s.reverse();
    String::from_utf8(s).unwrap_or_default()
}

/// Each non-empty cell of a sheet, with its reference ("B4") and the value as stored.
fn cells(xml: &str, sheet: &str, shared: &Shared, sink: &mut Sink<'_>) -> Result<(), Stop> {
    let mut row = 0usize;
    let mut col = 0usize;
    let mut cell: Option<(String, String)> = None; // (reference, type)
    let mut value = String::new();
    let mut inline = String::new();
    let mut in_v = false;
    let mut in_t = false;
    for tok in Xml::new(xml) {
        match tok {
            Tok::Start { name, attrs, self_closing } => match local(name) {
                "row" => {
                    row = attr(attrs, "r").and_then(|r| r.parse().ok()).unwrap_or(row.saturating_add(1));
                    col = 0;
                }
                "c" => {
                    let reference = attr(attrs, "r").map(|r| r.into_owned()).unwrap_or_else(|| format!("{}{}", col_name(col), row));
                    col = col.saturating_add(1);
                    if !self_closing {
                        cell = Some((reference, attr(attrs, "t").unwrap_or_default().into_owned()));
                        value.clear();
                        inline.clear();
                    }
                }
                "v" if !self_closing => in_v = true,
                "t" if !self_closing => in_t = true,
                _ => {}
            },
            Tok::End(name) => match local(name) {
                "v" => in_v = false,
                "t" => in_t = false,
                "c" => {
                    let Some((reference, ty)) = cell.take() else { continue };
                    let text: &str = match ty.as_str() {
                        "s" => value.trim().parse::<usize>().ok().and_then(|i| shared.get(i)).unwrap_or(""),
                        "inlineStr" => &inline,
                        "b" => {
                            if value.trim() == "1" {
                                "TRUE"
                            } else {
                                "FALSE"
                            }
                        }
                        _ => &value,
                    };
                    let text = text.trim();
                    if !text.is_empty() && !sink(row.max(1), Loc::Cell { sheet, cell: &reference }, text) {
                        return Err(Stop::Done);
                    }
                }
                _ => {}
            },
            Tok::Text(t) if cell.is_some() && in_v => value.push_str(&unescape(t)),
            Tok::Text(t) if cell.is_some() && in_t => inline.push_str(&unescape(t)),
            Tok::CData(t) if cell.is_some() && in_v => value.push_str(t),
            Tok::CData(t) if cell.is_some() && in_t => inline.push_str(t),
            _ => {}
        }
    }
    Ok(())
}

// ---------- PowerPoint ----------

fn powerpoint<R: Read + Seek>(zip: &mut Package<R>, sink: &mut Sink<'_>) -> Result<(), Stop> {
    let pres = zip.part("ppt/presentation.xml")?.ok_or_else(|| Stop::Bad("not a PowerPoint presentation".into()))?;
    let rels = zip.rels("ppt/presentation.xml")?;
    let mut slides: Vec<String> = Vec::new();
    let mut taken: HashSet<&str> = HashSet::new();
    let mut listed = 0usize;
    for tok in Xml::new(&pres) {
        if let Tok::Start { name, attrs, .. } = tok {
            if local(name) == "sldId" {
                listed += 1;
                let id = attr_local(attrs, "id").unwrap_or_default();
                if let Some(target) = rels.by_id.get(id.as_ref()) {
                    if taken.insert(target.as_str()) {
                        slides.push(target.clone());
                    }
                }
                if slides.len() >= MAX_SLIDES || listed >= MAX_LISTED {
                    break;
                }
            }
        }
    }
    drop(taken);
    drop(pres);
    drop(rels);
    for (i, slide) in slides.iter().enumerate() {
        let n = i + 1;
        let Some(xml) = zip.part(slide)? else { continue };
        paragraphs(&xml, "p", &mut |t| sink(n, Loc::Slide(n), t))?;
        drop(xml);
        if let Some(path) = zip.rels(slide)?.notes {
            if let Some(xml) = zip.part(&path)? {
                // The notes page repeats the slide number in a placeholder: leave bare numbers out.
                paragraphs(&xml, "p", &mut |t| t.chars().all(|c| c.is_ascii_digit()) || sink(n, Loc::Notes(n), t))?;
            }
        }
    }
    Ok(())
}

// ---------- a small markup scanner ----------

#[derive(Debug, PartialEq)]
enum Tok<'a> {
    Start { name: &'a str, attrs: &'a str, self_closing: bool },
    End(&'a str),
    /// Text between tags, still escaped.
    Text(&'a str),
    CData(&'a str),
}

/// Splits markup into tags and text. Comments, processing instructions and declarations are
/// skipped; nothing is resolved or fetched (entities other than the five built-in ones and
/// character references are left as they are).
struct Xml<'a> {
    s: &'a str,
    i: usize,
    /// Tokens handed out; every few thousand the search's cancel flag is looked at.
    n: u32,
}

impl<'a> Xml<'a> {
    fn new(s: &'a str) -> Self {
        Xml { s, i: 0, n: 0 }
    }
}

impl<'a> Iterator for Xml<'a> {
    type Item = Tok<'a>;
    fn next(&mut self) -> Option<Tok<'a>> {
        self.n = self.n.wrapping_add(1);
        if self.n.is_multiple_of(4096) && cancelled() {
            // A cancelled search ends the part here; the next part or text handed out stops it.
            self.i = self.s.len();
            return None;
        }
        loop {
            let rest = &self.s[self.i..];
            if rest.is_empty() {
                return None;
            }
            if !rest.starts_with('<') {
                let end = rest.find('<').unwrap_or(rest.len());
                self.i += end;
                return Some(Tok::Text(&rest[..end]));
            }
            if let Some(body) = rest.strip_prefix("<!--") {
                self.i += 4 + body.find("-->").map(|e| e + 3).unwrap_or(body.len());
                continue;
            }
            if let Some(body) = rest.strip_prefix("<![CDATA[") {
                let end = body.find("]]>").unwrap_or(body.len());
                self.i += 9 + (end + 3).min(body.len());
                return Some(Tok::CData(&body[..end]));
            }
            // Find the closing '>', skipping quoted attribute values (which may contain '>').
            let bytes = rest.as_bytes();
            let mut j = 1;
            let mut quote = 0u8;
            while j < bytes.len() {
                let b = bytes[j];
                if quote != 0 {
                    if b == quote {
                        quote = 0;
                    }
                } else if b == b'"' || b == b'\'' {
                    quote = b;
                } else if b == b'>' {
                    break;
                }
                j += 1;
            }
            if j >= bytes.len() {
                self.i = self.s.len();
                return None;
            }
            self.i += j + 1;
            let inner = &rest[1..j];
            if inner.starts_with('?') || inner.starts_with('!') {
                continue;
            }
            if let Some(name) = inner.strip_prefix('/') {
                return Some(Tok::End(name.trim()));
            }
            let (inner, self_closing) = match inner.strip_suffix('/') {
                Some(x) => (x, true),
                None => (inner, false),
            };
            let split = inner.find(|c: char| c.is_ascii_whitespace()).unwrap_or(inner.len());
            return Some(Tok::Start { name: &inner[..split], attrs: &inner[split..], self_closing });
        }
    }
}

/// An element or attribute name without its namespace prefix.
fn local(name: &str) -> &str {
    name.rsplit_once(':').map(|(_, l)| l).unwrap_or(name)
}

/// Attributes as (name, raw value) pairs.
fn attrs_iter(attrs: &str) -> impl Iterator<Item = (&str, &str)> {
    let mut rest = attrs;
    std::iter::from_fn(move || {
        let eq = rest.find('=')?;
        let name = rest[..eq].trim();
        let after = rest[eq + 1..].trim_start();
        let q = after.chars().next()?;
        if q != '"' && q != '\'' {
            return None;
        }
        let close = after[1..].find(q)?;
        let value = &after[1..1 + close];
        rest = &after[close + 2..];
        Some((name, value))
    })
}

/// An attribute's value by exact name, unescaped.
fn attr<'a>(attrs: &'a str, name: &str) -> Option<Cow<'a, str>> {
    attrs_iter(attrs).find(|(n, _)| *n == name).map(|(_, v)| unescape(v))
}

/// An attribute's value by name whatever its prefix (`r:id`), unescaped.
fn attr_local<'a>(attrs: &'a str, name: &str) -> Option<Cow<'a, str>> {
    attrs_iter(attrs).find(|(n, _)| n.contains(':') && local(n) == name).map(|(_, v)| unescape(v))
}

/// Resolve the five built-in entities and character references.
fn unescape(s: &str) -> Cow<'_, str> {
    if !s.contains('&') {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        // An entity is short: only the next 13 bytes are looked at, so text full of '&' with no
        // ';' stays linear (searching the whole rest of the text each time was quadratic).
        let semi = tail.as_bytes()[..tail.len().min(13)].iter().position(|&b| b == b';');
        let decoded = semi.and_then(|i| {
            let ent = &tail[1..i];
            let ch = match ent {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if ent.starts_with("#x") || ent.starts_with("#X") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
                _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            ch.map(|c| (c, i))
        });
        match decoded {
            Some((c, i)) => {
                out.push(c);
                rest = &tail[i + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn unescape_is_linear_on_many_ampersands() {
        let text = "&".repeat(2_000_000);
        let t = std::time::Instant::now();
        assert_eq!(super::unescape(&text).len(), text.len());
        assert!(t.elapsed().as_millis() < 2000, "took {:?}", t.elapsed());
        assert_eq!(super::unescape("a &amp; b &#x41;&lt;&bogus; &"), "a & b A<&bogus; &");
    }

    use super::*;
    use std::io::{Cursor, Write};

    /// A ZIP archive of (name, content) pairs, deflated.
    fn zip_of(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, content) in parts {
            w.start_file(*name, opts).unwrap();
            w.write_all(content.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    type Found = Vec<(usize, String, String)>;

    fn all(bytes: Vec<u8>, kind: Kind) -> (Found, Result<(), Stop>) {
        let mut out = Vec::new();
        let r = extract(Cursor::new(bytes), kind, &mut |line, loc, text| {
            out.push((line, loc.to_string(), text.to_string()));
            true
        });
        (out, r)
    }

    const W: &str = r#"xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main""#;

    #[test]
    fn word_paragraphs_headers_and_notes() {
        let doc = format!(
            r#"<?xml version="1.0"?><w:document {W}><w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly report</w:t></w:r></w:p>
            <w:p/>
            <w:p><w:r><w:t xml:space="preserve">Revenue </w:t></w:r><w:r><w:t>grew &amp; costs &#x2193;</w:t></w:r><w:r><w:tab/><w:t>fell</w:t></w:r></w:p>
            <w:p><w:r><w:delText>deleted words</w:delText><w:instrText>PAGE</w:instrText><w:t><![CDATA[a <raw> bit]]></w:t></w:r></w:p>
            </w:body></w:document>"#
        );
        let header = format!(r#"<w:hdr {W}><w:p><w:r><w:t>ACME confidential</w:t></w:r></w:p></w:hdr>"#);
        let notes = format!(r#"<w:footnotes {W}><w:footnote><w:p><w:r><w:t>See the appendix</w:t></w:r></w:p></w:footnote></w:footnotes>"#);
        let bytes = zip_of(&[("word/document.xml", &doc), ("word/header1.xml", &header), ("word/footnotes.xml", &notes), ("word/styles.xml", "<w:t>not text</w:t>")]);
        let (out, r) = all(bytes, Kind::Word);
        assert_eq!(r, Ok(()));
        assert_eq!(
            out,
            vec![
                (1, "Paragraph 1".into(), "Quarterly report".into()),
                (2, "Paragraph 2".into(), "Revenue grew & costs \u{2193} fell".into()),
                (3, "Paragraph 3".into(), "a <raw> bit".into()),
                (1, "Header".into(), "ACME confidential".into()),
                (1, "Footnote".into(), "See the appendix".into()),
            ]
        );
    }

    #[test]
    fn word_text_boxes_come_out_as_their_own_paragraphs() {
        let doc = format!(r#"<w:document {W}><w:body><w:p><w:r><w:t>Before</w:t></w:r><w:r><w:txbxContent><w:p><w:r><w:t>Inside box</w:t></w:r></w:p></w:txbxContent></w:r><w:r><w:t> after</w:t></w:r></w:p></w:body></w:document>"#);
        let (out, _) = all(zip_of(&[("word/document.xml", &doc)]), Kind::Word);
        let texts: Vec<_> = out.iter().map(|o| o.2.as_str()).collect();
        assert_eq!(texts, vec!["Inside box", "Before after"]);
    }

    #[test]
    fn excel_shared_inline_numbers_and_sheet_names() {
        let book = r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>
            <sheet name="Budget &gt; 2026" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/><sheet name="Again" sheetId="3" r:id="rId1"/></sheets></workbook>"#;
        let rels = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
            <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
            <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>"#;
        let ss = r#"<sst><si><t>Rent</t></si><si><r><t>Fo</t></r><r><t>od</t></r><rPh><t>phonetic</t></rPh></si></sst>"#;
        let s1 = r#"<worksheet><sheetData><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2"><v>1200</v></c></row>
            <row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="b"><v>1</v></c><c r="C3"><f>SUM(B2:B3)</f><v></v></c></row></sheetData></worksheet>"#;
        let s2 = r#"<worksheet><sheetData><row><c t="inlineStr"><is><t>Second sheet</t></is></c><c t="str"><f>A1</f><v>calc &lt;ok&gt;</v></c></row></sheetData></worksheet>"#;
        let bytes = zip_of(&[("xl/workbook.xml", book), ("xl/_rels/workbook.xml.rels", rels), ("xl/sharedStrings.xml", ss), ("xl/worksheets/sheet1.xml", s1), ("xl/worksheets/sheet2.xml", s2)]);
        let (out, r) = all(bytes, Kind::Excel);
        assert_eq!(r, Ok(()));
        assert_eq!(
            out,
            vec![
                (2, "Budget > 2026!A2".into(), "Rent".into()),
                (2, "Budget > 2026!B2".into(), "1200".into()),
                (3, "Budget > 2026!A3".into(), "Food".into()),
                (3, "Budget > 2026!B3".into(), "TRUE".into()),
                (1, "Notes!A1".into(), "Second sheet".into()),
                (1, "Notes!B1".into(), "calc <ok>".into()),
            ]
        );
    }

    #[test]
    fn powerpoint_slides_in_order_with_notes() {
        let pres = r#"<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>"#;
        let rels = r#"<Relationships><Relationship Id="rId2" Type=".../slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type=".../slide" Target="slides/slide2.xml"/><Relationship Id="rId9" Type=".../hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>"#;
        let slide1 = r#"<p:sld xmlns:a="a" xmlns:p="p"><p:txBody><a:p><a:r><a:t>Roadmap</a:t></a:r></a:p><a:p><a:r><a:t>Windows first,</a:t></a:r><a:br/><a:r><a:t>then Android</a:t></a:r></a:p></p:txBody></p:sld>"#;
        let slide2 = r#"<p:sld><a:p><a:r><a:t>Thanks</a:t></a:r></a:p></p:sld>"#;
        let srels = r#"<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>"#;
        let notes = r#"<p:notes><a:p><a:r><a:t>Say hello</a:t></a:r></a:p><a:p><a:fld><a:t>2</a:t></a:fld></a:p></p:notes>"#;
        let bytes = zip_of(&[
            ("ppt/presentation.xml", pres),
            ("ppt/_rels/presentation.xml.rels", rels),
            ("ppt/slides/slide1.xml", slide1),
            ("ppt/slides/slide2.xml", slide2),
            ("ppt/slides/_rels/slide1.xml.rels", srels),
            ("ppt/notesSlides/notesSlide1.xml", notes),
        ]);
        let (out, r) = all(bytes, Kind::PowerPoint);
        assert_eq!(r, Ok(()));
        assert_eq!(
            out,
            vec![
                (1, "Slide 1".into(), "Thanks".into()),
                (2, "Slide 2".into(), "Roadmap".into()),
                (2, "Slide 2".into(), "Windows first, then Android".into()),
                (2, "Slide 2 notes".into(), "Say hello".into()),
            ]
        );
    }

    #[test]
    fn stops_when_the_caller_has_enough() {
        let doc = format!(r#"<w:document {W}><w:body><w:p><w:r><w:t>one</w:t></w:r></w:p><w:p><w:r><w:t>two</w:t></w:r></w:p></w:body></w:document>"#);
        let mut seen = 0;
        let r = extract(Cursor::new(zip_of(&[("word/document.xml", &doc)])), Kind::Word, &mut |_, _, _| {
            seen += 1;
            false
        });
        assert_eq!(r, Err(Stop::Done));
        assert_eq!(seen, 1);
    }

    #[test]
    fn a_zip_bomb_is_cut_off_at_the_limit() {
        // 60 MB of one repeated paragraph compresses to well under a megabyte.
        let para = format!("<w:p><w:r><w:t>{}</w:t></w:r></w:p>", "a".repeat(1000));
        let mut doc = format!("<w:document {W}><w:body>");
        while (doc.len() as u64) < MAX_INFLATED + 10 * 1024 * 1024 {
            doc.push_str(&para);
        }
        doc.push_str("<w:p><w:r><w:t>needle at the end</w:t></w:r></w:p></w:body></w:document>");
        let bytes = zip_of(&[("word/document.xml", &doc)]);
        assert!(bytes.len() < 2 * 1024 * 1024);
        let (out, r) = all(bytes, Kind::Word);
        assert!(matches!(r, Err(Stop::Bad(_))));
        assert!(out.is_empty());
    }

    #[test]
    fn declared_sizes_are_not_trusted() {
        // Rewrite the sizes the archive claims for its part to something tiny: the real size
        // still counts (the limit is on bytes actually unpacked).
        let doc = format!("<w:document {W}><w:body><w:p><w:r><w:t>{}</w:t></w:r></w:p></w:body></w:document>", "b".repeat(5000));
        let mut bytes = zip_of(&[("word/document.xml", &doc)]);
        // Central directory entry: signature 50 4b 01 02, uncompressed size at offset 24.
        let cd = bytes.windows(4).position(|w| w == [0x50, 0x4b, 0x01, 0x02]).unwrap();
        bytes[cd + 24..cd + 28].copy_from_slice(&10u32.to_le_bytes());
        bytes[22..26].copy_from_slice(&10u32.to_le_bytes());
        let mut total = 0usize;
        let _ = extract(Cursor::new(bytes), Kind::Word, &mut |_, _, t| {
            total += t.len();
            true
        });
        // Whatever the reader does with the false size, nothing panics and nothing exceeds the limit.
        assert!(total as u64 <= MAX_INFLATED);
    }

    #[test]
    fn not_office_files_are_refused_quietly() {
        assert!(matches!(all(b"hello".to_vec(), Kind::Word).1, Err(Stop::Bad(_))));
        assert!(matches!(all(zip_of(&[("other.xml", "<a/>")]), Kind::Excel).1, Err(Stop::Bad(_))));
        // An archive whose table of contents claims too many entries is not opened.
        let mut bytes = zip_of(&[("word/document.xml", "<w:document/>")]);
        let end = bytes.windows(4).rposition(|w| w == [0x50, 0x4b, 0x05, 0x06]).unwrap();
        bytes[end + 10..end + 12].copy_from_slice(&0xFFFFu16.to_le_bytes());
        assert!(matches!(all(bytes, Kind::Word).1, Err(Stop::Bad(_))));
    }

    #[test]
    fn scanner_handles_quotes_comments_and_entities() {
        let toks: Vec<_> = Xml::new(r#"<?xml?><!-- <a> --><a b="x>y" c='1'>t &amp; u<b/></a>"#).collect();
        assert_eq!(
            toks,
            vec![
                Tok::Start { name: "a", attrs: r#" b="x>y" c='1'"#, self_closing: false },
                Tok::Text("t &amp; u"),
                Tok::Start { name: "b", attrs: "", self_closing: true },
                Tok::End("a"),
            ]
        );
        assert_eq!(attr(r#" b="x&gt;y" c='1'"#, "b").unwrap(), "x>y");
        assert_eq!(unescape("&#65;&#x42;&bogus;&"), "AB&bogus;&");
        assert_eq!(resolve("ppt/slides", "../notesSlides/n1.xml"), "ppt/notesSlides/n1.xml");
        assert_eq!(resolve("xl", "/xl/worksheets/s.xml"), "xl/worksheets/s.xml");
        assert_eq!(col_name(0), "A");
        assert_eq!(col_name(27), "AB");
    }

    // ---------- crafted files (security review) ----------

    /// Per-thread allocation accounting, so a test can bound what one extraction holds at once
    /// (other tests run on other threads and do not count).
    mod alloc_count {
        use std::alloc::{GlobalAlloc, Layout, System};
        use std::cell::Cell;
        thread_local! {
            static NOW: Cell<isize> = const { Cell::new(0) };
            static PEAK: Cell<isize> = const { Cell::new(0) };
        }
        pub struct Counting;
        unsafe impl GlobalAlloc for Counting {
            unsafe fn alloc(&self, l: Layout) -> *mut u8 {
                let _ = NOW.try_with(|n| {
                    n.set(n.get() + l.size() as isize);
                    let _ = PEAK.try_with(|p| p.set(p.get().max(n.get())));
                });
                unsafe { System.alloc(l) }
            }
            unsafe fn dealloc(&self, ptr: *mut u8, l: Layout) {
                let _ = NOW.try_with(|n| n.set(n.get() - l.size() as isize));
                unsafe { System.dealloc(ptr, l) }
            }
            unsafe fn realloc(&self, ptr: *mut u8, l: Layout, new: usize) -> *mut u8 {
                let _ = NOW.try_with(|n| {
                    n.set(n.get() - l.size() as isize + new as isize);
                    let _ = PEAK.try_with(|p| p.set(p.get().max(n.get())));
                });
                unsafe { System.realloc(ptr, l, new) }
            }
        }
        #[global_allocator]
        static A: Counting = Counting;
        /// Bytes allocated by this thread at its peak while `f` ran, above what it held before.
        pub fn peak_during<T>(f: impl FnOnce() -> T) -> (T, usize) {
            let base = NOW.with(|n| n.get());
            PEAK.with(|p| p.set(base));
            let out = f();
            (out, (PEAK.with(|p| p.get()) - base).max(0) as usize)
        }
    }
    use alloc_count::peak_during;

    /// A ZIP of parts given as bytes, stored with fast compression (large crafted parts).
    fn zip_bytes(parts: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).compression_level(Some(1));
        for (name, content) in parts {
            w.start_file(*name, opts).unwrap();
            w.write_all(content).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn repeat_to(head: &str, unit: &str, tail: &str, size: usize) -> Vec<u8> {
        let mut s = String::with_capacity(size + head.len() + tail.len());
        s.push_str(head);
        while s.len() + unit.len() <= size {
            s.push_str(unit);
        }
        s.push_str(tail);
        s.into_bytes()
    }

    fn timed<T>(f: impl FnOnce() -> T) -> (T, std::time::Duration) {
        let t = std::time::Instant::now();
        let out = f();
        (out, t.elapsed())
    }

    #[test]
    fn excel_sheet_lookup_is_not_quadratic() {
        // 4 MB of sheets that point nowhere, and 4 MB of relationships none of them names.
        let book = repeat_to("<workbook><sheets>", r#"<sheet r:id="b"/>"#, "</sheets></workbook>", 4 << 20);
        let rels = repeat_to("<Relationships>", r#"<Relationship Id="a" Target="x"/>"#, "</Relationships>", 4 << 20);
        let bytes = zip_bytes(&[("xl/workbook.xml", &book), ("xl/_rels/workbook.xml.rels", &rels)]);
        let ((out, r), took) = timed(|| all(bytes, Kind::Excel));
        eprintln!("excel crafted sheets/rels: {took:?} {r:?}");
        assert!(out.is_empty());
        assert!(took.as_secs_f64() < 5.0, "took {took:?}");
    }

    #[test]
    fn powerpoint_slide_lookup_is_not_quadratic() {
        let pres = repeat_to("<p:presentation><p:sldIdLst>", r#"<p:sldId r:id="b"/>"#, "</p:sldIdLst></p:presentation>", 4 << 20);
        let rels = repeat_to("<Relationships>", r#"<Relationship Id="a" Target="x"/>"#, "</Relationships>", 4 << 20);
        let bytes = zip_bytes(&[("ppt/presentation.xml", &pres), ("ppt/_rels/presentation.xml.rels", &rels)]);
        let ((out, r), took) = timed(|| all(bytes, Kind::PowerPoint));
        eprintln!("pptx crafted slides/rels: {took:?} {r:?}");
        assert!(out.is_empty());
        assert!(took.as_secs_f64() < 5.0, "took {took:?}");
    }

    const BIG: usize = 49 << 20;

    #[test]
    fn unclosed_paragraphs_do_not_multiply_memory() {
        let doc = repeat_to("<w:document><w:body>", "<w:p>", "<w:t>needle</w:t>", BIG);
        let bytes = zip_bytes(&[("word/document.xml", &doc)]);
        drop(doc);
        let ((out, _), peak) = peak_during(|| all(bytes, Kind::Word));
        eprintln!("word 49 MB of <w:p>: peak {} MB", peak >> 20);
        assert_eq!(out.len(), 1);
        assert!(peak < 130 << 20, "peak {} MB", peak >> 20);
    }

    #[test]
    fn many_shared_strings_do_not_multiply_memory() {
        let book = r#"<workbook><sheets><sheet name="S" r:id="r1"/></sheets></workbook>"#;
        let rels = r#"<Relationships><Relationship Id="r1" Target="worksheets/s.xml"/></Relationships>"#;
        let ss = repeat_to("<sst>", "<si/>", "<si><t>needle</t></si></sst>", BIG);
        let sheet = r#"<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>"#;
        let bytes = zip_bytes(&[("xl/workbook.xml", book.as_bytes()), ("xl/_rels/workbook.xml.rels", rels.as_bytes()), ("xl/sharedStrings.xml", &ss), ("xl/worksheets/s.xml", sheet.as_bytes())]);
        drop(ss);
        let ((_, r), peak) = peak_during(|| all(bytes, Kind::Excel));
        eprintln!("xlsx 49 MB of <si/>: peak {} MB {r:?}", peak >> 20);
        assert!(peak < 160 << 20, "peak {} MB", peak >> 20);
    }

    #[test]
    fn huge_relationship_lists_do_not_multiply_memory() {
        let book = r#"<workbook><sheets><sheet name="S" r:id="r1"/></sheets></workbook>"#;
        let rels = repeat_to("<Relationships>", r#"<Relationship Id="a" Target="b"/>"#, "</Relationships>", BIG);
        let bytes = zip_bytes(&[("xl/workbook.xml", book.as_bytes()), ("xl/_rels/workbook.xml.rels", &rels)]);
        drop(rels);
        let ((_, r), peak) = peak_during(|| all(bytes, Kind::Excel));
        eprintln!("xlsx 49 MB of rels: peak {} MB {r:?}", peak >> 20);
        assert!(peak < 130 << 20, "peak {} MB", peak >> 20);
    }

    #[test]
    fn zip64_cannot_bypass_the_entry_limit() {
        // A classic end record that defers to a ZIP64 record claiming a million entries.
        let mut bytes = zip_of(&[("word/document.xml", "<w:document><w:p><w:t>x</w:t></w:p></w:document>")]);
        let end = bytes.len() - 22;
        assert_eq!(&bytes[end..end + 4], &[0x50, 0x4b, 0x05, 0x06]);
        let cd_size = u32::from_le_bytes(bytes[end + 12..end + 16].try_into().unwrap()) as u64;
        let cd_off = u32::from_le_bytes(bytes[end + 16..end + 20].try_into().unwrap()) as u64;
        let classic = bytes.split_off(end);
        let z64_at = bytes.len() as u64;
        let mut z64 = Vec::new();
        z64.extend_from_slice(&[0x50, 0x4b, 0x06, 0x06]);
        z64.extend_from_slice(&44u64.to_le_bytes());
        z64.extend_from_slice(&45u16.to_le_bytes());
        z64.extend_from_slice(&45u16.to_le_bytes());
        z64.extend_from_slice(&0u32.to_le_bytes());
        z64.extend_from_slice(&0u32.to_le_bytes());
        z64.extend_from_slice(&1_000_000u64.to_le_bytes());
        z64.extend_from_slice(&1_000_000u64.to_le_bytes());
        z64.extend_from_slice(&cd_size.to_le_bytes());
        z64.extend_from_slice(&cd_off.to_le_bytes());
        z64.extend_from_slice(&[0x50, 0x4b, 0x06, 0x07]);
        z64.extend_from_slice(&0u32.to_le_bytes());
        z64.extend_from_slice(&z64_at.to_le_bytes());
        z64.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&z64);
        let mut classic = classic;
        classic[16..20].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        bytes.extend_from_slice(&classic);
        let ((out, r), peak) = peak_during(|| all(bytes, Kind::Word));
        eprintln!("zip64 1M entries: peak {} KB {r:?}", peak >> 10);
        assert!(out.is_empty());
        assert!(matches!(r, Err(Stop::Bad(_))));
    }

    /// The archive rewritten to use a ZIP64 end record (listing its real entries, so the ZIP
    /// reader accepts it), with the classic end record deferring to it.
    fn as_zip64(mut bytes: Vec<u8>) -> Vec<u8> {
        let end = bytes.len() - 22;
        assert_eq!(&bytes[end..end + 4], &EOCD_SIG);
        let entries = u16::from_le_bytes(bytes[end + 10..end + 12].try_into().unwrap()) as u64;
        let cd_size = u32::from_le_bytes(bytes[end + 12..end + 16].try_into().unwrap()) as u64;
        let cd_off = u32::from_le_bytes(bytes[end + 16..end + 20].try_into().unwrap()) as u64;
        let mut classic = bytes.split_off(end);
        let z64_at = bytes.len() as u64;
        bytes.extend_from_slice(&[0x50, 0x4b, 0x06, 0x06]);
        bytes.extend_from_slice(&44u64.to_le_bytes());
        bytes.extend_from_slice(&45u16.to_le_bytes());
        bytes.extend_from_slice(&45u16.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&entries.to_le_bytes());
        bytes.extend_from_slice(&entries.to_le_bytes());
        bytes.extend_from_slice(&cd_size.to_le_bytes());
        bytes.extend_from_slice(&cd_off.to_le_bytes());
        bytes.extend_from_slice(&ZIP64_LOCATOR_SIG);
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&z64_at.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        classic[8..12].copy_from_slice(&[0xFF; 4]);
        classic[16..20].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        bytes.extend_from_slice(&classic);
        bytes
    }

    /// A classic end record listing `entries` entries in a directory of `size` bytes at `offset`.
    fn end_record(entries: u16, size: u32, offset: u32) -> Vec<u8> {
        let mut r = EOCD_SIG.to_vec();
        r.extend_from_slice(&[0; 4]);
        r.extend_from_slice(&entries.to_le_bytes());
        r.extend_from_slice(&entries.to_le_bytes());
        r.extend_from_slice(&size.to_le_bytes());
        r.extend_from_slice(&offset.to_le_bytes());
        r.extend_from_slice(&0u16.to_le_bytes());
        r
    }

    const DOC: &str = "<w:document><w:p><w:t>hidden text</w:t></w:p></w:document>";

    #[test]
    fn zip64_archive_is_read_by_the_zip_reader() {
        // The layout used below is valid: the ZIP reader opens it (and search refuses it).
        let bytes = as_zip64(zip_of(&[("word/document.xml", DOC)]));
        assert_eq!(zip::ZipArchive::new(Cursor::new(bytes.clone())).unwrap().len(), 1);
        assert!(matches!(all(bytes, Kind::Word).1, Err(Stop::Bad(_))));
    }

    #[test]
    fn decoy_end_record_in_the_comment_is_refused() {
        // The real (ZIP64) end record's comment holds a decoy with small counts, at the very end
        // of the file. The decoy is inconsistent, so the ZIP reader skips it and uses the ZIP64
        // record, which could list millions of entries.
        let mut bytes = as_zip64(zip_of(&[("word/document.xml", DOC)]));
        let n = bytes.len();
        bytes[n - 2..].copy_from_slice(&22u16.to_le_bytes());
        bytes.extend_from_slice(&end_record(1, 46, 0xFFFF_FFF0));
        assert_eq!(zip::ZipArchive::new(Cursor::new(bytes.clone())).unwrap().len(), 1);
        let (out, r) = all(bytes, Kind::Word);
        assert!(out.is_empty());
        assert!(matches!(r, Err(Stop::Bad(_))), "{r:?}");
    }

    #[test]
    fn decoy_end_record_far_after_the_real_one_is_refused() {
        // The ZIP64 end record sits more than 64 KB before the end of the file, out of sight of
        // the check; the decoy at the end passes every check but its directory does not parse,
        // so the ZIP reader would fall back to the ZIP64 record.
        let plain = zip_of(&[("word/document.xml", DOC)]);
        let end = plain.len() - 22;
        let cd_size = u32::from_le_bytes(plain[end + 12..end + 16].try_into().unwrap());
        let cd_off = u32::from_le_bytes(plain[end + 16..end + 20].try_into().unwrap());
        let mut bytes = as_zip64(plain);
        bytes.extend_from_slice(&vec![0u8; 70_000]);
        // Two entries in a directory that holds one, followed by the ZIP64 record (not an entry).
        bytes.extend_from_slice(&end_record(2, cd_size, cd_off));
        assert_eq!(zip::ZipArchive::new(Cursor::new(bytes.clone())).unwrap().len(), 1);
        let (out, r) = all(bytes, Kind::Word);
        assert!(out.is_empty());
        assert!(matches!(r, Err(Stop::Bad(_))), "{r:?}");
    }

    #[test]
    fn plain_archives_with_a_comment_or_signature_bytes_in_parts_still_open() {
        // An end-record signature inside a stored part (not in the last 64 KB) does not disturb
        // reading the part.
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        w.start_file("word/document.xml", stored).unwrap();
        let doc = format!("<w:document><w:p><w:t>sig PK\u{5}\u{6} kept</w:t></w:p>{}</w:document>", " ".repeat(80_000));
        w.write_all(doc.as_bytes()).unwrap();
        w.set_comment("a comment").unwrap();
        let bytes = w.finish().unwrap().into_inner();
        let (out, r) = all(bytes, Kind::Word);
        assert_eq!(r, Ok(()));
        assert_eq!(out[0].2, "sig PK\u{5}\u{6} kept");
    }

    #[test]
    fn huge_row_numbers_do_not_panic() {
        let book = r#"<workbook><sheets><sheet name="S" r:id="r1"/></sheets></workbook>"#;
        let rels = r#"<Relationships><Relationship Id="r1" Target="worksheets/s.xml"/></Relationships>"#;
        let sheet = r#"<worksheet><sheetData><row r="18446744073709551615"/><row><c><v>after</v></c></row></sheetData></worksheet>"#;
        let bytes = zip_of(&[("xl/workbook.xml", book), ("xl/_rels/workbook.xml.rels", rels), ("xl/worksheets/s.xml", sheet)]);
        let (out, r) = all(bytes, Kind::Excel);
        assert_eq!(r, Ok(()));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].2, "after");
    }

    #[test]
    fn extensions() {
        assert_eq!(kind_of(Path::new("a/Report.DOCX")), Some(Kind::Word));
        assert_eq!(kind_of(Path::new("b.xlsm")), Some(Kind::Excel));
        assert_eq!(kind_of(Path::new("c.pptx")), Some(Kind::PowerPoint));
        assert_eq!(kind_of(Path::new("d.doc")), None);
        assert_eq!(kind_of(Path::new("e.pdf")), None);
    }
}
