# 0013 — Open days: no job blocks, work runs from Up next

Status: accepted · 2026-11-29 · supersedes [0010](0010-job-parts-and-lunch.md)

## Context

Jobs were fixed clock blocks (ADR 0010: one to three parts a day, lunch outside them), and the planner filled the free time with one area and one task per focus slot. That doesn't match how the work happens: jobs need the work done at any time, and in one sitting you move Job A, Job B and your own tasks forward side by side in runs with lanes (#195). The week packer (ledger.ts, #197) already gives every open task a day, and Up next orders today's tasks. Job blocks now only get in the way, and pay per hour divided by block hours measures time on the clock, not effort.

## Decision

- **One undoable switch** (`features/plan/open.ts`, `transact('user', …, 'plan:open')`): sets `core_settings` `plan.open_since` to today's logical date; turns off (soft delete) the routine's job blocks (kind `fixed` with a work area) and focus slots (kind `area`), keeping the set times (Quran, gym, lunch, email checks, the night review, the rest day); removes untouched future job blocks and focus slots (today's not yet started; never one you edited, focused in, or a timed task's own block); puts Job hunt and Coding forward when `area_items.forward` exists. Its undo puts back exactly those rows, run as the system so restored blocks stay planner blocks, and skips a block whose place a live block has taken since.
- **An open day plans set times only.** For dates on or after `plan.open_since`, the day generator keeps routine blocks, calendar events and timed tasks: no job blocks, no focus-slot fill, no part-of-day blocks. Stale focus slots and untimed task blocks left on such a day go when it heals. Today hides Missed (there are no slots to miss) and the board lists no area checklists inside blocks. Days before the switch are planned and kept as before.
- **Pay per focused hour.** From `plan.open_since` on, a job's hours are its shared focus minutes (`v_focus_share`); before it, its blocks as before, so past months don't change. Money and the Dashboard say "per focused hour" for a month after the switch. The rate trend is quiet for 2 months after the switch (its usual is still block hours) and the skipped job days insight is quiet for good (no job blocks to skip).
- **Setup on one screen** (`shell/Setup.tsx`): wake, night review, a good day's hours (`day.good_hours`, 3–6), jobs by name with a Report daily switch (no hours, days or parts), prayer city, push mode and Start with Windows. Start saves and runs the switch. Routine → Start over shows the same screen.
- **Existing users** get a one-time card on Today: Switch now (with Undo) or Not yet (`plan.open_offer`; the card doesn't return).

## Consequences

- Job parts and the lunch rule of ADR 0010 no longer shape the plan; the parts code stays for days before the switch and is retired with the old generator fill (plan v3, Retire).
- The switch runs once. Undo is offered right after it in the same window; a later undo goes through the activity log like any change.
- An area's weekly target no longer fills slots after the switch; forward bars (#199) take that role.
- Not checked in the installed build yet: the card, the switch and the one-screen setup (`pnpm ship`).
- T-105 (#207) made open days the only mode: the one-time card is gone and the app runs the switch once on startup for anyone set up before it (`ensureOpen`). The switch is final now: there is no block mode to go back to, and an undo would be switched again on the next start, so its undo was removed. The generator plans set times only on every day; the area fill, fixed job blocks, part-of-day blocks, the default Top 3, block checklists, Missed and the block-day branches of Today, the night review, the widget and the tray are removed. Days planned before the switch keep their blocks, and pay per hour still reads blocks for months before `plan.open_since`.
