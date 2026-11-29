-- Forward bars (T-097, R-FWD-01): each bar you set and how far this week got.
-- A shot is a task tagged apply, reach or follow that was ticked this week
-- (an evergreen one counts by its last tick). One shot per lead (company or
-- contact) a week counts; a shot with no lead counts on its own. A 'shots'
-- bar counts every kind together, still one per lead.
-- An hours bar (unit 'minutes') adds the run minutes shared fairly between
-- lanes (v_focus_share) on tasks of its kind; time on any other task in a
-- Forward area counts as learning, except the evergreen "Find 3 leads".
-- up_next.sql counts a count bar the same way: keep the two in step.
-- ?1 = start of the week (Monday 03:00 Addis, UTC epoch ms), ?2 = its end
-- (the next Monday 03:00).
-- Shared by Today and the widget (TypeScript, ?raw) and Rust (include_str!).
WITH shots AS (
  SELECT t.forward_kind AS kind, COALESCE(NULLIF(t.lead, ''), 'task:' || t.id) AS lead_key
  FROM task_items AS t
  WHERE t.deleted_at IS NULL AND t.forward_kind IN ('apply', 'reach', 'follow')
    AND (t.status = 'done' OR t.evergreen = 1)
    AND t.completed_at >= ?1 AND t.completed_at < ?2
),
spent AS (
  SELECT CASE
           WHEN t.forward_kind IN ('prep', 'learn') THEN t.forward_kind
           WHEN t.forward_kind IS NULL AND COALESCE(t.evergreen, 0) = 0 AND a.forward = 1
             THEN 'learn'
         END AS kind,
         s.minutes
  FROM v_focus_share AS s
  LEFT JOIN task_items AS t ON t.id = s.task_id
  LEFT JOIN area_items AS a ON a.id = COALESCE(s.area_id, t.area_id)
  WHERE s.started_at >= ?1 AND s.started_at < ?2
)
SELECT g.id, g.kind, g.unit, g.weekly_target, g.created_at,
       CASE g.unit
         WHEN 'count' THEN (SELECT count(DISTINCT x.lead_key) FROM shots AS x
                            WHERE g.kind = 'shots' OR x.kind = g.kind)
         ELSE CAST(ROUND(COALESCE((SELECT SUM(m.minutes) FROM spent AS m
                                   WHERE m.kind = g.kind), 0)) AS INTEGER)
       END AS done
FROM forward_goals AS g
WHERE g.deleted_at IS NULL
ORDER BY CASE g.unit WHEN 'count' THEN 0 ELSE 1 END, g.created_at, g.id
