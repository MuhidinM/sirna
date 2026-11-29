-- The career engine (T-104, plan v3 "Interview mode", "0035_drills"; numbered
-- after main's 0037).
--
-- Drill cards and stories are note rows: a drill card is kind 'drill' (title
-- the question, body the answer) with a Leitner box (1-5), the day it is due
-- next and when it was last drilled; a story is kind 'story' (title its name,
-- body your rough words) with the STAR fields as JSON. SQLite can't widen a
-- CHECK in place, so note_items is rebuilt with the two new kinds. No table
-- references note_items, and the rows are copied as they are.
CREATE TABLE note_items_new (
  id             TEXT PRIMARY KEY,            -- ULID
  kind           TEXT    NOT NULL
                 CHECK (kind IN ('note', 'idea', 'inbox', 'feedback', 'cheat', 'drill', 'story')),
  status         TEXT    NOT NULL DEFAULT 'kept'
                 CHECK (status IN ('inbox', 'kept', 'converted', 'dropped', 'archived')),
  title          TEXT,                        -- cheat sheets, drill questions, story names
  body           TEXT    NOT NULL,
  area_id        TEXT,
  project_id     TEXT,
  sort_order     INTEGER,
  origin         TEXT,
  user_edited_at INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  box            INTEGER CHECK (box IS NULL OR box BETWEEN 1 AND 5),
  due_on         TEXT,                        -- logical date the card is next due
  drilled_at     INTEGER,                     -- epoch ms of the last answer
  star_json      TEXT                         -- a story: {"s","t","a","r"}
);
INSERT INTO note_items_new (id, kind, status, title, body, area_id, project_id, sort_order,
                            origin, user_edited_at, created_at, updated_at, deleted_at)
  SELECT id, kind, status, title, body, area_id, project_id, sort_order,
         origin, user_edited_at, created_at, updated_at, deleted_at
  FROM note_items;
DROP TABLE note_items;
ALTER TABLE note_items_new RENAME TO note_items;
CREATE INDEX note_items_kind_status ON note_items (kind, status);
CREATE INDEX note_items_drill_due ON note_items (due_on) WHERE kind = 'drill' AND deleted_at IS NULL;

-- An interview (`kifiya interview tue 10am`): how it went, from the toast 15
-- min after it (or Today), and when the questions they asked were noted (or
-- skipped), which ends Today's "Note the questions they asked".
ALTER TABLE task_items ADD COLUMN interview_outcome TEXT
  CHECK (interview_outcome IS NULL OR interview_outcome IN ('good', 'meh', 'bad'));
ALTER TABLE task_items ADD COLUMN interview_noted_at INTEGER;
