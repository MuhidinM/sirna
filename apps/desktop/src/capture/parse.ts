/**
 * The capture parser (plan §3.5): one typed line becomes a task, an expense,
 * an idea, a cheat-sheet line… Deterministic; the AI fallback comes in M4.
 * The live chip and the save use this same function.
 */
import { logicalDate } from "../kernel/dates";
import { formatAmount, formatNumber, parseAmount, type Santim } from "../kernel/money";
import {
  type ClockStyle,
  type DayWindow,
  hasTonightHour,
  localToEpoch,
  MONTH_NAMES,
  readWhen,
} from "./when";
import { parseRule, type Rule } from "../features/money/regulars";
import { onOrAfter } from "../features/tasks/repeat";
import { transferAmounts } from "../features/money/accounts";
import { type Rates, toEtb } from "../features/money/currency";
import { transferSaving } from "../features/savings/savings";
import { type ForwardKind, forwardTag, tagTask } from "../features/forward/tag";

export const PARSER_ID = "capture@1";

/** The cities prayer times know (Rust prayer.rs and the tray's Location menu). */
export type City = "addis" | "adama";

/** `i'm in adama`, `in addis ababa`, `now in adama` → the city; anything else → undefined. */
export function readCity(lower: string): City | undefined {
  const match = /^(?:i'?m |i am |now )?(?:now )?in (addis(?: ababa)?|adama)[.!]?$/.exec(
    lower.trim(),
  );
  if (!match) return undefined;
  return match[1]?.startsWith("addis") ? "addis" : "adama";
}

export type Parsed =
  | {
      kind: "task";
      title: string;
      /** `~3h`: how long it takes, so the day plan can give it more than one block. */
      estimateMin?: number;
      /** `estimateMin` is the AI's size, not typed (smart capture): your past wins over it. */
      estimateBy?: "ai";
      dueDate?: string;
      dueAt?: number;
      /** `tomorrow morning`, `tonight`: a part of the day instead of a time. */
      plannedWindow?: DayWindow;
      area?: string;
      /** The area is one of yours (not just any `#tag`): the task goes on its list. */
      areaKnown?: boolean;
      waitingOn?: string;
      /** `tonight` said after midnight: the echo says Tonight, not Tomorrow (F86). */
      tonight?: boolean;
      /** `every fri`: a new copy comes once this one is done (T-068). */
      repeat?: Rule;
      /** `apply to Kifiya`: Forward work (T-097); apply, reach and follow are shots. */
      forwardKind?: ForwardKind;
      /** The company or contact a shot is for, lowercase. */
      lead?: string;
      /**
       * `kifiya interview tue 10am` (T-104): the company, as shown. The task
       * becomes "Interview: Kifiya" with three prep tasks (features/career).
       */
      interview?: string;
    }
  | MoneyItem
  /**
   * Several money records on one line, split by commas or " and ":
   * `+25000 salary, saved 500 laptop, lent Abel 1500, moved 2000 cbo to cash`.
   */
  | { kind: "money"; items: MoneyPiece[] }
  /** A question, not a record (T-074): `afford 4500 shoes`. Nothing is written. */
  | {
      kind: "afford";
      amount: Santim;
      what?: string;
      /** `afford $200`: the amount is in this currency; answered in birr at the rate. */
      currency?: string;
    }
  | LoanItem
  | TransferItem
  | {
      kind: "note" | "feedback" | "inbox";
      body: string;
      area?: string;
      /**
       * Why a money line was kept as a loose end instead of saved as money
       * (`No USD account yet: …`): the echo says it.
       */
      why?: string;
    }
  | {
      kind: "idea";
      body: string;
      area?: string;
      /** The name without the estimate and date words, when they were there. */
      title?: string;
      /** `by 20 dec` */
      deadline?: string;
      /** `~18h`, `18 hours` */
      estimateMin?: number;
    }
  | { kind: "cheat"; body: string; area?: string }
  | { kind: "search"; query: string }
  | { kind: "away"; until?: string }
  /** `back`, `i'm back`: away ends now (F41). */
  | { kind: "back" }
  /** `I'm in Adama`, `in addis` (T-092): where prayer times are worked out for. */
  | { kind: "city"; city: City }
  | SavingItem
  | { kind: "focus" }
  /**
   * A day's mode (T-094): `off tue`, `off tue errands`, `light fri`; `call off
   * today`, `off today` and `sick` call off today (callOff: Rust ends the run
   * and writes the mark). note: words after the day (`errands`), only echoed.
   */
  | {
      kind: "day";
      date: string;
      mode: "off" | "light" | "normal";
      reason?: "user" | "sick";
      callOff?: boolean;
      note?: string;
    }
  /** `gym done`, `skipped gym` (plan §3.5): one of today's blocks, ticked or skipped. */
  | { kind: "block"; blockId: string; title: string; status: "done" | "skipped" };

/** Money lent or owed (T-061): `lent 1000 abel`, `abel paid back 400`. */
export interface LoanItem {
  kind: "loan";
  loanKind: "lent" | "borrowed" | "paid_me" | "i_paid";
  person: string;
  amount: Santim;
  date: string;
  account?: string;
  accountName?: string;
  /** ISO code when not birr: `lent abel $50`, or the account's currency. */
  currency?: string;
}

/** Between your own accounts: `moved 2000 cbe to telebirr`. */
export interface TransferItem {
  kind: "transfer";
  amount: Santim;
  from: string;
  to: string;
  fromName: string;
  toName: string;
  date: string;
  /** The from-account's currency when not birr; `amount` is in it. */
  currency?: string;
  /** Between two currencies: what arrives, in `toCurrency`, at the saved rate. */
  received?: Santim;
  toCurrency?: string;
  /** "at 132.50", for the echo, when the halves differ in currency. */
  at?: string;
  /** Into (or out of) a savings account: the goal's share, signed ETB minor units. */
  saving?: { account: string; minor: Santim };
}

/** An account a saving moves between: its id, name and currency when not birr. */
export interface AccountRef {
  id: string;
  name: string;
  currency?: string;
}

export interface SavingItem {
  kind: "saving";
  /** Minor units of `currency` (birr when not given), positive: saved; negative: taken out. */
  amount: Santim;
  /** Words naming the goal (`laptop`), matched in the capture box. */
  goal?: string;
  /** `@telebirr` on the line: where the money comes from (or goes back to). */
  account?: string;
  /** ISO code when not birr (`saved $50 laptop`). */
  currency?: string;
  /** The goal's value in ETB minor units, signed, when `currency` isn't birr. */
  worth?: Santim;
  /**
   * Like Put aside (time-first §4): the money moves from `spend` into
   * `savings` (the reverse when taken out). Both are in `currency`.
   */
  spend?: AccountRef;
  savings?: AccountRef;
  /** Why it is only marked as saved, with no transfer ("no USD savings account"). */
  unbacked?: string;
}

/** One record of a several-item money line. */
export type MoneyPiece = MoneyItem | LoanItem | TransferItem | SavingItem;

export interface MoneyItem {
  kind: "expense" | "income";
  description: string;
  amount: Santim;
  categoryId: string;
  /** The category's name, when the capture box knows your categories. */
  categoryName?: string;
  date: string;
  area?: string;
  /** Income from a job you named (`got 18k job a`): the job's area. */
  jobId?: string;
  jobName?: string;
  /** The account (`@telebirr`); spending defaults to cash, income to the pay account. */
  account?: string;
  accountName?: string;
  /** ISO code when not birr (`$200`, `50 eur`, or the account's currency): minor units of it. */
  currency?: string;
  /**
   * The amount was typed with no currency and read in the account's
   * (`groceries 1200 @wise` is $1,200): the chip checks it against the balance.
   */
  bare?: boolean;
}

export interface ParseOptions {
  nowMs: number;
  clockStyle?: ClockStyle;
  /** Goal names (lowercase), so `saved 500 laptop` is read as saving only when a goal fits. */
  goals?: string[];
  /** Your categories, so `#fuel` on a money line picks one (T-056). */
  categories?: { id: string; name: string; kind: "expense" | "income" }[];
  /** Description (lowercase) → the category you corrected it to in the ledger. */
  learned?: Record<string, string>;
  /** Your jobs (work areas), so income names where it came from. */
  jobs?: { id: string; name: string }[];
  /** Your accounts, so `@telebirr` and transfers know them (T-058); `currency` defaults to ETB. */
  accounts?: {
    id: string;
    name: string;
    kind: string;
    pays_in: number;
    currency?: string;
    is_savings?: number;
  }[];
  /**
   * Your areas and jobs, so `for job a` and `#joba` name one (time-first §1
   * rule 3). An `alias` entry is a phrase you taught the capture box ("the
   * client" → Job B, T-091): it also names the area anywhere in a task.
   */
  areas?: { id: string; name: string; alias?: boolean }[];
  /** People with an open loan, so "abel paid back 400" is read only when Abel owes you. */
  loanPeople?: {
    name: string;
    owedToMe: number;
    iOwe: number;
    /** Open per currency: a repayment lands in its loan's currency, up to what is owed. */
    open?: { currency: string; owedToMe: number; iOwe: number }[];
  }[];
  /** Saved rates (`money.rates`), for transfers and savings across currencies. */
  rates?: Rates;
  /**
   * Set by the parser itself when the line carries a currency (`$15`, `15 usd`):
   * the amount is plainly money, so `$15 netflix` needs no spending word.
   */
  moneyMarked?: boolean;
  /** Today's blocks (not rest), so `gym done` and `skipped gym` record one. */
  blocks?: { id: string; title: string }[];
}

type AccountOption = NonNullable<ParseOptions["accounts"]>[number];

/** An account by its short id or name (`cbe`, `E-birr`, `ebirr`). */
function findAccount(word: string, accounts: AccountOption[]): AccountOption | undefined {
  const key = squash(word);
  if (!key) return undefined;
  return (
    accounts.find((account) => account.id === key) ??
    accounts.find((account) => squash(account.name) === key)
  );
}

/** Pulls a known `@account` out of a line. */
function readAccount(text: string, accounts: AccountOption[]) {
  const match = /(?:^|\s)@([\p{L}\p{N}_-]+)/u.exec(text);
  const account = match?.[1] ? findAccount(match[1], accounts) : undefined;
  if (!match || !account) return { rest: text };
  const rest = (text.slice(0, match.index) + text.slice(match.index + match[0].length))
    .replace(/\s+/g, " ")
    .trim();
  return { rest, account };
}

/**
 * A known account as the line's last word, without `@` (`paid rent 8000 cash`,
 * `lunch 300 telebirr`): the word comes out of the line. Only the last word,
 * and only after something else, so `cash 500` stays as typed.
 */
function trailingAccount(text: string, accounts: AccountOption[]) {
  const match = /\s([\p{L}][\p{L}\p{N}_-]*)$/u.exec(text.trim());
  const account = match?.[1] ? findAccount(match[1], accounts) : undefined;
  if (!match || !account) return undefined;
  const rest = text.trim().slice(0, match.index).trim();
  return rest ? { rest, account } : undefined;
}

/** `afford 4500 shoes`, `can i afford 2k?` */
const AFFORD =
  /^(?:can i )?afford\s+((?:etb\s*)?\d[\d.,]*k?(?:\s?(?:etb|birr|br))?)(?:\s+(?:a |an |the )?(.+?))?\s*\??$/i;

/** An account in a transfer: up to three words (`cbo savings`), checked against your accounts. */
const TRANSFER_ACCOUNT = String.raw`@?([\p{L}\p{N}_-]+(?:\s+[\p{L}\p{N}_-]+){0,2}?)`;
const TRANSFER = new RegExp(
  String.raw`^(?:moved|move|transferred|transfer)\s+((?:etb\s*)?[\d.,]+k?(?:\s?(?:etb|birr|br))?)\s+(?:from\s+)?${TRANSFER_ACCOUNT}\s+(?:to|into)\s+${TRANSFER_ACCOUNT}$`,
  "iu",
);

const LOAN_AMOUNT = String.raw`((?:etb\s*)?\d[\d.,]*k?(?:\s?(?:etb|birr|br))?)`;
const LOAN_PERSON = String.raw`([\p{L}][\p{L}'-]*(?:\s[\p{L}][\p{L}'-]*)?)`;
/** "i paid back tigist 150" reads as "paid back tigist 150" (#174). */
const I_SAID = String.raw`(?:i\s+)?`;
const LOAN_FORMS: [
  RegExp,
  "lent" | "borrowed" | "paid_me" | "i_paid",
  "amount-first" | "person-first",
][] = [
  [
    new RegExp(
      String.raw`^(?:lent|loaned|gave a loan of)\s+${LOAN_AMOUNT}\s+(?:to\s+)?${LOAN_PERSON}$`,
      "iu",
    ),
    "lent",
    "amount-first",
  ],
  [
    new RegExp(String.raw`^(?:lent|loaned)\s+${LOAN_PERSON}\s+${LOAN_AMOUNT}$`, "iu"),
    "lent",
    "person-first",
  ],
  [
    new RegExp(String.raw`^borrowed\s+${LOAN_AMOUNT}\s+(?:from\s+)?${LOAN_PERSON}$`, "iu"),
    "borrowed",
    "amount-first",
  ],
  [
    new RegExp(String.raw`^borrowed\s+(?:from\s+)?${LOAN_PERSON}\s+${LOAN_AMOUNT}$`, "iu"),
    "borrowed",
    "person-first",
  ],
  [
    new RegExp(
      String.raw`^${LOAN_PERSON}\s+(?:paid (?:me )?back|paid me|returned|gave back)\s+${LOAN_AMOUNT}$`,
      "iu",
    ),
    "paid_me",
    "person-first",
  ],
  [
    new RegExp(String.raw`^got\s+${LOAN_AMOUNT}\s+back\s+from\s+${LOAN_PERSON}$`, "iu"),
    "paid_me",
    "amount-first",
  ],
  [
    new RegExp(
      String.raw`^${I_SAID}(?:paid back|repaid|returned)\s+${LOAN_PERSON}\s+${LOAN_AMOUNT}$`,
      "iu",
    ),
    "i_paid",
    "person-first",
  ],
  [
    new RegExp(String.raw`^${I_SAID}paid\s+${LOAN_PERSON}\s+back\s+${LOAN_AMOUNT}$`, "iu"),
    "i_paid",
    "person-first",
  ],
  [
    new RegExp(
      String.raw`^${I_SAID}(?:paid back|repaid)\s+${LOAN_AMOUNT}\s+to\s+${LOAN_PERSON}$`,
      "iu",
    ),
    "i_paid",
    "amount-first",
  ],
];

/** `lent 1000 abel`, `borrowed 500 from sara`, `abel paid back 400`, `paid back sara 500`. */
/** Words that are never a person: days, fillers, things. */
const NOT_A_PERSON =
  /^(?:today|tonight|tomorrow|yesterday|now|later|next|this|last|week|month|morning|evening|mon|monday|tue|tuesday|wed|wednesday|thu|thursday|fri|friday|sat|saturday|sun|sunday|the|a|an|my|your|his|her|their|it|him|them|me|you|loan|money|back|cash|some|all|shoes|book|books|item|items|order|card|credit|bill|bills|rent|debt|mortgage|fee|fees|tax|taxes)$/i;

function isPerson(name: string, options: ParseOptions): boolean {
  const words = name.trim().split(/\s+/);
  if (words.some((word) => NOT_A_PERSON.test(word))) return false;
  const key = squash(name);
  const named = (list: { name: string }[] | undefined) =>
    (list ?? []).some((item) => squash(item.name) === key);
  // A job, account or category is not someone you lend to.
  if (named(options.jobs) || named(options.accounts) || named(options.categories)) return false;
  return true;
}

type LoanPerson = NonNullable<ParseOptions["loanPeople"]>[number];

/** The currencies a person's loan is open in, the way being paid back. */
function openCodes(person: LoanPerson, kind: "paid_me" | "i_paid"): string[] {
  return (person.open ?? [])
    .filter((line) => (kind === "paid_me" ? line.owedToMe : line.iOwe) > 0)
    .map((line) => line.currency)
    .sort();
}

/**
 * A repayment that doesn't fit an open loan (F24, F27): in a currency with
 * nothing open that way, or more than is owed. Balances would otherwise
 * flip it silently into a new debt the other way.
 */
const capitalise = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

function repaymentProblem(parsed: LoanItem, code: string, options: ParseOptions): string | null {
  if (parsed.loanKind !== "paid_me" && parsed.loanKind !== "i_paid") return null;
  const person = (options.loanPeople ?? []).find((p) => squash(p.name) === squash(parsed.person));
  if (!person?.open) return null;
  const line = person.open.find((open) => open.currency === code);
  const owed = line ? (parsed.loanKind === "paid_me" ? line.owedToMe : line.iOwe) : 0;
  const name = capitalise(person.name);
  if (owed <= 0) return `No ${code} loan open with ${name}`;
  if (parsed.amount <= owed) return null;
  const said =
    parsed.loanKind === "paid_me"
      ? `${name} owes you ${formatAmount(owed, code)}`
      : `You owe ${name} ${formatAmount(owed, code)}`;
  return `${said}, not ${formatAmount(parsed.amount, code)}: write the ${formatAmount(owed, code)} paid back, and the rest as a new loan`;
}

/** `abel owes me 1000`, `i owe kebede 200`, `i owe 200 to kebede`: a debt said, not a payment. */
const OWES_FORMS: [RegExp, "lent" | "borrowed", "amount-first" | "person-first"][] = [
  [
    new RegExp(String.raw`^${LOAN_PERSON}\s+owes\s+me\s+${LOAN_AMOUNT}$`, "iu"),
    "lent",
    "person-first",
  ],
  [
    new RegExp(String.raw`^i\s+owe\s+${LOAN_AMOUNT}\s+to\s+${LOAN_PERSON}$`, "iu"),
    "borrowed",
    "amount-first",
  ],
  [
    new RegExp(String.raw`^i\s+owe\s+${LOAN_PERSON}\s+${LOAN_AMOUNT}$`, "iu"),
    "borrowed",
    "person-first",
  ],
];

/**
 * "abel owes me 1000" is a loan, never spending (reg2-3). It says nothing
 * about money moving today, so it is kept for tonight with the line that
 * records it as a loan.
 */
function readOwes(text: string, options: ParseOptions): Stuck | undefined {
  for (const [pattern, kind, order] of OWES_FORMS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const [amountText, person] =
      order === "amount-first" ? [match[1], match[2]] : [match[2], match[1]];
    const amount = parseAmount(amountText ?? "");
    if (amount === null || amount <= 0 || !person || !isPerson(person, options)) continue;
    const name = person.trim().toLowerCase();
    const said = formatNumber(amount);
    const line = kind === "lent" ? `lent ${name} ${said}` : `borrowed ${said} from ${name}`;
    return looseEnd(text, `Kept for tonight · for a loan, write “${line}”`);
  }
  return undefined;
}

function readLoan(text: string, options: ParseOptions): Parsed | undefined {
  const owes = readOwes(text, options);
  if (owes) return owes;
  const accounts = options.accounts ?? [];
  const named = readAccount(text, accounts);
  // `lent abel 500 telebirr`: a bare account word at the end names the account.
  const bare = named.account ? undefined : trailingAccount(named.rest, accounts);
  return (
    (bare && loanIn(bare.rest, bare.account, options, text)) ??
    loanIn(named.rest, named.account, options, text)
  );
}

function loanIn(
  rest: string,
  account: AccountOption | undefined,
  options: ParseOptions,
  text: string,
): Parsed | undefined {
  for (const [pattern, loanKind, order] of LOAN_FORMS) {
    const match = pattern.exec(rest);
    if (!match) continue;
    const [amountText, person] =
      order === "amount-first" ? [match[1], match[2]] : [match[2], match[1]];
    const amount = parseAmount(amountText ?? "");
    if (amount === null || amount <= 0 || !person || !isPerson(person, options)) continue;
    // Being paid back, or paying back, needs a loan that is open that way:
    // "job a paid me 18k" is pay, "returned shoes 500" is a refund.
    let home: AccountOption | undefined;
    if (loanKind === "paid_me" || loanKind === "i_paid") {
      const open = (options.loanPeople ?? []).find((p) => squash(p.name) === squash(person));
      const owed = open ? (loanKind === "paid_me" ? open.owedToMe : open.iOwe) : 0;
      // Someone who owes you nothing paying you back is still money in, never spending.
      if (owed <= 0 && loanKind === "paid_me")
        return repaidIncome(rest.replace(amountText ?? "", " "), amount, account, options);
      // "paid back dawit 300" with nothing borrowed from Dawit is no spending
      // either (F5): kept for tonight. "returned shoes 500" stays a refund.
      if (owed <= 0 && !/^(?:i\s+)?returned\s/i.test(rest))
        return looseEnd(text, `You owe ${capitalise(person.trim())} nothing · will ask tonight`);
      if (!open || owed <= 0) continue;
      // With no @account (or currency) typed, pay back in the loan's own
      // currency (F27): "kebede paid back 10" on a $30 loan is $10 into Wise.
      const codes = openCodes(open, loanKind);
      if (!account && codes.length > 1)
        return looseEnd(
          text,
          `${capitalise(open.name)} has loans open in ${codes.join(" and ")}: add the currency or an @account`,
        );
      const code = codes[0];
      if (!account && code && code !== "ETB") home = homeIn(options.accounts ?? [], code);
    }
    const fallback = (options.accounts ?? []).find((a) => a.kind === "cash");
    const chosen = account ?? home ?? fallback;
    return {
      kind: "loan",
      loanKind,
      person: person.trim(),
      amount,
      date: logicalDate(options.nowMs),
      ...(chosen ? { account: chosen.id, accountName: chosen.name } : {}),
    };
  }
  return undefined;
}

/** "sara paid back 200" with no loan open: income into the pay account (or `@account`). */
function repaidIncome(
  /** The line without its amount, as typed: "client paid me", "sara gave back". */
  said: string,
  amount: Santim,
  account: AccountOption | undefined,
  options: ParseOptions,
): MoneyItem {
  const item = finishMoney(
    {
      kind: "income",
      description: said.replace(/\s+/g, " ").trim(),
      amount,
      categoryId: guessCategory("", true),
      date: logicalDate(options.nowMs),
    },
    options,
  );
  const into = account ?? (options.accounts ?? []).find((a) => a.pays_in === 1);
  return into ? { ...item, account: into.id, accountName: into.name } : item;
}

/** `moved 2000 cbe to telebirr`: only when both are your accounts. */
function readTransfer(text: string, options: ParseOptions): Parsed | undefined {
  const match = TRANSFER.exec(text);
  if (!match) return undefined;
  const accounts = options.accounts ?? [];
  const amount = parseAmount(match[1] ?? "");
  const from = findAccount(match[2] ?? "", accounts);
  const to = findAccount(match[3] ?? "", accounts);
  if (amount === null || amount <= 0 || !from || !to || from.id === to.id) return undefined;
  return {
    kind: "transfer",
    amount,
    from: from.id,
    to: to.id,
    fromName: from.name,
    toName: to.name,
    date: logicalDate(options.nowMs),
  };
}

/** Verbs that make an undated line a task rather than a loose note. */
const TASK_VERBS = new Set([
  "call",
  "email",
  "mail",
  "text",
  "message",
  "buy",
  "send",
  "book",
  "fix",
  "pay",
  "finish",
  "write",
  "read",
  "review",
  "submit",
  "apply",
  "update",
  "prepare",
  "check",
  "clean",
  "cancel",
  "renew",
  "order",
  "pick",
  "collect",
  "meet",
  "visit",
  "learn",
  "practice",
  "practise",
  "study",
  "ask",
  "reply",
  "follow",
  "start",
  "plan",
  "go",
  "get",
  "make",
  "print",
  "sign",
  "register",
  "return",
  "schedule",
  "deploy",
  "push",
  "test",
  "build",
  "design",
  "refactor",
  "install",
  "upload",
]);

/** A task verb opens the line, and it isn't "pay": "pay abel tonight 8" stays money. */
function startsWithTaskVerb(text: string): boolean {
  const first = text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return first !== "pay" && TASK_VERBS.has(first);
}

const SPENT_WORDS = /^(?:paid|spent|bought|spend)\s+/i;
const PAY_WORD = /^pay\s+/i;

/** Keyword → category id (seeded in 0005_money.sql). */
const CATEGORY_WORDS: [RegExp, string][] = [
  [
    /\b(lunch|dinner|breakfast|coffee|buna|tea|shai|food|injera|bread|dabo|snack|juice|restaurant|cafe|groceries|grocery|market|meat|fruit|water bottle|pizza|burger)\b/i,
    "cat_food",
  ],
  [
    /\b(taxi|ride|bus|minibus|bajaj|fuel|benzine|petrol|transport|uber|feres|ride|parking|train)\b/i,
    "cat_transport",
  ],
  [/\b(rent|house|apartment)\b/i, "cat_housing"],
  [/\b(electric|electricity|eeu|power|water bill|utility|utilities)\b/i, "cat_utilities"],
  [/\b(airtime|data|internet|wifi|ethio ?telecom|safaricom|phone|mobile|card)\b/i, "cat_phone"],
  [/\b(medicine|pharmacy|doctor|clinic|hospital|gym|health)\b/i, "cat_health"],
  [/\b(clothes|shoes|shirt|shopping|amazon|laptop|charger|cable)\b/i, "cat_shopping"],
  [/\b(gift|family|mom|mum|dad|wedding|sadaqa|zakat|charity)\b/i, "cat_family"],
  [/\b(course|book|books|udemy|learning|class|tuition)\b/i, "cat_learning"],
];

const INCOME_WORDS: [RegExp, string][] = [[/\b(salary|payroll|wage|wages)\b/i, "cat_salary"]];
/**
 * Words that say money came in, though not as pay: `income 5000`, `refund 300
 * shoes`, `client paid $200`. Not a bare "paid": "rent paid 5000" is spending,
 * and not a bare "refunded": "refunded abel 300" is paying someone back.
 */
const MONEY_IN =
  /\b(income|refund|got refunded|reimburs\w*|cashback|paid me|(?:client|customer)s? paid)\b/i;
const isMoneyIn = (label: string) =>
  INCOME_WORDS.some(([pattern]) => pattern.test(label)) || MONEY_IN.test(label);

function guessCategory(text: string, income: boolean): string {
  const table = income ? INCOME_WORDS : CATEGORY_WORDS;
  for (const [pattern, id] of table) if (pattern.test(text)) return id;
  return income ? "cat_income" : "cat_other";
}

/** Pulls `#area` tags out of the text. */
function readTag(text: string): { rest: string; area?: string } {
  // A tag starts with a letter, so "issue #42" keeps its number.
  const match = /(?:^|\s)#(\p{L}[\p{L}\p{N}_-]*)/u.exec(text);
  if (!match?.[1]) return { rest: text };
  const rest = (text.slice(0, match.index) + text.slice(match.index + match[0].length))
    .replace(/\s+/g, " ")
    .trim();
  return { rest, area: match[1].toLowerCase() };
}

/** An amount token: `350`, `1,200`, `12k`, `1.5k`, `350br`, `ETB 350`. */
const AMOUNT =
  /(?:^|\s)(?:(?:etb|br|birr)\s*)?(\d[\d,]*(?:\.\d{1,2})?k?(?:\s*(?:etb|br|birr))?)(?=\s|$)/i;

/** More than this (10 million birr) on one capture line is a slip, not money: it stays a loose end. */
const MAX_CAPTURE_MINOR = 1_000_000_000;

/** Splits "label amount" or "amount label" when the line is only that. */
function readMoney(
  text: string,
  amountFirstOk = false,
  /** A currency was typed: "$15 netflix" is money with the amount first. */
  markedOk = false,
): { label: string; amount: Santim; amountFirst: boolean } | undefined {
  // "2 coffees 90": a count before the words is part of the label, not the amount.
  const count = /^(\d{1,2}) ([a-z].*)$/i.exec(text);
  if (count?.[2]) {
    const counted = readMoney(count[2]);
    if (counted && !counted.amountFirst)
      return { ...counted, label: `${count[1]} ${counted.label}` };
  }
  const match = AMOUNT.exec(text);
  if (!match?.[1]) return undefined;
  // Phone numbers and codes are not money: a leading zero, or an Ethiopian
  // mobile number with or without 251 (911234567, 251911234567).
  if (/^0\d/.test(match[1]) || /^(?:251)?[79]\d{8}$/.test(match[1])) return undefined;
  const amount = parseAmount(match[1]);
  if (amount === null || amount === 0 || amount > MAX_CAPTURE_MINOR) return undefined;
  const before = text.slice(0, match.index).trim();
  const after = text.slice(match.index + match[0].length).trim();
  // "buy bread 15 min" is how long, not 15 birr.
  if (/^(?:m|mins?|minutes?|h|hrs?|hours?)\b/i.test(after)) return undefined;
  const label = `${before} ${after}`
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:on|for)\s+/i, "");
  if (!label || /\d/.test(label)) return undefined;
  // Only plain "label amount" is money by default. Amount first ("120 lunch"),
  // amount mid-line ("get 3 eggs today") or a task verb first ("read chapter 5",
  // "renew passport 2027") need a word we know costs money.
  const firstWord = before.split(" ")[0]?.toLowerCase() ?? "";
  const plain = before !== "" && after === "" && !TASK_VERBS.has(firstWord);
  const markedFirst = markedOk && before === "";
  if (!plain && !amountFirstOk && !markedFirst && !isKnownSpend(label)) return undefined;
  return { label, amount, amountFirst: before === "" };
}

function isKnownSpend(label: string): boolean {
  return (
    CATEGORY_WORDS.some(([pattern]) => pattern.test(label)) ||
    INCOME_WORDS.some(([pattern]) => pattern.test(label))
  );
}

function withArea<T extends object>(value: T, area: string | undefined): T & { area?: string } {
  return area ? { ...value, area } : value;
}

/** `~18h`, `about 18 hours`, `~30 min` anywhere; a bare `18h` only at the end or before `by`. */
const MARKED_ESTIMATE =
  /(?:~|\babout\s+|\baround\s+)(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|m|mins?|minutes?)\b/i;
const BARE_ESTIMATE = /\s(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)(?=\s*$|\s+by\b)/i;
/** A task's `15 min` / `15m` at the end; "in 15 min" is when, and "for 15 min" readWhen's. */
const BARE_MINUTES = /(?<!\b(?:in|for))\s(\d{1,3})\s*(m|mins?|minutes?)\s*$/i;

/** An estimate match in minutes: its unit is hours unless it starts with "m". */
const estimateMinutes = (match: RegExpExecArray) =>
  Math.round(Number(match[1]) * (match[2]?.toLowerCase().startsWith("m") ? 1 : 60));

/**
 * An idea (plan §3.8): `idea: CLI budget tool ~18h by 20 dec` reads an
 * estimate and a deadline; the name is what is left.
 */
export function readIdea(
  body: string,
  nowMs: number,
  clockStyle: ClockStyle = "western",
): Extract<Parsed, { kind: "idea" }> {
  const idea: Extract<Parsed, { kind: "idea" }> = { kind: "idea", body };
  let rest = body;
  const estimate = MARKED_ESTIMATE.exec(rest) ?? BARE_ESTIMATE.exec(` ${rest}`);
  if (estimate) {
    const minutes = estimateMinutes(estimate);
    if (minutes > 0) {
      idea.estimateMin = minutes;
      rest = ` ${rest}`.replace(estimate[0], " ").trim();
    }
  }
  const when = readWhen(rest, nowMs, clockStyle);
  if (when.date) {
    idea.deadline = when.date;
    rest = when.rest;
  }
  const title = rest
    .replace(/\s+/g, " ")
    .replace(/\s*\bby\s*$/i, "")
    .trim();
  if (title && title !== body) idea.title = title;
  return idea;
}

const SAVING =
  /^(saved|put aside|set aside|took out|took|withdrew)\s+((?:etb\s*)?[\d.,]+k?(?:\s?(?:etb|birr|br))?)(?:\s+(.*))?$/i;

function readSaving(text: string, goals: string[]): Parsed | undefined {
  const match = SAVING.exec(text);
  if (!match) return undefined;
  const amount = parseAmount(match[2] ?? "");
  if (amount === null || amount <= 0) return undefined;
  const out = /^(took out|took|withdrew)$/i.test(match[1] ?? "");
  const rest = (match[3] ?? "").trim();
  const words = rest.replace(/^(?:from|for|to|into|on)\s+/i, "").trim();
  const names = (goal: string) =>
    goals.some((name) => name.includes(goal.toLowerCase()) || goal.toLowerCase().includes(name));
  const marked = /[a-z]/i.test(match[2] ?? ""); // `etb`, `birr`, `br` or `k`
  if (out) {
    // Taking out names where from: `took 2000 from laptop`, or a goal: `took 2000 laptop`.
    if (!words || !(/^from\s+/i.test(rest) || names(words))) return undefined;
  } else if (rest && !names(words) && !marked) {
    return undefined;
  }
  return { kind: "saving", amount: out ? -amount : amount, ...(words ? { goal: words } : {}) };
}

const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** A `#tag` that names one of your categories: the whole name, or its first word. */
function categoryFromTag(
  tag: string,
  categories: NonNullable<ParseOptions["categories"]>,
): NonNullable<ParseOptions["categories"]>[number] | undefined {
  const key = squash(tag);
  if (!key) return undefined;
  return (
    categories.find((category) => squash(category.name) === key) ??
    categories.find((category) => squash(category.name.split(/\s+/)[0] ?? "") === key)
  );
}

/** A job named in the words (`job a`, `Job B`), longest name first. */
function jobIn(words: string, jobs: NonNullable<ParseOptions["jobs"]>) {
  const text = ` ${words.toLowerCase().replace(/\s+/g, " ")} `;
  return [...jobs]
    .sort((a, b) => b.name.length - a.name.length)
    .find((job) => job.name.trim() && text.includes(` ${job.name.trim().toLowerCase()} `));
}

/**
 * The category you corrected this description to: the whole description, or
 * else, for spending the keywords didn't place, a corrected description that
 * appears in it as whole words, longest first ("special kitfo" finds "kitfo").
 */
function learnedFor(item: MoneyItem, learned: Record<string, string>): string | undefined {
  const description = item.description.trim().toLowerCase().replace(/\s+/g, " ");
  const exact = learned[description];
  if (exact) return exact;
  if (item.kind !== "expense" || item.categoryId !== "cat_other") return undefined;
  const padded = ` ${description} `;
  const key = Object.keys(learned)
    .filter((word) => word.trim())
    .sort((a, b) => b.length - a.length)
    .find((word) => padded.includes(` ${word.trim().replace(/\s+/g, " ")} `));
  return key ? learned[key] : undefined;
}

/**
 * Settles a money line's category and job (T-056): a `#tag` naming a
 * category wins, then a category you corrected before, then the keyword
 * guess. Income names its job when the words do.
 */
function finishMoney(item: MoneyItem, options: ParseOptions): MoneyItem {
  const categories = options.categories ?? [];
  const result: MoneyItem = { ...item };
  const tagged = item.area ? categoryFromTag(item.area, categories) : undefined;
  if (tagged) {
    result.categoryId = tagged.id;
    delete result.area;
  } else {
    const learned = learnedFor(item, options.learned ?? {});
    if (learned && (categories.length === 0 || categories.some((c) => c.id === learned)))
      result.categoryId = learned;
  }
  if (item.kind === "income") {
    const job = jobIn(item.description, options.jobs ?? []);
    if (job) {
      result.jobId = job.id;
      result.jobName = job.name;
      if (!tagged && result.categoryId === "cat_income") result.categoryId = "cat_salary";
    }
  }
  const name = categories.find((category) => category.id === result.categoryId)?.name;
  if (name) result.categoryName = name;
  return result;
}

const isMoney = (parsed: Parsed): parsed is MoneyItem =>
  parsed.kind === "expense" || parsed.kind === "income";

const isPiece = (parsed: Parsed): parsed is MoneyPiece =>
  isMoney(parsed) ||
  parsed.kind === "loan" ||
  parsed.kind === "transfer" ||
  parsed.kind === "saving";

/**
 * Where a several-item line splits: a comma not inside a number (`rent 1,200`)
 * and not the one in a date (`dec 25, 2027`, #174).
 */
const COMMA_SPLIT = new RegExp(
  String.raw`\s*,(?!(?<=\b(?:${MONTH_NAMES})\s+\d{1,2}(?:st|nd|rd|th)?,)\s*\d{4}(?!\d))\s*(?=\D)`,
  "i",
);
const LOAN_VERB = /^\s*(lent|loaned|borrowed)\s/i;

/**
 * Splits one comma piece on " and " only when every half is a money piece:
 * "lunch 120 and taxi 40" splits, "salt and pepper 50" does not. A verbless
 * half after a loan takes the loan's verb: "lent abel 1500 and kebede 200",
 * unless it names a spending category ("and lunch 120").
 */
function splitOnAnd(piece: string, options: ParseOptions): string[] {
  const halves = piece.split(/\s+and\s+/i).filter((half) => half.trim());
  if (halves.length < 2) return [piece];
  const out: string[] = [];
  let verb: string | undefined;
  for (const half of halves) {
    let text = half;
    let item = parsePiece(text, options);
    // "lunch 120" names a spending category, so it stays an expense.
    const spending = item.kind === "expense" && item.categoryId !== "cat_other";
    if (verb && item.kind !== "loan" && !spending && !LOAN_VERB.test(text)) {
      const lent = parsePiece(`${verb} ${text.trim()}`, options);
      if (lent.kind === "loan") {
        text = `${verb} ${text.trim()}`;
        item = lent;
      }
    }
    if (!isPiece(item) && !isStuck(item)) return [piece];
    verb = item.kind === "loan" ? LOAN_VERB.exec(text)?.[1] : undefined;
    out.push(text);
  }
  return out;
}

/**
 * "lunch 120 and call mom": a money half, then a half that is a task
 * (reg2-4). Read whole, the task's words would sit in the entry's
 * description. "buy bread and milk 60" (the amount at the end) and "salt and
 * pepper 50" stay one entry.
 */
function foldsTask(raw: string, options: ParseOptions): boolean {
  return raw
    .split(COMMA_SPLIT)
    .map((piece) => piece.split(/\s+and\s+/i).filter((half) => half.trim()))
    .some((halves) =>
      halves.some((half, index) => {
        if (index === 0) return false;
        const before = parsePiece(halves.slice(0, index).join(" and "), options);
        return isPiece(before) && parsePiece(half, options).kind === "task";
      }),
    );
}

export function parseCapture(raw: string, options: ParseOptions): Parsed {
  const parsed = parsePiece(raw, options);
  const prefixed = /^\s*(?:\?|[a-z]+\s*:)/i.test(raw);
  if (parsed.kind !== "afford" && parsed.kind !== "transfer" && !prefixed) {
    // "lunch 120, call mom tomorrow" reads as one expense with the task's words
    // in it: when only part of a comma line is money, keep it for tonight.
    const parts = raw
      .split(COMMA_SPLIT)
      .filter((piece) => piece.trim())
      .flatMap((piece) => splitOnAnd(piece, options));
    if (parts.length >= 2) {
      // A piece kept for its own reason ("No EUR account yet") is money all the same.
      const money = parts.map((piece) => {
        const item = parsePiece(piece, options);
        return isPiece(item) || isStuck(item);
      });
      if (money.some(Boolean) && !money.every(Boolean))
        return looseEnd(raw, "Part of this line isn't money: put each thing on its own line");
    }
    if (isMoney(parsed) && foldsTask(raw, options))
      return looseEnd(raw, "Part of this line isn't money: put each thing on its own line");
  }
  if (isMoney(parsed) || parsed.kind === "afford" || parsed.kind === "transfer") return parsed;
  // `lunch 120, taxi 40`, `+25000 salary, saved 500 laptop and lent abel 1500`:
  // several records when every piece is money (time-first §2).
  const pieces = raw
    .split(COMMA_SPLIT)
    .filter((piece) => piece.trim())
    .flatMap((piece) => splitOnAnd(piece, options));
  if (pieces.length >= 2 && !prefixed) {
    // "lunch 120, taxi 40 @telebirr": an account on the last piece only is
    // for the whole line.
    const accounts = options.accounts ?? [];
    const own = pieces.map((piece) => readAccount(piece, accounts).account);
    const shared =
      own.length > 1 && own.slice(0, -1).every((a) => !a) ? own[own.length - 1] : undefined;
    const items = pieces.map((piece) =>
      parsePiece(
        shared && !readAccount(piece, accounts).account ? `${piece} @${shared.id}` : piece,
        options,
      ),
    );
    if (items.every(isPiece)) return { kind: "money", items };
    // One piece can't be saved as money (no account in its currency, …):
    // the whole line stays a loose end and the echo says why.
    const stuck = items.find(isStuck);
    if (stuck && items.every((item) => isPiece(item) || isStuck(item)))
      return looseEnd(raw, stuck.why);
  }
  return parsed;
}

type Stuck = { kind: "inbox"; body: string; why: string };
const isStuck = (parsed: Parsed): parsed is Stuck =>
  parsed.kind === "inbox" && typeof parsed.why === "string";

/** A line kept as a loose end, not money, with the reason for the echo. */
const looseEnd = (raw: string, why: string): Stuck => ({
  kind: "inbox",
  body: raw.trim().replace(/\s+/g, " "),
  why,
});

/** ISO codes by what people type: `$`, `usd`, `dollars`, `€`, `eur`, `£`, `gbp`. */
const CURRENCY_OF: Record<string, string> = {
  $: "USD",
  usd: "USD",
  dollar: "USD",
  dollars: "USD",
  "€": "EUR",
  eur: "EUR",
  euro: "EUR",
  euros: "EUR",
  "£": "GBP",
  gbp: "GBP",
};
const NUMBER = String.raw`\d[\d,]*(?:\.\d{1,2})?k?`;
const CURRENCY_AMOUNT = new RegExp(
  String.raw`(?<=^|[\s+])(?:([$€£])\s?(${NUMBER})|(usd|eur|gbp)\s?(${NUMBER})|(${NUMBER})\s?(usd|eur|gbp|dollars?|euros?))(?=$|[\s,.?!])`,
  "iu",
);

/** `$200`, `200 usd`, `usd 200`, `€50`, `50 eur`, `£20`, `20 gbp`: the number left bare, and its currency. */
export function readCurrency(text: string): { rest: string; currency?: string; word?: string } {
  const match = CURRENCY_AMOUNT.exec(text);
  if (!match) return { rest: text };
  const unit = (match[1] ?? match[3] ?? match[6] ?? "").toLowerCase();
  const number = match[2] ?? match[4] ?? match[5] ?? "";
  const currency = CURRENCY_OF[unit];
  if (!currency || !number) return { rest: text };
  const rest = text.slice(0, match.index) + number + text.slice(match.index + match[0].length);
  return { rest, currency, word: unit };
}

const currencyOf = (account: AccountOption | undefined) => account?.currency ?? "ETB";

/** The first spending (not savings) account kept in a currency. */
const homeIn = (accounts: AccountOption[], code: string) =>
  accounts.find((a) => currencyOf(a) === code && a.is_savings !== 1);

const refOf = (account: AccountOption): AccountRef => ({
  id: account.id,
  name: account.name,
  ...(currencyOf(account) !== "ETB" ? { currency: currencyOf(account) } : {}),
});

/** "CBO is in ETB; use @wise or drop the usd". */
function wrongAccount(
  account: AccountOption,
  code: string,
  word: string | undefined,
  accounts: AccountOption[],
): string {
  const other = homeIn(accounts, code);
  return `${account.name} is in ${currencyOf(account)}; ${other ? `use @${other.id} or ` : ""}drop the ${word ?? code.toLowerCase()}`;
}

const noAccountIn = (code: string) => `No ${code} account yet: add one in Money → Accounts`;
const setRate = (code: string) => `Set a ${code} rate in Money → Accounts first`;

/**
 * One record's worth of text. A currency (`$200`, `50 eur`) is read off
 * first; with no `@account`, the first spending account kept in that
 * currency is used. Without one, `@wise` gives its own currency. Birr is
 * left unmarked. An entry's currency is always its account's: a line that
 * can't keep to that is a loose end that says why (time-first §3).
 */
function parsePiece(raw: string, options: ParseOptions): Parsed {
  const accounts = options.accounts ?? [];
  const text = raw.trim().replace(/\s+/g, " ");
  const { rest, currency, word } = readCurrency(text);
  const named = readAccount(rest, accounts).account ?? trailingAccount(rest, accounts)?.account;
  // "$15 netflix": a currency says it is money, whatever the order.
  const marked = currency ? { ...options, moneyMarked: true } : options;
  let parsed = parsePlain(rest, marked);
  if (
    currency &&
    !named &&
    parsed.kind !== "transfer" &&
    parsed.kind !== "saving" &&
    parsed.kind !== "afford"
  ) {
    const home = homeIn(accounts, currency);
    if (home) parsed = parsePlain(`${rest} @${home.id}`, marked);
  }
  if (parsed.kind === "transfer") return settleTransfer(parsed, currency, word, text, options);
  if (parsed.kind === "saving") return settleSaving(parsed, currency, word, text, options);
  if (parsed.kind === "afford") return currency ? { ...parsed, currency } : parsed;
  if (isMoney(parsed) || parsed.kind === "loan") {
    const account = accounts.find((a) => a.id === parsed.account);
    if (!account) {
      if (currency && accounts.length > 0) return looseEnd(text, noAccountIn(currency));
      return currency ? { ...parsed, currency } : parsed;
    }
    if (currency && currencyOf(account) !== currency)
      return looseEnd(
        text,
        named ? wrongAccount(account, currency, word, accounts) : noAccountIn(currency),
      );
    const code = currencyOf(account);
    const problem = parsed.kind === "loan" ? repaymentProblem(parsed, code, options) : null;
    if (problem) return looseEnd(text, problem);
    if (code === "ETB") return parsed;
    // No currency typed: the number is in the account's, which may not be what was meant.
    if (!currency && parsed.kind === "expense") return { ...parsed, currency: code, bare: true };
    return { ...parsed, currency: code };
  }
  // A question or a task with a currency in it: read the line as typed.
  return currency ? parsePlain(raw, options) : parsed;
}

/**
 * `moved $200 from wise to cbo`: the from-half in Wise's dollars, the
 * to-half the birr it is worth at the saved rate. Into or out of a savings
 * account it is saving too, and says how much.
 */
function settleTransfer(
  parsed: TransferItem,
  typed: string | undefined,
  word: string | undefined,
  text: string,
  options: ParseOptions,
): Parsed {
  const accounts = options.accounts ?? [];
  const rates = options.rates ?? {};
  const from = accounts.find((a) => a.id === parsed.from);
  const to = accounts.find((a) => a.id === parsed.to);
  if (!from || !to) return typed ? { ...parsed, currency: typed } : parsed;
  const amounts = transferAmounts({ from, to, amount: parsed.amount, rates, typed, word });
  if ("problem" in amounts) return looseEnd(text, amounts.problem);
  const fromCode = currencyOf(from);
  const toCode = currencyOf(to);
  const foreign = fromCode === "ETB" ? toCode : fromCode;
  const saving = transferSaving({
    from,
    to,
    sent: amounts.sent,
    received: amounts.received,
    rates,
  });
  const rate = rates[foreign];
  return {
    ...parsed,
    amount: amounts.sent,
    ...(fromCode !== "ETB" ? { currency: fromCode } : {}),
    ...(fromCode !== toCode
      ? {
          received: amounts.received,
          toCurrency: toCode,
          ...(rate ? { at: `at ${rate.rate}` } : {}),
        }
      : {}),
    ...(saving ? { saving } : {}),
  };
}

/**
 * `saved 500 laptop` is Put aside (time-first §4): from the pay account (or
 * `@account`) into the first savings account in that currency. `took 2000
 * from laptop` is the reverse. With no savings account in that currency it
 * is only marked as saved, as before, and says so.
 */
function settleSaving(
  parsed: SavingItem,
  typed: string | undefined,
  word: string | undefined,
  text: string,
  options: ParseOptions,
): Parsed {
  const accounts = options.accounts ?? [];
  const { account: namedId, ...saving } = parsed;
  const named = namedId ? accounts.find((a) => a.id === namedId) : undefined;
  const code = typed ?? (named ? currencyOf(named) : "ETB");
  if (named && currencyOf(named) !== code)
    return looseEnd(text, wrongAccount(named, code, word, accounts));
  const worth = toEtb(parsed.amount, code, options.rates ?? {});
  if (worth === null) return looseEnd(text, setRate(code));
  const base: SavingItem = { ...saving, ...(code !== "ETB" ? { currency: code, worth } : {}) };
  if (accounts.length === 0) return base;
  const savings =
    named?.is_savings === 1
      ? named
      : accounts.find((a) => a.is_savings === 1 && currencyOf(a) === code);
  const spend =
    named && named.is_savings !== 1
      ? named
      : (accounts.find((a) => a.pays_in === 1 && a.is_savings !== 1 && currencyOf(a) === code) ??
        homeIn(accounts, code));
  if (!savings) return { ...base, unbacked: `no ${code} savings account` };
  // Only a savings account in that currency: saving gives the goal money it
  // already holds (F36). Taking out has nowhere to go, so it is only marked.
  if (!spend)
    return parsed.amount > 0
      ? { ...base, savings: refOf(savings) }
      : { ...base, unbacked: `no ${code} account to take it from` };
  return { ...base, spend: refOf(spend), savings: refOf(savings) };
}

function parsePlain(raw: string, options: ParseOptions): Parsed {
  const transfer = readTransfer(raw.trim().replace(/\s+/g, " "), options);
  if (transfer) return transfer;
  const asked = AFFORD.exec(raw.trim().replace(/\s+/g, " "));
  if (asked) {
    const amount = parseAmount(asked[1] ?? "");
    if (amount !== null && amount > 0) {
      const what = asked[2]?.trim();
      return what ? { kind: "afford", amount, what } : { kind: "afford", amount };
    }
  }
  const loan = readLoan(raw.trim().replace(/\s+/g, " "), options);
  if (loan) return loan;
  return parseMoneyLine(raw, options);
}

/** One line, with its `@account` taken out first and money settled after. */
function parseMoneyLine(raw: string, options: ParseOptions): Parsed {
  const accounts = options.accounts ?? [];
  const named = readAccount(raw, accounts);
  const { rest } = named;
  let { account } = named;
  let parsed = parseOne(rest, options);
  // `paid rent 8000 cash`, `lunch 300 telebirr`: a bare account word at the
  // end names the account and leaves the description (F118).
  if (!account) {
    const bare = trailingAccount(rest, accounts);
    const plain = bare ? parseOne(bare.rest, options) : undefined;
    if (bare && plain && isMoney(plain)) {
      parsed = plain;
      account = bare.account;
    }
  }
  // `saved 500 laptop @telebirr`: the money comes from Telebirr.
  if (parsed.kind === "saving" && account) return { ...parsed, account: account.id };
  // "got 5000 @telebirr": without the account nothing names the money, so
  // read the whole line and keep the account.
  if (!isMoney(parsed) && account) {
    const whole = parseOne(raw, options);
    // "pay rent 5000 @cbo": a task, titled without the account that ends it
    // (reg2-10), or next to its amount ("pay electricity 800 @cash tomorrow",
    // #174). "call @cbo about the loan" keeps its words.
    const paying =
      /@[\p{L}\p{N}_-]+\s*$/u.test(raw) ||
      /\d\s+@[\p{L}\p{N}_-]+(?=\s|$)|(?:^|\s)@[\p{L}\p{N}_-]+\s+\d+(?!\s*(?:times?|x|hours?|hrs?|h|mins?|minutes?|days?|weeks?)\b)/u.test(
        raw,
      );
    if (!isMoney(whole)) return parsed.kind === "task" && paying ? parsed : whole;
    parsed = {
      ...whole,
      description:
        whole.description.replace(/(?:^|\s)@[\p{L}\p{N}_-]+/gu, "").trim() || whole.description,
    };
  }
  if (!isMoney(parsed)) return parsed;
  const item = finishMoney(parsed, options);
  const chosen =
    account ??
    (accounts.length > 0
      ? accounts.find((a) => (item.kind === "income" ? a.pays_in === 1 : a.kind === "cash"))
      : undefined);
  return chosen ? { ...item, account: chosen.id, accountName: chosen.name } : item;
}

const COUNT_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
};

/**
 * `away till mon`, `away for 3 days` (plan §3.11): the day you are back.
 * A day that is already here (`away till today`) is refused rather than
 * quietly turned into tomorrow (F41).
 */
function readAway(text: string, nowMs: number, clockStyle: ClockStyle): Parsed {
  const rest = text.replace(/^away\s*/i, "").trim();
  const span = /^for\s+(\d+|[a-z]+)\s+(day|week)s?$/i.exec(rest);
  if (span?.[1] && span[2]) {
    const count = /^\d+$/.test(span[1]) ? Number(span[1]) : COUNT_WORDS[span[1].toLowerCase()];
    if (count && count > 0 && count <= 365) {
      const days = count * (span[2].toLowerCase() === "week" ? 7 : 1);
      return { kind: "away", until: logicalDate(nowMs + days * 24 * 60 * 60 * 1000) };
    }
  }
  const when = readWhen(rest.replace(/^(?:till|until|to)\b/i, ""), nowMs, clockStyle);
  if (!when.date) return { kind: "away" };
  // `away till today` / `till yesterday`: no day to be away till. Nothing is
  // saved; the box says so and keeps the line (F41).
  if (when.date <= logicalDate(nowMs))
    return { kind: "inbox", body: "", why: "That day is already here: say the day you're back" };
  return { kind: "away", until: when.date };
}

/**
 * `off tue`, `light fri`, `call off today`, `sick` (T-094). The day words must
 * come right after the mode (`off to the bank tomorrow` is not a day off);
 * anything after them is a note. A day already over is refused.
 */
function readDay(text: string, nowMs: number, clockStyle: ClockStyle): Parsed | undefined {
  const lower = text.toLowerCase().replace(/[.!]+$/, "");
  const today = logicalDate(nowMs);
  if (/^call(?:ing)? (?:it |the day )?off(?: the day| today| for today)?$/.test(lower))
    return { kind: "day", date: today, mode: "off", reason: "user", callOff: true };
  if (/^(?:i'?m |i am |feeling )?sick(?: today)?$/.test(lower))
    return { kind: "day", date: today, mode: "off", reason: "sick", callOff: true };
  const head =
    /^(off|light|normal)(?:\s+day)?\s+(.+)$/i.exec(text) ?? /^day\s+(off)\s+(.+)$/i.exec(text);
  if (!head?.[1] || !head[2]) return undefined;
  const mode = head[1].toLowerCase() as "off" | "light" | "normal";
  const words = head[2].trim().split(" ");
  // `off next week`, `light this weekend`: readWhen gives the span's first
  // day, but a mark is one day. Nothing is saved; the box says so.
  if (/^(?:(?:this|next|the)\s+)?(?:week|weekend|month)\b/i.test(head[2].trim()))
    return { kind: "inbox", body: "", why: "A mark is one day: say which (off mon)" };
  for (let n = Math.min(3, words.length); n >= 1; n -= 1) {
    const when = readWhen(words.slice(0, n).join(" "), nowMs, clockStyle);
    if (!when.date || when.rest.trim() || when.minutes !== undefined || when.window) continue;
    if (when.date < today) return { kind: "inbox", body: "", why: "That day is over" };
    const note = words.slice(n).join(" ").trim();
    const day: Extract<Parsed, { kind: "day" }> = { kind: "day", date: when.date, mode };
    if (mode === "off") day.reason = "user";
    if (mode === "off" && when.date === today) day.callOff = true;
    if (note) day.note = note;
    return day;
  }
  return undefined;
}

function parseOne(raw: string, options: ParseOptions): Parsed {
  const { nowMs, clockStyle = "western" } = options;
  const text = raw.trim().replace(/\s+/g, " ");
  const lower = text.toLowerCase();

  // Prefixes win (plan §3.5).
  if (text.startsWith("?")) return { kind: "search", query: text.slice(1).trim() };
  if (lower === "focus" || lower === "start focus") return { kind: "focus" };
  const block = readBlock(text, options.blocks ?? []);
  if (block) return block;
  if (/^away\b/.test(lower)) return readAway(text, nowMs, clockStyle);
  if (/^(?:i'?m |i am )?back(?: now)?[.!]?$/.test(lower)) return { kind: "back" };
  const day = readDay(text, nowMs, clockStyle);
  if (day) return day;
  const city = readCity(lower);
  if (city) return { kind: "city", city };

  // Savings (plan §3.13). Kept narrow so ordinary lines stay what they were:
  // `saved 500` / `put aside 2k`  — nothing after the amount;
  // `saved 500 laptop`            — the words name a goal;
  // `saved 500 ETB rent`          — a currency marks it as money;
  // `took 2000 from laptop`       — taking out needs `from` or a goal's name.
  const saving = readSaving(text, options.goals ?? []);
  if (saving) return saving;

  const prefix = /^(t|n|note|idea|pin|wait|fb)\s*:\s*/i.exec(text);
  const body = prefix ? text.slice(prefix[0].length) : text;
  const { rest: untagged, area: tag } = readTag(body);
  // "idea:", "#jobhunt": nothing to save. The capture box says so and keeps the line.
  if (!untagged.trim())
    return {
      kind: "inbox",
      body: "",
      why: prefix ? `Type something after ${prefix[1]?.toLowerCase()}:` : "Type something to save",
    };
  const known = tag ? areaNamed(tag, options.areas ?? []) : undefined;
  // Money keeps any tag: `#fuel` picks a category.
  const moneyArea = tag ? (known?.id ?? tag) : undefined;
  // Anything else takes only a tag that names an area, so a misspelt `#jobhnt`
  // stays in the text instead of filing the task under no area at all. A
  // `pin:` tag names a sheet, and with no areas to check every tag is kept.
  const keepTag = prefix?.[1]?.toLowerCase() === "pin" || (options.areas ?? []).length === 0;
  const area = known?.id ?? (keepTag ? tag : undefined);
  const plain = tag && !area ? body : untagged;
  /** A task's area, and whether it names one of yours (`for job a` always does). */
  const taskWithArea = (task: Extract<Parsed, { kind: "task" }>) => {
    const tagged = withArea(task, area);
    if (tag ? known : tagged.area) tagged.areaKnown = true;
    return tagged;
  };

  switch (prefix?.[1]?.toLowerCase()) {
    case "n":
    case "note":
      return withArea({ kind: "note", body: plain }, area);
    case "idea":
      return withArea(readIdea(plain, nowMs, clockStyle), area);
    case "pin":
      return withArea({ kind: "cheat", body: plain }, area);
    case "fb":
      return { kind: "feedback", body: plain };
    case "wait": {
      const when = readWhen(plain, nowMs, clockStyle);
      const waitingOn = when.rest.replace(/^(?:on|for)\s+/i, "");
      const task: Parsed = { kind: "task", title: `Waiting: ${waitingOn}`, waitingOn };
      if (when.date) task.dueDate = when.date;
      return withArea(task, area);
    }
    case "t": {
      const task = readTask(plain, nowMs, clockStyle, options.areas);
      return task.title ? tagTask(taskWithArea(task), options.areas) : NO_TITLE;
    }
    default:
      break;
  }

  // Income: "got 18k job a", "received 5000 freelance", "earned 3000 tutoring".
  const got = /^(?:got paid|got|received|earned)\s+(.+)$/i.exec(untagged);
  if (got?.[1]) {
    // "got 5000" with nothing after it is income all the same.
    const bare = /^\S+$/.test(got[1].trim()) ? parseAmount(got[1].trim()) : null;
    const money = readMoney(got[1], true) ?? (bare ? { label: "income", amount: bare } : undefined);
    // "got 3 tickets" isn't pay: the amount must look like money (100 birr or
    // more, or marked with k, birr or ETB) or the words must say pay or a job.
    const looksPaid =
      money &&
      (money.amount >= 10_000 ||
        /\d\s*(?:k|etb|birr|br)\b|\b(?:etb|birr|br)\s*\d/i.test(got[1]) ||
        isMoneyIn(`got ${money.label}`) ||
        jobIn(money.label, options.jobs ?? []) !== undefined);
    if (money && looksPaid) {
      return withArea(
        {
          kind: "income",
          description: money.label,
          amount: money.amount,
          categoryId: guessCategory(money.label, true),
          date: logicalDate(nowMs),
        },
        moneyArea,
      );
    }
  }

  // Income: "+25000 salary" or "salary 25000".
  const income = /^\+\s*(.+)$/.exec(untagged);
  if (income?.[1]) {
    const money = readMoney(income[1], true);
    if (money) {
      return withArea(
        {
          kind: "income",
          description: money.label,
          amount: money.amount,
          categoryId: guessCategory(money.label, true),
          date: logicalDate(nowMs),
        },
        moneyArea,
      );
    }
  }

  // "pay EEU 600 fri" is something to do; "paid rent 12000" happened.
  // "call mom tonight 8" is a time, not 800 spent on a call.
  if (!PAY_WORD.test(untagged) && !(startsWithTaskVerb(plain) && hasTonightHour(plain))) {
    const spent = SPENT_WORDS.test(untagged);
    const spentText = untagged.replace(SPENT_WORDS, "");
    // Spending happened, so its day words point back: "lunch 120 mon" is last Monday.
    const when = readWhen(spentText, nowMs, clockStyle, { past: true });
    const money = readMoney(when.rest, spent, options.moneyMarked === true);
    // A time or a length ("buy bread for 15 min") makes it something to do.
    if (money && when.minutes === undefined && when.durationMin === undefined) {
      // "$200 from client": money that came from someone.
      const from = !spent && money.amountFirst && /^from\s+/i.test(money.label);
      const label = from ? money.label.replace(/^from\s+/i, "") : money.label;
      // "paid salary 3000 to the house help" is spending, not income.
      const isIncome = from || (!spent && isMoneyIn(label));
      return withArea(
        {
          kind: isIncome ? "income" : "expense",
          description: label,
          amount: money.amount,
          categoryId: guessCategory(label, isIncome),
          date: when.date ?? logicalDate(nowMs),
        },
        moneyArea,
      );
    }
  }

  const task = readTask(plain, nowMs, clockStyle, options.areas);
  // "tomorrow", "tomorrow 2am": only when, nothing to do. Saves nothing.
  if (!task.title) return NO_TITLE;
  // A time phrase the reader missed: say so and keep it for tonight (ADR-0005),
  // instead of a silent Someday with the words left in the title.
  const unread = task.dueDate ? null : UNREAD_WHEN.exec(task.title);
  if (unread) return looseEnd(raw, `Couldn't read "${unread[0]}" · will ask tonight`);
  // "pay iddir every month 200": a month with no day can't repeat (F82). Say how.
  // Only the repeat's place counts: "write monthly report" is a task.
  if (!task.repeat && !task.dueDate && MONTH_WITH_NO_DAY.test(task.title))
    return looseEnd(
      raw,
      `Say which day, as in “monthly ${Number(logicalDate(nowMs).slice(8))}” · will ask tonight`,
    );
  // The verb after an unknown `#tag` still counts: "#urgent call mom" is a task.
  const firstWord = untagged.trim().split(" ")[0]?.toLowerCase() ?? "";
  // A length ("walk for 45 min") is planned into free time, so it makes a task too.
  if (
    task.kind === "task" &&
    (task.dueDate || task.estimateMin || TASK_VERBS.has(firstWord) || area || task.area)
  ) {
    return tagTask(taskWithArea(task), options.areas);
  }
  // "interview prep 1h", "rust tutorial": Forward words make a task too (T-097).
  if (task.kind === "task" && forwardTag(task.title)) {
    const tagged = tagTask(taskWithArea(task), options.areas);
    if (tagged.area) return tagged;
  }
  return withArea({ kind: "inbox", body: plain }, area);
}

/** `every month` or `monthly` ending a line, alone or before an amount. */
const MONTH_WITH_NO_DAY =
  /\s(?:every\s+month|monthly)(?:\s+(?:etb\s*)?\d[\d,]*(?:\.\d{1,2})?k?(?:\s?(?:etb|birr|br))?)?$/i;

/** A line that only says when: the capture box asks for the what and keeps the line. */
const NO_TITLE: Stuck = { kind: "inbox", body: "", why: "Type what to do" };

/** Time words that should have given a day: left in a title, they were not read. */
const UNREAD_WHEN =
  /\b(?:in\s+(?:\d+|an?)\s*(?:mins?|minutes?|hrs?|hours?)|(?:this|next)\s+weekend|next\s+week|(?:on|by)\s+the\s+\d{1,2}(?:st|nd|rd|th)?|at\s+\d{3,4})\b/i;

/** `skipped gym`, `skip the gym`, `missed quran`. */
const BLOCK_SKIPPED_FIRST = /^(?:skip(?:ped)?|missed)\s+(?:the\s+|my\s+)?(.+?)(?:\s+today)?$/i;
/** `gym done`, `gym ✓`, `quran finished`, `gym skipped`. */
const BLOCK_STATUS_LAST =
  /^(?:the\s+|my\s+)?(.+?)\s+(done|✓|✔|finished|complete|completed|skipped|missed)(?:\s+today)?$/i;
/** `did gym`, `done with quran`, `finished the reading`. */
const BLOCK_DONE_FIRST = /^(?:did|done with|finished)\s+(?:the\s+|my\s+)?(.+?)(?:\s+today)?$/i;

/**
 * `gym done` / `skipped gym` (plan §3.5): only when the words name one of
 * today's blocks, so `report done` stays an ordinary capture. Exact title
 * first, then one that contains the words, then one the words contain.
 */
function readBlock(
  text: string,
  blocks: NonNullable<ParseOptions["blocks"]>,
): Extract<Parsed, { kind: "block" }> | undefined {
  // A prefixed line (`n: gym done`) is what its prefix says.
  if (blocks.length === 0 || /^[a-z]+\s*:/i.test(text)) return undefined;
  let target: string | undefined;
  let status: "done" | "skipped" | undefined;
  const first = BLOCK_SKIPPED_FIRST.exec(text);
  const last = BLOCK_STATUS_LAST.exec(text);
  const did = BLOCK_DONE_FIRST.exec(text);
  if (first?.[1]) [target, status] = [first[1], "skipped"];
  else if (last?.[1] && last[2])
    [target, status] = [last[1], /^(?:skipped|missed)$/i.test(last[2]) ? "skipped" : "done"];
  else if (did?.[1]) [target, status] = [did[1], "done"];
  const key = target?.trim().toLowerCase();
  if (!key || !status || key.split(" ").length > 4) return undefined;
  const titles = blocks.map((block) => ({ block, name: block.title.trim().toLowerCase() }));
  const found =
    titles.find((t) => t.name === key) ??
    (key.length >= 3 ? titles.find((t) => t.name.includes(key)) : undefined) ??
    titles.find((t) => t.name.length >= 3 && ` ${key} `.includes(` ${t.name} `));
  if (!found) return undefined;
  return { kind: "block", blockId: found.block.id, title: found.block.title, status };
}

/** A repeat at the end of a task: `every fri`, `monthly 1`, `every weekday`, `daily`. */
const REPEAT_TAIL =
  /\s+((?:every|weekly|monthly|daily)\b(?:\s+(?:on\s+)?(?:the\s+)?[\w,]+(?:\s*(?:,|and)\s*\w+)*)?)$/i;

const AMOUNT_AFTER_REPEAT =
  /^(.*\s(?:every|weekly|monthly|daily)\b.*?)\s+((?:etb\s*)?\d[\d,]*(?:\.\d{1,2})?k?(?:\s?(?:etb|birr|br))?)$/i;

type AreaOption = NonNullable<ParseOptions["areas"]>[number];

/**
 * The area or job a name means: its id (`joba`), its whole name (`Job A`,
 * `job a`) or, when only one area starts with it, its first word (`coding`
 * for Coding skills). Names only: nothing is guessed from other words.
 */
export function areaNamed(words: string, areas: AreaOption[]): AreaOption | undefined {
  const key = squash(words);
  if (!key) return undefined;
  const exact = areas.find((area) => area.id === key || squash(area.name) === key);
  if (exact) return exact;
  const first = areas.filter(
    (area) => !area.alias && squash(area.name.split(/\s+/)[0] ?? "") === key,
  );
  return first.length === 1 ? first[0] : undefined;
}

/**
 * `send the report to the client`: a phrase you taught (an alias) said
 * anywhere in the title names its area. The longest phrase wins.
 */
export function phraseArea(title: string, areas: AreaOption[]): string | undefined {
  const padded = ` ${title.toLowerCase().replace(/\s+/g, " ")} `;
  const said = areas
    .filter((area) => area.alias && area.name.trim() && padded.includes(` ${area.name} `))
    .sort((a, b) => b.name.length - a.name.length);
  return said[0]?.id;
}

/** `update CV for job hunt`: a trailing `for <area or job>` names the area and leaves the title. */
function readForArea(title: string, areas: AreaOption[]): { rest: string; area?: string } {
  // "meet for 45 min for job a": the `for` that names an area, wherever it is.
  for (const match of title.matchAll(/\s+for\s+/gi)) {
    const area = areaNamed(title.slice(match.index + match[0].length), areas);
    if (!area) continue;
    const rest = title.slice(0, match.index).trim();
    // "pay for gym": a bare verb says too little, so the title stays whole.
    return { rest: TASK_VERBS.has(rest.toLowerCase()) ? title : rest, area: area.id };
  }
  return { rest: title };
}

const CONNECTOR_TAIL = /\s+(?:by|on|at|before|due|from)$/i;

function readTask(
  raw: string,
  nowMs: number,
  clockStyle: ClockStyle,
  areas: AreaOption[] = [],
): Extract<Parsed, { kind: "task" }> {
  // "pay iddir every month 200": an amount after the repeat stays in the title
  // (F82). A small bare number ("every month 5") is left alone.
  const paid = AMOUNT_AFTER_REPEAT.exec(raw);
  const paidAmount = paid?.[2] ? parseAmount(paid[2]) : null;
  if (paid?.[1] && paidAmount !== null && (paidAmount > 3100 || /\D/.test(paid[2] ?? ""))) {
    const task = readTask(paid[1], nowMs, clockStyle, areas);
    if (task.repeat) return { ...task, title: `${task.title} ${paid[2]}` };
  }
  // `t: timesheet every fri`: the repeat comes off before the date words.
  const tail = REPEAT_TAIL.exec(raw);
  const rule = tail?.[1] ? parseRule(tail[1]) : null;
  if (rule && tail) {
    const task = readTask(raw.slice(0, tail.index), nowMs, clockStyle, areas);
    task.repeat = rule;
    if (!task.dueDate) {
      const first = onOrAfter(rule, logicalDate(nowMs));
      if (first) task.dueDate = first;
    }
    return task;
  }
  // A marked estimate (`~3h`, `about 2 hours`, `~30 min`) or minutes ending the
  // line (`15 min`): a bare "2h" is too easily part of the title.
  const estimate = MARKED_ESTIMATE.exec(raw) ?? BARE_MINUTES.exec(` ${raw}`);
  const minutes = estimate ? estimateMinutes(estimate) : 0;
  const text =
    minutes > 0 && estimate ? ` ${raw}`.replace(estimate[0], " ").replace(/\s+/g, " ").trim() : raw;
  const taskLine = TASK_VERBS.has(text.trim().split(/\s+/)[0]?.toLowerCase() ?? "");
  const tonightHour = startsWithTaskVerb(text);
  // "fix bug fri for job b": the area comes off first, so "fri" ends the line.
  const early = readForArea(text, areas);
  const when = readWhen(early.area ? early.rest : text, nowMs, clockStyle, {
    taskLine,
    tonightHour,
  });
  // "build CLI tool by 20 dec" → "build CLI tool".
  let title = when.date ? when.rest.replace(CONNECTOR_TAIL, "") : when.rest;
  const named = early.area ? { rest: title, area: early.area } : readForArea(title, areas);
  title = named.rest.replace(CONNECTOR_TAIL, "");
  // "tomorrow 2am" alone leaves no title: callers refuse it (F81).
  const task: Extract<Parsed, { kind: "task" }> = { kind: "task", title };
  // A range (`3-4:30pm`) or `for 45 min` is how long it takes, unless `~2h` said so.
  const length = minutes > 0 ? minutes : (when.durationMin ?? 0);
  if (length > 0) task.estimateMin = length;
  if (when.date) task.dueDate = when.date;
  if (when.date && when.minutes !== undefined) task.dueAt = localToEpoch(when.date, when.minutes);
  if (when.window) task.plannedWindow = when.window;
  if (when.tonight) task.tonight = true;
  if (named.area) task.area = named.area;
  else {
    const said = phraseArea(title, areas);
    if (said) task.area = said;
  }
  return task;
}
