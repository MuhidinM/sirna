# Architecture Decision Records

Format: Context → Decision → Consequences. One decision per file. Status: proposed · accepted · superseded.

The planning-stage decisions (D1–D49) are logged in [plan §15](../plan.md#15-decision-log). New decisions from M0 onward get a file here.

| ADR                                        | Title                                                    | Status                                  |
| ------------------------------------------ | -------------------------------------------------------- | --------------------------------------- |
| [0001](0001-tauri-v2.md)                   | Tauri v2 with a Rust tray core                           | accepted                                |
| [0002](0002-local-sqlite-owned-by-rust.md) | One local SQLite file, owned by Rust                     | accepted                                |
| [0003](0003-app-calculates-ai-explains.md) | The app calculates, the AI explains                      | accepted                                |
| [0004](0004-capture-hotkey-fallback.md)    | Capture hotkey with fallbacks                            | accepted                                |
| [0005](0005-own-date-reader.md)            | A small date reader instead of chrono-node               | accepted                                |
| [0006](0006-window-lifecycle.md)           | Windows are destroyed on close; nothing is kept warm     | accepted                                |
| [0007](0007-do-not-disturb.md)             | Do not disturb through the QuietHoursSettings COM server | accepted                                |
| [0008](0008-ai-gate.md)                    | The AI gate: one Rust command, ureq, key in a header     | accepted                                |
| [0009](0009-own-schema-module.md)          | Our own small schema module instead of zod               | accepted                                |
| [0010](0010-job-parts-and-lunch.md)        | Job parts, and lunch stays outside job hours             | superseded by [0013](0013-open-days.md) |
| [0011](0011-effort-insight-thresholds.md)  | When an effort insight is worth saying                   | accepted                                |
| [0012](0012-time-left-floor.md)            | Time left on an open task never reads 0                  | accepted                                |
| [0013](0013-open-days.md)                  | Open days: no job blocks, work runs from Up next         | accepted                                |
| [0014](0014-ai-in-capture.md)              | AI in the capture box                                    | accepted                                |
| [0015](0015-strict-push.md)                | Strict push: a finish line, firmer not more frequent     | accepted                                |
