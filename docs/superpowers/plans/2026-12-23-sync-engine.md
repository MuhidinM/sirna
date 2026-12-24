# Sync Engine Implementation Plan (1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two Sirna databases can exchange changes in any order and end up identical, with no network and no phone involved yet.

**Architecture:** The database code moves to a shared crate, `sirna-core`. Every shared write already passes through `tx::log_activity` with before and after values; when sync is on, that one place also records the changed fields with a time stamp in an outbox. A receiving database applies units of changes, the later stamp winning.

**Tech Stack:** Rust 2024, rusqlite 0.41 (bundled SQLite), serde_json, TypeScript, Vitest with `node:sqlite`.

**Spec:** `docs/superpowers/specs/2026-12-16-phone-and-sync-design.md`

**The other two plans** are written when this one is done, because they build on its real interfaces:

- **2 of 3, mailbox and pairing:** encryption, the Cloudflare program, QR pairing, Settings → Sync, restore from backup.
- **3 of 3, phone app:** `apps/phone`, Add / Money / Food, background job, reminder.

## Global Constraints

- The PC app behaves exactly as before when sync is off, and sync is off by default. Nothing in this plan turns it on.
- Rust reads and writes the database; the webview only calls commands.
- Migrations are forward-only and numbered without gaps. The latest is `0041`; this plan adds `0042` and `0043`.
- Money is integer santim, durations are minutes, dates use `logicalDate()`.
- Every new table has a `TableSpec` in `tx.rs` and `src/dev/tx.ts`, or is listed in `RUST_OWNED`.
- `sirna-core` contains nothing Windows-only and no Tauri dependency.
- Each task is one issue, one branch and one PR, per `docs/workflow.md`. Run `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test`, `pnpm rust:lint`, `pnpm rust:fmt:check` and the cargo tests before each PR.

## Decisions made here

- **Column by column for most tables, whole row for a few.** Tables with a `deleted_at` column merge field by field. Tables where rows are really removed (`core_settings`, `task_daily_top` and `day_reviews`, the shared ones with `soft_delete: false`) are treated as one value per row: the later change, including removal, wins the whole row. Merging fields into a row the other side has removed can't be made to agree.
- **An upsert means "this row, with these values".** In tables with a `deleted_at` column it sends every column it names, and `deleted_at` as empty, even when nothing changes here, so logging again on a day the other device changed or cleared earlier is not lost. Three things follow. An upsert must name only what was really set. Putting a deleted row back sends the values it is put back with, so they win over an older edit made elsewhere, unseen here. And a plain update sends only what changed, and never brings a deleted row back. In the whole-row tables an upsert that changes nothing still sends nothing.
- **An undo is a change like any other, not a way back in time.** Undoing an upsert puts back the values it changed, but not its word on the ones that were so already or that the row is there. So a row the other device deleted earlier, unseen here, stays: once a later change has been sent, the delete it beat is gone. The row shows, and can be deleted again.
- **Once sync is in use, a migration may not quietly rewrite shared rows.** A migration's changes are not recorded, and an older device's units and copies arrive without them. One that must change shared values has to give the same result on both devices and handle older units still to come, or the devices drift apart. `0042` and `0043` run before sync can be on.
- **Duplicate category names are not merged yet.** The phone can't create categories in project 1, so it can't happen. If it ever does, the unit is held and shown, never dropped.
- **An undo can clear the other device's edit mark.** `user_edited_at` merges like any field, so undoing an edit here after an unseen edit there leaves the row marked untouched, and a replan may replace that day block. Only the PC edits blocks and tasks in project 1; settle it before the phone can.
- **Going back to the V-Taper plan keeps the food list.** Foods are now their own data.

## Review Focus

1. A change arrives for a row this device doesn't have: it is kept with a reason, and applied once the row arrives.
2. The PC and phone clocks differ by hours: a change made after seeing the other device's change still wins.
3. The Body plan setting holds foods with missing or odd numbers: the migration carries over what is usable and never fails to start the app.
4. An undo on one device after the other edited the same row: both end the same, and the other device's newer field survives.
5. The same unit is delivered twice, or a later one before an earlier one: nothing is applied twice or skipped.

---

### Task 1: The shared crate

**Files:**

- Create: `crates/sirna-core/Cargo.toml`, `crates/sirna-core/src/lib.rs`, `crates/sirna-core/build.rs`
- Move: `apps/desktop/src-tauri/src/{db,tx,migrate,backup,clock}.rs` to `crates/sirna-core/src/` with `git mv`
- Modify: `apps/desktop/src-tauri/Cargo.toml`, `apps/desktop/src-tauri/build.rs`, `apps/desktop/src-tauri/src/lib.rs`, `package.json`, `.github/workflows/*.yml` (the cargo test line), `lint-staged.config.mjs` (the `cargo fmt` line gets `--all`)

**Interfaces:**

- Produces: crate `sirna_core` with `pub mod {backup, clock, db, migrate, tx}`; `migrate::MIGRATIONS: &[(&str, &str)]` unchanged.
- The desktop's `lib.rs` has `use sirna_core::{backup, clock, db, migrate, tx};` in place of the five `mod` lines, so every existing `crate::tx::…` path keeps working.

- [ ] **Step 1:** Record the baseline: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` passes; note the count (343 on 2026-12-08).
- [ ] **Step 2:** Create the crate. `Cargo.toml` has `workspace = "../../apps/desktop/src-tauri"`, edition 2024, and only `rusqlite` (bundled), `parking_lot`, `serde`, `serde_json`, `log`. The desktop's `Cargo.toml` gets `[workspace]` with `members = ["../../../crates/sirna-core"]` and `sirna-core = { path = "../../../crates/sirna-core" }`. The lockfile, profiles and `[patch]` stay where they are.
- [ ] **Step 3:** Move the migration-collecting half of `build.rs` to the crate, reading `../../apps/desktop/src`. The desktop's `build.rs` keeps the command list. Items the desktop uses that are private or `pub(crate)` become `pub`.
- [ ] **Step 4:** `pnpm rust:lint`, `rust:fmt` and `rust:fmt:check` cover both crates (`--workspace`, `--all`); CI runs `cargo test --workspace`.
- [ ] **Step 5:** Run `cargo test --workspace --manifest-path apps/desktop/src-tauri/Cargo.toml`. Expected: the two crates' passing tests add up to the baseline count.
- [ ] **Step 6:** Check that it has no Windows dependency: `cargo tree -p sirna-core --manifest-path apps/desktop/src-tauri/Cargo.toml --target aarch64-linux-android` lists no `windows*` or `tauri*` crate.
- [ ] **Step 7:** Commit: `refactor(core): shared database crate for the PC and phone apps`.

### Task 2: Foods in their own table

**Files:**

- Create: `apps/desktop/src/features/body/migrations/0042_body_foods.sql`, `apps/desktop/src/features/body/foods.ts`, `apps/desktop/src/features/body/foods.test.ts`
- Modify: `crates/sirna-core/src/tx.rs`, `apps/desktop/src/dev/tx.ts`, `src/kernel/db.ts` (`WritableTable`), `features/body/plan.ts`, `shell/useBodyPlan.ts`, `shell/Body.tsx`, `shell/BodySettings.tsx`, `features/body/plan.test.ts`

**Interfaces:**

- Table `body_foods(id TEXT PK, name TEXT NOT NULL, unit TEXT NOT NULL, protein REAL NOT NULL, kcal, carbs, fat, fiber, iron, calcium REAL NULL, note TEXT, gold INTEGER NOT NULL DEFAULT 0, ai INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, starter INTEGER NOT NULL DEFAULT 0, swim INTEGER NOT NULL DEFAULT 0, created_at, updated_at, deleted_at)`, soft delete, with `CHECK (… >= 0)` on every amount.
- Produces, in `foods.ts`:
  - `FOODS_SQL: string`, live rows by `position, id`
  - `type FoodRow`
  - `withFoods(plan: BodyPlan, rows: readonly FoodRow[]): BodyPlan`, which fills `foods`, `starter` and `swimRefuel`
  - `foodListOps(before: BodyPlan, after: BodyPlan): Op[]`, only the foods that changed, `delete` for removed ones
- `planOp(plan)` no longer writes `foods`, `starter` or `swimRefuel`. `useBodyPlan()` still returns a complete `BodyPlan`, so screens keep reading `plan.foods`.

- [ ] **Step 1:** Write the failing tests in `foods.test.ts`:
  - `carries your edited foods over`: with `body.plan` holding foods `[{id:"egg",name:"Whole egg",unit:"1 egg",protein:7},{id:"shiro",name:"Shiro",unit:"1 bowl",protein:12,kcal:310}]`, starter `{egg:2}` and swimRefuel `{shiro:1}`, migrating gives exactly those two rows, in order, with `starter` 2 and 0, `swim` 0 and 1; and `body.plan` keeps `week` but has none of the three keys.
  - `seeds the nine default foods when the plan was never edited`: the rows equal `DEFAULT_PLAN.foods` through `withFoods`.
  - `survives odd values`: a food with `protein: "x"` becomes 0, `kcal: -5` becomes NULL, a food with no id or name is skipped, and `value_json` of `not json` seeds the defaults. Migrating never throws.
  - `foodListOps writes only what changed`: renaming one food gives one update naming only `name`; removing one gives one delete; moving one gives updates of `position` only.
- [ ] **Step 2:** Run `pnpm --filter @sirna/desktop exec vitest run src/features/body`. Expected: the new tests fail, there is no table.
- [ ] **Step 3:** Write the migration. Read the setting with `json_each`, guarded by `json_valid`; seed the defaults when it has no usable `foods` array; strip the three keys with `json_remove`. Add the specs in both `tx.rs` and `dev/tx.ts`.
- [ ] **Step 4:** Write `foods.ts` and change `useBodyPlan`, the Plan editor's save (`[planOp(draft), ...foodListOps(saved, draft)]`) and the lookup's add in `Body.tsx`. The V-Taper reset question reads: "Go back to the V-Taper training plan? Your foods, logged sets and weigh-ins stay."
- [ ] **Step 5:** Run the body tests and the cargo tests. Expected: all pass.
- [ ] **Step 6:** In the dev preview: add, rename, move and remove a food in Plan, save, and check the Food tab follows. Undo puts it back.
- [ ] **Step 7:** Commit: `refactor(body): foods as rows, so two devices can both add one`.

### Task 3: Record changes in an outbox

**Files:**

- Create: `apps/desktop/src/kernel/migrations/0043_sync.sql`, `crates/sirna-core/src/sync/{mod,clock,record}.rs`
- Modify: `crates/sirna-core/src/tx.rs` (`log_activity`, `RUST_OWNED`), `crates/sirna-core/src/lib.rs`

**Interfaces:**

- Tables, all Rust-owned: `sync_state(key PK, value)`, `sync_outbox(seq INTEGER PK AUTOINCREMENT, unit INTEGER NOT NULL, change TEXT NOT NULL)`, `sync_stamps(table_name, row_id, column_name, stamp, PK of the first three) WITHOUT ROWID`, `sync_seen(device PK, last_seq)`, `sync_held(device, seq, unit_json, reason, PK(device, seq))`.
- `sync::clock`: `struct Stamp(String)` as `"{ms:013}-{count:04x}-{device}"`, compared as text. `fn next(conn, now_ms) -> rusqlite::Result<Stamp>` and `fn observe(conn, &Stamp) -> rusqlite::Result<()>`; the clock in `sync_state` never goes back.
- `sync::enable(conn, device: &str) -> rusqlite::Result<()>`, `sync::is_on(conn) -> bool`.
- `sync::is_shared(table: &str, id: &str) -> bool`: every table in `tx::TABLES` except `cal_occurrences` and `focus_kits`; for `core_settings` only the ids `money.rates`, `capture.clock_style`, `ai.strict` and `body.plan`.
- `struct Change { table, id, stamp, kind: Fields | Row | Removed, values: Map }`. `Fields` carries only changed columns, `Row` a whole row.
- `record::record(conn, unit: u64, table, id, before, after, now_ms)`, called from `log_activity`. The unit number is taken once per save (one `apply_ops` or `undo_context` call, or several sharing a `Recorder`, as fixing a capture does) from a counter in `sync_state`, in the same transaction, so a rollback leaves no gap.

- [ ] **Step 1:** Write the failing tests in `record.rs`:
  - `records nothing while sync is off`: an insert and an update leave `sync_outbox` and `sync_stamps` empty.
  - `records only the changed columns`: updating a task's title from "A" to "B" records `Fields` with exactly `title` and `user_edited_at`; `updated_at` is never sent.
  - `an insert records every column`, empty ones too, including `created_at` and `deleted_at`, so nothing from an older row with the same id elsewhere, or its delete, beats the new row.
  - `a whole-row table records the row, and its removal`: `core_settings` `money.rates` set, then deleted, gives `Row` then `Removed`.
  - `keeps this device's own things`: writes to `ui.theme`, `cal_occurrences` and `focus_kits` record nothing.
  - `undo is recorded like any change`, and one `apply_ops` call with two ops shares one unit number.
  - `rolls back with the write`: a failed `apply_ops` in a rolled-back transaction leaves the outbox unchanged.
- [ ] **Step 2:** Write the failing tests in `clock.rs`:
  - `never goes back`: `next` at 2000 and then at 1000 gives a larger second stamp.
  - `goes ahead of what it has seen`: after observing a stamp 3 hours ahead, `next` is larger than it.
  - `sorts past count 15`: 20 stamps in the same millisecond sort in the order they were made.
- [ ] **Step 3:** Run `cargo test -p sirna-core sync`. Expected: they fail to compile, no module.
- [ ] **Step 4:** Write the migration, the clock and the recorder; add the tables to `RUST_OWNED`.
- [ ] **Step 5:** Run the cargo tests and `pnpm test` (the migration runs in both). Expected: all pass.
- [ ] **Step 6:** Commit: `feat(sync): record changed fields in an outbox when sync is on`.

### Task 4: Apply the other device's changes

**Files:**

- Create: `crates/sirna-core/src/sync/{unit,apply}.rs`

**Interfaces:**

- Consumes: `Change`, `Stamp`, `is_shared`, `clock::observe`.
- `struct Unit { schema: u32, device: String, seq: u64, changes: Vec<Change> }`, serde JSON. `seq` is the unit number from Task 3, from 1 with no gaps; `schema` is the latest migration number.
- `unit::take(conn, max_changes: usize) -> Result<Vec<Unit>, SyncError>`: waiting units in order, never split. `unit::sent(conn, up_to_seq: u64)` removes them.
- `apply::apply(conn, &Unit, now_ms) -> Result<Outcome, SyncError>` with `enum Outcome { Applied, AlreadySeen, Gap { expected: u64 }, Held { reason: HeldReason } }` and `enum HeldReason { NewerVersion, MissingRow, Rejected(String) }`.
- `apply::retry_held(conn, now_ms) -> Result<usize, SyncError>`: applies what it can, in order, and returns how many.

Rules the tests pin: a field is written only when its stamp is larger than the stored one, and no stored stamp counts as the oldest. The whole unit runs in a savepoint; a unit that fails is stored in `sync_held` and counts as seen. Applied changes are logged in `core_activity` with the actor `sync:<device>` and are not recorded in the outbox again.

- [ ] **Step 1:** Write the failing tests, each with two in-memory databases A and B:
  - `different fields both stay`: A renames a task while B changes its estimate; after exchanging, both have both.
  - `the later change to one field wins on both`, whichever unit is delivered first.
  - `a transfer arrives whole or not at all`: a unit with two `money_txns` rows whose second breaks a foreign key leaves neither, and is held as `Rejected`.
  - `the same unit twice` gives `AlreadySeen` and no second activity row.
  - `a later unit first` gives `Gap { expected: 1 }` and changes nothing; delivering 1 then 2 works.
  - `a change for a missing row is held, then applied`: deliver an update for an unknown task: `Held(MissingRow)`; insert the row; `retry_held` returns 1 and the update shows.
  - `a unit from a newer version is held` as `NewerVersion`.
  - `deleting beats an older edit, a newer edit doesn't bring the row back`: only a change to `deleted_at` does.
  - `a whole-row table takes the later version`, including removal, on both sides.
  - `clocks hours apart`: B's clock is 3 hours behind; B applies A's rename, then renames it itself; B's name wins on both.
  - `undo after the other device edited`: A sets title and estimate in one capture, B then changes the estimate, both exchange, A undoes: the title goes back, B's estimate stays, on both.
  - `nothing echoes`: after B applies A's unit, `take(B)` is empty.
- [ ] **Step 2:** Run `cargo test -p sirna-core sync::apply`. Expected: fails to compile.
- [ ] **Step 3:** Write `unit.rs` and `apply.rs`.
- [ ] **Step 4:** Run the tests. Expected: all pass.
- [ ] **Step 5:** Commit: `feat(sync): apply another device's changes, later field wins`.

### Task 5: The first copy

**Files:**

- Create: `crates/sirna-core/src/sync/copy.rs`

**Interfaces:**

- `struct FirstCopy { schema: u32, from: String, seen_seq: u64, seen: BTreeMap<String, i64>, rows: BTreeMap<String, Vec<Map>>, stamps: Vec<(String, String, String, String)>, held: Vec<(String, i64, String, String)>, clock: String }`, serde JSON.
- `copy::export(conn) -> Result<FirstCopy, SyncError>` and `copy::load(conn, &FirstCopy, now_ms) -> Result<(), SyncError>`.
- After `load`, the device has seen everything up to `seen_seq` from `from`. Its own unit numbers go on from `seen` when they were behind, as after restoring a backup.
- `load` refuses (`OwnChanges`) while the copy lacks something this device made: `seen` says which of its units the sender had taken in. Sent is not enough. Keeping a restored backup needs a way past this, which plan 2 adds with its question.

- [ ] **Step 1:** Write the failing tests:
  - `a new device ends up with the same shared rows`, including soft-deleted ones, and rows its own migrations seeded are replaced, not doubled.
  - `leaves out what isn't shared`: the exported JSON contains none of `core_activity`, `cal_occurrences`, `focus_sessions`, `core_raw_items`, `core_ai_calls`, nor the setting `ui.theme`.
  - `refuses a device that already has its own unsent changes` and `refuses a copy from a newer version`; both leave the database untouched.
  - `carries on after the copy`: a change made on each side after loading reaches the other.
- [ ] **Step 2:** Run `cargo test -p sirna-core sync::copy`. Expected: fails to compile.
- [ ] **Step 3:** Write `copy.rs`: one transaction, foreign keys deferred, checked with `PRAGMA foreign_key_check` before commit.
- [ ] **Step 4:** Run the tests. Expected: all pass.
- [ ] **Step 5:** Commit: `feat(sync): the first copy for a new device`.

### Task 6: Two devices at random

**Files:**

- Create: `crates/sirna-core/tests/two_devices.rs`

**Interfaces:**

- Consumes: `enable`, `copy::{export, load}`, `unit::{take, sent}`, `apply::{apply, retry_held}`, `tx::{apply_ops, undo_context}`.

- [ ] **Step 1:** Write `two_devices_agree_whatever_happens`: for seeds 1 to 200, a small fixed-seed generator (no new dependency) runs 150 steps over A and B, each with its own clock drifting up to 2 hours. Steps: insert, edit one to three fields, delete or restore a task, a money entry or a food; set or remove `money.rates`; tick `task_daily_top`; undo an earlier context; go offline or online; deliver a random number of waiting units, some twice. At the end both go online and exchange until nothing is waiting.
- [ ] **Step 2:** Assert for each seed that every shared table's rows are equal on A and B (ignoring `updated_at`), that `sync_held` and both outboxes are empty, and that `PRAGMA foreign_key_check` returns nothing. On failure, print the seed and the first row that differs.
- [ ] **Step 3:** Run `cargo test -p sirna-core --test two_devices`. Expected: pass, in under 60 seconds. Fix what it finds in Tasks 3 to 5's code, adding a named test there for each cause.
- [ ] **Step 4:** Prove the test can fail: flip the stamp comparison in `apply.rs`, see it fail with a seed, and put it back.
- [ ] **Step 5:** Check the PC app is untouched: `pnpm ship`, use it for a day with sync off, and confirm in the log that `0042` and `0043` applied, a backup was made and `sync_outbox` is empty.
- [ ] **Step 6:** Commit: `test(sync): two devices agree after random offline edits`.
