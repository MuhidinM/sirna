-- Pausing a run (#252). The run's Pause now stops its running lanes too, and
-- Resume starts the same ones again (focus.rs). Each pause is kept here, so
-- the time while paused goes to no task: before, a moment with no lane
-- running was idle time and was shared across all of the run's tasks.
-- Written by the Rust timer (focus.rs), never by the webview.
CREATE TABLE focus_pauses (
  session_id  TEXT    NOT NULL REFERENCES focus_sessions (id),
  start_at    INTEGER NOT NULL,
  end_at      INTEGER,
  PRIMARY KEY (session_id, start_at)
) WITHOUT ROWID;

-- v_focus_share as in 0030, with the run's pauses left out: a moment inside
-- a pause goes to no task, and the shares are scaled to the focus time over
-- the moments that count. Runs paused before this migration have no pause
-- rows, so they read exactly as before.
DROP VIEW v_focus_share;
CREATE VIEW v_focus_share AS
WITH runs AS (
  SELECT s.id, s.started_at AS s0, s.ended_at AS s1,
         MAX(0, s.ended_at - s.started_at - s.paused_ms) AS focus_ms
  FROM focus_sessions AS s
  WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL AND s.ended_at > s.started_at
    AND EXISTS (SELECT 1 FROM focus_run_tasks AS r WHERE r.session_id = s.id)
),
spans AS (
  SELECT p.session_id, p.task_id,
         MAX(p.start_at, runs.s0) AS a,
         MIN(COALESCE(p.end_at, runs.s1), runs.s1) AS b
  FROM focus_lane_spans AS p JOIN runs ON runs.id = p.session_id
),
pauses AS (
  SELECT q.session_id,
         MAX(q.start_at, runs.s0) AS a,
         MIN(COALESCE(q.end_at, runs.s1), runs.s1) AS b
  FROM focus_pauses AS q JOIN runs ON runs.id = q.session_id
),
points AS (
  SELECT id AS session_id, s0 AS t FROM runs
  UNION SELECT id, s1 FROM runs
  UNION SELECT session_id, a FROM spans WHERE b > a
  UNION SELECT session_id, b FROM spans WHERE b > a
  UNION SELECT session_id, a FROM pauses WHERE b > a
  UNION SELECT session_id, b FROM pauses WHERE b > a
),
pieces AS (
  SELECT x.session_id, x.a, x.b FROM (
    SELECT session_id, t AS a, LEAD(t) OVER (PARTITION BY session_id ORDER BY t) AS b
    FROM points) AS x
  WHERE x.b IS NOT NULL AND x.b > x.a
    AND NOT EXISTS (SELECT 1 FROM pauses AS p
                    WHERE p.session_id = x.session_id AND p.a <= x.a AND p.b >= x.b)
),
covered AS (
  SELECT DISTINCT x.session_id, x.a, x.b, sp.task_id
  FROM pieces AS x
  JOIN spans AS sp ON sp.session_id = x.session_id AND sp.a <= x.a AND sp.b >= x.b
),
shared AS (
  SELECT c.session_id, c.task_id,
         (c.b - c.a) * 1.0 / (SELECT count(*) FROM covered AS o
                              WHERE o.session_id = c.session_id AND o.a = c.a) AS ms
  FROM covered AS c
  UNION ALL
  SELECT x.session_id, r.task_id,
         (x.b - x.a) * 1.0 / (SELECT count(*) FROM focus_run_tasks AS k
                              WHERE k.session_id = x.session_id) AS ms
  FROM pieces AS x JOIN focus_run_tasks AS r ON r.session_id = x.session_id
  WHERE NOT EXISTS (SELECT 1 FROM covered AS c WHERE c.session_id = x.session_id AND c.a = x.a)
),
counted AS (
  SELECT session_id, SUM(b - a) AS ms FROM pieces GROUP BY session_id
)
SELECT r.session_id, r.task_id, r.area_id, runs.s0 AS started_at,
       CASE WHEN COALESCE(w.ms, 0) > 0 THEN
         COALESCE((SELECT SUM(m.ms) FROM shared AS m
                   WHERE m.session_id = r.session_id AND m.task_id = r.task_id), 0)
           * runs.focus_ms / w.ms / 60000.0
       ELSE 0 END AS minutes
FROM focus_run_tasks AS r
JOIN runs ON runs.id = r.session_id
LEFT JOIN counted AS w ON w.session_id = r.session_id
UNION ALL
SELECT s.id, s.task_id, s.area_id, s.started_at,
       MAX(0, (s.ended_at - s.started_at - s.paused_ms) / 60000) AS minutes
FROM focus_sessions AS s
WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM focus_run_tasks AS r WHERE r.session_id = s.id);
