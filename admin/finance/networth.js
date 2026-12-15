// Manual accounts (things Plaid can't reach, like some student loans, a car or a house) and net worth.
// Manual accounts live in the owner's rules (private/finance_config → manual). A loan's payments are found in the synced
// transactions by matching text, and its balance, payments left and payoff date are estimated from them.
// Net worth history comes from daily balances the sync records (private/fin_balances) and, before that, bank and card
// balances rebuilt from transactions.

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const sum = (a) => a.reduce((s, v) => s + v, 0);
const r2 = (n) => Math.round(n * 100) / 100;
const money = (n) =>
  (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (n) => {
  const a = Math.abs(n),
    s = n < 0 ? "−" : "";
  return a >= 1e6 ? `${s}$${(a / 1e6).toFixed(2)}M` : a >= 1000 ? `${s}$${Math.round(a / 1000)}k` : `${s}$${Math.round(a)}`;
};
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const days = (a, b) => (new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 864e5;
const addMonthsDay = (d, n) => {
  const [y, m, dd] = d.split("-").map(Number);
  const t = new Date(y, m - 1 + n, 1);
  const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(Math.min(dd, last)).padStart(2, "0")}`;
};
const fmtDate = (d) => (d ? `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}, ${d.slice(0, 4)}` : "—");
const fmtMonth = (d) => (d ? `${MON[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}` : "—");

export const MANUAL_KINDS = { loan: "Loan", credit: "Credit card", cash: "Cash", investment: "Investment", retirement: "Retirement", property: "House or property", vehicle: "Vehicle", other: "Other asset" };
export const isDebtKind = (k) => k === "loan" || k === "credit";

// Months to pay off balance b at monthly payment p and annual rate apr (%). null if the payment doesn't cover interest.
export function paymentsToPayOff(b, p, apr) {
  if (b <= 0) return 0;
  if (!(p > 0)) return null;
  const r = (+apr || 0) / 1200;
  if (r === 0) return Math.ceil(b / p);
  if (p <= b * r) return null;
  return Math.ceil(-Math.log(1 - (r * b) / p) / Math.log(1 + r));
}

// m: a manual account from the rules. txs: every synced transaction. Returns it with today's estimates.
// A vehicle loses a share of its value each year, plus a per-mile adjustment for driving more (or less) than average.
export const AVG_MILES = 12000;
export const PER_MILE = 0.1;
export function vehicleValue(m, day) {
  const base = +m.balance || 0;
  if (!base || !m.asOf) return base;
  const yrs = days(m.asOf, day) / 365.25;
  const r = (m.deprRate === undefined || m.deprRate === "" ? 15 : +m.deprRate) / 100;
  const miles = m.milesPerYear === undefined || m.milesPerYear === "" ? AVG_MILES : +m.milesPerYear;
  const v = base * Math.pow(1 - r, yrs) - (miles - AVG_MILES) * yrs * PER_MILE;
  return r2(Math.max(base * 0.1, v));
}
const autoVehicle = (m) => m.kind === "vehicle" && m.autoValue !== false && +m.balance > 0;

// valuation: the synced home value estimate for a property ({ address, value, low, high, at, history }), if any.
export function estimateManual(m, txs, today, valuation) {
  const asOf = m.asOf || today;
  const terms = String(m.match || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const payments = terms.length
    ? txs
        .filter((t) => t.amt > 0 && t.d > asOf && terms.some((x) => `${t.n || ""} ${t.m || ""}`.toLowerCase().includes(x)))
        .sort((a, b) => a.d.localeCompare(b.d))
        .map((t) => ({ d: t.d, amt: t.amt, text: t.m || t.n }))
    : [];
  let balance = +m.balance || 0;
  let interestPaid = 0;
  const valued = m.kind === "property" && m.autoValue !== false && valuation?.value && valuation.address === m.address ? valuation : null;
  if (valued) balance = valued.value;
  if (autoVehicle(m)) balance = vehicleValue(m, today);
  if (isDebtKind(m.kind)) {
    // Daily simple interest between payments (how most student loans work); each payment covers interest first.
    let last = asOf;
    for (const p of payments) {
      const interest = (balance * (+m.apr || 0)) / 100 * (days(last, p.d) / 365);
      interestPaid += Math.min(interest, p.amt);
      balance = Math.max(0, balance + interest - p.amt);
      last = p.d;
    }
    balance = r2(balance);
  }
  const payment = +m.payment || (payments.length ? payments.at(-1).amt : 0);
  const left = isDebtKind(m.kind)
    ? m.paymentsLeft
      ? Math.max(0, +m.paymentsLeft - payments.length)
      : paymentsToPayOff(balance, payment, m.apr)
    : null;
  const lastPay = payments.at(-1)?.d;
  const next = isDebtKind(m.kind) && balance > 0 ? (m.dueDay ? nextDue(today, +m.dueDay) : lastPay ? addMonthsDay(lastPay, 1) : addMonthsDay(asOf, 1)) : null;
  const payoff = left && next ? addMonthsDay(next, left - 1) : left === 0 ? today : null;
  const interestLeft = left && payment ? r2(Math.max(0, left * payment - balance)) : left === 0 ? 0 : null;
  return { ...m, estBalance: balance, valued, payments, paymentAmount: payment, left, next, payoff, interestLeft, interestPaid: r2(interestPaid) };
}

function nextDue(today, day) {
  const t = today.slice(0, 8) + String(Math.min(day, 28)).padStart(2, "0");
  return t > today ? t : addMonthsDay(t, 1);
}

// ---------- net worth ----------

// Liquid: can be spent within days without a penalty (cash, taxable brokerage). Retirement, property and other assets aren't.
const GROUPS = {
  cash: { name: "Cash", asset: true, liquid: true },
  investment: { name: "Investments", asset: true, liquid: true },
  retirement: { name: "Retirement", asset: true },
  property: { name: "Property & vehicles", asset: true },
  other: { name: "Other assets", asset: true },
  credit: { name: "Credit cards", asset: false },
  loan: { name: "Loans", asset: false },
};

function groupOf(a, accountType) {
  const t = accountType(a);
  if (t === "checking" || t === "savings") return "cash";
  if (t === "brokerage") return "investment";
  if (t === "retirement") return "retirement";
  if (t === "credit") return "credit";
  if (t === "loan") return "loan";
  return "other";
}

// accounts: synced accounts already filtered to the ones that count. manual: estimated manual accounts.
// balances: { "YYYY-MM-DD": { accountId: balance } } recorded by the sync. txs: synced transactions.
export function netWorth({ accounts, manual, balances, txs, accountType, label, today, bal, overridden = () => false }) {
  bal ??= (a) => (a.type === "depository" ? (a.available ?? a.current ?? 0) : (a.current ?? 0));
  const lines = [
    ...accounts.map((a) => ({ name: label(a), group: groupOf(a, accountType), value: bal(a), id: a.id, synced: true })),
    ...manual.map((m) => ({ name: m.name, group: m.kind === "vehicle" ? "property" : m.kind === "property" || m.kind === "other" ? m.kind : m.kind === "loan" || m.kind === "credit" || m.kind === "cash" || m.kind === "investment" || m.kind === "retirement" ? m.kind : "other", value: m.estBalance, manual: m })),
  ];
  const signed = (l) => (GROUPS[l.group].asset ? l.value : -Math.abs(l.value));
  const assets = r2(sum(lines.filter((l) => GROUPS[l.group].asset).map((l) => l.value)));
  const liabilities = r2(sum(lines.filter((l) => !GROUPS[l.group].asset).map((l) => Math.abs(l.value))));
  const liquid = r2(sum(lines.filter((l) => GROUPS[l.group].liquid).map((l) => l.value)));
  const groups = Object.entries(GROUPS)
    .map(([k, g]) => ({ key: k, name: g.name, asset: g.asset, liquid: !!g.liquid, value: r2(sum(lines.filter((l) => l.group === k).map((l) => Math.abs(l.value)))), lines: lines.filter((l) => l.group === k) }))
    .filter((g) => g.value);

  // ---- history: month ends, plus recorded days ----
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const recordedDays = Object.keys(balances || {}).sort();
  const firstRecorded = recordedDays[0];
  const tx = txs.filter((t) => byId.has(t.a) && !t.p);
  const flowAfter = new Map(); // accountId -> sorted txs for rebuilding
  for (const t of tx) (flowAfter.get(t.a) || flowAfter.set(t.a, []).get(t.a)).push(t);
  const months = [];
  const earliestTx = tx.map((t) => t.d).sort()[0];
  if (earliestTx) {
    let k = earliestTx.slice(0, 7);
    const cur = today.slice(0, 7);
    while (k < cur) {
      months.push(k);
      const [y, m] = k.split("-").map(Number);
      const n = new Date(y, m, 1);
      k = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}`;
    }
  }
  const valueAt = (a, day) => {
    // Recorded on or before that day? Use it. Else rebuild a bank or card balance from the transactions after it.
    // An account whose balance is overridden in Settings skips the recorded values, which used the automatic balance.
    if (day >= today) return bal(a);
    const rec = overridden(a) ? null : recordedDays.filter((d) => d <= day && balances[d][a.id] != null).at(-1);
    if (rec) return balances[rec][a.id];
    const g = groupOf(a, accountType);
    const later = (flowAfter.get(a.id) || []).filter((t) => t.d > day);
    if (g === "cash") return bal(a) + sum(later.map((t) => t.amt));
    if (g === "credit" || (g === "loan" && later.length)) return bal(a) - sum(later.map((t) => t.amt));
    const first = overridden(a) ? null : recordedDays.find((d) => balances[d][a.id] != null);
    return first ? balances[first][a.id] : bal(a);
  };
  const manualAt = (m, day) => {
    if (m.valued) {
      // The estimate in effect on that day: the latest one before it, else the first one.
      const h = m.valued.history || [];
      return (h.filter((x) => x.d <= day).at(-1) || h[0])?.value ?? m.estBalance;
    }
    if (autoVehicle(m)) return vehicleValue(m, day < today ? day : today);
    if (!isDebtKind(m.kind)) return +m.balance || 0;
    if (day >= today) return m.estBalance;
    // Add back payments made after that day (rough: ignores interest).
    return m.estBalance + sum(m.payments.filter((p) => p.d > day).map((p) => p.amt));
  };
  const point = (day) => {
    let as = 0,
      li = 0;
    for (const a of accounts) {
      const v = valueAt(a, day),
        g = groupOf(a, accountType);
      if (GROUPS[g].asset) as += v;
      else li += Math.abs(v);
    }
    for (const m of manual) {
      const v = manualAt(m, day);
      if (isDebtKind(m.kind)) li += Math.abs(v);
      else as += v;
    }
    return { day, assets: r2(as), liabilities: r2(li), total: r2(as - li) };
  };
  const monthEnd = (k) => {
    const [y, m] = k.split("-").map(Number);
    return `${k}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
  };
  const history = [...months.slice(-24).map((k) => ({ ...point(monthEnd(k)), key: k })), { ...point(today), key: today.slice(0, 7), today: true }];
  const out = { assets, liabilities, liquid, illiquid: r2(assets - liquid), total: r2(assets - liabilities), groups, history, firstRecorded, rebuilt: !!months.length && (!firstRecorded || firstRecorded > monthEnd(months[0])), signed };
  // Inputs for the daily series (netWorthSeries), kept off the enumerable fields.
  Object.defineProperty(out, "inputs", { value: { accounts, manual, balances: balances || {}, tx, accountType, bal, overridden, label, today, manualAt } });
  return out;
}

// ---------- daily series ----------

const addDay = (d, n) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
export const NW_GROUPS = GROUPS;

// Every day from the oldest data (about three years at most) to today, with each group's value that day,
// plus money in and out (moves between your own counted accounts cancel) and the transactions behind them.
// inv: optional Map(accountId → Map(day → value)) of investment values rebuilt from holdings and prices.
export function netWorthSeries(nw, inv = null) {
  const I = nw?.inputs;
  if (!I) return null;
  const { accounts, manual, balances, tx, accountType, bal, overridden, label, today, manualAt } = I;
  const recordedDays = Object.keys(balances).sort();
  let start = [tx.map((t) => t.d).sort()[0], recordedDays[0]].filter(Boolean).sort()[0] || today;
  for (const m of inv?.values() || []) for (const d of m.keys()) if (d < start) start = d;
  const floor = addDay(today, -1100);
  if (start < floor) start = floor;
  const dayList = [];
  for (let d = start; d <= today; d = addDay(d, 1)) dayList.push(d);
  const n = dayList.length;
  const G = Object.keys(GROUPS);
  const vals = Object.fromEntries(G.map((k) => [k, new Float64Array(n)]));
  const byAcct = new Map();
  for (const t of tx) (byAcct.get(t.a) || byAcct.set(t.a, []).get(t.a)).push(t);

  for (const a of accounts) {
    const g = groupOf(a, accountType);
    const recs = overridden(a) ? [] : recordedDays.filter((d) => balances[d][a.id] != null);
    const list = (byAcct.get(a.id) || []).slice().sort((x, y) => y.d.localeCompare(x.d)); // newest first
    // Rebuilt days walk back from the first recorded balance (so the line doesn't jump there), else from today's.
    const anchorDay = recs[0] || today;
    const anchorVal = recs[0] ? +balances[recs[0]][a.id] : bal(a);
    const afterAnchor = sum(list.filter((t) => t.d > anchorDay).map((t) => t.amt));
    const est = inv?.get(a.id);
    let estRatio = 1,
      estFirst = null;
    if (est?.size) {
      const ks = [...est.keys()].sort();
      estFirst = est.get(ks[0]);
      const e0 = recs[0] ? est.get(recs[0]) : est.get(ks.at(-1));
      if (recs[0] && e0 > 0) estRatio = Math.min(2, Math.max(0.5, anchorVal / e0));
    }
    let later = 0,
      ptr = 0,
      rp = recs.length - 1;
    for (let i = n - 1; i >= 0; i--) {
      const day = dayList[i];
      while (ptr < list.length && list[ptr].d > day) later += list[ptr++].amt;
      let v;
      if (day >= today) v = bal(a);
      else {
        while (rp >= 0 && recs[rp] > day) rp--;
        if (rp >= 0) v = +balances[recs[rp]][a.id];
        else if (g === "cash") v = anchorVal + (later - afterAnchor);
        else if (g === "credit" || (g === "loan" && list.length)) v = anchorVal - (later - afterAnchor);
        else if (est?.size) v = (est.get(day) ?? estFirst) * estRatio;
        else v = anchorVal;
      }
      vals[g][i] += GROUPS[g].asset ? v : Math.abs(v);
    }
  }
  for (const m of manual) {
    const g = m.kind === "vehicle" ? "property" : GROUPS[m.kind] ? m.kind : "other";
    for (let i = 0; i < n; i++) vals[g][i] += Math.abs(manualAt(m, dayList[i]));
  }

  // ---- money in and out ----
  // A move between two counted accounts (card payment, savings to checking): same amount, opposite signs,
  // within four days. Payments to a manual loan only move money to a debt, so they're kept apart too.
  const ids = new Set(accounts.map((a) => a.id));
  const groupById = new Map(accounts.map((a) => [a.id, groupOf(a, accountType)]));
  const nameById = new Map(accounts.map((a) => [a.id, label(a)]));
  const pool = tx.filter((t) => ids.has(t.a) && t.d >= start).sort((x, y) => x.d.localeCompare(y.d) || x.amt - y.amt);
  const paired = new Set();
  const byCents = new Map();
  for (const t of pool) {
    const c = Math.round(Math.abs(t.amt) * 100);
    (byCents.get(c) || byCents.set(c, []).get(c)).push(t);
  }
  for (const t of pool) {
    if (paired.has(t) || !t.amt) continue;
    const twin = byCents.get(Math.round(Math.abs(t.amt) * 100)).find((o) => o !== t && !paired.has(o) && o.a !== t.a && Math.sign(o.amt) === -Math.sign(t.amt) && Math.abs(days(t.d, o.d)) <= 4);
    if (twin) paired.add(t).add(twin);
  }
  const loanPay = new Set();
  for (const m of manual)
    if (isDebtKind(m.kind))
      for (const p of m.payments || []) {
        const t = pool.find((x) => !paired.has(x) && !loanPay.has(x) && x.d === p.d && Math.abs(x.amt - p.amt) < 0.005);
        if (t) loanPay.add(t);
      }
  const inflow = new Float64Array(n),
    outflow = new Float64Array(n),
    toDebt = new Float64Array(n);
  const idx = new Map(dayList.map((d, i) => [d, i]));
  const events = [];
  for (const t of pool) {
    const i = idx.get(t.d);
    if (i == null || paired.has(t)) continue;
    if (loanPay.has(t)) {
      toDebt[i] += t.amt;
      continue;
    }
    if (t.amt < 0) inflow[i] += -t.amt;
    else outflow[i] += t.amt;
    events.push({ d: t.d, i, amt: -t.amt, name: t.m || t.n || "Transaction", acct: nameById.get(t.a) || "", card: groupById.get(t.a) === "credit" });
  }
  // Routine ones (pay, rent, the same bill every month) aren't "big transactions": same payee and about the same
  // amount at least three times.
  const norm = (e) => e.name.toLowerCase().replace(/[0-9#*]+/g, "").replace(/\s+/g, " ").trim();
  const seen = new Map();
  for (const e of events) (seen.get(norm(e)) || seen.set(norm(e), []).get(norm(e))).push(e.amt);
  for (const e of events) e.routine = seen.get(norm(e)).filter((a) => Math.sign(a) === Math.sign(e.amt) && Math.abs(a - e.amt) <= Math.abs(e.amt) * 0.15).length >= 3;
  const pts = dayList.map((d, i) => {
    const g = Object.fromEntries(G.map((k) => [k, r2(vals[k][i])]));
    const assets = g.cash + g.investment + g.retirement + g.property + g.other;
    const debts = g.credit + g.loan;
    return { d, g, assets: r2(assets), debts: r2(debts), total: r2(assets - debts), liquid: r2(g.cash + g.investment - debts), cash: g.cash, in: r2(inflow[i]), out: r2(outflow[i]), toDebt: r2(toDebt[i]), rec: !!recordedDays[0] && d >= recordedDays[0] };
  });
  return { pts, events, recordedFrom: recordedDays[0] || null, invRebuilt: !!inv?.size };
}

// ---------- Net worth tab ----------

const NW_RANGES = [
  ["1m", "1 month", 1],
  ["3m", "3 months", 3],
  ["6m", "6 months", 6],
  ["ytd", "Year to date", 0],
  ["1y", "1 year", 12],
  ["2y", "2 years", 24],
  ["all", "All", 999],
];
const NW_VIEWS = [
  ["total", "Net worth"],
  ["stack", "Breakdown: cash, investments, property, debts"],
  ["split", "Assets vs. debts"],
  ["liquid", "Liquid net worth"],
  ["cash", "Cash on hand"],
];
// Four identity colors (fixed order) for the breakdown; debts sit below zero.
const STACK = [
  { key: "cash", name: "Cash", cls: "s1", of: (g) => g.cash },
  { key: "inv", name: "Investments & retirement", cls: "s3", of: (g) => g.investment + g.retirement },
  { key: "prop", name: "Property & other", cls: "s4", of: (g) => g.property + g.other },
  { key: "debt", name: "Debts", cls: "s2", of: (g) => -(g.credit + g.loan) },
];
const fmtDayShort = (d) => `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}, ${d.slice(0, 4)}`;
const signedMoney = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");

// Investment and retirement values rebuilt from holdings × daily closes (loaded once per snapshot).
const invCache = new WeakMap();
async function investmentValues(nw) {
  if (invCache.has(nw)) return invCache.get(nw);
  const job = (async () => {
    const { holdingsData, buildPerformance } = await import("./investments.js");
    const data = await holdingsData();
    const doc = data.doc;
    if (!doc?.holdings?.length) return null;
    const I = nw.inputs;
    const want = I.accounts.filter((a) => ["investment", "retirement"].includes(groupOf(a, I.accountType))).map((a) => a.id);
    const out = new Map();
    const from = addDay(I.today, -730);
    for (const id of want) {
      if (!doc.holdings.some((h) => h.a === id)) continue;
      const perf = buildPerformance({ holdings: doc.holdings, tx: doc.tx || [], prices: data.prices, hist: {}, balances: {}, accts: new Set([id]), from, to: I.today });
      out.set(id, new Map(perf.series.map((p) => [p.d, p.v])));
    }
    return out.size ? out : null;
  })().catch((e) => (console.warn("net worth: investment rebuild skipped", e), null));
  invCache.set(nw, job);
  return job;
}

export function renderNetWorth(root, snap, tooltipAttrs, prefs = {}, setPrefs = null) {
  const nw = snap.netWorth;
  if (!nw) {
    root.innerHTML = `<div class="panel"><p class="muted">No accounts yet. Link a bank or add a manual account in Settings.</p></div>`;
    return;
  }
  const loans = (snap.manualAccounts || []).filter((m) => isDebtKind(m.kind));
  const P = { nwRange: "6m", nwView: "total", nwFlows: true, nwBig: true, nwZero: false, ...prefs };
  const set = (p) => (setPrefs ? setPrefs(p) : (Object.assign(prefs, p), renderNetWorth(root, snap, tooltipAttrs, prefs, setPrefs)));
  const sel = (id, opts, v) => `<select id="${id}">${opts.map(([k, t]) => `<option value="${k}"${k === v ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
  const chk = (id, on, text) => `<label class="viz-inline"><input type="checkbox" id="${id}"${on ? " checked" : ""}> ${esc(text)}</label>`;

  root.innerHTML = `
  <div class="panel">
    <h2 class="fin-h">Net worth</h2>
    <div class="fin-big">${money(nw.total)}</div>
    <p class="muted fin-sub">${money(nw.assets)} in assets − ${money(nw.liabilities)} in debts</p>
    <div class="fin-tiles nw-tiles">
      <div class="fin-tile"><b>${money(nw.liquid)}</b><span>Liquid assets: cash and investments</span></div>
      <div class="fin-tile"><b>${money(nw.illiquid)}</b><span>Illiquid assets: retirement, property and other</span></div>
      <div class="fin-tile"><b class="${nw.liquid - nw.liabilities < 0 ? "neg" : ""}">${money(nw.liquid - nw.liabilities)}</b><span>Liquid net worth: liquid assets − all debts</span></div>
    </div>
  </div>

  <div class="panel" id="nwTrend">
    <h2 class="fin-h">Over time</h2>
    <div class="viz-filters">
      <label>Range${sel("nwRange", NW_RANGES, P.nwRange)}</label>
      <label>Show${sel("nwView", NW_VIEWS, P.nwView)}</label>
      <div class="viz-opts">${chk("nwFlows", P.nwFlows, "Money in & out")}${chk("nwBig", P.nwBig, "Mark big transactions")}${chk("nwZero", P.nwZero, "Start axis at $0")}</div>
    </div>
    <div class="fin-tiles fin-gap" id="nwRangeTiles"></div>
    <div class="viz-box" id="nwChart"></div>
    <div class="viz-legend" id="nwLegend"></div>
    <div class="viz-box" id="nwFlowChart"></div>
    <div id="nwBigList"></div>
    <p class="fin-note" id="nwNote"></p>
  </div>

  <div class="fin-two fin-two-flush">
    <div class="panel">
      <h2 class="fin-h">Assets · ${money(nw.assets)}</h2>
      <div class="fin-scroll"><table class="viz-tbl" id="nwAssets"></table></div>
    </div>
    <div class="panel">
      <h2 class="fin-h">Debts · ${money(nw.liabilities)}</h2>
      <div class="fin-scroll"><table class="viz-tbl" id="nwDebts"></table></div>
    </div>
  </div>

  <div class="panel">
    <h2 class="fin-h">Loan payoff</h2>
    ${
      loans.length
        ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>Loan</th><th>Balance today (est.)</th><th>Rate</th><th>Payment</th><th>Payments left</th><th>Paid off</th><th>Interest left (est.)</th></tr>${loans
            .map(
              (m) =>
                `<tr><td>${esc(m.name)}<br><span class="muted">${m.payments.length} payment${m.payments.length === 1 ? "" : "s"} matched since ${esc(fmtDate(m.asOf))}</span></td><td>${money(m.estBalance)}</td><td>${m.apr != null && m.apr !== "" ? `${m.apr}%` : "—"}</td><td>${m.paymentAmount ? money(m.paymentAmount) : "—"}</td><td>${m.left == null ? '<span class="neg">payment doesn\'t cover interest</span>' : m.left}</td><td>${esc(fmtMonth(m.payoff))}</td><td>${m.interestLeft == null ? "—" : money(m.interestLeft)}</td></tr>`,
            )
            .join("")}</table></div>
          <p class="fin-note">Estimated from the balance you entered, your rate, and the payments found in your transactions since then (interest accrues daily between payments). Update the balance in Settings now and then to keep it exact.</p>`
        : `<p class="muted">Add a loan under Settings → Manual accounts to see its payoff date here.</p>`
    }
  </div>`;

  // Groups as horizontal bars.
  const table = (asset) => {
    const gs = nw.groups.filter((g) => g.asset === asset).sort((a, b) => (b.liquid ? 1 : 0) - (a.liquid ? 1 : 0));
    const max = Math.max(1, ...gs.map((g) => g.value));
    return gs.length
      ? gs
          .map(
            (g) =>
              `<tr class="sec"><td colspan="2">${esc(g.name)}${asset ? ` · ${g.liquid ? "liquid" : "illiquid"}` : ""}</td><td>${money(g.value)}</td></tr>` +
              g.lines
                .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
                .map(
                  (l) =>
                    `<tr><td>${esc(l.name)}${l.manual ? ' <span class="fin-pill">manual</span>' : ""}</td><td class="viz-barcell"><svg viewBox="0 0 100 10" preserveAspectRatio="none" class="viz-hbar"><rect class="${asset ? "s1" : "s2"}" width="${Math.max(0.5, (Math.abs(l.value) / max) * 100)}" height="10" rx="1.5" ${tooltipAttrs(money(Math.abs(l.value)), l.name)}/></svg></td><td>${money(Math.abs(l.value))}</td></tr>`,
                )
                .join(""),
          )
          .join("")
      : `<tr><td class="muted">None.</td></tr>`;
  };
  root.querySelector("#nwAssets").innerHTML = table(true);
  root.querySelector("#nwDebts").innerHTML = table(false);

  const $ = (id) => root.querySelector(`#${id}`);
  $("nwRange").onchange = (e) => set({ nwRange: e.target.value });
  $("nwView").onchange = (e) => set({ nwView: e.target.value });
  $("nwFlows").onchange = (e) => set({ nwFlows: e.target.checked });
  $("nwBig").onchange = (e) => set({ nwBig: e.target.checked });
  $("nwZero").onchange = (e) => set({ nwZero: e.target.checked });

  const draw = (inv) => {
    const S = netWorthSeries(nw, inv);
    if (!S || !$("nwChart")) return;
    drawTrend(root, S, P, tooltipAttrs, nw.inputs.today);
  };
  draw(null);
  investmentValues(nw).then((inv) => inv && root.isConnected && $("nwChart") && draw(inv));
}

function rangeStart(key, today) {
  if (key === "ytd") return `${+today.slice(0, 4) - 1}-12-31`;
  const m = (NW_RANGES.find(([k]) => k === key) || NW_RANGES[2])[2];
  if (m >= 999) return "0000-00-00";
  return addMonthsDay(today, -m);
}

function drawTrend(root, S, P, tip, today) {
  const $ = (id) => root.querySelector(`#${id}`);
  const from = rangeStart(P.nwRange, today);
  let pts = S.pts.filter((p) => p.d >= from);
  if (pts.length < 2) pts = S.pts.slice(-2);
  const view = NW_VIEWS.some(([k]) => k === P.nwView) ? P.nwView : "total";
  const key = view === "liquid" ? "liquid" : view === "cash" ? "cash" : "total";
  const first = pts[0],
    last = pts.at(-1);
  // Money in and out after the first day (the first day's balance already includes that day).
  const span = pts.slice(1);
  const inn = sum(span.map((p) => p.in)),
    out = sum(span.map((p) => p.out)),
    toDebt = sum(span.map((p) => p.toDebt));
  const change = last[key] - first[key];
  const other = change - (inn - out);
  const rangeName = (NW_RANGES.find(([k]) => k === P.nwRange) || NW_RANGES[2])[1].toLowerCase();
  const label = { total: "Net worth", liquid: "Liquid net worth", cash: "Cash" }[key];
  // High and low within the range shows swings the endpoints hide.
  const hi = pts.reduce((a, p) => (p[key] > a[key] ? p : a), first),
    lo = pts.reduce((a, p) => (p[key] < a[key] ? p : a), first);
  const t = (v, l, c = "") => `<div class="fin-tile"><b class="${c}">${v}</b><span>${l}</span></div>`;
  const cl = (n) => (n > 0.5 ? "pos" : n < -0.5 ? "neg" : "");
  $("nwRangeTiles").innerHTML = [
    t(signedMoney(change), `${label} change, ${esc(rangeName)} (${money0(first[key])} → ${money0(last[key])})`, cl(change)),
    t(money0(inn), "Money in: pay, deposits, refunds"),
    t(money0(out), `Money out: spending and bills${toDebt ? ` (plus ${money0(toDebt)} paid to manual loans)` : ""}`),
    t(signedMoney(other), key === "cash" ? "Other: transfers to or from investments, savings you don't count" : "Everything else: market moves, home value, loan paydown, interest", cl(other)),
    t(`${money0(lo[key])} – ${money0(hi[key])}`, `Low (${esc(fmtDayShort(lo.d))}) to high (${esc(fmtDayShort(hi.d))})`),
  ].join("");

  // Legend.
  const legend =
    view === "stack"
      ? STACK.map((s) => `<span><i class="key ${s.cls}"></i>${s.name}</span>`).join("") + `<span><i class="key key-line"></i>Net worth</span>`
      : view === "split"
        ? `<span><i class="key s1"></i>Assets</span><span><i class="key s2"></i>Debts</span>`
        : "";
  const marks = P.nwBig ? `<span><i class="key nw-up"></i>Big deposit</span><span><i class="key nw-down"></i>Big expense</span>` : "";
  const est = S.recordedFrom && first.d < S.recordedFrom ? `<span><i class="key nw-key-est"></i>Rebuilt (estimate)</span>` : !S.recordedFrom ? `<span><i class="key nw-key-est"></i>Rebuilt (estimate)</span>` : "";
  $("nwLegend").innerHTML = legend + marks + est;

  // Big transactions in range: the largest ones, at least $250 and 1% of the range's typical size.
  const scale = Math.max(...pts.map((p) => Math.abs(p[key])), 1);
  const minAmt = Math.max(250, scale * 0.005);
  const big = P.nwBig ? S.events.filter((e) => !e.routine && e.d > first.d && Math.abs(e.amt) >= minAmt).sort((a, b) => Math.abs(b.amt) - Math.abs(a.amt)).slice(0, 12) : [];

  mainChart($("nwChart"), pts, { view, key, zero: P.nwZero, big, tip });
  if (P.nwFlows) flowChart($("nwFlowChart"), pts, tip);
  else $("nwFlowChart").innerHTML = "";
  $("nwBigList").innerHTML = big.length
    ? `<h3>Biggest one-off transactions, ${esc(rangeName)}</h3><p class="fin-note">Pay and other repeating amounts are left out.</p><div class="fin-scroll"><table class="viz-tbl"><tr><th>Date</th><th>What</th><th>Account</th><th>Amount</th></tr>${big
        .slice()
        .sort((a, b) => b.d.localeCompare(a.d))
        .map((e) => `<tr><td>${esc(fmtDayShort(e.d))}</td><td>${esc(e.name)}</td><td>${esc(e.acct)}</td><td class="${e.amt > 0 ? "pos" : ""}">${signedMoney(e.amt)}</td></tr>`)
        .join("")}</table></div>`
    : "";
  $("nwNote").innerHTML = [
    "One point per day.",
    S.recordedFrom ? `From ${esc(fmtDate(S.recordedFrom))} on, balances are what the daily sync recorded.` : "",
    `Earlier bank and card balances are rebuilt from your transactions${S.invRebuilt ? "; investment and retirement accounts from today's holdings, their trades and each day's closing price" : "; investment and retirement accounts are held at their first known value"}, so those days are estimates.`,
    "Money moved between two of your counted accounts (card payments, savings to checking) is left out of money in and out, since it doesn't change net worth.",
  ]
    .filter(Boolean)
    .join(" ");
}

function axis(lo, hi, zero) {
  if (zero) (lo = Math.min(0, lo)), (hi = Math.max(0, hi));
  if (hi === lo) (hi += 1), (lo -= 1);
  const pad = zero ? 0 : (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const step = niceStep((hi - lo) / 4);
  return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
}

function xTicks(pts, x, W, padL, H) {
  let g = "";
  const firsts = pts.map((p, i) => [p.d, i]).filter(([d], i) => d.endsWith("-01") || (pts.length <= 45 && (i % 7 === 0 || i === pts.length - 1)));
  const every = Math.max(1, Math.ceil(firsts.length / Math.max(1, Math.floor((W - padL) / 60))));
  firsts.forEach(([d, i], j) => {
    if (j % every) return;
    const m = +d.slice(5, 7);
    const txt = pts.length <= 45 ? `${MON[m - 1]} ${+d.slice(8, 10)}` : m === 1 ? d.slice(0, 4) : MON[m - 1];
    g += `<text class="viz-tick" x="${x(i)}" y="${H - 6}" text-anchor="middle">${txt}</text>`;
  });
  return g;
}

function mainChart(el, pts, { view, key, zero, big, tip }) {
  const W = Math.max(280, el.clientWidth || 600),
    H = 260,
    padL = 58,
    padR = 12,
    padT = 12,
    padB = 24;
  const n = pts.length;
  const stackOf = (p) => {
    const g = p.g;
    let up = 0;
    const segs = STACK.map((s) => {
      const v = s.of(g);
      if (v >= 0) {
        const y0 = up;
        up += v;
        return [y0, up];
      }
      return [v, 0];
    });
    return segs;
  };
  let vals;
  if (view === "stack") vals = pts.flatMap((p) => [p.assets, -p.debts, p.total]);
  else if (view === "split") vals = pts.flatMap((p) => [p.assets, p.debts]);
  else vals = pts.map((p) => p[key]);
  const A = axis(Math.min(...vals), Math.max(...vals), zero || view === "stack");
  const x = (i) => padL + (n === 1 ? 0.5 : i / (n - 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - A.lo) / (A.hi - A.lo)) * (H - padT - padB);
  let g = "";
  for (let v = A.lo; v <= A.hi + A.step / 2; v += A.step)
    g += `<line class="viz-grid${Math.abs(v) < A.step / 2 ? " viz-base" : ""}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(short(v))}</text>`;
  g += xTicks(pts, x, W, padL, H);
  const line = (f, from = 0, to = n) =>
    pts
      .slice(from, to)
      .map((p, j) => `${j ? "L" : "M"}${x(from + j).toFixed(1)},${y(f(p)).toFixed(1)}`)
      .join("");
  const firstRec = pts.findIndex((p) => p.rec);
  // Estimated stretch lighter, recorded solid.
  const twoTone = (f, cls) =>
    firstRec === -1
      ? `<path class="viz-line ${cls} nw-est" d="${line(f)}"/>`
      : (firstRec > 0 ? `<path class="viz-line ${cls} nw-est" d="${line(f, 0, firstRec + 1)}"/>` : "") + `<path class="viz-line ${cls}" d="${line(f, firstRec)}"/>`;
  if (view === "stack") {
    const segs = pts.map(stackOf);
    STACK.forEach((s, k) => {
      const top = segs.map((sg, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(sg[k][1]).toFixed(1)}`).join("");
      const bot = segs
        .map((sg, i) => [i, sg[k][0]])
        .reverse()
        .map(([i, v]) => `L${x(i).toFixed(1)},${y(v).toFixed(1)}`)
        .join("");
      g += `<path class="nw-area ${s.cls}" d="${top}${bot}Z"/>`;
    });
    g += `<path class="viz-line nw-total" d="${line((p) => p.total)}"/>`;
  } else if (view === "split") {
    g += twoTone((p) => p.assets, "s1") + twoTone((p) => p.debts, "s2");
  } else g += twoTone((p) => p[key], "s1");

  // Big transaction markers on the line.
  const yAt = (p) => (view === "split" ? p.assets : view === "stack" ? p.total : p[key]);
  for (const e of big) {
    const i = pts.findIndex((p) => p.d === e.d);
    if (i < 0) continue;
    const cx = x(i),
      cy = y(yAt(pts[i]));
    const up = e.amt > 0;
    const tri = up ? `M${cx},${cy - 13} l5,8 l-10,0 Z` : `M${cx},${cy + 13} l5,-8 l-10,0 Z`;
    g += `<g class="viz-hit nw-mark" ${tip(signedMoney(e.amt), `${fmtDayShort(e.d)} · ${e.name}${e.acct ? ` · ${e.acct}` : ""}`)}><circle cx="${cx}" cy="${up ? cy - 9 : cy + 9}" r="9" fill="transparent"/><path class="${up ? "nw-up" : "nw-down"}" d="${tri}"/></g>`;
  }

  // Hover bands (about 140 targets).
  const thin = Math.max(1, Math.ceil(n / 140));
  const band = ((W - padL - padR) / Math.max(1, n - 1)) * thin;
  for (let i = 0; i < n; i += thin) {
    const j = i + thin >= n ? n - 1 : i;
    const p = pts[j];
    // Money in/out across the days this band covers.
    const cover = pts.slice(Math.max(0, j - thin + 1), j + 1);
    const ci = sum(cover.map((q) => q.in)),
      co = sum(cover.map((q) => q.out));
    const flows = ci || co ? ` · in ${money0(ci)}, out ${money0(co)}${thin > 1 ? ` (${thin} days)` : ""}` : "";
    const head = view === "split" ? `${money0(p.assets)} assets` : view === "stack" ? money0(p.total) : money0(p[key]);
    const detail =
      view === "stack"
        ? `cash ${money0(p.g.cash)}, investments ${money0(p.g.investment + p.g.retirement)}, property ${money0(p.g.property + p.g.other)}, debts ${money0(p.debts)}`
        : view === "split"
          ? `debts ${money0(p.debts)} · net worth ${money0(p.total)}`
          : key === "total"
            ? `assets ${money0(p.assets)}, debts ${money0(p.debts)}`
            : key === "liquid"
              ? `cash + investments ${money0(p.g.cash + p.g.investment)}, debts ${money0(p.debts)}`
              : "checking and savings";
    g += `<g class="viz-hit" ${tip(head, `${fmtDayShort(p.d)}${p.rec ? "" : " (estimate)"} · ${detail}${flows}`)}><rect x="${x(j) - band / 2}" y="${padT}" width="${band}" height="${H - padT - padB}" fill="transparent"/><line class="nw-cross" x1="${x(j)}" x2="${x(j)}" y1="${padT}" y2="${H - padB}"/><circle class="viz-dot viz-dot-sm" cx="${x(j)}" cy="${y(yAt(p))}" r="4"/></g>`;
    if (j === n - 1) break;
  }
  const name = NW_VIEWS.find(([k]) => k === view)[1];
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(name)} over time">${g}</svg>`;
}

// Money in (up) and out (down), by day, week or month depending on the range. Its own axis, under the main chart.
function flowChart(el, pts, tip) {
  const n = pts.length;
  const unit = n <= 95 ? "day" : n <= 400 ? "week" : "month";
  const buckets = [];
  let cur = null;
  pts.forEach((p, i) => {
    if (i === 0) return; // the first day is the starting balance
    const k = unit === "day" ? p.d : unit === "month" ? p.d.slice(0, 7) : Math.floor((i - 1) / 7);
    if (!cur || cur.k !== k) buckets.push((cur = { k, i0: i, i1: i, d0: p.d, d1: p.d, in: 0, out: 0 }));
    cur.i1 = i;
    cur.d1 = p.d;
    cur.in += p.in;
    cur.out += p.out;
  });
  if (!buckets.length) return void (el.innerHTML = "");
  const W = Math.max(280, el.clientWidth || 600),
    H = 130,
    padL = 58,
    padR = 12,
    padT = 18,
    padB = 8;
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.in, b.out)));
  const step = niceStep(max / 2);
  const top = Math.ceil(max / step) * step;
  const mid = padT + (H - padT - padB) / 2;
  const h = (v) => (v / top) * ((H - padT - padB) / 2);
  const x = (i) => padL + (n === 1 ? 0.5 : i / (n - 1)) * (W - padL - padR);
  const bw = Math.max(1, ((W - padL - padR) / Math.max(1, n - 1)) * (unit === "day" ? 1 : unit === "week" ? 7 : 30.4) - 2);
  let g = `<text class="viz-tick" x="${padL}" y="11">Money in ↑ / out ↓ per ${unit}</text>`;
  g += `<line class="viz-grid viz-base" x1="${padL}" x2="${W - padR}" y1="${mid}" y2="${mid}"/>`;
  g += `<text class="viz-tick" x="${padL - 6}" y="${mid - h(top) + 4}" text-anchor="end">${esc(short(top))}</text><text class="viz-tick" x="${padL - 6}" y="${mid + h(top) + 4}" text-anchor="end">${esc(short(-top))}</text>`;
  for (const b of buckets) {
    const cx = (x(b.i0) + x(b.i1)) / 2;
    const span = b.d0 === b.d1 ? fmtDayShort(b.d0) : `${fmtDayShort(b.d0)} – ${fmtDayShort(b.d1)}`;
    g += `<g class="viz-hit" ${tip(`${signedMoney(b.in - b.out)} net`, `${span} · in ${money0(b.in)}, out ${money0(b.out)}`)}><rect x="${cx - bw / 2 - 1}" y="${padT}" width="${bw + 2}" height="${H - padT - padB}" fill="transparent"/>${
      b.in ? `<rect class="s3" x="${cx - bw / 2}" y="${mid - h(b.in) - 1}" width="${bw}" height="${Math.max(1, h(b.in))}" rx="${Math.min(2, bw / 3)}"/>` : ""
    }${b.out ? `<rect class="s2" x="${cx - bw / 2}" y="${mid + 1}" width="${bw}" height="${Math.max(1, h(b.out))}" rx="${Math.min(2, bw / 3)}"/>` : ""}</g>`;
  }
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Money in and out per ${unit}">${g}</svg><div class="viz-legend"><span><i class="key s3"></i>Money in</span><span><i class="key s2"></i>Money out</span></div>`;
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
