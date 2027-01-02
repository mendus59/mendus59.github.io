// Turns the synced Plaid data (accounts + transactions, from the finance sync workflow) and the owner's saved rules
// (private/finance_config) into the snapshot the dashboard draws. Runs in the browser, so a rule change shows at once.
// No numbers live in this file: the defaults below are placeholders until the owner saves Settings.

import { estimateManual, netWorth, isDebtKind } from "./networth.js";
import { categorize, EXCLUDED, processorOf, receiptSeries, KNOWN_YEARLY } from "./categorize.js";
import { unusualCharges, balanceSwings } from "./outliers.js";
import { insights, addMonthsDay, tagOf } from "./insights.js";
import { cashOnHand } from "./cash.js";

export const DEFAULT_CONFIG = {
  rate: 50, // contract hourly rate
  owed: 0, // each person's monthly joint contribution
  names: { you: "You", partner: "Partner", partnerShort: "Partner", employer: "Employer" },
  roles: {}, // account id -> { role: personal | joint | partner | investment | ignore, label? }
  employerMatch: "", // text in your paycheck deposits (blank: anything Plaid tags as wages)
  payFrequency: "weekly", // weekly | biweekly
  payAmount: null, // expected paycheck (blank: the latest one)
  contractMatch: "mobile deposit", // text in contract-check deposits
  contractMultiple: true, // a contract check must be a whole number of hours
  minOther: 1, // ignore other income under this (account-verification deposits)
  cutoffDay: 27, // a contribution on or after this day counts toward next month
  planNextFromDay: 27, // from this day on, the target is for next month
  partnerAmounts: [], // the partner's transfers of exactly these amounts are contributions
  partnerMatch: "", // text that marks a transfer to or from the partner's account (when it isn't linked)
  jointMatch: "", // text that marks your transfer to joint (when joint isn't linked)
  ledgerStart: "", // YYYY-MM; blank: the first month with data
  carrySince: "", // YYYY-MM, "none", or blank (= ledger start)
  spread: 1, // months to make up a shortfall over
  contractTax: true, // gross the target up for self-employment + income tax (bracket = taxRate)
  extraToJoint: false, // count joint contributions above what's owed as personal costs
  avgFrom: "", // YYYY-MM; blank with avgTo blank: the last 4 complete months
  avgTo: "",
  oneOffs: [], // [{ month: "YYYY-MM", match: "text" }] left out of the category projection
  notSpending: ["TRANSFER_IN", "TRANSFER_OUT", "INCOME", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"], // Plaid categories
  catRules: [{ cat: "Subscriptions", match: "prime video channels, amazon channels" }], // text in a charge -> category
  amazonRules: [{ cat: "Subscriptions", match: "channel, subscription, prime membership, kindle unlimited, audible" }, { cat: "Household", match: "detergent, air filter, furnace filter, paper towel, toilet paper, trash bag, dish soap, dishwasher, cleaner, sponge, light bulb, batteries" }],
  amazonDefault: "", // category for Amazon items no rule matches; blank keeps Plaid's
  alertLarge: 500, // unusual activity: any charge this size or more (unless it repeats)
  alertMin: 100, // smallest charge checked against its category and merchant
  swingMin: 500, // smallest balance swing to flag, in dollars
  swingPct: 10, // ...and as a share of the balance
  spendingScope: "household", // household (personal + joint) | personal | joint | all
  cashAccounts: null, // account ids counted as cash on hand; null: every personal and joint bank account
  manual: [], // accounts Plaid can't reach: [{ id, name, institution?, kind, balance, asOf, apr?, payment?, paymentsLeft?, dueDay?, match? }]
};

export function withDefaults(cfg) {
  return { ...DEFAULT_CONFIG, ...(cfg || {}), names: { ...DEFAULT_CONFIG.names, ...(cfg?.names || {}) }, roles: { ...(cfg?.roles || {}) } };
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const sum = (a) => a.reduce((s, v) => s + v, 0);
const r2 = (n) => Math.round(n * 100) / 100;
const keyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
const addMonths = (key, n) => {
  const [y, m] = key.split("-").map(Number);
  return keyOf(new Date(y, m - 1 + n, 1));
};
const monthRange = (a, b) => {
  const out = [];
  for (let k = a; k <= b; k = addMonths(k, 1)) out.push(k);
  return out;
};
const longMonth = (key) => {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });
};
const shortDate = (d) => `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}`;
const money = (n) => "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plusDaysTop = (d, n) => new Date(new Date(`${d}T12:00:00`).getTime() + n * 864e5).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 864e5);
const pretty = (code) => (code ? code.charAt(0) + code.slice(1).toLowerCase().replace(/_/g, " ").replace(/ and /g, " & ") : "Uncategorized");
const subName = (t) => (t.c2 && t.c1 && t.c2.startsWith(t.c1 + "_") ? pretty(t.c2.slice(t.c1.length + 1)) : "");
const matches = (t, list) => {
  const terms = String(list || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!terms.length) return false;
  const text = `${t.n || ""} ${t.m || ""}`.toLowerCase();
  return terms.some((x) => text.includes(x));
};

export const ROLE_NAMES = { personal: "Personal", joint: "Joint", partner: "Partner's", investment: "Savings & investments", ignore: "Hidden" };

export function accountType(a) {
  if (a.type === "depository" && a.invValue != null) return "brokerage"; // a cash-management account that holds investments
  if (a.type === "depository") return a.subtype === "savings" || a.subtype === "money market" || a.subtype === "cd" ? "savings" : "checking";
  if (a.type === "credit") return "credit";
  if (a.type === "loan") return "loan";
  if (a.type === "investment" || a.type === "brokerage")
    return /401|403|457|ira|roth|pension|retirement|keogh|sep|simple|tsp|profit/i.test(a.subtype || "") ? "retirement" : "brokerage";
  return a.type || "other";
}
export const accountLabel = (a, cfg) => cfg.roles[a.id]?.label || `${a.name}${a.mask ? ` ••${a.mask}` : ""}`;
export const roleOf = (a, cfg) => cfg.roles[a.id]?.role || (a.type === "investment" ? "investment" : "unassigned");
// Which balance counts for an account. Settings can override it per account (roles[id].bal).
export const BALANCE_KINDS = { auto: "Automatic", available: "Available", current: "Current", holdings: "Investment value", own: "My own number" };
export function balanceKind(a, cfg) {
  const o = cfg?.roles?.[a.id]?.bal;
  if (o && o !== "auto" && BALANCE_KINDS[o]) return o;
  if (a.invValue != null) return "holdings";
  return a.type === "depository" && a.available != null ? "available" : "current";
}
export function balanceOf(a, cfg) {
  const k = balanceKind(a, cfg);
  if (k === "own") return +cfg.roles[a.id].value || 0;
  if (k === "holdings") return a.invValue ?? a.current ?? 0;
  if (k === "available") return a.available ?? a.current ?? 0;
  return a.current ?? a.available ?? 0;
}

// raw: { accounts: [...], debts: [...], months: { "YYYY-MM": [tx] }, syncedAt }
// tx: { id, a (account id), amt (+ out, − in), d (purchase date), n, m, p (pending), c1, c2 }
export function buildSnapshot(raw, cfgIn, now = new Date()) {
  const cfg = withDefaults(cfgIn);
  const rate = +cfg.rate || 1;
  const bankBalance = (a) => balanceOf(a, cfg);
  // A cash-management account counted at its investment value (or your own number) is filed with investments.
  const typeOf = (a) => (a.type === "depository" && ["holdings", "own"].includes(balanceKind(a, cfg)) ? "brokerage" : accountType(a));
  const owed = +cfg.owed || 0;
  const acct = new Map(raw.accounts.map((a) => [a.id, a]));
  const role = (id) => (acct.has(id) ? roleOf(acct.get(id), cfg) : "unassigned");
  const isBank = (id) => acct.get(id)?.type === "depository";
  const fixed = categorize(Object.values(raw.months).flat().filter((t) => acct.has(t.a)), cfg, raw.amazon, raw.overrides, raw.receipts);
  const txs = fixed.txs;
  const notSpending = new Set([...cfg.notSpending, EXCLUDED]);
  const curKey = keyOf(now);
  const today = now.toISOString().slice(0, 10);
  const attr = (d) => (+d.slice(8, 10) >= +cfg.cutoffDay ? addMonths(d.slice(0, 7), 1) : d.slice(0, 7));

  // ---- classify money moving between your, joint and partner accounts ----
  const used = new Set();
  const findMatch = (t, roles, sign) =>
    txs.find(
      (o) =>
        !used.has(o.id) &&
        o.id !== t.id &&
        o.a !== t.a &&
        roles.includes(role(o.a)) &&
        Math.sign(o.amt) === sign &&
        Math.abs(Math.abs(o.amt) - Math.abs(t.amt)) < 0.005 &&
        Math.abs(daysBetween(o.d, t.d)) <= 4,
    );
  const youToJoint = []; // { amt, d }
  const partnerIn = []; // { amt, d } partner -> joint
  const partnerOut = []; // joint -> partner
  const moved = new Set(); // ids that are transfers, never spending or income
  const fromPartner = new Set(); // joint ids that are the partner's money moving in or out
  const how = new Map(); // joint transaction id -> how it was counted (for the Settings check)
  for (const t of txs.filter((t) => role(t.a) === "joint" && isBank(t.a)).sort((a, b) => a.d.localeCompare(b.d))) {
    if (used.has(t.id)) continue;
    if (t.amt < 0) {
      // Between your joint accounts (savings to checking, overdraft protection): not a contribution, not spending.
      const twin = findMatch(t, ["joint"], 1);
      if (twin && isBank(twin.a)) {
        used.add(twin.id);
        moved.add(twin.id).add(t.id);
        how.set(t.id, `Between joint accounts (from ${accountLabel(acct.get(twin.a), cfg)})`);
        how.set(twin.id, `Between joint accounts (to ${accountLabel(acct.get(t.a), cfg)})`);
        continue;
      }
      const mine = findMatch(t, ["personal"], 1);
      if (mine) {
        used.add(mine.id);
        moved.add(mine.id).add(t.id);
        youToJoint.push({ amt: -t.amt, d: t.d, from: mine.a, to: t.a, ids: [t.id, mine.id] });
        how.set(t.id, `From you (matched ${accountLabel(acct.get(mine.a), cfg)})`);
        continue;
      }
      const hers = findMatch(t, ["partner"], 1);
      if (hers || (t.c1 !== "INCOME" && matches(t, cfg.partnerMatch))) {
        if (hers) used.add(hers.id);
        moved.add(t.id);
        fromPartner.add(t.id);
        partnerIn.push({ amt: -t.amt, d: t.d, to: t.a, ids: [t.id] });
        how.set(t.id, hers ? `From ${cfg.names.partner} (matched ${accountLabel(acct.get(hers.a), cfg)})` : `From ${cfg.names.partner} (text match)`);
      }
    } else {
      const hers = findMatch(t, ["partner"], -1);
      if (hers || (t.c1 && t.c1.startsWith("TRANSFER") && matches(t, cfg.partnerMatch))) {
        if (hers) used.add(hers.id);
        moved.add(t.id);
        partnerOut.push({ amt: t.amt, d: t.d });
        how.set(t.id, `Back to ${cfg.names.partner}`);
      }
    }
  }
  // Money moved between two of your own accounts with the same owner (overdraft protection, savings to checking):
  // the same amount out of one and into the other within a few days. Not spending, not income.
  const sameOwner = (r1, r2) => r1 === r2 || (["personal", "investment"].includes(r1) && ["personal", "investment"].includes(r2));
  for (const t of txs.filter((t) => t.amt > 0 && !moved.has(t.id) && !used.has(t.id) && ["personal", "joint", "investment"].includes(role(t.a))).sort((a, b) => a.d.localeCompare(b.d))) {
    const twin = txs.find(
      (o) =>
        !used.has(o.id) && !moved.has(o.id) && o.a !== t.a && o.amt < 0 && sameOwner(role(t.a), role(o.a)) &&
        Math.abs(o.amt + t.amt) < 0.005 && Math.abs(daysBetween(o.d, t.d)) <= 4 &&
        (isBank(o.a) || isBank(t.a)) && o.c1 !== "INCOME" &&
        [t, o].some((x) => (x.c1 || "").startsWith("TRANSFER") || /transfer|xfer|tfr|overdraft|sweep/i.test(`${x.n} ${x.m || ""}`)),
    );
    if (twin && acct.get(twin.a)?.type === "loan" && isBank(t.a)) {
      // A payment on a mortgage, car or student loan: the loan account's side is the transfer, but the payment
      // itself is a real cost (unlike a credit card payment, whose charges are already counted). Keep it as
      // spending, filed as a loan payment of the loan's kind.
      used.add(twin.id).add(t.id);
      moved.add(twin.id);
      const la = acct.get(twin.a);
      const kind = /mortgage|home/i.test(`${la.subtype || ""} ${la.name || ""}`) ? "MORTGAGE_PAYMENT" : /auto|car|vehicle/i.test(`${la.subtype || ""} ${la.name || ""}`) ? "CAR_PAYMENT" : /student/i.test(`${la.subtype || ""} ${la.name || ""}`) ? "STUDENT_LOAN_PAYMENT" : "OTHER_PAYMENT";
      // Only a bank-assigned transfer or generic label is re-filed; a category you picked or a rule set stays.
      if (!t.c1 || t.c1.startsWith("TRANSFER") || t.c2 === "LOAN_PAYMENTS_OTHER_PAYMENT") Object.assign(t, { c1: "LOAN_PAYMENTS", c2: `LOAN_PAYMENTS_${kind}` });
    } else if (twin) {
      used.add(twin.id).add(t.id);
      moved.add(twin.id).add(t.id);
    }
  }
  // Overdraft protection pulled from an account that isn't linked: still a transfer, unless it's the fee.
  for (const t of txs)
    if (!moved.has(t.id) && /overdraft\s*(prot|trans|xfer|tfr)/i.test(`${t.n} ${t.m || ""}`) && !/fee|charge/i.test(t.n) && t.c1 !== "BANK_FEES") moved.add(t.id);
  // Joint not linked: your transfers out that match the joint text.
  if (!raw.accounts.some((a) => roleOf(a, cfg) === "joint" && a.type === "depository"))
    for (const t of txs)
      if (role(t.a) === "personal" && t.amt > 0 && !moved.has(t.id) && matches(t, cfg.jointMatch)) {
        moved.add(t.id);
        youToJoint.push({ amt: t.amt, d: t.d, from: t.a, ids: [t.id] });
      }

  // ---- income on your accounts ----
  const pay = [],
    contract = [],
    other = [];
  for (const t of txs) {
    if (role(t.a) !== "personal" || !isBank(t.a) || t.amt >= 0 || moved.has(t.id)) continue;
    const amt = -t.amt;
    const isPay = cfg.employerMatch ? matches(t, cfg.employerMatch) : t.c2 === "INCOME_WAGES";
    if (isPay) pay.push({ amt, d: t.d, id: t.id, a: t.a });
    else if (matches(t, cfg.contractMatch)) {
      const cents = Math.round(amt * 100),
        rc = Math.round(rate * 100);
      if (!cfg.contractMultiple || cents % rc === 0) contract.push({ amt, d: t.d, id: t.id, a: t.a });
      else if (amt >= cfg.minOther) other.push({ amt, d: t.d, id: t.id });
    } else if (t.c1 === "INCOME" && amt >= cfg.minOther) other.push({ amt, d: t.d, id: t.id });
    else continue;
    moved.add(t.id);
  }
  const jointIncome = txs.filter((t) => role(t.a) === "joint" && t.amt < 0 && t.c1 === "INCOME" && !moved.has(t.id));

  const isSpend = (t) => !moved.has(t.id) && !notSpending.has(t.c1) && !notSpending.has(t.c2);
  const spendOf = (roles) => txs.filter((t) => roles.includes(role(t.a)) && isSpend(t));
  const persSpend = spendOf(["personal"]);
  const jointSpend = spendOf(["joint"]);
  const byMonth = (list, f = (x) => x.d.slice(0, 7), v = (x) => x.amt) => {
    const m = new Map();
    for (const x of list) m.set(f(x), (m.get(f(x)) || 0) + v(x));
    return m;
  };

  // ---- months ----
  const dataMonths = Object.keys(raw.months).sort();
  const firstKey = cfg.ledgerStart || dataMonths[0] || curKey;
  const planKey = now.getDate() >= +cfg.planNextFromDay ? addMonths(curKey, 1) : curKey;
  const ledgerKeys = firstKey < planKey ? monthRange(firstKey, addMonths(planKey, -1)) : [];
  const multiYear = new Set([...ledgerKeys, planKey].map((k) => k.slice(0, 4))).size > 1;
  const label = (k) => MON[+k.slice(5) - 1] + (multiYear ? ` ’${k.slice(2, 4)}` : "");

  const payM = byMonth(pay),
    conM = byMonth(contract),
    othM = byMonth(other),
    pSpendM = byMonth(persSpend),
    jSpendM = byMonth(jointSpend),
    jIncM = byMonth(jointIncome, undefined, (x) => -x.amt),
    youM = byMonth(youToJoint, (x) => attr(x.d)),
    pInM = byMonth(partnerIn, (x) => attr(x.d)),
    pOutM = byMonth(partnerOut, (x) => attr(x.d));

  const personal = ledgerKeys.map((k) => ({
    m: label(k),
    key: k,
    pay: r2(payM.get(k) || 0),
    contract: r2(conM.get(k) || 0),
    other: r2(othM.get(k) || 0),
    spend: r2(pSpendM.get(k) || 0),
    toJoint: r2(youM.get(k) || 0),
  }));
  const joint = ledgerKeys.map((k) => ({
    m: label(k),
    key: k,
    you: r2(youM.get(k) || 0),
    partner: r2((pInM.get(k) || 0) - (pOutM.get(k) || 0)),
    other: r2(jIncM.get(k) || 0),
    spend: r2(jSpendM.get(k) || 0),
  }));

  // Average months: chosen range, else the last 4 complete months.
  let avgKeys = cfg.avgFrom && cfg.avgTo ? monthRange(cfg.avgFrom, cfg.avgTo) : monthRange(addMonths(curKey, -4), addMonths(curKey, -1));
  avgKeys = avgKeys.filter((k) => ledgerKeys.includes(k));
  if (!avgKeys.length) avgKeys = ledgerKeys.slice(-4);

  // ---- categories (household spending: personal + joint) ----
  const curCatKey = ledgerKeys.at(-1) && ledgerKeys.at(-1) >= curKey ? ledgerKeys.at(-1) : curKey;
  const catMap = new Map();
  const oneOffTotal = new Map();
  const oneOffNotes = [];
  for (const t of [...persSpend, ...jointSpend]) {
    const k = t.d.slice(0, 7);
    if (!avgKeys.includes(k) && k !== curCatKey) continue;
    const c = pretty(t.c1);
    if (!catMap.has(c)) catMap.set(c, new Map());
    catMap.get(c).set(k, (catMap.get(c).get(k) || 0) + t.amt);
    if (avgKeys.includes(k) && cfg.oneOffs.some((o) => o.month === k && matches(t, o.match))) {
      oneOffTotal.set(c, (oneOffTotal.get(c) || 0) + t.amt);
      oneOffNotes.push(`${c}: ${money(t.amt)} at ${t.m || t.n} on ${shortDate(t.d)} is a one-off, left out of the projection.`);
    }
  }
  const catRows = [...catMap.entries()]
    .map(([n, m]) => ({ n, m: avgKeys.map((k) => r2(m.get(k) || 0)), cur: r2(m.get(curCatKey) || 0), oneOff: r2(oneOffTotal.get(n) || 0) || undefined }))
    .sort((a, b) => sum(b.m) - sum(a.m));

  // ---- pay forecast ----
  const lastPay = [...pay].sort((a, b) => a.d.localeCompare(b.d)).at(-1);
  const paycheck = +cfg.payAmount || lastPay?.amt || 0;
  const paydaysIn = (key, after = null) => {
    if (!lastPay) return 0;
    const step = cfg.payFrequency === "biweekly" ? 14 : 7;
    let d = new Date(`${lastPay.d}T12:00:00`);
    const [y, m] = key.split("-").map(Number);
    const end = new Date(y, m, 0, 23);
    let n = 0;
    while (d <= end) {
      const dk = d.toISOString().slice(0, 10);
      if (dk.slice(0, 7) === key && dk > lastPay.d && (!after || dk >= after)) n++; // a payday today that hasn't landed still counts
      d = new Date(d.getTime() + step * 864e5);
    }
    return n;
  };
  const planReceived = r2(payM.get(planKey) || 0);
  const planPay = r2(planReceived + paycheck * paydaysIn(planKey, today));
  const curReceived = pay.filter((p) => p.d.slice(0, 7) === curKey);

  // ---- contributions ----
  const youRows = ledgerKeys.map((k) => {
    const list = youToJoint.filter((x) => attr(x.d) === k);
    return { m: label(k), paid: r2(sum(list.map((x) => x.amt))), d: list.map((x) => `${shortDate(x.d)} ${money(x.amt)}`).join(" · ") };
  });
  const amounts = (cfg.partnerAmounts || []).map(Number);
  const isContribution = (x) => !amounts.length || amounts.some((a) => Math.abs(a - x.amt) < 0.005);
  const partnerRows = ledgerKeys.map((k) => {
    const list = partnerIn.filter((x) => attr(x.d) === k && isContribution(x));
    return { m: label(k), paid: r2(sum(list.map((x) => x.amt))), d: list.map((x) => `${shortDate(x.d)} ${money(x.amt)}`).join(" · ") };
  });
  const partnerOther = amounts.length
    ? ledgerKeys
        .map((k) => {
          const ins = partnerIn.filter((x) => attr(x.d) === k && !isContribution(x));
          const outs = partnerOut.filter((x) => attr(x.d) === k);
          const fmt = (l) => l.map((x) => `${shortDate(x.d)} ${money(x.amt)}`).join(", ");
          return {
            m: label(k),
            in: r2(sum(ins.map((x) => x.amt))),
            out: r2(sum(outs.map((x) => x.amt))),
            d: [ins.length ? `In: ${fmt(ins)}` : "", outs.length ? `Out: ${fmt(outs)}` : ""].filter(Boolean).join(" · "),
          };
        })
        .filter((r) => r.in || r.out)
    : [];
  const earlyYou = youToJoint.filter((x) => attr(x.d) === planKey);
  const earlyPartner = partnerIn.filter((x) => attr(x.d) === planKey && isContribution(x));
  const upcoming = [
    {
      m: label(planKey),
      you: r2(sum(earlyYou.map((x) => x.amt))) || owed,
      youStatus: earlyYou.length ? `paid early (${earlyYou.map((x) => shortDate(x.d)).join(", ")})` : "due",
      partnerStatus: earlyPartner.length ? `paid early (${earlyPartner.map((x) => shortDate(x.d)).join(", ")})` : "due",
    },
  ];

  // ---- balances ----
  const visible = raw.accounts.filter((a) => roleOf(a, cfg) !== "ignore");
  const bankList = (r) =>
    raw.accounts
      .filter((a) => roleOf(a, cfg) === r && a.type === "depository")
      .map((a) => ({ name: accountLabel(a, cfg) + (balanceKind(a, cfg) === "available" ? " (available)" : ""), balance: r2(bankBalance(a)) }));
  const invAccts = raw.accounts.filter((a) => roleOf(a, cfg) === "investment");
  const invGroups = [...new Set(invAccts.map((a) => a.institution))].map((inst) => ({
    name: inst,
    accounts: invAccts.filter((a) => a.institution === inst).map((a) => ({ name: accountLabel(a, cfg), balance: r2(bankBalance(a)) })),
  }));

  const alerts = [];
  for (const a of raw.accounts.filter((a) => ["personal", "joint"].includes(roleOf(a, cfg)) && a.type === "depository")) {
    if ((a.available ?? 0) < 0) alerts.push({ level: "warn", title: `${accountLabel(a, cfg)} is overdrawn:`, text: `${money(a.available)} available.`.replace("$", "−$") });
    else if (a.available != null && a.current != null && a.current - a.available > 100)
      alerts.push({ level: "info", title: `${accountLabel(a, cfg)}:`, text: `${money(a.available)} available of ${money(a.current)} current; ${money(a.current - a.available)} is likely on hold.` });
  }
  const unassigned = raw.accounts.filter((a) => roleOf(a, cfg) === "unassigned");
  if (unassigned.length)
    alerts.push({ level: "warn", title: `${unassigned.length} account${unassigned.length > 1 ? "s" : ""} not assigned yet.`, text: "Pick personal, joint, partner's or savings for each in Settings so the ledgers count them." });
  const stale = (raw.status?.items || []).filter((i) => !i.ok);
  if (stale.length) alerts.push({ level: "warn", title: "Some banks didn't sync:", text: stale.map((i) => `${i.institution} (${i.errors.join(", ")})`).join("; ") + ". Their last data is shown. Use Reconnect in Settings to sign in again." });

  // ---- Spending tab ----
  const scopeRoles = { household: ["personal", "joint"], personal: ["personal"], joint: ["joint"], all: ["personal", "joint", "partner", "investment", "unassigned"] }[cfg.spendingScope] || ["personal", "joint"];
  const scoped = txs.filter((t) => scopeRoles.includes(role(t.a)));
  const sSpend = scoped.filter((t) => !notSpending.has(t.c1) && !notSpending.has(t.c2) && !(moved.has(t.id) && role(t.a) !== "personal"));
  const sSpendClean = sSpend.filter((t) => !moved.has(t.id));
  const sIncome = scoped.filter((t) => t.amt < 0 && t.c1 === "INCOME" && !fromPartner.has(t.id));
  // The partner's money into the joint accounts, net of transfers back: not income, but it pays for joint spending.
  const withPartner = scopeRoles.includes("joint");
  const partnerNet = (k) => (withPartner ? sum(partnerIn.filter((x) => x.d.slice(0, 7) === k).map((x) => x.amt)) - sum(partnerOut.filter((x) => x.d.slice(0, 7) === k).map((x) => x.amt)) : 0);
  const spKeys = monthRange(addMonths(curKey, -12), curKey).filter((k) => k >= (dataMonths[0] || curKey));
  const spending = {
    months: spKeys.map((k) => {
      const l = sSpendClean.filter((t) => t.d.slice(0, 7) === k);
      return { key: k, spend: r2(sum(l.map((t) => t.amt))), count: l.filter((t) => t.amt > 0).length, income: r2(-sum(sIncome.filter((t) => t.d.slice(0, 7) === k).map((t) => t.amt))), partner: r2(partnerNet(k)) };
    }),
    categories: {},
    merchants: {},
    daily: {},
  };
  for (const k of spKeys) {
    const l = sSpendClean.filter((t) => t.d.slice(0, 7) === k);
    const cats = new Map();
    for (const t of l) {
      const c = pretty(t.c1);
      const e = cats.get(c) || { cat: c, amount: 0, count: 0, subs: new Map() };
      e.amount += t.amt;
      if (t.amt > 0) e.count++;
      e.subs.set(subName(t), (e.subs.get(subName(t)) || 0) + t.amt);
      cats.set(c, e);
    }
    spending.categories[k] = [...cats.values()].map((e) => ({ cat: e.cat, amount: r2(e.amount), count: e.count, subs: [...e.subs].map(([n, a]) => ({ n, amount: r2(a) })) }));
    const mers = new Map();
    for (const t of l) {
      const n = t.m || t.n;
      const e = mers.get(n) || { name: n, amount: 0, count: 0, rc: 0 };
      e.amount += t.amt;
      if (t.amt > 0) e.count++;
      if (t.amt > 0 && t.rc && !t.rc.inf) e.rc++;
      if (t.svc) e.via = t.svc;
      mers.set(n, e);
    }
    spending.merchants[k] = [...mers.values()].map((e) => ({ ...e, amount: r2(e.amount) })).sort((a, b) => b.amount - a.amount).slice(0, 100);
    const days = new Map();
    for (const t of l) {
      const d = +t.d.slice(8, 10);
      const e = days.get(d) || { day: d, amount: 0, cats: {} };
      e.amount = r2(e.amount + t.amt);
      const c = pretty(t.c1);
      e.cats[c] = r2((e.cats[c] || 0) + t.amt);
      days.set(d, e);
    }
    spending.daily[k] = [...days.values()];
  }
  // ---- unusual activity (dismissed ones are kept in private/fin_tx_overrides as seen) ----
  const seen = raw.overrides?.seen || {};
  const odd = unusualCharges(sSpendClean, cfg, today);
  const oddWhy = new Map(odd.map((u) => [u.id, u.why.join("; ")]));
  const swingKind = (a) => {
    if (["ignore", "partner"].includes(roleOf(a, cfg)) || balanceKind(a, cfg) === "own") return null;
    const t = typeOf(a);
    return t === "checking" || t === "savings" ? "cash" : t === "credit" ? "credit" : t === "loan" ? "loan" : t === "brokerage" || t === "retirement" ? "invest" : null;
  };
  const swings = balanceSwings({ accounts: raw.accounts, balances: raw.balances || {}, txs, kind: swingKind, label: (a) => accountLabel(a, cfg), cfg, today });
  const unusual = {
    charges: odd.filter((u) => !seen[u.key]).map((u) => ({ ...u, why: u.why.join("; ").replace(/^./, (c) => c.toUpperCase()), a: accountLabel(acct.get(u.a), cfg), cat: pretty(txs.find((t) => t.id === u.id)?.c1) })),
    swings: swings.filter((u) => !seen[u.key]),
    dismissed: [...odd, ...swings].filter((u) => seen[u.key]).length,
  };

  // Every charge behind those numbers (plus ones you marked "not spending"), for the Transactions list.
  spending.tx = {};
  const listed = [...sSpendClean, ...scoped.filter((t) => t.c1 === EXCLUDED && !moved.has(t.id))];
  for (const k of spKeys)
    spending.tx[k] = listed
      .filter((t) => t.d.slice(0, 7) === k)
      .sort((a, b) => b.d.localeCompare(a.d))
      .map((t) => ({ id: t.id, d: t.d, n: t.m || t.n, amt: t.amt, c: t.c1 || "", cat: t.c1 === EXCLUDED ? "Not spending" : pretty(t.c1), a: accountLabel(acct.get(t.a), cfg), via: t.via || "", items: t.items, p: !!t.p, u: oddWhy.get(t.id), ...(t.rc ? { rc: t.rc } : {}), ...(t.svc ? { svc: t.svc } : {}), src: t.src || t.id, ...(raw.overrides?.subTx?.[t.src || t.id] ? { rep: raw.overrides.subTx[t.src || t.id] } : {}) }));
  spending.amazon = { ...fixed.amazon, orders: raw.amazon?.orders?.length || 0 };

  // Recurring: the same merchant charged at a steady interval over more than 30 days. Charges through PayPal, Apple and
  // other payment services go by the merchant their email receipt named; without one, by service and amount (so
  // PayPal's many different payments don't blur into one). An email receipt that reads like a subscription is enough
  // with two charges, or with one when it says how often it bills.
  const recurring = [];
  const groups = new Map();
  // An Amazon charge matched to a single item (a channel subscription, Subscribe & Save) repeats by item, not by "Amazon".
  const groupKey = (t) => {
    const svc = !t.rc && processorOf(t);
    return t.via === "amazon" && t.items?.length === 1
      ? `amazon:${t.items[0].toLowerCase()}`
      : svc
        ? `${svc.toLowerCase()} ${t.amt.toFixed(2)}`
        : (t.m || t.n || "").toLowerCase().replace(/[0-9#*]+/g, "").replace(/\s+/g, " ").trim();
  };
  const recentSpend = sSpendClean.filter((t) => t.amt > 0 && !t.p && t.d >= addMonths(curKey, -13));
  for (const t of recentSpend) {
    const k = groupKey(t);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  // Bills that switched servicers (you said so under Spending → Switched servicers): the new servicer's charges join
  // the old bill's, so it keeps its history, your settings and its place in the forecast instead of showing as
  // missed. Kept by the old bill's key; a second switch (B → C after A → B) follows on from the first.
  const moves = raw.overrides?.moves || {};
  const moveOf = new Map(); // group key → the bill it now belongs to
  const switchedBy = new Map(); // bill key → [{ from, to, on }]
  const rootOf = (k) => {
    for (let i = 0; i < 20 && moveOf.has(k); i++) k = moveOf.get(k);
    return k;
  };
  for (const [from, m] of Object.entries(moves).sort((a, b) => String(a[1]?.on || "").localeCompare(String(b[1]?.on || "")))) {
    if (!m?.k || m.k === from) continue;
    const root = rootOf(from);
    if (m.k === root || rootOf(m.k) === root) continue;
    const oldList = groups.get(root);
    const newList = groups.get(m.k);
    moveOf.set(m.k, root);
    const fromName = oldList?.at(-1)?.m || oldList?.at(-1)?.n || m.fromName || from;
    const toName = newList?.at(-1)?.m || newList?.at(-1)?.n || m.toName || m.k;
    if (!switchedBy.has(root)) switchedBy.set(root, []);
    switchedBy.get(root).push({ from: fromName, to: toName, on: newList?.[0]?.d || m.on, k: m.k, oldKey: from });
    if (!newList) continue;
    groups.delete(m.k);
    if (oldList) oldList.push(...newList);
    else groups.set(root, [...newList]);
  }
  // Repeating bills that stopped in the last five months, for spotting a switch after the "missed" window has passed.
  const ended = [];
  const PERIOD = { weekly: 7, monthly: 30, quarterly: 91, annual: 365 };
  const RELOAD_WORDS = /reload|re-load|top ?up|topup|auto-?load|autoload|add(ed)? (funds|value|money)|stored value|wallet|orca|clipper|good ?to ?go|e-?z ?pass|ezpass|fastrak|sunpass|peach pass|i-?pass|txtag|toll|transit|starbucks card|prepaid|gift card balance|parking balance/i;
  function autoReload(k, list, med) {
    const recent = list.filter((t) => t.d >= addMonths(curKey, -13));
    const counts = new Map();
    for (const t of recent) counts.set(t.amt.toFixed(2), (counts.get(t.amt.toFixed(2)) || 0) + 1);
    const [amtKey, n] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
    if (!amtKey || n < 3) return null;
    const same = recent.filter((t) => t.amt.toFixed(2) === amtKey);
    const amt = +amtKey;
    const words = same.some((t) => RELOAD_WORDS.test(`${t.m || ""} ${t.n || ""} ${t.rc?.s || ""} ${(t.items || []).join(" ")}`));
    const gaps = same.slice(1).map((t, i) => daysBetween(same[i].d, t.d));
    const g = med(gaps);
    const mean = gaps.reduce((x, y) => x + y, 0) / gaps.length;
    const spread = Math.sqrt(gaps.reduce((x, y) => x + (y - mean) ** 2, 0) / gaps.length) / (mean || 1);
    // Uneven timing: gaps that wander by more than about 30%, or no regular rhythm at all.
    const steady = [7, 30, 91, 365].some((p) => Math.abs(g - p) <= p * 0.15) && spread < 0.25;
    const round = amt >= 10 && Math.abs(amt / 5 - Math.round(amt / 5)) < 0.001;
    if (!(words || (round && !steady && spread > 0.3 && same.length >= 4))) return null;
    if (steady && !words) return null;
    if (same.some((t) => t.rc?.sub)) return null;
    const last = same.at(-1);
    if (daysBetween(last.d, today) > Math.max(120, mean * 3)) return null; // stopped
    return {
      name: last.m || last.n, amount: r2(amt), kind: "reload", freq: "irregular", every: Math.round(mean), next: plusDaysTop(last.d, Math.round(mean)), cat: pretty(last.c1),
      whose: role(last.a) === "joint" ? "joint" : "personal", key: `reload:${k}`, a: last.a, src: last.src || last.id,
      hist: same.map((t) => ({ d: t.d, amt: r2(t.amt), id: t.src || t.id })), ...(last.svc ? { via: last.svc } : {}),
    };
  }
  for (const [k, list] of groups) {
    list.sort((a, b) => a.d.localeCompare(b.d));
    const rsub = list.some((t) => t.rc?.sub);
    const rfq = list.findLast((t) => t.rc?.fq)?.rc.fq;
    const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    // Auto reloads: the same fixed amount charged again whenever a balance runs low (transit cards, tolls, app
    // wallets), so at uneven times. Listed as their own type, not as subscriptions.
    const reload = autoReload(k, list, med);
    if (reload) {
      recurring.push(reload);
      continue;
    }
    let freq = null;
    if (list.length >= 2) {
      const gaps = list.slice(1).map((t, i) => daysBetween(list[i].d, t.d));
      const g = med(gaps);
      freq = g >= 6 && g <= 8 ? "weekly" : g >= 25 && g <= 35 ? "monthly" : g >= 80 && g <= 100 ? "quarterly" : g >= 350 && g <= 380 ? "annual" : null;
      if (!freq && rsub && rfq && Math.abs(g - PERIOD[rfq]) <= PERIOD[rfq] * 0.3) freq = rfq;
      if (!freq || (!rsub && ((freq !== "annual" && list.length < 3) || daysBetween(list[0].d, list.at(-1).d) <= 30))) continue;
    } else if (rsub && rfq && rfq !== "weekly" && daysBetween(list[0].d, today) <= PERIOD[rfq] + 15) freq = rfq;
    else continue;
    const sw = switchedBy.get(k);
    // After a switch the new servicer's amount can differ (escrow, fees), so only its own charges set the amount.
    const amtList = sw ? list.filter((t) => t.d >= sw.at(-1).on) : list;
    const amt = med((amtList.length ? amtList : list).map((t) => t.amt));
    if ((amtList.length ? amtList : list).slice(-3).some((t) => Math.abs(t.amt - amt) > amt * 0.25)) continue;
    const last = list.at(-1);
    const step = { weekly: 7, monthly: 0, annual: 0 }[freq];
    let next;
    if (freq === "monthly" || freq === "quarterly") next = addMonths(last.d.slice(0, 7), freq === "monthly" ? 1 : 3) + last.d.slice(7);
    else if (freq === "annual") next = String(+last.d.slice(0, 4) + 1) + last.d.slice(4);
    else next = new Date(new Date(`${last.d}T12:00:00`).getTime() + step * 864e5).toISOString().slice(0, 10);
    const billish = ["RENT_AND_UTILITIES", "LOAN_PAYMENTS", "GOVERNMENT_AND_NON_PROFIT"].includes(last.c1) || /INSURANCE/.test(last.c2 || "");
    if (daysBetween(next, today) > (freq === "quarterly" ? 120 : 45)) {
      // stopped
      if (daysBetween(next, today) <= 150 && list.length >= 3 && freq !== "weekly")
        ended.push({ name: last.m || last.n, amount: r2(last.amt), kind: billish ? "bill" : "subscription", freq, next, key: k, a: last.a, c1: last.c1, hist: list.map((t) => ({ d: t.d, amt: r2(t.amt), id: t.src || t.id })) });
      continue;
    }
    const svc = last.svc || processorOf(last);
    const withRc = list.filter((t) => t.rc?.g && !t.rc.inf);
    const name = k.startsWith("amazon:") ? `${last.items[0]} (Amazon)` : !last.rc && svc ? `${svc} payment of ${money(last.amt)}` : last.m || last.n;
    recurring.push({
      name, amount: r2(last.amt), kind: billish ? "bill" : "subscription", freq, next, cat: pretty(last.c1), whose: role(last.a) === "joint" ? "joint" : "personal", key: k, a: last.a, src: last.src || last.id,
      hist: list.map((t) => ({ d: t.d, amt: r2(t.amt), id: t.src || t.id })),
      ...(svc ? { via: svc } : {}),
      ...(withRc.length ? { g: withRc.at(-1).rc.g, receipts: withRc.length } : {}),
      ...(rsub ? { rsub: 1 } : {}),
      ...(sw ? { switched: sw.map(({ from, to, on }) => ({ from, to, on })), c1: last.c1 } : { c1: last.c1 }),
    });
  }

  // Subscriptions in email receipts (5 years): adds the ones the bank history is too short to show repeating, often
  // quarterly and yearly ones, and fills in receipt links on the ones already found.
  const squashName = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const txByReceipt = new Map();
  for (const t of txs) if (t.rc?.g && !t.rc.inf && t.amt > 0) txByReceipt.set(t.rc.g, t);
  for (const s of receiptSeries(raw.receipts?.receipts, today)) {
    const have = recurring.find((r) => {
      const n = squashName(r.name);
      return n === s.key || (n.length >= 5 && (n.startsWith(s.key) || s.key.startsWith(n))) || r.hist.some((h) => s.hist.some((x) => txByReceipt.get(x.g)?.src === h.id || txByReceipt.get(x.g)?.id === h.id));
    });
    if (have) {
      if (!have.g) Object.assign(have, { g: s.g, receipts: s.receipts });
      if (s.rsub) have.rsub = 1;
      if (have.kind === "bill" || !s.rsub) continue;
      have.kind = "subscription";
      continue;
    }
    // Only subscriptions paid from accounts in this view: the charge behind the latest receipt that matched one, if any.
    const charged = s.hist.map((x) => txByReceipt.get(x.g)).filter(Boolean).at(-1);
    if (charged && !scopeRoles.includes(role(charged.a))) continue;
    const c1 = charged?.c1 && !notSpending.has(charged.c1) ? charged.c1 : s.hint?.c1 || "";
    const billish = ["RENT_AND_UTILITIES", "LOAN_PAYMENTS", "GOVERNMENT_AND_NON_PROFIT"].includes(c1) || /INSURANCE/.test(s.hint?.c2 || charged?.c2 || "");
    recurring.push({
      name: s.name, amount: r2(s.amount), kind: billish ? "bill" : "subscription", freq: s.freq, next: s.next, cat: pretty(c1), whose: charged && role(charged.a) === "joint" ? "joint" : "personal",
      key: `rc:${s.key}`, a: charged?.a, src: charged ? charged.src || charged.id : undefined,
      hist: s.hist.map((x) => ({ d: x.d, amt: r2(x.amt), id: txByReceipt.get(x.g)?.src || txByReceipt.get(x.g)?.id || `rc:${x.g}` })),
      ...(s.via ? { via: s.via } : {}), g: s.g, receipts: s.receipts, ...(s.rsub ? { rsub: 1 } : {}), fromEmail: 1,
    });
  }

  // ---- your marks, known yearly services, renewal notices, missed renewals ----
  const ov = raw.overrides || {};
  const STEP = { weekly: [0, 7], monthly: [1, 0], quarterly: [3, 0], annual: [12, 0] };
  const GRACE = { weekly: 2, monthly: 4, quarterly: 10, annual: 15 };
  const plusDays = (d, n) => new Date(new Date(`${d}T12:00:00`).getTime() + n * 864e5).toISOString().slice(0, 10);
  const stepFrom = (d, freq, k = 1) => (STEP[freq][0] ? addMonthsDay(d, STEP[freq][0] * k) : plusDays(d, 7 * k));
  // The first renewal on or after a few days ago.
  const roll = (d, freq) => {
    let n = d;
    for (let i = 0; i < 600 && n < plusDays(today, -3); i++) n = stepFrom(n, freq);
    return n;
  };
  const sameName = (a, b) => {
    const x = squashName(a),
      y = squashName(b);
    return !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 5 && (x.startsWith(y) || y.startsWith(x))));
  };
  const inRecurring = (id) => recurring.find((r) => r.hist.some((h) => h.id === id));
  // Charges you marked as repeating (Transactions → ↻).
  for (const [id, freq] of Object.entries(ov.subTx || {})) {
    if (!STEP[freq]) continue;
    const t = txs.find((x) => (x.src || x.id) === id);
    if (!t) continue;
    const have = inRecurring(id);
    if (have) {
      Object.assign(have, { freq, next: roll(stepFrom(have.hist.at(-1).d, freq), freq), marked: 1 });
      continue;
    }
    recurring.push({
      name: t.m || t.n, amount: r2(Math.abs(t.amt)), kind: ["RENT_AND_UTILITIES", "LOAN_PAYMENTS", "GOVERNMENT_AND_NON_PROFIT"].includes(t.c1) || /INSURANCE/.test(t.c2 || "") ? "bill" : "subscription", freq, next: roll(stepFrom(t.d, freq), freq), cat: pretty(t.c1), whose: role(t.a) === "joint" ? "joint" : "personal",
      key: `tx:${id}`, a: t.a, src: id, hist: [{ d: t.d, amt: r2(Math.abs(t.amt)), id }], marked: 1, ...(t.svc ? { via: t.svc } : {}), ...(t.rc?.g && !t.rc.inf ? { g: t.rc.g, receipts: 1 } : {}),
    });
  }
  // Subscriptions you added by hand.
  for (const m of ov.manualSubs || []) {
    if (!m?.name || !STEP[m.freq] || !m.next) continue;
    const next = roll(m.next, m.freq);
    recurring.push({
      name: m.name, amount: r2(+m.amount || 0), kind: m.kind === "bill" ? "bill" : "subscription", freq: m.freq, next, cat: m.cat || "Subscriptions", whose: m.whose === "joint" ? "joint" : "personal",
      key: `man:${m.id}`, hist: [{ d: m.since || stepFrom(next, m.freq, -1), amt: r2(+m.amount || 0), id: `man:${m.id}` }], manual: 1, manualId: m.id,
    });
  }
  // Services that usually bill yearly: one charge (or receipt) in the last 13 months is a likely yearly renewal.
  const yearSince = plusDays(today, -395);
  const likely = new Map();
  for (const t of sSpendClean) {
    if (t.d < yearSince || t.amt < 10 || t.p) continue;
    const text = `${t.m || ""} ${t.n || ""} ${(t.items || []).join(" ")} ${t.rc?.s || ""}`;
    if (!KNOWN_YEARLY.test(text) || inRecurring(t.src || t.id) || recurring.some((r) => sameName(r.name, t.m || t.n))) continue;
    const k = squashName(t.m || t.n);
    if (!likely.has(k) || likely.get(k).d < t.d) likely.set(k, { name: t.m || t.n, d: t.d, amt: t.amt, a: t.a, c1: t.c1, id: t.src || t.id, g: t.rc && !t.rc.inf ? t.rc.g : undefined, via: t.svc });
  }
  for (const r of raw.receipts?.receipts || []) {
    if (r.d < yearSince || r.amz || !(r.total >= 10) || txByReceipt.has(r.g)) continue;
    if (!KNOWN_YEARLY.test(`${r.m} ${r.s || ""} ${(r.items || []).map((x) => x.t).join(" ")}`) || recurring.some((x) => sameName(x.name, r.m))) continue;
    const k = squashName(r.m);
    if (!likely.has(k) || likely.get(k).d < r.d) likely.set(k, { name: r.m, d: r.d, amt: r.total, g: r.g, via: r.via, id: `rc:${r.g}` });
  }
  for (const [k, x] of likely) {
    const next = addMonthsDay(x.d, 12);
    if (daysBetween(next, today) > GRACE.annual) continue;
    if (x.a && !scopeRoles.includes(role(x.a))) continue;
    const bill = /registration|licensing|dmv|passport|global entry|precheck|clear/i.test(x.name);
    recurring.push({
      name: x.name, amount: r2(x.amt), kind: bill ? "bill" : "subscription", freq: "annual", next, cat: pretty(x.c1 || ""), whose: x.a && role(x.a) === "joint" ? "joint" : "personal",
      key: `yr:${k}`, a: x.a, src: x.a ? x.id : undefined, hist: [{ d: x.d, amt: r2(x.amt), id: x.id }], likely: 1, ...(x.via ? { via: x.via } : {}), ...(x.g ? { g: x.g, receipts: 1 } : {}),
    });
  }
  // Your corrections to what was found: another frequency, or not a subscription at all.
  const subFix = ov.subs || {};
  const hiddenSubs = [];
  // Ones you unsubscribed from: kept out of the lists, with a warning if a charge came after you cancelled.
  const cancelledSubs = [];
  const PER_Y = { weekly: 52, monthly: 12, quarterly: 4, annual: 1 };
  for (let i = recurring.length - 1; i >= 0; i--) {
    const r = recurring[i];
    if (r.manual || r.marked) r.confirmed = 1;
    const fix = subFix[r.key];
    if (!fix) continue;
    if (fix.label) r.label = fix.label;
    if (fix.ok || fix.kind || fix.freq || fix.label || fix.tag) r.confirmed = 1;
    if (fix.cancel) {
      const after = r.hist.filter((h) => h.d > fix.cancel);
      cancelledSubs.push({
        key: r.key, name: r.name, label: r.label, amount: r.amount, freq: r.freq, kind: r.kind, via: r.via, g: r.g, receipts: r.receipts, cancelledOn: fix.cancel,
        yearly: r2(r.amount * (PER_Y[r.freq] || (r.every ? 365 / r.every : 0))), ...(after.length ? { chargedAfter: after.at(-1) } : {}),
      });
      recurring.splice(i, 1);
      continue;
    }
    if (fix.off) {
      hiddenSubs.push({ key: r.key, name: r.name });
      recurring.splice(i, 1);
    } else if (STEP[fix.freq] && fix.freq !== r.freq) Object.assign(r, { freq: fix.freq, next: roll(stepFrom(r.hist.at(-1).d, fix.freq), fix.freq), fixed: 1 });
    if (fix.kind && recurring[i] === r) Object.assign(r, { kind: fix.kind, kindFixed: 1 });
  }
  // Tags (Streaming, Music, …): yours if you set one, else from the name.
  for (const r of recurring) {
    const t = subFix[r.key]?.tag;
    r.tag = t === "none" ? null : t || tagOf(`${r.label || ""} ${r.name}`);
    if (t) r.tagFixed = 1;
  }
  const lateCharges = cancelledSubs.filter((c) => c.chargedAfter);
  if (lateCharges.length)
    alerts.push({
      level: "warn",
      title: "Charged after you unsubscribed:",
      text: lateCharges.map((c) => `${c.label || c.name} ${money(c.chargedAfter.amt)} on ${c.chargedAfter.d} (cancelled ${c.cancelledOn})`).join("; ") + ". Check that the cancellation went through; see Spending → Subscription audit.",
    });
  // Renewal, trial-ending and price-change emails: the date and amount they name.
  const notes = (raw.notices?.notices || []).filter((n) => n.d >= plusDays(today, -400)).sort((a, b) => a.d.localeCompare(b.d));
  const loose = [];
  for (const n of notes) {
    const r = recurring.find((x) => sameName(x.name, n.m));
    if (r) {
      if (n.d < (r.hist.at(-1)?.d || "")) continue; // older than the latest charge
      r.notice = { kind: n.kind, d: n.d, g: n.g, ...(n.on ? { on: n.on } : {}), ...(n.amt ? { amt: n.amt } : {}), ...(n.s ? { s: n.s } : {}) };
      if (n.on && n.on >= plusDays(today, -3)) r.next = n.on;
      if ((n.kind === "price" || (n.kind === "renewal" && n.on && n.on >= today)) && n.amt && Math.abs(n.amt - r.amount) >= 0.01) r.newAmount = n.amt;
      continue;
    }
    if (n.on && n.on >= plusDays(today, -3) && n.on <= plusDays(today, 120)) loose.push(n);
  }
  // A renewal that should have shown up by now but hasn't.
  for (const r of recurring) r.missed = r.kind !== "reload" && GRACE[r.freq] && r.freq !== "weekly" && daysBetween(r.next, today) > GRACE[r.freq] ? 1 : 0;
  // ---- bills that may have switched servicers ----
  // A bill that didn't come (missed) or stopped, and a charge to a merchant you hadn't paid before, for about the same
  // amount, around when the bill was due: likely the same bill under a new servicer (a sold mortgage or loan, a
  // utility or insurer that changed names). You confirm it under Spending → Switched servicers, or pick the charge.
  const firstSeen = new Map();
  for (const t of recentSpend) {
    const k = rootOf(groupKey(t));
    if (!firstSeen.has(k) || firstSeen.get(k) > t.d) firstSeen.set(k, t.d);
  }
  const moveNo = raw.overrides?.moveNo || {};
  const inOther = new Map(); // charge id → the recurring entry it belongs to
  for (const r of recurring) for (const h of r.hist) inOther.set(h.id, r);
  const GROUP_KEY = (key) => !/^(rc|yr|tx|man|reload|notice):/.test(key);
  const switchCands = (r, loose) => {
    const last = r.hist.at(-1);
    const amts = r.hist.slice(-6).map((h) => h.amt);
    const mean = sum(amts) / amts.length;
    const sd = Math.sqrt(sum(amts.map((x) => (x - mean) ** 2)) / amts.length);
    const tol = loose ? Math.max(r.amount * 0.6, 10) : Math.max(r.amount * 0.15, 2 * sd, 3);
    const from = plusDays(r.next, loose ? -25 : -12);
    const to = loose ? today : plusDays(r.next, Math.min(45, (PERIOD[r.freq] || 30) / 2 + 10));
    const seenK = new Map();
    for (const t of recentSpend) {
      if (t.d <= last.d || t.d < from || t.d > to || t.d > today) continue;
      const k = rootOf(groupKey(t));
      if (k === r.key || moveOf.get(k) === r.key) continue;
      const diff = Math.abs(t.amt - r.amount);
      if (diff > tol) continue;
      // The new servicer is new: nothing paid to it before the old bill's last charge.
      const fresh = (firstSeen.get(k) || t.d) >= plusDays(last.d, -3);
      if (!loose && !fresh) continue;
      const other = inOther.get(t.src || t.id);
      if (!loose && other && other.key !== r.key && other.hist[0].d < last.d) continue;
      if (!loose && moveNo[`${r.key}|${k}`]) continue;
      const sameCat = !!r.c1 && r.c1 === t.c1;
      const score = diff / Math.max(r.amount, 1) + Math.abs(daysBetween(r.next, t.d)) / 30 + (sameCat ? 0 : 0.5) + (t.a === r.a ? 0 : 0.1) + (fresh ? 0 : 0.5);
      const c = { k, id: t.src || t.id, d: t.d, amt: r2(t.amt), name: t.m || t.n, a: acct.get(t.a) ? accountLabel(acct.get(t.a), cfg) : "", sameCat, score: Math.round(score * 1000) / 1000 };
      if (!seenK.has(k) || seenK.get(k).score > c.score) seenK.set(k, c);
    }
    return [...seenK.values()].sort((a, b) => a.score - b.score);
  };
  const switchable = [
    ...recurring.filter((r) => r.missed && (r.kind === "bill" || r.kind === "subscription") && GROUP_KEY(r.key)),
    ...ended.filter((e) => !subFix[e.key]?.off && !subFix[e.key]?.cancel && !moves[e.key]).map((e) => ({ ...e, label: subFix[e.key]?.label, stopped: 1 })),
  ];
  const switches = switchable
    .map((r) => {
      const best = switchCands(r, false)[0];
      const picks = switchCands(r, true).slice(0, 8);
      return {
        key: r.key, name: r.name, label: r.label, amount: r.amount, freq: r.freq, kind: r.kind, due: r.next, last: r.hist.at(-1).d, stopped: r.stopped ? 1 : 0,
        ...(best && best.score <= 0.6 ? { suggest: best } : {}), picks,
      };
    })
    .sort((a, b) => !!b.suggest - !!a.suggest || a.due.localeCompare(b.due));
  const switched = [...switchedBy.entries()].flatMap(([k, list]) => {
    const r = recurring.find((x) => x.key === k);
    return list.map((s) => ({ key: s.oldKey, bill: k, name: r?.label || r?.name || s.to, from: s.from, to: s.to, on: s.on }));
  });
  const sugg = switches.filter((s) => s.suggest);
  if (sugg.length)
    alerts.push({
      level: "info",
      title: `Bill${sugg.length > 1 ? "s" : ""} may have switched servicers:`,
      text: sugg.slice(0, 4).map((s) => `${s.label || s.name} → ${s.suggest.name} (${money(s.suggest.amt)} on ${s.suggest.d})`).join("; ") + ". Confirm under Spending → Switched servicers.",
    });

  // Upcoming renewals (60 days), missed ones, and notices about services not found yet.
  const horizon = plusDays(today, 60);
  const lastByName = new Map();
  for (const n of loose) lastByName.set(squashName(n.m), n);
  const renewals = [
    ...recurring
      .filter((r) => r.kind !== "reload" && STEP[r.freq] && r.freq !== "weekly" && (r.missed || (r.next >= plusDays(today, -3) && r.next <= horizon)))
      .map((r) => ({ name: r.name, d: r.next, amount: r.newAmount || r.amount, was: r.newAmount ? r.amount : undefined, freq: r.freq, kind: r.kind, kindFixed: r.kindFixed, fixed: r.fixed, manualId: r.manualId, label: r.label, tag: r.tag, key: r.key, via: r.via, g: r.g, receipts: r.receipts, missed: r.missed, likely: r.likely, manual: r.manual, marked: r.marked, fromEmail: r.fromEmail, notice: r.notice, ...(r.switched ? { wasName: r.switched.at(-1).from } : {}) })),
    ...[...lastByName.entries()]
      .map(([k, n]) => ({ n, key: `notice:${k}`, fix: subFix[`notice:${k}`] || {} }))
      .filter(({ n, key, fix }) => {
        if (fix.off) hiddenSubs.push({ key, name: n.m });
        if (fix.cancel) cancelledSubs.push({ key, name: n.m, label: fix.label, amount: n.amt || 0, freq: n.fq || "", kind: "subscription", cancelledOn: fix.cancel, yearly: r2((n.amt || 0) * (PER_Y[n.fq] || 0)) });
        return !fix.off && !fix.cancel;
      })
      .map(({ n, key, fix }) => ({ name: n.m, d: n.on, amount: n.amt || 0, freq: fix.freq || n.fq || "", kind: fix.kind || (n.kind === "trial" ? "trial" : "subscription"), ...(fix.label ? { label: fix.label } : {}), kindFixed: fix.kind ? 1 : 0, fixed: fix.freq ? 1 : 0, key, via: n.via, notice: { kind: n.kind, d: n.d, g: n.g, on: n.on, s: n.s }, onlyNotice: 1 })),
  ].sort((a, b) => b.missed - a.missed || a.d.localeCompare(b.d));
  // Alerts: yearly, quarterly and trial renewals within a week, and yearly or quarterly ones that didn't come.
  const soon = renewals.filter((x) => !x.missed && x.d >= today && x.d <= plusDays(today, 7) && (x.freq === "annual" || x.freq === "quarterly" || x.kind === "trial" || x.notice?.kind === "price"));
  const fmtD = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (soon.length)
    alerts.push({
      level: "info",
      title: `Renewing within a week:`,
      text: soon.slice(0, 5).map((x) => `${x.label || x.name} ${x.kind === "trial" ? "trial ends" : "renews"} ${fmtD(x.d)}${x.amount ? ` (${money(x.amount)}${x.was ? `, up from ${money(x.was)}` : ""})` : ""}`).join("; ") + (soon.length > 5 ? `; ${soon.length - 5} more under Spending → Upcoming renewals` : "") + ".",
    });
  const gone = renewals.filter((x) => x.missed && (x.freq === "annual" || x.freq === "quarterly"));
  if (gone.length)
    alerts.push({
      level: "warn",
      title: `Expected renewal${gone.length > 1 ? "s" : ""} didn't show up:`,
      text: gone.slice(0, 5).map((x) => `${x.label || x.name} (due ${fmtD(x.d)}, ${money(x.amount)})`).join("; ") + ". Canceled, moved to another card, or still to come? Mark it under Spending → Upcoming renewals.",
    });

  // ---- Accounts tab ----
  const allAccounts = visible.map((a) => ({
    id: a.id,
    name: accountLabel(a, cfg),
    institution: a.institution,
    type: typeOf(a),
    balance: r2(bankBalance(a)),
    balanceKind: { holdings: "investment value", own: "your number" }[balanceKind(a, cfg)] || balanceKind(a, cfg),
  }));
  const debts = (raw.debts || [])
    .filter((d) => acct.has(d.account) && roleOf(acct.get(d.account), cfg) !== "ignore")
    .map((d) => {
      const a = acct.get(d.account);
      return { name: accountLabel(a, cfg), institution: a.institution, balance: r2(a.current ?? 0), apr: d.apr, minPayment: d.minPayment, due: d.due };
    });
  for (const a of visible)
    if ((a.type === "credit" || a.type === "loan") && !debts.some((d) => d.name === accountLabel(a, cfg)) && (a.current ?? 0) > 0)
      debts.push({ name: accountLabel(a, cfg), institution: a.institution, balance: r2(a.current) });

  // ---- manual accounts and net worth ----
  const manualAccounts = (cfg.manual || []).map((m) => estimateManual(m, txs, today, raw.property?.[m.id]));
  const MANUAL_TYPE = { loan: "loan", credit: "credit", cash: "savings", investment: "brokerage", retirement: "retirement", property: "other", vehicle: "other", other: "other" };
  for (const m of manualAccounts) {
    allAccounts.push({ id: m.id, name: m.name, institution: m.institution || "Manual", type: MANUAL_TYPE[m.kind] || "other", balance: m.estBalance, balanceKind: m.valued ? "estimate" : "manual" });
    if (isDebtKind(m.kind))
      debts.push({ name: m.name, institution: m.institution || "Manual", balance: m.estBalance, apr: m.apr === "" ? null : m.apr, minPayment: m.paymentAmount || null, due: m.next, left: m.left, payoff: m.payoff });
  }
  const nw = netWorth({
    accounts: raw.accounts.filter((a) => !["ignore", "partner"].includes(roleOf(a, cfg))),
    manual: manualAccounts,
    balances: raw.balances || {},
    txs,
    accountType: typeOf,
    bal: bankBalance,
    overridden: (a) => !!cfg.roles[a.id]?.bal && cfg.roles[a.id].bal !== "auto",
    label: (a) => accountLabel(a, cfg),
    today,
  });

  // ---- cash on hand (Overview): the accounts picked in cfg.cashAccounts, else every personal and joint bank account ----
  const cash = cashOnHand({
    accounts: visible,
    manual: manualAccounts,
    balances: raw.balances || {},
    txs,
    cfg,
    role: (a) => roleOf(a, cfg),
    label: (a) => accountLabel(a, cfg),
    typeOf,
    bal: bankBalance,
    overridden: (a) => !!cfg.roles[a.id]?.bal && cfg.roles[a.id].bal !== "auto",
    today,
  });

  // ---- weekly summary, cash forecast, subscription audit, taxes, investments ----
  const extra = insights({
    cfg, today, txs, raw, role, acct, isBank, typeOf, bankBalance, label: (a) => accountLabel(a, cfg), pretty,
    spend: sSpendClean, pay, contract, other, youToJoint, partnerIn, paycheck, lastPay, recurring, unusual, moved, notSpending, manualAccounts,
  });
  alerts.push(...extra.alerts);

  // ---- Settings check: recent money into (and transfers out of) joint bank accounts, and how each was counted ----
  const since90 = cfg.checkSince === "ledger" ? `${firstKey}-01` : new Date(now.getTime() - 90 * 864e5).toISOString().slice(0, 10);
  const jointDeposits = txs
    .filter((t) => role(t.a) === "joint" && isBank(t.a) && t.d >= since90 && (t.amt < 0 || (t.c1 || "").startsWith("TRANSFER")))
    .sort((a, b) => b.d.localeCompare(a.d))
    .map((t) => {
      let counted = how.get(t.id);
      if (!counted) {
        if (t.amt < 0 && t.c1 === "INCOME") counted = "Joint income";
        else if (t.amt < 0 && !notSpending.has(t.c1) && !notSpending.has(t.c2)) counted = "Refund (lowers joint spending)";
        else counted = "Not counted";
      }
      return { d: t.d, amt: -t.amt, text: [t.n, t.m].filter(Boolean).join(" · "), cat: t.c2 || t.c1 || "", account: accountLabel(acct.get(t.a), cfg), counted };
    });

  // ---- assemble ----
  const N = cfg.names;
  const carryKey = cfg.carrySince === "none" ? "none" : cfg.carrySince || ledgerKeys[0];
  const avgLabel = avgKeys.length ? `${label(avgKeys[0])}–${label(avgKeys.at(-1))}` : "—";
  const synced = raw.syncedAt ? new Date(raw.syncedAt) : now;
  // Household spending (personal + joint) by detailed category for each complete month, for the Cost of living tab.
  const hhKeys = dataMonths.filter((k) => k < curKey).slice(1).slice(-24); // the first synced month may be partial
  const hhMap = new Map(hhKeys.map((k) => [k, {}]));
  const hhTop = {}; // category code -> merchant -> total over those months (the tab shows what's behind each row)
  for (const t of [...persSpend, ...jointSpend]) {
    const cats = hhMap.get(t.d.slice(0, 7));
    const c = t.c2 || t.c1 || "OTHER";
    if (!cats) continue;
    cats[c] = r2((cats[c] || 0) + t.amt);
    const m = (hhTop[c] ||= {});
    const n = t.m || t.n || "?";
    m[n] = (m[n] || 0) + t.amt;
  }
  // Loan payments the spending rules skip (a payment paired with the linked loan account counts as a transfer, and
  // some banks label it TRANSFER_OUT): mortgage, car and student loans are added back to their rows. The bank side
  // first; else the payments recorded on the loan account itself. Payments filed as "other loan" are re-filed by payee.
  const spentIds = new Set([...persSpend, ...jointSpend].map((t) => t.id));
  const LOAN_KINDS = [
    ["LOAN_PAYMENTS_MORTGAGE_PAYMENT", /mortgage|mtg\b|home ?loan|mr\.? ?cooper|rocket mortgage|loancare|dovenmuehle|cenlar|newrez|shellpoint|pennymac|freedom mortgage|lakeview loan|nationstar/i, /mortgage|home/i],
    ["LOAN_PAYMENTS_CAR_PAYMENT", /auto ?loan|car ?loan|auto ?pay(ment)? (loan|fin)|motors? (finance|acceptance|credit)|subaru|toyota (financial|motor credit)|honda financial|american honda|nissan (motor acceptance|infiniti)|hyundai (motor )?finance|kia (motors )?finance|ford (motor )?credit|gm financial|ally (auto|financial)|capital one auto|carmax auto|santander consumer|chrysler capital|tesla (finance|lease)|vw credit|bmw financial|mercedes-benz financial|lexus financial|mazda financial|westlake/i, /auto|car|vehicle/i],
    ["LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT", /student|nelnet|mohela|navient|aidvantage|edfinancial|great lakes|sallie mae|fedloan|dept of ed|department of education|earnest|sofi student/i, /student/i],
  ];
  const kindOf = (t) => (t.c2 === "LOAN_PAYMENTS_MORTGAGE_PAYMENT" || t.c2 === "LOAN_PAYMENTS_CAR_PAYMENT" || t.c2 === "LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT" ? t.c2 : LOAN_KINDS.find(([, re]) => re.test(`${t.n} ${t.m || ""}`))?.[0] || null);
  const loanAcctKind = (id) => {
    const a = acct.get(id);
    if (a?.type !== "loan") return null;
    return LOAN_KINDS.find(([, , re]) => re.test(`${a.subtype || ""} ${a.name || ""}`))?.[0] || null;
  };
  // Spending already filed as a generic loan payment, re-filed by payee.
  for (const t of [...persSpend, ...jointSpend]) {
    const cats = hhMap.get(t.d.slice(0, 7));
    const c = t.c2 || t.c1 || "OTHER";
    if (!cats || !/^LOAN_PAYMENTS(_OTHER_PAYMENT|_PERSONAL_LOAN_PAYMENT)?$/.test(c)) continue;
    const k = kindOf(t);
    if (!k || k === c) continue;
    cats[c] = r2(cats[c] - t.amt);
    cats[k] = r2((cats[k] || 0) + t.amt);
    const n = t.m || t.n || "?";
    hhTop[c][n] -= t.amt;
    (hhTop[k] ||= {})[n] = ((hhTop[k] ||= {})[n] || 0) + t.amt;
  }
  const loanAdded = [];
  for (const [kind] of LOAN_KINDS) {
    const bank = txs.filter((t) => t.amt > 0 && !spentIds.has(t.id) && ["personal", "joint"].includes(role(t.a)) && isBank(t.a) && t.c1 !== "INCOME" && !(t.c1 || "").startsWith("TRANSFER_IN") && kindOf(t) === kind);
    const spent = [...persSpend, ...jointSpend].some((t) => kindOf(t) === kind);
    const onLoan = txs.filter((t) => t.amt < 0 && loanAcctKind(t.a) === kind && role(t.a) !== "ignore" && !/interest|escrow refund|adjust|disburse/i.test(t.n || ""));
    const list = bank.length || spent ? bank.map((t) => ({ d: t.d, amt: t.amt, n: t.m || t.n })) : onLoan.map((t) => ({ d: t.d, amt: -t.amt, n: accountLabel(acct.get(t.a), cfg) }));
    if (list.length) loanAdded.push(kind);
    for (const t of list) {
      const cats = hhMap.get(t.d.slice(0, 7));
      if (!cats) continue;
      cats[kind] = r2((cats[kind] || 0) + t.amt);
      const m = (hhTop[kind] ||= {});
      m[t.n] = (m[t.n] || 0) + t.amt;
    }
  }
  const top = Object.fromEntries(Object.entries(hhTop).map(([c, m]) => [c, Object.entries(m).filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n, v]) => [n, r2(v)])]));
  const household = { months: hhKeys.map((k) => ({ key: k, cats: hhMap.get(k) })), top, loanAdded };

  return {
    version: 1,
    live: true,
    household,
    asOf: synced.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
    rate,
    owed,
    names: N,
    alerts,
    unusual,
    avgMonths: avgKeys.map(label),
    carrySince: carryKey === "none" ? "none" : label(carryKey),
    spread: +cfg.spread || 1,
    // Tax on contract pay: 15.3% self-employment tax on 92.35% of it, plus the income tax bracket (Taxes tab).
    contractTax: cfg.contractTax === false ? 0 : Math.round((0.9235 * 0.153 + (cfg.taxRate === undefined || cfg.taxRate === "" || cfg.taxRate === null ? 24 : +cfg.taxRate) / 100) * 1e4) / 1e4,
    extraToJoint: !!cfg.extraToJoint,
    personal,
    joint,
    next: {
      label: longMonth(planKey),
      pay: planPay,
      other: planKey === curKey ? r2(othM.get(curKey) || 0) : 0,
      toJoint: owed,
      // The partner's contributions expected in the target month: what they owe, or more if they've already paid more.
      partner: r2(Math.max(owed, sum(partnerIn.filter((x) => attr(x.d) === planKey && isContribution(x)).map((x) => x.amt)))),
      jointOther: planKey === curKey ? r2(jIncM.get(curKey) || 0) : 0,
      contract: r2(conM.get(planKey) || 0), // contract checks already deposited in the target month
      current: planKey === curKey,
      note: `Average: ${avgLabel} monthly average. Category projection: each category's ${avgLabel} average${oneOffNotes.length ? ", leaving out the one-offs listed under the category table" : ""}. ${N.employer} pay: ${planReceived ? `${money(planReceived)} received plus ` : ""}${paydaysIn(planKey, today)} more paycheck${paydaysIn(planKey, today) === 1 ? "" : "s"} of ${money(paycheck)}.${planKey === curKey ? "" : " Other income isn't counted ahead of time."}`,
    },
    categories: {
      months: avgKeys.map(label),
      current: label(curCatKey),
      sub: `${longMonth(curCatKey)} so far, against the ${avgLabel} average and the projection.`,
      rows: catRows,
      notes: [...oneOffNotes, "Personal and joint accounts together. Transfers between accounts (including yours to joint) and credit card payments are left out; loan payments count."],
    },
    accounts: {
      joint: bankList("joint"),
      personal: bankList("personal"),
      note: `Bank accounts only, as of the last sync. Personal costs include your ${money(owed)} joint contribution.`,
    },
    outlook: { label: `${longMonth(planKey).split(" ")[0]} outlook`, contributions: owed * 2 },
    investments: {
      sub: "Tracked separately from monthly expenses and emergency funds.",
      groups: invGroups,
      note: "",
    },
    contributions: { you: youRows, partner: partnerRows, upcoming },
    partnerOther,
    payForecast: paycheck
      ? [
          { value: money(paycheck), label: `${N.employer} paycheck (${cfg.payFrequency})` },
          { value: money(sum(curReceived.map((p) => p.amt))), label: `${longMonth(curKey).split(" ")[0]} so far (${curReceived.length} received)` },
          { value: money(planPay), label: `${longMonth(planKey).split(" ")[0]} expected` },
          { value: money(paycheck * (cfg.payFrequency === "biweekly" ? 26 : 52)), label: "Per year" },
        ]
      : [],
    sections: [],
    rules: rulesText(cfg, avgLabel),
    spending,
    recurring,
    renewals,
    hiddenSubs,
    cancelledSubs,
    switches,
    switched,
    allAccounts,
    debts,
    jointDeposits,
    manualAccounts,
    netWorth: nw,
    cash,
    weekly: extra.weekly,
    forecast: extra.forecast,
    subAudit: extra.subAudit,
    taxes: extra.taxes,
    invest: extra.investments,
    goalsBase: extra.goalsBase,
  };
}

function rulesText(cfg, avgLabel) {
  const N = cfg.names;
  const amt = (n) => money(+n || 0);
  return [
    "Numbers come from your linked banks through Plaid, synced every morning and whenever you press Sync now. All rules below are yours to change in Settings.",
    `Household ledger (drives the contract target): money coming in from ${N.employer} pay, ${N.partner}'s money into joint and other income, against every personal and joint expense. Your transfers to joint cancel out, so only real spending counts. What's left uncovered is the contract work.`,
    `Personal ledger (for reference): ${N.employer} pay, contract checks and other personal income, against personal spending plus your joint contribution.`,
    `Contract checks are deposits matching "${cfg.contractMatch}"${cfg.contractMultiple ? ` that are whole multiples of ${amt(cfg.rate)}` : ""}. Other deposits like that, and income such as dividends and interest, count as other personal income. Deposits under ${amt(cfg.minOther)} are left out.`,
    `Joint ledger: both contributions, everything from ${N.partnerShort.toLowerCase()} account net of transfers back, and joint income, against joint spending.`,
    `Each of you owes ${amt(cfg.owed)} every month, no matter what surplus came before. A payment first covers any past shortage, then the current month; anything left is extra. A payment on day ${cfg.cutoffDay} or later counts toward the following month.`,
    "Personal ledger: a shortfall must be made up, and a good month's surplus goes to emergency funds instead of covering later shortfalls. Joint ledger: surplus and shortfall net against each other as a running total.",
    `The target uses the category projection (the average without one-offs) of household spending, against expected ${N.employer} pay, ${N.partner}'s ${amt(cfg.owed)} contribution (more if already paid) and other income received so far. A household shortfall in past months must be made up; a surplus first goes toward it and the rest is savings. Contract checks already deposited in the target month come off what's left to bill.`,
    cfg.contractTax === false
      ? "The target is what you keep; tax on contract pay isn't added."
      : `The target includes tax on contract pay: 15.3% self-employment tax on 92.35% of it plus your ${cfg.taxRate ?? 24}% bracket (set on the Taxes tab), so it's what to bill. Past months in the ledger count contract checks as deposited; tax you pay later shows up as spending when it's paid.`,
    `Expected expenses use the ${avgLabel} average. Spending leaves out ${cfg.notSpending.map((c) => pretty(c).toLowerCase()).join(", ")}; loan payments count in full. Savings and investment accounts are tracked as savings, not expenses. Hours round up at ${amt(cfg.rate)}/h.`,
    `From day ${cfg.planNextFromDay} of a month, the target is for the next month.`,
  ];
}
