-- A session `s` that counts as a run (R-RUN-05): ended, not "+5 min", with
-- tasks, and at least RUN_COUNTS_FROM_MIN focus minutes (?2, in ms).
-- A condition, not a statement: it goes after WHERE (or SELECT for a yes/no).
-- Shared by checkout.rs (include_str!: the toast's "Run N"), Today, the
-- widget and the night review (TypeScript, ?raw), so they count the same.
s.kind = 'focus' AND s.run_of IS NULL AND s.ended_at IS NOT NULL
  AND s.ended_at - s.started_at - s.paused_ms >= ?2
  AND EXISTS (SELECT 1 FROM focus_run_tasks AS r WHERE r.session_id = s.id)
