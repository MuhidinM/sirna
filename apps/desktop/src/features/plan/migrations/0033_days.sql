-- Day marks and the day log (plan v3, T-094 #196).

-- How a logical day is meant to go: normal, light (half the target), off
-- (nothing is asked of it) or crunch. Written by the webview through db_tx
-- (Today, capture: `off tue`, `light fri`) and by Rust from the tray (Call off
-- the day, Resume day), always through tx::apply_ops, so every change is in
-- core_activity and can be undone. A day with no row is resolved by
-- day_status.sql: away, then the rest day, then normal.
--   reason: why (user, blank = the PC was never unlocked, sick, emergency,
--           family, holiday); NULL for a plain mark.
--   stopped_at: when the day was called off (UTC epoch ms); resumed_at: when
--           Resume day brought it back. Called off = stopped_at set and
--           resumed_at NULL.
CREATE TABLE day_marks (
  logical_date TEXT PRIMARY KEY,
  mode         TEXT    NOT NULL DEFAULT 'normal'
                       CHECK (mode IN ('normal', 'light', 'off', 'crunch')),
  reason       TEXT    CHECK (reason IS NULL OR reason IN
                       ('user', 'blank', 'sick', 'emergency', 'family', 'holiday')),
  stopped_at   INTEGER,
  resumed_at   INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);

-- What the PC saw of a logical day, written by Rust only (session.rs): the
-- first unlock (or logon), the first run started, and the minutes it was
-- unlocked (one per minute tick). A day with no row had no unlock at all: the
-- next first unlock marks it off as blank (blank_days.sql).
CREATE TABLE day_log (
  logical_date    TEXT PRIMARY KEY,
  first_unlock_at INTEGER NOT NULL,
  first_run_at    INTEGER,
  input_min       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
