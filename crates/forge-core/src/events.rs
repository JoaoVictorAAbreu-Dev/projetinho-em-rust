//! Event-driven backbone.
//!
//! Every module communicates state changes by publishing [`Event`]s. Subscribers
//! (the automation engine, the UI WebSocket, plugins) receive them via a broadcast
//! channel. A slow subscriber never blocks publishers: broadcast drops the oldest
//! messages for lagging receivers, who are told how many they missed.
//!
//! Each event carries its *causation chain*: the list of workflow ids whose runs led
//! to it and a depth counter. The automation engine uses this to break loops
//! (A triggers B triggers A …) deterministically — see `automation.rs`.
//!
//! Durable events are written to SQLite by a background batcher; ephemeral high-volume
//! events (metric samples, process output lines) are broadcast only.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, mpsc};
use crate::db::Db;
use crate::util::{new_id, now_ms};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Source {
    System,
    User,
    Workflow { workflow_id: String, run_id: String },
    Plugin { name: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub id: String,
    pub kind: String,
    pub payload: Value,
    pub source: Source,
    pub ts: i64,
    /// Number of workflow hops between the original root event and this one.
    pub depth: u32,
    /// Workflow ids that (transitively) caused this event, oldest first.
    pub chain: Vec<String>,
    pub parent_id: Option<String>,
    #[serde(skip)]
    pub ephemeral: bool,
}

impl Event {
    pub fn new(kind: impl Into<String>, payload: Value, source: Source) -> Self {
        Event { id: new_id(), kind: kind.into(), payload, source, ts: now_ms(), depth: 0, chain: vec![], parent_id: None, ephemeral: false }
    }
    pub fn ephemeral(mut self) -> Self { self.ephemeral = true; self }
    /// Derive a child event caused by a workflow run handling `self`.
    pub fn child(&self, kind: impl Into<String>, payload: Value, workflow_id: &str, run_id: &str) -> Self {
        let mut chain = self.chain.clone();
        chain.push(workflow_id.to_string());
        Event {
            id: new_id(), kind: kind.into(), payload,
            source: Source::Workflow { workflow_id: workflow_id.into(), run_id: run_id.into() },
            ts: now_ms(), depth: self.depth + 1, chain, parent_id: Some(self.id.clone()), ephemeral: false,
        }
    }
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<Arc<Event>>,
    persist_tx: Option<mpsc::Sender<Arc<Event>>>,
    /// Durable events whose persistence was skipped because the queue was full.
    dropped: Arc<AtomicU64>,
}

pub const BUS_CAPACITY: usize = 4096;
pub const EVENT_RETENTION: i64 = 20_000;
pub const PERSIST_QUEUE: usize = 65_536;

impl EventBus {
    /// Bus without persistence (tests, benchmarks).
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(BUS_CAPACITY);
        EventBus { tx, persist_tx: None, dropped: Arc::new(AtomicU64::new(0)) }
    }

    /// Bus that durably records non-ephemeral events. Must be called inside a Tokio runtime.
    pub fn with_persistence(db: Db) -> Self {
        let (tx, _) = broadcast::channel(BUS_CAPACITY);
        let (ptx, mut prx) = mpsc::channel::<Arc<Event>>(PERSIST_QUEUE);
        tokio::spawn(async move {
            let mut buf: Vec<Arc<Event>> = Vec::with_capacity(256);
            let mut inserted_since_prune = 0usize;
            loop {
                // Wait for at least one event, then drain whatever else is queued: batching
                // turns N fsyncs into one, which is what keeps the bus cheap under bursts.
                match prx.recv().await {
                    None => break,
                    Some(e) => buf.push(e),
                }
                while buf.len() < 512 { match prx.try_recv() { Ok(e) => buf.push(e), Err(_) => break } }
                let batch = std::mem::take(&mut buf);
                inserted_since_prune += batch.len();
                let prune = inserted_since_prune > 1000;
                if prune { inserted_since_prune = 0; }
                let r = db.call(move |c| {
                    let tx = c.transaction()?;
                    {
                        let mut st = tx.prepare_cached(
                            "INSERT OR IGNORE INTO events(id,kind,payload,source,depth,parent_id,ts) VALUES (?1,?2,?3,?4,?5,?6,?7)")?;
                        for e in &batch {
                            st.execute(rusqlite::params![
                                e.id, e.kind, e.payload.to_string(), serde_json::to_string(&e.source).unwrap_or_default(),
                                e.depth, e.parent_id, e.ts])?;
                        }
                    }
                    if prune {
                        tx.execute("DELETE FROM events WHERE ts < (SELECT ts FROM events ORDER BY ts DESC LIMIT 1 OFFSET ?1)", [EVENT_RETENTION])?;
                    }
                    tx.commit()?;
                    Ok(())
                }).await;
                if let Err(e) = r { tracing::error!(error = %e, "event persistence failed"); }
            }
        });
        EventBus { tx, persist_tx: Some(ptx), dropped: Arc::new(AtomicU64::new(0)) }
    }

    pub fn publish(&self, event: Event) -> Arc<Event> {
        let e = Arc::new(event);
        if !e.ephemeral {
            if let Some(p) = &self.persist_tx {
                // try_send: if the persistence queue is saturated we drop the *durable copy*
                // (and log it) rather than block a publisher on the hot path.
                if p.try_send(e.clone()).is_err() {
                    let n = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
                    if n.is_power_of_two() { tracing::warn!(kind = %e.kind, total_dropped = n, "event persistence queue full; durable copy skipped"); }
                }
            }
        }
        let _ = self.tx.send(e.clone()); // Err only means "no subscribers"
        e
    }

    pub fn emit(&self, kind: &str, payload: Value) -> Arc<Event> {
        self.publish(Event::new(kind, payload, Source::System))
    }

    /// Number of durable events that were broadcast but could not be persisted.
    pub fn dropped_count(&self) -> u64 { self.dropped.load(Ordering::Relaxed) }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<Event>> { self.tx.subscribe() }
}

impl Default for EventBus { fn default() -> Self { Self::new() } }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn child_chain() {
        let root = Event::new("a", Value::Null, Source::System);
        let c = root.child("b", Value::Null, "wf1", "r1");
        let cc = c.child("c", Value::Null, "wf2", "r2");
        assert_eq!(cc.depth, 2);
        assert_eq!(cc.chain, vec!["wf1", "wf2"]);
        assert_eq!(cc.parent_id.as_deref(), Some(c.id.as_str()));
    }
    #[tokio::test]
    async fn fanout() {
        let bus = EventBus::new();
        let mut a = bus.subscribe(); let mut b = bus.subscribe();
        bus.emit("x.y", serde_json::json!({"n":1}));
        assert_eq!(a.recv().await.unwrap().kind, "x.y");
        assert_eq!(b.recv().await.unwrap().kind, "x.y");
    }
}
