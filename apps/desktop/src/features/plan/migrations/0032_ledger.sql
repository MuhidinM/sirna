-- The week ledger (plan v3, T-095): derived tables, rebuilt whole in one
-- replace (the ledger_replace command), never written to core_activity or
-- undo. Rebuilding them from the tasks loses nothing.

-- Which day each open task is on, and how many minutes of it. ink = 1 for
-- today and tomorrow (stable); later days are pencil (re-flow).
-- computed_at: when the packer ran (UTC epoch ms), the same on every row.
CREATE TABLE ledger_slots (
  task_id      TEXT    NOT NULL,
  logical_date TEXT    NOT NULL,
  minutes      INTEGER NOT NULL CHECK (minutes > 0),
  ink          INTEGER NOT NULL DEFAULT 0 CHECK (ink IN (0, 1)),
  computed_at  INTEGER NOT NULL,
  PRIMARY KEY (task_id, logical_date)
) WITHOUT ROWID;
CREATE INDEX ledger_slots_date ON ledger_slots (logical_date);

-- How long tasks really take, learned nightly (P6): per area, estimate
-- source and size bucket, the median minutes, the 80th percentile over the
-- median, and the multiplier applied to a guess.
CREATE TABLE plan_calib (
  area_id     TEXT    NOT NULL DEFAULT '',
  source      TEXT    NOT NULL,
  bucket      TEXT    NOT NULL,
  p50_min     INTEGER,
  p80_ratio   REAL,
  multiplier  REAL    NOT NULL DEFAULT 1.0,
  n           INTEGER NOT NULL DEFAULT 0,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (area_id, source, bucket)
) WITHOUT ROWID;
