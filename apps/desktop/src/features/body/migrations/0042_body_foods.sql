-- Foods as rows (#256): they were one list inside the body.plan setting, so two
-- devices each adding a food would have lost one. The starter day and the swim
-- refuel become servings on the food. The rest of the plan stays in the setting.
CREATE TABLE body_foods (
  id         TEXT PRIMARY KEY,
  name       TEXT    NOT NULL,
  unit       TEXT    NOT NULL,
  -- Per serving: grams, kcal for energy, milligrams for iron and calcium.
  -- NULL means unknown, not zero.
  protein    REAL    NOT NULL CHECK (protein >= 0),
  kcal       REAL    CHECK (kcal IS NULL OR kcal >= 0),
  carbs      REAL    CHECK (carbs IS NULL OR carbs >= 0),
  fat        REAL    CHECK (fat IS NULL OR fat >= 0),
  fiber      REAL    CHECK (fiber IS NULL OR fiber >= 0),
  iron       REAL    CHECK (iron IS NULL OR iron >= 0),
  calcium    REAL    CHECK (calcium IS NULL OR calcium >= 0),
  note       TEXT,
  gold       INTEGER NOT NULL DEFAULT 0 CHECK (gold IN (0, 1)),
  ai         INTEGER NOT NULL DEFAULT 0 CHECK (ai IN (0, 1)),
  -- Not unique: two devices may give two foods the same place.
  position   INTEGER NOT NULL,
  -- Servings in "Load the starter day" and in the swim refuel.
  starter    INTEGER NOT NULL DEFAULT 0 CHECK (starter >= 0),
  swim       INTEGER NOT NULL DEFAULT 0 CHECK (swim >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- Your list, or the default one (program.ts, as of this migration) when the
-- setting has no usable food. Reading must never fail, or the app would not
-- start: every value's type is checked, through CASE because SQLite may test
-- WHERE terms in any order.
WITH
saved (doc) AS (
  SELECT coalesce(
    (SELECT CASE WHEN json_valid(value_json)
                 THEN CASE WHEN json_type(value_json) = 'object' THEN value_json END END
       FROM core_settings WHERE key = 'body.plan'),
    '{}')
),
defaults (foods, starter, swim) AS (
  SELECT '[
    {"id":"egg","name":"Whole egg","unit":"1 egg","protein":6,"kcal":72,"carbs":0,"fat":5,"fiber":0,"iron":0.9,"calcium":28},
    {"id":"milk","name":"Milk","unit":"1 glass (250 ml)","protein":8,"kcal":150,"carbs":12,"fat":8,"fiber":0,"iron":0.1,"calcium":300},
    {"id":"bread","name":"Bread","unit":"2 slices","protein":6,"kcal":160,"carbs":30,"fat":2,"fiber":2,"iron":1.8,"calcium":70},
    {"id":"pb","name":"Peanut butter","unit":"2 tbsp","protein":8,"kcal":190,"carbs":7,"fat":16,"fiber":2,"iron":0.6,"calcium":15,"note":"+200 easy calories"},
    {"id":"misir","name":"Misir wot (red lentils)","unit":"1 big serving","protein":16,"kcal":300,"carbs":40,"fat":9,"fiber":14,"iron":5,"calcium":40},
    {"id":"dinich","name":"Dinich wot (potatoes)","unit":"1 big serving","protein":4,"kcal":250,"carbs":40,"fat":9,"fiber":4,"iron":1.2,"calcium":25,"note":"Cheap carbs for energy"},
    {"id":"soy","name":"Soy chunks","unit":"50 g dry, cooked","protein":25,"kcal":172,"carbs":16,"fat":0.5,"fiber":6.5,"iron":10,"calcium":175,"gold":true},
    {"id":"meat","name":"Beef / lamb meal","unit":"1 palm-sized serving","protein":28,"kcal":250,"carbs":0,"fat":15,"fiber":0,"iron":2.6,"calcium":15,"note":"4–6× a week"},
    {"id":"tuna","name":"Canned tuna","unit":"1 can","protein":24,"kcal":190,"carbs":0,"fat":10,"fiber":0,"iron":1.4,"calcium":15,"note":"1–3× a week"}
  ]',
  '{"egg":3,"milk":2,"bread":3,"pb":1,"misir":1,"dinich":1,"soy":1}',
  '{"bread":1,"pb":1,"milk":1,"dinich":1}'
),
-- A food needs an id and a name. An id seen twice keeps its first entry.
yours (n, food) AS (
  SELECT min(n), food FROM (
    SELECT e.key AS n, CASE WHEN e.type = 'object' THEN e.value ELSE '{}' END AS food
      FROM saved, json_each(saved.doc, '$.foods') AS e
     WHERE json_type(saved.doc, '$.foods') = 'array'
  )
  WHERE json_type(food, '$.id') = 'text' AND (food ->> '$.id') <> ''
    AND json_type(food, '$.name') = 'text' AND (food ->> '$.name') <> ''
  GROUP BY food ->> '$.id'
),
source (starter, swim) AS (
  SELECT CASE WHEN json_type(doc, '$.starter') = 'object'
              THEN doc -> '$.starter' ELSE defaults.starter END,
         CASE WHEN json_type(doc, '$.swimRefuel') = 'object'
              THEN doc -> '$.swimRefuel' ELSE defaults.swim END
    FROM saved, defaults
),
listed (id, n, food) AS (
  SELECT food ->> '$.id', n, food FROM yours
  UNION ALL
  SELECT e.value ->> '$.id', e.key, e.value
    FROM saved, defaults, json_each(defaults.foods) AS e
   WHERE NOT EXISTS (SELECT 1 FROM yours)
     -- A list you emptied stays empty.
     AND NOT (json_type(saved.doc, '$.foods') IS 'array'
              AND json_array_length(saved.doc, '$.foods') IS 0)
)
INSERT INTO body_foods (id, name, unit, protein, kcal, carbs, fat, fiber, iron, calcium,
                        note, gold, ai, position, starter, swim, created_at, updated_at)
SELECT
  id,
  food ->> '$.name',
  CASE WHEN json_type(food, '$.unit') = 'text' THEN food ->> '$.unit' ELSE '' END,
  coalesce(CASE WHEN json_type(food, '$.protein') IN ('integer', 'real')
         AND (food ->> '$.protein') BETWEEN 0 AND 1e308 THEN food ->> '$.protein' END, 0),
  CASE WHEN json_type(food, '$.kcal') IN ('integer', 'real')
         AND (food ->> '$.kcal') BETWEEN 0 AND 1e308 THEN food ->> '$.kcal' END,
  CASE WHEN json_type(food, '$.carbs') IN ('integer', 'real')
         AND (food ->> '$.carbs') BETWEEN 0 AND 1e308 THEN food ->> '$.carbs' END,
  CASE WHEN json_type(food, '$.fat') IN ('integer', 'real')
         AND (food ->> '$.fat') BETWEEN 0 AND 1e308 THEN food ->> '$.fat' END,
  CASE WHEN json_type(food, '$.fiber') IN ('integer', 'real')
         AND (food ->> '$.fiber') BETWEEN 0 AND 1e308 THEN food ->> '$.fiber' END,
  CASE WHEN json_type(food, '$.iron') IN ('integer', 'real')
         AND (food ->> '$.iron') BETWEEN 0 AND 1e308 THEN food ->> '$.iron' END,
  CASE WHEN json_type(food, '$.calcium') IN ('integer', 'real')
         AND (food ->> '$.calcium') BETWEEN 0 AND 1e308 THEN food ->> '$.calcium' END,
  CASE WHEN json_type(food, '$.note') = 'text' THEN nullif(food ->> '$.note', '') END,
  json_type(food, '$.gold') IS 'true',
  json_type(food, '$.ai') IS 'true',
  row_number() OVER (ORDER BY n) - 1,
  coalesce((SELECT CAST(n.value AS INTEGER) FROM json_each(source.starter) AS n
             WHERE n.key = listed.id AND n.type IN ('integer', 'real')
               AND n.value BETWEEN 0 AND 1000000 AND n.value = CAST(n.value AS INTEGER)
             LIMIT 1), 0),
  coalesce((SELECT CAST(n.value AS INTEGER) FROM json_each(source.swim) AS n
             WHERE n.key = listed.id AND n.type IN ('integer', 'real')
               AND n.value BETWEEN 0 AND 1000000 AND n.value = CAST(n.value AS INTEGER)
             LIMIT 1), 0),
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM listed, source;

-- The setting keeps the rest of the plan. One that isn't an object was never
-- read, so it is left as it is.
UPDATE core_settings
   SET value_json = json_remove(value_json, '$.foods', '$.starter', '$.swimRefuel')
 WHERE key = 'body.plan'
   AND CASE WHEN json_valid(value_json) THEN json_type(value_json) = 'object' ELSE 0 END;
