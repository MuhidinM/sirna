-- Which of a run's tasks are done (T-097 #199). A task is done when its
-- status is; an evergreen task ("Find 3 leads") never keeps status 'done'
-- (the trigger in 0036 puts it back to to do), so in a run it is done once
-- ticked since the run began. The lanes (focus.rs) and the check-out
-- (checkout.rs) read done from here, so ticking an evergreen lane sticks and
-- leaves nothing to ask at check-out.
CREATE VIEW v_run_done AS
SELECT r.session_id, r.task_id
FROM focus_run_tasks AS r
JOIN task_items AS t ON t.id = r.task_id
JOIN focus_sessions AS s ON s.id = r.session_id
WHERE t.status = 'done'
   OR (t.evergreen = 1 AND t.completed_at >= s.started_at);
