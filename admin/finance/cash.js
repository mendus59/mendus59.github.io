// Cash on hand: the accounts the owner counts as cash (by default every personal and joint bank account), their total
// today and day by day. Which accounts count is saved in the owner's rules (private/finance_config, cashAccounts: [ids]);
// with nothing saved the default applies. No numbers live in this file.

const r2 = (n) => Math.round(n * 100) / 100;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const addDay = (d, n) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const money = (n) =>
  (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const signed0 = (n) => (n > 0 ? "+" : "") + money0(n);
const short = (n) => (Math.abs(n) >= 1000 ? `${n < 0 ? "−" : ""}$${(Math.abs(n) / 1000).toFixed(Math.abs(n) >= 10000 ? 0 : 1)}k` : money0(n));
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDay = (d) => `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}, ${d.slice(0, 4)}`;

export const WHOSE = { personal: "Personal", joint: "Joint", partner: "Partner's", investment: "Savings & investments", unassigned: "Not set" };
const CASH_MANUAL = new Set(["cash"]);
const HISTORY_DAYS = 365;

// accounts: synced accounts (not hidden). manual: estimated manual accounts. role(a), label(a), typeOf(a), bal(a) and
// overridden(a) come from the snapshot builder so the numbers match the rest of the dashboard.
export function cashOnHand({ accounts, manual, balances, txs, cfg, role, label, typeOf, bal, overridden, today }) {
  // Anything that holds money can be picked; debts can't.
  const synced = accounts.filter((a) => !["credit", "loan"].includes(typeOf(a)));
  const isDefault = (a) => ["checking", "savings"].includes(typeOf(a)) && ["personal", "joint"].includes(role(a));
  const chosen = Array.isArray(cfg.cashAccounts) ? new Set(cfg.cashAccounts) : null;
  const list = [
    ...synced.map((a) => ({
      id: a.id, name: label(a), institution: a.institution || "", whose: role(a), kind: typeOf(a), balance: r2(bal(a)),
      def: isDefault(a), acct: a,
    })),
    ...manual
      .filter((m) => !["loan", "credit", "property", "vehicle"].includes(m.kind))
      .map((m) => ({ id: m.id, name: m.name, institution: m.institution || "Manual", whose: "manual", kind: m.kind, balance: r2(m.estBalance || 0), def: CASH_MANUAL.has(m.kind), manual: m })),
  ];
  for (const x of list) x.included = chosen ? chosen.has(x.id) : x.def;
  const inc = list.filter((x) => x.included);

  // ---- day by day, about a year: recorded balances where the sync has them, else rebuilt from transactions ----
  const start = addDay(today, -HISTORY_DAYS);
  const days = [];
  for (let d = start; d <= today; d = addDay(d, 1)) days.push(d);
  const n = days.length;
  const total = new Float64Array(n);
  const recordedDays = Object.keys(balances || {}).sort();
  let firstRec = null;
  for (const x of inc) {
    if (x.manual) {
      for (let i = 0; i < n; i++) total[i] += x.balance;
      continue;
    }
    const a = x.acct;
    const recs = overridden(a) ? [] : recordedDays.filter((d) => balances[d][a.id] != null);
    if (recs[0] && (!firstRec || recs[0] < firstRec)) firstRec = recs[0];
    const anchorDay = recs[0] || today;
    const anchorVal = recs[0] ? +balances[recs[0]][a.id] : x.balance;
    const isBank = a.type === "depository" && !overridden(a);
    const tx = isBank ? txs.filter((t) => t.a === a.id && !t.p && t.d > start && t.d <= anchorDay).sort((p, q) => q.d.localeCompare(p.d)) : [];
    let back = 0, // money out minus in after day i, up to the anchor day
      ptr = 0,
      rp = recs.length - 1;
    for (let i = n - 1; i >= 0; i--) {
      const day = days[i];
      let v;
      if (day >= today) v = x.balance;
      else {
        while (rp >= 0 && recs[rp] > day) rp--;
        if (rp >= 0) v = +balances[recs[rp]][a.id];
        else {
          while (ptr < tx.length && tx[ptr].d > day) back += tx[ptr++].amt;
          v = anchorVal + back; // an earlier balance = the later one plus what went out since (amt: + out, − in)
        }
      }
      total[i] += v;
    }
  }
  // Nothing before the oldest synced transaction or recorded balance: a rebuilt day there would be a guess.
  const dataFrom = [txs.map((t) => t.d).sort()[0], recordedDays[0]].filter(Boolean).sort()[0] || today;
  const series = days.map((d, i) => ({ d, v: r2(total[i]), rec: !!firstRec && d >= firstRec })).filter((p) => p.d >= dataFrom);
  const now = r2(sum(inc.map((x) => x.balance)));
  const ago = (k) => series[series.length - 1 - k];
  const changes = [7, 30, 90].filter((k) => k < series.length).map((k) => ({ days: k, from: ago(k).v, d: ago(k).d, est: !ago(k).rec, change: r2(now - ago(k).v) }));
  const last90 = series.slice(-91);
  const low = last90.reduce((m, p) => (p.v < m.v ? p : m), last90[0]);
  const high = last90.reduce((m, p) => (p.v > m.v ? p : m), last90[0]);
  const by = {};
  for (const x of inc) by[x.whose] = r2((by[x.whose] || 0) + x.balance);
  return {
    total: now,
    custom: !!chosen,
    accounts: list.map(({ acct, manual: _m, ...x }) => x),
    by,
    series,
    changes,
    low,
    high,
    firstRecorded: firstRec,
  };
}

// ---------- overview panel ----------

const RANGES = [
  [30, "30 days"],
  [90, "90 days"],
  [180, "6 months"],
  [365, "1 year"],
];
const PREFS = "finance-cash";
const loadPrefs = () => {
  try {
    return JSON.parse(localStorage.getItem(PREFS)) || {};
  } catch {
    return {};
  }
};
const savePrefs = (p) => {
  try {
    localStorage.setItem(PREFS, JSON.stringify(p));
  } catch {}
};

// root: the panel element. cash: snapshot.cash. monthly: average household spending a month (for months of cover).
// save(ids | null): saves the chosen account ids (null = back to the default) and redraws.
export function renderCash(root, cash, { monthly = 0, tip, save }) {
  if (!cash) {
    root.hidden = true;
    return;
  }
  root.hidden = false;
  const P = { range: 90, ...loadPrefs() };
  const inc = cash.accounts.filter((x) => x.included);
  const cover = monthly > 0 ? cash.total / monthly : null;
  const whoseName = (w) => (w === "manual" ? "Manual" : WHOSE[w] || w);
  const groups = Object.entries(cash.by).sort((a, b) => b[1] - a[1]);

  const kindName = { checking: "Checking", savings: "Savings", brokerage: "Brokerage", retirement: "Retirement", cash: "Cash", investment: "Investment", other: "Other" };
  const pick = cash.accounts
    .slice()
    .sort((a, b) => Number(b.def) - Number(a.def) || whoseName(a.whose).localeCompare(whoseName(b.whose)) || a.name.localeCompare(b.name))
    .map(
      (x) => `<label class="cash-pick"><input type="checkbox" name="cash" value="${esc(x.id)}"${x.included ? " checked" : ""}>
        <span><b>${esc(x.name)}</b> <span class="muted">${esc([x.institution, kindName[x.kind] || x.kind, whoseName(x.whose)].filter(Boolean).join(" · "))}</span></span>
        <span class="cash-amt">${money(x.balance)}</span></label>`,
    )
    .join("");

  root.innerHTML = `
    <div class="viz-head">
      <h2 class="fin-h">Cash on hand</h2>
      <label class="viz-inline">Show <select id="cashRange">${RANGES.map(([k, t]) => `<option value="${k}"${+P.range === k ? " selected" : ""}>${t}</option>`).join("")}</select></label>
    </div>
    <div class="fin-big">${money(cash.total)}</div>
    <p class="muted fin-sub">${inc.length} account${inc.length === 1 ? "" : "s"}${groups.length > 1 ? ` · ${groups.map(([w, v]) => `${esc(whoseName(w))} ${money0(v)}`).join(" · ")}` : ""}${cover != null ? ` · about ${cover.toFixed(1)} months of household spending` : ""}</p>
    <div class="fin-tiles cash-tiles">
      ${cash.changes
        .map((c) => `<div class="fin-tile"><b class="${c.change < 0 ? "neg" : c.change > 0 ? "pos" : ""}">${signed0(c.change)}</b><span>Last ${c.days} days, from ${money0(c.from)}${c.est ? " (estimate)" : ""}</span></div>`)
        .join("")}
      ${cash.low ? `<div class="fin-tile"><b>${money0(cash.low.v)}</b><span>Lowest in 90 days, ${esc(fmtDay(cash.low.d).slice(0, -6))}</span></div>` : ""}
    </div>
    <div class="viz-box" id="cashChart"></div>
    ${
      inc.length
        ? `<div class="fin-scroll"><table class="cash-tbl"><tr><th>Account</th><th>Balance</th></tr>${inc
            .slice()
            .sort((a, b) => b.balance - a.balance)
            .map((x) => `<tr><td>${esc(x.name)} <span class="muted">${esc([whoseName(x.whose), x.institution].filter(Boolean).join(" · "))}</span></td><td class="${x.balance < 0 ? "neg" : ""}">${money(x.balance)}</td></tr>`)
            .join("")}<tr class="tot"><td>Total</td><td>${money(cash.total)}</td></tr></table></div>`
        : `<p class="muted">No accounts are counted as cash. Pick some below.</p>`
    }
    <details class="cash-choose">
      <summary>Choose which accounts count as cash${cash.custom ? "" : " (now: every personal and joint bank account)"}</summary>
      <form id="cashForm">
        <div class="cash-picks">${pick || '<p class="muted">No accounts yet.</p>'}</div>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" type="submit">Save</button>
          <button class="btn btn-sm" type="button" id="cashReset"${cash.custom ? "" : " disabled"}>Back to all personal and joint bank accounts</button>
        </div>
        <p class="muted fin-sub" id="cashMsg" role="status"></p>
      </form>
    </details>
    <p class="fin-note">Balances as of the last sync, using the balance each account is set to count in Settings → Accounts. ${
      cash.firstRecorded ? `Days before ${esc(fmtDay(cash.firstRecorded))} are rebuilt from transactions (lighter line).` : "Past days are rebuilt from transactions (lighter line) until the daily sync has recorded them."
    } Manual cash accounts stay at their saved balance.</p>`;

  const draw = () => chart(root.querySelector("#cashChart"), cash.series.slice(-(+P.range + 1)), tip);
  draw();
  root.querySelector("#cashRange").addEventListener("change", (e) => {
    P.range = +e.target.value;
    savePrefs(P);
    draw();
  });
  const msg = root.querySelector("#cashMsg");
  const run = async (ids) => {
    msg.className = "muted fin-sub";
    msg.textContent = "Saving…";
    try {
      await save(ids);
    } catch (err) {
      msg.className = "error";
      msg.textContent = `Couldn't save: ${err?.message || err}`;
    }
  };
  root.querySelector("#cashForm").addEventListener("submit", (e) => {
    e.preventDefault();
    run([...root.querySelectorAll('input[name="cash"]:checked')].map((i) => i.value));
  });
  root.querySelector("#cashReset").addEventListener("click", () => run(null));
}

function chart(el, pts, tip) {
  if (!el) return;
  if (pts.length < 2) {
    el.innerHTML = "";
    return;
  }
  const W = Math.max(280, el.clientWidth || 600),
    H = 180,
    padL = 52,
    padR = 10,
    padT = 10,
    padB = 22;
  const n = pts.length;
  let lo = Math.min(...pts.map((p) => p.v)),
    hi = Math.max(...pts.map((p) => p.v));
  if (hi === lo) (hi += 1), (lo -= 1);
  const pad = (hi - lo) * 0.1;
  const step = niceStep((hi - lo + 2 * pad) / 3);
  lo = Math.floor((lo - pad) / step) * step;
  hi = Math.ceil((hi + pad) / step) * step;
  const x = (i) => padL + (i / (n - 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step)
    g += `<line class="viz-grid${Math.abs(v) < step / 2 ? " viz-base" : ""}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(short(v))}</text>`;
  // Month (or week) labels along the bottom.
  const marks = pts.map((p, i) => [p.d, i]).filter(([d], i) => (n <= 45 ? i % 7 === 0 : d.endsWith("-01")));
  const every = Math.max(1, Math.ceil(marks.length / Math.max(1, Math.floor((W - padL) / 60))));
  marks.forEach(([d, i], j) => {
    if (j % every) return;
    const m = +d.slice(5, 7);
    g += `<text class="viz-tick" x="${x(i)}" y="${H - 6}" text-anchor="middle">${n <= 45 ? `${MON[m - 1]} ${+d.slice(8, 10)}` : m === 1 ? d.slice(0, 4) : MON[m - 1]}</text>`;
  });
  const path = (from, to) =>
    pts
      .slice(from, to)
      .map((p, j) => `${j ? "L" : "M"}${x(from + j).toFixed(1)},${y(p.v).toFixed(1)}`)
      .join("");
  const fr = pts.findIndex((p) => p.rec);
  if (fr === -1) g += `<path class="viz-line s1 nw-est" d="${path(0, n)}"/>`;
  else g += (fr > 0 ? `<path class="viz-line s1 nw-est" d="${path(0, fr + 1)}"/>` : "") + `<path class="viz-line s1" d="${path(fr, n)}"/>`;
  const thin = Math.max(1, Math.ceil(n / 120));
  const band = ((W - padL - padR) / (n - 1)) * thin;
  for (let i = 0; i < n; i += thin) {
    const j = i + thin >= n ? n - 1 : i;
    const p = pts[j];
    g += `<g class="viz-hit" ${tip(money0(p.v), `${fmtDay(p.d)}${p.rec || j === n - 1 ? "" : " (estimate)"}`)}><rect x="${x(j) - band / 2}" y="${padT}" width="${band}" height="${H - padT - padB}" fill="transparent"/><line class="nw-cross" x1="${x(j)}" x2="${x(j)}" y1="${padT}" y2="${H - padB}"/><circle class="viz-dot viz-dot-sm" cx="${x(j)}" cy="${y(p.v)}" r="4"/></g>`;
    if (j === n - 1) break;
  }
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Cash on hand over time">${g}</svg>`;
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}
