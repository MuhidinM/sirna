-- How a logical day goes (T-094, R-DAY-01): its mode and whether it was
-- called off. The order decides, first match wins:
--   1 mark: a live day_marks row (Call off the day, `off tue`, blank, sick)
--   2 away: away mode covers the day (core_settings away.until is later)
--   3 rest: the routine's rest day (a Rest block of 6 h or more that weekday;
--     a weekday with no routine blocks falls back to setup's rest day answer)
--   4 default: normal
-- stopped = 1 while called off: off, stopped_at set, not resumed since (a
-- later `light today` or `normal today` mark ends it too).
-- good_hours and review_time are passed through raw (JSON text) for the
-- target (daymark.ts targetRuns). Malformed settings read as NULL.
-- Rust reads the columns by name.
-- ?1 = logical date (YYYY-MM-DD).
-- Shared by the tray (Rust, include_str!) and the webview (TypeScript, ?raw).
WITH mark AS (
  SELECT mode, reason, stopped_at, resumed_at FROM day_marks
  WHERE logical_date = ?1 AND deleted_at IS NULL
),
setting AS (
  SELECT key, CASE WHEN json_valid(value_json) THEN value_json END AS value_json
  FROM core_settings
  WHERE key IN ('away.until', 'setup.answers', 'day.good_hours', 'day.review')
),
day AS (
  SELECT CASE CAST(strftime('%w', ?1) AS INTEGER) WHEN 0 THEN 7
              ELSE CAST(strftime('%w', ?1) AS INTEGER) END AS weekday
),
rest AS (
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM routine_blocks AS r, day
      WHERE r.weekday = day.weekday AND r.active = 1 AND r.deleted_at IS NULL)
    THEN EXISTS (
      SELECT 1 FROM routine_blocks AS r, day
      WHERE r.weekday = day.weekday AND r.active = 1 AND r.deleted_at IS NULL
        AND r.kind = 'rest' AND r.duration_min >= 360)
    ELSE COALESCE((
      SELECT json_extract(s.value_json, '$.restDay') = day.weekday
      FROM setting AS s, day WHERE s.key = 'setup.answers'), 0)
  END AS is_rest
),
away AS (
  SELECT COALESCE((
    SELECT json_type(s.value_json) = 'text' AND json_extract(s.value_json, '$') > ?1
    FROM setting AS s WHERE s.key = 'away.until'), 0) AS is_away
)
SELECT
  CASE
    WHEN (SELECT mode FROM mark) IS NOT NULL THEN (SELECT mode FROM mark)
    WHEN away.is_away THEN 'off'
    WHEN rest.is_rest THEN 'off'
    ELSE 'normal'
  END AS mode,
  CASE
    WHEN (SELECT mode FROM mark) IS NOT NULL THEN 'mark'
    WHEN away.is_away THEN 'away'
    WHEN rest.is_rest THEN 'rest'
    ELSE 'default'
  END AS source,
  (SELECT reason FROM mark) AS reason,
  (SELECT stopped_at FROM mark) AS stopped_at,
  (SELECT resumed_at FROM mark) AS resumed_at,
  CASE WHEN (SELECT mode FROM mark) = 'off' AND (SELECT stopped_at FROM mark) IS NOT NULL
        AND (SELECT resumed_at FROM mark) IS NULL THEN 1 ELSE 0 END AS stopped,
  (SELECT value_json FROM setting WHERE key = 'day.good_hours') AS good_hours,
  (SELECT value_json FROM setting WHERE key = 'day.review') AS review_time
FROM away, rest
