-- Up next (T-086, R-RUN-03): the one order the tray and Today offer work in.
-- Open to-do tasks only: not waiting or someday, not one whose reminder is
-- still ahead, not one planned for a later day, not a later step while a step
-- before it is open, and not a timed task still ahead today (it has its time).
-- Order, first to last:
--  -1 the Forward lead (T-097): until today has had a run of 20 min or more
--     with a Forward task in it (a task with a forward_kind, or in a Forward
--     area), the first row is one Forward task, the first of these that
--     applies (plan v3, "Job-hunt honesty"):
--       1 a follow-up due today or overdue;
--       2 interview prep, while an interview (a timed task or calendar event
--         with "interview" in it) is within 3 days;
--       3 fewer than 3 open apply leads: the evergreen "Find 3 leads";
--       4 apply, oldest first;
--       5 another shot (a reach-out, a follow-up not yet due);
--       6 learning (learn, prep, any other task in a Forward area).
--     While no count bar is behind this week (and at least one is set),
--     learning comes before 3-5. A count bar is counted as shots.sql does.
--     An evergreen task is offered only as the lead, except a standing
--     hours task (Interview prep, Learning: evergreen with a forward_kind,
--     #236), which also waits in the rest while its bar is behind this week
--     and is not offered at all once the bar is met. Hours are counted as
--     shots.sql counts them.
--   0 in hand: open in a run started today (latest run first, then its lane order)
--   1 due soon: a deadline within 2 days, soonest first (a deadline an old
--     carry may have written, deadline_stale, is not one)
--   2 pinned: chosen for today (task_daily_top)
--   3 planned for today or earlier
--   4 the rest
-- Ties take turns by area, so each job gets a turn before any job gets a
-- second (areas of kind 'work' are jobs and go first in a turn); then the
-- area's planning rank; then oldest first.
-- Rust reads the columns by position: keep id, title, area_id first,
-- estimate_min sixth and the guess's source and basis seventh and eighth.
-- A count bar's shots are counted as in features/forward/queries/shots.sql:
-- keep the two in step.
-- ?1 = logical date (YYYY-MM-DD), ?2 = start of that logical day (UTC epoch ms),
-- ?3 = now (UTC epoch ms), ?4 = how many.
-- Shared by the tray (Rust, include_str!) and Today (TypeScript, ?raw).
WITH forward_areas AS (
  SELECT id FROM area_items WHERE forward = 1 AND active = 1 AND deleted_at IS NULL
),
-- Today already had a Forward run of 20 min or more (one still going counts).
forward_run AS (
  SELECT 1 FROM focus_sessions AS s
  WHERE s.kind = 'focus' AND s.started_at >= ?2
    AND COALESCE(s.ended_at, ?3) - s.started_at - s.paused_ms >= 1200000
    AND (s.area_id IN (SELECT id FROM forward_areas)
         OR EXISTS (
           SELECT 1 FROM focus_run_tasks AS r JOIN task_items AS ft ON ft.id = r.task_id
           WHERE r.session_id = s.id
             AND (ft.forward_kind IS NOT NULL
                  OR COALESCE(r.area_id, ft.area_id) IN (SELECT id FROM forward_areas))))
),
-- This ISO week (Monday 03:00 on) as UTC ms: ?2 less the days since Monday.
week AS (
  SELECT ?2 - ((CAST(strftime('%w', ?1) AS INTEGER) + 6) % 7) * 86400000 AS w0
),
week_shots AS (
  SELECT t.forward_kind AS kind, COALESCE(NULLIF(t.lead, ''), 'task:' || t.id) AS lead_key
  FROM task_items AS t, week
  WHERE t.deleted_at IS NULL AND t.forward_kind IN ('apply', 'reach', 'follow')
    AND (t.status = 'done' OR t.evergreen = 1)
    AND t.completed_at >= week.w0 AND t.completed_at < week.w0 + 7 * 86400000
),
count_bars AS (
  SELECT g.weekly_target,
         (SELECT count(DISTINCT w.lead_key) FROM week_shots AS w
          WHERE g.kind = 'shots' OR w.kind = g.kind) AS got
  FROM forward_goals AS g
  WHERE g.deleted_at IS NULL AND g.unit = 'count'
),
-- Hours bars (prep, learn) still behind this week, counted as shots.sql does.
spent AS (
  SELECT CASE
           WHEN t.forward_kind IN ('prep', 'learn') THEN t.forward_kind
           WHEN t.forward_kind IS NULL AND COALESCE(t.evergreen, 0) = 0 AND a.forward = 1
             THEN 'learn'
         END AS kind,
         s.minutes
  FROM v_focus_share AS s CROSS JOIN week
  LEFT JOIN task_items AS t ON t.id = s.task_id
  LEFT JOIN area_items AS a ON a.id = COALESCE(s.area_id, t.area_id)
  WHERE s.started_at >= week.w0 AND s.started_at < week.w0 + 7 * 86400000
),
hours_behind AS (
  SELECT g.kind FROM forward_goals AS g
  WHERE g.deleted_at IS NULL AND g.unit = 'minutes'
    AND COALESCE((SELECT SUM(m.minutes) FROM spent AS m WHERE m.kind = g.kind), 0)
        < g.weekly_target
),
shots_first AS (
  SELECT NOT EXISTS (SELECT 1 FROM count_bars)
         OR EXISTS (SELECT 1 FROM count_bars WHERE got < weekly_target) AS yes
),
interview_soon AS (
  SELECT EXISTS (
           SELECT 1 FROM task_items AS t
           WHERE t.deleted_at IS NULL AND t.status IN ('todo', 'waiting')
             AND t.due_at >= ?3 AND t.due_at <= ?3 + 3 * 86400000
             AND lower(t.title) LIKE '%interview%')
      OR EXISTS (
           SELECT 1 FROM cal_occurrences AS e
           WHERE e.deleted_at IS NULL
             AND e.start_at >= ?3 AND e.start_at <= ?3 + 3 * 86400000
             AND lower(e.summary) LIKE '%interview%') AS yes
),
open_leads AS (
  SELECT count(DISTINCT COALESCE(NULLIF(lead, ''), 'task:' || id)) AS n
  FROM task_items
  WHERE deleted_at IS NULL AND status = 'todo' AND forward_kind = 'apply' AND evergreen = 0
),
hand AS (
  SELECT r.task_id, MAX(s.started_at) AS run_at, MIN(r.position) AS lane
  FROM focus_run_tasks AS r
  JOIN focus_sessions AS s ON s.id = r.session_id
  -- Done tasks drop out below (status = 'todo'); a lane's done undone since is in hand again.
  WHERE s.kind = 'focus' AND s.started_at >= ?2
  GROUP BY r.task_id
),
candidates AS (
  SELECT t.id, t.title, t.area_id, t.estimate_min, t.estimate_source, t.estimate_basis,
         t.created_at, t.due_at, t.planned_date,
         CASE WHEN t.deadline_stale = 1 THEN NULL ELSE t.due_date END AS deadline,
         a.kind AS area_kind, a.priority_rank AS area_rank,
         hand.run_at, hand.lane, top.position AS pin,
         t.forward_kind, t.evergreen,
         (t.forward_kind IS NOT NULL OR t.evergreen = 1
          OR t.area_id IN (SELECT id FROM forward_areas)) AS is_forward
  FROM task_items AS t
  LEFT JOIN area_items AS a ON a.id = t.area_id
  LEFT JOIN hand ON hand.task_id = t.id
  LEFT JOIN task_daily_top AS top ON top.task_id = t.id AND top.logical_date = ?1
  WHERE t.deleted_at IS NULL AND t.status = 'todo'
    AND (t.remind_at IS NULL OR t.remind_at <= ?3)
    AND (t.planned_date IS NULL OR t.planned_date <= ?1)
    AND NOT (t.due_at IS NOT NULL AND t.due_at > ?3 AND t.due_at < ?2 + 86400000)
    AND NOT EXISTS (
      SELECT 1 FROM task_items AS before_step
      WHERE before_step.parent_id = t.parent_id AND before_step.step_no < t.step_no
        AND before_step.status IN ('todo', 'waiting') AND before_step.deleted_at IS NULL)
),
forward_ranked AS (
  SELECT c.id, c.created_at,
         CASE
           WHEN c.forward_kind = 'follow' AND c.deadline IS NOT NULL AND c.deadline <= ?1 THEN 1
           WHEN c.forward_kind = 'prep' AND (SELECT yes FROM interview_soon) THEN 2
           WHEN c.evergreen = 1 AND c.forward_kind IS NULL AND (SELECT n FROM open_leads) >= 3
             THEN NULL
           WHEN c.evergreen = 1 AND c.forward_kind IS NOT NULL
                AND c.forward_kind NOT IN (SELECT kind FROM hours_behind) THEN NULL
           -- A follow-up not yet due waits for its day.
           WHEN c.forward_kind = 'follow' AND c.deadline IS NOT NULL THEN NULL
           ELSE (CASE
                   WHEN c.evergreen = 1 AND c.forward_kind IS NULL THEN 3
                   WHEN c.forward_kind = 'apply' THEN 4
                   WHEN c.forward_kind IN ('reach', 'follow') THEN 5
                   ELSE 6
                 END) - CASE
                   WHEN (SELECT yes FROM shots_first) THEN 0
                   WHEN c.forward_kind IN ('apply', 'reach', 'follow')
                        OR (c.evergreen = 1 AND c.forward_kind IS NULL) THEN -1
                   ELSE 3
                 END
         END AS f
  FROM candidates AS c
  WHERE c.is_forward AND NOT EXISTS (SELECT 1 FROM forward_run)
),
forward_lead AS (
  SELECT id FROM forward_ranked WHERE f IS NOT NULL ORDER BY f, created_at, id LIMIT 1
),
tiered AS (
  SELECT c.*,
         CASE
           WHEN c.id IN (SELECT id FROM forward_lead) THEN -1
           WHEN c.run_at IS NOT NULL THEN 0
           WHEN c.deadline IS NOT NULL AND c.deadline <= date(?1, '+2 days') THEN 1
           WHEN c.pin IS NOT NULL THEN 2
           WHEN c.planned_date IS NOT NULL THEN 3
           ELSE 4
         END AS tier
  FROM candidates AS c
  WHERE c.evergreen = 0 OR c.id IN (SELECT id FROM forward_lead)
     OR (c.forward_kind IN (SELECT kind FROM hours_behind))
),
keyed AS (
  SELECT t.*,
         CASE WHEN t.tier = 0 THEN -t.run_at END AS k1,
         CASE t.tier WHEN 0 THEN t.lane WHEN 1 THEN t.deadline WHEN 2 THEN t.pin END AS k2,
         CASE WHEN t.tier = 1 THEN COALESCE(t.due_at, 9e15) END AS k3
  FROM tiered AS t
),
turns AS (
  SELECT k.*,
         ROW_NUMBER() OVER (
           PARTITION BY k.tier, k.k1, k.k2, k.k3, COALESCE(k.area_id, '')
           ORDER BY k.created_at, k.id) AS turn
  FROM keyed AS k
)
SELECT id, title, area_id, tier, deadline AS due_date, estimate_min,
       estimate_source, estimate_basis
FROM turns
ORDER BY tier, k1, k2, k3, turn,
         CASE WHEN area_kind = 'work' THEN 0 ELSE 1 END,
         COALESCE(area_rank, 99), created_at, id
LIMIT ?4
