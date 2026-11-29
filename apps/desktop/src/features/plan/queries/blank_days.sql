-- Blank days (T-094, R-DAY-01): logical days the PC was never unlocked (no
-- day_log row), between the first day Sirna logged and ?1, at most 14 days
-- back. Each becomes mode off, reason blank at the next first unlock
-- (session.rs), even one with a mark set before it (`light fri`, an `off tue`
-- you undid): no PC that day means off, and its money is asked about. Left
-- alone: a day with a blank mark, even one you removed (it doesn't come
-- back), and a day whose mark was written after the day ended (your choice
-- for that day stands). A logical day ends at 03:00 Addis, 00:00 UTC.
-- ?1 = today's logical date (YYYY-MM-DD).
-- Shared by Rust (include_str!) and the tests (TypeScript, ?raw).
WITH RECURSIVE back (n, date) AS (
  SELECT 1, date(?1, '-1 day')
  UNION ALL
  SELECT n + 1, date(?1, '-' || (n + 1) || ' days') FROM back WHERE n < 14
)
SELECT back.date AS logical_date FROM back
WHERE back.date >= (SELECT MIN(logical_date) FROM day_log)
  AND NOT EXISTS (SELECT 1 FROM day_log AS l WHERE l.logical_date = back.date)
  AND NOT EXISTS (
    SELECT 1 FROM day_marks AS m
    WHERE m.logical_date = back.date
      AND (m.reason = 'blank'
        OR m.updated_at >= CAST(strftime('%s', back.date, '+1 day') AS INTEGER) * 1000))
ORDER BY back.date
