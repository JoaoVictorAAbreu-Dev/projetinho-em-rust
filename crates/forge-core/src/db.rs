//! Persistence layer.
//!
//! Design: a single SQLite connection guarded by a mutex. All writes are serialized,
//! which removes SQLITE_BUSY races inside the process and makes multi-statement
//! updates trivially atomic (wrapped in transactions). WAL mode + `synchronous=FULL`
//! guarantees that a committed transaction survives process or OS crash, and that an
//! interrupted transaction is rolled back on next open (SQLite's journal recovery).
//! Async callers use [`Db::call`], which moves the work to the blocking pool so the
//! async runtime never stalls on disk I/O.
//!
//! Reads go through a small pool of read-only connections ([`Db::read`]). WAL lets
//! readers run concurrently with each other and with the writer, each seeing the last
//! committed state. (An earlier single-connection design serialized reads behind one
//! mutex; the API benchmark showed p50 latency growing linearly with concurrent clients,
//! so reads were moved to the pool. Writes remain strictly serialized.)

use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use crate::{Error, Result};

pub struct Migration { pub version: i64, pub name: &'static str, pub sql: &'static str }

pub const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, name: "init", sql: include_str!("migrations/0001_init.sql") },
    Migration { version: 2, name: "audit_kv", sql: include_str!("migrations/0002_audit_kv.sql") },
    Migration { version: 3, name: "disk_io", sql: include_str!("migrations/0003_disk_io.sql") },
    Migration { version: 4, name: "ui_state", sql: include_str!("migrations/0004_ui_state.sql") },
];

/// Largest accepted UI state value (serialized JSON).
pub const UI_STATE_MAX_BYTES: usize = 4096;

#[derive(Clone)]
pub struct Db { conn: Arc<Mutex<Connection>>, readers: Option<Arc<ReaderPool>> }

struct ReaderPool { conns: Mutex<Vec<Connection>>, available: Condvar }

/// Returns the connection to the pool even if the closure panics.
struct Lease<'a> { pool: &'a ReaderPool, conn: Option<Connection> }
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Some(c) = self.conn.take() {
            self.pool.conns.lock().unwrap_or_else(|p| p.into_inner()).push(c);
            self.pool.available.notify_one();
        }
    }
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::configure(&conn)?;
        let mut db = Db { conn: Arc::new(Mutex::new(conn)), readers: None };
        db.migrate(MIGRATIONS)?;
        let n = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(2, 8);
        let mut conns = Vec::with_capacity(n);
        for _ in 0..n {
            let c = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
            c.execute_batch("PRAGMA query_only=1; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;")?;
            conns.push(c);
        }
        db.readers = Some(Arc::new(ReaderPool { conns: Mutex::new(conns), available: Condvar::new() }));
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(db)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::configure(&conn)?;
        let db = Db { conn: Arc::new(Mutex::new(conn)), readers: None }; // in-memory: reads use the writer
        db.migrate(MIGRATIONS)?;
        Ok(db)
    }

    fn configure(conn: &Connection) -> Result<()> {
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;
             PRAGMA temp_store=MEMORY;",
        )?;
        Ok(())
    }

    /// Run a closure with exclusive access to the connection (synchronous).
    pub fn with<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        // A poisoned mutex means a panic happened mid-operation. SQLite itself rolls
        // back any open transaction when the Transaction guard drops during unwinding,
        // so the connection is still consistent and safe to keep using.
        let mut g = self.conn.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut g)
    }

    /// Run a read-only closure on a pooled read connection (concurrent with other reads
    /// and with the writer). Falls back to the writer connection for in-memory databases.
    pub fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let Some(pool) = &self.readers else { return self.with(|c| f(c)); };
        let conn = {
            let mut g = pool.conns.lock().unwrap_or_else(|p| p.into_inner());
            loop {
                if let Some(c) = g.pop() { break c; }
                g = pool.available.wait(g).unwrap_or_else(|p| p.into_inner());
            }
        };
        let lease = Lease { pool, conn: Some(conn) };
        f(lease.conn.as_ref().unwrap())
    }

    /// Run a closure on the blocking thread pool (for async contexts).
    pub async fn call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let db = self.clone();
        tokio::task::spawn_blocking(move || db.with(f))
            .await
            .map_err(|e| Error::Other(format!("db task panicked: {e}")))?
    }

    /// Apply pending migrations. Each migration runs in its own IMMEDIATE transaction
    /// together with its bookkeeping row, so a crash mid-migration leaves the schema at
    /// the previous version (SQLite DDL is transactional).
    pub fn migrate(&self, migrations: &[Migration]) -> Result<()> {
        self.with(|c| {
            c.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY, name TEXT NOT NULL,
                    checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)",
            )?;
            let latest_known = migrations.iter().map(|m| m.version).max().unwrap_or(0);
            let applied_max: i64 = c.query_row("SELECT COALESCE(MAX(version),0) FROM schema_migrations", [], |r| r.get(0))?;
            if applied_max > latest_known {
                return Err(Error::Migration(format!(
                    "database schema v{applied_max} is newer than this FORGE build supports (v{latest_known}); refusing to open to avoid data loss"
                )));
            }
            for m in migrations {
                let sum = hex::encode(Sha256::digest(m.sql.as_bytes()));
                let existing: Option<String> = c
                    .query_row("SELECT checksum FROM schema_migrations WHERE version=?1", [m.version], |r| r.get(0))
                    .optional()?;
                match existing {
                    Some(s) if s == sum => continue,
                    Some(_) => return Err(Error::Migration(format!(
                        "migration {} ({}) was modified after being applied (checksum mismatch)", m.version, m.name))),
                    None => {
                        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                        tx.execute_batch(m.sql).map_err(|e| Error::Migration(format!("migration {} failed: {e}", m.version)))?;
                        tx.execute(
                            "INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES (?1,?2,?3,?4)",
                            rusqlite::params![m.version, m.name, sum, crate::util::now_ms()],
                        )?;
                        tx.commit()?;
                        tracing::info!(version = m.version, name = m.name, "applied migration");
                    }
                }
            }
            Ok(())
        })
    }

    pub fn schema_version(&self) -> Result<i64> {
        self.read(|c| Ok(c.query_row("SELECT COALESCE(MAX(version),0) FROM schema_migrations", [], |r| r.get(0))?))
    }

    pub fn integrity_check(&self) -> Result<String> {
        self.with(|c| Ok(c.query_row("PRAGMA integrity_check", [], |r| r.get(0))?))
    }

    /// All persisted interface state as a JSON object.
    pub fn ui_state(&self) -> Result<serde_json::Map<String, serde_json::Value>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT key, value FROM ui_state")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            let mut out = serde_json::Map::new();
            for row in rows { let (k, v) = row?; if let Ok(v) = serde_json::from_str(&v) { out.insert(k, v); } }
            Ok(out)
        })
    }

    /// Store one interface state value. Keys are short identifiers; values are bounded.
    pub fn set_ui_state(&self, key: &str, value: &serde_json::Value) -> Result<()> {
        let valid_key = !key.is_empty() && key.len() <= 64 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
        if !valid_key { return Err(Error::invalid("ui state key must be 1-64 characters of [A-Za-z0-9._-]")); }
        let v = value.to_string();
        if v.len() > UI_STATE_MAX_BYTES { return Err(Error::invalid(format!("ui state value exceeds {UI_STATE_MAX_BYTES} bytes"))); }
        self.with(|c| {
            c.execute("INSERT INTO ui_state(key,value,updated_at) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                rusqlite::params![key, v, crate::util::now_ms()])?;
            Ok(())
        })
    }

    /// Record a security-relevant action. Never fails the caller: audit failures are logged.
    pub fn audit(&self, actor: &str, action: &str, detail: serde_json::Value, outcome: &str) {
        let r = self.with(|c| {
            c.execute(
                "INSERT INTO audit_log(ts,actor,action,detail,outcome) VALUES (?1,?2,?3,?4,?5)",
                rusqlite::params![crate::util::now_ms(), actor, action, detail.to_string(), outcome],
            )?;
            Ok(())
        });
        if let Err(e) = r { tracing::error!(error = %e, "failed to write audit log"); }
    }
}
