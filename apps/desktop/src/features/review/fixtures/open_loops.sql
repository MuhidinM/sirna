-- One fixture for open loops, loaded by loops.test.ts and the Rust test in
-- tasks.rs, so the tray's count and the night review agree.
-- Now is 2026-11-11 21:30 Addis (1794421800000); the logical day started at
-- 03:00 (1794355200000).
INSERT INTO task_items (id, title, status, area_id, follow_up_date, waiting_on, created_at, updated_at) VALUES
  ('a',  'Login bug',          'todo',    'joba',    NULL,         NULL,    1, 0),
  ('b',  'Invoice export',     'todo',    'jobb',    NULL,         NULL,    2, 0),
  ('c',  'Done in its lane',   'done',    'joba',    NULL,         NULL,    3, 0),
  ('d',  'Never started',      'todo',    'admin',   NULL,         NULL,    4, 0),
  ('e',  'Ran to the end',     'todo',    'coding',  NULL,         NULL,    5, 0),
  ('f',  'Paused a while',     'todo',    'jobhunt', NULL,         NULL,    6, 0),
  ('g',  'Yesterday''s run',   'todo',    'joba',    NULL,         NULL,    7, 0),
  ('w1', 'Follow up Kifiya',   'waiting', 'jobhunt', '2026-11-12', 'Kifiya', 8, 0),
  ('w2', 'Not due yet',        'waiting', 'jobb',    '2026-11-15', 'Job B', 9, 0),
  ('w3', 'Ask Job B for data', 'waiting', 'jobb',    '2026-11-10', 'Job B', 10, 0),
  ('w4', 'No follow-up',       'waiting', 'jobb',    NULL,         'Job B', 11, 0);
INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome) VALUES
  ('r1', 'focus', 1794373200000, 30, 1794375000000, 'completed'),  -- 08:00–08:30
  ('r2', 'focus', 1794380400000, 30, 1794382200000, 'completed'),  -- 10:00–10:30
  ('y',  'focus', 1794330000000, 30, 1794331800000, 'completed');  -- yesterday 20:00
INSERT INTO focus_run_tasks (session_id, task_id, area_id, position) VALUES
  ('r1', 'a', 'joba', 1), ('r1', 'b', 'jobb', 2), ('r1', 'c', 'joba', 3), ('r1', 'd', 'admin', 4),
  ('r2', 'e', 'coding', 1), ('r2', 'f', 'jobhunt', 2),
  ('y',  'g', 'joba', 1);
INSERT INTO focus_lane_spans (session_id, task_id, start_at, end_at, end_kind) VALUES
  -- a: paused at 08:05, the run ended 08:30: 25 min waiting, "AI done?"
  ('r1', 'a', 1794373200000, 1794373500000, 'pause'),
  -- b: paused at 08:25: 5 min
  ('r1', 'b', 1794373500000, 1794374700000, 'pause'),
  ('r1', 'c', 1794373200000, 1794373800000, 'done'),
  ('r2', 'e', 1794380400000, 1794382200000, 'run_end'),
  -- f: paused at 10:20, run ended 10:30: 10 min
  ('r2', 'f', 1794380400000, 1794381600000, 'pause'),
  ('y',  'g', 1794330000000, 1794330300000, 'pause');
