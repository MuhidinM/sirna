# Sirna on the phone, and sync

Status: approved 2026-12-23 · written 2026-12-16

Marks: **[You]** is something the user said or picked. **[My call]** is a choice made while writing, open to correction.

## Why

After some weeks of use the timer works well, but food and money don't get logged as well as they could **[You]**. The timer is used at the PC. Food and money happen away from it **[my reading]**, so better PC screens would not fix this. A phone is there at the moment something is eaten or paid for.

## What gets built

This is four projects, built in this order. Each ships and gets used before the next starts. This document covers the whole shape and gives the full detail of project 1 only; 2 to 4 each get their own design.

1. **Sync, plus money and food on the phone.**
2. Gym sets, rest timer and weigh-ins on the phone.
3. Today and tasks on the phone.
4. The focus timer on the phone.

### Goals of project 1

- Log an expense or a meal on the phone in under 10 seconds, with no internet.
- It shows on the PC within 2 minutes when both are online and the app was open a moment, with nothing to press. If the app was closed at once or offline, it arrives on its own later, without opening the app again.
- Nobody but the user can read the data while it travels or waits.
- Nothing is lost or doubled when the two devices were offline for days.

**Success, after two weeks of use [My call]:** money logged on at least 10 of 14 days, food on at least 10 of 14.

### Not in project 1

- Gym, weigh-ins, tasks, calendar, planning and the timer on the phone.
- The money pages: bills, loans, savings, reports, categories. They stay on the PC.
- iPhone, a web version, a second user, more than one phone.
- Reading bank or telebirr SMS.
- Sync over the same Wi-Fi. It can be added later as a faster path with the same change format.

### What would make it a failure

- Logging needs the internet, a sign-in or a loading screen.
- A conflict silently drops an entry.
- The PC app gets heavier or stops working when the mailbox is down.
- The server can read an amount, a name or a meal.

## Approaches

**Sync**

|                                | Away from home | PC off | Who can read it         |
| ------------------------------ | -------------- | ------ | ----------------------- |
| Same Wi-Fi only                | No             | No     | Only you                |
| Normal central database        | Yes            | Yes    | Whoever runs the server |
| **Encrypted mailbox (picked)** | Yes            | Yes    | Only you                |

Same Wi-Fi only costs nothing to host, but a meal logged outside waits until both devices are awake at home. A normal database is the least code, but puts money data in readable form on a server and makes the app depend on it. The mailbox costs some extra code for encryption and merging, and needs one free hosting account.

**Phone app**

|                               | For                                                    | Against                                                     |
| ----------------------------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| **Tauri on Android (picked)** | Same Rust database code and TypeScript rules as the PC | Young on phones; home-screen widgets need Kotlin            |
| React Native                  | Mature, good widgets                                   | Database layer, undo and screens written a second time      |
| Installed web page            | Fastest to start                                       | The browser may clear its storage; reminders are unreliable |

## The phone app, project 1

Three tabs at the bottom: **Add**, **Money**, **Food**. The app opens on Add.

```
┌──────────────────────────┐
│ Wed 16 Dec        ⟳ 1 min│   last sync, tap for details
│                          │
│  [  Spent  ] [   Ate   ] │   two big buttons, one lit
│  ┌────────────────────┐  │
│  │ lunch 120          │  │   keyboard already open
│  └────────────────────┘  │
│   Food · 120 ETB · Cash  │   what Sirna read, live
│        [   Save   ]      │
│                          │
│  Again:  [taxi 30]       │   most used lately
│          [coffee 25]     │
│  Today   lunch 120   ✎   │
│          taxi 30     ✎   │
├──────────────────────────┤
│   Add    Money    Food   │
└──────────────────────────┘
```

**Spent.** One line, read by the same rules as the PC's capture box: amount, description, category, account, currency, "yesterday". Income and several items in a line work as they do there. Transfers, loans and savings typed here also work, because the rules already read them. A line that can't be read is saved as typed and waits in the PC's night review as a loose end.

**Ate.** One line too, for example `2 eggs, injera`. The two buttons exist so `eggs 60` is never ambiguous: under Spent it is money, under Ate it is food.

- A number before a food is its servings; no number means 1.
- A food matches when every word typed is in its name, ignoring case and plurals: `eggs` finds "Whole egg", `misir` finds "Misir wot (red lentils)". With several matches, an exact name wins, then the one eaten most; the others are one tap away. The match is shown before saving.
- A food not on the list is looked up by the AI, as on the PC: the values show first and can be corrected. Offline, or with no AI key, it is saved with no values, counts as "without a value", and can be looked up later.
- "Again" offers the foods eaten most at this time of day over the last two weeks.

**Money tab.** Spent today, safe to spend (the same calculation as the PC), and the last 30 days of entries. Tap one to edit or delete it.

**Food tab.** Protein and the six other nutrients against their targets, and today's foods with − and +.

**Everywhere.** Undo shows for 10 seconds after each save. Hide money works as on the PC, and is set per device. Night and Forest themes follow the PC's design.

**Reminder.** One notification at 20:30, only when no money or no food was logged that day: "Nothing logged for food today". Tapping opens Add on the missing one. The time can be changed or turned off. **[My call]**: more reminders would teach you to ignore them.

**Opening fast.** Long-pressing the app icon offers Spent and Ate directly. A home-screen widget is later work.

## How sync works

Each device has the full database and never waits for the other.

1. A save on either device is written locally as today. In the same database transaction, the changed fields are added to an outbox.
2. When online, the outbox is locked with the shared key and sent to the mailbox.
3. The other device fetches what is new, unlocks it and applies it.

**What travels.** One save is one unit: all its rows or none, so a transfer never arrives half. For each row it carries only the fields that changed, worked out from the before and after values Sirna already records for every write, undo included.

**Merging.** Each changed field has a time stamp. The later change to a field wins; changes to different fields both stay. Deleting counts as a change to the row's deleted mark. Three small tables where rows are really removed (settings, today's top tasks, night reviews) are merged a row at a time instead: the later version of the row wins, removal included. Stamps use a hybrid clock (device time, never going backwards, ahead of anything already seen), so a slightly wrong phone clock can't reorder things. A device more than 5 minutes off shows a warning.

**Nothing is dropped silently.** A change that can't be applied is kept and listed in Settings → Sync with its reason. Sirna keeps its existing backup before migrations, and takes one before a device's first sync.

**Versions.** Every unit carries the database version it was made with. A device that is behind keeps newer units unapplied, says "Update Sirna to finish syncing", and applies them after the update.

**When it runs.** Sending: 2 seconds after the last save. On the phone a small Android background job does the sending when the app was closed or offline, as soon as there is a connection, and fetches just before the reminder so an entry made on the PC counts. The job runs the shared Rust code with no screen. Android may delay it by some minutes to save battery. Fetching on the phone: on open, on return, and every 30 seconds while open. On the PC: every 60 seconds while unlocked, every 10 minutes while locked. After a failure it waits longer each time, up to 15 minutes. It must not open a window on the PC, and the memory targets in `docs/measurements.md` still hold.

### What syncs in project 1

- **Syncs:** every table the app's normal write path covers, except the two below. The phone holds it all, so later projects need no new first sync.
- **Stays on the PC:** calendar events and focus kits (Windows programs to open).
- **Not yet:** focus runs, and what Sirna derives itself (the week plan's slots, learned pace, notifications, AI call logs).
- **Settings:** only a named list: currency rates, the clock style, AI strict mode, and the Body plan without its foods (goals, week, workouts and checklists as one value, the later save wins; only the PC edits it in project 1). Theme, hide money, hotkey, widget and backup settings stay per device. New settings are per device unless added to the list.

**The phone never does the PC's housekeeping.** Making the day's blocks, repeating tasks, the week plan, calendar fetch and nightly learning run on the PC only. Otherwise both devices would create the same things twice.

### Changes needed first

Found in today's code:

1. **The food list is one saved blob.** Adding a food on the phone while editing the plan on the PC would lose one of them. Foods move to their own table, one row each, with servings for the starter day and swim refuel. The rest of the Body plan stays as it is. Existing edits are carried over.
2. **A few rows have a second uniqueness rule**, such as category names. Two devices adding "Coffee" would clash. The earlier one stays, and the later one's entries are pointed at it.
3. **Food servings are totals.** If both devices change the same food on the same day before syncing, the later total wins. Accepted for now, because food is logged on one device at a time in practice.

**Captures need no change.** The original typed line is numbered per device and stays on the device where it was typed. What it produced syncs, and a line that couldn't be read is already saved as an inbox note with a unique id, which is what the night review lists. Undoing a capture happens on the device that made it; the result syncs.

## The mailbox

A small program on Cloudflare Workers with its D1 database. It stores locked packages and hands them over. It has no accounts, no names and no idea what a package holds.

- **Can see:** package sizes, times, the two device ids and network addresses. **Can't see:** any content.
- **Keeps** a package until the other device has it, however long that takes, then 30 days more. A device that was away for months just catches up; its database is never replaced, so its own unsent entries are safe. Removing a device deletes what was waiting for it.
- **Access** needs a token per device, made when pairing. Stored only as a hash on the server.
- **Size and cost.** The busiest day in the copy of the database checked, with setup running, made 128 changes (about 30 KB). The free tier allows [100,000 rows written a day and 5 GB](https://developers.cloudflare.com/workers/platform/pricing/), so one user is far inside it. Exact limits are checked again when it is set up.
- **Its code is in this repo.** The address is a setting, so it can move to another host.
- **If it is down,** both apps work as normal and catch up later.

**Encryption.** XChaCha20-Poly1305 with a random 256-bit key made on the PC. Each package's header (device, number, version) is protected against tampering, and numbers already seen are refused. Use a maintained library; write no cryptography by hand.

**Keys** live in Windows Credential Manager on the PC and in storage protected by the Android Keystore on the phone. Never in SQLite, logs, the webview or the repo, as project rule 5 says.

## Pairing and losing a phone

1. PC: Settings → Sync → Connect a phone shows a QR code, valid for 10 minutes.
2. The phone scans it. The code holds the mailbox address, a one-time pairing token and the key. The key is never sent to the server.
3. The PC uploads a locked first copy and the phone loads it. The phone starts empty, so nothing needs merging. The copy holds only the current rows of what syncs: no change history, calendar, focus runs, AI logs or per-device settings. So changes made on the PC are undone on the PC.

Settings → Sync lists both devices with their last sync. **Remove this phone** cancels its access at once and makes a new key. It can't erase the copy already on the phone, which is protected by the phone's own lock; the screen says so.

**Restoring a PC backup.** The PC's package numbers go back with it, which the mailbox notices. Sync then pauses and asks one question: **Bring back what the phone has** (its newer rows are merged in) or **Keep the backup** (the phone gets a fresh first copy; anything on it not yet sent is listed first). It never guesses, because the restore may have been done to get rid of something.

The AI key is typed once on the phone, if the user wants lookups there. It is not part of the QR code.

## Privacy rules that change

`docs/plan.md` lists "no cloud" and "no phone app" as non-goals for the first stages, and ADR 0002 says data stays on the machine. A new decision record replaces those: data may leave the machine only locked with a key the server never has. Sync is off until a phone is connected.

## Building it

- **First, a throwaway check on the user's own phone**, before any sync code: the shared Rust database code and one screen in a Tauri Android app. Go on if it opens to a ready keyboard in under 2 seconds, keeps its data after being closed, and while closed can show the reminder and run the Rust code in a background job. If not, stop and bring back the React Native choice.
- The Rust database, migration and write code moves into a shared library that has nothing Windows-only in it. The PC app uses it unchanged in behaviour.
- The phone app is `apps/phone` with its own screens. It uses the PC's TypeScript rules for money, food and capture directly, with no copies.
- The app is installed from a file (APK), not the Play Store **[My call]**. Updates keep the data. The signing key is kept outside the repo and backed up, because losing it means reinstalling.
- The PC already has the Android SDK, build tools and Java. Drive C has 9 GB free and D 22 GB, so build output goes to D.

**Order:** the phone check → the shared library → the food list and duplicate-name changes → sync between two test databases → the mailbox → pairing → the phone screens → the reminder.

### Must be tested

- Two simulated devices making random edits, going offline and syncing in any order end with identical data.
- A package sent twice, out of order, cut short or tampered with changes nothing wrongly.
- Undo on one device after the other has edited the same row.
- Devices on different database versions.
- The PC restored from an older backup, with each of the two answers.
- An entry saved offline and the app closed at once still arrives.
- The mailbox's stored data contains no readable text from a known test entry.
- On the real phone: log in airplane mode, restart it, reconnect, and see the entry on the PC.

## What the user does

- Create a free Cloudflare account and sign in when asked.
- Allow installing the app file on the phone, and scan the code.

## Left to the builder

Table and file names, the exact package layout, library choices beyond those named, retry timings within the limits above, and the look of the screens within Sirna's design.

## Phone check result (2026-12-23): go

Measured on a Galaxy A54, Android 17, release build, with a throwaway Tauri app that compiled `db.rs`, `tx.rs`, `migrate.rs` and `backup.rs` unchanged.

| Needed                                   | Measured                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Ready keyboard in under 2 s              | Keyboard 0.75 to 0.91 s after launch, page 0.73 to 0.97 s (5 cold starts each)                                                        |
| Keeps its data after being closed        | Yes, after five forced kills; a save took 20 ms                                                                                       |
| Runs Rust in the background while closed | Yes. With the process killed, Android started it again, and it wrote to the database, made an HTTPS request and showed a notification |

The installed file was 12 MB, and the app used about 120 MB of memory while open.

What it taught:

- **Android runs the job late.** Due after 1 minute, it ran after about 3. The reminder needs its own alarm if its time should be exact.
- **A forced stop** (Settings → Force stop) should cancel waiting jobs until the app is next opened. This was not tested; it is how Android documents it. Entries stay in the outbox and go then.
- Release builds need the shrinker rule `-keep class * extends androidx.room.RoomDatabase { void <init>(); }`, or the background-job library crashes at start.
- The web view does not raise the keyboard by itself; the activity has to ask for it.
- Not tested: a phone with no connection for hours, and battery saver.
