-- Sync with a phone (#257). Rust owns these tables. They stay empty until sync
-- is turned on, which nothing does yet.

-- This device's id, its clock and its last unit number. No device id: sync is off.
CREATE TABLE sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (value <> '')
);

-- Changes waiting to be sent, as JSON. One save is one unit; units count from
-- 1 with no gaps, so the other device can tell when one is missing.
CREATE TABLE sync_outbox (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  unit   INTEGER NOT NULL,
  change TEXT    NOT NULL
);

-- When each shared field last changed, on either device. The later stamp wins.
-- A table merged a whole row at a time has one stamp per row, column '*'.
-- Rows are kept after the row they are about is removed.
CREATE TABLE sync_stamps (
  table_name  TEXT NOT NULL,
  row_id      TEXT NOT NULL,
  column_name TEXT NOT NULL,
  stamp       TEXT NOT NULL,
  PRIMARY KEY (table_name, row_id, column_name)
) WITHOUT ROWID;

-- The last unit taken in from each other device.
CREATE TABLE sync_seen (
  device   TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);

-- Units that could not be applied, kept with the reason.
CREATE TABLE sync_held (
  device    TEXT    NOT NULL,
  seq       INTEGER NOT NULL,
  unit_json TEXT    NOT NULL,
  reason    TEXT    NOT NULL,
  PRIMARY KEY (device, seq)
);
