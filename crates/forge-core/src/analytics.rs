//! Aggregations behind the analytics views. Everything is computed from recorded data
//! (workflow runs, projects, git history) — nothing is estimated or synthesized.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Duration;
use serde::Serialize;
use crate::{db::Db, util::now_ms, workspace, Result};

const DAY: i64 = 86_400_000;

/// (workflow_id, name, status, created_at, started_at, finished_at, error)
type RunRow = (String, String, String, i64, Option<i64>, Option<i64>, Option<String>);

#[derive(Debug, Serialize, Default)]
pub struct DayOutcome { pub day: i64, pub succeeded: i64, pub failed: i64, pub cancelled: i64, pub interrupted: i64, pub avg_ms: Option<f64> }

#[derive(Debug, Serialize)]
pub struct WorkflowStat { pub workflow_id: String, pub name: String, pub runs: i64, pub failed: i64, pub avg_ms: Option<f64>, pub p95_ms: Option<i64>, pub last_run: Option<i64> }

#[derive(Debug, Serialize)]
pub struct AutomationAnalytics { pub days: i64, pub total: i64, pub succeeded: i64, pub failed: i64, pub avg_ms: Option<f64>, pub per_day: Vec<DayOutcome>, pub per_workflow: Vec<WorkflowStat>, pub top_errors: Vec<(String, i64)> }

/// Day bucket (UTC midnight) for a timestamp.
fn day(ts: i64) -> i64 { ts.div_euclid(DAY) * DAY }

pub fn automation(db: &Db, days: i64) -> Result<AutomationAnalytics> {
    let since = day(now_ms()) - (days - 1) * DAY;
    let rows: Vec<RunRow> = db.read(|c| {
        let mut st = c.prepare("SELECT r.workflow_id, COALESCE(w.name,'(deleted)'), r.status, r.created_at, r.started_at, r.finished_at, r.error
            FROM workflow_runs r LEFT JOIN workflows w ON w.id=r.workflow_id WHERE r.created_at >= ?1")?;
        let v = st.query_map([since], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    })?;
    let mut per_day: BTreeMap<i64, (DayOutcome, Vec<i64>)> = (0..days).map(|i| { let d = since + i * DAY; (d, (DayOutcome { day: d, ..Default::default() }, vec![])) }).collect();
    let mut per_wf: HashMap<String, (String, i64, i64, Vec<i64>, i64)> = HashMap::new();
    let mut errors: HashMap<String, i64> = HashMap::new();
    let (mut ok, mut bad, mut all_d) = (0, 0, vec![]);
    for (wid, name, status, created, started, finished, err) in &rows {
        let dur = match (started, finished) { (Some(s), Some(f)) => Some(f - s), _ => None };
        if let Some((d, durs)) = per_day.get_mut(&day(*created)) {
            match status.as_str() { "succeeded" => d.succeeded += 1, "failed" => d.failed += 1, "cancelled" => d.cancelled += 1, "interrupted" => d.interrupted += 1, _ => {} }
            if let Some(x) = dur { durs.push(x); }
        }
        let e = per_wf.entry(wid.clone()).or_insert((name.clone(), 0, 0, vec![], 0));
        e.1 += 1; e.4 = e.4.max(*created);
        if status == "failed" { e.2 += 1; bad += 1; } else if status == "succeeded" { ok += 1; }
        if let Some(x) = dur { e.3.push(x); all_d.push(x); }
        if status == "failed" {
            // Group errors by their leading part ("step 'x' failed: …") to find recurring causes.
            let key: String = err.clone().unwrap_or_default().chars().take(90).collect();
            *errors.entry(key).or_insert(0) += 1;
        }
    }
    let avg = |v: &[i64]| (!v.is_empty()).then(|| v.iter().sum::<i64>() as f64 / v.len() as f64);
    let mut per_workflow: Vec<WorkflowStat> = per_wf.into_iter().map(|(id, (name, runs, failed, mut d, last))| {
        d.sort_unstable();
        let p95 = (!d.is_empty()).then(|| d[((d.len() as f64 - 1.0) * 0.95).round() as usize]);
        WorkflowStat { workflow_id: id, name, runs, failed, avg_ms: avg(&d), p95_ms: p95, last_run: Some(last) }
    }).collect();
    per_workflow.sort_by(|a, b| b.runs.cmp(&a.runs).then(a.name.cmp(&b.name)));
    let mut top_errors: Vec<(String, i64)> = errors.into_iter().collect();
    top_errors.sort_by_key(|e| std::cmp::Reverse(e.1));
    top_errors.truncate(8);
    Ok(AutomationAnalytics {
        days, total: rows.len() as i64, succeeded: ok, failed: bad, avg_ms: avg(&all_d),
        per_day: per_day.into_values().map(|(mut d, durs)| { d.avg_ms = avg(&durs); d }).collect(), per_workflow, top_errors,
    })
}

#[derive(Debug, Serialize)]
pub struct ProjectActivity { pub project_id: i64, pub name: String, pub commits: i64 }

#[derive(Debug, Serialize)]
pub struct ProjectAnalytics {
    pub days: i64,
    /// Commits per UTC day across all git projects (author time).
    pub commits_per_day: Vec<(i64, i64)>,
    pub per_project: Vec<ProjectActivity>,
    /// language → (projects where it is primary, total source files)
    pub languages: Vec<(String, i64, i64)>,
    /// health buckets: [0-39, 40-59, 60-79, 80-100]
    pub health_buckets: [i64; 4],
    pub git_errors: Vec<String>,
}

pub fn projects(db: &Db, days: i64) -> Result<ProjectAnalytics> {
    let ps: Vec<workspace::Project> = workspace::list(db)?.into_iter().filter(|p| !p.missing).collect();
    let since = day(now_ms()) - (days - 1) * DAY;
    let mut per_day: BTreeMap<i64, i64> = (0..days).map(|i| (since + i * DAY, 0)).collect();
    let mut per_project = vec![];
    let mut git_errors = vec![];
    let since_arg = format!("--since={}", since / 1000);
    for p in ps.iter().filter(|p| p.is_git) {
        match workspace::git(Path::new(&p.path), &["log", "--all", "--no-merges", &since_arg, "--format=%at"], Duration::from_secs(5)) {
            Ok(out) => {
                let mut n = 0;
                for l in out.lines() {
                    if let Ok(t) = l.trim().parse::<i64>() { if let Some(c) = per_day.get_mut(&day(t * 1000)) { *c += 1; n += 1; } }
                }
                per_project.push(ProjectActivity { project_id: p.id, name: p.name.clone(), commits: n });
            }
            Err(e) => git_errors.push(format!("{}: {e}", p.name)),
        }
    }
    per_project.sort_by_key(|p| std::cmp::Reverse(p.commits));
    let mut langs: HashMap<String, (i64, i64)> = HashMap::new();
    let mut buckets = [0i64; 4];
    for p in &ps {
        for (i, l) in p.languages.iter().enumerate() {
            let e = langs.entry(l.name.clone()).or_insert((0, 0));
            if i == 0 { e.0 += 1; }
            e.1 += l.files as i64;
        }
        buckets[match p.health { 0..=39 => 0, 40..=59 => 1, 60..=79 => 2, _ => 3 }] += 1;
    }
    let mut languages: Vec<(String, i64, i64)> = langs.into_iter().map(|(k, (a, b))| (k, a, b)).collect();
    languages.sort_by_key(|l| std::cmp::Reverse(l.2));
    Ok(ProjectAnalytics { days, commits_per_day: per_day.into_iter().collect(), per_project, languages, health_buckets: buckets, git_errors })
}
