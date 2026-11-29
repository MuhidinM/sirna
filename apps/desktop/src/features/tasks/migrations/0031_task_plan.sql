-- Planning fields for open days (plan v3, T-095). Every open task gets a day
-- from the week packer (features/plan/ledger.ts), never a clock time.

-- Who chose the task's day: 'user' (you dated it; the packer keeps it there)
-- or 'auto' (the packer may place and move it). A task already planned for a
-- day was dated by you, unless the system put it there: a night-review carry
-- (carries > 0) or migration 0017's copy of an old carry (deadline_stale = 1).
ALTER TABLE task_items ADD COLUMN planned_by TEXT NOT NULL DEFAULT 'auto'
  CHECK (planned_by IN ('user', 'auto'));
UPDATE task_items SET planned_by = 'user'
WHERE planned_date IS NOT NULL AND carries = 0 AND deadline_stale = 0;

-- Where the time guess came from, best first (plan v3, "How big is a size?").
ALTER TABLE task_items ADD COLUMN estimate_source TEXT
  CHECK (estimate_source IN ('typed', 'history', 'ai', 'default'));

-- Time left as last told ("Some…" at check-out), and when: effort after
-- left_at comes off it. NULL: the estimate minus all effort.
ALTER TABLE task_items ADD COLUMN left_min INTEGER CHECK (left_min IS NULL OR left_min >= 0);
ALTER TABLE task_items ADD COLUMN left_at INTEGER;

-- "Finish this by Wed": a local YYYY-MM-DD the packer fits the task before.
ALTER TABLE task_items ADD COLUMN finish_by TEXT;

-- Each workday moves this area forward: the packer puts one of its tasks on
-- today and tomorrow. On by default for jobs.
ALTER TABLE area_items ADD COLUMN report_daily INTEGER NOT NULL DEFAULT 0
  CHECK (report_daily IN (0, 1));
UPDATE area_items SET report_daily = 1 WHERE kind = 'work';
