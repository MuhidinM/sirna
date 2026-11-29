# Smoke test

Five minutes in the **installed** build after every `pnpm ship` (tray, toasts and the hotkey only behave correctly there). Note failures as bug issues.

## Every ship

1. **Tray:** the Sirna icon is in the tray (or the ^ overflow). Its tooltip names the capture key, e.g. "Sirna · Ctrl+Alt+J to capture".
2. **Capture:** press the capture key from another app. The box appears and you can type straight away. Enter shows "Saved" and closes it; Escape closes it; clicking elsewhere closes it.
3. **Saved unchanged:** `node scripts/read-captures.mjs` shows the line exactly as typed.
4. **Toast:** tray → Test notification. The toast says "Sirna" (not PowerShell) and has two buttons. "Open Sirna" opens the main window; "Got it" just closes. Both appear in the log as `toast action: …`.
5. **Focus from the tray:** tray → Start focus. The tooltip reads "Focus · … · 25 min left" and counts down; Pause, Resume, Distracted and Stop work from the menu with no window open.
6. **Window:** close the main window; Sirna stays in the tray. Tray → Open Sirna brings it back.
7. **Second launch:** start Sirna from the Start menu while it runs: no second tray icon; the main window opens.
8. **Quit:** tray → Quit. The tray icon and all `sirna.exe` / `msedgewebview2.exe` children are gone.
9. **Memory:** start it again with `--autostart`, wait a minute, run `scripts/measure.ps1`, and add a line to [measurements.md](measurements.md) if it moved.

## After milestones that touch time

- **Sleep:** with a reminder due in 5 minutes, sleep the laptop for 10. On wake, one summary toast (T-017).
- **Block start:** with Do not disturb off, a focus block on Today toasts at its start with "First step" and Start focus / Skip. Start focus begins a session tied to that block. Ignore one for 10 minutes: one "Just one session on …?" nudge (T-021).
- **Morning brief:** lock the PC after wake time and before 13:00, then unlock: Sirna opens with the brief on top once that day; "Start my day" folds it. The log shows `brief ready in N ms` (under 1000). Turn Sirna's notifications off in Settings: the brief shows a CHECK line (T-025).
- **Night review:** at review time a toast offers Start / In 30 min / Skip tonight, and the tray shows "Night review" until 03:00. Run it with Wi-Fi off: type `lunch 120, taxi 40`, pick an energy, accept tomorrow. Today shows the two expenses (T-026).
- **Focus set-up:** in Focus kits, give Coding `notepad` under Open and `Telegram.exe` under Minimize. Tray → Start focus during a coding block: the sheet shows the checklist and "Opens notepad · Minimizes Telegram". Type an intent, press Enter once: the timer starts, Telegram is minimized (not closed), Notepad opens, and the tray tooltip shows the intent. (T-028; the Yes/Partly/No question became the check-out, T-088.)
- **Do not disturb:** with it off, start focus: the sheet says "Do not disturb on", and Win+N shows the bell on. Stop the session: it is off again. Turn it on yourself first: Sirna leaves it on after the session (T-029, ADR-0007).
- **Cheat sheets:** capture `pin: undo = git reset --soft HEAD~1 #coding`; type `? reset` in the capture box: the chip shows that line, Enter opens Cheat sheets on it. Start focus on a Coding block: the sheet shows the card. Edit the card, Save, Undo (T-031).
- **Away:** capture `away till mon`: the echo says "Away until …", Today shows the banner, and no brief, review or block toast comes until then; a timed reminder still fires. "I'm back" ends it (T-032).
- **Daily backup:** after the first minute of a new day, `D:\Sirna\backups` has `sirna-<today>.db` and the log says `daily backup:` (T-032).
- **Settings:** the sidebar reaches every page. In Settings, save a Gemini key: it shows "Saved in Windows Credential Manager" and the box stays empty; Replace and Remove work, and Credential Manager → Windows Credentials lists `gemini_api_key` under `dev.sirna.app`. Set the capture key to `Ctrl+Alt+K`: it works at once and the tray tooltip names it. In My week, set email checks to `11:00`: tomorrow's plan has one check at 11:00.
- **Projects:** New project with a next step: it shows on the board under To do. Drag it to Doing: Today still lists it. Move it to Done: the project asks for the next step. The List tab shows every card with its column (T-033).
- **Timing check:** Projects shows "This week: load …". In New project type an estimate of 18 h: the card shows a start and finish; add a deadline 3 weeks out: it shows a verdict with the hours a week and the load before → after. With two active projects, saving a third as Active puts it in Next up with a note (T-034).
- **Ideas:** capture `idea: learn Go ~10h`: the echo says when it starts and how many hours a week; Projects lists it as Active or Next up. Ctrl+Z in the capture box removes it. Capture `idea: CLI tool ~18h by 20 dec`: the echo gives Good / Tight / Too much; in Projects its card offers Keep the date, Use suggested dates and Drop (T-035).
- **At risk:** a project with a deadline 2 weeks out, 10 h estimate and 2 h a week: the brief shows `AT RISK  … 6 h short before …` and Projects marks it (T-035).
- **AI gate:** with a Gemini key saved, Settings → AI → Pick a model lists models; pick a Flash-Lite one. "Today: 0 of 200 requests" shows. What was sent lists the models request. Remove the key: Pick a model is greyed out (T-036, ADR-0008).
- **AI touchpoints:** with a key and model set, open an idea with an estimate and a date: the reasons from the AI appear in italics under the numbers, and What was sent lists the request. In the night review write something under "Anything on your mind?": a short reply shows before it closes (or "Noted. Sleep well." after 4 s). With loose ends, "Suggest with AI" offers one button per note. Turn on Strict mode: the next request in What was sent has area names, not titles. Remove the key: everything still works with plain text (T-038).
- **Smart capture:** with a key and model set, Strict mode off, type `call abel mon, move payroll to fri, i'm in adama` in the capture box: "Reading…", then rows under the bar and the window grows to fit. Up/Down moves, Space turns a row off, Enter saves the rows that are on, Esc keeps the note; Ctrl+Z undoes it all. Type `ሰኞ ዶክተር ቀጠሮ ከጠዋቱ 3`: What was sent shows the line with the 3 kept and any amount as `<a1>`. Pull the network: the line is kept as a note after 4 s. Note the capture process memory with rows shown (T-090).
- **Your words and time guesses:** in the rows, Tab a row's job away from the AI's pick (`send the report to the client`), Enter; then type `t: invoice to the client` with the network off: the chip names the job you chose. Ctrl+Z on the first capture forgets it. Strict mode on, type `ነገ ዶክተር ቀጠሮ`: kept for tomorrow. On Tasks, Today and the run sheet each open task shows "~45 min · your typing / like your past … / AI guess / default"; click it on Tasks or Today and pick 2h: it reads "~2 h · your typing" (T-091).
- **My week editor:** Routine → Mon → Change on Gym → move it to 06:30–07:15 on every day it's on: Today replans with Gym in the morning. Add a block "Quran" 13:00–13:20 Habit on all days; remove the morning Quran. Areas → Add an area "Job C" (Job), then Routine → Add a block "Job C" Fixed Tue/Thu 18:00–20:00. Turn off an area: its blocks leave the routine. Day times → change the hard stop.
- **Planning tasks:** capture `t: write the report ~3h`: it shows in tomorrow's plan in free slots and, if not finished, the day after. On a task of 90 min or more, Split shows AI steps; Use these steps replaces it with them.
- **Tasks page:** add `write the report ~3h fri #jobhunt`: it shows under To do with Job hunt, ~3 h and Friday. Edit it to Someday: it moves to Someday and leaves tomorrow's plan. Drop it, then Restore it from Dropped.
- **Week card:** after a few focus sessions and expenses, This week shows the minutes per area, next week's load and spending against the usual; on Friday or later with an area under half its target, One change offers a target it can meet; No hides it for the week (T-039).
- **Dashboard:** after two focus sessions today the flame is lit and the streak counts today; the year chart's last column has today shaded; pick an area: the chart shows only its time (T-040).
- **Savings:** Dashboard → New goal "Laptop" 100,000. Capture `saved 45k laptop`: the echo says "Saved 45,000 ETB · Laptop" and the plant is a small plant (45%). Capture `took 2k from laptop`: 43%, still a small plant (taking money out can move a plant back a stage; it never wilts). On Saturday the week card asks "Put anything aside this week?" (T-041).
- **Insights:** after two weeks of sessions, the Dashboard's Insights card names your best focus window; the brief shows one INSIGHT line; with no AI key the week card still shows a plain summary (T-042).
- **Arrange and accent:** Dashboard → Arrange: drag Savings above the streak, set Insights to S, hide The year; Done arranging; quit and start Sirna: the layout is the same. Settings → Accent Teal → Save: buttons and bars turn teal, in both themes (T-043).
- **Calendar:** Settings → paste the Google Calendar secret iCal address → Sync now: "Synced: N events". Add an event in Google Calendar today, Sync now: it shows on Today as a fixed block and focus blocks move around it. Paste a wrong address: Settings says why in words and the brief shows a CHECK line (T-044).
- **Desktop widget:** Settings → Windows → tick Desktop widget: it appears top right at once with Now, the timer and the top 3. Drag it by its top edge; quit and start Sirna: it comes back in the same place. Pick a cheat sheet: it shows under the list. Start a focus session: the ring counts down. Open a full-screen video: the widget hides, and returns after. Untick: it closes with no restart (T-045).
- **Deadline kept:** add `t: send CV by 30 nov`; in the night review press All the rest to tomorrow: on Tasks it shows "on <tomorrow> · due 30 nov", and it is gone from today's list. Old carried tasks show "check deadline" until you open and save them (T-050).
- **Steps in order:** split a 3-hour task with AI on Today: only "1/N" shows in Top 3 and the lists; the calendar plans every step in order, each after the one before; tick 1/N done and "2/N" takes its place in the lists (T-051, r2-15).
- **Money page:** Money → Month shows in / out / saved / left and "about N a day"; Ledger: search "lunch", edit an amount, delete one and press Undo, Export CSV opens a download (T-054).
- **Categories and goals:** Money → Categories: add Fuel, rename it, merge Other into Transport (the entries move). On a goal press Edit, set a date: the line says what it takes a month (T-055).
- **Money capture:** capture `got 18k job a` → "Income · 18,000 ETB · Job A" and Money → Month lists Job A under Money in; `lunch 120, taxi 40` → two entries; `benzine 500 #fuel` (after adding Fuel) lands in Fuel; fix "bajaj" to Transport in the Ledger, then `bajaj 50` lands in Transport (T-056).
- **Accounts:** Money → Accounts: Set CBO to what the bank shows; capture `lunch 120 @telebirr` and `moved 2000 cbo to telebirr`: balances move, Month in/out ignore the transfer; Check CBO with a lower figure: "unrecorded spending" appears in the Ledger (T-058).
- **Pay and bills:** Money → Pay and bills: add Job A pay (monthly 10, into CBO) and Job B pay (monthly 21), and Rent (monthly 1, from CBO). Capture `got 18k job a`: Job A shows received. A bill due today shows on Today and in the brief with Paid; tapping it adds the entry (T-059, T-060).
- **Lent and owed:** capture `lent 1000 abel` then `abel paid back 400`: Money → Lent and owed shows Abel 600 since today; set "ask on" to today: the brief shows "Abel owes you 600 ETB…"; Cash balance moved, Month in/out did not (T-061).
- **Safe to spend:** after setting CBO's balance, Money → Month shows "N safe to spend · about M a day"; "How?" lists accounts, goals, pay to come and bills; Today shows the same line. With a month of entries, "Start one" creates the emergency fund (T-062).
- **Advisor, caps, afford, review:** Categories → Use all suggestions sets caps; Money → Month shows "Caps this month" and, when something needs you, "Worth a look" (also on Today) with its button and Not now; "Can I afford it?" answers Fine / Tight / Not now; ‹ to last month shows its review, and so does the week card on the first Sunday (T-063 to T-066).
- **Check-out, all done:** start a run of one task, tick it ✓ in the widget, let the run end: one toast `Run N done · N of 8` with the break, no question (T-088).
- **Check-out, Some…:** start a run of two tasks, one estimated `~3h`; let it end with both open: the toast asks What got finished? [All done] [Some…] [None]. Some… opens the sheet: both rows unticked, the big task shows `~2 h 30 min left` with −half · auto · same · +50%, a Next step line. Tick the small one, press −half, type a next step, Enter: the sheet closes, the small task is done, the big one shows its new first step. Today shows `Last run checked out` with Undo: Undo puts both back and the card asks again (T-088).
- **Check-out, pending:** let a run end and ignore the toast: Today shows the card and Start run's sheet shows it on top; All done there clears it. Let a second run end unanswered: only the newer one is asked, and its toast replaced the older one (T-088).
- **Next run and starter:** after a break the toast says `Run N+1: <tasks>` [Start ⏎] [10 min] [Later]. Tick one of those tasks done first, then press 10 min: the run starts without it. When the 10 minutes end: `Keep going +20?` [Yes ⏎]: Yes runs the same open tasks 20 more minutes (T-088).
- **Sleep during a run:** start a run, sleep the laptop for 5 minutes or more, wake it: the run is over at the time it slept (Focus page), no break toast, and Today shows the check-out card (T-089).
- **Reboot:** after a restart Sirna is in the tray without opening a window (autostart, T-018).

## Important notifications through Do not disturb (T-083)

Run `sirna.exe --test-important` against the installed build while Do not disturb is on (Win+N).

- [x] 2026-11-28, build 26300: the first urgent toast is held until Windows asks to allow important notifications for Sirna; after Allow, it shows during Do not disturb (priority only).
- [x] Its buttons reach Rust with no window open (log: `important check action: b2`).
- [x] A toast with five buttons shows all five.
- [x] A newer toast with the same tag replaces the older one.
- To turn it back on after "Don't allow": Settings → System → Notifications → Sirna → Allow important notifications.
- Not checked yet: Alarms-only Do not disturb and full screen.

### The pop-up fallback (T-093)

Prayers, timed task reminders and bills are important. Capture a reminder for the next minute (for example `test popup today 2:05pm`) to raise one. Check after `pnpm ship`:

- [ ] Do not disturb on, priority only, Sirna allowed: the reminder is an urgent toast; no pop-up opens.
- [ ] Do not disturb on, Alarms only: no toast; Sirna's pop-up shows bottom-right, above the taskbar, with the reminder's title, text and buttons. It has no taskbar button and the window you were typing in keeps focus.
- [ ] Pop-up Done marks the task done, as the toast's Done does (log: `pop-up action: done`); the pop-up closes and no `popup` webview is left (Task Manager → Sirna).
- [ ] Priority only with Sirna's Allow important notifications turned off (Settings → System → Notifications → Sirna): the pop-up shows instead of the toast. Turn it back on afterwards.
- [ ] Alarms only with a full-screen video or presentation in front (F11, F5 in PowerPoint): no pop-up while it stays full screen; it shows within a minute after you leave full screen. Held behind full screen more than 30 min, it goes to the notification centre as a toast instead (log: `pop-up gave up after 30 min behind full screen`). Waiting behind an unanswered pop-up has no limit.
- [ ] Two important notices at once: the second shows after you answer the first, in the same window.
- [ ] A prayer toast in Alarms only shows the pop-up with a single OK.
- [ ] Memory: with no pop-up open, `sirna.exe` has no extra WebView2 process (as before the pop-up).

## Call off the day and come back (T-094)

Against the installed build (`pnpm ship`):

- Start a run from the tray, then tray → Call off the day → Sick: the run stops, a toast says "Day called off · Tomorrow is light. Due soon: …" (or "Nothing due in the next 2 days."), and Today shows "Day called off" with Resume day. The widget's button reads Resume day.
- Tray → Day called off · Resume day: Today says "Resumed: the finish line is N runs" (the runs left before the review). Tomorrow shows "Tomorrow is light (sick yesterday)".
- On Today press Call off the day → Emergency: same as the tray, the line lists what is due in 2 days.
- Capture `off tue` with a task due Tuesday: the echo says "Tue off. Due Tue: <task>". `light fri` → "Fri light". `call off today` and `sick` call off the day from the capture bar.
- Night review on a called-off day: three steps (Spending, Energy, Tomorrow), no Today step, and "Move N open tasks to tomorrow" when tasks are left: they move, their roll count stays. On the rest day the review has all four steps and Today still offers Call off the day.
- After calling off at 22:00, the tray at 08:00 the next day shows Call off the day again, not Resume day.
- Leave the PC locked or off for a whole day (03:00 to 03:00). At the next unlock that day is off (reason blank); the next morning Today asks "Yesterday: no PC. Anything spent or earned?" and Add money opens Money's add form on that date. Nothing asks again after Add money or Nothing.

## A full day with Enter only (T-099)

Against the installed build (`pnpm ship`), after the switch to open days, with tasks for two jobs, a Forward bar and a few set times (gym, lunch):

- **Morning:** open Sirna from the tray. Today shows, top to bottom: Next run, Up next, At set times (prayer line first), Bars ("0 of 8 runs ○○○○○○○○" and the Forward bars), Done today. No Top 3, Also due, Missed or hour board.
- Press **Enter** without clicking anything: the proposed run starts, its first lane runs, the Next run card shows the timer and lanes. Enter again does nothing (a run is on).
- The widget's line reads "Next run · …" before the run and shows the lanes during it, with the bars line and the dots under it.
- Tray: Start run · … · 30 min, then up to 3 "Run · <task>" items. With a run on they are gone. "Run · <task>" with no run on starts a run of that one task.
- When the run ends, the check-out card shows on Today; answer it, then press **Enter**: the next run starts. "1 of 8 runs ●○○○○○○○".
- Pause a lane, let the run end, and finish the day's ink: Up next shows "Today's plan is done. Ahead: next from <day>".
- The tray shows "Open loops · N" while a lane is paused or a follow-up is due; it opens Sirna.
- **Night review:** seven steps. Today says "k of 8 runs · Applied …". Open loops lists the paused lane ("paused a while · AI done?" after 20 min): First tomorrow, then Undo, then First tomorrow again. Reports: one card per job, Copy puts the 3 lines on the clipboard (paste into Notepad); a job with nothing tomorrow asks "Nothing planned for Job B tomorrow…", Add opens the capture box. Polish with AI (not in strict mode) shows 3 lines with no new names or numbers. Moved shows the line or "Nothing moved"; Undo says Undone. Tomorrow shows "Tomorrow starts with: <the loop you pinned>"; Swap cycles, Keep says Kept.
- Next morning: the pinned task is first in Up next and in the proposed run.
- Before the switch (a fresh profile with Not yet on the switch card): Today and the review are the block day as before.

## The push ladder (T-102)

Against the installed build (`pnpm ship`), Settings → Pushes to start a run on Strict, something in Up next, no run since a while, nothing quiet (no call, prayer or full screen):

- +5 min after the last run (or the day start): an important toast "Next: <task> · 10 min?" [Start ⏎] [10 min] [Later ▾]. Start starts the tray's proposed run; 10 min starts the same tasks for 10 min.
- +20: "Just 10 min on <task>?" with "First step: …" when the task has one, and [I was working]. It replaces the first toast (one Sirna push in the action centre).
- +35: the same, it stays on screen, and the tray icon turns amber.
- +50: the run sheet appears without taking focus (keep typing in another app: the keys stay there). It shows once.
- Every 15 min after: the sticky toast again. Restart Sirna between two steps: no step repeats.
- Later ▾ → In 30 min / After lunch (only before 13:30) / Rest of today off. In 30 min: nothing for 30 min, then the ladder starts again at +5. Rest of today off calls off the day ("Day called off" toast).
- Tray → Quiet 1 h: no pushes for an hour. The third Later or Quiet in a day asks "Make today Light?"; Yes makes Today light (half the finish line).
- [I was working]: Today and the Dashboard show a completed run from the last run's end (or the day start) until now on the proposed tasks; the ladder starts over.
- Walk away for 6 min or more while a push is due, then move the mouse: "Back? Next: <task> · 10 min" [Start ⏎] [I was working] [Later ▾], once.
- Finish a run that reaches the finish line: "<k> of <target>. Day done." once, the tray turns green, and no pushes follow. The next day the tray is back to normal.
- Settings → Gentle: one nudge only. Off: nothing, and the tray keeps its normal icon.

## Sirna learns your pace (T-103)

Against the installed build (`pnpm ship`), after some days of runs:

- Finish the night review: `plan_calib` has rows. A task typed `~30m` in a job whose tasks ran long shows "~40 min · your Job A tasks run 1.3× your guesses".
- With fewer than 5 days of runs the days hold 60% of the good day; after that, about what you really did on such days, less on a day with a long calendar event.
- Run the same task twice without its time left dropping (check out "same" twice): its row on Today shows "Stuck? [Split] [Next step] Not now". Not now hides it for 3 days.
- On the week card, "Looking back": Fresh start moves overdue tasks with no deadline to next Monday or Someday, and Undo puts them back; after the switch to open days, time vs pay per job; shots over 8 weeks.

## Restore a backup (T-032)

Sirna makes a checked copy once a day (`VACUUM INTO`, then `quick_check`) and before every migration. It keeps the newest 14 daily copies (`sirna-YYYY-MM-DD.db`) and 5 pre-migration copies in `D:\Sirna\backups` (next to the data when there is no D:).

1. Tray → Quit (it folds recent changes into `sirna.db` first). Check no `sirna.exe` is left in Task Manager.
2. In `%APPDATA%\dev.sirna.app`, rename the database files, keeping their endings together:
   - `sirna.db` → `sirna-before-restore.db`
   - `sirna.db-wal` → `sirna-before-restore.db-wal` (if it exists)
   - `sirna.db-shm` → `sirna-before-restore.db-shm` (if it exists)
3. Copy the backup you want, for example `D:\Sirna\backups\sirna-2026-11-10.db`, to `%APPDATA%\dev.sirna.app\sirna.db`. A backup is a single file; there is no `-wal` to copy.
4. Start Sirna. An older copy is migrated forward on start (with its own pre-migration copy first). Today shows that day's data.
5. To go back: Tray → Quit, check no `sirna.exe` is left, delete the restored `sirna.db`, `sirna.db-wal` and `sirna.db-shm`, then rename the three `sirna-before-restore.db*` files back to `sirna.db`, `sirna.db-wal` and `sirna.db-shm`. Never leave a `-wal` next to a database it didn't come from.

Tested at file level on 2026-11-11: a pre-migration copy restored into an empty folder passed `quick_check` and read back (areas, blocks, schema at 0010). Repeat steps 1–4 on the installed build after `pnpm ship`.

Usage numbers: `pnpm usage` (last 7 days) or `pnpm usage 30`. Read-only, local only.

## Where things are

| What    | Path                                                    |
| ------- | ------------------------------------------------------- |
| App     | `%LOCALAPPDATA%\Sirna\sirna.exe`                        |
| Data    | `%APPDATA%\dev.sirna.app\sirna.db`                      |
| Log     | `%LOCALAPPDATA%\dev.sirna.app\logs\Sirna.log`           |
| Secrets | Windows Credential Manager, entries for `dev.sirna.app` |

An app installed or started from inside a packaged app (the Claude desktop app is one) writes to that app's private copy of `%LOCALAPPDATA%` and the registry, so the Start menu and autostart never see it. `pnpm ship` avoids this by installing through the desktop shell. Check with Task Manager that the running `sirna.exe` is `%LOCALAPPDATA%\Sirna\sirna.exe`, not a path under `Packages\`.
