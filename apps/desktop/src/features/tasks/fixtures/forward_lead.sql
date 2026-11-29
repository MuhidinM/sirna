-- The Forward lead (T-097), loaded by upNext.test.ts and the Rust test in
-- tasks.rs, so the tray and Today pick the same first task. Now is
-- 2026-11-11 12:00 Addis (1794387600000), a Wednesday; no run yet today.
-- jobhunt and coding are Forward areas (migration 0035).
INSERT INTO task_items (id, title, status, area_id, due_date, due_at, forward_kind, lead, evergreen,
                        created_at, updated_at) VALUES
  ('n1',        'No area',               'todo', NULL,      NULL,         NULL,          NULL,     NULL,        0, 0, 0),
  ('f-learn',   'Rust course ch. 4',     'todo', 'coding',  NULL,         NULL,          'learn',  NULL,        0, 1, 0),
  ('f-kifiya',  'Apply to Kifiya',       'todo', 'jobhunt', NULL,         NULL,          'apply',  'kifiya',    0, 2, 0),
  ('f-find',    'Find 3 leads',          'todo', 'jobhunt', NULL,         NULL,          NULL,     NULL,        1, 3, 0),
  ('f-prep',    'STAR stories out loud', 'todo', 'jobhunt', NULL,         NULL,          'prep',   NULL,        0, 4, 0),
  ('f-safari',  'Apply to Safaricom',    'todo', 'jobhunt', NULL,         NULL,          'apply',  'safaricom', 0, 5, 0),
  ('f-follow',  'Follow up: Ethio',      'todo', 'jobhunt', '2026-11-11', NULL,          'follow', 'ethio',     0, 6, 0),
  ('f-later',   'Follow up: Dashen',     'todo', 'jobhunt', '2026-11-16', NULL,          'follow', 'dashen',    0, 7, 0),
  -- Fri 13 Nov 10:00: an interview within 3 days.
  ('interview', 'Kifiya interview',      'todo', 'jobhunt', '2026-11-13', 1794553200000, NULL,     'kifiya',    0, 8, 0);

-- Apply 5 a week: none sent yet, so the bar is behind.
INSERT INTO forward_goals (id, kind, unit, weekly_target, created_at, updated_at)
  VALUES ('g-apply', 'apply', 'count', 5, 0, 0);
