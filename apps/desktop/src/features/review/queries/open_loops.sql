-- Open loops at night (T-099, R-DAY-05; plan v3 "Things you didn't ask
-- about" #4): what is still hanging, in one list, each with [First tomorrow].
-- One row per task, the first kind that applies:
--   agent       a lane paused 20 min or more and never finished: it waited
--               on an AI that has likely come back ("AI done?")
--   paused      a lane paused and never finished (its last span ended by ⏸)
--   unfinished  a task in one of today's runs, still to do
--   waiting     a task you wait on whose follow-up is due by tomorrow
-- A lane's pause lasts from its span's end to the run's end (or now while
-- the run is on). Done, dropped and deleted tasks are not loops.
-- ?1 = logical date (YYYY-MM-DD), ?2 = start of that logical day (UTC ms),
-- ?3 = now (UTC ms).
-- Shared by the tray (Rust, include_str!: the count) and the night review
-- (TypeScript, ?raw). The Rust test in tasks.rs and loops.test.ts load the
-- same fixture (features/review/fixtures/open_loops.sql).
WITH runs AS (
  SELECT r.task_id, MAX(s.started_at) AS run_at
  FROM focus_run_tasks AS r
  JOIN focus_sessions AS s ON s.id = r.session_id
  WHERE s.kind = 'focus' AND s.started_at >= ?2
  GROUP BY r.task_id
),
last_span AS (
  SELECT sp.task_id, sp.end_kind,
         COALESCE(s.ended_at, ?3) - sp.end_at AS paused_ms,
         ROW_NUMBER() OVER (
           PARTITION BY sp.task_id ORDER BY sp.start_at DESC, sp.id DESC) AS n
  FROM focus_lane_spans AS sp
  JOIN focus_sessions AS s ON s.id = sp.session_id
  WHERE s.kind = 'focus' AND s.started_at >= ?2
),
loops AS (
  SELECT t.id, t.title, t.area_id,
         CASE
           WHEN l.end_kind = 'pause' AND l.paused_ms >= 1200000 THEN 'agent'
           WHEN l.end_kind = 'pause' THEN 'paused'
           ELSE 'unfinished'
         END AS kind,
         runs.run_at AS at
  FROM runs
  JOIN task_items AS t ON t.id = runs.task_id AND t.deleted_at IS NULL AND t.status = 'todo'
  LEFT JOIN last_span AS l ON l.task_id = t.id AND l.n = 1
  UNION ALL
  SELECT t.id, t.title, t.area_id, 'waiting' AS kind, NULL AS at
  FROM task_items AS t
  WHERE t.deleted_at IS NULL AND t.status = 'waiting'
    AND t.follow_up_date IS NOT NULL AND t.follow_up_date <= date(?1, '+1 day')
)
SELECT id, title, area_id, kind FROM loops
ORDER BY CASE kind WHEN 'agent' THEN 0 WHEN 'paused' THEN 1 WHEN 'unfinished' THEN 2 ELSE 3 END,
         at DESC, title, id
