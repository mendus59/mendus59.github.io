import { catCode, PLAID_CATEGORIES, EXCLUDED, receiptUrl } from "./categorize.js";
import { SUB_TAGS } from "./insights.js";

// Spending and Accounts tabs of the finance dashboard. Everything is drawn from the snapshot (no numbers in this file).
// Charts are plain SVG with one hover/focus tooltip; every value is also in a table or label.
//
// Snapshot fields these widgets read (all optional; a widget without data says so):
//   spending: {
//     months: [{ key: "YYYY-MM", spend, count, income }],          // spend = purchases + pending − refunds; no transfers
//     categories: { "YYYY-MM": [{ cat, amount, count, subs: [{ n, amount }] }] },   // Plaid primary/detailed categories
//     merchants:  { "YYYY-MM": [{ name, amount, count }] },
//     daily:      { "YYYY-MM": [{ day, amount, cats: { "<cat>": amount } }] },
//   },
//   recurring: [{ name, amount, kind: "subscription" | "bill", freq: "monthly" | "annual" | "weekly" | …, next: "YYYY-MM-DD", cat? }],
//   allAccounts: [{ name, institution, type: "checking" | "savings" | "credit" | "brokerage" | "retirement" | "loan", balance, balanceKind: "available" | "current" }],
//   debts: [{ name, institution?, balance, apr?, minPayment?, due?: "YYYY-MM-DD" }]
// Budget limits are not in the snapshot: they live in private/finance_budgets ({ limits: { "<cat>": amount } }).

const money = (n) =>
  (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const short = (n) => (Math.abs(n) >= 1000 ? `$${(n / 1000).toFixed(Math.abs(n) >= 10000 ? 0 : 1)}k` : money0(n));
const sum = (a) => a.reduce((s, v) => s + v, 0);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthName = (key, long = false) => {
  const [y, m] = key.split("-").map(Number);
  return long ? new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" }) : `${MON[m - 1]} ${String(y).slice(2)}`;
};

// ---------- tooltip ----------

let tip;
function tooltip() {
  if (tip) return tip;
  tip = document.createElement("div");
  tip.className = "viz-tip";
  tip.hidden = true;
  document.body.append(tip);
  const showFor = (el, x, y) => {
    tip.replaceChildren();
    const v = document.createElement("b");
    v.textContent = el.dataset.v;
    const l = document.createElement("span");
    l.textContent = el.dataset.l;
    tip.append(v, l);
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(window.innerWidth - r.width - 8, Math.max(8, x - r.width / 2))}px`;
    tip.style.top = `${Math.max(8, y - r.height - 12)}px`;
  };
  document.addEventListener("pointermove", (e) => {
    const el = e.target.closest?.("[data-v]");
    if (el) showFor(el, e.clientX, e.clientY);
    else tip.hidden = true;
  });
  document.addEventListener("focusin", (e) => {
    const el = e.target.closest?.("[data-v]");
    if (!el) return (tip.hidden = true);
    const r = el.getBoundingClientRect();
    showFor(el, r.left + r.width / 2, r.top);
  });
  document.addEventListener("focusout", () => (tip.hidden = true));
  return tip;
}
const hit = (v, l) => `data-v="${esc(v)}" data-l="${esc(l)}" tabindex="0"`;

// ---------- charts ----------

// Vertical bars. series: [{ name, cls, values: [] }] (1 or 2 series, grouped). labels: x labels.
function bars(el, labels, series, fmt, tipLabel) {
  tooltip();
  const W = Math.max(280, el.clientWidth || 600),
    H = 200,
    padL = 44,
    padB = 22,
    padT = 14;
  const max = Math.max(1, ...series.flatMap((s) => s.values));
  const nice = niceMax(max);
  const plotW = W - padL - 4,
    plotH = H - padB - padT;
  const band = plotW / labels.length;
  const gap = 2,
    bw = Math.min(36, (band * 0.7) / series.length);
  const y = (v) => padT + plotH - (v / nice) * plotH;
  let g = "";
  for (let i = 0; i <= 4; i++) {
    const v = (nice / 4) * i,
      yy = y(v);
    g += `<line class="viz-grid${i === 0 ? " viz-base" : ""}" x1="${padL}" x2="${W - 4}" y1="${yy}" y2="${yy}"/><text class="viz-tick" x="${padL - 6}" y="${yy + 4}" text-anchor="end">${esc(fmt.axis(v))}</text>`;
  }
  const step = Math.ceil(labels.length / Math.floor(plotW / 44));
  labels.forEach((lab, i) => {
    const cx = padL + band * i + band / 2;
    if (i % step === 0) g += `<text class="viz-tick" x="${cx}" y="${H - 6}" text-anchor="middle">${esc(lab)}</text>`;
    const groupW = series.length * bw + (series.length - 1) * gap;
    series.forEach((s, k) => {
      const v = s.values[i] ?? 0,
        x = cx - groupW / 2 + k * (bw + gap),
        top = y(Math.max(0, v)),
        h = Math.max(0, padT + plotH - top);
      const r = Math.min(4, bw / 2, h);
      // Rounded data end, square at the baseline.
      const d = h <= 0 ? "" : `M${x},${top + h}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${top + h}Z`;
      g += `<g class="viz-hit" ${hit(fmt.value(v), tipLabel(i, s))}><rect x="${cx - band / 2}" y="${padT}" width="${band}" height="${plotH}" fill="transparent"/>${d ? `<path class="${s.cls}" d="${d}"/>` : ""}</g>`;
    });
  });
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">${g}</svg>`;
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 4, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

// Horizontal bars inside a table: rows [{ label, value, extra: [cells], tip, onClick? }].
function hbarRows(rows, fmt, cols) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    `<tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>` +
    rows
      .map((r) => {
        const w = Math.max(0.5, (r.value / max) * 100);
        return `<tr${r.key ? ` class="viz-click" data-key="${esc(r.key)}"` : ""}><td>${r.key ? `<button type="button" class="linkish" data-key="${esc(r.key)}">${esc(r.label)}</button>` : esc(r.label)}</td><td class="viz-barcell"><svg viewBox="0 0 100 10" preserveAspectRatio="none" class="viz-hbar"><rect class="s1" x="0" y="0" width="${w}" height="10" rx="1.5" ${hit(fmt(r.value), r.label)}/></svg></td>${cell(fmt(r.value))}${(r.extra || []).map((x) => cell(x)).join("")}</tr>`;
      })
      .join("")
  );
}
const cell = (v, c) => `<td${c ? ` class="${c}"` : ""}>${v}</td>`;

// ---------- data helpers ----------

function spanKeys(months, endKey, span) {
  const keys = months.map((m) => m.key);
  const end = keys.indexOf(endKey);
  if (end < 0) return [];
  if (span === "ytd") return keys.slice(0, end + 1).filter((k) => k.slice(0, 4) === endKey.slice(0, 4));
  return keys.slice(Math.max(0, end - +span + 1), end + 1);
}

function mergeBy(lists, key, fields) {
  const map = new Map();
  for (const list of lists)
    for (const r of list || []) {
      const cur = map.get(r[key]) || { [key]: r[key], ...Object.fromEntries(fields.map((f) => [f, 0])), subs: new Map() };
      for (const f of fields) cur[f] += r[f] || 0;
      for (const s of r.subs || []) cur.subs.set(s.n, (cur.subs.get(s.n) || 0) + s.amount);
      if (r.via) cur.via = r.via;
      map.set(r[key], cur);
    }
  return [...map.values()];
}

const opts = (list, val) => list.map(([v, t]) => `<option value="${esc(v)}"${String(v) === String(val) ? " selected" : ""}>${esc(t)}</option>`).join("");
const noData = (what) => `<p class="muted">No ${what} in this snapshot yet. The next "Update numbers" from Claude fills it in.</p>`;

// ---------- Spending tab ----------

// actions: { setCategory(txId, code | null), addRule(category, text), customCats: [label] } for the Transactions list.
export function renderSpending(root, snap, budgets, prefs, setPrefs, saveBudgets, actions = {}) {
  const sp = snap.spending;
  if (!sp?.months?.length) {
    root.innerHTML = `<div class="panel">${noData("spending data")}</div>`;
    return;
  }
  const months = sp.months;
  const P = {
    month: months.at(-1).key,
    span: "1",
    spendMode: "amount",
    catShare: "spend",
    catSort: "amount",
    catTop: "all",
    merSort: "amount",
    merTop: "10",
    merMin: 0,
    calCat: "",
    flowSpan: "6",
    subFreq: "all",
    billDays: "30",
    openCat: "",
    txQ: "",
    txCat: "",
    txRc: "",
    ...prefs,
  };
  if (!months.some((m) => m.key === P.month)) P.month = months.at(-1).key;
  const keys = spanKeys(months, P.month, P.span);
  const spanTxt = keys.length > 1 ? `${monthName(keys[0], true)} – ${monthName(keys.at(-1), true)}` : monthName(P.month, true);
  const mObj = (k) => months.find((m) => m.key === k) || {};
  const spendTotal = sum(keys.map((k) => mObj(k).spend || 0));
  const incomeTotal = sum(keys.map((k) => mObj(k).income || 0));

  const cats = mergeBy(keys.map((k) => sp.categories?.[k]), "cat", ["amount", "count"]);
  const catNames = [...new Set(Object.values(sp.categories || {}).flat().map((c) => c.cat))].sort();

  root.innerHTML = `
  <div class="panel viz-filters">
    <label>Month <select data-p="month">${opts([...months].reverse().map((m) => [m.key, monthName(m.key, true)]), P.month)}</select></label>
    <label>Span <select data-p="span">${opts([["1", "That month"], ["3", "3 months"], ["6", "6 months"], ["12", "12 months"], ["ytd", "Year to date"]], P.span)}</select></label>
    <p class="muted fin-sub">Categories, merchants and budget cover <b>${esc(spanTxt)}</b>.</p>
  </div>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Spending</h2>
      <select data-p="spendMode" aria-label="Show">${opts([["amount", "Dollars"], ["count", "Transactions"]], P.spendMode)}</select></div>
    <div class="fin-big">${P.spendMode === "count" ? (mObj(P.month).count ?? 0).toLocaleString() : money(mObj(P.month).spend || 0)}</div>
    <p class="muted fin-sub">${esc(monthName(P.month, true))}${P.spendMode === "count" ? " transactions" : ""} · last 12 months below</p>
    <div class="viz-box" id="vSpend"></div>
    <p class="fin-note">Purchases and pending charges, minus refunds, by purchase date. Transfers and credit card payments are left out; loan payments count.</p>
  </div>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Categories</h2>
      <div class="viz-opts">
        <select data-p="catShare" aria-label="Share of">${opts([["spend", "Share of spending"], ["income", "Share of income"]], P.catShare)}</select>
        <select data-p="catSort" aria-label="Sort">${opts([["amount", "Largest first"], ["name", "A–Z"]], P.catSort)}</select>
        <select data-p="catTop" aria-label="Show">${opts([["all", "All"], ["5", "Top 5"], ["10", "Top 10"]], P.catTop)}</select>
      </div></div>
    ${cats.length ? `<div class="fin-scroll"><table class="viz-tbl" id="catTbl2"></table></div><div id="catSubs"></div>` : noData("category data")}
    <p class="fin-note">Plaid's main categories, with your fixes and rules applied. Select one to see its subcategories. Fix a mislabeled charge under Transactions below.</p>
  </div>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Transactions · ${esc(spanTxt)}</h2>
      <div class="viz-opts">
        <input data-p="txQ" type="search" placeholder="Search" aria-label="Search transactions" value="${esc(P.txQ)}" class="tx-search">
        <select data-p="txCat" aria-label="Category">${opts([["", "All categories"], ...[...catNames, "Not spending"].map((c) => [c, c])], P.txCat)}</select>
        <select data-p="txRc" aria-label="Email receipts">${opts([["", "All charges"], ["yes", "With email receipt"], ["no", "No email receipt"], ["sub", "Subscription receipts"], ["svc", "Paid through PayPal etc."]], P.txRc)}</select>
      </div></div>
    <p class="muted fin-sub" id="txCover"></p>
    <div id="txList"></div>
    <datalist id="catOptions">${catChoices(catNames, actions.customCats).map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist>
    <p class="fin-note">Type or pick a category to fix a charge; clear it to go back to automatic. "Not spending" leaves it out everywhere. Amazon charges matched to your order history are split by item (Settings → Categories &amp; Amazon). <b>✉ receipt</b> opens the purchase email matched to a charge (same amount, within days); its merchant, subject and items help pick the category, and name the real merchant behind PayPal, Apple, Square and the like. "✉ like earlier" means no email matched that charge, but one for the same amount through the same service did.</p>
  </div>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Top merchants</h2>
      <div class="viz-opts">
        <select data-p="merSort" aria-label="Sort">${opts([["amount", "Most spent"], ["count", "Most visits"], ["name", "A–Z"]], P.merSort)}</select>
        <select data-p="merTop" aria-label="Show">${opts([["10", "Top 10"], ["25", "Top 25"], ["all", "All"]], P.merTop)}</select>
        <label class="viz-inline">Min $ <input data-p="merMin" type="number" min="0" step="10" value="${+P.merMin || 0}" inputmode="decimal"></label>
      </div></div>
    <div class="fin-scroll"><table class="viz-tbl" id="merTbl"></table></div>
    <p class="fin-note">When Plaid has no merchant name, the full transaction text is used, so one store can appear more than once.</p>
  </div>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Calendar · ${esc(monthName(P.month, true))}</h2>
      <select data-p="calCat" aria-label="Category">${opts([["", "All categories"], ...catNames.map((c) => [c, c])], P.calCat)}</select></div>
    <div id="cal"></div>
  </div>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Cash flow</h2>
      <select data-p="flowSpan" aria-label="Trend">${opts([["3", "3 months"], ["6", "6 months"], ["12", "12 months"]], P.flowSpan)}</select></div>
    <div id="flow"></div>
  </div>

  <div class="fin-two fin-two-flush">
    <div class="panel">
      <div class="viz-head"><h2 class="fin-h">Subscriptions</h2>
        <div class="viz-opts"><select data-p="subTag" aria-label="Tag">${opts([["", "All tags"], ...SUB_TAGS.map((t) => [t, `#${t}`]), ["none", "No tag"]], P.subTag || "")}</select>
        <select data-p="subFreq" aria-label="Frequency">${opts([["all", "All"], ["monthly", "Monthly"], ["quarterly", "Every 3 months"], ["annual", "Annual"]], P.subFreq)}</select></div></div>
      <div id="subs"></div>
    </div>
    <div class="panel">
      <div class="viz-head"><h2 class="fin-h">Bills</h2>
        <select data-p="billDays" aria-label="Due within">${opts([["7", "Due in 7 days"], ["14", "Due in 14 days"], ["30", "Due in 30 days"]], P.billDays)}</select></div>
      <div id="bills"></div>
    </div>
  </div>
  <div class="panel" id="switches" hidden></div>
  <div class="panel" id="renewals"></div>
  <p class="fin-note">Subscriptions and bills are inferred from charges that repeat over more than 30 days, and from email receipts (5 years of them) that repeat monthly, quarterly or yearly, which catches yearly renewals your bank history is too short to show. Upcoming dates are projections, not statements from the biller.</p>

  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Budget · ${esc(spanTxt)}</h2>
      <button type="button" class="btn btn-sm" id="editBudget">Edit limits</button></div>
    <div id="budget"></div>
    <form id="budgetForm" class="stack-form" hidden></form>
  </div>`;

  const $ = (sel) => root.querySelector(sel);

  // Spending: 12 months
  const last12 = months.slice(-12);
  const isCount = P.spendMode === "count";
  bars(
    $("#vSpend"),
    last12.map((m) => MON[+m.key.slice(5) - 1]),
    [{ name: "Spending", cls: "s1", values: last12.map((m) => (isCount ? m.count || 0 : m.spend || 0)) }],
    isCount ? { axis: (v) => String(Math.round(v)), value: (v) => `${v} transactions` } : { axis: short, value: money },
    (i) => monthName(last12[i].key, true),
  );

  // Categories
  if (cats.length) {
    const base = P.catShare === "income" ? incomeTotal : spendTotal;
    let list = [...cats].sort((a, b) => (P.catSort === "name" ? a.cat.localeCompare(b.cat) : b.amount - a.amount));
    if (P.catTop !== "all") list = list.slice(0, +P.catTop);
    $("#catTbl2").innerHTML = hbarRows(
      list.map((c) => ({
        key: c.cat,
        label: c.cat,
        value: c.amount,
        extra: [base ? `${((c.amount / base) * 100).toFixed(1)}%` : "—", String(c.count || "")],
      })),
      money,
      ["Category", "", "Spent", P.catShare === "income" ? "% of income" : "% of spending", "Count"],
    );
    const open = cats.find((c) => c.cat === P.openCat);
    if (open) {
      const subs = [...open.subs.entries()].map(([n, a]) => ({ label: n || "Other (no subcategory)", value: a })).sort((a, b) => b.value - a.value);
      $("#catSubs").innerHTML = `<h3>${esc(open.cat)} <button type="button" class="btn btn-sm" data-close>Close</button></h3><div class="fin-scroll"><table class="viz-tbl">${hbarRows(subs, money, ["Subcategory", "", "Spent"])}</table></div>`;
      $("#catSubs [data-close]").onclick = () => setPrefs({ openCat: "" });
    }
    root.querySelectorAll("#catTbl2 button[data-key]").forEach((b) => (b.onclick = () => setPrefs({ openCat: b.dataset.key === P.openCat ? "" : b.dataset.key })));
  }

  // Merchants
  const mers = mergeBy(keys.map((k) => sp.merchants?.[k]), "name", ["amount", "count", "rc"]).filter((m) => m.amount >= (+P.merMin || 0));
  if (!sp.merchants) $("#merTbl").outerHTML = noData("merchant data");
  else {
    let list = mers.sort((a, b) => (P.merSort === "name" ? a.name.localeCompare(b.name) : P.merSort === "count" ? b.count - a.count : b.amount - a.amount));
    if (P.merTop !== "all") list = list.slice(0, +P.merTop);
    $("#merTbl").innerHTML = list.length
      ? hbarRows(list.map((m) => ({ label: m.via ? `${m.name} (via ${m.via})` : m.name, value: m.amount, extra: [String(m.count || ""), m.rc ? `✉ ${m.rc}` : ""] })), money, ["Merchant", "", "Spent", "Count", "Receipts"])
      : `<tr><td class="muted">No merchants at or above that amount.</td></tr>`;
  }

  // Calendar
  const days = sp.daily?.[P.month];
  if (!days) $("#cal").innerHTML = noData(`daily spending for ${monthName(P.month, true)}`);
  else {
    const [yy, mm] = P.month.split("-").map(Number);
    const first = new Date(yy, mm - 1, 1).getDay(),
      nDays = new Date(yy, mm, 0).getDate();
    const val = (d) => {
      const r = days.find((x) => x.day === d);
      return !r ? 0 : P.calCat ? r.cats?.[P.calCat] || 0 : r.amount || 0;
    };
    const vals = Array.from({ length: nDays }, (_, i) => val(i + 1));
    const max = Math.max(1, ...vals);
    const q = (v) => (v <= 0 ? 0 : Math.min(5, Math.ceil((v / max) * 5)));
    let html = ["S", "M", "T", "W", "T", "F", "S"].map((d) => `<div class="cal-dow">${d}</div>`).join("");
    html += `<div class="cal-blank"></div>`.repeat(first);
    vals.forEach((v, i) => {
      html += `<div class="cal-day q${q(v)}" ${hit(money(v), `${MON[mm - 1]} ${i + 1}${P.calCat ? ` · ${P.calCat}` : ""}`)}><span>${i + 1}</span><small>${v > 0 ? short(v) : ""}</small></div>`;
    });
    const top = vals.map((v, i) => [v, i + 1]).sort((a, b) => b[0] - a[0]).slice(0, 3).filter((x) => x[0] > 0);
    $("#cal").innerHTML = `<div class="cal">${html}</div><div class="cal-legend"><span>Less</span>${[0, 1, 2, 3, 4, 5].map((k) => `<i class="cal-day q${k}"></i>`).join("")}<span>More</span></div>
      <p class="fin-note">Total ${money(sum(vals))}${top.length ? ` · heaviest days: ${top.map(([v, d]) => `${MON[mm - 1]} ${d} (${money(v)})`).join(", ")}` : ""}</p>`;
  }

  // Cash flow
  const fk = months.slice(-+P.flowSpan);
  const inc = sum(fk.map((m) => m.income || 0)),
    pin = sum(fk.map((m) => m.partner || 0)),
    out = sum(fk.map((m) => m.spend || 0));
  const hasP = fk.some((m) => m.partner);
  const PN = snap.names?.partner || "Partner";
  // Savings rate on your own income: your share of spending is what the partner's contributions didn't cover.
  const rate = inc ? (inc + pin - out) / inc : null;
  $("#flow").innerHTML = `<div class="fin-tiles">
      <div class="fin-tile"><b>${money(inc)}</b><span>Income, ${fk.length} months</span></div>
      ${hasP ? `<div class="fin-tile"><b>${money(pin)}</b><span>From ${esc(PN)}, ${fk.length} months</span></div>` : ""}
      <div class="fin-tile"><b>${money(out)}</b><span>Spending, ${fk.length} months</span></div>
      <div class="fin-tile"><b>${(inc + pin - out > 0 ? "+" : "") + money(inc + pin - out)}</b><span>Net, ${fk.length} months</span></div>
      <div class="fin-tile"><b>${rate === null ? "—" : `${(rate * 100).toFixed(1)}%`}</b><span>Savings rate</span></div>
    </div>
    <div class="viz-legend"><span><i class="key s1"></i>Income</span>${hasP ? `<span><i class="key s3"></i>From ${esc(PN)}</span>` : ""}<span><i class="key s2"></i>Spending</span></div>
    <div class="viz-box" id="vFlow"></div>
    <div class="fin-scroll"><table class="viz-tbl"><tr><th>Month</th><th>Income</th>${hasP ? `<th>From ${esc(PN)}</th>` : ""}<th>Spending</th><th>Net</th><th>Savings rate</th></tr>${fk
      .map((m) => {
        const n = (m.income || 0) + (m.partner || 0) - (m.spend || 0);
        return `<tr><td>${esc(monthName(m.key, true))}</td>${cell(money(m.income || 0))}${hasP ? cell(money(m.partner || 0)) : ""}${cell(money(m.spend || 0))}${cell((n > 0 ? "+" : "") + money(n), n < 0 ? "neg" : "pos")}${cell(m.income ? `${((n / m.income) * 100).toFixed(1)}%` : "—")}</tr>`;
      })
      .join("")}</table></div>
    <p class="fin-note">Income is only what Plaid tags as income, such as payroll; refunds and transfers in don't count. Pay that lands at a bank that doesn't send transactions isn't included.${hasP ? ` ${esc(PN)}'s transfers into the joint accounts (less any sent back) are shown on their own, not as income, and count toward net because they pay for joint spending. The savings rate is net over your income.` : ""}</p>`;
  bars(
    $("#vFlow"),
    fk.map((m) => MON[+m.key.slice(5) - 1]),
    [
      { name: "Income", cls: "s1", values: fk.map((m) => m.income || 0) },
      ...(hasP ? [{ name: `From ${PN}`, cls: "s3", values: fk.map((m) => m.partner || 0) }] : []),
      { name: "Spending", cls: "s2", values: fk.map((m) => m.spend || 0) },
    ],
    { axis: short, value: money },
    (i, s) => `${s.name} · ${monthName(fk[i].key, true)}`,
  );

  // Subscriptions & bills
  const rec = snap.recurring;
  const subs = (rec || []).filter((r) => r.kind === "subscription" && (P.subFreq === "all" || r.freq === P.subFreq) && (!P.subTag || (P.subTag === "none" ? !r.tag : r.tag === P.subTag)));
  const monthlyCost = (r) => (r.freq === "annual" ? r.amount / 12 : r.freq === "quarterly" ? r.amount / 3 : r.freq === "weekly" ? (r.amount * 52) / 12 : r.amount);
  $("#subs").innerHTML = !rec
    ? noData("recurring charges")
    : subs.length
      ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>Name</th><th>Amount</th><th>How often</th><th>Next</th></tr>${subs
          .sort((a, b) => b.amount - a.amount)
          .map((r) => `<tr><td>${subLabel(r)}${subTags(r)}</td>${cell(money(r.amount))}${cell(esc(r.freq))}${cell(esc(fmtDate(r.next)))}</tr>`)
          .join("")}</table></div><p class="fin-note">About ${money(sum(subs.map(monthlyCost)))} a month.</p>`
      : `<p class="muted">None found.</p>`;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const within = (d) => {
    if (!d) return false;
    const t = new Date(`${d}T00:00:00`);
    return t >= today && (t - today) / 864e5 <= +P.billDays;
  };
  const bills = (rec || []).filter((r) => r.kind === "bill" && within(r.next)).sort((a, b) => a.next.localeCompare(b.next));
  $("#bills").innerHTML = !rec
    ? noData("recurring charges")
    : bills.length
      ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>Name</th><th>Due</th><th>Amount</th></tr>${[
          ["personal", "Personal"],
          ["joint", "Joint"],
        ]
          .map(([w, title]) => {
            // Paid from a joint account: joint. Anything else (personal or a card you hold): personal.
            const list = bills.filter((r) => (r.whose === "joint" ? "joint" : "personal") === w);
            return list.length
              ? `<tr class="sec"><td colspan="2">${title}</td>${cell(money(sum(list.map((b) => b.amount))))}</tr>` +
                  list.map((r) => `<tr><td>${subLabel(r)}${subTags(r)}</td>${cell(esc(fmtDate(r.next)))}${cell(money(r.amount))}</tr>`).join("")
              : "";
          })
          .join("")}<tr class="tot"><td>Total</td><td></td>${cell(money(sum(bills.map((b) => b.amount))))}</tr></table></div>`
      : `<p class="muted">Nothing expected in the next ${P.billDays} days.</p>`;


  // Budget
  const limits = budgets?.limits || {};
  const nMonths = keys.length || 1;
  const bRows = Object.entries(limits)
    .filter(([, l]) => l > 0)
    .map(([cat, l]) => {
      const spent = cats.find((c) => c.cat === cat)?.amount || 0;
      return { cat, limit: l * nMonths, spent };
    });
  $("#budget").innerHTML = bRows.length
    ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>Category</th><th></th><th>Spent</th><th>Limit</th><th>Left</th></tr>${bRows
        .map((b) => {
          const pct = Math.min(100, (b.spent / b.limit) * 100),
            left = b.limit - b.spent,
            over = left < 0;
          return `<tr><td>${esc(b.cat)}</td><td class="viz-barcell"><svg viewBox="0 0 100 10" preserveAspectRatio="none" class="viz-hbar viz-track"><rect class="track" width="100" height="10" rx="1.5"/><rect class="${over ? "over" : pct > 85 ? "near" : "s1"}" width="${Math.max(0.5, pct)}" height="10" rx="1.5" ${hit(`${money(b.spent)} of ${money(b.limit)}`, b.cat)}/></svg></td>${cell(money(b.spent))}${cell(money(b.limit))}${cell(over ? `${money(-left)} over` : money(left), over ? "neg" : "")}</tr>`;
        })
        .join("")}</table></div>${nMonths > 1 ? `<p class="fin-note">Monthly limits × ${nMonths} months.</p>` : ""}`
    : `<p class="muted">No limits set yet. Use "Edit limits" to add monthly limits by category.</p>`;
  const form = $("#budgetForm");
  $("#editBudget").onclick = () => {
    form.hidden = !form.hidden;
    if (form.hidden) return;
    const all = [...new Set([...catNames, ...Object.keys(limits)])].sort();
    form.innerHTML = `<p class="muted fin-sub">Monthly limit per category. Leave blank for no limit. Saved to your private Firebase data.</p>
      <div class="budget-grid">${all.map((c) => `<label>${esc(c)}<input type="number" min="0" step="10" inputmode="decimal" name="${esc(c)}" value="${limits[c] ?? ""}"></label>`).join("")}</div>
      <div class="btn-row"><button class="btn btn-primary" type="submit">Save limits</button><button class="btn" type="button" data-cancel>Cancel</button></div><p class="error" role="alert"></p>`;
    form.querySelector("[data-cancel]").onclick = () => (form.hidden = true);
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const next = {};
    for (const inp of form.querySelectorAll("input")) if (inp.value !== "" && +inp.value > 0) next[inp.name] = +inp.value;
    try {
      await saveBudgets({ limits: next });
    } catch (err) {
      form.querySelector(".error").textContent = err?.message || String(err);
    }
  };

  // Transactions
  // Newest first across every month shown (each month's list is already newest first).
  const allTx = keys.flatMap((k) => sp.tx?.[k] || []).sort((a, b) => (b.d || "").localeCompare(a.d || ""));
  const q = String(P.txQ || "").toLowerCase();
  const rcOk = (t) => !P.txRc || (P.txRc === "yes" ? !!t.rc : P.txRc === "no" ? !t.rc : P.txRc === "sub" ? !!t.rc?.sub : !!t.svc);
  const shown = allTx.filter((t) => (!P.txCat || t.cat === P.txCat) && rcOk(t) && (!q || `${t.n} ${(t.items || []).join(" ")} ${t.a} ${t.rc?.s || ""} ${t.svc || ""}`.toLowerCase().includes(q)));
  const VIA = { amazon: "Amazon order", rule: "your rule", you: "your fix" };
  const charges = allTx.filter((t) => t.amt > 0 && t.c !== EXCLUDED);
  const linked = charges.filter((t) => t.rc && !t.rc.inf).length;
  const svcs = charges.filter((t) => t.svc);
  $("#txCover").innerHTML = charges.length
    ? `✉ ${linked.toLocaleString()} of ${charges.length.toLocaleString()} charges (${Math.round((linked / charges.length) * 100)}%) are linked to an email receipt${svcs.length ? `; ${svcs.filter((t) => t.rc).length} of ${svcs.length} paid through PayPal, Apple and the like are named from one` : ""}.`
    : "";
  $("#txList").innerHTML = shown.length
    ? `<div class="fin-scroll"><table class="viz-tbl tx-tbl"><tr><th>Date</th><th>Charge</th><th>Amount</th><th>Category</th></tr>${shown
        .slice(0, 200)
        .map(
          (t) => `<tr${t.rc ? ' class="has-rc"' : ""}><td>${esc(fmtDate(t.d))}</td><td>${esc(t.n)}${t.p ? ' <span class="fin-pill">pending</span>' : ""}${rcPill(t)}${t.svc ? ` <span class="fin-pill svc-pill">via ${esc(t.svc)}</span>` : ""}${t.rc?.sub ? ' <span class="fin-pill sub-pill">subscription</span>' : ""}${VIA[t.via] ? ` <span class="fin-pill">${VIA[t.via]}</span>` : ""}${t.u ? ` <span class="fin-pill odd-pill" title="${esc(t.u)}">unusual</span>` : ""}<small class="muted tx-sub">${esc(t.a)}${t.rc?.s ? ` · “${esc(t.rc.s)}”` : ""}${t.items?.length ? ` · ${esc(t.items.slice(0, 4).join("; "))}${t.items.length > 4 ? ` +${t.items.length - 4} more` : ""}` : ""}</small></td>${cell(money(t.amt), t.amt < 0 ? "pos" : "")}
          <td><input class="tx-cat" list="catOptions" data-tx="${esc(t.id)}" data-name="${esc(t.n)}" value="${esc(t.cat)}" aria-label="Category for ${esc(t.n)}"${actions.setCategory ? "" : " disabled"}><div class="tx-rule" hidden></div>${t.amt > 0 && actions.markTx ? `<select class="tx-rep" data-src="${esc(t.src || t.id)}" aria-label="Does ${esc(t.n)} repeat?">${opts([["", t.rep ? "Not repeating" : "↻ Repeats?"], ["monthly", "↻ Monthly"], ["quarterly", "↻ Every 3 months"], ["annual", "↻ Yearly"]], t.rep || "")}</select>` : ""}</td></tr>`,
        )
        .join("")}</table></div>${shown.length > 200 ? `<p class="fin-note">Showing 200 of ${shown.length}. Search to narrow it down.</p>` : ""}`
    : `<p class="muted">No transactions match.</p>`;
  $("#txList").querySelectorAll(".tx-cat").forEach((inp) =>
    inp.addEventListener("change", async () => {
      const label = inp.value.trim();
      const code = !label ? null : /^not spending$/i.test(label) ? EXCLUDED : catCode(label);
      inp.disabled = true;
      try {
        await actions.setCategory(inp.dataset.tx, code, () => {
          // Offer a rule for the merchant, shown after the redraw.
          if (!code || code === EXCLUDED) return;
          const row = root.querySelector(`.tx-cat[data-tx="${CSS.escape(inp.dataset.tx)}"]`);
          const box = row?.parentElement.querySelector(".tx-rule");
          if (!box) return;
          const name = inp.dataset.name;
          box.hidden = false;
          box.innerHTML = `<button type="button" class="linkish">Always file “${esc(name)}” as ${esc(label)}</button>`;
          box.querySelector("button").onclick = () => actions.addRule(label, name.toLowerCase());
        });
      } catch (err) {
        inp.disabled = false;
        inp.setCustomValidity(err?.message || "Couldn't save.");
        inp.reportValidity();
      }
    }),
  );

  $("#txList").querySelectorAll(".tx-rep").forEach((sel) =>
    sel.addEventListener("change", () => {
      sel.disabled = true;
      actions.markTx(sel.dataset.src, sel.value || null);
    }),
  );

  // Bills that switched servicers, then upcoming renewals
  drawSwitches($("#switches"), snap, actions);
  drawRenewals($("#renewals"), snap, actions);

  // Filters
  root.querySelectorAll("[data-p]").forEach((el) =>
    el.addEventListener("change", () => setPrefs({ [el.dataset.p]: el.type === "number" ? +el.value : el.value })),
  );
}

const FREQ_NAME = { weekly: "weekly", monthly: "monthly", quarterly: "every 3 months", annual: "yearly", irregular: "uneven" };
// A subscription's name: your own name for it, if you gave one, with the name it's billed under beside it.
export function subLabel(r, bold) {
  const main = esc(r.label || r.name);
  return `${bold ? `<b>${main}</b>` : main}${r.label ? ` <small class="muted">billed as ${esc(r.name)}</small>` : ""}`;
}

// Controls on every subscription or bill found: its type (subscription, bill, or not recurring at all) and how often
// it bills. Each choice is remembered; "Automatic" goes back to what the dashboard worked out.
export function subFixSelect(r, actions) {
  if (!actions?.setSub) return "";
  const name = esc(r.name);
  const type = `<select class="sub-type" data-key="${esc(r.key)}"${r.manual ? ` data-man="${esc(r.manualId || r.key.slice(4))}"` : ""} aria-label="Type of ${name}" title="What this is">${opts(
    [
      ...(r.kind === "trial" ? [["trial", "Trial"]] : []),
      ["subscription", "Subscription"],
      ["bill", "Bill"],
      ["reload", "Auto reload"],
      ...(r.kind !== "reload" ? [["cancel", "Unsubscribed"]] : []),
      ["off", r.manual ? "Remove" : "Not recurring"],
      ...(r.kindFixed ? [["auto", "Automatic"]] : []),
    ],
    r.kind,
  )}</select>`;
  const freq = `<select class="sub-freq" data-key="${esc(r.key)}" aria-label="How often ${name} bills" title="How often">${opts(
    [...(r.freq ? [] : [["", "How often?"]]), ["weekly", "Weekly"], ["monthly", "Monthly"], ["quarterly", "Every 3 months"], ["annual", "Yearly"], ...(r.fixed ? [["auto", "Automatic"]] : [])],
    r.freq || "",
  )}</select>`;
  const rename = `<button type="button" class="linkish sub-rename" data-key="${esc(r.key)}" data-label="${esc(r.label || "")}" title="Your own name for it; the billed name stays">✎ ${r.label ? "Rename" : "Name"}</button>`;
  const tag = `<select class="sub-tag" data-key="${esc(r.key)}" aria-label="Tag for ${name}" title="Tag, for filtering">${opts([["none", "No tag"], ...SUB_TAGS.map((t) => [t, `#${t}`]), ...(r.tagFixed ? [["auto", "Automatic tag"]] : [])], r.tag || "none")}</select>`;
  return `<span class="sub-ctl">${type}${r.manual || r.kind === "reload" ? "" : freq}${r.manual ? "" : tag}${r.manual ? "" : rename}</span>`;
}
export function wireSubFix(root, actions) {
  if (!root || !actions?.setSub) return;
  root.querySelectorAll(".sub-type").forEach((sel) =>
    sel.addEventListener("change", () => {
      const v = sel.value;
      sel.disabled = true;
      if (v === "off" && sel.dataset.man) return actions.removeManual(sel.dataset.man);
      if (v === "cancel") return actions.setSub(sel.dataset.key, { cancel: new Date().toISOString().slice(0, 10) });
      actions.setSub(sel.dataset.key, v === "off" ? { off: 1 } : { kind: v === "trial" ? "auto" : v });
    }),
  );
  root.querySelectorAll(".sub-rename").forEach((btn) =>
    btn.addEventListener("click", () => {
      const inp = document.createElement("input");
      inp.className = "sub-name-in";
      inp.maxLength = 60;
      inp.value = btn.dataset.label;
      inp.placeholder = "Your name (blank = none)";
      inp.setAttribute("aria-label", "Your name for this subscription");
      btn.replaceWith(inp);
      inp.focus();
      let done = false;
      const save = () => {
        if (done) return;
        done = true;
        const v = inp.value.trim();
        if (v === btn.dataset.label) return void inp.replaceWith(btn);
        inp.disabled = true;
        actions.setSub(btn.dataset.key, { label: v || "auto" });
      };
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") save();
        if (e.key === "Escape") (done = true), inp.replaceWith(btn);
      });
      inp.addEventListener("blur", save);
    }),
  );
  root.querySelectorAll(".sub-tag").forEach((sel) =>
    sel.addEventListener("change", () => {
      sel.disabled = true;
      actions.setSub(sel.dataset.key, { tag: sel.value });
    }),
  );
  root.querySelectorAll(".sub-freq").forEach((sel) =>
    sel.addEventListener("change", () => {
      if (!sel.value) return;
      sel.disabled = true;
      actions.setSub(sel.dataset.key, { freq: sel.value });
    }),
  );
}

// Switched servicers: a bill that didn't come (or stopped) next to a similar charge from a new merchant around the due
// date, to confirm as the same bill under its new servicer; a picker for choosing the charge yourself; and the switches
// you confirmed, which can be undone. Hidden when there's nothing to show.
function drawSwitches(el, snap, actions) {
  const list = snap.switches || [];
  const done = snap.switched || [];
  if (!list.length && !done.length) return void (el.hidden = true);
  el.hidden = false;
  const can = !!actions.moveBill;
  const nm = (s) => esc(s.label || s.name);
  const status = (s) =>
    s.stopped ? `stopped after ${esc(fmtDate(s.last))}` : `<span class="fin-pill odd-pill">missed</span> due ${esc(fmtDate(s.due))}, last paid ${esc(fmtDate(s.last))}`;
  const data = (s, c) => `data-key="${esc(s.key)}" data-k="${esc(c.k)}" data-from="${esc(s.name)}" data-to="${esc(c.name)}" data-on="${esc(c.d)}"`;
  const row = (s) => {
    const c = s.suggest;
    const pick = s.picks?.length
      ? `<select class="sw-pick" data-key="${esc(s.key)}" data-from="${esc(s.name)}" aria-label="New servicer for ${nm(s)}"><option value="">${c ? "Another charge…" : "Pick the new servicer's charge…"}</option>${s.picks
          .filter((p) => !c || p.k !== c.k)
          .map((p) => `<option value="${esc(p.k)}" data-to="${esc(p.name)}" data-on="${esc(p.d)}">${esc(p.name)} · ${esc(money(p.amt))} · ${esc(fmtDate(p.d))}${p.a ? ` · ${esc(p.a)}` : ""}</option>`)
          .join("")}</select>`
      : `<small class="muted">No similar charge since it was last paid.</small>`;
    return `<tr><td>${nm(s)}${s.label ? ` <small class="muted">billed as ${esc(s.name)}</small>` : ""}<small class="muted tx-sub">${esc(money(s.amount))} ${esc(FREQ_NAME[s.freq] || s.freq)} · ${status(s)}</small></td>
      <td>${
        c
          ? `<b>${esc(c.name)}</b><small class="muted tx-sub">${esc(money(c.amt))} on ${esc(fmtDate(c.d))}${c.a ? ` · ${esc(c.a)}` : ""}${c.sameCat ? " · same category" : ""}</small>`
          : '<small class="muted">No likely match found</small>'
      }</td>
      <td>${
        can
          ? `<span class="sub-ctl">${c ? `<button type="button" class="btn btn-sm btn-primary sw-yes" ${data(s, c)}>Same bill, new servicer</button><button type="button" class="btn btn-sm sw-no" data-key="${esc(s.key)}" data-k="${esc(c.k)}">Not it</button>` : ""}${pick}</span>`
          : ""
      }</td></tr>`;
  };
  el.innerHTML = `<h2 class="fin-h">Switched servicers</h2>
    <p class="muted fin-sub">Bills that didn't come when expected (or stopped), with any similar charge to a new merchant around the same time. Confirm one and the new servicer's charges count as the same bill: it keeps its history, name, tag and type, leaves the missed list and stays in the forecast.</p>
    ${list.length ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>Bill</th><th>Likely new servicer</th><th></th></tr>${list.map(row).join("")}</table></div>` : ""}
    ${
      done.length
        ? `<details class="fin-sub"${list.length ? "" : " open"}><summary>Switches you confirmed (${done.length})</summary>${done
            .map((d) => `<div class="btn-row">${esc(d.name)}: ${esc(d.from)} → <b>${esc(d.to)}</b>${d.on ? ` since ${esc(fmtDate(d.on))}` : ""}${can ? ` <button type="button" class="btn btn-sm" data-unmove="${esc(d.key)}">Undo</button>` : ""}</div>`)
            .join("")}</details>`
        : ""
    }
    <p class="fin-note">A match is a charge after the bill's last payment, to a merchant you hadn't paid before it, within about 15% of the usual amount (more for bills that vary), near the due date; the same category and account count in its favor. "Not it" won't suggest that merchant for that bill again.</p>`;
  if (!can) return;
  el.querySelectorAll(".sw-yes").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.moveBill(b.dataset.key, { k: b.dataset.k, fromName: b.dataset.from, toName: b.dataset.to, on: b.dataset.on }))));
  el.querySelectorAll(".sw-no").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.notMoved(b.dataset.key, b.dataset.k))));
  el.querySelectorAll("[data-unmove]").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.moveBill(b.dataset.unmove, null))));
  el.querySelectorAll(".sw-pick").forEach((sel) =>
    sel.addEventListener("change", () => {
      const o = sel.selectedOptions[0];
      if (!sel.value) return;
      sel.disabled = true;
      actions.moveBill(sel.dataset.key, { k: sel.value, fromName: sel.dataset.from, toName: o.dataset.to, on: o.dataset.on });
    }),
  );
}

// Upcoming renewals: the next 60 days, ones that didn't come when expected, and renewal or trial emails for services
// not found otherwise. Plus adding a subscription by hand and bringing back ones marked "not a subscription".
function drawRenewals(el, snap, actions) {
  const list = snap.renewals;
  if (!list) return void (el.innerHTML = `<h2 class="fin-h">Upcoming renewals</h2>${noData("renewals")}`);
  const today = new Date().toISOString().slice(0, 10);
  const inDays = (d) => Math.round((new Date(`${d}T12:00:00`) - new Date(`${today}T12:00:00`)) / 864e5);
  const swKeys = new Set((snap.switches || []).map((s) => s.key));
  const when = (r) => (r.missed ? `<span class="fin-pill odd-pill" title="Expected ${esc(fmtDate(r.d))} and not seen yet">missed</span>${swKeys.has(r.key) ? ' <button type="button" class="linkish sw-jump">new servicer?</button>' : ""}` : inDays(r.d) <= 0 ? "today" : inDays(r.d) === 1 ? "tomorrow" : `in ${inDays(r.d)} days`);
  const tags = (r) =>
    `${subTags(r)}${r.likely ? ' <span class="fin-pill svc-pill" title="One charge from a service that usually bills yearly. Correct it if it isn\'t.">likely yearly</span>' : ""}${r.manual ? ' <span class="fin-pill svc-pill">added by you</span>' : ""}${r.marked ? ' <span class="fin-pill svc-pill">marked by you</span>' : ""}${
      r.notice ? ` <a class="fin-pill rc-pill" href="${esc(receiptUrl(r.notice.g))}" target="_blank" rel="noopener noreferrer" title="${esc(r.notice.s || "")}">✉ ${r.notice.kind === "trial" ? "trial ending" : r.notice.kind === "price" ? "price change" : "renewal notice"}</a>` : ""
    }`;
  const rows = list
    .map(
      (r) =>
        `<tr${r.missed ? ' class="missed-row"' : ""}><td class="nw">${esc(fmtDate(r.d))}<small class="muted tx-sub">${when(r)}</small></td><td>${subLabel(r)}${tags(r)}<small class="muted tx-sub">${esc(r.kind === "trial" ? "trial ends" : FREQ_NAME[r.freq] || r.freq || "")}${r.kind === "bill" ? " · bill" : ""}${r.wasName ? ` · was ${esc(r.wasName)}` : ""}${r.kindFixed || r.fixed || r.label ? " · set by you" : ""}</small></td>${cell(r.amount ? money(r.amount) + (r.was ? `<small class="muted tx-sub">was ${money(r.was)}</small>` : "") : "—")}<td>${subFixSelect(r, actions)}</td></tr>`,
    )
    .join("");
  const yearly = list.filter((r) => !r.missed && (r.freq === "annual" || r.freq === "quarterly"));
  el.innerHTML = `<div class="viz-head"><h2 class="fin-h">Upcoming renewals</h2>${actions.addManual ? '<button type="button" class="btn btn-sm" id="addSub">Add a subscription</button>' : ""}</div>
    <p class="muted fin-sub">Next 60 days${yearly.length ? `, including ${yearly.length} yearly or quarterly renewal${yearly.length === 1 ? "" : "s"} (${money(sum(yearly.map((r) => r.amount)))})` : ""}. You get an alert a week before a yearly, quarterly or trial renewal, and when one doesn't show up.</p>
    <form id="subForm" class="stack-form" hidden>
      <div class="budget-grid">
        <label>Name<input name="name" required maxlength="60"></label>
        <label>Amount<input name="amount" type="number" min="0" step="0.01" inputmode="decimal" required></label>
        <label>How often<select name="freq">${opts([["monthly", "Monthly"], ["quarterly", "Every 3 months"], ["annual", "Yearly"]], "annual")}</select></label>
        <label>Next charge<input name="next" type="date" required value="${today}"></label>
        <label>Kind<select name="kind">${opts([["subscription", "Subscription"], ["bill", "Bill"]], "subscription")}</select></label>
      </div>
      <div class="btn-row"><button class="btn btn-primary" type="submit">Add</button><button class="btn" type="button" data-cancel>Cancel</button></div>
    </form>
    ${list.length ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>When</th><th>Name</th><th>Amount</th><th></th></tr>${rows}</table></div>` : '<p class="muted">Nothing expected in the next 60 days.</p>'}
    ${
      snap.hiddenSubs?.length && actions.setSub
        ? `<details class="fin-sub"><summary>Marked not recurring (${snap.hiddenSubs.length})</summary>${snap.hiddenSubs.map((h) => `<div class="btn-row">${esc(h.name)} <button type="button" class="btn btn-sm" data-unhide="${esc(h.key)}">Bring back</button></div>`).join("")}</details>`
        : ""
    }
    <p class="fin-note">Dates come from your charges, 5 years of email receipts (yearly ones often only show there), renewal, trial-ending and price-change emails, and a list of services that usually bill yearly ("likely yearly"). Set each one's type (subscription, bill, auto reload, unsubscribed or not recurring), give it your own name (the billed name stays beside it) and how often it bills with the menus beside it; your choice is kept. Use ↻ on a charge under Transactions to mark it as repeating, or add one yourself.</p>`;
  wireSubFix(el, actions);
  el.querySelectorAll(".sw-jump").forEach((b) => (b.onclick = () => el.parentElement.querySelector("#switches")?.scrollIntoView({ behavior: "smooth", block: "start" })));
  el.querySelectorAll("[data-unhide]").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.setSub(b.dataset.unhide, { off: 0 }))));
  const form = el.querySelector("#subForm");
  const add = el.querySelector("#addSub");
  if (add) add.onclick = () => (form.hidden = !form.hidden);
  form.querySelector("[data-cancel]").onclick = () => (form.hidden = true);
  form.onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(form);
    form.querySelector("button[type=submit]").disabled = true;
    actions.addManual({ name: String(f.get("name")).trim(), amount: +f.get("amount"), freq: f.get("freq"), next: f.get("next"), kind: f.get("kind") });
  };
}

// A link to the email receipt behind a charge, titled with what the email said.
export function rcPill(t) {
  const r = t.rc;
  if (!r?.g) return "";
  const title = r.inf
    ? `No email matched this charge. Named from the ${r.m} receipt of ${fmtDate(r.d)} for the same amount${r.via ? ` through ${r.via}` : ""}. Opens that email.`
    : `Email receipt from ${r.m}${r.via ? ` (through ${r.via})` : ""}, ${fmtDate(r.d)}${r.s ? `: ${r.s}` : ""}. Opens it in Gmail.`;
  return ` <a class="fin-pill rc-pill${r.inf ? " rc-inf" : ""}" href="${esc(receiptUrl(r.g))}" target="_blank" rel="noopener noreferrer" title="${esc(title)}">✉ ${r.inf ? "like earlier" : "receipt"}</a>`;
}
// Tags for a subscription or bill: the payment service it goes through and a link to its latest email receipt.
export function subTags(r) {
  return `${r.tag ? ` <span class="fin-pill tag-pill">#${esc(r.tag)}</span>` : ""}${r.via ? ` <span class="fin-pill svc-pill">via ${esc(r.via)}</span>` : ""}${r.fromEmail ? ' <span class="fin-pill sub-pill" title="Found from repeating email receipts; your bank history is too short to show it repeating.">from email</span>' : ""}${
    r.g ? ` <a class="fin-pill rc-pill" href="${esc(receiptUrl(r.g))}" target="_blank" rel="noopener noreferrer" title="${esc(`${r.receipts} email receipt${r.receipts === 1 ? "" : "s"}${r.rsub ? ", reading like a subscription" : ""}. Opens the latest in Gmail.`)}">✉ ${r.receipts}</a>` : ""
  }`;
}

// Category names to offer: Plaid's spending categories, your own, and the ones in your data.
function catChoices(present, custom = []) {
  const pretty = (code) => code.charAt(0) + code.slice(1).toLowerCase().replace(/_/g, " ").replace(/ and /g, " & ");
  const plaid = PLAID_CATEGORIES.filter((c) => !/^(INCOME|TRANSFER_)/.test(c)).map(pretty);
  return [...new Set([...plaid, ...custom, ...present, "Not spending"])].sort((a, b) => a.localeCompare(b));
}

function fmtDate(d, withYear = false) {
  if (!d) return "—";
  const t = new Date(`${d}T00:00:00`);
  return isNaN(t) ? d : t.toLocaleDateString("en-US", withYear ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" });
}

// ---------- Accounts tab ----------

const TYPE_ORDER = ["checking", "savings", "credit", "brokerage", "retirement", "loan"];
const TYPE_NAME = { checking: "Checking", savings: "Savings", credit: "Credit cards", brokerage: "Brokerage", retirement: "Retirement", loan: "Loans", other: "Other assets" };

export const tipAttrs = (v, l) => (tooltip(), hit(v, l));

export function renderAccounts(root, snap, prefs, setPrefs) {
  const P = { acctGroup: "type", acctSort: "balance", ...prefs };
  const accts = snap.allAccounts;
  const debts = snap.debts;
  let acctHtml = noData("account list");
  if (accts?.length) {
    const groupKey = (a) => (P.acctGroup === "institution" ? a.institution || "Other" : a.type || "other");
    const groups = new Map();
    for (const a of accts) (groups.get(groupKey(a)) || groups.set(groupKey(a), []).get(groupKey(a))).push(a);
    const order = [...groups.keys()].sort((a, b) =>
      P.acctGroup === "type" ? (TYPE_ORDER.indexOf(a) + 99) % 99 - (TYPE_ORDER.indexOf(b) + 99) % 99 : a.localeCompare(b),
    );
    acctHtml = `<div class="fin-scroll"><table class="viz-tbl">${order
      .map((g) => {
        const list = groups.get(g).sort((a, b) => (P.acctSort === "name" ? a.name.localeCompare(b.name) : Math.abs(b.balance) - Math.abs(a.balance)));
        return `<tr class="sec"><td colspan="3" class="acct-span">${esc(P.acctGroup === "type" ? TYPE_NAME[g] || g : g)}</td><td>${money(sum(list.map((a) => a.balance)))}</td></tr>${list
          .map(
            (a) =>
              `<tr><td>${esc(a.name)}</td><td class="muted acct-meta">${esc(P.acctGroup === "type" ? a.institution || "" : TYPE_NAME[a.type] || a.type || "")}</td><td class="muted acct-meta">${esc(a.balanceKind || "")}</td>${cell(money(a.balance))}</tr>`,
          )
          .join("")}`;
      })
      .join("")}</table></div>`;
  }

  // Investments: brokerage and retirement accounts (or the target tab's grouped list).
  const inv = accts?.filter((a) => a.type === "brokerage" || a.type === "retirement");
  const invList = inv?.length ? inv : (snap.investments?.groups || []).flatMap((g) => g.accounts.map((a) => ({ ...a, institution: g.name })));
  const invTotal = sum(invList.map((a) => a.balance));

  root.innerHTML = `
  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Accounts</h2>
      <div class="viz-opts">
        <select data-p="acctGroup" aria-label="Group by">${opts([["type", "By type"], ["institution", "By institution"]], P.acctGroup)}</select>
        <select data-p="acctSort" aria-label="Sort">${opts([["balance", "Largest first"], ["name", "A–Z"]], P.acctSort)}</select>
      </div></div>
    ${acctHtml}
    <p class="fin-note">Bank accounts show the available balance (after pending activity); others show the current balance, which for a credit card is what you owe. Brokerage and cash-management accounts show what their investments are worth when the bank shares holdings. If an account shows the wrong balance, pick another under Settings → Accounts → Balance, or enter your own number.</p>
  </div>

  <div class="panel">
    <h2 class="fin-h">Investments</h2>
    ${invList.length ? `<div class="fin-big">${money(invTotal)}</div><div class="fin-scroll"><table class="viz-tbl">${hbarRows(
      invList.sort((a, b) => b.balance - a.balance).map((a) => ({ label: a.name, value: a.balance, extra: [esc(a.institution || "")] })),
      money,
      ["Account", "", "Balance", ""],
    )}</table></div><p class="fin-note">Read from holdings, so accounts appear even when they send no transactions.</p>` : noData("investment balances")}
  </div>

  <div class="panel">
    <h2 class="fin-h">Debt</h2>
    ${
      debts?.length
        ? `<div class="fin-big">${money(sum(debts.map((d) => d.balance)))}</div><div class="fin-scroll"><table class="viz-tbl"><tr><th>Account</th><th>Owed</th><th>APR</th><th>Payment</th><th>Next due</th><th>Payments left</th><th>Paid off</th></tr>${debts
            .sort((a, b) => b.balance - a.balance)
            .map(
              (d) =>
                `<tr><td>${esc(d.name)}${d.institution ? ` <span class="muted">· ${esc(d.institution)}</span>` : ""}</td>${cell(money(d.balance))}${cell(d.apr != null ? `${d.apr}%` : "—")}${cell(d.minPayment != null ? money(d.minPayment) : "—")}${cell(esc(fmtDate(d.due)))}${cell(d.left == null ? "—" : String(d.left))}${cell(d.payoff ? esc(fmtDate(d.payoff, true)) : "—")}</tr>`,
            )
            .join("")}</table></div><p class="fin-note">Rates, minimums and due dates appear when the lender provides them.</p>`
        : noData("debt details")
    }
  </div>`;
  root.querySelectorAll("[data-p]").forEach((el) => el.addEventListener("change", () => setPrefs({ [el.dataset.p]: el.value })));
}
