// Investments tab: how each holding and account is performing.
//
// Data (all owner-only Firestore docs, written by the daily GitHub Actions sync; this public file holds no numbers):
//   private/fin_holdings  every holding Plaid reports (shares, price, value, cost basis) + two years of investment
//                         transactions (buys, sells, deposits, dividends), from scripts/finance/sync.mjs
//   private/fin_prices    two years of daily closes for those tickers and SPY, from scripts/finance/market.mjs
//   private/fin_hold_YYYY each holding's real value, recorded once a day by the sync
//   private/fin_balances  each account's real value, recorded once a day (already used by Net worth)
// Days the sync recorded use the recorded values. Earlier days are rebuilt: today's shares, walked back through the
// transactions, times that day's closing price; cash is walked back the same way.

import { readJsonDoc } from "./sync.js";

const money = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const signed0 = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const pct = (n, dp = 1) => (n == null || !Number.isFinite(n) ? "—" : `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n * 100).toFixed(dp)}%`);
const short = (n) => (Math.abs(n) >= 1000 ? `${n < 0 ? "−" : ""}$${(Math.abs(n) / 1000).toFixed(Math.abs(n) >= 10000 ? 0 : 1)}k` : money0(n));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const cls = (n) => (n > 0.005 ? "pos" : n < -0.005 ? "neg" : "");
const tile = (v, label, c = "") => `<div class="fin-tile"><b class="${c}">${v}</b><span>${label}</span></div>`;
const fmtDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const addDays = (d, n) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const localToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

export const PERIODS = [
  ["1m", "1 month"],
  ["3m", "3 months"],
  ["6m", "6 months"],
  ["ytd", "Year to date"],
  ["1y", "1 year"],
  ["2y", "2 years"],
];
export function periodStart(p, today) {
  if (p === "ytd") return `${+today.slice(0, 4) - 1}-12-31`;
  const months = { "1m": 1, "3m": 3, "6m": 6, "1y": 12, "2y": 24 }[p] || 12;
  const t = new Date(`${today}T12:00:00Z`);
  t.setUTCMonth(t.getUTCMonth() - months);
  return t.toISOString().slice(0, 10);
}

// ---------- model (pure; exported for tests) ----------

const NEUTRAL_BUY = new Set(["contribution"]); // shares bought with money from outside the account (401(k) payroll)
const INCOME = new Set(["dividend", "qualified dividend", "non-qualified dividend", "interest", "long-term capital gain", "short-term capital gain", "unqualified gain"]);
const holdKey = (h) => h.s || h.sid;
const histKey = (h) => `${String(h.a).slice(0, 8)}:${h.s || String(h.sid).slice(0, 10)}`;

// Shares a transaction adds to the account (sells and sends remove), whatever sign the institution used.
export function signedQty(t) {
  const q = +t.q || 0;
  if (t.ty === "buy") return Math.abs(q);
  if (t.ty === "sell") return -Math.abs(q);
  return q;
}
// Change in the account's cash. Plaid amounts are positive when cash leaves the account.
export function cashChange(t) {
  if (t.ty === "buy" && NEUTRAL_BUY.has(t.st)) return 0;
  if (t.cash && (t.ty === "buy" || t.ty === "sell")) return 0; // cash into a money-market sweep stays cash
  return -(+t.amt || 0);
}
// Money that came into the account from outside (negative: taken out). Not market gains, dividends or fees.
export function externalFlow(t, price) {
  const amt = +t.amt || 0;
  if (t.ty === "cash" && (t.st === "deposit" || t.st === "contribution")) return Math.abs(amt);
  if (t.ty === "cash" && (t.st === "withdrawal" || t.st === "distribution")) return -Math.abs(amt);
  if (t.ty === "buy" && NEUTRAL_BUY.has(t.st)) return Math.abs(amt);
  if (t.ty === "transfer") {
    if (amt) return -amt;
    const q = signedQty(t);
    const p = t.p || price || 0;
    return q * p;
  }
  return 0;
}

export function priceBook(prices) {
  const book = {};
  for (const [s, v] of Object.entries(prices || {})) book[s] = v.d || [];
  // Last close on or before `day`.
  return (s, day) => {
    const d = book[s];
    if (!d?.length || day < d[0][0]) return null;
    let lo = 0,
      hi = d.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (d[m][0] <= day) lo = m;
      else hi = m - 1;
    }
    return d[lo][1];
  };
}

// Daily values for the chosen accounts between `from` and `to`, plus the flows and per-holding numbers.
// accts: account ids to include. focus: a holding key (ticker or security id) to follow on its own, or null.
export function buildPerformance({ holdings, tx, prices, hist = {}, balances = {}, accts, from, to, focus = null }) {
  const close = priceBook(prices);
  const inSel = (a) => accts.has(a);
  const hs = holdings.filter((h) => inSel(h.a));
  const txs = tx.filter((t) => inSel(t.a) && t.d > from && t.d <= to);
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);

  // Walk back from today's holdings, one account at a time, undoing each day's transactions.
  const est = new Map(days.map((d) => [d, 0]));
  const focusEst = new Map(days.map((d) => [d, 0]));
  const flat = new Set(); // holdings with no price history (held at today's price in the rebuilt days)
  const byAcct = new Map();
  for (const h of hs) {
    if (!byAcct.has(h.a)) byAcct.set(h.a, { pos: new Map(), cash: 0, txByDay: new Map() });
    const A = byAcct.get(h.a);
    if (h.t === "cash") A.cash += h.v || 0;
    else {
      const k = holdKey(h);
      const cur = A.pos.get(k) || { q: 0, v: 0, p: h.p, s: h.s, t: h.t };
      cur.q += +h.q || 0;
      cur.v += h.v || 0;
      A.pos.set(k, cur);
    }
  }
  for (const t of txs) {
    if (!byAcct.has(t.a)) byAcct.set(t.a, { pos: new Map(), cash: 0, txByDay: new Map() });
    const A = byAcct.get(t.a);
    if (!A.txByDay.has(t.d)) A.txByDay.set(t.d, []);
    A.txByDay.get(t.d).push(t);
  }
  const valueOf = (k, p, d) => {
    const c = p.s ? close(p.s, d) : null;
    if (c != null) return p.q * c;
    if (Math.abs(p.q) > 1e-9) flat.add(k);
    const unit = p.q ? (p.v ? p.v / (p.q || 1) : p.p || 0) : 0;
    return p.q * (unit || p.lastPrice || 0);
  };
  for (const [, A] of byAcct) {
    const pos = new Map([...A.pos].map(([k, p]) => [k, { ...p }]));
    let cash = A.cash;
    for (let i = days.length - 1; i >= 0; i--) {
      const d = days[i];
      let v = cash;
      let fv = 0;
      for (const [k, p] of pos) {
        if (Math.abs(p.q) < 1e-9) continue;
        const x = valueOf(k, p, d);
        v += x;
        if (k === focus) fv += x;
      }
      est.set(d, est.get(d) + v);
      focusEst.set(d, focusEst.get(d) + fv);
      // Undo this day's transactions to get the day before.
      for (const t of A.txByDay.get(d) || []) {
        cash -= cashChange(t);
        if (t.sid && !t.cash && t.ty !== "cash" && t.ty !== "fee") {
          const k = t.s || t.sid;
          const p = pos.get(k) || { q: 0, v: 0, p: t.p, s: t.s, t: "other" };
          p.q -= signedQty(t);
          if (t.p) p.lastPrice = t.p;
          if (!p.v && t.p) p.p = t.p;
          pos.set(k, p);
        }
      }
    }
  }

  // Recorded totals win: fin_balances per account, fin_hold_YYYY per holding.
  const ids = [...accts];
  const series = days.map((d) => {
    let rec = null;
    if (focus) {
      const day = hist[d];
      if (day) {
        const ks = hs.filter((h) => holdKey(h) === focus).map(histKey);
        if (ks.length && ks.every((k) => day[k])) rec = ks.reduce((s, k) => s + day[k][1], 0);
      }
    } else {
      const b = balances[d];
      if (b && ids.every((id) => b[id] != null)) rec = ids.reduce((s, id) => s + (+b[id] || 0), 0);
    }
    const e = focus ? focusEst.get(d) : est.get(d);
    return { d, v: rec ?? e, rec: rec != null, est: e };
  });
  // The most recent day is always "now", from today's holdings.
  if (series.length) {
    const nowV = focus ? hs.filter((h) => holdKey(h) === focus).reduce((s, h) => s + (h.v || 0), 0) : hs.reduce((s, h) => s + (h.v || 0), 0);
    const last = series.at(-1);
    if (!last.rec && hs.length) last.v = nowV;
  }

  // Money in from outside, and income, over the period.
  const flowByDay = new Map();
  let income = 0;
  for (const t of txs) {
    if (focus) {
      if ((t.s || t.sid) !== focus) continue;
      // For one holding: buys add money, sells take it out.
      if (t.ty === "buy" || t.ty === "sell" || t.ty === "transfer") {
        const f = t.ty === "transfer" ? externalFlow(t, close(t.s, t.d)) : t.ty === "buy" ? Math.abs(+t.amt || 0) : -Math.abs(+t.amt || 0);
        flowByDay.set(t.d, (flowByDay.get(t.d) || 0) + f);
      }
      if (t.ty === "cash" && INCOME.has(t.st)) income += -(+t.amt || 0);
      continue;
    }
    const f = externalFlow(t, t.s ? close(t.s, t.d) : null);
    if (f) flowByDay.set(t.d, (flowByDay.get(t.d) || 0) + f);
    if (t.ty === "cash" && INCOME.has(t.st)) income += -(+t.amt || 0);
  }
  let cum = 0;
  const T = Math.max(1, days.length - 1);
  let weighted = 0;
  series.forEach((p, i) => {
    const f = flowByDay.get(p.d) || 0;
    cum += f;
    weighted += f * ((T - i) / T);
    p.in = (series[0]?.v || 0) + cum;
    p.flow = f;
  });
  const start = series[0]?.v || 0,
    end = series.at(-1)?.v || 0;
  const gain = end - start - cum;
  const base = start + weighted;
  return {
    series,
    start,
    end,
    flows: cum,
    gain,
    ret: base > 1 ? gain / base : null,
    income,
    flat,
    recordedFrom: series.find((p) => p.rec)?.d || null,
    rebuilt: series.some((p) => !p.rec),
  };
}

// Today's holdings, one row per ticker (combined across the chosen accounts), with the period's price change.
export function holdingRows({ holdings, prices, accts, from, to, names }) {
  const close = priceBook(prices);
  const rows = new Map();
  for (const h of holdings) {
    if (!accts.has(h.a) || !(h.v || h.q)) continue;
    const k = h.t === "cash" ? "cash" : holdKey(h);
    const r = rows.get(k) || { k, s: h.t === "cash" ? "Cash" : h.s || "", n: h.t === "cash" ? "Cash and money market" : h.n, t: h.t, q: 0, v: 0, cb: 0, cbAll: true, accts: new Set() };
    r.q += +h.q || 0;
    r.v += h.v || 0;
    if (h.cb != null && h.t !== "cash") r.cb += +h.cb;
    else r.cbAll = false;
    r.accts.add(names[h.a] || h.a);
    rows.set(k, r);
  }
  const total = [...rows.values()].reduce((s, r) => s + r.v, 0);
  return [...rows.values()]
    .map((r) => {
      const c0 = r.s && r.t !== "cash" ? close(r.s, from) : null,
        c1 = r.s && r.t !== "cash" ? close(r.s, to) : null;
      const gain = r.cbAll && r.cb ? r.v - r.cb : null;
      return { ...r, price: r.q ? r.v / r.q : null, w: total ? r.v / total : 0, gain, gainPct: gain != null && r.cb ? gain / r.cb : null, chg: c0 && c1 ? c1 / c0 - 1 : null, accts: [...r.accts] };
    })
    .sort((a, b) => b.v - a.v);
}

// ---------- view ----------

let cache = null; // { doc, prices, pricesAt, hist }
export const forgetHoldings = () => void (cache = null);
export const holdingsData = () => load();
async function load(force) {
  if (cache && !force) return cache;
  const y = +localToday().slice(0, 4);
  const [h, p, h1, h0, h2] = await Promise.all([
    readJsonDoc("fin_holdings").catch(() => null),
    readJsonDoc("fin_prices").catch(() => null),
    readJsonDoc(`fin_hold_${y}`).catch(() => null),
    readJsonDoc(`fin_hold_${y - 1}`).catch(() => null),
    readJsonDoc(`fin_hold_${y - 2}`).catch(() => null),
  ]);
  cache = { doc: h, prices: p?.p || {}, pricesAt: p?.at || null, hist: { ...(h2 || {}), ...(h0 || {}), ...(h1 || {}) } };
  return cache;
}

export async function renderPerformance(el, ctx, prefs, setPrefs, tip) {
  el.innerHTML = `<div class="panel"><h2 class="fin-h">Performance</h2><p class="muted">Loading holdings…</p></div>`;
  const data = await load();
  const doc = data.doc;
  if (!doc?.holdings?.length) {
    el.innerHTML = `<div class="panel"><h2 class="fin-h">Performance</h2><p class="muted">No holdings yet. They arrive with the next daily sync (or run one now from <a href="admin/finance/#settings">Settings</a>); stock prices follow in the same run.</p></div>`;
    return;
  }
  const names = {};
  for (const a of ctx.snap?.invest?.accounts || []) names[a.id] = a.name;
  for (const a of ctx.live?.accounts || []) if (!names[a.id]) names[a.id] = a.name;
  const ids = [...new Set(doc.holdings.map((h) => h.a))];
  const accountName = (id) => names[id] || (id === "coinbase" ? "Coinbase" : "Account");
  const today = localToday();
  const period = PERIODS.some(([k]) => k === prefs.invPeriod) ? prefs.invPeriod : "1y";
  const from = periodStart(period, today);
  const sel = ids.includes(prefs.invAcct) ? prefs.invAcct : "all";
  const accts = new Set(sel === "all" ? ids : [sel]);
  const focus = prefs.invFocus || null;
  const base = { holdings: doc.holdings, tx: doc.tx || [], prices: data.prices, hist: data.hist, balances: ctx.live?.balances || {}, accts, from, to: today };
  const perf = buildPerformance(base);
  const rows = holdingRows({ ...base, names });
  const fRow = focus ? rows.find((r) => r.k === focus) : null;
  const fperf = fRow ? buildPerformance({ ...base, focus }) : null;
  const close = priceBook(data.prices);
  const spy0 = close("SPY", from),
    spy1 = close("SPY", today);
  const spy = spy0 && spy1 ? spy1 / spy0 - 1 : null;
  const cb = rows.filter((r) => r.gain != null);
  const unreal = cb.reduce((s, r) => s + r.gain, 0),
    cbTotal = cb.reduce((s, r) => s + r.cb, 0);
  const label = PERIODS.find(([k]) => k === period)[1].toLowerCase();
  const movers = rows.filter((r) => r.chg != null && r.v > 1).sort((a, b) => b.chg - a.chg);

  const holdingTable = `<div class="fin-scroll"><table class="viz-tbl inv-tbl"><tr><th>Holding</th><th>Shares</th><th>Price</th><th>Value</th><th>Share of total</th><th>Gain vs cost</th><th>Price, ${esc(label)}</th></tr>${rows
    .map(
      (r) =>
        `<tr${r.t !== "cash" ? ` class="inv-row${r.k === focus ? " inv-sel" : ""}" data-k="${esc(r.k)}" tabindex="0" role="button" aria-pressed="${r.k === focus}"` : ""}><td><b>${esc(r.s || r.n.slice(0, 24))}</b><small class="muted tx-sub">${esc([r.s && r.n !== r.s ? r.n : "", sel === "all" ? r.accts.join(", ") : ""].filter(Boolean).join(" · "))}</small></td><td>${r.t === "cash" ? "" : r.q.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td><td>${r.t === "cash" || r.price == null ? "" : money(r.price)}</td><td>${money0(r.v)}</td><td>${Math.round(r.w * 1000) / 10}%</td><td>${r.gain == null ? `<span class="muted">${r.t === "cash" ? "" : "no cost basis"}</span>` : `<span class="${cls(r.gain)}">${signed0(r.gain)} (${pct(r.gainPct)})</span>`}</td><td>${r.chg == null ? `<span class="muted">${r.t === "cash" ? "" : "no price history"}</span>` : `<span class="${cls(r.chg)}">${pct(r.chg)}</span>`}</td></tr>`,
    )
    .join("")}</table></div>`;

  const P = fperf || perf;
  el.innerHTML = `
  <div class="panel" id="invPerf">
    <h2 class="fin-h">Performance</h2>
    <div class="viz-filters">
      <label>Period<select id="invPeriod">${PERIODS.map(([k, t]) => `<option value="${k}"${k === period ? " selected" : ""}>${t}</option>`).join("")}</select></label>
      <label>Account<select id="invAcct"><option value="all">All investment accounts</option>${ids.map((id) => `<option value="${esc(id)}"${id === sel ? " selected" : ""}>${esc(accountName(id))}</option>`).join("")}</select></label>
      ${fRow ? `<label>Holding<span><b>${esc(fRow.s || fRow.n)}</b> <button class="btn btn-sm" id="invAll" type="button">Show all holdings</button></span></label>` : ""}
    </div>
    <div class="fin-tiles fin-gap">
      ${tile(money0(P.end), fRow ? `${esc(fRow.s || fRow.n)} today` : "Value today")}
      ${tile(`${signed0(P.gain)}`, `Market gain, ${esc(label)}${P.flows ? ` (after ${signed0(P.flows)} ${fRow ? "net bought" : "added"})` : ""}`, cls(P.gain))}
      ${tile(pct(P.ret), `Return, ${esc(label)}${spy != null ? ` · S&amp;P 500 ${pct(spy)}` : ""}`, cls(P.ret || 0))}
      ${fRow ? tile(fRow.gain == null ? "—" : `${signed0(fRow.gain)}`, fRow.gain == null ? "Gain vs cost (no cost basis)" : `Gain vs cost (${pct(fRow.gainPct)})`, cls(fRow.gain || 0)) : tile(cb.length ? signed0(unreal) : "—", cb.length ? `Unrealized gain vs cost (${pct(cbTotal ? unreal / cbTotal : null)})` : "Unrealized gain (no cost basis)", cls(unreal))}
      ${tile(money0(P.income), `Dividends &amp; interest, ${esc(label)}`)}
    </div>
    <div class="viz-box" id="invChart"></div>
    <div class="viz-legend"><span><i class="key s1"></i>${fRow ? `${esc(fRow.s || fRow.n)} value` : "Value"}</span><span><i class="key s3 key-dash"></i>${fRow ? "Value at the start + net buys" : "Value at the start + money added"}</span>${P.rebuilt ? `<span><i class="key inv-key-est"></i>Rebuilt from transactions (estimate)</span>` : ""}</div>
    <p class="fin-note">The gap between the lines is market gain or loss. ${
      P.rebuilt
        ? `${P.recordedFrom ? `From ${fmtDay(P.recordedFrom)} on, values are what the daily sync recorded. Before that, they` : "Values"} are rebuilt from today's shares, your transactions and each day's closing price, so they're approximate${P.flat.size ? `; ${P.flat.size} holding${P.flat.size === 1 ? " has" : "s have"} no public price history (often 401(k) funds) and ${P.flat.size === 1 ? "is" : "are"} held at today's price there` : ""}.`
        : "All values are what the daily sync recorded."
    } Return is time-weighted for deposits (Modified Dietz). Click a holding to chart it on its own.</p>
    ${
      movers.length >= 6 && !fRow
        ? `<div class="fin-two fin-two-flush"><div><h3>Best, ${esc(label)}</h3><table class="viz-tbl">${movers
            .slice(0, 3)
            .map((r) => `<tr><td>${esc(r.s)}</td><td class="${cls(r.chg)}">${pct(r.chg)}</td></tr>`)
            .join("")}</table></div><div><h3>Worst, ${esc(label)}</h3><table class="viz-tbl">${movers
            .slice(-3)
            .reverse()
            .map((r) => `<tr><td>${esc(r.s)}</td><td class="${cls(r.chg)}">${pct(r.chg)}</td></tr>`)
            .join("")}</table></div></div>`
        : ""
    }
    <h3>Holdings${sel === "all" ? "" : ` · ${esc(accountName(sel))}`} · ${money0(rows.reduce((s, r) => s + r.v, 0))}</h3>
    ${holdingTable}
    <p class="fin-note">Shares, prices and cost basis as your brokerages report them through Plaid (synced ${esc(fmtDay(doc.day || today))}). Coinbase has no cost basis or trade history here, so its rebuilt days use today's amounts. Prices from Yahoo Finance's daily closes${data.pricesAt ? `, updated ${esc(fmtDay(data.pricesAt.slice(0, 10)))}` : ""}.</p>
  </div>`;

  chart(el.querySelector("#invChart"), P.series, tip, fRow && fRow.gain != null ? fRow.cb : null);
  el.querySelector("#invPeriod").onchange = (e) => setPrefs({ invPeriod: e.target.value });
  el.querySelector("#invAcct").onchange = (e) => setPrefs({ invAcct: e.target.value, invFocus: undefined });
  const all = el.querySelector("#invAll");
  if (all) all.onclick = () => setPrefs({ invFocus: undefined });
  for (const tr of el.querySelectorAll(".inv-row")) {
    const pick = () => setPrefs({ invFocus: tr.dataset.k === focus ? undefined : tr.dataset.k });
    tr.onclick = pick;
    tr.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pick();
      }
    };
  }
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

// Value (solid; lighter where rebuilt) and start + money added (dashed), one shared dollar axis.
function chart(el, series, tip, costBasis) {
  if (!series.length) return void (el.innerHTML = "");
  const W = Math.max(280, el.clientWidth || 600),
    H = 240,
    padL = 56,
    padR = 12,
    padT = 12,
    padB = 24;
  const vals = series.flatMap((p) => [p.v, p.in]).concat(costBasis != null ? [costBasis] : []);
  let lo = Math.min(...vals),
    hi = Math.max(...vals);
  if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.05;
  lo = Math.max(0, lo - pad);
  hi += pad;
  const step = niceStep((hi - lo) / 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const n = series.length;
  const x = (i) => padL + (n === 1 ? 0.5 : i / (n - 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step) g += `<line class="viz-grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(short(v))}</text>`;
  // Month (or year) ticks.
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const firsts = series.map((p, i) => [p.d, i]).filter(([d]) => d.endsWith("-01"));
  const every = Math.max(1, Math.ceil(firsts.length / Math.max(1, Math.floor((W - padL) / 56))));
  firsts.forEach(([d, i], j) => {
    if (j % every) return;
    const m = +d.slice(5, 7);
    g += `<text class="viz-tick" x="${x(i)}" y="${H - 6}" text-anchor="middle">${m === 1 ? d.slice(0, 4) : MON[m - 1]}</text>`;
  });
  if (costBasis != null) g += `<line class="viz-line s2 viz-dash" x1="${padL}" x2="${W - padR}" y1="${y(costBasis)}" y2="${y(costBasis)}"/><text class="viz-tick" x="${W - padR}" y="${y(costBasis) - 4}" text-anchor="end">cost basis</text>`;
  const path = (pts, key) => pts.map(([p, i], j) => `${j ? "L" : "M"}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join("");
  const idx = series.map((p, i) => [p, i]);
  g += `<path class="viz-line s3 viz-dash" d="${path(idx, "in")}"/>`;
  // Rebuilt stretch drawn lighter, recorded stretch solid; they share the boundary point.
  const firstRec = series.findIndex((p) => p.rec);
  if (firstRec === -1) g += `<path class="viz-line s1 inv-est" d="${path(idx, "v")}"/>`;
  else {
    if (firstRec > 0) g += `<path class="viz-line s1 inv-est" d="${path(idx.slice(0, firstRec + 1), "v")}"/>`;
    g += `<path class="viz-line s1" d="${path(idx.slice(firstRec), "v")}"/>`;
  }
  // Hover: one band per day, thinned to about 120 targets.
  const thin = Math.max(1, Math.ceil(n / 120));
  const band = ((W - padL - padR) / Math.max(1, n - 1)) * thin;
  for (let i = 0; i < n; i += thin) {
    const j = i + thin >= n ? n - 1 : i;
    const p = series[j];
    const gain = p.v - p.in;
    g += `<g class="viz-hit" ${tip(money0(p.v), `${fmtDay(p.d)}${p.rec ? "" : " (estimate)"} · start + added ${money0(p.in)} · ${gain >= 0 ? "gain" : "loss"} ${money0(Math.abs(gain))}`)}><rect x="${x(j) - band / 2}" y="${padT}" width="${band}" height="${H - padT - padB}" fill="transparent"/><line class="inv-cross" x1="${x(j)}" x2="${x(j)}" y1="${padT}" y2="${H - padB}"/><circle class="viz-dot viz-dot-sm s1" cx="${x(j)}" cy="${y(p.v)}" r="4"/></g>`;
    if (j === n - 1) break;
  }
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Investment value over time">${g}</svg>`;
}
