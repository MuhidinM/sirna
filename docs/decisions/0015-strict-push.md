# 0015 — Strict push: a finish line, firmer not more frequent

Status: accepted · 2026-11-29

## Context

Plan v3 asks Sirna to push you to start a run when you drift, firmly enough that job hunting and learning don't lose to the easiest task. A push that never stops teaches you to mute Sirna, and a muted Sirna also hides bills and prayers ("Where your own idea is changed"). A push at the wrong moment (in a call, at prayer, while you're away from the PC) does the same. The rules for when to stay quiet must be exact and tested, not a feeling (ADR 0003).

## Decision

- **One pure decision.** `push::decide(&PushInput) -> PushDecision` (src-tauri/src/push.rs) returns `Silent(reason)` or `Push(level)`. `gather` fills `PushInput` from the live state; the minute tick (reminders.rs) calls it. It stays in Rust because it must run with no window open.
- **A finish line.** The day's target is `day.good_hours` × 60 minutes of focus in runs that ended today, completed or stopped, as the cap counts them (default 4 h), half on a light day. Once you reach it, pushes stop for the day. So do the daily focus cap, a day off (day_marks, #196), a called-off day, the hard stop and away mode.
- **Firmer, not more frequent.** The level comes from minutes since the last run or break ended, or since the day began (wake + 15 min, or the first unlock when later); a paused run counts from the pause: 5 → Nudge1, 20 → Nudge2, 35 → Sticky, 50 → the run sheet, then a repeat every 15 min. Each step asks more of you instead of asking more often.
- **Silence rules.** Silent while: a run or break is running; the PC is locked; no input for 5 min or more (`GetLastInputInfo`); a full-screen app or presentation is in front; any app uses the microphone (`CapabilityAccessManager\ConsentStore\microphone`, a `LastUsedTimeStop` of 0, read only, missing keys mean no); Windows Do not disturb is on Alarms only (pushes are important toasts, so Priority only lets them through); inside a prayer's quiet window (prayer.rs `quiet_windows`); from 5 min before to 10 min after a timed calendar event or timed task (all-day events excluded; run_plan.rs `timed_anchors`); under a Later promise (`push.later_until`) or Quiet 1 h (`push.quiet_until`); after review time (`day.review`); before the day starts. The first matching rule names the reason; the order never changes the outcome.
- **`push.mode`:** `strict` (default), `gentle` (one Nudge1, then silent) or `off`.

## Consequences

- #203 only decides and logs at debug level. The ladder that sends, records what was sent and offers Later, [I was working] and the finish-line toast is #204.
- Call windows run from an event's start, not its end: a long meeting relies on the microphone and full-screen rules. Using `end_at` is a later change if that proves too loose.
- Day marks and the first unlock come from #196. Until those tables exist, the day is normal and starts at wake + 15 min.
- Changing a threshold means changing this ADR and the cargo tests in push.rs.

## The ladder (#204)

- **Once per occurrence.** An occurrence is one climb, from the last run or break end, a pause, or the day start (`push::occurrence`). Each level is sent at most once in it; `push.last` keeps what was sent today, so a restart repeats nothing.
- **Later and Quiet restart the climb** from their end, so the first push after them is Nudge1 at +5, not the level the clock had reached. This holds during a pause too. The latest hold wins, unless the other kind (Later or Quiet) still runs longer.
- **The light-day question** comes with the third Later or Quiet only on a normal day that is not called off; a day off or a called-off day keeps its mark.
- **The finish line** is a normal toast, not an important one, and waits while you pray, talk, present, are away or are under Alarms only.
- **The pop-up keeps the tag.** Under Do not disturb, a newer push replaces the waiting or shown push pop-up, as the toast does.
- **Back counts as the level due.** Coming back from 5 min or more away while a push is due shows Back instead of that level, once; the ladder goes on from there.
- **[I was working]** records the occurrence (never before a run that ended since, and at most the last 3 h) until now as a completed, backdated run of Up next's tasks, with no lane spans, so its minutes are shared equally and count toward the finish line and pay. A toast whose climb is no longer the current one, or is not today's, records nothing.
- **The tray** is the app icon tinted at run time (amber from Sticky, green at the finish line), so no second asset is shipped.
