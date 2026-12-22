//! Search across projects: project metadata, file names, and file contents.
//! Bounded by result count, file size, and a wall-clock deadline; cancellable.
//! Respects .gitignore and skips binary files, so it stays fast on real workspaces.

use std::io::Read;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use crate::workspace::Project;
use crate::{Error, Result};

#[derive(Debug, Clone, Deserialize)]
pub struct SearchQuery {
    pub q: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default = "default_true")]
    pub content: bool,
    #[serde(default)]
    pub project_ids: Vec<i64>,
    #[serde(default = "default_limit")]
    pub limit: usize,
}
fn default_true() -> bool { true }
fn default_limit() -> usize { 200 }

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Hit {
    Project { project_id: i64, name: String, path: String, reason: String },
    File { project_id: i64, project: String, path: String },
    Line { project_id: i64, project: String, path: String, line: u32, text: String },
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult { pub hits: Vec<Hit>, pub files_scanned: u64, pub truncated: bool, pub timed_out: bool, pub duration_ms: u64 }

const MAX_FILE: u64 = 1024 * 1024;

pub fn search(projects: &[Project], q: &SearchQuery, cancel: &CancellationToken, deadline: Duration) -> Result<SearchResult> {
    let start = Instant::now();
    let needle = q.q.trim();
    if needle.is_empty() { return Err(Error::invalid("empty query")); }
    if needle.len() > 500 { return Err(Error::invalid("query too long")); }
    let pattern = if q.regex { needle.to_string() } else { regex::escape(needle) };
    let re = regex::RegexBuilder::new(&pattern).case_insensitive(!q.case_sensitive).size_limit(1 << 20).build()
        .map_err(|e| Error::invalid(format!("invalid regex: {e}")))?;
    let limit = q.limit.clamp(1, 1000);
    let mut hits = vec![];
    let mut files_scanned = 0u64;
    let (mut truncated, mut timed_out) = (false, false);
    let selected: Vec<&Project> = projects.iter().filter(|p| !p.missing && (q.project_ids.is_empty() || q.project_ids.contains(&p.id))).collect();

    for p in &selected {
        let hay = format!("{} {} {} {}", p.name, p.path, p.languages.iter().map(|l| l.name.as_str()).collect::<Vec<_>>().join(" "), p.frameworks.join(" "));
        if re.is_match(&hay) {
            hits.push(Hit::Project { project_id: p.id, name: p.name.clone(), path: p.path.clone(), reason: "metadata".into() });
        }
    }
    'outer: for p in &selected {
        let walker = ignore::WalkBuilder::new(PathBuf::from(&p.path)).hidden(true).git_ignore(true).max_depth(Some(12))
            .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | "target" | ".git" | "dist" | "build")))
            .build();
        for e in walker.flatten() {
            if cancel.is_cancelled() { return Err(Error::Cancelled); }
            if start.elapsed() > deadline { timed_out = true; break 'outer; }
            if hits.len() >= limit { truncated = true; break 'outer; }
            if !e.file_type().is_some_and(|t| t.is_file()) { continue; }
            let rel = e.path().strip_prefix(&p.path).unwrap_or(e.path()).to_string_lossy().to_string();
            if re.is_match(&rel) { hits.push(Hit::File { project_id: p.id, project: p.name.clone(), path: rel.clone() }); }
            if !q.content { continue; }
            if e.metadata().map(|m| m.len() > MAX_FILE).unwrap_or(true) { continue; }
            let mut buf = Vec::new();
            if std::fs::File::open(e.path()).and_then(|mut f| f.read_to_end(&mut buf)).is_err() { continue; }
            files_scanned += 1;
            if buf[..buf.len().min(8192)].contains(&0) { continue; } // binary
            let text = String::from_utf8_lossy(&buf);
            let mut per_file = 0;
            for (i, line) in text.lines().enumerate() {
                if re.is_match(line) {
                    hits.push(Hit::Line { project_id: p.id, project: p.name.clone(), path: rel.clone(), line: i as u32 + 1, text: crate::util::truncate(line.trim(), 240) });
                    per_file += 1;
                    if per_file >= 20 || hits.len() >= limit { break; }
                }
            }
        }
    }
    Ok(SearchResult { hits, files_scanned, truncated, timed_out, duration_ms: start.elapsed().as_millis() as u64 })
}
