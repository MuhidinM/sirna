-- Capture learns your words (plan v3 "Smart capture", T-091).
-- A phrase you use for an area ("the client" → Job B), remembered so the
-- rules read it next time with no AI call. phrase is the words in lowercase.
-- origin 'user': you changed the AI's pick with Tab, trusted at once.
-- origin 'ai': a high-confidence pick you accepted; trusted after 2 hits.
-- Only kind 'area' is learned for now; task, project and place come later.
CREATE TABLE capture_aliases (
  phrase      TEXT PRIMARY KEY,
  kind        TEXT    NOT NULL DEFAULT 'area'
    CHECK (kind IN ('area', 'task', 'project', 'place')),
  target_id   TEXT    NOT NULL,
  hits        INTEGER NOT NULL DEFAULT 1 CHECK (hits >= 0),
  origin      TEXT    NOT NULL CHECK (origin IN ('user', 'ai')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);

-- Where a guess from your past came from ("like your past "fix bug" tasks"),
-- shown next to the time (plan v3 "How big is a size?"). NULL for the others.
ALTER TABLE task_items ADD COLUMN estimate_basis TEXT;
