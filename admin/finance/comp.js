// Compensation tab: annual comp reviews (salary, bonus, LTI and special awards) year over year, each judged against
// inflation, RSU vesting valued with a tracked stock, and a projection where bonus and LTI follow base salary.
// Reviews are typed in or read from an uploaded statement (PDF or photo, read here in the browser). Everything is saved
// only to the owner's Firestore doc private/fin_comp; CPI and stock prices come from the free daily job
// (scripts/finance/market.mjs → private/fin_market). This public file holds no numbers.

import * as owner from "../owner.js";
import { readJsonDoc, startWorkflow } from "./sync.js";
import { readFile } from "./taxforms.js";
import { parseStatement } from "./comp-read.js";
import { analyze, verdict, grantsOf, vestSchedule, project, vestByYear, priceOn, avgInflation, cpiYoY, salaryBeforeOf, r2, keepUpSeries, pastVsInflation } from "./comp-calc.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const money2 = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(d)}%`);
const pctPlain = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(d)}%`);
const cls = (v) => (v > 0.0005 ? "pos" : v < -0.0005 ? "neg" : "");
const short = (v) => (Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1000 ? `$${Math.round(v / 1000)}k` : `$${Math.round(v)}`);
const tile = (v, label, c = "") => `<div class="fin-tile"><b class="${c}">${v}</b><span>${label}</span></div>`;
const fmtDay = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
const today = () => new Date().toLocaleDateString("en-CA");
const fyLabel = (fy) => `FY${String(fy).slice(2)}`;
const SYM = /^[A-Z][A-Z0-9.\-]{0,9}$/;

const state = { comp: null, market: null, loaded: false, pending: [], msg: "", busy: "" };
const EMPTY = { reviews: [], stocks: [], settings: {} };

async function load() {
  const [comp, market] = await Promise.all([readJsonDoc("fin_comp"), readJsonDoc("fin_market").catch(() => null)]);
  state.comp = { ...EMPTY, ...(comp || {}) };
  state.market = market;
  state.loaded = true;
}

async function save(next) {
  await owner.writeDoc("private", "fin_comp", { json: JSON.stringify(next) });
  state.comp = next;
}

// Starts the daily price/CPI job now and waits (up to ~3 minutes) for fresh numbers.
async function refreshMarket(onMsg) {
  const before = state.market?.at || "";
  await startWorkflow("market");
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    onMsg(i < 5 ? "Waiting for GitHub to start the price update…" : "Fetching stock prices and CPI…");
    const m = await readJsonDoc("fin_market").catch(() => null);
    if (m?.at && m.at !== before) {
      state.market = m;
      return m;
    }
  }
  throw new Error("The price update is taking longer than usual. Check the Finance sync run under the repo's Actions tab.");
}

// ---------- charts (inline SVG, colors from finance.css) ----------

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
function yScale(lo, hi, H, padT, padB) {
  if (hi === lo) hi = lo + 1;
  const step = niceStep((hi - lo) / 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  return { lo, hi, step, y: (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB) };
}

// Stacked bars per category, with optional lines over them. stacks: [{ name, cls, vals }]; lines: [{ name, cls, vals, dash }].
function stackedBars(el, cats, stacks, lines, tip, fmt = short) {
  const W = Math.max(280, el.clientWidth || 600),
    H = 240,
    padL = 52,
    padR = 10,
    padT = 12,
    padB = 24;
  const totals = cats.map((_, i) => stacks.reduce((s, st) => s + (st.vals[i] || 0), 0));
  const lv = lines.flatMap((l) => l.vals.filter((v) => v !== null && v !== undefined));
  const { lo, hi, step, y } = yScale(0, Math.max(...totals, ...lv, 1), H, padT, padB);
  const band = (W - padL - padR) / cats.length;
  const bw = Math.min(56, band * 0.62);
  const cx = (i) => padL + band * i + band / 2;
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step)
    g += `<line class="viz-grid${v === 0 ? " viz-base" : ""}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmt(v))}</text>`;
  const every = Math.ceil(cats.length / Math.max(1, Math.floor((W - padL) / 46)));
  cats.forEach((c, i) => {
    if (i % every === 0 || i === cats.length - 1) g += `<text class="viz-tick" x="${cx(i)}" y="${H - 6}" text-anchor="middle">${esc(c.label)}</text>`;
    let base = 0;
    for (const st of stacks) {
      const v = st.vals[i] || 0;
      if (v <= 0) continue;
      const y0 = y(base),
        y1 = y(base + v);
      g += `<g class="viz-hit" ${tip(money0(v), `${c.label} · ${st.name}${c.note ? ` (${c.note})` : ""}`)}><rect class="${st.cls}${c.proj ? " viz-proj" : ""}" x="${cx(i) - bw / 2}" y="${y1}" width="${bw}" height="${Math.max(0.5, y0 - y1 - 1)}" rx="2"/></g>`;
      base += v;
    }
  });
  for (const l of lines) {
    const pts = l.vals.map((v, i) => (v === null || v === undefined ? null : [cx(i), y(v)]));
    let d = "";
    pts.forEach((p, i) => p && (d += `${d && pts[i - 1] ? "L" : "M"}${p[0]},${p[1]}`));
    g += `<path class="viz-line ${l.cls}${l.dash ? " viz-dash" : ""}" d="${d}"/>`;
    pts.forEach((p, i) => p && (g += `<g class="viz-hit" ${tip(money0(l.vals[i]), `${cats[i].label} · ${l.name}`)}><circle class="viz-dot ${l.cls}" cx="${p[0]}" cy="${p[1]}" r="3.5"/></g>`));
  }
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">${g}</svg>`;
}

// Lines over time. series: [{ name, cls, pts: [[ms, value]], dash?, dots? }]; marks: [{ t, label, cls }] vertical markers.
function timeLines(el, series, tip, { fmt = short, marks = [], H = 230 } = {}) {
  const W = Math.max(280, el.clientWidth || 600),
    padL = 52,
    padR = 10,
    padT = 12,
    padB = 24;
  const all = series.flatMap((s) => s.pts);
  if (!all.length) return void (el.innerHTML = "");
  const t0 = Math.min(...all.map((p) => p[0]), ...marks.map((m) => m.t)),
    t1 = Math.max(...all.map((p) => p[0]), ...marks.map((m) => m.t));
  const vals = all.map((p) => p[1]);
  const { lo, hi, step, y } = yScale(Math.min(...vals) * 0.95, Math.max(...vals) * 1.02, H, padT, padB);
  const x = (t) => padL + (t1 === t0 ? 0.5 : (t - t0) / (t1 - t0)) * (W - padL - padR);
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step)
    g += `<line class="viz-grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmt(v))}</text>`;
  const y0 = new Date(t0).getUTCFullYear(),
    y1 = new Date(t1).getUTCFullYear();
  const yStep = Math.max(1, Math.ceil((y1 - y0 + 1) / Math.max(1, Math.floor((W - padL) / 48))));
  for (let yr = y0 + 1; yr <= y1; yr += 1) {
    if ((yr - y0) % yStep) continue;
    const t = Date.UTC(yr, 0, 1);
    if (t < t0 || t > t1) continue;
    g += `<line class="viz-grid" x1="${x(t)}" x2="${x(t)}" y1="${padT}" y2="${H - padB}"/><text class="viz-tick" x="${x(t)}" y="${H - 6}" text-anchor="middle">${yr}</text>`;
  }
  for (const m of marks) g += `<g class="viz-hit" ${tip(m.value || "", m.label)}><line class="viz-mark ${m.cls || ""}" x1="${x(m.t)}" x2="${x(m.t)}" y1="${padT}" y2="${H - padB}"/><rect x="${x(m.t) - 4}" y="${padT}" width="8" height="${H - padT - padB}" fill="transparent"/></g>`;
  for (const s of series) {
    // A step line holds each value until the next point (a salary stays put between raises).
    const line = s.step ? s.pts.flatMap((p, i) => (i ? [[p[0], s.pts[i - 1][1]], p] : [p])).concat(s.until && s.until > s.pts.at(-1)[0] ? [[s.until, s.pts.at(-1)[1]]] : []) : s.pts;
    const d = line.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    g += `<path class="viz-line ${s.cls}${s.dash ? " viz-dash" : ""}" d="${d}"/>`;
    if (s.dots) for (const p of s.pts) g += `<g class="viz-hit" ${tip(fmt === short ? money0(p[1]) : fmt(p[1]), `${p[2] || new Date(p[0]).toISOString().slice(0, 10)} · ${s.name}`)}><circle class="viz-dot ${s.cls}" cx="${x(p[0])}" cy="${y(p[1])}" r="3.5"/></g>`;
  }
  // One hover target per sampled point on dense lines (stock prices).
  for (const s of series.filter((s) => !s.dots && s.hover)) {
    const n = s.pts.length,
      every = Math.max(1, Math.ceil(n / 120)),
      bw = ((W - padL - padR) / n) * every;
    for (let i = 0; i < n; i += every) g += `<g class="viz-hit" ${tip(s.hover(s.pts[i][1]), `${new Date(s.pts[i][0]).toISOString().slice(0, 10)} · ${s.name}`)}><rect x="${x(s.pts[i][0]) - bw / 2}" y="${padT}" width="${bw}" height="${H - padT - padB}" fill="transparent"/></g>`;
  }
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">${g}</svg>`;
}
const legend = (items) => `<div class="viz-legend">${items.map(([c, n, dash]) => `<span><i class="key ${c}${dash ? " key-dash" : ""}"></i>${esc(n)}</span>`).join("")}</div>`;
const ms = (day) => Date.parse(`${day}T12:00:00Z`);

// ---------- review form ----------

const FIELDS = [
  ["sec", "Review"],
  ["fy", "Fiscal year", "number", "The year the review covers (FY23 → 2023)"],
  ["date", "Statement date", "date"],
  ["effective", "Raise effective", "date"],
  ["title", "Job title", "text"],
  ["level", "Level", "text"],
  ["sec", "Base salary"],
  ["salaryBefore", "Salary before", "money", "Fiscal-year-end salary"],
  ["merit", "Merit increase", "money"],
  ["promo", "Promotion increase", "money"],
  ["adjust", "Other increase (market, equity)", "money"],
  ["salaryAfter", "New base salary", "money", "Left blank: before + increases"],
  ["sec", "Bonus (cash)"],
  ["bonus", "Bonus", "money"],
  ["bonusTargetPct", "Bonus target, % of base", "pct"],
  ["sec", "Long-term incentive (stock)"],
  ["lti", "LTI award value", "money"],
  ["ltiTargetPct", "LTI target, % of base", "pct"],
  ["special", "Special award value (LTI)", "money"],
  ["specialVestYears", "Special award vests over (years)", "number", "Blank: same as the LTI award"],
  ["sym", "Stock ticker", "text", "The stock the award is paid in"],
  ["vestYears", "Vests over (years)", "number"],
  ["vestPer", "Vests", "per"],
  ["grantDate", "Grant date", "date", "Blank: Dec 15 of the statement year"],
  ["grantPrice", "Grant price per share", "money", "Blank: the close on the grant date"],
  ["sec", ""],
  ["note", "Note", "text"],
];
const NUMERIC = new Set(["fy", "salaryBefore", "merit", "promo", "adjust", "salaryAfter", "bonus", "bonusTargetPct", "lti", "ltiTargetPct", "special", "specialVestYears", "vestYears", "vestPer", "grantPrice"]);

function reviewForm(p, i, stocks) {
  const v = p.fields;
  const inputs = FIELDS.map(([k, label, type, hint]) => {
    if (k === "sec") return label ? `<h3 class="cr-sec">${esc(label)}</h3>` : "";
    const val = v[k] ?? "";
    const found = p.found?.includes(k) ? ' <span class="fin-pill cr-found">from file</span>' : "";
    let input;
    if (type === "per")
      input = `<select data-k="vestPer">${[
        [1, "Once a year"],
        [2, "Twice a year"],
        [4, "Quarterly"],
        [12, "Monthly"],
      ]
        .map(([n, t]) => `<option value="${n}"${+val === n ? " selected" : ""}>${t}</option>`)
        .join("")}</select>`;
    else if (k === "sym")
      input = `<input data-k="sym" list="crSyms" maxlength="10" autocapitalize="characters" value="${esc(val)}">`;
    else
      input = `<input data-k="${k}" type="${type === "money" || type === "pct" || type === "number" ? "number" : type}"${type === "money" ? ' step="0.01" min="0"' : type === "pct" ? ' step="0.1" min="0"' : type === "number" ? ' step="1" min="0"' : ""}${type === "text" ? ' maxlength="80"' : ""} value="${esc(val)}">`;
    return `<label>${esc(label)}${found}${input}${hint ? `<small class="muted">${esc(hint)}</small>` : ""}</label>`;
  }).join("");
  return `<form class="tf-card cr-form" data-pending="${i}">
    <p class="muted fin-sub">${esc(p.file || "")}</p>
    <div class="set-grid">${inputs}</div>
    <datalist id="crSyms">${stocks.map((s) => `<option value="${esc(s)}">`).join("")}</datalist>
    <div class="btn-row"><button class="btn btn-primary" type="submit">${p.id ? "Save changes" : "Save this review"}</button><button class="btn" type="button" data-discard="${i}">Cancel</button></div>
  </form>`;
}

function collect(form) {
  const f = {};
  form.querySelectorAll("[data-k]").forEach((inp) => {
    const k = inp.dataset.k;
    let v = inp.value.trim();
    if (v === "") return;
    if (NUMERIC.has(k)) {
      if (!Number.isFinite(+v)) return;
      v = k === "fy" || k === "vestYears" || k === "vestPer" || k === "specialVestYears" ? Math.round(+v) : r2(+v);
    }
    if (k === "sym") v = v.toUpperCase();
    f[k] = v;
  });
  return f;
}

// ---------- render ----------

export async function renderComp(root, tip) {
  if (!state.loaded) {
    root.innerHTML = `<div class="panel"><p class="muted">Loading…</p></div>`;
    try {
      await load();
    } catch (err) {
      root.innerHTML = `<div class="panel"><p class="error">${esc(err?.message || err)}</p></div>`;
      return;
    }
  }
  draw(root, tip);
}

function draw(root, tip) {
  const comp = state.comp;
  const market = state.market;
  const S = { years: 5, growth: 0, ...comp.settings };
  const stocks = [...new Set([...(comp.stocks || []), ...comp.reviews.map((r) => r.sym).filter(Boolean)])];
  const defSym = S.sym || stocks[0] || "";
  const cpi = market?.cpi || null;
  const rows = analyze(comp.reviews, cpi);
  const day = today();
  const last = rows.at(-1);
  const prev = rows.at(-2);
  const redraw = () => draw(root, tip);
  const setMsg = (t) => {
    state.msg = t;
    const el = root.querySelector("#crMsg");
    if (el) el.textContent = t;
  };

  // ----- vesting (made grants, then projected ones) -----
  const defaults = { sym: defSym, vestYears: S.vestYears || last?.r.vestYears || 3, vestPer: S.vestPer || last?.r.vestPer || 1 };
  const growth = (+S.growth || 0) / 100;
  const schedules = rows.flatMap((x) => grantsOf(x, defaults)).map((g) => vestSchedule(g, market?.stocks?.[g.sym], day, growth));
  const proj = project(rows, {
    years: +S.years || 5,
    raise: S.raise !== undefined && S.raise !== "" ? +S.raise / 100 : undefined,
    bonusPct: S.bonusPct !== undefined && S.bonusPct !== "" ? +S.bonusPct / 100 : undefined,
    ltiPct: S.ltiPct !== undefined && S.ltiPct !== "" ? +S.ltiPct / 100 : undefined,
    inflation: S.inflation !== undefined && S.inflation !== "" ? +S.inflation / 100 : (avgInflation(cpi, 5) ?? 0.03),
  });
  const past = pastVsInflation(rows, cpi, day);
  const lastGrant = schedules.at(-1);
  const projSchedules = (proj.rows || []).map((p) => {
    const g = { id: `p${p.fy}`, fy: p.fy, label: `${fyLabel(p.fy)} (projected)`, value: p.lti, sym: defaults.sym, years: lastGrant?.years || defaults.vestYears, per: lastGrant?.per || defaults.vestPer, day: lastGrant ? `${+lastGrant.day.slice(0, 4) + (p.fy - lastGrant.fy)}${lastGrant.day.slice(4)}` : `${p.fy}-12-15` };
    const st = market?.stocks?.[g.sym];
    const yrs = (ms(g.day) - ms(day)) / (365.25 * 864e5);
    g.price = st?.price ? st.price * (1 + growth) ** Math.max(0, yrs) : null;
    return { ...vestSchedule(g, st, day, growth), projected: true };
  });
  const byYear = vestByYear([...schedules, ...projSchedules]);

  // ----- summary -----
  let summary;
  if (!last)
    summary = `<div class="panel"><h2 class="fin-h">Compensation reviews</h2><p>Add your annual compensation statements below (upload the PDF or a photo, or type them in) to see each year's raise against inflation, salary vs bonus vs LTI, RSU vesting and a projection.</p></div>`;
  else {
    const v = verdict(last.realRaisePct);
    const vd = last.vs ? verdict(last.vs.direct.real) : null;
    summary = `<div class="panel">
      <div class="fin-top"><div><h2 class="fin-h">${esc(fyLabel(last.fy))} review${last.r.title ? ` · ${esc(last.r.title)}${last.r.level ? ` (${esc(last.r.level)})` : ""}` : ""}</h2>
      <div class="fin-big">${money0(last.after)}</div><p class="muted fin-sub">New base salary${last.r.effective ? `, effective ${fmtDay(last.r.effective)}` : ""}: ${pct(last.raisePct)} (${money0(last.raise)}) with inflation at ${pctPlain(last.infl)} ${esc(last.inflBasis)}.</p></div>
      <span class="fin-pill cr-verdict ${v.cls}">${esc(v.text)}</span></div>
      <div class="fin-tiles cr-tiles">
        ${tile(money0(last.bonus), `Bonus${last.vs ? ` · ${pct(last.vs.bonus.pct)} vs ${fyLabel(prev.fy)}` : ""} · ${pctPlain(last.bonusPct)} of base${last.r.bonusTargetPct ? ` (target ${last.r.bonusTargetPct}%)` : ""}`, last.vs ? cls(last.vs.bonus.pct) : "")}
        ${tile(money0(last.ltiAll), `LTI award${last.special ? ` incl. ${money0(last.special)} special` : ""}${last.vs ? ` · ${pct(last.vs.ltiAll.pct)} vs ${fyLabel(prev.fy)}` : ""}`, last.vs ? cls(last.vs.ltiAll.pct) : "")}
        ${tile(money0(last.cash), `Total cash (salary + bonus)${last.vs ? ` · ${pct(last.vs.cash.pct)}, real ${pct(last.vs.cash.real)}` : ""}`, last.vs ? cls(last.vs.cash.real) : "")}
        ${tile(money0(last.direct), `Total direct (cash + LTI)${last.vs ? ` · ${pct(last.vs.direct.pct)}, real ${pct(last.vs.direct.real)}` : ""}`, vd ? vd.cls : "")}
      </div>
      ${rows.length > 1 && last.keepUp ? `<p class="fin-note">Since ${fyLabel(rows[0].fy)}, base salary went from ${money0(rows[0].after)} to ${money0(last.after)} (${pct(last.after / rows[0].after - 1)}). Keeping up with prices alone would have taken it to ${money0(last.keepUp)}, so you're <b class="${cls(last.after - last.keepUp)}">${money0(Math.abs(last.after - last.keepUp))} ${last.after >= last.keepUp ? "ahead of" : "behind"}</b> inflation.</p>` : ""}
    </div>`;
  }

  // ----- component evaluation tables -----
  const ev = (title, sub, head, body) => `<h3>${esc(title)}</h3>${sub ? `<p class="muted fin-sub">${sub}</p>` : ""}<div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>${body}</table></div>`;
  const chg = (c) => (c ? `<td class="${cls(c.pct)}">${pct(c.pct)}</td>` : "<td>—</td>");
  const real = (c) => (c && c.real !== null ? `<td class="${cls(c.real)}">${pct(c.real)}</td>` : "<td>—</td>");
  const yoy = rows.length
    ? `<div class="panel" id="crYoY">
      <h2 class="fin-h">Year over year</h2>
      <div id="crBars"></div>
      ${legend([
        ["s1", "Base salary"],
        ["s2", "Bonus"],
        ["s3", "LTI award"],
        ["s4", "Special award"],
        ["s5", "Salary that just keeps up with inflation", true],
      ])}
      ${ev(
        "Base salary",
        "Future raises, bonus and LTI are all figured from base salary, so this is the number that compounds.",
        ["Year", "New salary", "Raise", "Merit", "Promo / other", "Inflation", "Real raise", "Verdict"],
        rows
          .map((x) => {
            const v = verdict(x.realRaisePct);
            const b = x.before || 1;
            return `<tr><td>${fyLabel(x.fy)}</td><td>${money0(x.after)}</td><td class="${cls(x.raisePct)}">${pct(x.raisePct)}</td><td>${x.r.merit ? pctPlain(x.r.merit / b) : "—"}</td><td>${(+x.r.promo || 0) + (+x.r.adjust || 0) ? pctPlain(((+x.r.promo || 0) + (+x.r.adjust || 0)) / b) : "—"}</td><td>${pctPlain(x.infl)}</td><td class="${cls(x.realRaisePct)}">${pct(x.realRaisePct)}</td><td class="${v.cls}">${esc(v.text)}</td></tr>`;
          })
          .join(""),
      )}
      ${ev(
        "Bonus (cash)",
        "A share of the salary it's paid on, so it grows with base pay even when the percent holds.",
        ["Year", "Bonus", "% of base", "Target", "vs last year", "Real change"],
        rows.map((x) => `<tr><td>${fyLabel(x.fy)}</td><td>${money0(x.bonus)}</td><td>${pctPlain(x.bonusPct)}</td><td>${x.r.bonusTargetPct ? `${x.r.bonusTargetPct}%` : "—"}</td>${chg(x.vs?.bonus)}${real(x.vs?.bonus)}</tr>`).join(""),
      )}
      ${ev(
        "Long-term incentive (stock)",
        "Award value on the grant date, then what it was really worth: vested shares at the close on their vest day (treated as sold), unvested shares at today's price.",
        ["Year", "LTI award", "% of base", "Target", "Special", "vs last year", "Real change", "Worth (vested + now)", "Stock gain / loss"],
        rows
          .map((x) => {
            const gs = schedules.filter((s) => s.fy === x.fy);
            const worth = gs.length && gs.every((s) => s.total !== null && s.grantPrice) ? gs.reduce((a, s) => a + s.total, 0) : null;
            const g = worth !== null ? worth - x.ltiAll : null;
            return `<tr><td>${fyLabel(x.fy)}</td><td>${money0(x.lti)}</td><td>${pctPlain(x.ltiPct)}</td><td>${x.r.ltiTargetPct ? `${x.r.ltiTargetPct}%` : "—"}</td><td>${x.special ? money0(x.special) : "—"}</td>${chg(x.vs?.ltiAll)}${real(x.vs?.ltiAll)}<td>${worth !== null ? money0(worth) : "—"}</td><td class="${g !== null ? cls(g) : ""}">${g !== null ? `${g >= 0 ? "+" : "−"}${money0(Math.abs(g))} (${pct(g / x.ltiAll)})` : "—"}</td></tr>`;
          })
          .join(""),
      )}
      ${ev(
        "Total",
        "",
        ["Year", "Total cash", "vs last year", "Real", "Total direct", "vs last year", "Real"],
        rows.map((x) => `<tr><td>${fyLabel(x.fy)}</td><td>${money0(x.cash)}</td>${chg(x.vs?.cash)}${real(x.vs?.cash)}<td>${money0(x.direct)}</td>${chg(x.vs?.direct)}${real(x.vs?.direct)}</tr>`).join(""),
      )}
    </div>`
    : "";

  // ----- projection -----
  const pr = proj.rows || [];
  const inp = (k, label, val, hint, step = "0.1") => `<label>${esc(label)}<input data-s="${k}" type="number" step="${step}" value="${esc(S[k] ?? "")}" placeholder="${esc(val)}"><small class="muted">${esc(hint)}</small></label>`;
  const projection = last
    ? `<div class="panel" id="crProj">
      <h2 class="fin-h">Projection</h2>
      <h3 class="fin-h">So far: your raises vs real inflation</h3>
      ${
        past.summary
          ? `<p class="fin-sub">From ${fyLabel(past.summary.from)} to ${fyLabel(past.summary.to)} your base salary grew <b>${pct(past.summary.pay)}</b> (${pctPlain(past.summary.payYr)} a year) while prices rose <b>${pct(past.summary.prices)}</b> (${pctPlain(past.summary.pricesYr)} a year). ${past.summary.beat} raise${past.summary.beat === 1 ? "" : "s"} beat that year's inflation and ${past.summary.lagged} lagged behind it.</p>`
          : `<p class="muted fin-sub">${cpi ? "Add at least two years to compare raises with actual inflation." : "Waiting for CPI data; press “Update prices & CPI now” below."}</p>`
      }
      <div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr><th>Year</th><th>Base salary</th><th>Raise</th><th>Actual inflation</th><th>Raise minus inflation</th><th>Salary that just kept up</th><th>Ahead / behind</th><th></th></tr>
      ${past.rows
        .map((r, i) => {
          const status = r.gapPct === null ? "" : r.gapPct >= 0.005 ? ["Outpaced", "pos"] : r.gapPct > -0.005 ? ["Kept up", "amb"] : ["Lagged", "neg"];
          return `<tr><td>${fyLabel(r.fy)}<small class="tx-sub muted">${fmtDay(r.day)}</small></td><td>${money0(r.salary)}</td><td>${pct(r.raise)}</td><td>${pctPlain(r.infl)}</td><td class="${r.gapPct === null ? "" : cls(r.gapPct)}">${r.gapPct === null ? "—" : `${r.gapPct >= 0 ? "+" : "−"}${Math.abs(r.gapPct * 100).toFixed(1)} pts`}</td><td>${i && r.keepUp ? money0(r.keepUp) : i ? "—" : "Starting point"}</td><td class="${i && r.ahead !== null ? cls(r.ahead) : ""}">${i && r.ahead !== null ? `${pct(r.ahead)} (${r.salary >= r.keepUp ? "+" : "−"}${money0(Math.abs(r.salary - r.keepUp))})` : "—"}</td><td class="${status[1] || ""}">${status[0] || ""}</td></tr>`;
        })
        .join("")}
      ${
        past.now
          ? `<tr class="tot"><td>Today<small class="tx-sub muted">CPI through ${esc(past.now.cpiMonth)}</small></td><td>${money0(past.now.salary)}</td><td>—</td><td>${pctPlain(past.now.since)} since last raise</td><td></td><td>${past.now.keepUp ? money0(past.now.keepUp) : "—"}</td><td class="${past.now.ahead !== null ? cls(past.now.ahead) : ""}">${past.now.ahead !== null ? `${pct(past.now.ahead)} (${past.now.salary >= past.now.keepUp ? "+" : "−"}${money0(Math.abs(past.now.salary - past.now.keepUp))})` : "—"}</td><td></td></tr>`
          : ""
      }</table></div>
      <p class="fin-note">On the chart below, salary steps up on each raise's effective day and stays flat in between, while the gray line is your first salary grown by actual CPI each month: wherever gray is above blue, prices had overtaken your pay. Inflation is the actual CPI-U change between your raises (the 12 months before your first one). “Salary that just kept up” is your first salary grown by real prices since then.</p>
      <h3 class="fin-h">Ahead</h3>
      <p class="muted fin-sub">Raises compound on base salary; bonus and LTI are each year's share of the salary they're paid on. The inflation-only line continues from where real prices have taken it. Leave a box blank to use your history.</p>
      <div class="set-grid cr-assume">
        ${inp("raise", "Yearly raise %", (proj.raise * 100).toFixed(1), "Blank: your average raise, not counting promotions")}
        ${inp("bonusPct", "Bonus, % of base", (proj.bonusPct * 100).toFixed(1), "Blank: your average")}
        ${inp("ltiPct", "LTI, % of base", (proj.ltiPct * 100).toFixed(1), "Blank: your average (no specials)")}
        ${inp("inflation", "Inflation %", (proj.infl * 100).toFixed(1), `Blank: real CPI average, last 5 years${avgInflation(cpi, 5) !== null ? ` (${pctPlain(avgInflation(cpi, 5))})` : ""}`)}
        ${inp("growth", "Stock growth % a year", "0", "For unvested shares; 0 = today's price")}
        ${inp("years", "Years ahead", "5", "", "1")}
      </div>
      <div id="crSalChart"></div>
      ${legend([
        ["s1", "Base salary"],
        ["s1", "Projected salary", true],
        ["s5", "Keeps up with actual inflation (CPI)"],
        ["s5", "Keeps up with assumed inflation", true],
      ])}
      <div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr><th>Year</th><th>Base salary</th><th>Bonus</th><th>LTI award</th><th>Total direct</th><th>Salary in today's dollars</th><th>vs inflation-only salary</th></tr>
      ${pr.map((p) => `<tr><td>${fyLabel(p.fy)}</td><td>${money0(p.after)}</td><td>${money0(p.bonus)}</td><td>${money0(p.lti)}</td><td>${money0(p.direct)}</td><td>${money0(p.real)}</td><td class="${cls(p.after - p.keepUp)}">${p.after >= p.keepUp ? "+" : "−"}${money0(Math.abs(p.after - p.keepUp))}</td></tr>`).join("")}</table></div>
      ${proj.raise < proj.infl ? `<p class="fin-note amb">At ${pctPlain(proj.raise)} raises against ${pctPlain(proj.infl)} inflation, base salary loses buying power every year.</p>` : `<p class="fin-note">At ${pctPlain(proj.raise)} raises against ${pctPlain(proj.infl)} inflation, base salary gains about ${pctPlain((1 + proj.raise) / (1 + proj.infl) - 1)} in buying power a year.</p>`}
    </div>`
    : "";

  // ----- stock & vesting -----
  const st = market?.stocks?.[defSym];
  const vestPanel = `<div class="panel" id="crVest">
    <h2 class="fin-h">LTI vesting &amp; stock</h2>
    <div class="btn-row cr-stocks">
      ${stocks.length ? `<label class="viz-inline">Stock <select id="crSym">${stocks.map((s) => `<option${s === defSym ? " selected" : ""}>${esc(s)}</option>`).join("")}</select></label>` : ""}
      <form id="crAddSym" class="viz-inline"><input id="crNewSym" maxlength="10" placeholder="Your LTI stock ticker (e.g. DIS)" aria-label="Stock ticker for your LTI" autocapitalize="characters"><button class="btn btn-sm" type="submit">Track</button></form>
      ${defSym && (comp.stocks || []).includes(defSym) ? `<button class="btn btn-sm" type="button" id="crUntrack">Stop tracking ${esc(defSym)}</button>` : ""}
      <button class="btn btn-sm" type="button" id="crRefresh">Update prices &amp; CPI now</button>
    </div>
    <p class="muted fin-sub">${st ? `${esc(st.name || defSym)}: ${money2(st.price)} (close ${fmtDay(st.priceAt)})` : defSym ? `No prices for ${esc(defSym)} yet. Press “Update prices &amp; CPI now”, or wait for the morning sync.` : "Track the stock your LTI is paid in to value your grants."}${market?.at ? ` · Prices and CPI updated ${fmtDay(market.at.slice(0, 10))}${market.cpi?.m?.length ? `, CPI through ${esc(market.cpi.m.at(-1)[0])} (${pctPlain(cpiYoY(cpi, day))} over 12 months)` : ""}.` : ""}</p>
    <div id="crStock"></div>
    ${st ? legend([["s1", `${defSym} close`], ["s3", "Grant"], ["s2", "Vest"]]) : ""}
    ${
      schedules.length
        ? (() => {
            const all = schedules.filter((s) => s.grantPrice);
            const sv = all.reduce((a, s) => a + s.sold.value, 0),
              sa = all.reduce((a, s) => a + s.sold.award, 0);
            const uv = all.reduce((a, s) => a + (s.unvested.value || 0), 0),
              ua = all.reduce((a, s) => a + (s.unvested.value !== null ? s.unvested.award : 0), 0);
            const gl = (g, base) => (g === null || g === undefined ? "—" : `<span class="${cls(g)}">${g >= 0 ? "+" : "−"}${money0(Math.abs(g))}${base ? ` (${pct(g / base)})` : ""}</span>`);
            const vests = schedules
              .flatMap((s) => s.tranches.filter((t) => t.past).map((t) => ({ ...t, label: s.label, sym: s.sym })))
              .sort((a, b) => b.day.localeCompare(a.day));
            return `<div class="fin-tiles cr-tiles">
              ${tile(money0(sv), `Received from vested LTI (sold at vest) vs ${money0(sa)} awarded: ${gl(sv - sa, sa)}`, sa ? cls(sv - sa) : "")}
              ${tile(money0(uv), `Unvested, at today's price, vs ${money0(ua)} awarded: ${gl(uv - ua, ua)}`, ua ? cls(uv - ua) : "")}
            </div>
            <h3>Grants</h3>
            <p class="muted fin-sub">Each vest counts as sold that day at the closing price, so its gain or loss is locked in and later moves don't count. What's still unvested is marked at today's price.</p>
            <div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr><th>Grant</th><th>Award value</th><th>Grant price</th><th>Vested</th><th>Received at vest</th><th>Gain / loss (vested)</th><th>Unvested now</th><th>Gain / loss (unvested)</th><th>Total vs award</th></tr>
            ${schedules
              .map((s) => {
                const ok = !!s.grantPrice;
                return `<tr><td>${esc(s.label)}<small class="tx-sub muted">${esc(s.sym || "no ticker")} · granted ${fmtDay(s.day)} · ${s.years}y, ${s.per}×/yr${s.shares !== null ? ` · ${s.shares.toFixed(1)} sh` : ""}</small></td><td>${money0(s.value)}</td><td>${ok ? money2(s.grantPrice) : `<span class="amb">${s.sym ? "no price yet" : "add a ticker"}</span>`}</td><td>${s.sold.count}/${s.tranches.length}</td><td>${ok && s.sold.count ? money0(s.sold.value) : "—"}</td><td>${ok && s.sold.count ? gl(s.sold.gain, s.sold.award) : "—"}</td><td>${ok && s.unvested.count && s.unvested.value !== null ? money0(s.unvested.value) : "—"}</td><td>${ok && s.unvested.count ? gl(s.unvested.gain, s.unvested.award) : "—"}</td><td>${s.total !== null && ok ? gl(s.total - s.value, s.value) : "—"}</td></tr>`;
              })
              .join("")}</table></div>
            ${
              vests.length
                ? `<details class="cr-vests"><summary>Every vest so far (${vests.length})</summary><div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr><th>Vest day</th><th>Grant</th><th>Shares</th><th>Close that day</th><th>Received</th><th>Award slice</th><th>Gain / loss</th></tr>${vests
                    .map((t) => `<tr><td>${fmtDay(t.day)}</td><td>${esc(t.label)}</td><td>${t.shares !== null ? t.shares.toFixed(2) : "—"}</td><td>${t.price ? money2(t.price) : "—"}</td><td>${t.est ? "—" : money0(t.value)}</td><td>${money0(t.award)}</td><td>${t.est ? "—" : gl(t.gain, t.award)}</td></tr>`)
                    .join("")}</table></div></details>`
                : ""
            }`;
          })()
        : ""
    }
    ${
      byYear.length
        ? `<h3>LTI that vests each year</h3><p class="muted fin-sub">This is when stock pay actually lands. Past vests use the close on the vest day; future ones use ${growth ? `today's price growing ${pctPlain(growth)} a year` : "today's price"}. Projected grants come from the projection above.</p><div id="crVestBars"></div>${legend([
            ["s1", "Vested"],
            ["s3", "Still to vest (granted)"],
            ["s4", "From projected grants"],
          ])}
          <div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr><th>Year</th><th>Vested</th><th>Still to vest</th><th>Projected grants</th><th>Total</th><th>vs year before</th></tr>${byYear
            .map((b, i) => {
              const t = b.past + b.future + b.projected;
              const p = i ? byYear[i - 1].past + byYear[i - 1].future + byYear[i - 1].projected : null;
              return `<tr><td>${b.year}</td><td>${b.past ? money0(b.past) : "—"}</td><td>${b.future ? money0(b.future) : "—"}</td><td>${b.projected ? money0(b.projected) : "—"}</td><td>${money0(t)}</td><td class="${p ? cls(t / p - 1) : ""}">${p ? pct(t / p - 1) : "—"}</td></tr>`;
            })
            .join("")}</table></div>`
        : ""
    }
    ${(() => {
      const next = schedules
        .flatMap((s) => s.tranches.filter((t) => !t.past).map((t) => ({ ...t, label: s.label, sym: s.sym })))
        .sort((a, b) => a.day.localeCompare(b.day))
        .slice(0, 6);
      return next.length
        ? `<h3>Next vests</h3><ul class="fin-list">${next.map((t) => `<li>${fmtDay(t.day)}: ${t.shares !== null ? `${t.shares.toFixed(1)} ${esc(t.sym)} shares ≈ ` : ""}${money0(t.value)} <span class="muted">(${esc(t.label)})</span></li>`).join("")}</ul>`
        : "";
    })()}
  </div>`;

  // ----- reviews list + upload -----
  const reviews = `<div class="panel" id="crReviews">
    <h2 class="fin-h">Compensation statements</h2>
    <p class="muted fin-sub">Upload a statement (PDF, scan or phone photo) to fill in a review, then check the numbers and save. It's read here in your browser and the file isn't uploaded anywhere; only the amounts, percents, dates, job title and level are saved, never your name or employee ID.</p>
    <div class="btn-row">
      <label class="btn btn-primary tf-pick">Upload statement<input id="crFile" type="file" accept="application/pdf,.pdf,image/*" multiple></label>
      <button class="btn" type="button" id="crManual">Enter a year by hand</button>
    </div>
    <p class="muted" role="status" id="crMsg">${esc(state.msg)}</p>
    ${state.pending.map((p, i) => reviewForm(p, i, stocks)).join("")}
    ${
      rows.length
        ? `<div class="fin-scroll"><table class="viz-tbl cr-tbl"><tr><th>Year</th><th>Salary</th><th>Bonus</th><th>LTI</th><th>Special</th><th>Vesting</th><th></th></tr>${[...rows]
            .reverse()
            .map(
              (x) =>
                `<tr><td>${fyLabel(x.fy)}<small class="tx-sub muted">${esc(x.r.title || "")}${x.r.level ? ` · ${esc(x.r.level)}` : ""}</small></td><td>${money0(x.before)} → ${money0(x.after)}</td><td>${money0(x.bonus)}</td><td>${money0(x.lti)}</td><td>${x.special ? money0(x.special) : "—"}</td><td>${esc(x.r.sym || defSym || "—")} · ${x.r.vestYears || defaults.vestYears}y</td><td class="cr-acts"><button class="btn btn-sm" type="button" data-edit="${esc(x.r.id)}">Edit</button> <button class="btn btn-sm" type="button" data-del="${esc(x.r.id)}">Remove</button></td></tr>`,
            )
            .join("")}</table></div>`
        : ""
    }
  </div>`;

  const notes = `<div class="panel fin-note"><h2 class="fin-h">How this is figured</h2><ul>
    <li>Inflation is the CPI-U (all urban consumers, not seasonally adjusted) from the St. Louis Fed's free FRED data, updated each morning. A raise is compared with prices since your last raise took effect (12 months for your first review).</li>
    <li>Real change = (1 + change) ÷ (1 + inflation) − 1. Within ±0.5% counts as keeping pace.</li>
    <li>RSU shares = award value ÷ the stock's close on the grant date (or the grant price you enter). Each vest is an equal slice.</li>
    <li>Stock prices are daily closes from Yahoo Finance's free chart data, fetched by the morning job. Nothing here is advice.</li>
  </ul></div>`;

  root.innerHTML = summary + reviews + yoy + vestPanel + projection + notes;

  // ----- charts -----
  if (rows.length) {
    const cats = rows.map((x) => ({ label: fyLabel(x.fy) }));
    stackedBars(
      root.querySelector("#crBars"),
      cats,
      [
        { name: "Base salary", cls: "s1", vals: rows.map((x) => x.after) },
        { name: "Bonus", cls: "s2", vals: rows.map((x) => x.bonus) },
        { name: "LTI award", cls: "s3", vals: rows.map((x) => x.lti) },
        { name: "Special award", cls: "s4", vals: rows.map((x) => x.special) },
      ],
      rows.length > 1 ? [{ name: "Salary that just keeps up with inflation", cls: "s5", vals: rows.map((x) => x.keepUp), dash: true }] : [],
      tip,
    );
  }
  if (last) {
    // Salaries sit on their effective days; the CPI line is monthly real prices, then the assumed rate.
    const at = (x) => ms(x.day);
    const nextDay = (k) => ms(`${+last.day.slice(0, 4) + k}${last.day.slice(4)}`);
    const cpiLine = keepUpSeries(cpi, rows[0]).map(([d, v]) => [ms(d), v, `${d.slice(0, 7)} CPI`]);
    const lastCpi = cpiLine.at(-1);
    const series = [
      { name: "Base salary", cls: "s1", pts: rows.map((x) => [at(x), x.after, fyLabel(x.fy)]), dots: true, step: true, until: Math.min(ms(day), nextDay(1)) },
      { name: "Projected salary", cls: "s1", dash: true, dots: true, step: true, pts: [[Math.min(ms(day), nextDay(1)), last.after, "Today"], ...pr.map((p, i) => [nextDay(i + 1), p.after, fyLabel(p.fy)])] },
    ];
    if (cpiLine.length > 1) {
      series.push({ name: "Keeps up with actual inflation", cls: "s5", pts: cpiLine, hover: money0 });
      // Assumed inflation from the latest CPI month onward.
      const yrsTo = (t) => (t - lastCpi[0]) / (365.25 * 864e5);
      series.push({ name: "Keeps up with assumed inflation", cls: "s5", dash: true, dots: true, pts: [[lastCpi[0], lastCpi[1], "Latest CPI"], ...pr.map((p, i) => nextDay(i + 1)).filter((t) => t > lastCpi[0]).map((t, i) => [t, lastCpi[1] * (1 + proj.infl) ** yrsTo(t), fyLabel(last.fy + i + 1)])] });
    }
    timeLines(root.querySelector("#crSalChart"), series, tip);
  }
  if (st?.d?.length) {
    const first = schedules.length ? schedules.map((s) => s.day).sort()[0] : null;
    const from = first && first < day ? `${+first.slice(0, 4) - 1}${first.slice(4)}` : `${+day.slice(0, 4) - 5}${day.slice(4)}`;
    const pts = st.d.filter((p) => p[0] >= from).map((p) => [ms(p[0]), p[1]]);
    const marks = [];
    for (const s of schedules.filter((s) => s.sym === defSym)) {
      marks.push({ t: ms(s.day), cls: "s3", label: `${s.label} granted ${fmtDay(s.day)}`, value: s.grantPrice ? money2(s.grantPrice) : "" });
      for (const t of s.tranches.filter((t) => t.past && t.day >= from)) marks.push({ t: ms(t.day), cls: "s2", label: `${s.label} vest ${fmtDay(t.day)}`, value: money0(t.value) });
    }
    timeLines(root.querySelector("#crStock"), [{ name: `${defSym} close`, cls: "s1", pts, hover: money2 }], tip, { fmt: (v) => `$${Math.round(v)}`, marks });
  }
  if (byYear.length) {
    stackedBars(
      root.querySelector("#crVestBars"),
      byYear.map((b) => ({ label: String(b.year) })),
      [
        { name: "Vested", cls: "s1", vals: byYear.map((b) => b.past) },
        { name: "Still to vest", cls: "s3", vals: byYear.map((b) => b.future) },
        { name: "From projected grants", cls: "s4", vals: byYear.map((b) => b.projected) },
      ],
      [],
      tip,
    );
  }

  // ----- events -----
  const fileIn = root.querySelector("#crFile");
  fileIn.onchange = async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    const notes = [];
    setMsg(`Reading ${files.length} file${files.length === 1 ? "" : "s"}…`);
    for (const file of files) {
      try {
        const { items, ocr } = await readFile(file, (t) => setMsg(`${file.name}: ${t}`));
        const { fields, found } = parseStatement(items);
        if (!found.some((k) => ["salaryBefore", "salaryAfter", "bonus", "lti"].includes(k))) {
          notes.push(`${file.name}: no salary, bonus or LTI amounts found${ocr ? " (read with OCR)" : ""}. Fill it in by hand below.`);
        }
        if (!fields.sym && defSym) fields.sym = defSym;
        if (fields.grantMonth && !fields.grantDate && fields.date) fields.grantDate = `${fields.date.slice(0, 4)}-${String(fields.grantMonth).padStart(2, "0")}-15`;
        if (!fields.vestPer) fields.vestPer = defaults.vestPer;
        const clean = Object.fromEntries(FIELDS.filter(([k]) => k !== "sec" && fields[k] !== undefined).map(([k]) => [k, fields[k]]));
        const dup = comp.reviews.find((r) => r.fy === clean.fy);
        state.pending.push({ fields: clean, found, file: `${file.name}${ocr ? " · read with OCR, check each amount" : ""}${dup ? ` · you already have ${fyLabel(dup.fy)}; saving replaces it` : ""}`, id: dup?.id || null });
      } catch (err) {
        notes.push(`${file.name}: couldn't be read (${err?.message || err}).`);
      }
    }
    state.msg = notes.join(" ") || "Check the numbers against the statement, then save.";
    redraw();
  };
  root.querySelector("#crManual").onclick = () => {
    const fy = last ? last.fy + 1 : new Date().getFullYear();
    state.pending.push({ fields: { fy, salaryBefore: last ? r2(last.after) : undefined, sym: defSym || undefined, vestYears: defaults.vestYears, vestPer: defaults.vestPer }, found: [], file: "Entered by hand", id: null });
    state.msg = "";
    redraw();
  };
  root.querySelectorAll("form.cr-form").forEach((form) => {
    const i = +form.dataset.pending;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const f = collect(form);
      if (!f.fy) return setMsg("Enter the fiscal year.");
      if (!f.salaryBefore && !f.salaryAfter) return setMsg("Enter the salary before or the new salary.");
      const p = state.pending[i];
      const id = p.id || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const rec = { ...f, id };
      const list = comp.reviews.filter((r) => r.id !== id && r.fy !== rec.fy);
      const next = { ...comp, reviews: [...list, rec].sort((a, b) => a.fy - b.fy) };
      if (rec.sym && !(next.stocks || []).includes(rec.sym)) next.stocks = [...(next.stocks || []), rec.sym];
      form.querySelector("button[type=submit]").disabled = true;
      try {
        await save(next);
        state.pending.splice(i, 1);
        const needPrices = rec.sym && !market?.stocks?.[rec.sym];
        state.msg = needPrices ? `Saved. Loading ${rec.sym} prices…` : "Saved.";
        redraw();
        if (needPrices) runRefresh(root, redraw);
      } catch (err) {
        setMsg(err?.message || String(err));
        form.querySelector("button[type=submit]").disabled = false;
      }
    };
  });
  root.querySelectorAll("[data-discard]").forEach((b) => (b.onclick = () => (state.pending.splice(+b.dataset.discard, 1), (state.msg = ""), redraw())));
  root.querySelectorAll("[data-edit]").forEach(
    (b) =>
      (b.onclick = () => {
        const r = comp.reviews.find((x) => x.id === b.dataset.edit);
        if (!r || state.pending.some((p) => p.id === r.id)) return;
        const { id, ...fields } = r;
        state.pending.push({ fields, found: [], file: `Editing ${fyLabel(r.fy)}`, id });
        redraw();
        root.querySelector(`form[data-pending="${state.pending.length - 1}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
      }),
  );
  root.querySelectorAll("[data-del]").forEach(
    (b) =>
      (b.onclick = async () => {
        const r = comp.reviews.find((x) => x.id === b.dataset.del);
        if (!r || !confirmRemove(b)) return;
        await save({ ...comp, reviews: comp.reviews.filter((x) => x.id !== r.id) });
        state.msg = `Removed ${fyLabel(r.fy)}.`;
        redraw();
      }),
  );
  root.querySelectorAll("[data-s]").forEach(
    (inp) =>
      (inp.onchange = async () => {
        const v = inp.value.trim();
        const settings = { ...comp.settings };
        if (v === "" || !Number.isFinite(+v)) delete settings[inp.dataset.s];
        else settings[inp.dataset.s] = inp.dataset.s === "years" ? Math.min(15, Math.max(1, Math.round(+v))) : +v;
        await save({ ...comp, settings });
        redraw();
      }),
  );
  const symSel = root.querySelector("#crSym");
  if (symSel)
    symSel.onchange = async () => {
      await save({ ...comp, settings: { ...comp.settings, sym: symSel.value } });
      redraw();
    };
  root.querySelector("#crAddSym").onsubmit = async (e) => {
    e.preventDefault();
    const s = root.querySelector("#crNewSym").value.trim().toUpperCase();
    if (!SYM.test(s)) return setMsgIn(root, "#crVest", "Enter a ticker like DIS or BRK-B.");
    const next = { ...comp, stocks: [...new Set([...(comp.stocks || []), s])], settings: { ...comp.settings, sym: s } };
    await save(next);
    redraw();
    runRefresh(root, redraw);
  };
  const untrack = root.querySelector("#crUntrack");
  if (untrack)
    untrack.onclick = async () => {
      const stocksLeft = (comp.stocks || []).filter((s) => s !== defSym);
      const settings = { ...comp.settings };
      if (settings.sym === defSym) delete settings.sym;
      await save({ ...comp, stocks: stocksLeft, settings });
      redraw();
    };
  root.querySelector("#crRefresh").onclick = () => runRefresh(root, redraw);
}

// "Remove" asks once by turning into "Sure?" (no browser dialogs on this page).
function confirmRemove(b) {
  if (b.dataset.armed) return true;
  b.dataset.armed = "1";
  b.textContent = "Sure? Remove";
  setTimeout(() => {
    delete b.dataset.armed;
    b.textContent = "Remove";
  }, 4000);
  return false;
}

function setMsgIn(root, panel, text) {
  let el = root.querySelector(`${panel} .cr-panel-msg`);
  if (!el) {
    el = document.createElement("p");
    el.className = "muted cr-panel-msg";
    el.setAttribute("role", "status");
    root.querySelector(`${panel} .btn-row`)?.after(el);
  }
  el.textContent = text;
}

async function runRefresh(root, redraw) {
  const btn = root.querySelector("#crRefresh");
  if (btn) btn.disabled = true;
  try {
    await refreshMarket((t) => setMsgIn(root, "#crVest", t));
    redraw();
  } catch (err) {
    setMsgIn(root, "#crVest", err?.message || String(err));
    if (btn) btn.disabled = false;
  }
}

// Exported for tests.
export { salaryBeforeOf, priceOn };
