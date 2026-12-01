-- Body (#240): the gym, swim and diet plan. The plan itself is fixed in code
-- (features/body/program.ts); these tables hold what you did. Written by the
-- webview through db_tx. Ids are deterministic so a tap upserts one row.
-- Weights are integer grams (60.4 kg = 60400), like money in santim.

-- One set of one exercise on one day: id '<date>:<exercise>:<set>'.
CREATE TABLE body_sets (
  id           TEXT PRIMARY KEY,
  logical_date TEXT    NOT NULL,
  exercise_id  TEXT    NOT NULL,
  set_no       INTEGER NOT NULL CHECK (set_no >= 1),
  weight_g     INTEGER CHECK (weight_g IS NULL OR weight_g >= 0),
  reps         INTEGER CHECK (reps IS NULL OR reps >= 0),
  done         INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
CREATE INDEX body_sets_exercise ON body_sets (exercise_id, logical_date);

-- A ticked checklist item (fuel, warm-up, stretch, swim): id '<date>:<item>'.
CREATE TABLE body_checks (
  id           TEXT PRIMARY KEY,
  logical_date TEXT    NOT NULL,
  item         TEXT    NOT NULL,
  done         INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
CREATE INDEX body_checks_date ON body_checks (logical_date);

-- Servings of one food on one day: id '<date>:<food>'.
CREATE TABLE body_food (
  id           TEXT PRIMARY KEY,
  logical_date TEXT    NOT NULL,
  food_id      TEXT    NOT NULL,
  servings     INTEGER NOT NULL DEFAULT 0 CHECK (servings >= 0),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
CREATE INDEX body_food_date ON body_food (logical_date);

-- A weigh-in: one a day, morning, fasted.
CREATE TABLE body_weights (
  logical_date TEXT PRIMARY KEY,
  weight_g     INTEGER NOT NULL CHECK (weight_g BETWEEN 20000 AND 300000),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
