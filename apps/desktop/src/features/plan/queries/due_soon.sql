-- Deadlines in the next 2 days (T-094): what Call off the day lists, so
-- nothing due is lost with the day. Open and waiting tasks; a deadline an old
-- carry may have written (deadline_stale) is not one.
-- ?1 = today's logical date (YYYY-MM-DD).
-- Shared by Rust (include_str!) and the browser preview (TypeScript, ?raw).
SELECT id, title, due_date FROM task_items
WHERE deleted_at IS NULL AND status IN ('todo', 'waiting') AND deadline_stale = 0
  AND due_date IS NOT NULL AND due_date >= ?1 AND due_date <= date(?1, '+2 days')
ORDER BY due_date, COALESCE(due_at, 9e15), created_at, id
LIMIT 10
