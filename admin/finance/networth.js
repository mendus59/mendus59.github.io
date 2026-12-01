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
  return { assets, liabilities, liquid, illiquid: r2(assets - liquid), total: r2(assets - liabilities), groups, history, firstRecorded, rebuilt: !!months.length && (!firstRecorded || firstRecorded > monthEnd(months[0])), signed };
}

// ---------- Net worth tab ----------

export function renderNetWorth(root, snap, tooltipAttrs) {
  const nw = snap.netWorth;
  if (!nw) {
    root.innerHTML = `<div class="panel"><p class="muted">No accounts yet. Link a bank or add a manual account in Settings.</p></div>`;
    return;
  }
  const hist = nw.history;
  const first = hist[0],
    last = hist.at(-1);
  const change = hist.length > 1 ? last.total - first.total : 0;
  const yearAgo = hist.find((h) => h.key === `${String(+last.key.slice(0, 4) - 1)}${last.key.slice(4)}`);
  const loans = (snap.manualAccounts || []).filter((m) => isDebtKind(m.kind));

  root.innerHTML = `
  <div class="panel">
    <h2 class="fin-h">Net worth</h2>
    <div class="fin-big">${money(nw.total)}</div>
    <p class="muted fin-sub">${money(nw.assets)} in assets − ${money(nw.liabilities)} in debts${
      yearAgo ? ` · ${change >= 0 ? "up" : "down"} ${money(Math.abs(last.total - yearAgo.total))} from a year ago` : hist.length > 1 ? ` · ${last.total - first.total >= 0 ? "up" : "down"} ${money(Math.abs(change))} since ${fmtMonth(first.key + "-01")}` : ""
    }</p>
    <div class="fin-tiles nw-tiles">
      <div class="fin-tile"><b>${money(nw.liquid)}</b><span>Liquid assets: cash and investments</span></div>
      <div class="fin-tile"><b>${money(nw.illiquid)}</b><span>Illiquid assets: retirement, property and other</span></div>
      <div class="fin-tile"><b class="${nw.liquid - nw.liabilities < 0 ? "neg" : ""}">${money(nw.liquid - nw.liabilities)}</b><span>Liquid net worth: liquid assets − all debts</span></div>
    </div>
    <div class="viz-box" id="nwChart"></div>
    <p class="fin-note">${
      nw.rebuilt
        ? `Before ${nw.firstRecorded ? fmtDate(nw.firstRecorded) : "today"}, bank and card balances are rebuilt from your transactions; investment, retirement and manual balances are held at their first known value, so early months are approximate.`
        : "From the daily balances the sync records."
    } Each point is a month end; the last is today.</p>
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
    // Assets: liquid groups first, each labeled.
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
  lineChart(root.querySelector("#nwChart"), hist, tooltipAttrs);
}

// Single-series line with markers; each point has a hover/focus target.
function lineChart(el, hist, tipAttrs) {
  const W = Math.max(280, el.clientWidth || 600),
    H = 220,
    padL = 52,
    padR = 10,
    padT = 12,
    padB = 22;
  const vals = hist.map((h) => h.total);
  let lo = Math.min(0, ...vals),
    hi = Math.max(...vals);
  if (hi === lo) hi = lo + 1;
  const span = hi - lo;
  const step = niceStep(span / 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const x = (i) => padL + (hist.length === 1 ? (W - padL - padR) / 2 : (i / (hist.length - 1)) * (W - padL - padR));
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step)
    g += `<line class="viz-grid${Math.abs(v) < step / 2 ? " viz-base" : ""}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(short(v))}</text>`;
  const every = Math.ceil(hist.length / Math.floor((W - padL) / 52));
  hist.forEach((h, i) => {
    if (i % every === 0 || i === hist.length - 1)
      g += `<text class="viz-tick" x="${x(i)}" y="${H - 6}" text-anchor="middle">${h.today ? "Now" : MON[+h.key.slice(5, 7) - 1]}</text>`;
  });
  const path = hist.map((h, i) => `${i ? "L" : "M"}${x(i)},${y(h.total)}`).join("");
  g += `<path class="viz-line" d="${path}"/>`;
  const band = hist.length > 1 ? (W - padL - padR) / (hist.length - 1) : W;
  hist.forEach((h, i) => {
    const label = h.today ? "Today" : `${MON[+h.key.slice(5, 7) - 1]} ${h.key.slice(0, 4)} (month end)`;
    g += `<g class="viz-hit" ${tipAttrs(money(h.total), `${label} · assets ${money(h.assets)}, debts ${money(h.liabilities)}`)}><rect x="${x(i) - band / 2}" y="${padT}" width="${band}" height="${H - padT - padB}" fill="transparent"/><circle class="viz-dot" cx="${x(i)}" cy="${y(h.total)}" r="${hist.length > 18 ? 3 : 4}"/></g>`;
  });
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Net worth over time">${g}</svg>`;
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
