/**
 * A balance adjustment ("Unrecorded spending" / "Unrecorded income", booked
 * when you set an account's balance) keeps the balance right but is never
 * spending or income (user report 2026-11-29: "Spent this week 127,280 ETB ·
 * Other" from one adjustment).
 */
import { describe, expect, it } from "vitest";

import { type Op } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import { SPENT_LIST_SQL } from "../review/review";
import { SPENT_TODAY_SQL } from "../tasks/today";
import { SPEND_SINCE_SQL, SPEND_SQL, spendParams } from "../week/card";
import { type AccountRow, ACCOUNTS_SQL, balanceOf, reconcileOps } from "./accounts";
import { findings } from "./advisor";
import { isRealFlow, realFlowSql } from "./flow";
import {
  HISTORY_SQL,
  historyParams,
  monthSummary,
  type HistoryRow,
  type TxnRow,
  txnEditOps,
  TXNS_SQL,
} from "./money";
import { monthReview } from "./review";
import { safeToSpend } from "./safe";
import { SUGGEST_SQL } from "./suggest";

type Db = ReturnType<typeof openTestDb>;
const TODAY = "2026-11-29";
const MONDAY = "2026-11-23";
const nowMs = Date.parse(`${TODAY}T12:00:00+03:00`);

function apply(db: Db, ops: Op[]) {
  for (const op of ops) {
    const cols = Object.keys(op.op === "delete" ? {} : op.values);
    const vals = Object.values(op.op === "delete" ? {} : op.values) as (string | number | null)[];
    if (op.op === "insert")
      db.prepare(
        `INSERT INTO ${op.table} (id, ${cols.join(", ")}, created_at, updated_at) VALUES (?, ${cols.map(() => "?").join(", ")}, 0, 0)`,
      ).run(op.id, ...vals);
    else if (op.op === "update")
      db.prepare(
        `UPDATE ${op.table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
      ).run(...vals, op.id);
  }
}
const account = (db: Db, id: string) => {
  const found = (db.prepare(ACCOUNTS_SQL).all() as unknown as AccountRow[]).find(
    (row) => row.id === id,
  );
  if (!found) throw new Error(`no ${id}`);
  return found;
};
function spend(db: Db, id: string, date: string, minor: number, description = "lunch") {
  db.prepare(
    `INSERT INTO money_txns (id, account, occurred_at, local_date, amount_minor, description, created_at, updated_at)
     VALUES (?, 'cbo', ?, ?, ?, ?, 0, 0)`,
  ).run(id, nowMs, date, minor, description);
}

/** CBO at 200,000; 300 of real lunch today; then the bank shows 127,280 less, and later 5,000 more. */
function withAdjustments() {
  const db = openTestDb();
  apply(db, reconcileOps(account(db, "cbo"), 20_000_000, "2026-11-01", 0, nowMs, "open"));
  spend(db, "l1", TODAY, -30_000);
  const shown = balanceOf(account(db, "cbo")) ?? 0;
  apply(db, reconcileOps(account(db, "cbo"), shown - 12_728_000, TODAY, 0, nowMs, "gap-out"));
  const after = balanceOf(account(db, "cbo")) ?? 0;
  apply(db, reconcileOps(account(db, "cbo"), after + 500_000, TODAY, 0, nowMs, "gap-in"));
  return db;
}

describe("balance adjustments are not spending or income", () => {
  it("are marked, and the rule reads the mark", () => {
    const db = withAdjustments();
    const rows = db.prepare(TXNS_SQL).all("2026-11-01", "2026-11-30") as unknown as TxnRow[];
    const gaps = rows.filter((row) => row.id.startsWith("gap"));
    expect(gaps.map((row) => [row.description, row.origin, row.category_id])).toEqual([
      ["Unrecorded income", "reconcile", null],
      ["Unrecorded spending", "reconcile", null],
    ]);
    expect(gaps.every((row) => !isRealFlow(row))).toBe(true);
    expect(isRealFlow({ transfer_id: null, origin: "capture" })).toBe(true);
    expect(isRealFlow({ transfer_id: "t1", origin: null })).toBe(false);
    expect(realFlowSql("m")).toContain("m.origin");
  });

  it("keep the balance right", () => {
    const db = withAdjustments();
    expect(balanceOf(account(db, "cbo"))).toBe(20_000_000 - 30_000 - 12_728_000 + 500_000);
  });

  it("leave the week card's spending alone", () => {
    const db = withAdjustments();
    expect(db.prepare(SPEND_SQL).all(...spendParams(MONDAY))).toEqual([
      { category: "Other", currency: "ETB", week_minor: 30_000, past_minor: 0 },
    ]);
    // An adjustment before this week is no history either.
    const old = openTestDb();
    apply(old, reconcileOps(account(old, "cbo"), 100_000, "2026-11-01", 0, nowMs, "o"));
    apply(old, reconcileOps(account(old, "cbo"), 50_000, "2026-11-01", 0, nowMs, "o2"));
    old.prepare("UPDATE money_txns SET local_date = '2026-11-10' WHERE id = 'o2'").run();
    expect(old.prepare(SPEND_SINCE_SQL).get(MONDAY, "2026-10-26")).toEqual({ since: null });
  });

  it("leave the month's in, out, left and per day alone", () => {
    const db = withAdjustments();
    const txns = db.prepare(TXNS_SQL).all("2026-11-01", "2026-11-30") as unknown as TxnRow[];
    const month = monthSummary({ txns, saved: 0, history: [], today: TODAY });
    expect(month).toMatchObject({ in: 0, out: 30_000, left: -30_000, perDay: null });
    expect(month.categories).toEqual([{ id: "", name: "Other", spent: 30_000, usual: null }]);
  });

  it("leave the usual month, today's spending, chips and suggestions alone", () => {
    const db = withAdjustments();
    db.prepare("UPDATE money_txns SET local_date = '2026-10-15' WHERE id LIKE 'gap%'").run();
    expect(db.prepare(HISTORY_SQL).all(...historyParams(TODAY))).toEqual([]);
    db.prepare("UPDATE money_txns SET local_date = ? WHERE id LIKE 'gap%'").run(TODAY);
    expect(db.prepare(SPENT_TODAY_SQL).all(TODAY)).toEqual([{ currency: "ETB", spent: 30_000 }]);
    expect(
      (db.prepare(SPENT_LIST_SQL).all(TODAY) as { id: string }[]).map((row) => row.id),
    ).toEqual(["l1"]);
    expect(
      (db.prepare(SUGGEST_SQL).all("2026-09-01") as { key: string }[]).map((row) => row.key),
    ).toEqual(["lunch"]);
  });

  it("leave safe to spend on the balance, and the month review and advisor on real spending", () => {
    const db = withAdjustments();
    const accounts = db.prepare(ACCOUNTS_SQL).all() as unknown as AccountRow[];
    const safe = safeToSpend({
      accounts,
      goals: [],
      savedThisMonth: {},
      due: [],
      today: TODAY,
      daysInMonth: 30,
    });
    // The adjusted balance is what there is: 77,420 ETB.
    expect(safe.total).toBe(7_742_000);
    const txns = db.prepare(TXNS_SQL).all("2026-11-01", "2026-11-30") as unknown as TxnRow[];
    const history: HistoryRow[] = [{ month: "2026-10", category_id: null, out_minor: 30_000 }];
    const summary = monthSummary({ txns, saved: 0, history, today: TODAY });
    const review = monthReview({
      summary,
      caps: [{ id: "", name: "Other", cap_minor: 100_000 }],
      accounts,
      people: [],
    });
    expect(review).toMatchObject({ in: 0, out: 30_000, changes: [], capsOver: [] });
    // A cap on Other, 1,000 a month: an adjustment never trips it.
    const advice = findings({
      safe,
      due: [],
      accounts,
      caps: [{ id: "", name: "Other", cap_minor: 100_000 }],
      summary,
      today: TODAY,
      nowMs,
      newId: () => "f",
    });
    expect(JSON.stringify(advice)).not.toMatch(/Other|127,280/);
  });

  it("count again once you give one a category in the Ledger", () => {
    // "That 127,280 was groceries": the edited row is real spending, though
    // it keeps origin reconcile for undo_blocked.sql.
    const db = withAdjustments();
    const rows = db.prepare(TXNS_SQL).all("2026-11-01", "2026-11-30") as unknown as TxnRow[];
    const gap = rows.find((row) => row.id === "gap-out");
    if (!gap) throw new Error("no gap-out");
    const ops = txnEditOps(gap, {
      kind: "out",
      amount: 12_728_000,
      description: "Groceries",
      categoryId: "cat_food",
      date: TODAY,
    });
    apply(
      db,
      ops.filter((op) => op.table === "money_txns"),
    );
    const txns = db.prepare(TXNS_SQL).all("2026-11-01", "2026-11-30") as unknown as TxnRow[];
    const edited = txns.find((row) => row.id === "gap-out");
    expect(edited).toMatchObject({ origin: "reconcile", category_id: "cat_food" });
    expect(edited && isRealFlow(edited)).toBe(true);
    const month = monthSummary({ txns, saved: 0, history: [], today: TODAY });
    expect(month).toMatchObject({ in: 0, out: 12_758_000 });
    expect(db.prepare(SPEND_SQL).all(...spendParams(MONDAY))).toEqual([
      { category: "Food", currency: "ETB", week_minor: 12_728_000, past_minor: 0 },
      { category: "Other", currency: "ETB", week_minor: 30_000, past_minor: 0 },
    ]);
    // The other adjustment, still uncategorised, stays out.
    expect(month.in).toBe(0);
  });
});
