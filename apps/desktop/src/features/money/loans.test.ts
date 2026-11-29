import { describe, expect, it } from "vitest";

import { echo, toOps } from "../../capture/ops";
import { type ParseOptions, parseCapture } from "../../capture/parse";
import { migrations, openTestDb } from "../../test/sqlite";
import { ACCOUNTS_SQL, type AccountRow } from "./accounts";
import {
  balances,
  checkLoan,
  cleanPerson,
  checkRepayment,
  followUpLines,
  type LoanEvent,
  loanEchoText,
  loanOps,
  loanPeople,
  LOANS_SQL,
  named,
  personKey,
} from "./loans";
import { monthSummary, type TxnRow, TXNS_SQL } from "./money";

let n = 0;
const event = (over: Partial<LoanEvent>): LoanEvent => ({
  id: `e${++n}`,
  person: "Abel",
  kind: "lent",
  amount_minor: 100_000,
  local_date: "2026-11-01",
  account: "cash",
  note: null,
  follow_up_date: null,
  ...over,
});

describe("who owes what (T-061)", () => {
  it("adds up per person, with partial repayments, oldest first", () => {
    const people = balances([
      event({ amount_minor: 100_000, local_date: "2026-10-01" }),
      event({ amount_minor: 50_000, local_date: "2026-11-01" }),
      event({ kind: "paid_me", amount_minor: 120_000, local_date: "2026-11-05", person: "abel" }),
      event({ person: "Sara", kind: "borrowed", amount_minor: 200_000, local_date: "2026-11-03" }),
      event({ person: "Sara", kind: "i_paid", amount_minor: 50_000, local_date: "2026-11-10" }),
    ]);
    expect(people.map((p) => [p.person, p.owedToMe, p.iOwe, p.since])).toEqual([
      // 1,000 from Oct is cleared first, then 200 of Nov's 500: 300 left since Nov 1.
      ["Abel", 30_000, 0, "2026-11-01"],
      ["Sara", 0, 150_000, "2026-11-03"],
    ]);
  });

  it("turns an overpayment the other way and clears a settled person", () => {
    const people = balances([
      event({ amount_minor: 50_000 }),
      event({ kind: "paid_me", amount_minor: 70_000, local_date: "2026-11-02" }),
      event({ person: "Kebede", amount_minor: 10_000 }),
      event({ person: "Kebede", kind: "paid_me", amount_minor: 10_000 }),
    ]);
    expect(people.find((p) => p.person === "Abel")).toMatchObject({ owedToMe: 0, iOwe: 20_000 });
    expect(people.find((p) => p.person === "Kebede")).toMatchObject({
      owedToMe: 0,
      iOwe: 0,
      since: null,
    });
  });

  it("asks about it in the brief once the follow-up date comes", () => {
    const people = balances([
      event({ follow_up_date: "2026-11-15" }),
      event({ person: "Sara", kind: "borrowed", follow_up_date: "2026-11-14" }),
    ]);
    expect(followUpLines(people, "2026-11-14")).toEqual(["You owe Sara 1,000 ETB since 1 Nov"]);
    expect(followUpLines(people, "2026-11-15")).toEqual([
      "Abel owes you 1,000 ETB since 1 Nov",
      "You owe Sara 1,000 ETB since 1 Nov",
    ]);
  });

  it("checks and describes", () => {
    expect(checkLoan(" ", 100)).toMatch(/Who/);
    expect(checkLoan("Abel", 0)).toMatch(/above zero/);
    expect(loanEchoText("paid_me", "Abel", 40_000, 20_000)).toBe(
      "Abel paid back · 400 ETB · 200 ETB still open",
    );
    expect(loanEchoText("i_paid", "Sara", 50_000, 0)).toBe("Paid back Sara · 500 ETB · settled");
    // A name typed in lower case still reads as a name (F108).
    expect(loanEchoText("paid_me", "abel", 50_000, null)).toBe("Abel paid back · 500 ETB");
  });

  it("won't take a repayment past what is owed (F24)", () => {
    const [abel] = balances([event({})]);
    if (!abel) throw new Error("no balance");
    expect(checkRepayment(abel, 100_000)).toBeNull();
    expect(checkRepayment(abel, 500_000)).toBe(
      "Abel owes you 1,000 ETB, not 5,000 ETB. Pay back up to that, and add the rest as a new loan.",
    );
    const [sara] = balances([
      event({ person: "Sara", kind: "borrowed", amount_minor: 5_000, currency: "USD" }),
    ]);
    if (!sara) throw new Error("no balance");
    expect(checkRepayment(sara, 8_000)).toBe(
      "You owe Sara $50, not $80. Pay back up to that, and add the rest as a new loan.",
    );
  });
});

describe("loans in your accounts (T-061)", () => {
  it("moves the money without counting it as in or out", () => {
    const db = openTestDb();
    db.prepare("UPDATE money_accounts SET opening_date = '2026-11-01' WHERE id = 'cash'").run();
    for (const op of loanOps({
      person: "Abel",
      kind: "lent",
      amount: 100_000,
      date: "2026-11-14",
      account: "cash",
      nowMs: 0,
      id: "loan1",
      txnId: "t1",
    })) {
      if (op.op !== "insert") throw new Error("insert only");
      const cols = Object.keys(op.values);
      db.prepare(
        `INSERT INTO ${op.table} (id, ${cols.join(", ")}, created_at, updated_at) VALUES (?, ${cols.map(() => "?").join(", ")}, 0, 0)`,
      ).run(op.id, ...(Object.values(op.values) as (string | number | null)[]));
    }
    const cash = (db.prepare(ACCOUNTS_SQL).all() as unknown as AccountRow[]).find(
      (a) => a.id === "cash",
    );
    expect(cash?.moved_minor).toBe(-100_000);
    const txns = db.prepare(TXNS_SQL).all("2026-11-01", "2026-11-30") as unknown as TxnRow[];
    expect(txns[0]).toMatchObject({ description: "Lent to Abel", transfer_id: "loan:loan1" });
    expect(monthSummary({ txns, saved: 0, history: [], today: "2026-11-14" })).toMatchObject({
      in: 0,
      out: 0,
    });
    expect(balances(db.prepare(LOANS_SQL).all() as unknown as LoanEvent[])[0]).toMatchObject({
      person: "Abel",
      owedToMe: 100_000,
    });
  });
});

describe("loans in the capture box (T-061)", () => {
  const db = openTestDb();
  const options: ParseOptions = {
    nowMs: Date.parse("2026-11-14T12:00:00+03:00"),
    accounts: db.prepare(ACCOUNTS_SQL).all() as unknown as AccountRow[],
    jobs: [{ id: "joba", name: "Job A" }],
    loanPeople: [
      { name: "Abel", owedToMe: 100_000, iOwe: 0 },
      { name: "Sara", owedToMe: 0, iOwe: 200_000 },
    ],
  };
  const read = (text: string) => parseCapture(text, options);

  it("reads lending, borrowing and paying back both ways", () => {
    expect(read("lent 1000 abel")).toMatchObject({
      kind: "loan",
      loanKind: "lent",
      person: "abel",
      amount: 100_000,
      account: "cash",
    });
    expect(read("lent Abel 1k")).toMatchObject({
      loanKind: "lent",
      person: "Abel",
      amount: 100_000,
    });
    expect(read("lent 2000 to Sara Tesfaye")).toMatchObject({ person: "Sara Tesfaye" });
    expect(read("borrowed 500 from sara")).toMatchObject({
      loanKind: "borrowed",
      person: "sara",
      amount: 50_000,
    });
    expect(read("abel paid back 400")).toMatchObject({
      loanKind: "paid_me",
      person: "abel",
      amount: 40_000,
    });
    expect(read("got 400 back from abel")).toMatchObject({ loanKind: "paid_me", person: "abel" });
    expect(read("paid back sara 500")).toMatchObject({ loanKind: "i_paid", person: "sara" });
    expect(read("paid sara back 500")).toMatchObject({ loanKind: "i_paid", person: "sara" });
    expect(read("lent 1000 abel @telebirr")).toMatchObject({ account: "telebirr" });
  });

  it("reads paying back only when a loan is open that way", () => {
    // Nobody owes you as "job a" or "client"; shoes aren't a person.
    expect(read("job a paid me 18k").kind).not.toBe("loan");
    expect(read("client paid me 5000").kind).not.toBe("loan");
    expect(read("returned shoes 500").kind).not.toBe("loan");
    // Sara doesn't owe you; you owe her.
    expect(read("sara paid back 400").kind).not.toBe("loan");
    expect(read("paid back abel 500").kind).not.toBe("loan");
  });

  it("keeps date words and fillers out of names", () => {
    expect(read("lent 1000 to abel tomorrow").kind).not.toBe("loan");
    expect(read("lent 500 the shop").kind).not.toBe("loan");
    expect(read("borrowed 500 from job a").kind).not.toBe("loan");
  });

  it("leaves ordinary spending and pay alone", () => {
    expect(read("paid rent 6000").kind).toBe("expense");
    expect(read("got 18k job a").kind).toBe("income");
    expect(read("lunch 120").kind).toBe("expense");
  });

  it("writes the event and the money, and echoes it", () => {
    const parsed = read("lent 1000 abel @cbe");
    expect(echo(parsed, options.nowMs)).toBe("Lent to Abel · 1,000 ETB · CBE");
    let k = 0;
    const ops = toOps(parsed, { nowMs: options.nowMs, newId: () => `o${++k}` });
    expect(ops.map((op) => op.table)).toEqual(["money_loans", "money_txns"]);
    expect(ops[1]).toMatchObject({
      values: { account: "cbe", amount_minor: -100_000, transfer_id: "loan:o1" },
    });
  });

  it("keeps a typed name as a name everywhere (reg0-3, F108)", () => {
    const ops = toOps(read("lent 2000 to kebede"), { nowMs: options.nowMs, newId: () => "k" });
    expect(ops[0]).toMatchObject({ table: "money_loans", values: { person: "Kebede" } });
    // Rows saved lower case before still read as a name.
    expect(balances([event({ person: "sara", kind: "borrowed" })])[0]?.person).toBe("Sara");
    const usd = { ...options, rates: { USD: { rate: "130", set_on: "2026-11-14" } } };
    const dollars = parseCapture("borrowed $50 from sara @wise", usd);
    expect(echo(dollars, options.nowMs)).toBe("Borrowed $50 from Sara · Wise");
  });
});

describe("paying back in the loan's currency, up to what is owed (F24, F27)", () => {
  const db = openTestDb();
  const options: ParseOptions = {
    nowMs: Date.parse("2026-11-24T09:30:00+03:00"),
    accounts: db.prepare(ACCOUNTS_SQL).all() as unknown as AccountRow[],
    loanPeople: loanPeople(
      balances([
        event({ person: "Kebede", amount_minor: 3_000, account: "wise", currency: "USD" }),
        event({ person: "Abel", amount_minor: 100_000 }),
        event({ person: "Selam", kind: "borrowed", amount_minor: 80_000 }),
        event({ person: "Hana", amount_minor: 50_000 }),
        event({ person: "Hana", amount_minor: 2_000, account: "wise", currency: "USD" }),
      ]),
    ),
  };
  const read = (text: string) => parseCapture(text, options);

  it("lands a repayment in the only currency the loan is in", () => {
    expect(read("kebede paid back 10")).toMatchObject({
      kind: "loan",
      loanKind: "paid_me",
      amount: 1_000,
      account: "wise",
      currency: "USD",
    });
    expect(read("abel paid back 400")).toMatchObject({ account: "cash", amount: 40_000 });
  });

  it("asks which currency when loans are open in two", () => {
    expect(read("hana paid back 10")).toMatchObject({
      kind: "inbox",
      why: expect.stringMatching(/ETB and USD/) as unknown,
    });
    expect(read("hana paid back $10")).toMatchObject({
      kind: "loan",
      account: "wise",
      currency: "USD",
    });
    expect(read("hana paid back 100 @cash")).toMatchObject({ kind: "loan", account: "cash" });
  });

  it("won't pay back in a currency with no loan open", () => {
    expect(read("abel paid back $10")).toMatchObject({
      kind: "inbox",
      why: expect.stringMatching(/USD/) as unknown,
    });
  });

  it("won't take more than is owed", () => {
    expect(read("abel paid back 5000")).toMatchObject({
      kind: "inbox",
      why: expect.stringMatching(/Abel owes you 1,000 ETB/) as unknown,
    });
    expect(read("paid back selam 2000")).toMatchObject({
      kind: "inbox",
      why: expect.stringMatching(/You owe Selam 800 ETB/) as unknown,
    });
    expect(read("abel paid back 1000")).toMatchObject({ kind: "loan", amount: 100_000 });
  });
});

describe("a leading to/from is never part of the name (user report 2026-11-29)", () => {
  const db = openTestDb();
  const options: ParseOptions = {
    nowMs: Date.parse("2026-11-29T12:00:00+03:00"),
    accounts: db.prepare(ACCOUNTS_SQL).all() as unknown as AccountRow[],
  };
  const read = (text: string) => parseCapture(text, options);

  it("reads Abebe, not To Abebe, however it is typed", () => {
    expect(read("lent 500 to abebe")).toMatchObject({ loanKind: "lent", person: "abebe" });
    expect(read("lent to abebe 500")).toMatchObject({ loanKind: "lent", person: "abebe" });
    expect(read("loaned to Sara 500")).toMatchObject({ person: "Sara" });
    expect(read("borrowed from sara 500")).toMatchObject({ person: "sara" });
    expect(cleanPerson(" to  Abebe ")).toBe("Abebe");
    expect(cleanPerson("For Abel")).toBe("Abel");
    // A name that is only the word stays as typed; "Tomas" is no "to".
    expect(cleanPerson("To")).toBe("To");
    expect(cleanPerson("Tomas")).toBe("Tomas");
  });

  it("stores and lists the name alone, from the form too", () => {
    const ops = loanOps({
      person: "to abebe",
      kind: "lent",
      amount: 3_600_000,
      date: "2026-11-29",
      account: "cash",
      nowMs: 0,
      id: "l1",
      txnId: "t1",
    });
    expect(ops.map((op) => (op.op === "delete" ? null : op.values))).toMatchObject([
      { person: "Abebe" },
      { description: "Lent to Abebe" },
    ]);
    // Rows stored the old way show and group as one person.
    const people = balances([
      event({ person: "To Abebe", amount_minor: 3_600_000 }),
      event({ person: "Abebe", kind: "paid_me", amount_minor: 600_000 }),
    ]);
    expect(people).toMatchObject([{ person: "Abebe", owedToMe: 3_000_000 }]);
    expect(named("to sara")).toBe("Sara");
    expect(personKey("To Sara")).toBe(personKey("sara"));
  });

  it("repairs names stored with the word (0039_loan_person)", () => {
    const old = openTestDb({ migrate: false });
    const list = migrations();
    for (const migration of list.filter((m) => m.name < "0039")) old.exec(migration.sql);
    for (const [id, person] of [
      ["a", "To Abebe"],
      ["b", "Abel"],
      ["c", "from Sara Tesfaye"],
    ] as const)
      old
        .prepare(
          `INSERT INTO money_loans (id, person, kind, amount_minor, local_date, created_at, updated_at)
           VALUES (?, ?, 'lent', 100, '2026-11-29', 0, 7)`,
        )
        .run(id, person);
    old
      .prepare(
        `INSERT INTO money_txns (id, occurred_at, local_date, amount_minor, description, origin, transfer_id, created_at, updated_at)
         VALUES ('t', 0, '2026-11-29', -100, 'Lent to To Abebe', 'loan', 'loan:a', 0, 7)`,
      )
      .run();
    for (const migration of list.filter((m) => m.name >= "0039")) old.exec(migration.sql);
    expect(old.prepare("SELECT id, person, updated_at FROM money_loans ORDER BY id").all()).toEqual(
      [
        { id: "a", person: "Abebe", updated_at: 7 },
        { id: "b", person: "Abel", updated_at: 7 },
        { id: "c", person: "Sara Tesfaye", updated_at: 7 },
      ],
    );
    expect(old.prepare("SELECT description FROM money_txns WHERE id = 't'").get()).toEqual({
      description: "Lent to Abebe",
    });
  });
});
