-- Blank days (T-094, R-DAY-01): logical days the PC was never unlocked (no
-- day_log row), between the first day Sirna logged and ?1, at most 14 days
-- back. Each becomes mode off, reason blank at the next first unlock
-- (session.rs). A day with any day_marks row, even one you removed, is left
-- alone, so a blank mark you undid doesn't come back.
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
  AND NOT EXISTS (SELECT 1 FROM day_marks AS m WHERE m.logical_date = back.date)
ORDER BY back.date
