// Week, Plan and Taxes tabs, plus the investment breakdown (Net worth tab) and subscription audit (Spending tab).
// Numbers come from snapshot fields built in insights.js; choices you make here are saved to the rules doc or,
// for what-if inputs, kept in this browser.

import { WRITE_OFFS, PER_YEAR, addMonthsDay } from "./insights.js";
import { subTags, subFixSelect, wireSubFix, subLabel } from "./widgets.js";
import { SUB_TAGS } from "./insights.js";
import { appendTaxPanels, formsFor, from1098 } from "./taxes.js";

const money = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const short = (n) => (Math.abs(n) >= 1000 ? `${n < 0 ? "−" : ""}$${(Math.abs(n) / 1000).toFixed(Math.abs(n) >= 10000 ? 0 : 1)}k` : money0(n));
const sum = (a) => a.reduce((s, v) => s + v, 0);
const r2 = (n) => Math.round(n * 100) / 100;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDay = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—");
const fmtMonth = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", year: "numeric" }) : "—");
const days = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 864e5);
const todayOf = (snap) => snap.forecast?.accounts?.[0]?.points?.[0]?.d || new Date().toISOString().slice(0, 10);
const tile = (v, label, cls = "") => `<div class="fin-tile"><b class="${cls}">${v}</b><span>${label}</span></div>`;
const diffCls = (n) => (n > 0 ? "neg" : n < 0 ? "pos" : "");
const signed0 = (n) => (n > 0 ? "+" : "") + money0(n);
const pick = (o, k, d) => (o?.[k] === undefined || o?.[k] === "" || o?.[k] === null ? d : o[k]);
const bar = (v, max, cls = "s1", tip) =>
  `<svg viewBox="0 0 100 10" preserveAspectRatio="none" class="viz-hbar"><rect class="track" width="100" height="10" rx="1.5"/><rect class="${cls}" width="${Math.max(0.5, Math.min(100, (v / (max || 1)) * 100))}" height="10" rx="1.5" ${tip || ""}/></svg>`;

// ---------- Week ----------

export function renderWeek(root, snap, prefs, setPrefs, tip) {
  const weeks = snap.weekly || [];
  if (!weeks.length) return void (root.innerHTML = `<div class="panel"><p class="muted">Not enough history for a weekly summary yet.</p></div>`);
  // Early in a week, start on last week.
  const i = Math.min(prefs.week === undefined ? (weeks[0].elapsed < 3 && weeks.length > 1 ? 1 : 0) : +prefs.week, weeks.length - 1);
  const w = weeks[i];
  const partial = w.elapsed < 7;
  const typical = partial ? r2((w.typical * w.elapsed) / 7) : w.typical;
  const inc = w.income;
  const incTotal = inc.pay + inc.contract + inc.other;
  const nw = w.netWorth;
  const label = (x, k) => `${fmtDay(x.start)} – ${fmtDay(x.end)}${k === 0 ? " (this week)" : k === 1 ? " (last week)" : ""}`;
  const catMax = Math.max(1, ...w.cats.map((c) => Math.max(c.amount, partial ? (c.typical * w.elapsed) / 7 : c.typical)));
  root.innerHTML = `
  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Week of ${esc(fmtDay(w.start))}</h2>
      <label class="viz-inline">Week <select id="wkSel">${weeks.map((x, k) => `<option value="${k}"${k === i ? " selected" : ""}>${esc(label(x, k))}</option>`).join("")}</select></label></div>
    <div class="fin-tiles">
      ${tile(money0(w.spend), `spent${partial ? ` in ${w.elapsed} day${w.elapsed === 1 ? "" : "s"} so far` : ""} · typical ${money0(typical)}`, w.spend > typical * 1.25 ? "neg" : "")}
      ${tile(money0(incTotal), `income${inc.contract ? ` · ${money0(inc.contract)} contract` : ""}`)}
      ${inc.partner ? tile(money0(inc.partner), `from ${esc(snap.names?.partner || "partner")}`) : ""}
      ${nw ? tile(signed0(nw.to - nw.from), `net worth of linked accounts, ${fmtDay(nw.d0)} to ${fmtDay(nw.d1)}`, nw.to - nw.from < 0 ? "neg" : "pos") : ""}
    </div>
    <p class="fin-note">Typical: the average week over the ${partial ? "previous weeks, scaled to the days so far" : "eight weeks before"}. Spending covers the accounts set under Settings → Spending tab covers.</p>
  </div>
  ${
    w.unusual.length
      ? `<div class="panel"><h2 class="fin-h">Unusual this week</h2>${w.unusual.map((u) => `<div class="fin-alert warn">${esc(fmtDay(u.d))}: ${esc(u.text)}</div>`).join("")}</div>`
      : ""
  }
  <div class="fin-two fin-two-flush">
    <div class="panel"><h2 class="fin-h">By category</h2>
      ${
        w.cats.length
          ? `<div class="fin-scroll"><table class="viz-tbl"><tr><th>Category</th><th></th><th>This week</th><th>Typical</th></tr>${w.cats
              .map((c) => {
                const t = partial ? (c.typical * w.elapsed) / 7 : c.typical;
                return `<tr><td>${esc(c.cat)}</td><td class="viz-barcell">${bar(Math.max(0, c.amount), catMax, c.amount > t * 1.5 && c.amount - t > 50 ? "s2" : "s1", tip(money(c.amount), c.cat))}</td><td class="${c.amount > t * 1.5 && c.amount - t > 50 ? "neg" : ""}">${money0(c.amount)}</td><td class="muted">${money0(t)}</td></tr>`;
              })
              .join("")}</table></div>`
          : `<p class="muted">No spending this week.</p>`
      }
    </div>
    <div class="panel"><h2 class="fin-h">Biggest charges</h2>
      ${
        w.top.length
          ? `<table class="viz-tbl">${w.top.map((t) => `<tr><td>${esc(t.n)}<small class="muted tx-sub">${esc(fmtDay(t.d))} · ${esc(t.cat)}</small></td><td>${money(t.amt)}</td></tr>`).join("")}</table>`
          : `<p class="muted">None.</p>`
      }
    </div>
  </div>
  <div class="fin-two fin-two-flush">
    <div class="panel"><h2 class="fin-h">Bills &amp; subscriptions charged</h2>
      ${w.renewed.length ? `<table class="viz-tbl">${w.renewed.map((r) => `<tr><td>${esc(r.name)}<small class="muted tx-sub">${esc(fmtDay(r.d))} · ${esc(r.freq)}</small></td><td>${money(r.amt)}</td></tr>`).join("")}</table>` : `<p class="muted">None this week.</p>`}
    </div>
    <div class="panel"><h2 class="fin-h">Coming up the next 7 days</h2>
      ${
        w.upcoming.length
          ? `<table class="viz-tbl">${w.upcoming.map((r) => `<tr><td>${esc(r.name)}<small class="muted tx-sub">${esc(fmtDay(r.d))} · ${esc(r.kind)}</small></td><td>${money(r.amt)}</td></tr>`).join("")}</table><p class="fin-note">Total ${money(sum(w.upcoming.map((r) => r.amt)))}.</p>`
          : `<p class="muted">Nothing expected.</p>`
      }
    </div>
  </div>
  <div class="panel"><h2 class="fin-h">Income</h2>
    <table class="viz-tbl"><tr><td>Paychecks</td><td>${money(inc.pay)}</td></tr><tr><td>Contract checks</td><td>${money(inc.contract)}</td></tr><tr><td>Other income</td><td>${money(inc.other)}</td></tr>${
      inc.partner ? `<tr><td>From ${esc(snap.names?.partner || "partner")} (not income)</td><td>${money(inc.partner)}</td></tr>` : ""
    }</table>
  </div>`;
  root.querySelector("#wkSel").onchange = (e) => setPrefs({ week: +e.target.value });
}

// ---------- Plan: cash forecast, goals, debt payoff ----------

function forecastChart(f, lowAt, width) {
  const W = Math.max(300, Math.min(1100, width || 640)),
    H = 170,
    padL = 50,
    padR = 8,
    padT = 10,
    padB = 20;
  const vals = f.points.map((p) => p.b);
  let lo = Math.min(0, lowAt, ...vals),
    hi = Math.max(...vals, lowAt + 1);
  const pad = (hi - lo) * 0.08 || 1;
  lo -= pad;
  hi += pad;
  const x = (i) => padL + (i / (f.points.length - 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  let g = "";
  for (const v of [hi - pad, (hi + lo) / 2, lo + pad]) g += `<line class="viz-grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(short(v))}</text>`;
  if (lo < 0) g += `<line class="viz-base" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}"/>`;
  g += `<line class="fc-low" x1="${padL}" x2="${W - padR}" y1="${y(lowAt)}" y2="${y(lowAt)}"/>`;
  for (const i of [0, 15, 30, 45, 60]) if (f.points[i]) g += `<text class="viz-tick" x="${x(i)}" y="${H - 5}" text-anchor="${i === 0 ? "start" : i === 60 ? "end" : "middle"}">${i === 0 ? "Today" : esc(fmtDay(f.points[i].d))}</text>`;
  g += `<path class="viz-line" d="${f.points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.b).toFixed(1)}`).join("")}"/>`;
  const mi = f.points.indexOf(f.min);
  g += `<circle class="viz-dot${f.min.b < lowAt ? " fc-bad" : ""}" cx="${x(mi)}" cy="${y(f.min.b)}" r="4"/>`;
  return `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Projected balance of ${esc(f.name)}, lowest ${esc(money(f.min.b))} on ${esc(fmtDay(f.min.d))}">${g}</svg>`;
}

function simulateDebts(list, extra, order) {
  const ds = list.map((d) => ({ ...d, bal: d.balance, interest: 0, month: null }));
  let m = 0;
  while (ds.some((d) => d.bal > 0.005) && m < 600) {
    m++;
    let pool = extra;
    for (const d of ds) {
      if (d.bal <= 0.005) {
        pool += d.min; // a paid-off debt's payment rolls into the next one
        continue;
      }
      const i = (d.bal * d.apr) / 100 / 12;
      d.bal += i;
      d.interest += i;
      const p = Math.min(d.min, d.bal);
      d.bal -= p;
      pool += d.min - p;
    }
    const targets = ds.filter((d) => d.bal > 0.005).sort(order === "snowball" ? (a, b) => a.bal - b.bal : (a, b) => b.apr - a.apr || a.bal - b.bal);
    for (const t of targets) {
      const p = Math.min(pool, t.bal);
      t.bal -= p;
      pool -= p;
    }
    for (const d of ds) if (d.bal <= 0.005 && d.month == null) d.month = m;
  }
  const stuck = ds.some((d) => d.bal > 0.005);
  return { months: stuck ? null : m, interest: r2(sum(ds.map((d) => d.interest))), debts: ds };
}

export function renderPlan(root, snap, cfg, prefs, setPrefs, actions, tip) {
  const today = todayOf(snap);
  const fc = snap.forecast || { accounts: [], lowAt: 100 };
  const chartW = (root.clientWidth || 680) - 44;
  // ---- goals ----
  const goals = cfg.goals || [];
  const accts = (snap.allAccounts || []).filter((a) => !["credit", "loan"].includes(a.type));
  const base = snap.goalsBase || { monthlySpend: 0 };
  const goalRow = (g) => {
    const target = g.kind === "emergency" ? r2((+g.months || 6) * base.monthlySpend) : +g.target || 0;
    const ids = Array.isArray(g.accounts) ? g.accounts : g.account ? [g.account] : [];
    const have = ids.length ? sum(accts.filter((a) => ids.includes(a.id)).map((a) => a.balance)) : +g.saved || 0;
    const left = Math.max(0, target - have);
    const months = g.date ? Math.max(1, Math.round(days(today, g.date) / 30.44)) : null;
    return { ...g, ids, target, have: r2(have), left: r2(left), perMonth: months && left ? r2(left / months) : null, months };
  };
  const rows = goals.map(goalRow);
  // ---- debts ----
  const edits = prefs.debtEdits || {};
  const debts = (snap.debts || [])
    .filter((d) => d.balance > 0)
    .map((d) => {
      const e = edits[d.name] || {};
      const apr = +pick(e, "apr", d.apr ?? 0);
      const min = +pick(e, "min", d.minPayment || Math.max(25, r2(d.balance * 0.01 + (d.balance * apr) / 1200)));
      return { name: d.name, balance: d.balance, apr, min, guessedApr: d.apr == null && e.apr === undefined, guessedMin: !d.minPayment && e.min === undefined };
    });
  const extra = +pick(prefs, "extra", 200);
  const order = prefs.order === "snowball" ? "snowball" : "avalanche";
  const plan = debts.length ? simulateDebts(debts, extra, order) : null;
  const minOnly = debts.length ? simulateDebts(debts, 0, order) : null;
  const other = debts.length ? simulateDebts(debts, extra, order === "snowball" ? "avalanche" : "snowball") : null;
  const when = (m) => (m == null ? "never at these payments" : fmtMonth(addMonthsDay(today, m)));

  root.innerHTML = `
  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Cash flow forecast · next ${fc.horizon || 60} days</h2>
      <label class="viz-inline">Warn below $<input id="lowAt" type="number" min="0" step="50" value="${esc(fc.lowAt)}"></label></div>
    ${
      fc.accounts.length
        ? fc.accounts
            .map(
              (f) => `<h3>${esc(f.name)} <span class="fin-pill${f.low ? " odd-pill" : ""}">${f.low ? `may dip to ${esc(money0(f.low.b))} on ${esc(fmtDay(f.low.d))}` : `lowest ${esc(money0(f.min.b))} on ${esc(fmtDay(f.min.d))}`}</span></h3>
      <div class="viz-box">${forecastChart(f, fc.lowAt, chartW)}</div>
      <details><summary>What's expected the next 30 days (${f.events.length})</summary><div class="fin-scroll"><table class="viz-tbl">${f.events
        .map((e) => `<tr><td>${esc(fmtDay(e.d))}</td><td>${esc(e.label)}</td><td class="${e.amt > 0 ? "pos" : ""}">${money(e.amt)}</td></tr>`)
        .join("")}<tr><td colspan="2" class="muted">Everything else, from the last 90 days</td><td>${money(f.daily * 30)} a month</td></tr></table></div></details>`,
            )
            .join("")
        : `<p class="muted">Mark a checking account personal or joint in Settings to see its forecast.</p>`
    }
    <p class="fin-note">Starts from today's balance, adds your paychecks, the bills and subscriptions found in your history, and the monthly joint contributions, then spreads everything else at its average of the last 90 days. A rough guide, not a promise.</p>
  </div>

  <div class="panel">
    <h2 class="fin-h">Savings goals</h2>
    ${
      rows.length
        ? `<div class="goal-list">${rows
            .map(
              (g, k) => `<div class="goal">
          <div class="goal-head"><b>${esc(g.name || "Goal")}</b><span>${money0(g.have)} of ${money0(g.target)}${g.target ? ` · ${Math.min(100, Math.round((g.have / g.target) * 100))}%` : ""}</span></div>
          ${bar(g.have, g.target || 1, g.have >= g.target ? "s1" : "s3", tip(money(g.have), g.name || "Goal"))}
          <p class="muted fin-sub">${
            g.have >= g.target && g.target
              ? "Reached."
              : g.perMonth
                ? `${money0(g.left)} to go: ${money0(g.perMonth)} a month for ${g.months} month${g.months === 1 ? "" : "s"} to reach it by ${esc(fmtMonth(g.date))}.`
                : `${money0(g.left)} to go.`
          }${g.kind === "emergency" ? ` Target: ${esc(g.months || 6)} months of your ${money0(base.monthlySpend)} average monthly spending.` : ""}</p>
          <details${prefs.openGoal === k ? " open" : ""}><summary>Edit</summary>
            <form class="stack-form goal-form" data-k="${k}"><div class="set-grid">
              <label>Name<input name="name" value="${esc(g.name)}"></label>
              ${
                g.kind === "emergency"
                  ? `<label>Months of spending<input name="months" type="number" min="1" max="24" step="1" value="${esc(g.months || 6)}"></label>`
                  : `<label>Target ($)<input name="target" type="number" min="0" step="100" value="${esc(g.target)}"></label>`
              }
              <label>Reach it by<input name="date" type="date" value="${esc(g.date || "")}"></label>
              <label>Saved amount ($)<small class="muted">Used when no account is picked.</small><input name="saved" type="number" min="0" step="50" value="${esc(g.saved ?? "")}"></label>
            </div>
            <fieldset><legend>Counts the balance of</legend><div class="goal-accts">${accts
              .map((a) => `<label class="check"><input type="checkbox" name="acct" value="${esc(a.id)}"${g.ids.includes(a.id) ? " checked" : ""}> ${esc(a.name)} (${money0(a.balance)})</label>`)
              .join("")}</div></fieldset>
            <div class="btn-row"><button class="btn btn-primary" type="submit">Save</button><button class="btn" type="button" data-del="${k}">Delete goal</button></div></form>
          </details></div>`,
            )
            .join("")}</div>`
        : `<p class="muted">No goals yet.</p>`
    }
    <div class="btn-row"><button class="btn" type="button" id="addEmergency"${goals.some((g) => g.kind === "emergency") ? " hidden" : ""}>Add an emergency fund</button><button class="btn" type="button" id="addGoal">Add a goal</button></div>
    <p class="error" role="alert" id="goalMsg"></p>
  </div>

  <div class="panel">
    <h2 class="fin-h">Debt payoff planner</h2>
    ${
      debts.length
        ? `<div class="viz-filters">
        <label>Extra each month ($)<input id="debtExtra" type="number" min="0" step="50" value="${esc(extra)}"></label>
        <label>Pay first<select id="order"><option value="avalanche"${order === "avalanche" ? " selected" : ""}>Highest rate (saves the most)</option><option value="snowball"${order === "snowball" ? " selected" : ""}>Smallest balance (quick wins)</option></select></label>
      </div>
      <div class="fin-tiles fin-gap">
        ${tile(esc(when(plan.months)), `debt-free with ${money0(extra)} extra a month`)}
        ${tile(money0(plan.interest), "interest from here")}
        ${minOnly.months != null && plan.months != null ? tile(money0(minOnly.interest - plan.interest), `interest saved vs. minimums only (debt-free ${esc(when(minOnly.months))})`, "pos") : tile(esc(when(minOnly.months)), "with minimum payments only")}
        ${
          other.months != null && plan.months != null
            ? Math.abs(other.interest - plan.interest) < 1
              ? tile("Same", `${order === "avalanche" ? "smallest-balance" : "highest-rate"} order costs the same here`)
              : tile(signed0(other.interest - plan.interest), `in interest with the ${order === "avalanche" ? "smallest-balance" : "highest-rate"} order instead (debt-free ${esc(when(other.months))})`)
            : ""
        }
      </div>
      <div class="fin-scroll"><table class="viz-tbl debt-tbl"><tr><th>Debt</th><th>Balance</th><th>Rate (%)</th><th>Monthly payment</th><th>Paid off</th><th>Interest</th></tr>${plan.debts
        .map(
          (d, k) =>
            `<tr><td>${esc(d.name)}</td><td>${money0(d.balance)}</td><td><input class="debt-in" data-k="${k}" data-f="apr" type="number" min="0" step="0.1" value="${esc(d.apr)}" aria-label="Rate for ${esc(d.name)}">${d.guessedApr ? '<small class="muted tx-sub">unknown, enter it</small>' : ""}</td><td><input class="debt-in" data-k="${k}" data-f="min" type="number" min="0" step="5" value="${esc(r2(d.min))}" aria-label="Payment for ${esc(d.name)}">${d.guessedMin ? '<small class="muted tx-sub">estimated</small>' : ""}</td><td>${esc(d.month == null ? "—" : fmtMonth(addMonthsDay(today, d.month)))}</td><td>${money0(d.interest)}</td></tr>`,
        )
        .join("")}</table></div>
      <p class="fin-note">Each month: interest is added, every debt gets its payment, then the extra (plus payments freed up by debts already paid off) goes to the ${order === "avalanche" ? "highest-rate" : "smallest"} debt. Rates and payments you type here are kept in this browser; loans' own rates are set in Settings → Manual accounts.</p>`
        : `<p class="muted">No debts with a balance. Cards come from your banks; add loans under Settings → Manual accounts.</p>`
    }
  </div>`;

  // ---- wiring ----
  root.querySelector("#lowAt").onchange = (e) => actions.saveCfg?.({ lowBalance: e.target.value === "" ? "" : +e.target.value });
  const saveGoals = async (next, open) => {
    try {
      await actions.saveCfg?.({ goals: next });
      setPrefs({ openGoal: open });
    } catch (err) {
      root.querySelector("#goalMsg").textContent = err?.message || String(err);
    }
  };
  root.querySelector("#addGoal").onclick = () => saveGoals([...goals, { id: `g${Date.now()}`, name: "New goal", target: 5000 }], goals.length);
  root.querySelector("#addEmergency").onclick = () => {
    const savings = accts.filter((a) => a.type === "savings").map((a) => a.id);
    saveGoals([{ id: `g${Date.now()}`, kind: "emergency", name: "Emergency fund", months: 6, accounts: savings }, ...goals], 0);
  };
  root.querySelectorAll(".goal-form").forEach((f) => {
    const k = +f.dataset.k;
    f.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(f);
      const g = { ...goals[k], name: String(fd.get("name") || "").trim() || "Goal", date: fd.get("date") || "", saved: fd.get("saved") === "" ? "" : +fd.get("saved"), accounts: fd.getAll("acct"), account: undefined };
      if (g.kind === "emergency") g.months = +fd.get("months") || 6;
      else g.target = +fd.get("target") || 0;
      saveGoals(goals.map((x, j) => (j === k ? g : x)), null);
    };
    f.querySelector("[data-del]").onclick = () => saveGoals(goals.filter((_, j) => j !== k), null);
  });
  const ex = root.querySelector("#debtExtra");
  if (ex) {
    ex.onchange = () => setPrefs({ extra: ex.value === "" ? 0 : +ex.value });
    root.querySelector("#order").onchange = (e) => setPrefs({ order: e.target.value });
    root.querySelectorAll(".debt-in").forEach(
      (inp) =>
        (inp.onchange = () => {
          const d = debts[+inp.dataset.k];
          setPrefs({ debtEdits: { ...edits, [d.name]: { ...(edits[d.name] || {}), [inp.dataset.f]: inp.value === "" ? undefined : +inp.value } } });
        }),
    );
  }
}

// ---------- Taxes ----------

// Home office (cfg.homeOffice: { office, home, extra }): the office's share of the home's utilities and housing
// costs, plus that share of mortgage interest and property tax you enter (only those parts of a mortgage payment
// count). The simplified method ($5 a square foot, up to 300) is used when it's larger. Neither can exceed what
// the contract work earns after its other expenses.
export function homeShare(ho) {
  const office = +ho?.office || 0,
    home = +ho?.home || 0;
  return office > 0 && home > office ? r2((office / home) * 100) : 0;
}
export function taxEstimate(y, pct, rate, ho = {}) {
  const share0 = homeShare(ho);
  const groups = WRITE_OFFS.map((w) => {
    const list = y.candidates.filter((c) => c.group === w.key);
    const on = list.filter((c) => !c.off);
    const share = w.home ? share0 : +pick(pct, w.key, w.pct);
    return { ...w, share, list, spent: r2(sum(on.map((c) => c.amt))), deductible: r2((sum(on.map((c) => c.amt)) * share) / 100) };
  });
  const home = groups.find((g) => g.home);
  const others = r2(sum(groups.filter((g) => !g.home).map((g) => g.deductible)));
  const regular = r2(((home.spent + (+ho?.extra || 0)) * share0) / 100);
  const simplified = share0 ? Math.min(+ho.office || 0, 300) * 5 : 0;
  const cap = Math.max(0, y.contract - others);
  const homeDed = r2(Math.min(Math.max(regular, simplified), cap));
  home.deductible = homeDed;
  home.method = !share0 ? null : simplified > regular ? "simplified" : "regular";
  home.regular = regular;
  home.simplified = simplified;
  home.capped = Math.max(regular, simplified) > cap;
  home.full = r2(Math.max(regular, simplified));
  const deductible = r2(others + homeDed);
  // Everything that could be written off if the contract income were large enough to use it all.
  const possible = r2(others + home.full);
  const net = Math.max(0, y.contract - deductible);
  const se = r2(net * 0.9235 * 0.153);
  const income = r2(Math.max(0, net - se / 2) * (rate / 100));
  return { groups, deductible, possible, net: r2(net), se, income, total: r2(se + income), saved: r2(Math.min(deductible, y.contract) * (0.9235 * 0.153 + rate / 100)) };
}

export function renderTaxes(root, snap, cfg, prefs, setPrefs, actions, tip) {
  const allForms = actions.taxForms || [];
  const today = todayOf(snap);
  const years = [...new Set([...Object.keys(snap.taxes?.years || {}), ...allForms.map((f) => String(f.year))])].sort().reverse();
  if (!years.length) return void (root.innerHTML = `<div class="panel"><p class="muted">No transactions for this year yet.</p></div>`);
  const yk = years.includes(String(prefs.year)) ? String(prefs.year) : years[0];
  const yForms = formsFor(allForms, yk);
  const y0 = snap.taxes?.years?.[yk] || emptyYear(+yk);
  // Contract income: the larger of the 1099-NECs and the deposits seen (either can miss some).
  const necTotal = r2(sum(yForms.filter((f) => f.type === "1099-NEC").map((f) => +f.boxes?.nec || 0)));
  const y = necTotal > y0.contract ? { ...y0, contract: necTotal, contractFrom: "1099-NEC", deposits: y0.contract } : y0;
  const pct = cfg.taxPct || {};
  const rate = +pick(cfg, "taxRate", 24);
  // A saved 1098 for the year supplies the mortgage interest, property tax and home insurance.
  const f98 = from1098(yForms);
  const ho = { ...(cfg.homeOffice || {}), ...(f98 ? { extra: f98.total } : {}) };
  const est = taxEstimate(y, pct, rate, ho);
  const hg = est.groups.find((g) => g.home);
  const paid = r2(sum(y.taxPaid.map((t) => t.amt)));
  const maxG = Math.max(1, ...est.groups.map((g) => g.spent));
  root.innerHTML = `
  <div class="panel">
    <div class="viz-head"><h2 class="fin-h">Taxes · ${esc(yk)}${yk === today.slice(0, 4) ? " so far" : ""}</h2>
      <label class="viz-inline">Year <select id="taxYear">${years.map((k) => `<option${k === yk ? " selected" : ""}>${esc(k)}</option>`).join("")}</select></label></div>
    <div class="fin-tiles">
      ${tile(money0(y.contract), y.contractFrom ? "contract income (from your 1099-NECs)" : `contract income (${y.contractCount} check${y.contractCount === 1 ? "" : "s"})`)}
      ${tile(money0(est.possible), est.possible > est.deductible ? `possible write-offs · ${money0(est.deductible)} usable against this year's contract income` : "possible write-offs, after business-use share")}
      ${tile(money0(est.total), `estimated tax on contract income · ${money0(est.se)} self-employment + ${money0(est.income)} income tax`, "amb")}
      ${tile(money0(paid), `tax payments found${y.taxPaid.length ? "" : " (none matched IRS / Treasury)"}`)}
    </div>
    <div class="viz-filters fin-gap"><label>Your income tax bracket (%)<input id="taxRate" type="number" min="0" max="50" step="1" value="${esc(rate)}"></label></div>
    <p class="fin-note">Contract (Schedule C) income owes 15.3% self-employment tax on 92.35% of the profit, plus income tax at your bracket (state tax not included). Each quarter's estimated payment is about ${money0(est.total / 4)}: due ${y.due.map((d) => esc(fmtDay(d))).join(", ")} (the last one in ${esc(y.due[3].slice(0, 4))}). Your W-2 pay (${money0(y.pay)} this year) already has tax withheld. Also this year: ${money0(y.charity)} in donations and ${money0(y.medical)} in medical costs, which matter only if you itemize.</p>
    ${y.taxPaid.length ? `<details><summary>Tax payments found (${y.taxPaid.length})</summary><table class="viz-tbl">${y.taxPaid.map((t) => `<tr><td>${esc(fmtDay(t.d))}</td><td>${esc(t.n)}</td><td>${money(t.amt)}</td></tr>`).join("")}</table></details>` : ""}
  </div>

  <div class="panel">
    <h2 class="fin-h">Possible write-offs</h2>
    <p class="muted fin-sub">Charges that look like costs of your software contract work. As a W-2 employee you can't deduct work expenses on your federal return, so these count only against contract income, and only for the share used for that work. Uncheck anything that wasn't for work.</p>
    <div class="fin-scroll"><table class="viz-tbl"><tr><th>Kind</th><th></th><th>Spent</th><th>Work share (%)</th><th>Deductible</th></tr>${est.groups
      .map(
        (g) =>
          `<tr><td>${esc(g.name)}<small class="muted tx-sub">${g.list.length} charge${g.list.length === 1 ? "" : "s"}</small></td><td class="viz-barcell">${bar(g.spent, maxG, "s1", tip(money(g.spent), g.name))}</td><td>${money0(g.spent)}</td><td>${g.home ? `<a href="admin/finance/#taxes" class="muted" data-jump="homeOffice">${g.share ? `${g.share}% of home` : "set up below"}</a>` : `<input class="tax-pct" data-k="${g.key}" type="number" min="0" max="100" step="5" value="${esc(g.share)}" aria-label="Work share for ${esc(g.name)}">`}</td><td>${g.home && g.capped ? `${money0(g.full)}<small class="muted tx-sub">${money0(g.deductible)} usable</small>` : money0(g.deductible)}</td></tr>`,
      )
      .join("")}<tr class="sec"><td colspan="4">Total possible</td><td>${money0(est.possible)}</td></tr>${est.possible > est.deductible ? `<tr><td colspan="4">Usable against ${money0(y.contract)} contract income</td><td>${money0(est.deductible)}</td></tr>` : ""}</table></div>
    ${
      est.possible > y.contract
        ? `<p class="fin-note amb">These add up to more than your contract income (${money0(y.contract)}). The home office part can only bring the profit down to zero; the other write-offs can create a loss, which can offset other income only in some cases. With ${money0(Math.max(0, est.possible - y.contract))} more contract income you'd use them all.</p>`
        : est.deductible
          ? `<p class="fin-note">At your bracket these could lower your tax by about ${money0(est.saved)}.</p>`
          : ""
    }
    ${est.groups
      .filter((g) => g.list.length)
      .map(
        (g) => `<details><summary>${esc(g.name)} (${g.list.length})</summary><div class="fin-scroll"><table class="viz-tbl tx-tbl"><tr><th>Work</th><th>Date</th><th>Charge</th><th>Amount</th></tr>${g.list
          .map(
            (c) =>
              `<tr${c.off ? ' class="muted"' : ""}><td><input type="checkbox" class="biz" data-id="${esc(c.id)}"${c.off ? "" : " checked"}${actions.toggleBiz ? "" : " disabled"} aria-label="Count ${esc(c.n)} as a work expense"></td><td>${esc(fmtDay(c.d))}</td><td>${esc(c.n)}<small class="muted tx-sub">${esc(c.a)} · ${esc(c.why)}${c.items?.length ? ` · ${esc(c.items.join("; "))}` : ""}</small></td><td>${money(c.amt)}</td></tr>`,
          )
          .join("")}</table></div></details>`,
      )
      .join("")}
    <p class="fin-note">Not tax advice: keep receipts, and check the list with a tax professional.</p>
  </div>

  <form class="panel stack-form" id="homeOffice">
    <h2 class="fin-h">Home office</h2>
    <p class="muted fin-sub">A room used regularly and only for your contract work can deduct its share of the home's costs: utilities, rent, home insurance, HOA dues and repairs, plus that share of mortgage interest and property tax. The utilities and housing charges found this year are under "Home office" above; uncheck any that aren't for your home.</p>
    <div class="set-grid">
      <label>Office (sq ft)<input name="office" type="number" min="0" step="1" value="${esc(ho.office ?? "")}" placeholder="e.g. 360"></label>
      <label>Whole home (sq ft)<input name="home" type="number" min="0" step="1" value="${esc(ho.home ?? "")}" placeholder="e.g. 1890"></label>
      ${
        f98
          ? `<p class="fin-note">From your ${esc(yk)} Form 1098: ${money0(f98.interest)} mortgage interest + ${money0(f98.propertyTax)} property tax + ${money0(f98.insurance)} home insurance = ${money0(f98.total)} counted as housing costs.<input name="extra" type="hidden" value="${esc(cfg.homeOffice?.extra ?? "")}"></p>`
          : `<label>Mortgage interest + property tax for the year ($)<small class="muted">From your lender's Form 1098 and your tax bill (or add the 1098 under Tax forms). Leave blank if you rent.</small><input name="extra" type="number" min="0" step="1" value="${esc(ho.extra ?? "")}"></label>`
      }
    </div>
    <div class="btn-row"><button class="btn btn-primary" type="submit"${actions.saveCfg ? "" : " disabled"}>Save</button></div>
    ${
      hg.share
        ? `<div class="fin-tiles fin-gap">
        ${tile(`${hg.share}%`, `of the home (${esc(ho.office)} of ${esc(ho.home)} sq ft)`)}
        ${tile(money0(hg.regular), `regular method: ${hg.share}% of ${money0(hg.spent)} in charges${+ho.extra ? ` + ${money0(+ho.extra)} ${f98 ? "from the 1098" : "interest & tax"}` : ""}`, hg.method === "regular" ? "pos" : "")}
        ${tile(money0(hg.simplified), `simplified method: $5 × ${Math.min(+ho.office, 300)} sq ft (300 max)`, hg.method === "simplified" ? "pos" : "")}
        ${tile(money0(hg.deductible), `counted above (the larger one${hg.capped ? ", limited to your contract profit" : ""})`)}
      </div>
      <p class="fin-note">Depreciation of the home isn't included. The home office deduction can't create a loss: it's limited to what the contract work earns after its other expenses. You pick one method per year on Form 8829 (regular) or Schedule C (simplified).</p>`
        : `<p class="fin-note">Enter both sizes to see the deduction.</p>`
    }
    <p class="error" role="alert" id="homeMsg"></p>
  </form>`;
  appendTaxPanels(root, { year: yk, y, yPrev: snap.taxes?.years?.[+yk - 1] || null, est, cfg, today, homePct: hg.share, forms: allForms, actions: { ...actions, redraw: undefined }, redraw: () => actions.redraw?.() });
  root.querySelector("#homeOffice").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const n = (k) => (f.get(k) === "" ? "" : Math.max(0, +f.get(k)));
    const next = { office: n("office"), home: n("home"), extra: n("extra") };
    if (next.office && next.home && next.office >= next.home) return void (root.querySelector("#homeMsg").textContent = "The office has to be smaller than the whole home.");
    try {
      await actions.saveCfg?.({ homeOffice: next });
    } catch (err) {
      root.querySelector("#homeMsg").textContent = err?.message || String(err);
    }
  };
  root.querySelectorAll("[data-jump]").forEach((a) => (a.onclick = (e) => (e.preventDefault(), root.querySelector("#homeOffice").scrollIntoView({ behavior: "smooth" }))));
  root.querySelector("#taxYear").onchange = (e) => setPrefs({ year: e.target.value });
  root.querySelector("#taxRate").onchange = (e) => actions.saveCfg?.({ taxRate: e.target.value === "" ? 24 : +e.target.value });
  root.querySelectorAll(".tax-pct").forEach((inp) => (inp.onchange = () => actions.saveCfg?.({ taxPct: { ...pct, [inp.dataset.k]: inp.value === "" ? undefined : +inp.value } })));
  root.querySelectorAll(".biz").forEach((cb) => (cb.onchange = () => ((cb.disabled = true), actions.toggleBiz?.(cb.dataset.id, !cb.checked))));
}

// A year with forms but no synced transactions.
const emptyYear = (y) => ({
  contract: 0, contractCount: 0, otherIncome: 0, pay: 0, taxPaid: [], charity: 0, medical: 0, candidates: [],
  mortgagePaid: { total: 0, count: 0 }, studentPaid: { total: 0, count: 0 }, interestIn: 0, dividendsIn: 0,
  due: [`${y}-04-15`, `${y}-06-15`, `${y}-09-15`, `${y + 1}-01-15`],
});

// ---------- investments (Net worth tab) ----------

const CLASS = {
  equity: "Stocks",
  etf: "ETFs",
  "mutual fund": "Mutual funds",
  "fixed income": "Bonds",
  cash: "Cash",
  cryptocurrency: "Crypto",
  derivative: "Options",
  other: "Other",
  unknown: "Not broken down",
};
const TYPE = { taxable: "Taxable brokerage", retirement: "Retirement", crypto: "Crypto" };

export function appendInvestments(root, snap, prefs, setPrefs, tip) {
  const inv = snap.invest;
  if (!inv?.accounts?.length) return;
  const mix = {};
  for (const a of inv.accounts) for (const [k, v] of Object.entries(a.mix)) mix[k] = (mix[k] || 0) + v;
  const classes = Object.entries(mix)
    .filter(([, v]) => v > 0.5)
    .sort((a, b) => (a[0] === "unknown") - (b[0] === "unknown") || b[1] - a[1]);
  const byType = {};
  for (const a of inv.accounts) byType[a.type] = (byType[a.type] || 0) + a.value;
  const fees = inv.accounts.filter((a) => a.fees12 != null);
  const ret = +pick(prefs, "invReturn", 6);
  const add = +pick(prefs, "invAdd", inv.monthlyIn);
  const grow = (yrs) => {
    let v = inv.total;
    for (let m = 0; m < yrs * 12; m++) v = v * (1 + ret / 100 / 12) + add;
    return v;
  };
  const html = `
  <div class="panel" id="invPanel">
    <h2 class="fin-h">Investments · ${money0(inv.total)}</h2>
    <div class="fin-two fin-two-flush">
      <div><h3>By asset type</h3><table class="viz-tbl">${classes
        .map(([k, v]) => `<tr><td>${esc(CLASS[k] || k)}</td><td class="viz-barcell">${bar(v, inv.total, k === "unknown" ? "s2" : "s1", tip(money(v), CLASS[k] || k))}</td><td>${Math.round((v / (inv.total || 1)) * 100)}%</td><td>${money0(v)}</td></tr>`)
        .join("")}</table></div>
      <div><h3>By account type</h3><table class="viz-tbl">${Object.entries(byType)
        .map(([k, v]) => `<tr><td>${esc(TYPE[k] || k)}</td><td class="viz-barcell">${bar(v, inv.total, "s3", tip(money(v), TYPE[k] || k))}</td><td>${Math.round((v / (inv.total || 1)) * 100)}%</td><td>${money0(v)}</td></tr>`)
        .join("")}</table></div>
    </div>
    ${mix.unknown ? `<p class="fin-note">"Not broken down": accounts whose holdings Plaid doesn't list (or manual ones). Funds count as one type, so a target-date fund's bond share shows under Mutual funds.</p>` : ""}
    <h3>Accounts</h3>
    <div class="fin-scroll"><table class="viz-tbl"><tr><th>Account</th><th>Type</th><th>Value</th><th>Fees, last 12 months</th></tr>${inv.accounts
      .map(
        (a) =>
          `<tr><td>${esc(a.name)}<small class="muted tx-sub">${esc(a.institution)}${a.top.length ? ` · ${a.top.slice(0, 4).map((h) => esc(h.s)).join(", ")}` : ""}</small></td><td>${esc(TYPE[a.type] || a.type)}</td><td>${money0(a.value)}</td><td>${a.fees12 == null ? "—" : money(a.fees12)}</td></tr>`,
      )
      .join("")}</table></div>
    ${
      inv.accounts.some((a) => a.top.length)
        ? `<details><summary>Largest holdings</summary>${inv.accounts
            .filter((a) => a.top.length)
            .map((a) => `<h3>${esc(a.name)}</h3><table class="viz-tbl">${a.top.map((h) => `<tr><td>${esc(h.s)}<small class="muted tx-sub">${esc(h.name !== h.s ? h.name : "")} ${esc(CLASS[h.t] || h.t)}</small></td><td>${money0(h.v)}</td></tr>`).join("")}</table>`)
            .join("")}</details>`
        : ""
    }
    <p class="fin-note">${fees.length ? `Fees: ${money(sum(fees.map((a) => a.fees12)))} charged inside your accounts over the last year. ` : ""}Fund expense ratios are taken out of fund prices, so they don't show up as fees; check them on your brokerage's site.</p>
    <h3>Growth projection</h3>
    <div class="viz-filters"><label>Yearly return (%)<input id="invReturn" type="number" min="-10" max="20" step="0.5" value="${esc(ret)}"></label><label>Added each month ($)<input id="invAdd" type="number" min="0" step="50" value="${esc(r2(add))}"></label></div>
    <div class="fin-tiles fin-gap">${[10, 20, 30].map((yrs) => tile(money0(grow(yrs)), `in ${yrs} years (${money0(add * 12 * yrs)} added)`)).join("")}</div>
    <p class="fin-note">The monthly amount starts at what moved from your bank accounts into investments over the last year (${money0(inv.monthlyIn)} a month); 401(k) contributions from your paycheck don't show there, so add them. ${ret}% a year, compounded monthly, before inflation.</p>
  </div>`;
  root.insertAdjacentHTML("beforeend", html);
  root.querySelector("#invReturn").onchange = (e) => setPrefs({ invReturn: e.target.value === "" ? undefined : +e.target.value });
  root.querySelector("#invAdd").onchange = (e) => setPrefs({ invAdd: e.target.value === "" ? undefined : +e.target.value });
}

// ---------- subscription audit (Spending tab) ----------

export function appendSubAudit(root, snap, actions) {
  const au = snap.subAudit;
  if (!au?.items?.length) return;
  const subs = au.items.filter((i) => i.kind === "subscription");
  const today = todayOf(snap);
  const flags = (i) => {
    const f = [];
    if (i.increase) f.push(`price up from ${money(i.increase.from)} to ${money(i.increase.to)} on ${fmtDay(i.increase.d)}`);
    if (i.missed) f.push(`expected ${fmtDay(i.next)} and not charged yet: canceled, or moved to another card?`);
    if (i.newAmount) f.push(`an email says the price changes to ${money(i.newAmount)}${i.notice?.on ? ` on ${fmtDay(i.notice.on)}` : ""}`);
    if (i.overlap) f.push(`overlaps with ${i.overlap.join(", ")} (${i.group.toLowerCase()})`);
    if (i.kind === "subscription" && !i.kept && days(i.since, today) >= 180) f.push(`paying since ${fmtMonth(i.since)}: still using it?`);
    if (i.freq === "annual" && days(today, i.next) <= 45 && days(today, i.next) >= 0) f.push(`renews ${fmtDay(i.next)}`);
    return f;
  };
  // To review: everything you haven't confirmed yet (by choosing its type, frequency or name, or "Looks right").
  // Worth a look: confirmed ones with a price rise, a missed renewal, an overlap or a long run.
  const review = au.items.filter((i) => !i.confirmed);
  const flagged = au.items.filter((i) => i.confirmed && flags(i).length);
  const cancelled = snap.cancelledSubs || [];
  const row = (i, withFlags) => {
    const f = withFlags ? flags(i) : [];
    const keep = i.kind === "subscription" && !i.kept && days(i.since, today) >= 180 && actions.keep;
    return `<div class="fin-alert ${f.length ? "warn " : ""}odd-row sub-row" data-tag="${esc(i.tag || "none")}"><div>${subLabel(i, true)}${subTags(i)} <span class="muted">${money(i.amount)} ${esc(i.kind === "reload" ? `about every ${i.every || "?"} days` : i.freq)} · ${money0(i.yearly)} a year${i.likely ? " · likely yearly" : ""}${i.rsub ? " · email says subscription" : ""}</span>${
      f.length ? `<br>${esc(f.join("; ").replace(/^./, (c) => c.toUpperCase()).replace(/([^?])$/, "$1."))}` : ""
    }${subFixSelect(i, actions)}</div><div class="sub-btns">${!i.confirmed && actions.setSub ? `<button class="btn btn-sm" type="button" data-ok="${esc(i.key)}">Looks right</button>` : ""}${
      keep && f.some((x) => x.startsWith("paying since")) ? `<button class="btn btn-sm" type="button" data-keep="${esc(i.key)}">Keep</button>` : ""
    }</div></div>`;
  };
  const saved = cancelled.reduce((n, c) => n + (c.yearly || 0), 0);
  const html = `
  <div class="panel" id="subAudit">
    <div class="viz-head"><h2 class="fin-h">Subscription audit</h2>
      <select id="auditTag" aria-label="Show tag">${[["", "All tags"], ...SUB_TAGS.map((t) => [t, `#${t}`]), ["none", "No tag"]].map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join("")}</select></div>
    <div class="fin-tiles">
      ${tile(money0(au.subsYearly), `a year on ${subs.length} subscription${subs.length === 1 ? "" : "s"} (${money0(au.subsYearly / 12)} a month)`)}
      ${tile(money0(au.billsYearly), "a year on bills")}
      ${au.reloadsYearly ? tile(money0(au.reloadsYearly), `a year on ${au.items.filter((i) => i.kind === "reload").length} auto reload${au.items.filter((i) => i.kind === "reload").length === 1 ? "" : "s"}`) : ""}
      ${tile(String(review.length), "to review")}
      ${tile(String(flagged.length), "worth a look")}
      ${cancelled.length ? tile(money0(saved), `a year saved on ${cancelled.length} you unsubscribed from`) : ""}
    </div>
    <h3>To review${review.length ? ` (${review.length})` : ""}</h3>
    ${
      review.length
        ? `<p class="muted fin-sub">Found automatically and not confirmed yet. Set what each one is (subscription, bill, auto reload, unsubscribed or not recurring) and how often it bills, give it a name, or press "Looks right".</p>${review.map((i) => row(i, true)).join("")}`
        : `<p class="muted fin-sub">Everything found is confirmed.</p>`
    }
    <h3>Worth a look${flagged.length ? ` (${flagged.length})` : ""}</h3>
    ${flagged.length ? flagged.map((i) => row(i, true)).join("") : `<p class="muted fin-sub">Nothing stands out among the ones you confirmed.</p>`}
    ${
      cancelled.length
        ? `<h3>Unsubscribed (${cancelled.length})</h3>${cancelled
            .map(
              (c) =>
                `<div class="fin-alert ${c.chargedAfter ? "warn " : ""}odd-row sub-row"><div>${subLabel(c, true)}${subTags(c)} <span class="muted">${money(c.amount)} ${esc(c.freq || "")} · cancelled ${esc(fmtDay(c.cancelledOn))} · ${money0(c.yearly)} a year saved</span>${
                  c.chargedAfter ? `<br>Charged ${money(c.chargedAfter.amt)} on ${esc(fmtDay(c.chargedAfter.d))}, after you cancelled. Check the cancellation went through.` : ""
                }</div><div class="sub-btns">${actions.setSub ? `<button class="btn btn-sm" type="button" data-resub="${esc(c.key)}">Still subscribed</button>` : ""}</div></div>`,
            )
            .join("")}`
        : ""
    }
    <details><summary>Every bill, subscription and auto reload (${au.items.length})</summary><div class="fin-scroll"><table class="viz-tbl"><tr><th>Name</th><th>Charge</th><th>Per year</th><th>Since</th><th>Next</th><th></th></tr>${au.items
      .map((i) => `<tr data-tag="${esc(i.tag || "none")}"><td>${subLabel(i)}${subTags(i)}<small class="muted tx-sub">${esc(i.kind)} · ${esc(i.whose)}${i.rsub ? " · email says subscription" : ""}${i.likely ? " · likely yearly" : ""}${i.manual ? " · added by you" : ""}${i.confirmed ? " · confirmed" : " · to review"}</small></td><td>${money(i.amount)} ${esc(i.kind === "reload" ? `about every ${i.every || "?"} days` : i.freq)}</td><td>${money0(i.yearly)}</td><td>${esc(fmtMonth(i.since))}</td><td>${i.kind === "reload" ? `~${esc(fmtDay(i.next))}` : esc(fmtDay(i.next))}</td><td>${subFixSelect(i, actions)}</td></tr>`)
      .join("")}</table></div></details>
    <p class="fin-note">This is where to sort what was found: pick "Unsubscribed" when you cancel one (it leaves the totals and renewals, and you're warned if it's charged again). Plaid can't see whether you use a service, so long-running subscriptions are listed for a check; "Keep" hides that note. Price changes compare the latest charge with the one before it changed. Payments through PayPal, Apple and the like are named from their email receipts (✉ opens the latest).</p>
  </div>`;
  root.insertAdjacentHTML("beforeend", html);
  const box = root.querySelector("#subAudit");
  wireSubFix(box, actions);
  box.querySelectorAll("[data-keep]").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.keep(b.dataset.keep))));
  // Tag filter (remembered in this browser).
  const tagSel = box.querySelector("#auditTag");
  const applyTag = () => {
    const v = tagSel.value;
    box.querySelectorAll("[data-tag]").forEach((el) => (el.hidden = !!v && el.dataset.tag !== v));
    try {
      localStorage.setItem("fin.auditTag", v);
    } catch {}
  };
  try {
    tagSel.value = localStorage.getItem("fin.auditTag") || "";
  } catch {}
  tagSel.onchange = applyTag;
  applyTag();
  box.querySelectorAll("[data-ok]").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.setSub(b.dataset.ok, { ok: 1 }))));
  box.querySelectorAll("[data-resub]").forEach((b) => (b.onclick = () => ((b.disabled = true), actions.setSub(b.dataset.resub, { cancel: "auto" }))));
}

export { PER_YEAR };
