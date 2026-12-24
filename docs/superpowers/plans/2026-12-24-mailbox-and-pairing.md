# Mailbox and Pairing Implementation Plan (2 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two Sirna databases on different machines stay the same through an online mailbox that can't read anything, and a phone can be connected, removed, and kept in step after a PC backup is restored.

**Architecture:** A small Cloudflare Worker with a D1 database stores locked packages. `sirna-core` gets the lock, the client and one function, `round`, that does a whole exchange; the PC runs it on a thread and the phone will run the same function. Everything is tested with a second database playing the phone, because the phone app is plan 3.

**Tech Stack:** Rust 2024, `chacha20poly1305` 0.11, `getrandom` 0.4, `flate2` 1.1, `ureq` 2, `qrcode` 0.15; a TypeScript Worker with D1, `wrangler` 4.

**Spec:** `docs/superpowers/specs/2026-12-16-phone-and-sync-design.md`

**Builds on:** `docs/superpowers/plans/2026-12-23-sync-engine.md` (done). Read its "Decisions made here" and the header of `crates/sirna-core/src/sync/apply.rs` first.

## Global Constraints

- Sync stays off until a phone is connected. With sync off the PC app behaves as before and makes no request to the mailbox.
- Keys and tokens live only in Windows Credential Manager: never in SQLite, logs, the webview or the repo. The mailbox address is never logged.
- The mailbox never gets a key, a name, an amount or any other readable content. It may know: device ids, package numbers, sizes, times.
- No cryptography written by hand. XChaCha20-Poly1305, random 256-bit keys, a random 24-byte nonce for each package.
- `sirna-core` stays free of Tauri and Windows-only code, and compiles for `aarch64-linux-android`.
- No window is opened to sync, and the targets in `docs/measurements.md` still hold.
- The database lock is never held during a network request.
- A package is kept until the other device has it, then 30 days more.
- Migrations are forward-only and numbered without gaps. The latest is `0043`; this plan adds `0044`.
- Each task is one issue, one branch and one PR, per `docs/workflow.md`, with every check passing.

## Changes to the approved design

These need the user's yes:

1. **The QR code holds a one-time key, not the lasting one.** The PC draws its screens in a webview, where rule 5 allows no secret, and anyone who photographed the code would have the key for good. Instead the code's key opens only the first copy, and the lasting key travels inside that locked copy. The mailbox deletes the copy once the phone has loaded it, or after an hour.
2. **"Bring back what the phone has" reads the mailbox, not the phone.** The mailbox still has all the PC sent in the last 30 days and all the phone sent, so it works with the phone switched off. Daily backups are kept for 14 days, so they are covered. An older one, or one from before the phone was connected, can only be kept as it is; Sirna says so and does not offer the other answer.

## Decisions made here

- **Numbers.** A package's number is that of its last unit. It carries whole units only.
- **Telling a restored backup from a lost answer.** Before sending, the PC saves the package's number and a random id. If the mailbox is ahead of what this device knows was sent, and the last package there has that saved id, only the answer was lost. Otherwise the database went back in time, and sync pauses. It also went back when the mailbox has a higher acknowledgement from this device than the database remembers taking in, or when a phone is connected and the saved copy id (next point) is missing or another one, sync being off included. All of this is checked at the start of each round, before anything is sent or applied.
- **Each first or replacing copy has a random id.** The phone saves it in the same transaction as the load, so a copy is never loaded twice; the PC saves it when it makes the copy, so a backup from before that copy is recognised.
- **One thing at a time.** A round, a pairing step, a removal and a restore answer each hold one process-wide sync lock from start to end, and read the secrets after taking it. The database lock is held only between requests.
- **Newer versions wait in the mailbox.** A package from a newer database version is not taken in or acknowledged. Sirna says "Update Sirna to finish syncing", and takes it after the update.
- **One owner, first come.** An empty mailbox belongs to the first device that claims it, and refuses all others after that. If a stranger claims it in the minute before, the PC's own claim fails visibly and nothing has been sent. Only the owner can pair, replace or remove. `pnpm mailbox:reset` empties it, for a PC that lost its token.
- **Each pairing makes a new key**, so removing a phone needs no separate key change.
- **With no phone connected, nothing piles up.** When the mailbox confirms there is no other device and no open pairing, waiting units are dropped: the next first copy has them.
- **The Worker's tests use `node:sqlite`** behind D1's small interface, as the app's own tests do. Cloudflare's test tool needs Vitest 4 and Sirna uses 5. Task 8 runs against the real one.
- **The Settings section stays hidden** until plan 3 has a phone app to connect, behind one constant.

## Review Focus

1. The answer to a sent package is lost, on either side: nothing is sent twice wrongly, and sync does not pause.
2. A restored PC makes new entries while offline, reusing numbers the phone has already seen: none of them is lost.
3. The phone joins just as the 10 minutes run out, or the PC is closed while the code is showing: the phone gets every later change, or a clear failure, never a silent gap.
4. The connection drops in the middle of a first copy: the phone's database is unchanged and it can try again within the hour.
5. The app closes, or an answer is lost, at any step of pairing, removing or answering the restore question: the same step can be repeated and ends the same.
6. The mailbox answers with something that isn't its own (a hotel sign-in page, a provider's block page): it counts as offline, and nothing is applied, dropped or marked as sent.

---

### Task 1: Can this network reach it?

On 2026-12-24 `workers.dev` and Cloudflare's API answered from the PC in about 15 ms, but `pages.dev` and Cloudflare's docs site timed out. Some hosts there are unreachable, so check a real mailbox address before building on it.

**Needs the user:** a free Cloudflare account, signed in on the PC when `wrangler login` opens the browser. Tasks 2 to 5 can go on meanwhile.

- [ ] **Step 1:** Deploy a throwaway Worker from `D:/dev/spikes/reach` that answers `ok`, and stores and returns 1 MB of base64 text through D1.
- [ ] **Step 2:** Request it from the PC, from the phone on Wi-Fi, and from the phone on mobile data, 20 times each. Record how many answered and the slowest time.
- [ ] **Step 3:** Go if at least 19 of 20 answer on each, and the Worker's processor time for the 1 MB stays under the free plan's 10 ms. If not, stop and bring back two choices: a custom domain on the same account, or another host. Record the result in the spec, then delete the throwaway Worker.

### Task 2: The mailbox

**Files:**

- Create: `apps/mailbox/{package.json,tsconfig.json,wrangler.jsonc}`, `apps/mailbox/src/{index.ts,handle.ts}`, `apps/mailbox/migrations/0001_mailbox.sql`, `apps/mailbox/test/{d1.ts,handle.test.ts}`
- Modify: `package.json` (`test` and `typecheck` cover both apps; `mailbox:deploy`, `mailbox:reset`), `.github/workflows/ci.yml` if those scripts don't reach it

**Interfaces:**

- Produces: `handle(request: Request, db: D1Database, now: number): Promise<Response>`, called by `index.ts`.
- Every request except `claim` and `join` carries `Authorization: Bearer <device token>`. Tokens are stored as SHA-256 only. Every answer has the header `X-Sirna-Mailbox: 1`; errors are `{ "error": "<code>" }`.

| Request                                     | Does                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /claim {device, token}`               | First device only; else 409 `claimed`. The same device and token again: 200                                                                                                                                                                                               |
| `GET /state`                                | `{ now, me: { last, lastId, mustLoad, acked: { D: N } }, peers: [{ device, last, seenAt, oldest }], own: { oldest }, copy: { id, number } \| null, pairing: null \| "open" \| "joined" }`. `copy` is the last pairing or replacement, remembered after its parts are gone |
| `POST /packages`                            | Headers `X-Number`, `X-Id`. Number not above `last`: 409 `behind`, except the same number and id: 200. 423 `must_load` while a replacing copy waits for this device                                                                                                       |
| `GET /packages?from=D&after=N`              | The next package from D (itself allowed) with its number in `X-Number`, or 204                                                                                                                                                                                            |
| `POST /ack {from, upTo}`                    | This device has everything from D up to N. Never goes down                                                                                                                                                                                                                |
| `POST /pair {token, copy, number, parts}`   | Owner only. Opens a pairing for 10 minutes, replacing an open one and its parts, and raises the owner's `last` to `number`. 409 `joined`, changing nothing, once another device exists                                                                                    |
| `PUT /copy/:part`                           | Owner only. One part of the locked copy. 409 `joined` for a pairing's copy once another device exists                                                                                                                                                                     |
| `POST /join {pairToken, device, token}`     | Once, within 10 minutes and with all parts there; makes the phone a device and returns `{ peer, copy, parts }`. The same three values again: the same answer for as long as the copy is there, also after the 10 minutes. Other values: 409 `used`                        |
| `GET /copy/:part`                           | For the joined device, or the one told to load. Remembers when every part was fetched                                                                                                                                                                                     |
| `POST /loaded {copy, seen}`                 | Deletes the copy, clears `mustLoad`, and acknowledges the sender's packages up to `seen`. Repeating it: 200                                                                                                                                                               |
| `DELETE /pair`                              | Owner only. Closes an open pairing. 409 `joined` if the phone got in first                                                                                                                                                                                                |
| `POST /replace {copy, number, parts, seen}` | Owner only. Raises the owner's `last` to `number`. When the last part arrives, one batch sets the other device's `mustLoad`, deletes its packages past `seen` and sets its `last` to `seen`; the only time a `last` goes down                                             |
| `DELETE /devices/:id`                       | Owner only. Removes the other device, its token, both sides' packages and any copy. Already gone: 200                                                                                                                                                                     |

Sealed bodies travel and are stored as base64 text, which the Worker passes through unread: D1 turns binary values into arrays of numbers, too slow for the free plan. A sealed package or part is at most 1 MB. The owner is the device that claimed; another device gets 403 on owner requests.

A body over 1.5 MB is 413. Unknown or removed tokens are 401 `removed`. At most two devices. Packages acknowledged by the other device more than 30 days ago are deleted while handling `POST /packages` and `GET /state`, so no timer is needed.

A pairing's copy is deleted an hour after it was made, and with it a device that joined but has not fetched every part. Once every part was fetched, neither expires. A replacing copy stays until `/loaded`, a newer `/replace` or the phone's removal, however long that takes.

- [ ] **Step 1:** Write the failing tests against `handle` with `test/d1.ts` (prepare, bind, first, all, run, batch as one transaction; a BLOB comes back as an array of numbers, as in D1). One test per row above for its normal answer and each error named, plus:
  - `the mailbox's tables hold no token as sent`: read every column of every table after a full pairing.
  - `a package waits however long the other device is away`: 400 days, still there; 30 days after its ack it is there, 31 days after it is gone.
  - `two joins at once: one gets in`, and the other is told `used`.
  - `a join just before the code is renewed keeps the phone and its copy`.
  - `a replacing copy still loads after 60 days`.
  - `the phone sends between /replace and the last part`: it loads, and its next entry is accepted.
  - `the phone's token can't pair, replace or remove`.
  - `an ack does not free a package while no other device exists`, and `last` survives when all packages are gone.
- [ ] **Step 2:** Run them. Expected: FAIL, `handle` not found.
- [ ] **Step 3:** Implement with prepared statements only; change more than one table with `db.batch`. Compare tokens by looking up their hash. Log nothing about requests.
- [ ] **Step 4:** Run all checks. Expected: pass. Run `wrangler deploy --dry-run`. Expected: it builds.
- [ ] **Step 5:** Commit: `feat(mailbox): stores locked packages for two devices`.

### Task 3: The lock and the client

**Files:**

- Create: `crates/sirna-core/src/sync/{lock,mailbox}.rs`
- Modify: `crates/sirna-core/{Cargo.toml,src/sync/mod.rs}`

**Interfaces:**

- `lock::Key`: 32 random bytes, wiped on drop, `Debug` prints `Key(..)`; `Key::new()`, `to_text()`, `from_text()` (base64url).
- `lock::seal(key: &Key, header: &str, plain: &[u8]) -> Result<Vec<u8>, LockError>` and `lock::open(key: &Key, header: &str, sealed: &[u8]) -> Result<Vec<u8>, LockError>`. Layout: byte `1`, 24-byte nonce, then the gzipped content encrypted, with the header authenticated. `open` refuses more than 64 MB unpacked.
- Headers: `sirna|package|<device>|<number>`, `sirna|copy|<from>|<copy id>|<part>|<parts>`.
- `lock::random_id() -> String`: 16 random bytes as base64url, for tokens (32 bytes), packages and copies.
- `mailbox::Secrets { address, device, token, key: Option<Key>, claimed: bool }`, serde JSON, stored as one secret, `Debug` hides all but the device.
- `trait mailbox::Mailbox`, one method per request in Task 2, and `mailbox::Http` over `ureq`: HTTPS only (plain HTTP allowed for `127.0.0.1`), no redirects, 10 s to connect and 30 s per read, answers over 2 MB refused. An answer without `X-Sirna-Mailbox: 1` is `Offline`.
- `enum MailError { Offline, Removed, Behind, MustLoad, Refused(String) }`. No message holds the address or a token.
- `mailbox::Fake`: an in-memory mailbox for tests with the same rules, which can drop a request or its answer.

- [ ] **Step 1:** Write the failing tests:
  - `opens what it sealed`; `a changed byte anywhere is refused`; `cut short is refused`; `another number, device, copy or part is refused`; `another key is refused`; `the same content sealed twice differs`; `an unknown first byte is refused`.
  - `known text is not in the sealed bytes`.
  - `Debug of Key and Secrets shows no secret`.
  - `Http` against a local `TcpListener`: a sign-in page with status 200 is `Offline`; a redirect is `Offline`; 401 is `Removed`; a body over the limit is refused; no error text holds the address or token.
- [ ] **Step 2:** Run them. Expected: compile error.
- [ ] **Step 3:** Implement. Run `cargo check -p sirna-core --target aarch64-linux-android` with the NDK from the phone check. Expected: it compiles.
- [ ] **Step 4:** Run all checks. Commit: `feat(sync): locked packages and the mailbox client`.

### Task 4: One round

**Files:**

- Create: `crates/sirna-core/src/sync/round.rs`, `apps/desktop/src/kernel/migrations/0044_sync_sending.sql`
- Modify: `crates/sirna-core/src/sync/{mod,record,unit}.rs`

**Interfaces:**

- `0044` adds `sync_sending(number INTEGER PRIMARY KEY, id TEXT NOT NULL)`: at most one row, the package being sent. `sync_state` gets the keys `sent` (the last number known to have arrived), `copy` (the current copy's id), `loaded` (a copy whose `/loaded` is not yet answered) and `keeping` (Task 5).
- `struct Package { schema: u32, units: Vec<Unit> }`, JSON. The schema is read first, on its own.
- `round(db: &Mutex<Connection>, mailbox: &dyn Mailbox, secrets: &Secrets, now_ms) -> Report`.
- `struct Report { state: State, changed: BTreeSet<String>, waiting: usize, held: usize, clock_off_ms: Option<i64>, peers: Vec<Peer> }`; `changed` names the tables written.
- `enum State { UpToDate, Offline, NoPhone, NeedsUpdate, Unreadable, Restored { can_bring_back: bool }, Removed, MustLoad }`.
- `sync::on_record(fn())`: called when a unit is put in the outbox, so the app can send 2 seconds later.

The order in a round: a `/loaded` still owed; `state`; the restored check; take in what is new (apply one package in one transaction, then ack); `retry_held`; send until the outbox is empty. Units are taken at most 500 changes at a time. A round ends at the first failure and keeps what is done. An ack goes out only after its package is committed.

- While `sync_sending` has a row, the next send is the units up to that number again, under the same number and id. A new row is written only when that one is settled.
- With no other device and no pairing, a database that went back in time asks nothing: the counter and `sent` go up to the mailbox's `last` (sync turned on with the id from the secrets if it was off), the outbox is emptied, and the state is `NoPhone`.
- `Unreadable` is a package that came from the mailbox but can't be opened or read. It does not pass by waiting, so it is not `Offline`.

- [ ] **Step 1:** Write the failing tests, with two databases and `Fake`:
  - `an entry on one shows on the other after a round each`, both ways, undo included.
  - `a lost answer sends nothing twice`: drop the answer to `POST /packages`, run again; the state is `UpToDate` and the other side applied each unit once. The same for a lost answer to `ack`.
  - `a restored database pauses before it sends or applies`: also when new units have passed the number in the mailbox, when only the phone had sent since the backup, when only a new copy was made since, and when sync was off in the backup.
  - `a restored database with no phone asks nothing`: a phone connected afterwards gets everything.
  - `a package that arrives late is not taken for a restored backup`: `Fake` delivers a request after the next `state`.
  - `opening a pairing while a round is under way loses nothing`: `pair::open` called between `state` and the emptying of the outbox. (With Task 5.)
  - `a package from a newer version waits, and is taken after the update`: not acknowledged, state `NeedsUpdate`; later packages wait too, and sending goes on.
  - `a package that can't be opened stops the round`: nothing applied or acknowledged, state `Unreadable`, the cause logged without content.
  - `a gap is asked for again from the right number`.
  - `with no phone and no open pairing the outbox is emptied, and with an open pairing it is not`.
  - `a clock 6 minutes off is reported, 4 is not`.
  - `the write lock is free during requests`: a `Fake` that takes the lock inside each call.
  - Extend `tests/two_devices.rs`: the same random edits travel through `Fake` with requests and answers dropped at random; both databases must still match the model.
- [ ] **Step 2:** Run them. Expected: compile error.
- [ ] **Step 3:** Implement. The row in `sync_sending` is committed before the request; a success deletes it, sets `sent` and calls `unit::sent` in one transaction.
- [ ] **Step 4:** Run all checks. Commit: `feat(sync): a round sends, fetches and notices a restored backup`.

### Task 5: Pairing and restoring

**Files:**

- Create: `crates/sirna-core/src/sync/{pair,restore}.rs`
- Modify: `crates/sirna-core/src/sync/{copy,mod}.rs`

**Interfaces:**

- `pair::Code { address, token, key }`: text form `sirna1:<base64url of JSON>`, `Debug` hidden. The key in it is the one-time key.
- `pair::open(db, mailbox, secrets: &mut Secrets, now_ms) -> Result<Code, PairError>`: turns sync on if needed, exports the copy, seals `{ key, copy }` in parts under 1 MB with the one-time key, calls `/pair`, then uploads the parts. Only when all of it succeeded do the new lasting key, the copy's id and `sent` (raised to the copy's number) take effect. On `joined` the old key stays and the PC shows the phone as connected. The caller stores `secrets` before showing the code.
- `pair::join(db, mailbox, code: &Code, device: &str, token: &str, replace: bool, now_ms) -> Result<Secrets, PairError>`: the phone's side. The caller makes a random token and puts code, device and token in protected storage before the first call; it removes the code only after storing the returned secrets, and after a restart calls `join` again before anything else. If this copy's id was already loaded, `join` only returns the secrets. `PairError::Used`: "Another device already used this code. If it wasn't yours, press Remove this phone on the PC."
- When the phone has entries of its own, `join` returns `PairError::OwnChanges(Vec<Change>)` and the pairing stays usable; called again with `replace: true`, after the user agreed, it loads with `copy::replace`.
- `pair::remove(db, mailbox, secrets, device, anyway: bool, now_ms) -> Result<(), PairError>`: takes in what the phone had already sent, then removes it. When something can't be taken in it removes nothing and says how many packages and why. With `anyway` it removes at once; only a failed `DELETE` makes it fail. A paused restore never blocks it.
- `restore::bring_back(db, mailbox, secrets, now_ms) -> Result<(), RestoreError>`.
- `restore::keep_backup(db, mailbox, secrets, now_ms) -> Result<(), RestoreError>`.
- `restore::unsent(conn) -> Result<Vec<Change>, SyncError>` and `restore::load_replacement(db, mailbox, secrets, now_ms)`: the phone's side of `keep_backup`. It lists first; the caller decides when to load.
- `copy::replace(conn, &FirstCopy, now_ms)`: like `load`, but allowed over this device's own changes. Empties the outbox and `sync_sending`, and sets the unit counter and `sent` to exactly what the sender had taken in.

**Bring back.** Let M be the PC's last number in the mailbox and S the last one this database is sure of: one below its oldest waiting unit, or its unit counter when none waits. In one transaction, after fetching all that is needed:

1. Day blocks made since the restore that have the day, start and title of a block in the lost units are taken out: the row, its stamps, and its changes in the waiting units. Focus sessions on it point to the lost block. A unit left empty keeps its number and travels with no changes. Without this, today's plan, which the PC makes by itself on opening, would clash with the lost one and hold whole units.
2. The PC's own packages after S are applied in order as if from another device (`sync_seen` for its own id starts at S and is deleted at the end).
3. The waiting units move up by M − S; the counter and `sent` are set; `sync_sending` is emptied.

Entries made since the restore keep their own stamps, so the later one still wins. The phone's packages then arrive as in any round.

`can_bring_back` is true when the saved copy id is the mailbox's current one, and the mailbox still has every PC package after S and every phone package after what this database has seen. If it still meets a gap or a package that can't be opened, nothing changes and `can_bring_back` becomes false.

**Keep the backup.** In one transaction: turn sync on with the device id from the secrets if it was off; raise the counter to at least M; set `sync_seen` for the phone to its last number in the mailbox; export; empty the outbox up to the copy's number, and `sync_sending`; store a `keeping` mark. While the mark is there the state is `Restored { can_bring_back: false }`, and rounds neither send nor apply. When the last part is confirmed, one transaction sets `sent` and the copy id and removes the mark. Answering again makes a new copy.

- [ ] **Step 1:** Write the failing tests:
  - `a new phone has the same rows and gets every later change`: changes made while the code shows, after joining, and before the PC knows of it.
  - `the code's key opens the copy and nothing else`; `the lasting key is in no request as sent, nor in the code`.
  - `a dropped connection at each request leaves the phone empty and able to try again`.
  - `join can be repeated after each lost answer and after a restart`, and `/loaded` too, with an entry made in between, for both kinds of copy: the phone is never removed for it and nothing loads twice.
  - `a phone that was removed, used, and connected again` lists its entries and loads only after agreement.
  - `a code works once`; `not after 10 minutes`; `a second pairing uses another key`.
  - `closing the pairing after the phone got in keeps the outbox`.
  - `removing a phone takes in what it had sent, and its token stops working`. With a package that can't be opened, one from a newer version, and a paused restore: refused with the reason, then done with `anyway`.
  - `bring back`: restore a copy from three units ago, add entries on it offline with reused numbers, answer; both databases match and hold the lost units, the phone's units and the new entries. Also with a unit waiting in the backup, with an empty outbox, and with today planned on both sides: nothing is held.
  - `bring back is not offered`: when a needed package is gone, for a backup from before pairing, for one from before the phone was removed and connected again, and for the same backup restored again after Keep.
  - `keep the backup`: the phone lists its unsent entries, loads, and matches the backup; what it had sent since does not come back; the next entry on each side arrives.
  - `a phone sending while a replacing copy waits is told to load first`.
  - `stopping after each step of either answer leaves the question open`, and it can be repeated.
- [ ] **Step 2:** Run them. Expected: compile error.
- [ ] **Step 3:** Implement. Run all checks. Commit in two: `feat(sync): connect and remove a phone`, `feat(sync): after a restored backup, bring back or keep`.

### Task 6: The PC runs it

**Files:**

- Create: `apps/desktop/src-tauri/src/sync.rs`
- Modify: `apps/desktop/src-tauri/{build.rs,Cargo.toml}`, `src/{lib,commands,secrets}.rs`, `capabilities/main.json`, `apps/desktop/src/dev/tauriPreview.ts`

**Interfaces:**

- Commands, main window only: `sync_status`, `sync_now`, `sync_connect(address)`, `sync_pair_open` (returns the QR code as an SVG and when it ends, never the code's text), `sync_pair_close`, `sync_remove(device, anyway: bool)`, `sync_answer(bring_back: bool)`.
- `sync_status` returns `{ state, address, peers: [{ device, name, last_sync }], waiting, held: [{ what, why }], clock_off_minutes, paused_reason }`.
- The name shown is the fixed word "Phone": the mailbox holds no names.
- `sync_connect` uses the device id already in `sync_state` if there is one, and stores address, id and token as not yet claimed before `/claim`; every retry uses the same values, and the thread starts only after the claim succeeded.
- When `SIRNA_DATA_DIR` is set, the sync secret's name includes a hash of that folder, so a test run never touches the real one. A test covers the name.
- `secret_set`, `secret_status` and `secret_delete` refuse the name used for sync: it is not the webview's to set or probe.
- Pure and tested: `next_wait(locked: bool, failures: u32, just_saved: bool) -> Duration`: 2 s after a save, 60 s unlocked, 10 min locked, after failures 15 s doubling to 15 min.

- [ ] **Step 1:** Write the failing tests: `next_wait` for each case; a lost answer to `/claim` can be repeated; the status holds no token or key (search its JSON for both); each `HeldReason` has plain words; secrets commands refuse the sync name; a new command is in `build.rs`, the handler and the capability (the existing test covers this if it lists them all; extend it otherwise).
- [ ] **Step 2:** Implement one named thread, started only when the sync secret exists or `sync_connect` succeeds. After a round with changes, emit `data-changed` with the table names, from the thread. Before the first pairing, make a `checked_copy` named `before-sync-<ms>.db`; stop if it fails. A panic in a round is caught, logged without content and counts as a failure.
- [ ] **Step 3:** With no secret stored, check the app starts no sync thread and makes no request.
- [ ] **Step 4:** Run all checks. Commit: `feat(sync): the PC syncs in the background`.

### Task 7: Settings → Sync

**Files:**

- Create: `apps/desktop/src/shell/SyncSettings.tsx`, `apps/desktop/src/features/settings/sync.ts`, `apps/desktop/src/features/settings/sync.test.ts`
- Modify: `apps/desktop/src/shell/Settings.tsx`, `apps/desktop/src/dev/tauriPreview.ts`

**Interfaces:**

- `syncView(status: SyncStatus, now: number): SyncView`: pure; which of the states below to show and its words. `SYNC_READY = false` hides the section.

What it shows, one at a time:

- **Off:** "Log money and food on your phone. What you log is locked before it leaves this PC." The mailbox address and Connect.
- **Connect a phone:** the QR code, the minutes left, "Point the phone app at this code", Cancel. A new code when it ends.
- **Connected:** both devices with "last sync 2 min ago", what is waiting, Sync now, Remove this phone. Removing asks once: "This stops the phone from syncing. It can't erase what is already on it; the phone's own lock protects that." If something it sent can't be taken in, the reason and Remove anyway.
- **Paused:** "This database is from an older backup. The phone has newer entries." **Bring back what the phone has** or **Keep the backup**, one line under each on what happens. When bringing back is not possible, only the second, and why.
- Lines above any of these: "Update Sirna to finish syncing"; "A package from the phone can't be opened. Remove this phone and connect it again."; "This PC's clock is 7 minutes off"; the list of held changes with their reasons; "Can't reach the mailbox. Sirna keeps working and will try again."

- [ ] **Step 1:** Write the failing tests for `syncView`: one per state and line above, with the exact words.
- [ ] **Step 2:** Implement with the existing `Section` and `kit` parts. Check each state in the dev preview, in both themes and at 200% text size.
- [ ] **Step 3:** Run all checks. Commit: `feat(sync): Settings shows and controls syncing`.

### Task 8: Against the real mailbox

**Files:**

- Create: `crates/sirna-core/examples/second_device.rs` (a second database that joins with a code, adds an entry and runs rounds; it reads the code from a screenshot of the QR code, with a QR reader as a dev-dependency, because the code's text is never logged or returned, debug builds included), `docs/decisions/0016-encrypted-sync.md`
- Modify: `docs/plan.md` (§1 non-goals, §9), `docs/decisions/0002-local-sqlite-owned-by-rust.md` (points to 0016), `docs/smoke.md`, `docs/measurements.md`

- [ ] **Step 1:** Run Task 5's pairing and restore tests against `wrangler dev` through `mailbox::Http`, as ignored tests that read the address from `SIRNA_TEST_MAILBOX`. Expected: pass.
- [ ] **Step 2:** Deploy with `pnpm mailbox:deploy`. With test data only (`SIRNA_DATA_DIR` on a throwaway folder): pair the second device, log on each side, and time it. Expected: under 2 minutes with nothing pressed.
- [ ] **Step 3:** Export the deployed D1 database and search it for the test entry's words, the tokens and both keys. Expected: none found.
- [ ] **Step 4:** Turn the network off for an hour of edits, then on. Expected: both match. Restore a backup and take each answer once.
- [ ] **Step 5:** Measure the PC's memory and processor use with sync on for 10 minutes. Expected: within `docs/measurements.md`.
- [ ] **Step 6:** Run `pnpm mailbox:reset`, so the mailbox is empty for the real phone, and delete the test run's secret. Write the decision record and the docs. Commit: `docs(sync): data may leave the PC only locked`.
- [ ] **Step 7:** `pnpm ship`. Expected: the section is hidden, no sync thread runs, and `0044` is applied with a backup before it.
