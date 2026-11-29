-- One week of Forward work for shots.sql, loaded by forward.test.ts and the
-- Rust test in tasks.rs. The week runs Mon 9 Nov 03:00 (1794182400000) to
-- Mon 16 Nov 03:00 (1794787200000), Addis time.
INSERT INTO forward_goals (id, kind, unit, weekly_target, created_at, updated_at) VALUES
  ('g-apply', 'apply', 'count',   5,   1, 0),
  ('g-reach', 'reach', 'count',   3,   2, 0),
  ('g-shots', 'shots', 'count',   10,  3, 0),
  ('g-learn', 'learn', 'minutes', 240, 4, 0),
  ('g-prep',  'prep',  'minutes', 120, 5, 0),
  ('g-gone',  'apply', 'count',   9,   6, 0);
UPDATE forward_goals SET deleted_at = 7 WHERE id = 'g-gone';

INSERT INTO task_items (id, title, status, area_id, forward_kind, lead, evergreen, completed_at,
                        created_at, updated_at) VALUES
  -- Kifiya twice: one shot.
  ('a1', 'Apply to Kifiya',     'done', 'jobhunt', 'apply',  'kifiya',    0, 1794207600000, 0, 0),
  ('a2', 'Kifiya, second role', 'done', 'jobhunt', 'apply',  'kifiya',    0, 1794294000000, 0, 0),
  -- No lead: a shot on its own.
  ('a3', 'Applied somewhere',   'done', 'jobhunt', 'apply',  NULL,        0, 1794294000000, 0, 0),
  -- Sunday night 02:30 belongs to last week; Monday 03:00 to this one.
  ('a4', 'Apply to Safaricom',  'done', 'jobhunt', 'apply',  'safaricom', 0, 1794180600000, 0, 0),
  ('a5', 'Apply to Awash',      'done', 'jobhunt', 'apply',  'awash',     0, 1794182400000, 0, 0),
  -- Open, deleted: not shots.
  ('a6', 'Apply to Dashen',     'todo', 'jobhunt', 'apply',  'dashen',    0, NULL,          0, 0),
  ('a7', 'Apply to Zemen',      'done', 'jobhunt', 'apply',  'zemen',     0, 1794294000000, 0, 0),
  -- A reach-out to Kifiya too: its own bar counts it, the shots bar doesn't again.
  ('r1', 'Message Kifiya HR',   'done', 'jobhunt', 'reach',  'kifiya',    0, 1794376800000, 0, 0),
  ('r2', 'Reach out to Abebe',  'done', 'jobhunt', 'reach',  'abebe',     0, 1794376800000, 0, 0),
  -- An evergreen shot stays to do; its tick still counts.
  ('r3', 'LinkedIn post',       'todo', 'jobhunt', 'reach',  NULL,        1, 1794380400000, 0, 0),
  -- The evergreen "Find 3 leads" as Forward makes it (no kind): ticked this
  -- week, but not a shot.
  ('ev', 'Find 3 leads',        'todo', 'jobhunt', NULL,     NULL,        1, 1794380400000, 0, 0),
  ('l1', 'Rust course',         'todo', 'coding',  'learn',  NULL,        0, NULL,          0, 0),
  ('p1', 'STAR stories',        'todo', 'jobhunt', 'prep',   NULL,        0, NULL,          0, 0),
  ('n1', 'Pay rent',            'todo', 'admin',   NULL,     NULL,        0, NULL,          0, 0);
UPDATE task_items SET deleted_at = 1 WHERE id = 'a7';

-- Runs from before lanes: each counts in full for its task and area.
INSERT INTO focus_sessions (id, kind, task_id, area_id, started_at, planned_min, ended_at, outcome) VALUES
  -- 60 min of learning on Tuesday.
  ('s1', 'focus', 'l1', 'coding',  1794290400000, 60, 1794294000000, 'completed'),
  -- 45 min of prep on Wednesday.
  ('s2', 'focus', 'p1', 'jobhunt', 1794380400000, 45, 1794383100000, 'completed'),
  -- 30 min in a Forward area with no task: learning.
  ('s3', 'focus', NULL, 'coding',  1794384000000, 30, 1794385800000, 'completed'),
  -- 50 min of admin: no bar.
  ('s4', 'focus', 'n1', 'admin',   1794290400000, 50, 1794293400000, 'completed'),
  -- 20 min finding leads: job hunting, not learning.
  ('s6', 'focus', 'ev', 'jobhunt', 1794387600000, 20, 1794388800000, 'completed'),
  -- Last Sunday: last week.
  ('s5', 'focus', 'l1', 'coding',  1794157200000, 60, 1794160800000, 'completed');
