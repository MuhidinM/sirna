-- The end-of-run check-out (T-088, R-RUN-05) and the 10-minute starter.

-- The time left it records ("Some…") goes in task_items.left_min/left_at,
-- added by the week packer's migration 0031.

-- A 10-minute starter run: it ends with "Keep going +20?".
ALTER TABLE focus_sessions ADD COLUMN starter INTEGER NOT NULL DEFAULT 0;

-- How a run was checked out: 'live' (every task ticked in the run, nothing
-- to ask), 'all' / 'some' / 'none' (your answer), 'unknown' (a newer
-- check-out replaced it unanswered) or 'continued' (+5 min or "Keep going"
-- carried its tasks into the next run). NULL with checked_out_at NULL and an
-- open task: the check-out is pending.
ALTER TABLE focus_sessions ADD COLUMN checkout TEXT
  CHECK (checkout IN ('live', 'all', 'some', 'none', 'unknown', 'continued'));

-- Runs that ended before the check-out existed are never asked about.
UPDATE focus_sessions SET checked_out_at = ended_at, checkout = 'unknown'
WHERE kind = 'focus' AND ended_at IS NOT NULL AND checked_out_at IS NULL
  AND id IN (SELECT session_id FROM focus_run_tasks);
