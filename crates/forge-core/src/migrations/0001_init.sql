-- FORGE schema v1
CREATE TABLE categories (
    id      INTEGER PRIMARY KEY,
    name    TEXT NOT NULL UNIQUE,
    color   TEXT NOT NULL DEFAULT '#7c8aff'
);

CREATE TABLE projects (
    id            INTEGER PRIMARY KEY,
    path          TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    languages     TEXT NOT NULL DEFAULT '[]',   -- JSON [{name, files}]
    frameworks    TEXT NOT NULL DEFAULT '[]',   -- JSON [string]
    markers       TEXT NOT NULL DEFAULT '[]',   -- JSON [string]
    tasks         TEXT NOT NULL DEFAULT '[]',   -- JSON [TaskDef]
    is_git        INTEGER NOT NULL DEFAULT 0,
    git           TEXT,                         -- JSON GitStatus snapshot
    health        INTEGER NOT NULL DEFAULT 0,   -- 0..100
    health_notes  TEXT NOT NULL DEFAULT '[]',
    category_id   INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    pinned        INTEGER NOT NULL DEFAULT 0,
    last_activity INTEGER,
    discovered_at INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    missing       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_projects_activity ON projects(last_activity DESC);

CREATE TABLE workflows (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    definition  TEXT NOT NULL,          -- JSON WorkflowDef
    enabled     INTEGER NOT NULL DEFAULT 1,
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE workflow_runs (
    id            TEXT PRIMARY KEY,
    workflow_id   TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    workflow_version INTEGER NOT NULL,
    definition    TEXT NOT NULL,        -- snapshot so history stays truthful after edits
    status        TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled','interrupted')),
    trigger       TEXT NOT NULL,        -- JSON
    event         TEXT,                 -- JSON Event that caused the run
    current_step  INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    created_at    INTEGER NOT NULL,
    started_at    INTEGER,
    finished_at   INTEGER,
    resumed_from  TEXT
);
CREATE INDEX idx_runs_wf ON workflow_runs(workflow_id, created_at DESC);
CREATE INDEX idx_runs_status ON workflow_runs(status);

CREATE TABLE step_runs (
    id          INTEGER PRIMARY KEY,
    run_id      TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    step_index  INTEGER NOT NULL,
    name        TEXT NOT NULL,
    attempt     INTEGER NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled','interrupted','skipped')),
    output      TEXT,
    error       TEXT,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    UNIQUE(run_id, step_index, attempt)
);

CREATE TABLE events (
    id        TEXT PRIMARY KEY,
    kind      TEXT NOT NULL,
    payload   TEXT NOT NULL,
    source    TEXT NOT NULL,
    depth     INTEGER NOT NULL DEFAULT 0,
    parent_id TEXT,
    ts        INTEGER NOT NULL
);
CREATE INDEX idx_events_ts ON events(ts DESC);

CREATE TABLE metrics (
    ts        INTEGER PRIMARY KEY,
    cpu       REAL NOT NULL,
    mem_used  INTEGER NOT NULL,
    mem_total INTEGER NOT NULL,
    swap_used INTEGER NOT NULL,
    swap_total INTEGER NOT NULL,
    disk_used INTEGER NOT NULL,
    disk_total INTEGER NOT NULL,
    net_rx    INTEGER NOT NULL,   -- bytes/sec
    net_tx    INTEGER NOT NULL,
    load1     REAL NOT NULL,
    self_cpu  REAL NOT NULL DEFAULT 0   -- FORGE's own CPU usage, to keep monitoring honest
);

CREATE TABLE anomalies (
    id          INTEGER PRIMARY KEY,
    ts          INTEGER NOT NULL,
    kind        TEXT NOT NULL,
    severity    TEXT NOT NULL,
    message     TEXT NOT NULL,
    data        TEXT NOT NULL DEFAULT '{}',
    resolved_at INTEGER
);
CREATE INDEX idx_anomalies_ts ON anomalies(ts DESC);

CREATE TABLE plugins (
    name         TEXT PRIMARY KEY,
    version      TEXT NOT NULL,
    path         TEXT NOT NULL,
    manifest     TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    enabled      INTEGER NOT NULL DEFAULT 0,
    granted      TEXT NOT NULL DEFAULT '[]',
    status       TEXT NOT NULL DEFAULT 'installed',
    crash_count  INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT,
    installed_at INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);

CREATE TABLE task_runs (
    id          TEXT PRIMARY KEY,
    project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    label       TEXT NOT NULL,
    command     TEXT NOT NULL,   -- JSON argv
    cwd         TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled','timeout','interrupted')),
    exit_code   INTEGER,
    output      TEXT NOT NULL DEFAULT '',
    started_at  INTEGER NOT NULL,
    finished_at INTEGER
);
CREATE INDEX idx_task_runs_started ON task_runs(started_at DESC);
