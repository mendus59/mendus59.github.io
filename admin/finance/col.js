// Cost of living tab: what class Pat's household is in where it lives (against the local median and, adjusted for
// prices, the national median), how its spending compares with typical households there, and how the same job and
// lifestyle would do in every other metro. Uses what the dashboard already has: the home address (Settings → the house),
// pay from the Compensation tab, contract and other income and household spending from the bank sync, the last tax
// return, and the level and occupation from Professional Development. Asks only for what it can't know (partner's
// income, household size). Public statistics: col-data.json (scripts/finance/col-data.mjs). Choices are saved to the
// owner's Firestore doc private/fin_col. This public file holds no numbers.

import * as owner from "../owner.js";
import { readJsonDoc } from "./sync.js";
import { analyze, project, grantsOf, vestSchedule } from "./comp-calc.js";
import { withDefaults as careerDefaults, currentPay } from "../career/career-calc.js";
import { LEVELS } from "../career/extract.js";
import { formsFor } from "./taxes.js";
import { marketRates } from "./refi-calc.js";
import { CATS, prettyCode, mySpending, place, zipToPlace, zipOf, classes, oesFor, wagePct, wageAt, LEVEL_PCT, typical, sizeGroup, incomeGroup, evaluatePlace, rankPlaces, SORTS, TIERS, stateAbbr, taxes } from "./col-calc.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money0 = (n) => (n == null || !Number.isFinite(n) ? "—" : (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US"));
const short = (v) => (v == null || !Number.isFinite(v) ? "—" : Math.abs(v) >= 1e6 ? `${v < 0 ? "−" : ""}$${(Math.abs(v) / 1e6).toFixed(2)}M` : Math.abs(v) >= 1000 ? `${v < 0 ? "−" : ""}$${(Math.abs(v) / 1000).toFixed(Math.abs(v) >= 100000 ? 0 : 1)}k` : `${v < 0 ? "−" : ""}$${Math.round(Math.abs(v))}`);
const pct0 = (v) => (v == null || !Number.isFinite(v) ? "—" : `${Math.round(v)}%`);
const ord = (n) => {
  const v = Math.round(n),
    s = ["th", "st", "nd", "rd"],
    m = v % 100;
  return v + (s[(m - 20) % 10] || s[m] || s[0]);
};
const x2 = (r) => `${r.toFixed(2)}×`;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const tile = (v, label, c = "") => `<div class="fin-tile"><b class="${c}">${v}</b><span>${label}</span></div>`;
const today = () => new Date().toLocaleDateString("en-CA");
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monLabel = (k) => `${MON[+k.slice(5, 7) - 1]} ${k.slice(0, 4)}`;

const state = { open: null, loaded: false, data: null, zips: null, doc: {}, comp: null, finMarket: null, profile: null, err: "" };
const DEFAULTS = { size: 2, months: 12, occ: "151252", payMode: "local", partnerMode: "scale", standing: "actual", sort: "ratio", minPop: 250000, region: "", show: 25, perCsa: false, metroOnly: true };

async function load() {
  const [data, zips, doc, comp, finMarket, profile, rates] = await Promise.all([
    fetch("admin/finance/col-data.json").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Couldn't load the cost-of-living data (HTTP ${r.status}).`)))),
    fetch("admin/finance/col-zip.json").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    readJsonDoc("fin_col").catch(() => null),
    readJsonDoc("fin_comp").catch(() => null),
    readJsonDoc("fin_market").catch(() => null),
    readJsonDoc("career_profile").catch(() => null),
    readJsonDoc("fin_rates").catch(() => null),
  ]);
  Object.assign(state, { data, zips, doc: doc || {}, comp, finMarket, profile: careerDefaults(profile), rates, loaded: true });
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => owner.writeDoc("private", "fin_col", { json: JSON.stringify(state.doc) }).catch((e) => console.warn("fin_col save failed", e)), 600);
}

// ---------- what the dashboard already knows ----------

function compNow() {
  const comp = state.comp;
  if (!comp?.reviews?.length) return {};
  const S = { ...comp.settings };
  const rows = analyze(comp.reviews, state.finMarket?.cpi || null);
  const lastR = rows.at(-1);
  const stocks = [...new Set([...(comp.stocks || []), ...comp.reviews.map((r) => r.sym).filter(Boolean)])];
  const defaults = { sym: S.sym || stocks[0] || "", vestYears: S.vestYears || lastR?.r.vestYears || 3, vestPer: S.vestPer || lastR?.r.vestPer || 1 };
  const opt = (v) => (v !== undefined && v !== "" ? +v / 100 : undefined);
  const proj = project(rows, { years: 1, raise: opt(S.raise), bonusPct: opt(S.bonusPct), ltiPct: opt(S.ltiPct), inflation: 0.03 });
  const schedules = rows.flatMap((x) => grantsOf(x, defaults)).map((g) => vestSchedule(g, state.finMarket?.stocks?.[g.sym], today(), 0));
  return { rows, proj, schedules };
}

function gather(ctx) {
  const D = { ...DEFAULTS, ...state.doc };
  const cfg = ctx.cfg || {};
  const snap = ctx.snap;
  const from = {};
  // Where you live: the house's address in Settings → its ZIP → metro.
  const house = (cfg.manual || []).find((m) => m.kind === "property" && m.address);
  const zip = zipOf(house?.address);
  const autoCode = zip && state.zips ? zipToPlace(state.zips, zip) : null;
  const code = D.place || autoCode;
  from.place = D.place ? "you picked it" : autoCode ? `the ZIP code of "${house.name || "your house"}" in Settings` : null;
  const own = D.own ?? !!(cfg.manual || []).some((m) => m.kind === "property");

  // Pay: the Compensation tab (base, bonus, stock), else what you type here.
  const cur = currentPay(compNow(), state.profile);
  const inc = { base: 0, bonus: 0, lti: 0, contract: 0, other: 0, partner: 0 };
  if (D.base) Object.assign(inc, { base: +D.base, bonus: +D.bonus || 0, lti: +D.lti || 0 }), (from.pay = "what you typed here");
  else if (cur) Object.assign(inc, { base: cur.base, bonus: cur.bonus, lti: cur.lti }), (from.pay = cur.source === "comp" ? "the Compensation tab (latest review: base, target bonus and yearly stock award)" : "the manual pay on the Professional Development profile");
  // Contract and other income: the last 12 complete months the bank sync saw.
  const curKey = new Date().toISOString().slice(0, 7);
  const rows = (snap?.personal || []).filter((r) => r.key && r.key < curKey).slice(-12);
  if (rows.length) {
    inc.contract = (sum(rows.map((r) => r.contract || 0)) / rows.length) * 12;
    inc.other = (sum(rows.map((r) => r.other || 0)) / rows.length) * 12;
    from.contract = `${rows.length} month${rows.length === 1 ? "" : "s"} of deposits (${monLabel(rows[0].key)}–${monLabel(rows.at(-1).key)}), as a yearly rate`;
  }
  if (D.contract !== undefined && D.contract !== "") (inc.contract = +D.contract), (from.contract = "what you typed here");
  // Partner's income: typed here; otherwise a hint from the last return (its wages less your employer's W-2s).
  const forms = ctx.live?.taxForms || [];
  const years = [...new Set(forms.filter((f) => f.type === "1040").map((f) => +f.year))].sort();
  let hint = null;
  if (years.length) {
    const y = years.at(-1);
    const fs = formsFor(forms, y);
    const r1040 = fs.find((f) => f.type === "1040");
    const emp = String(cfg.names?.employer || "").toLowerCase().split(/\s+/)[0];
    const w2 = fs.filter((f) => f.type === "W-2");
    const mine = w2.filter((f) => emp && String(f.payer || "").toLowerCase().includes(emp));
    const wages = +r1040?.boxes?.wages || 0;
    const mineW = sum(mine.map((f) => +f.boxes?.wages || 0));
    if (wages && mineW && wages - mineW > 1000) hint = { year: y, amount: wages - mineW, total: +r1040.boxes.totalIncome || null };
    else if (r1040?.boxes?.totalIncome) hint = { year: y, amount: null, total: +r1040.boxes.totalIncome };
  }
  const partnerName = cfg.names?.partnerShort || cfg.names?.partner || "Partner";
  if (D.partner !== undefined && D.partner !== "") (inc.partner = +D.partner), (from.partner = "what you typed here");
  else if (hint?.amount) (inc.partner = hint.amount), (from.partner = `your ${hint.year} return: its wages less your employer's W-2s`);
  const spend = mySpending(snap?.household, +D.months || 12, D.map || {});
  return { D, code, zip, own, inc, from, spend, hint, partnerName, status: cfg.taxProfile?.status || "mfj", cur, level: state.profile.level, years: state.profile.years };
}

// ---------- pieces ----------

const bar = (frac, label, value, cls = "s1") => `<svg viewBox="0 0 100 10" preserveAspectRatio="none" class="viz-hbar"><rect class="track" width="100" height="10" rx="1.5"/><rect class="${cls}" width="${Math.max(0.5, Math.min(100, frac * 100)).toFixed(1)}" height="10" rx="1.5" data-v="${esc(value)}" data-l="${esc(label)}" tabindex="0"/></svg>`;

// A scale with Pew's bands and a marker for where you are (ratio to the 3-person median, 0–3.5).
function classScale(ratio, label) {
  const W = 100,
    max = 3.5,
    xr = (r) => (Math.min(r, max) / max) * W;
  const bands = TIERS.map((t, i) => {
    const lo = i ? TIERS[i - 1].max : 0,
      hi = Math.min(t.max, max);
    return `<rect class="col-b${i}" x="${xr(lo).toFixed(2)}" y="2" width="${(xr(hi) - xr(lo)).toFixed(2)}" height="8"/>`;
  }).join("");
  const m = xr(ratio);
  return `<svg viewBox="0 0 100 14" preserveAspectRatio="none" class="col-scale" role="img" aria-label="${esc(label)}">${bands}<rect class="col-mark" x="${(m - 0.6).toFixed(2)}" y="0" width="1.2" height="14"/></svg>
    <div class="col-scale-k">${TIERS.map((t) => `<span>${esc(t.short)}</span>`).join("")}</div>`;
}

function classPanel(g, home, cl) {
  const { local, national } = cl;
  const sizeTxt = `${g.D.size}-person household`;
  const L = local
    ? `<div class="col-class">
        <h3 class="fin-h">Locally: <span class="col-tier">${esc(local.tier.name)}</span></h3>
        ${classScale(local.ratio, "Where you sit against the local median")}
        <p class="muted fin-sub">${money0(cl.income)} is ${x2(local.ratio)} the ${esc(home.short)} median household income (${money0(local.median)}), after sizing both to a 3-person household. You earn more than about <b>${pct0(local.pct)}</b> of households there. Middle class here for a ${sizeTxt}: ${money0(local.band[0])} to ${money0(local.band[1])}.</p>
      </div>`
    : `<p class="muted">No census income data for this place.</p>`;
  const N = `<div class="col-class">
      <h3 class="fin-h">Nationally: <span class="col-tier">${esc(national.tier.name)}</span></h3>
      ${classScale(national.ratio, "Where you sit against the national median")}
      <p class="muted fin-sub">Prices in ${esc(home.short)} run ${pct0(national.price * 100)} of the U.S. average, so your income buys what ${money0(national.real)} buys in a typical U.S. place: ${x2(national.ratio)} the national median (${money0(national.median)}), sized to 3 people. That's more than about <b>${pct0(national.pct)}</b> of U.S. households. Middle class nationally for a ${sizeTxt} living here: ${money0(national.band[0])} to ${money0(national.band[1])}.</p>
    </div>`;
  return `<div class="panel"><h2 class="fin-h">Your class</h2>
    <p class="muted fin-sub">Pew Research's method: middle class is two-thirds to twice the median household income, with every household sized to three people. Here it's split finer (${TIERS.map((t, i) => `${esc(t.short)} ${i ? `${TIERS[i - 1].max.toFixed(2).replace(/\.?0+$/, "")}${Number.isFinite(t.max) ? "–" : "×+"}` : "under "}${Number.isFinite(t.max) ? `${t.max.toFixed(2).replace(/\.?0+$/, "")}×` : ""}`).join(", ")}). Household income counted: ${money0(cl.income)} a year before taxes.</p>
    <div class="fin-two">${L}${N}</div></div>`;
}

function payPanel(g, home, homeEval) {
  const data = state.data;
  const occ = g.D.occ;
  const o = oesFor(home, occ);
  const us = data.us.oes?.[occ];
  const cash = (g.inc.base || 0) + (g.inc.bonus || 0);
  if (!cash) return `<div class="panel"><h2 class="fin-h">Your pay vs your field</h2><p class="muted">Add your pay on the Compensation tab (or type it in "What this uses" below) to compare it with your field.</p></div>`;
  const pl = wagePct(o, cash),
    pn = wagePct(us, cash);
  const [lo, hi] = LEVEL_PCT[g.level] || LEVEL_PCT[2];
  const lvl = LEVELS[g.level] || "Senior";
  const verdict = pl == null ? "" : pl > hi ? `above the usual range for a ${lvl.toLowerCase()} engineer` : pl < lo ? `below the usual range for a ${lvl.toLowerCase()} engineer` : `inside the usual range for a ${lvl.toLowerCase()} engineer`;
  const names = ["10th", "25th", "Median", "75th", "90th"];
  const row = (label, arr, mark) => {
    if (!arr) return `<tr><td>${label}</td><td colspan="6" class="muted">No data</td></tr>`;
    const v = arr.slice(2);
    const top = Math.max(...v.filter(Boolean), cash) * 1.05;
    return `<tr><td>${label}</td>${v.map((x) => `<td>${x ? short(x) : "top-coded"}</td>`).join("")}<td class="viz-barcell">${bar(cash / top, label, `You: ${money0(cash)} (${mark == null ? "—" : ord(mark)} percentile)`, "s2")}</td></tr>`;
  };
  const allLocal = home.oes?.["000000"] || home.stateOes?.["000000"];
  const occName = data.occs[occ];
  return `<div class="panel"><h2 class="fin-h">Your pay vs your field</h2>
    <div class="viz-filters"><label>Your occupation (BLS)<select id="colOcc">${Object.entries(data.occs).filter(([k]) => k !== "000000").map(([k, n]) => `<option value="${k}"${k === occ ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label></div>
    <div class="fin-tiles">
      ${tile(money0(cash), "Your salary + bonus (what BLS wages count)")}
      ${tile(pl == null ? "—" : ord(pl), `percentile among ${esc(occName.toLowerCase())} in ${esc(home.short)}`)}
      ${tile(pn == null ? "—" : ord(pn), "percentile nationally")}
      ${tile(money0(cash + (g.inc.lti || 0)), "With your yearly stock award")}
      ${allLocal?.[6] ? tile(x2(cash / allLocal[4]), `your pay ÷ the median for all jobs in ${esc(home.short)} (${short(allLocal[4])})`) : ""}
    </div>
    <p class="muted fin-sub">From your résumé and profile: ${esc(lvl)} level${g.years ? `, ${g.years} years` : ""}. That level usually lands between the ${ord(lo)} and ${ord(hi)} percentile of the occupation; you're ${verdict}. BLS wages count salary and bonuses but not stock.</p>
    <div class="fin-scroll"><table class="viz-tbl"><tr><th>${esc(occName)}</th>${names.map((n) => `<th>${n}</th>`).join("")}<th>You</th></tr>
      ${row(esc(home.short) + (home.oes?.[occ] ? "" : " (state)"), o, pl)}
      ${row("United States", us, pn)}
    </table></div>
    <p class="fin-note">${esc(data.sources.oes)}. ${home.oes?.[occ] ? `${(home.oes[occ][0] || 0).toLocaleString("en-US")} people work in this occupation in the ${esc(home.short)} metro.` : "The metro has no estimate for this occupation, so the state's is shown."}</p></div>`;
}

// What buying the median home there would cost a month today: 20% down, a 30-year loan at today's rate, plus the
// census owners' taxes and insurance (owner costs without a mortgage, less typical utilities).
function buyNow(p) {
  const data = state.data;
  const rate = marketRates(state.rates || {}).c30 || null;
  const value = p?.acs?.home;
  if (!value || !rate) return null;
  const r = rate.rate / 100 / 12,
    n = 360,
    loan = value * 0.8;
  const pi = (loan * r) / (1 - (1 + r) ** -n);
  const util = (data.ce.all.UTILS / 12) * ((p.rpp?.[3] || 100) / 100);
  const ti = Math.max(0, (p.acs.ownFree || 0) - util);
  return { value, rate, pi, ti, total: pi + ti };
}
function buyToday(home, g) {
  const b = buyNow(home);
  const housing = g.spend.monthly.housing || 0;
  const median = home.acs?.ownMtg;
  return `<p class="fin-note"><b>Housing, read with care:</b> "Typical here" is the census median that ${esc(home.short)} owners with a mortgage pay (${money0(median)} with utilities); most of those loans were taken out years ago at lower prices and rates.${b ? ` Buying the median ${short(b.value)} home there today with 20% down at ${b.rate.rate.toFixed(2)}% (30-year) would cost about <b>${money0(b.total)}</b> a month (${money0(b.pi)} principal and interest, ${money0(b.ti)} taxes and insurance), against your ${money0(housing)}.` : ""}</p>`;
}

function spendPanel(g, home, cl) {
  const data = state.data;
  const my = g.spend.monthly;
  const t = typical(data, home, "all", g.own);
  const ti = typical(data, home, incomeGroup(cl.income), g.own);
  const ts = typical(data, home, sizeGroup(g.D.size), g.own);
  const tu = typical(data, { rpp: data.us.rpp, acs: data.us.acs }, "all", g.own);
  const rows = CATS.filter((c) => (my[c.key] || 0) > 0.5 || t[c.key]);
  const top = Math.max(1, ...rows.flatMap((c) => [my[c.key] || 0, t[c.key] || 0, ti[c.key] || 0]));
  const diff = (a, b) => (b ? `<td class="${a > b * 1.1 ? "neg" : a < b * 0.9 ? "pos" : ""}">${a >= b ? "+" : "−"}${Math.round(Math.abs((a / b - 1) * 100))}%</td>` : "<td class='muted'>—</td>");
  const comparable = rows.filter((c) => t[c.key] != null && !c.skip);
  const tot = (o) => sum(comparable.map((c) => o[c.key] || 0));
  const myTot = tot(my) - sum(comparable.map((c) => g.spend.loans?.[c.key] || 0));
  const months = g.spend.months;
  const incLabel = { i0: "under $15k", i15: "$15k–$30k", i30: "$30k–$40k", i40: "$40k–$50k", i50: "$50k–$70k", i70: "$70k–$100k", i100: "$100k–$150k", i150: "$150k–$200k", i200: "$200k+" }[incomeGroup(cl.income)];
  return `<div class="panel"><h2 class="fin-h">Your spending vs typical households in ${esc(home.short)}</h2>
    <p class="muted fin-sub">Yours: monthly average of household spending (personal and joint accounts) over ${months.length} month${months.length === 1 ? "" : "s"}${months.length ? ` (${monLabel(months[0])}–${monLabel(months.at(-1))})` : ""}. Typical: national averages from the BLS Consumer Expenditure Survey for each kind of household, priced for ${esc(home.short)} with BEA price levels; housing is the census median ${g.own ? "owner cost with a mortgage" : "rent"} there less typical utilities.</p>
    <div class="viz-filters"><label>Months to average<select id="colMonths">${[3, 6, 12, 24].map((n) => `<option value="${n}"${+g.D.months === n ? " selected" : ""}>Last ${n}</option>`).join("")}</select></label></div>
    <div class="fin-scroll"><table class="viz-tbl col-spend">
      <tr><th>Category</th><th>You</th><th></th><th>Typical here</th><th>vs typical</th><th>Earning ${esc(incLabel)} here</th><th>vs them</th><th>${g.D.size}-person here</th><th>U.S. typical</th></tr>
      ${rows
        .map((c) => {
          const loan = g.spend.loans?.[c.key] || 0;
          const m = (my[c.key] || 0) - loan; // compared part (loan payments aren't in the national averages)
          const open = state.open === c.key;
          const codes = Object.entries(g.spend.codes[c.key] || {}).filter(([, v]) => Math.abs(v) >= 0.5).sort((a, b) => b[1] - a[1]);
          const name = codes.length ? `<button type="button" class="linkish col-open" data-cat="${c.key}" aria-expanded="${open}">${esc(c.name)}</button>` : esc(c.name);
          const detail = open
            ? `<tr class="col-drill"><td colspan="9">${c.note ? `<p class="muted fin-sub">${esc(c.note)}</p>` : ""}<table class="viz-tbl"><tr><th>Bank category</th><th>Per month</th><th>Biggest payees (whole period)</th><th>Count it as</th></tr>${codes
                .map(([code, v]) => `<tr><td>${esc(prettyCode(code))}</td><td>${money0(v)}</td><td class="muted">${(g.spend.top[code] || []).slice(0, 4).map(([n, a]) => `${esc(n)} ${short(a)}`).join(" · ") || "—"}</td><td><select class="col-map" data-code="${esc(code)}">${CATS.map((x) => `<option value="${x.key}"${x.key === c.key ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></td></tr>`)
                .join("")}</table>${Object.keys(g.D.map || {}).some((k) => codes.some(([code]) => code === k)) ? `<p class="fin-note">Some of these were moved here by you. <button type="button" class="linkish col-unmap" data-cat="${c.key}">Put them back</button></p>` : ""}</td></tr>`
            : "";
          return `<tr><td>${name}${c.note ? ` <span class="muted col-q" title="${esc(c.note)}">ⓘ</span>` : ""}</td><td>${money0(m + loan)}${loan >= 0.5 ? `<br><small class="muted">${money0(loan)} loans</small>` : ""}</td><td class="viz-barcell">${bar((m + loan) / top, c.name, `You ${money0(m + loan)}${loan >= 0.5 ? ` (${money0(loan)} loan payments, not compared)` : ""} · typical ${money0(t[c.key])}`)}</td><td>${money0(t[c.key])}</td>${diff(m, t[c.key])}<td>${money0(ti[c.key])}</td>${diff(m, ti[c.key])}<td>${money0(ts[c.key])}</td><td>${money0(tu[c.key])}</td></tr>${detail}`;
        })
        .join("")}
      <tr class="tot"><td>Total (comparable categories)</td><td>${money0(myTot)}</td><td></td><td>${money0(tot(t))}</td>${diff(myTot, tot(t))}<td>${money0(tot(ti))}</td>${diff(myTot, tot(ti))}<td>${money0(tot(ts))}</td><td>${money0(tot(tu))}</td></tr>
    </table></div>
    ${g.spend.loanAdded?.length ? `<p class="fin-note">Loan payments the rest of the dashboard files as transfers to your loan accounts are counted here: ${g.spend.loanAdded.map((k) => ({ LOAN_PAYMENTS_MORTGAGE_PAYMENT: "mortgage in Housing", LOAN_PAYMENTS_CAR_PAYMENT: "car loans in Cars", LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT: "student loans in Education" })[k]).join(", ")}.</p>` : ""}
    ${buyToday(home, g)}
    <p class="fin-note">Per month. Click a category to see which bank categories and payees are in it and move any that are in the wrong row. Green: more than 10% under; red: more than 10% over. ${esc(data.sources.ce)}; ${esc(data.sources.rpp)}; ${esc(data.sources.acs)}. Spending your bank data can't see (payroll deductions like health insurance and 401(k), cash) isn't in "You".</p></div>`;
}

function inputsPanel(g, home, cl) {
  const D = g.D;
  const data = state.data;
  const opts = Object.entries(data.areas)
    .filter(([, a]) => a.t === "metro")
    .sort((a, b) => a[1].n.localeCompare(b[1].n))
    .map(([k, a]) => `<option value="${k}"${k === g.code ? " selected" : ""}>${esc(a.n)}</option>`)
    .join("");
  const stOpts = Object.entries(data.states)
    .sort((a, b) => a[1].n.localeCompare(b[1].n))
    .map(([k, s]) => `<option value="s${k}"${`s${k}` === g.code ? " selected" : ""}>${esc(s.n)} (outside a metro)</option>`)
    .join("");
  const ph = (v) => (v ? Math.round(v) : "");
  return `<details class="panel" id="colInputs"${!g.code || !g.inc.base ? " open" : ""}><summary class="fin-h">What this uses</summary>
    <div class="set-grid stack-form col-form">
      <label>Where you live<small class="muted">${g.from.place ? `From ${esc(g.from.place)}${g.zip && !D.place ? ` (ZIP ${esc(g.zip)})` : ""}.` : "Add your house with its address in Settings, or pick the metro."}</small>
        <select data-k="place"><option value="">${g.zip ? "From my address" : "Pick…"}</option>${opts}<optgroup label="Outside a metro">${stOpts}</optgroup></select></label>
      <label>Household size<small class="muted">People living on this income.</small><input data-k="size" type="number" min="1" max="8" step="1" value="${esc(D.size)}"></label>
      <label>Own or rent<small class="muted">${D.own === undefined ? "From your house in Settings." : "Your choice."}</small><select data-k="own"><option value="1"${g.own ? " selected" : ""}>Own</option><option value="0"${!g.own ? " selected" : ""}>Rent</option></select></label>
      <label>Your base salary<small class="muted">${g.from.pay ? `From ${esc(g.from.pay)}.` : "Not on the Compensation tab yet: type it."}</small><input data-k="base" type="number" min="0" step="1000" placeholder="${ph(g.cur?.base)}" value="${esc(D.base ?? "")}"></label>
      <label>Bonus<small class="muted">Yearly.</small><input data-k="bonus" type="number" min="0" step="500" placeholder="${ph(g.cur?.bonus)}" value="${esc(D.bonus ?? "")}"></label>
      <label>Stock (yearly award)<small class="muted">Counted as income and moved with your pay.</small><input data-k="lti" type="number" min="0" step="500" placeholder="${ph(g.cur?.lti)}" value="${esc(D.lti ?? "")}"></label>
      <label>Contract income<small class="muted">${g.from.contract ? `From ${esc(g.from.contract)}.` : "Yearly."} The same wherever you live.</small><input data-k="contract" type="number" min="0" step="500" placeholder="${ph(g.inc.contract)}" value="${esc(D.contract ?? "")}"></label>
      <label>${esc(g.partnerName)}'s income<small class="muted">${g.from.partner ? `From ${esc(g.from.partner)}.` : "Yearly, before taxes. That account isn't linked, so type it (0 if none)."}${g.hint?.total ? ` Your ${g.hint.year} return's total income: ${money0(g.hint.total)}.` : ""}</small><input data-k="partner" type="number" min="0" step="1000" placeholder="${ph(g.from.partner ? g.inc.partner : "")}" value="${esc(D.partner ?? "")}"></label>
    </div>
    <p class="fin-note">Other income from the bank sync (${money0(g.inc.other)} a year) is counted too. Taxes use your filing status from the Taxes tab (${esc(g.status)}), the standard deduction and rough state rates. Your choices here are saved privately.</p>
    <div class="btn-row"><button type="button" class="btn btn-sm" id="colReset">Use the dashboard's numbers again</button></div>
  </details>`;
}

function placesPanel(g, home, list) {
  const D = g.D;
  const data = state.data;
  let rows = [...list].sort(SORTS[D.sort]?.f || SORTS.ratio.f);
  if (D.perCsa) {
    const seen = new Set();
    rows = rows.filter((r) => {
      const k = r.place.csa || r.code;
      if (r.code !== home.code && seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  const rankOf = rows.findIndex((r) => r.code === home.code) + 1;
  const homeRow = rows.find((r) => r.code === home.code);
  const shown = D.show === "all" ? rows : rows.slice(0, +D.show);
  if (homeRow && !shown.includes(homeRow)) shown.push(homeRow);
  const maxRatio = Math.max(...shown.map((r) => (Number.isFinite(r.ratio) ? r.ratio : 0)), 1);
  const regions = { "": "Everywhere", west: "West Coast (WA, OR, CA)", pnw: "Pacific Northwest (WA, OR, ID)", ...Object.fromEntries(Object.entries(data.states).sort((a, b) => a[1].n.localeCompare(b[1].n)).map(([k, s]) => [k, s.n])) };
  const best = rows.filter((r) => r.code !== home.code).slice(0, 3);
  const tier = (c) => (c ? `<span class="fin-pill col-p${TIERS.indexOf(c.tier)}">${esc(c.tier.short)}</span>` : "—");
  return `<div class="panel" id="colPlaces"><h2 class="fin-h">Where your lifestyle goes furthest</h2>
    <p class="muted fin-sub">Every metro, with your household's spending repriced there (home prices${g.own ? "" : " (rents)"}, goods, utilities and services each by their own local price level), your pay moved to that job market, and federal, payroll and state income taxes taken out. Ratio = yearly cost of your lifestyle there ÷ take-home pay there.</p>
    <div class="viz-filters">
      <label>Rank by<select id="colSort">${Object.entries(SORTS).map(([k, s]) => `<option value="${k}"${k === D.sort ? " selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>
      <label>Your pay there<select id="colPay"><option value="local"${D.payMode !== "keep" ? " selected" : ""}>What the local market pays your standing</option><option value="keep"${D.payMode === "keep" ? " selected" : ""}>Keep my current pay (remote)</option></select></label>
      <label>Your standing<select id="colStanding"><option value="actual"${D.standing !== "level" ? " selected" : ""}>Your actual percentile here</option><option value="level"${D.standing === "level" ? " selected" : ""}>Typical for your level</option></select></label>
      <label>${esc(g.partnerName)}'s pay there<select id="colPartner"><option value="scale"${D.partnerMode !== "keep" ? " selected" : ""}>Moves with local wages</option><option value="keep"${D.partnerMode === "keep" ? " selected" : ""}>Stays the same</option></select></label>
      <label>Metro size<select id="colPop">${[[0, "Any size"], [100000, "100k+ people"], [250000, "250k+"], [500000, "500k+"], [1000000, "1M+"], [2500000, "2.5M+"]].map(([v, n]) => `<option value="${v}"${+D.minPop === v ? " selected" : ""}>${n}</option>`).join("")}</select></label>
      <label>Region<select id="colRegion">${Object.entries(regions).map(([k, n]) => `<option value="${k}"${k === D.region ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
      <label>Show<select id="colShow">${["10", "25", "50", "100", "all"].map((v) => `<option value="${v}"${String(D.show) === v ? " selected" : ""}>${v === "all" ? "All" : `Top ${v}`}</option>`).join("")}</select></label>
      <label class="viz-inline"><input type="checkbox" id="colCsa"${D.perCsa ? " checked" : ""}> Best metro per region (combined area)</label>
    </div>
    ${homeRow ? `<div class="rf-banner col-banner">${esc(home.short)} ranks <b>#${rankOf} of ${rows.length}</b> by ${esc(SORTS[D.sort]?.name.replace(/ \(.*\)$/, "").toLowerCase() || "ratio")}.${best.length ? ` Best: ${best.map((b) => `<b>${esc(b.place.n.replace(/,.*$/, ""))}</b> (${b.ratio.toFixed(2)}, ${short(b.left)} left a year, ${esc(b.cl.local?.tier.short || "")} locally)`).join("; ")}.` : ""}</div>` : ""}
    <div class="fin-scroll"><table class="viz-tbl col-rank">
      <tr><th>#</th><th>Metro</th><th>Ratio</th><th></th><th>Pay there</th><th>Take-home</th><th>Lifestyle cost</th><th>Left a year</th><th>Local class</th><th>National class</th><th>Prices</th></tr>
      ${shown
        .map((r) => {
          const i = rows.indexOf(r) + 1;
          const p = r.place;
          return `<tr class="${r.code === home.code ? "col-home" : "viz-click"}" data-code="${esc(r.code)}"${r.code === home.code ? "" : ' tabindex="0"'}><td>${i}</td><td>${esc(p.n)}${p.csa ? `<br><small class="muted">${esc(p.csa.replace(/ (Combined Statistical Area|CSA)$/i, ""))}</small>` : ""}${r.code === home.code ? ' <span class="fin-pill">You</span>' : ""}</td><td>${Number.isFinite(r.ratio) ? r.ratio.toFixed(2) : "—"}</td><td class="viz-barcell">${bar(Math.min(1, r.ratio / maxRatio), p.n, `${r.ratio.toFixed(2)}: ${money0(r.cost)} lifestyle ÷ ${money0(r.tax.net)} take-home`, r.ratio > 1 ? "over" : r.ratio > 0.85 ? "near" : "s1")}</td><td title="${esc(r.inc.how)}">${short(r.tax.gross)}</td><td>${short(r.tax.net)}</td><td>${short(r.cost)}</td><td class="${r.left < 0 ? "neg" : ""}">${short(r.left)}</td><td>${tier(r.cl.local)}</td><td>${tier(r.cl.national)}</td><td>${pct0(p.rpp?.[0])}</td></tr>`;
        })
        .join("")}
    </table></div>
    <p class="fin-note">Pay there: your salary, bonus and stock at the same percentile of that metro's wages for your occupation (the state's where the metro has none); contract and other income stay the same. Prices: BEA price level vs the U.S. (100%). Taxes are estimates (standard deduction, no local income taxes). ${D.payMode === "keep" ? "Keeping your pay favors cheap places; the local-market view shows what jobs there pay." : "Switch \"Your pay there\" to see the remote-work view."}</p></div>`;
}

function detailPanel(g, home, ev, homeEv) {
  if (!ev || ev.code === home.code) return "";
  const p = ev.place;
  const rows = CATS.filter((c) => !c.skip && ((homeEv.monthly[c.key] || 0) > 0.5 || (ev.monthly[c.key] || 0) > 0.5));
  return `<div class="panel" id="colDetail"><div class="viz-head"><h2 class="fin-h">${esc(p.n)} vs ${esc(home.short)}</h2><button type="button" class="btn btn-sm" id="colClose">Close</button></div>
    <div class="fin-tiles">
      ${tile(short(ev.tax.gross), `household pay there (${esc(ev.inc.how)})`)}
      ${tile(short(ev.tax.net - homeEv.tax.net), "take-home vs now", ev.tax.net >= homeEv.tax.net ? "pos" : "neg")}
      ${tile(short(ev.cost - homeEv.cost), "lifestyle cost vs now", ev.cost <= homeEv.cost ? "pos" : "neg")}
      ${tile(short(ev.left - homeEv.left), "money left vs now", ev.left >= homeEv.left ? "pos" : "neg")}
      ${tile(esc(ev.cl.local?.tier.short || "—"), `local class (${ev.cl.local ? x2(ev.cl.local.ratio) : "—"} median, top ${ev.cl.local ? pct0(100 - ev.cl.local.pct) : "—"})`)}
      ${tile(short(ev.need), "household pay that would cover your lifestyle there")}
    </div>
    <div class="fin-scroll"><table class="viz-tbl"><tr><th>Per month</th><th>${esc(home.short)}</th><th>${esc(p.short)}</th><th>Change</th></tr>
      ${rows.map((c) => `<tr><td>${esc(c.name)}</td><td>${money0(homeEv.monthly[c.key])}</td><td>${money0(ev.monthly[c.key])}</td><td class="${ev.ratios[c.key] > 1.02 ? "neg" : ev.ratios[c.key] < 0.98 ? "pos" : ""}">${ev.ratios[c.key] >= 1 ? "+" : "−"}${Math.round(Math.abs(ev.ratios[c.key] - 1) * 100)}%</td></tr>`).join("")}
      <tr class="tot"><td>Taxes (yearly ÷ 12)</td><td>${money0(homeEv.tax.total / 12)}</td><td>${money0(ev.tax.total / 12)}</td><td>${stateAbbr(p, state.data) ? `state: ${short(ev.tax.state)}/yr` : ""}</td></tr>
    </table></div>
    <p class="fin-note">Median home value ${short(p.acs?.home)} (here ${short(home.acs?.home)}), median rent ${money0(p.acs?.rent)} (here ${money0(home.acs?.rent)}), median household income ${short(p.acs?.mhi)}${p.acs?.pop ? `, ${Math.round(p.acs.pop).toLocaleString("en-US")} people` : ""}.</p></div>`;
}

// ---------- render ----------

export async function renderCol(root, ctx, tip) {
  if (!state.loaded) {
    root.innerHTML = `<div class="panel"><p class="muted">Loading…</p></div>`;
    try {
      await load();
    } catch (err) {
      root.innerHTML = `<div class="panel"><p class="error">${esc(err?.message || err)}</p></div>`;
      return;
    }
  }
  const draw = () => renderCol(root, ctx, tip);
  const set = (patch) => {
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete state.doc[k];
    Object.assign(state.doc, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    save();
    draw();
  };
  const data = state.data;
  const g = gather(ctx);
  const home = place(data, g.code);
  const head = `<div class="panel"><div class="fin-top"><div><span class="muted">Where you live</span><b class="fin-asof">${home ? esc(home.n) : "Not set"}</b></div></div>
    <p class="muted fin-sub">A cost-of-living and class read for your household, from your pay, contract income and spending already on this dashboard, against public data: ${Object.values(data.sources).map(esc).join("; ")}. Public data refreshed ${esc(data.built)}.</p></div>`;
  if (!home) {
    root.innerHTML = head + inputsPanel(g, null, null);
    wire(root, g, set, draw, ctx);
    return;
  }
  const level = LEVEL_PCT[g.level] || LEVEL_PCT[2];
  const cash = g.inc.base + g.inc.bonus;
  const actualPct = wagePct(oesFor(home, g.D.occ), cash);
  const pct = g.D.standing === "level" ? (level[0] + level[1]) / 2 : actualPct;
  const me = { spend: g.spend.monthly, loans: g.spend.loans, inc: g.inc, own: g.own, size: +g.D.size || 2, status: g.status, opts: { occ: g.D.occ, payMode: g.D.payMode, partnerMode: g.D.partnerMode, pct } };
  const homeEv = evaluatePlace(data, home, home, me);
  const cl = homeEv.cl;
  const region = g.D.region;
  const states = region === "west" ? ["53", "41", "06"] : region === "pnw" ? ["53", "41", "16"] : region ? [region] : null;
  const list = rankPlaces(data, home, me, { minPop: +g.D.minPop || 0, states, metroOnly: true });
  const pick = state.pick ? list.find((r) => r.code === state.pick) || evaluatePlace(data, home, place(data, state.pick), me) : null;

  const summary = `<div class="panel"><h2 class="fin-h">In short</h2><div class="fin-tiles">
      ${tile(esc(cl.local?.tier.name || "—"), `in ${esc(home.short)} (top ${cl.local ? pct0(100 - cl.local.pct) : "—"} of households)`)}
      ${tile(esc(cl.national.tier.name), `nationally, price-adjusted (top ${pct0(100 - cl.national.pct)})`)}
      ${tile(Number.isFinite(homeEv.ratio) ? homeEv.ratio.toFixed(2) : "—", `lifestyle cost ÷ take-home (${short(homeEv.cost)} ÷ ${short(homeEv.tax.net)})`, homeEv.ratio > 1 ? "neg" : homeEv.ratio < 0.8 ? "pos" : "")}
      ${tile(short(homeEv.left), "left over a year after taxes and spending", homeEv.left < 0 ? "neg" : "pos")}
    </div></div>`;
  root.innerHTML = head + summary + classPanel(g, home, cl) + payPanel(g, home, homeEv) + spendPanel(g, home, cl) + placesPanel(g, home, list) + detailPanel(g, home, pick, homeEv) + inputsPanel(g, home, cl) + methodPanel();
  // Rows open the comparison with home.
  root.querySelectorAll(".col-rank tr.viz-click[data-code]").forEach((tr) => {
    const open = () => {
      state.pick = tr.dataset.code;
      draw();
      setTimeout(() => document.getElementById("colDetail")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
    };
    tr.onclick = open;
    tr.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open());
  });
  const close = root.querySelector("#colClose");
  if (close) close.onclick = () => ((state.pick = null), draw());
  wire(root, g, set, draw, ctx);
  tip?.("", ""); // make sure the shared tooltip is listening for the bars
}

function methodPanel() {
  return `<details class="panel"><summary class="fin-h">How this works</summary><div class="fin-note col-method">
    <p><b>Class.</b> Pew Research Center's definition: a household is middle income at two-thirds to double the median household income, after scaling every household's income to a 3-person household (income × √(3 ÷ people)). Locally, you're compared with your metro's median (census). Nationally, your income is first divided by your metro's price level (BEA), then compared with the U.S. median, as Pew does. The percentiles come from the census household income distribution.</p>
    <p><b>Typical spending.</b> National BLS Consumer Expenditure Survey averages (all households, households of your size, and households in your income bracket), multiplied by your metro's price level for goods, utilities or services. Housing is the census median monthly owner cost with a mortgage (or median rent) for the metro, less typical utilities, scaled by how much that kind of household spends on shelter.</p>
    <p><b>Pay elsewhere.</b> Your salary and bonus are placed in your metro's BLS wage curve for your occupation (10th–90th percentile); in each other metro you get the pay at the same percentile, and your stock award moves by the same factor. Contract and other income stay the same. "Typical for your level" uses the middle of your level's usual range instead of your actual spot.</p>
    <p><b>Lifestyle cost elsewhere.</b> Each category of your spending is repriced: housing by median home values (owners) or rents, other categories by BEA price levels for goods, utilities and other services. Loan payments other than the mortgage, insurance and giving stay the same. Taxes: federal brackets and standard deduction, Social Security and Medicare, self-employment tax on contract income, and a rough state income tax rate; local income taxes aren't included.</p>
    <p>Everything is an estimate from public averages; use it to compare places, not as exact figures.</p></div></details>`;
}

function wire(root, g, set, draw, ctx) {
  const $ = (id) => root.querySelector(`#${id}`);
  const on = (id, f) => $(id) && ($(id).onchange = (e) => f(e.target));
  on("colOcc", (t) => set({ occ: t.value }));
  on("colMonths", (t) => set({ months: +t.value }));
  on("colSort", (t) => set({ sort: t.value }));
  on("colPay", (t) => set({ payMode: t.value }));
  on("colStanding", (t) => set({ standing: t.value }));
  on("colPartner", (t) => set({ partnerMode: t.value }));
  on("colPop", (t) => set({ minPop: +t.value }));
  on("colRegion", (t) => set({ region: t.value }));
  on("colShow", (t) => set({ show: t.value === "all" ? "all" : +t.value }));
  on("colCsa", (t) => set({ perCsa: t.checked }));
  root.querySelectorAll("#colInputs [data-k]").forEach((el) => {
    el.onchange = () => {
      const k = el.dataset.k;
      const v = el.value.trim();
      if (k === "place") return set({ place: v || undefined });
      if (k === "own") return set({ own: v === "1" });
      if (k === "size") return set({ size: Math.max(1, Math.min(8, Math.round(+v) || 2)) });
      set({ [k]: v === "" ? undefined : Math.max(0, +v) });
    };
  });
  root.querySelectorAll(".col-open").forEach((b) => (b.onclick = () => ((state.open = state.open === b.dataset.cat ? null : b.dataset.cat), draw())));
  root.querySelectorAll(".col-map").forEach((sel) => (sel.onchange = () => set({ map: { ...(state.doc.map || {}), [sel.dataset.code]: sel.value } })));
  root.querySelectorAll(".col-unmap").forEach(
    (b) =>
      (b.onclick = () => {
        const map = { ...(state.doc.map || {}) };
        for (const code of Object.keys(map)) if (map[code] === b.dataset.cat) delete map[code];
        set({ map });
      }),
  );
  const reset = $("colReset");
  if (reset)
    reset.onclick = () => {
      for (const k of ["place", "own", "base", "bonus", "lti", "contract"]) delete state.doc[k];
      save();
      draw();
    };
}
