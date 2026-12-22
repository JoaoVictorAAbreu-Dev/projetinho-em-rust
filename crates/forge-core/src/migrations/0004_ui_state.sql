-- FORGE schema v4: interface state that must survive restarts (last screen, sidebar).
-- Kept in the database, not the browser: the local server binds a new port on every
-- launch, and browser storage is per-origin, so client-side storage did not persist.
CREATE TABLE ui_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,     -- JSON
    updated_at INTEGER NOT NULL
);
