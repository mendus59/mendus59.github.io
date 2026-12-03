// Turns the synced Plaid data (accounts + transactions, from the finance sync workflow) and the owner's saved rules
// (private/finance_config) into the snapshot the dashboard draws. Runs in the browser, so a rule change shows at once.
// No numbers live in this file: the defaults below are placeholders until the owner saves Settings.

import { estimateManual, netWorth, isDebtKind } from "./networth.js";
import { categorize, EXCLUDED, processorOf } from "./categorize.js";
import { unusualCharges, balanceSwings } from "./outliers.js";
import { insights } from "./insights.js";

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
    if (twin) {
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

  // ---- categories (personal spending) ----
  const curCatKey = ledgerKeys.at(-1) && ledgerKeys.at(-1) >= curKey ? ledgerKeys.at(-1) : curKey;
  const catMap = new Map();
  const oneOffTotal = new Map();
  const oneOffNotes = [];
  for (const t of persSpend) {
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
      if (dk.slice(0, 7) === key && dk > lastPay.d && (!after || dk > after)) n++;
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
      .map((t) => ({ id: t.id, d: t.d, n: t.m || t.n, amt: t.amt, c: t.c1 || "", cat: t.c1 === EXCLUDED ? "Not spending" : pretty(t.c1), a: accountLabel(acct.get(t.a), cfg), via: t.via || "", items: t.items, p: !!t.p, u: oddWhy.get(t.id), ...(t.rc ? { rc: t.rc } : {}), ...(t.svc ? { svc: t.svc } : {}) }));
  spending.amazon = { ...fixed.amazon, orders: raw.amazon?.orders?.length || 0 };

  // Recurring: the same merchant charged at a steady interval over more than 30 days. Charges through PayPal, Apple and
  // other payment services go by the merchant their email receipt named; without one, by service and amount (so
  // PayPal's many different payments don't blur into one). An email receipt that reads like a subscription is enough
  // with two charges, or with one when it says how often it bills.
  const recurring = [];
  const groups = new Map();
  for (const t of sSpendClean.filter((t) => t.amt > 0 && !t.p && t.d >= addMonths(curKey, -13))) {
    // An Amazon charge matched to a single item (a channel subscription, Subscribe & Save) repeats by item, not by "Amazon".
    const svc = !t.rc && processorOf(t);
    const k =
      t.via === "amazon" && t.items?.length === 1
        ? `amazon:${t.items[0].toLowerCase()}`
        : svc
          ? `${svc.toLowerCase()} ${t.amt.toFixed(2)}`
          : (t.m || t.n || "").toLowerCase().replace(/[0-9#*]+/g, "").replace(/\s+/g, " ").trim();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const PERIOD = { weekly: 7, monthly: 30, quarterly: 91, annual: 365 };
  for (const [k, list] of groups) {
    list.sort((a, b) => a.d.localeCompare(b.d));
    const rsub = list.some((t) => t.rc?.sub);
    const rfq = list.findLast((t) => t.rc?.fq)?.rc.fq;
    const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    let freq = null;
    if (list.length >= 2) {
      const gaps = list.slice(1).map((t, i) => daysBetween(list[i].d, t.d));
      const g = med(gaps);
      freq = g >= 6 && g <= 8 ? "weekly" : g >= 25 && g <= 35 ? "monthly" : g >= 80 && g <= 100 ? "quarterly" : g >= 350 && g <= 380 ? "annual" : null;
      if (!freq && rsub && rfq && Math.abs(g - PERIOD[rfq]) <= PERIOD[rfq] * 0.3) freq = rfq;
      if (!freq || (!rsub && ((freq !== "annual" && list.length < 3) || daysBetween(list[0].d, list.at(-1).d) <= 30))) continue;
    } else if (rsub && rfq && rfq !== "weekly" && daysBetween(list[0].d, today) <= PERIOD[rfq] + 15) freq = rfq;
    else continue;
    const amt = med(list.map((t) => t.amt));
    if (list.slice(-3).some((t) => Math.abs(t.amt - amt) > amt * 0.25)) continue;
    const last = list.at(-1);
    const step = { weekly: 7, monthly: 0, annual: 0 }[freq];
    let next;
    if (freq === "monthly" || freq === "quarterly") next = addMonths(last.d.slice(0, 7), freq === "monthly" ? 1 : 3) + last.d.slice(7);
    else if (freq === "annual") next = String(+last.d.slice(0, 4) + 1) + last.d.slice(4);
    else next = new Date(new Date(`${last.d}T12:00:00`).getTime() + step * 864e5).toISOString().slice(0, 10);
    if (daysBetween(next, today) > (freq === "quarterly" ? 120 : 45)) continue; // stopped
    const billish = ["RENT_AND_UTILITIES", "LOAN_PAYMENTS", "GOVERNMENT_AND_NON_PROFIT"].includes(last.c1) || /INSURANCE/.test(last.c2 || "");
    const svc = last.svc || processorOf(last);
    const withRc = list.filter((t) => t.rc?.g && !t.rc.inf);
    const name = k.startsWith("amazon:") ? `${last.items[0]} (Amazon)` : !last.rc && svc ? `${svc} payment of ${money(last.amt)}` : last.m || last.n;
    recurring.push({
      name, amount: r2(last.amt), kind: billish ? "bill" : "subscription", freq, next, cat: pretty(last.c1), whose: role(last.a) === "joint" ? "joint" : "personal", key: k, a: last.a, src: last.src || last.id,
      hist: list.map((t) => ({ d: t.d, amt: r2(t.amt), id: t.src || t.id })),
      ...(svc ? { via: svc } : {}),
      ...(withRc.length ? { g: withRc.at(-1).rc.g, receipts: withRc.length } : {}),
      ...(rsub ? { rsub: 1 } : {}),
    });
  }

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
  return {
    version: 1,
    live: true,
    asOf: synced.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
    rate,
    owed,
    names: N,
    alerts,
    unusual,
    avgMonths: avgKeys.map(label),
    carrySince: carryKey === "none" ? "none" : label(carryKey),
    spread: +cfg.spread || 1,
    personal,
    joint,
    next: {
      label: longMonth(planKey),
      pay: planPay,
      other: planKey === curKey ? r2(othM.get(curKey) || 0) : 0,
      toJoint: owed,
      note: `Average: ${avgLabel} monthly average. Category projection: each category's ${avgLabel} average${oneOffNotes.length ? ", leaving out the one-offs listed under the category table" : ""}. ${N.employer} pay: ${planReceived ? `${money(planReceived)} received plus ` : ""}${paydaysIn(planKey, today)} more paycheck${paydaysIn(planKey, today) === 1 ? "" : "s"} of ${money(paycheck)}.${planKey === curKey ? "" : " Other income isn't counted ahead of time."}`,
    },
    categories: {
      months: avgKeys.map(label),
      current: label(curCatKey),
      sub: `${longMonth(curCatKey)} so far, against the ${avgLabel} average and the projection.`,
      rows: catRows,
      notes: [...oneOffNotes, "Personal accounts only. Transfers between accounts and credit card payments are left out; loan payments count."],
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
    allAccounts,
    debts,
    jointDeposits,
    manualAccounts,
    netWorth: nw,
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
    `Personal ledger: ${N.employer} pay, contract checks and other personal income, against personal spending plus your joint contribution. This drives the contract target.`,
    `Contract checks are deposits matching "${cfg.contractMatch}"${cfg.contractMultiple ? ` that are whole multiples of ${amt(cfg.rate)}` : ""}. Other deposits like that, and income such as dividends and interest, count as other personal income. Deposits under ${amt(cfg.minOther)} are left out.`,
    `Joint ledger: both contributions, everything from ${N.partnerShort.toLowerCase()} account net of transfers back, and joint income, against joint spending.`,
    `Each of you owes ${amt(cfg.owed)} every month, no matter what surplus came before. A payment first covers any past shortage, then the current month; anything left is extra. A payment on day ${cfg.cutoffDay} or later counts toward the following month.`,
    "Personal ledger: a shortfall must be made up, and a good month's surplus goes to emergency funds instead of covering later shortfalls. Joint ledger: surplus and shortfall net against each other as a running total.",
    `Expected expenses use the ${avgLabel} average. Spending leaves out ${cfg.notSpending.map((c) => pretty(c).toLowerCase()).join(", ")}; loan payments count in full. Savings and investment accounts are tracked as savings, not expenses. Hours round up at ${amt(cfg.rate)}/h.`,
    `From day ${cfg.planNextFromDay} of a month, the target is for the next month.`,
  ];
}
