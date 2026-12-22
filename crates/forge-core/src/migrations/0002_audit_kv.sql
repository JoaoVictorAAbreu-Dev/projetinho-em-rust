-- FORGE schema v2: security audit log + per-plugin key/value storage
CREATE TABLE audit_log (
    id      INTEGER PRIMARY KEY,
    ts      INTEGER NOT NULL,
    actor   TEXT NOT NULL,        -- 'user' | 'workflow:<id>' | 'plugin:<name>' | 'system'
    action  TEXT NOT NULL,
    detail  TEXT NOT NULL DEFAULT '{}',
    outcome TEXT NOT NULL         -- 'allowed' | 'denied' | 'error'
);
CREATE INDEX idx_audit_ts ON audit_log(ts DESC);

CREATE TABLE plugin_kv (
    plugin  TEXT NOT NULL REFERENCES plugins(name) ON DELETE CASCADE,
    key     TEXT NOT NULL,
    value   TEXT NOT NULL,
    PRIMARY KEY (plugin, key)
);

CREATE TABLE metrics_1m (
    ts        INTEGER PRIMARY KEY,   -- minute bucket start
    cpu_avg   REAL NOT NULL,
    cpu_max   REAL NOT NULL,
    mem_avg   INTEGER NOT NULL,
    disk_used INTEGER NOT NULL,
    net_rx    INTEGER NOT NULL,
    net_tx    INTEGER NOT NULL,
    samples   INTEGER NOT NULL
);
