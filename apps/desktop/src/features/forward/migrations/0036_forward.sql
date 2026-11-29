-- Forward bars and shots (plan v3 "Shots, explained", "Can I set the bars?",
-- T-097 #199).

-- A Forward area moves you towards the next job: its work leads each day
-- (up_next.sql) until one Forward run is done, and its time counts toward
-- the learning bar. On for the job hunt and coding skills.
ALTER TABLE area_items ADD COLUMN forward INTEGER NOT NULL DEFAULT 0
  CHECK (forward IN (0, 1));
UPDATE area_items SET forward = 1 WHERE id IN ('jobhunt', 'coding');

-- What kind of Forward work a task is. apply, reach (a message to a
-- recruiter or contact) and follow (a follow-up) are shots: outward actions
-- that can lead to a job. prep (interview drills) and learn are not.
ALTER TABLE task_items ADD COLUMN forward_kind TEXT
  CHECK (forward_kind IS NULL OR forward_kind IN ('apply', 'reach', 'follow', 'prep', 'learn'));
-- The company or contact a shot is for, lowercase: one shot per lead a week
-- counts toward a bar ("apply to Kifiya" → 'kifiya').
ALTER TABLE task_items ADD COLUMN lead TEXT;
-- An evergreen task ("Find 3 leads") is never finished: ticking it records
-- when (completed_at) and it stays to do.
ALTER TABLE task_items ADD COLUMN evergreen INTEGER NOT NULL DEFAULT 0
  CHECK (evergreen IN (0, 1));

-- Every write path (Today, the tray, a lane's ✓, the check-out) ticks with
-- status = 'done'; an evergreen task goes straight back to to do, keeping
-- completed_at, so the tick still counts this week (shots.sql).
CREATE TRIGGER task_items_evergreen_stays AFTER UPDATE OF status ON task_items
WHEN NEW.evergreen = 1 AND NEW.status = 'done'
BEGIN
  UPDATE task_items SET status = 'todo' WHERE id = NEW.id;
END;

-- The bars you set in Settings → Forward: a count a week (applications,
-- reach-outs, follow-ups, all shots) or minutes a week (learning, interview
-- prep). Written by the webview through db_tx. Nothing is seeded.
CREATE TABLE forward_goals (
  id            TEXT PRIMARY KEY,
  kind          TEXT    NOT NULL
                        CHECK (kind IN ('apply', 'reach', 'follow', 'prep', 'learn', 'shots')),
  unit          TEXT    NOT NULL CHECK (unit IN ('count', 'minutes')),
  weekly_target INTEGER NOT NULL CHECK (weekly_target > 0),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);

CREATE INDEX task_items_forward ON task_items (forward_kind, status);
