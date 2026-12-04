// Refinance tab: should Pat refinance the house, and when? The current loan (typed in, read from an uploaded mortgage
// statement, or filled from the linked mortgage account, the manual house loan and the 1098s) is compared with each kind
// of new loan at today's market rates (free daily FRED data from scripts/finance/rates.mjs → private/fin_rates), on
// monthly payment, total cost, payoff date and break-even, plus lender quotes he adds. A timing outlook reads Treasury
// yields, the Fed, inflation and jobs data for where mortgage rates may be heading.
// Saved only to the owner's Firestore doc private/fin_refi. This public file holds no numbers.

import * as owner from "../owner.js";
import { readJsonDoc, startWorkflow } from "./sync.js";
import { readFile } from "./taxforms.js";
import { parseMortgageStatement } from "./refi-read.js";
import { currentLoan, marketRates, optionTemplates, evaluate, recastOption, triggerRate, verdict, outlook, conformingLimit, CREDIT, addMonths, latest, miPlan } from "./refi-calc.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const money2 = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed0 = (n) => (Math.round(n) === 0 ? "$0" : (n > 0 ? "+" : "−") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US"));
const short = (v) => (Math.abs(v) >= 1e6 ? `${v < 0 ? "−" : ""}$${(Math.abs(v) / 1e6).toFixed(1)}M` : Math.abs(v) >= 1000 ? `${v < 0 ? "−" : ""}$${Math.round(Math.abs(v) / 1000)}k` : `${v < 0 ? "−" : ""}$${Math.round(Math.abs(v))}`);
const pct = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(+v) ? "—" : `${(+v).toFixed(d).replace(/0+$/, "").replace(/\.$/, ".0")}%`);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtMonth = (ym) => (ym ? `${MON[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}` : "—");
const fmtDay = (d) => (d ? `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}, ${d.slice(0, 4)}` : "—");
const yrsMos = (m) => {
  if (m === null || m === undefined) return "—";
  const y = Math.floor(Math.abs(m) / 12),
    mo = Math.abs(m) % 12;
  return `${y ? `${y} yr${y === 1 ? "" : "s"}` : ""}${y && mo ? " " : ""}${mo || !y ? `${mo} mo` : ""}`;
};
const nm = (o) => (o.kind === "quote" ? o.name : o.name.toLowerCase());
const today = () => new Date().toLocaleDateString("en-CA");
const cls = (v, goodIfNeg = true) => (Math.abs(v) < 0.5 ? "" : (v < 0) === goodIfNeg ? "pos" : "neg");
const tile = (v, label, c = "") => `<div class="fin-tile"><b class="${c}">${v}</b><span>${label}</span></div>`;

const state = { doc: null, rates: null, loaded: false, msg: "", saveTimer: null, range: 5, pendingFill: null };
const EMPTY = { loan: {}, plan: {}, quotes: [] };
const PLAN_DEFAULTS = { growth: 3, appraisal: 500, cashDown: 0, closingPct: 2.5, roll: false, points: 0, pointCut: 0.25, credit: "GE740", stayYears: 10, vaFirstUse: true };

async function load() {
  const [doc, rates] = await Promise.all([readJsonDoc("fin_refi"), readJsonDoc("fin_rates").catch(() => null)]);
  state.doc = { ...EMPTY, ...(doc || {}) };
  state.rates = rates;
  state.loaded = true;
}
async function save() {
  await owner.writeDoc("private", "fin_refi", { json: JSON.stringify(state.doc) });
}

// ---------- filling the loan from what the dashboard already knows ----------

const HOME = /mortgage|home ?loan|house|heloc|deed/i;
function known(ctx) {
  const out = {},
    from = [];
  const debts = ctx.live?.debts || [];
  const accts = ctx.live?.accounts || [];
  const md = debts.find((d) => d.kind === "mortgage");
  const ma = md ? accts.find((a) => a.id === md.account) : accts.find((a) => a.subtype === "mortgage");
  if (ma && ma.current > 0) out.balance = ma.current;
  if (md) {
    if (md.apr) out.rate = md.apr;
    if (md.maturity) out.maturity = md.maturity.slice(0, 7);
    if (md.origAmount) out.origAmount = md.origAmount;
    if (md.origDate) out.origDate = md.origDate.slice(0, 7);
    const t = parseInt(md.term, 10);
    if (t >= 5 && t <= 40) out.termYears = t;
    const lt = String(md.loanType || "");
    out.type = /fha/i.test(lt) ? "fha" : /\bva\b/i.test(lt) ? "va" : /usda|rural/i.test(lt) ? "usda" : /jumbo/i.test(lt) ? "jumbo" : lt ? "conventional" : undefined;
    if (md.rateType) out.arm = /variable|adjust/i.test(md.rateType);
    if (md.minPayment) out.payment = md.minPayment;
    if (md.prepayPenalty) out.prepayPenalty = true;
  }
  if (ma || md) from.push("your linked mortgage account");
  const manual = ctx.snap?.manualAccounts || ctx.cfg?.manual || [];
  const ml = manual.find((m) => (m.kind === "loan" || m.kind === "credit") && HOME.test(`${m.name || ""} ${m.institution || ""}`));
  if (ml) {
    if (!out.balance && (ml.estBalance ?? ml.balance) > 0) out.balance = ml.estBalance ?? +ml.balance;
    if (!out.rate && +ml.apr > 0) out.rate = +ml.apr;
    if (!out.payment && (ml.paymentAmount || +ml.payment)) out.payment = ml.paymentAmount || +ml.payment;
    if (!out.maturity && ml.payoff) out.maturity = ml.payoff.slice(0, 7);
    from.push(`your manual account "${ml.name}"`);
  }
  const house = manual.find((m) => m.kind === "property");
  if (house && (house.estBalance ?? +house.balance) > 0) {
    out.homeValue = Math.round(house.estBalance ?? +house.balance);
    out.homeValueFrom = house.valued ? `RentCast estimate, ${house.valued.at.slice(0, 10)}` : `"${house.name}" in Settings`;
  }
  const f1098 = (ctx.live?.taxForms || []).filter((f) => f.type === "1098").sort((a, b) => b.year - a.year)[0];
  if (f1098) {
    const p = f1098.boxes?.principal,
      i = f1098.boxes?.interest;
    if (!out.balance && p > 0) {
      out.balance = p;
      out.asOf = `${f1098.year}-01-01`;
    }
    // Interest paid over the year against the January balance is close to the rate (a little under, as it pays down).
    if (!out.rate && p > 0 && i > 0) out.rateEst = Math.round((i / (p * 0.985)) * 100 * 1000) / 1000;
    from.push(`your ${f1098.year} 1098`);
  }
  return { fields: out, from };
}

// ---------- charts ----------

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
// series: [{ name, cls, pts: [[x, y]], dash? }]; x is months from now (kind "months") or ms (kind "time").
function lineChart(el, series, tip, { kind = "months", fmt = short, hlines = [], zero = false, H = 240 } = {}) {
  const W = Math.max(280, el.clientWidth || 600),
    padL = 56,
    padR = 12,
    padT = 12,
    padB = 24;
  const all = series.flatMap((s) => s.pts);
  if (!all.length) return void (el.innerHTML = "");
  const xs = all.map((p) => p[0]);
  const x0 = Math.min(...xs),
    x1 = Math.max(...xs);
  let lo = Math.min(...all.map((p) => p[1]), ...hlines.map((h) => h.y), zero ? 0 : Infinity),
    hi = Math.max(...all.map((p) => p[1]), ...hlines.map((h) => h.y), zero ? 0 : -Infinity);
  if (hi === lo) hi = lo + 1;
  const step = niceStep((hi - lo) / 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const x = (v) => padL + (x1 === x0 ? 0.5 : (v - x0) / (x1 - x0)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step)
    g += `<line class="viz-grid${Math.abs(v) < step / 1e6 && zero ? " viz-base" : ""}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="viz-tick" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmt(v))}</text>`;
  if (kind === "months") {
    const yrs = (x1 - x0) / 12;
    const every = [1, 2, 5, 10].find((s) => yrs / s <= Math.max(2, Math.floor((W - padL) / 50))) || 10;
    for (let m = 0; m <= x1; m += every * 12) g += `<text class="viz-tick" x="${x(m)}" y="${H - 6}" text-anchor="middle">${m ? `${m / 12}y` : "Now"}</text>`;
  } else {
    const y0 = new Date(x0).getUTCFullYear(),
      y1 = new Date(x1).getUTCFullYear();
    const every = Math.max(1, Math.ceil((y1 - y0 + 1) / Math.max(1, Math.floor((W - padL) / 48))));
    for (let yr = y0 + 1; yr <= y1; yr++) {
      if ((yr - y0) % every) continue;
      const t = Date.UTC(yr, 0, 1);
      g += `<line class="viz-grid" x1="${x(t)}" x2="${x(t)}" y1="${padT}" y2="${H - padB}"/><text class="viz-tick" x="${x(t)}" y="${H - 6}" text-anchor="middle">${yr}</text>`;
    }
  }
  for (const h of hlines) g += `<g class="viz-hit" ${tip(fmt(h.y), h.label)}><line class="viz-line ${h.cls} viz-dash" x1="${padL}" x2="${W - padR}" y1="${y(h.y)}" y2="${y(h.y)}"/><rect x="${padL}" y="${y(h.y) - 4}" width="${W - padL - padR}" height="8" fill="transparent"/></g>`;
  for (const s of series) {
    const d = s.pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    g += `<path class="viz-line ${s.cls}${s.dash ? " viz-dash" : ""}" d="${d}"/>`;
    // Hover dots, thinned so there are at most ~60 per line.
    const every = Math.max(1, Math.ceil(s.pts.length / 60));
    s.pts.forEach((p, i) => {
      if (i % every && i !== s.pts.length - 1) return;
      const label = kind === "months" ? `${p[0] ? `After ${yrsMos(p[0])}` : "Today"} · ${s.name}` : `${new Date(p[0]).toISOString().slice(0, 10)} · ${s.name}`;
      g += `<g class="viz-hit" ${tip(fmt(p[1]), label)}><circle class="viz-dot viz-dot-sm ${s.cls}" cx="${x(p[0])}" cy="${y(p[1])}" r="3"/></g>`;
    });
  }
  el.innerHTML = `<svg class="viz" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">${g}</svg>`;
}
const legend = (items) => `<div class="viz-legend">${items.map(([c, n, dash]) => `<span><i class="key ${c}${dash ? " key-dash" : ""}"></i>${esc(n)}</span>`).join("")}</div>`;

// ---------- forms ----------

const LOAN_FIELDS = [
  ["balance", "Principal balance owed ($)", "number", "From your latest statement (not the payoff amount)."],
  ["asOf", "Balance as of", "date"],
  ["rate", "Interest rate (%)", "number"],
  ["type", "Loan type", "select", "", [["conventional", "Conventional"], ["fha", "FHA"], ["va", "VA"], ["usda", "USDA"], ["jumbo", "Jumbo"], ["other", "Other"]]],
  ["arm", "Rate", "select", "", [["", "Fixed"], ["1", "Adjustable (ARM)"]]],
  ["pi", "Monthly principal & interest ($)", "number", "Blank: worked out from the balance, rate and payoff date."],
  ["escrow", "Monthly escrow, taxes & insurance ($)", "number", "Stays about the same if you refinance."],
  ["mi", "Monthly mortgage insurance, PMI or MIP ($)", "number"],
  ["miLife", "Mortgage insurance lasts for the life of the loan", "check", "Most FHA loans since 2013 with less than 10% down."],
  ["maturity", "Last payment (maturity) month", "month"],
  ["monthsLeft", "Or: payments left", "number", "Optional, if you don't know the maturity date."],
  ["origAmount", "Original loan amount ($)", "number"],
  ["origValue", "Home value when you got the loan ($)", "number", "Purchase price or the original appraisal. Sets the PMI dates."],
  ["origDate", "Loan started", "month"],
  ["termYears", "Original term (years)", "number"],
  ["homeValue", "Home value ($)", "number"],
  ["prepayPenalty", "The loan has a prepayment penalty", "check"],
];
const PLAN_FIELDS = [
  ["cashDown", "Cash you'd put toward the new loan ($)", "number", "Paid at closing to lower the new loan's balance. 0 for none."],
  ["closingPct", "Closing costs (% of the new loan)", "number", "Lender, title and appraisal fees. Refinances typically run 2% to 5%."],
  ["closingCost", "Or: closing costs ($)", "number", "From a lender's Loan Estimate. Overrides the percent."],
  ["roll", "Roll closing costs into the new loan", "check", "No cash at closing for fees, but you borrow (and pay interest on) them."],
  ["points", "Discount points to buy", "number", "Each point costs 1% of the loan."],
  ["pointCut", "Rate cut per point (%)", "number", "Usually 0.25. Ask your lender."],
  ["credit", "Credit score", "select", "Sets the conventional rate (and PMI) from the matching index.", CREDIT],
  ["stayYears", "Years you expect to keep the house", "number", "For the 'if you sell or refinance again' line."],
  ["growth", "Home value growth per year (%)", "number", "For when you'd reach the mortgage insurance limits. 0 to assume no growth."],
  ["appraisal", "Appraisal cost ($)", "number", "To drop PMI on today's value. Usually $400 to $700."],
  ["limit", "Conforming loan limit in your county ($)", "number", "Blank: the national baseline. A bigger loan is a jumbo."],
  ["vaEligible", "I'm eligible for a VA loan", "check"],
  ["vaFirstUse", "This would be my first VA loan", "check"],
  ["vaExempt", "Exempt from the VA funding fee (service-connected disability)", "check"],
];
function fieldHtml([k, label, type, help, opts], vals, ph = {}) {
  const v = vals[k];
  const small = help ? `<small class="muted">${esc(help)}</small>` : "";
  if (type === "check") return `<label class="check"><input type="checkbox" data-k="${k}"${v ? " checked" : ""}> ${esc(label)}${help ? ` <small class="muted">${esc(help)}</small>` : ""}</label>`;
  if (type === "select")
    return `<label>${esc(label)}${small}<select data-k="${k}">${opts.map(([o, t]) => `<option value="${esc(o)}"${String(v ?? "") === o || (k === "arm" && !!v === (o === "1")) ? " selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
  const step = type === "number" ? ` step="any" min="0"` : "";
  return `<label>${esc(label)}${small}<input data-k="${k}" type="${type}"${step} value="${esc(v ?? "")}"${ph[k] !== undefined ? ` placeholder="${esc(ph[k])}"` : ""}></label>`;
}
function readFields(form, fields) {
  const out = {};
  for (const [k, , type] of fields) {
    const el = form.querySelector(`[data-k="${k}"]`);
    if (!el) continue;
    if (type === "check") out[k] = el.checked || undefined;
    else if (type === "number") out[k] = el.value === "" ? undefined : +el.value;
    else if (k === "arm") out[k] = el.value === "1" || undefined;
    else out[k] = el.value || undefined;
  }
  return out;
}

// ---------- render ----------

export async function renderRefi(root, ctx, tip) {
  if (!state.loaded) {
    root.innerHTML = `<div class="panel"><p class="muted">Loading…</p></div>`;
    try {
      await load();
    } catch (err) {
      root.innerHTML = `<div class="panel"><p class="error">${esc(err?.message || err)}</p></div>`;
      return;
    }
  }
  const day = today();
  const kn = known(ctx);
  // The first visit starts from what the dashboard already knows.
  if (!state.doc.loan.balance && !state.doc.loanSaved && Object.keys(kn.fields).length) state.doc.loan = { ...pick(kn.fields), fromKnown: true };
  const loan = state.doc.loan;
  const plan = { ...PLAN_DEFAULTS, ...state.doc.plan };
  const ph = { homeValue: kn.fields.homeValue ? Math.round(kn.fields.homeValue) : "", rate: kn.fields.rateEst ?? "", limit: conformingLimit(day) };

  root.innerHTML = `
  <div class="panel" id="rfTop"></div>
  <form class="panel stack-form" id="rfLoan" autocomplete="off">
    <h2 class="fin-h">Your current loan</h2>
    <p class="muted fin-sub">Upload a mortgage statement (PDF, scan or phone photo) to fill this in, or type it. The file is read here in your browser and isn't uploaded; only the numbers, dates and loan type are saved, never your name, address or loan number.${kn.from.length ? ` Known from ${esc(kn.from.join(", "))}.` : ""}</p>
    <div class="btn-row">
      <label class="btn btn-primary tf-pick">Upload statement<input id="rfFile" type="file" accept="application/pdf,.pdf,image/*"></label>
      ${kn.from.length ? `<button class="btn" type="button" id="rfKnown">Fill from my accounts</button>` : ""}
    </div>
    <p class="muted" role="status" id="rfMsg">${esc(state.msg)}</p>
    <div class="set-grid">${LOAN_FIELDS.map((f) => fieldHtml(f, loan, ph)).join("")}</div>
    ${kn.fields.homeValueFrom ? `<p class="muted fin-sub">Home value blank: ${money0(kn.fields.homeValue)} from the ${esc(kn.fields.homeValueFrom)}.</p>` : ""}
  </form>
  <form class="panel stack-form" id="rfPlan" autocomplete="off">
    <h2 class="fin-h">Your refinance plan</h2>
    <div class="set-grid">${PLAN_FIELDS.map((f) => fieldHtml(f, plan, ph)).join("")}</div>
    <p class="muted" role="status" id="rfSaved"></p>
  </form>
  <div class="panel" id="rfMi"></div>
  <div class="panel" id="rfCompare"></div>
  <div class="panel" id="rfQuotes"></div>
  <div class="panel" id="rfOutlook"></div>
  <div class="panel" id="rfRates"></div>
  <div class="panel fin-note" id="rfHow"></div>`;

  const q = (s) => root.querySelector(s);
  const setMsg = (t) => {
    state.msg = t;
    q("#rfMsg").textContent = t;
  };
  const schedule = () => {
    clearTimeout(state.saveTimer);
    q("#rfSaved").textContent = "";
    state.saveTimer = setTimeout(async () => {
      try {
        await save();
        q("#rfSaved").textContent = "Saved.";
      } catch (err) {
        q("#rfSaved").textContent = `Couldn't save: ${err?.message || err}`;
      }
    }, 700);
  };
  const onChange = () => {
    const l = readFields(q("#rfLoan"), LOAN_FIELDS);
    state.doc.loan = clean(l);
    state.doc.loanSaved = true;
    state.doc.plan = clean(readFields(q("#rfPlan"), PLAN_FIELDS));
    // A checkbox that's off is saved as off (so defaults that are on can be turned off).
    if (!q('#rfPlan [data-k="vaFirstUse"]').checked) state.doc.plan.vaFirstUse = false;
    results(root, ctx, tip, kn);
    schedule();
  };
  q("#rfLoan").addEventListener("change", onChange);
  q("#rfPlan").addEventListener("change", onChange);
  q("#rfLoan").addEventListener("submit", (e) => e.preventDefault());
  q("#rfPlan").addEventListener("submit", (e) => e.preventDefault());

  const fill = (fields, note) => {
    for (const [k, v] of Object.entries(fields)) {
      const el = q(`#rfLoan [data-k="${k}"]`);
      if (!el || v === undefined || v === null) continue;
      if (el.type === "checkbox") el.checked = !!v;
      else if (k === "arm") el.value = v ? "1" : "";
      else el.value = v;
    }
    setMsg(note);
    onChange();
  };
  q("#rfKnown")?.addEventListener("click", () => fill(pick(kn.fields), `Filled from ${kn.from.join(", ")}. Check each number against your latest statement.`));
  q("#rfFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setMsg(`Reading ${file.name}…`);
    try {
      const { items, ocr } = await readFile(file, (t) => setMsg(`${file.name}: ${t}`));
      const { fields, found } = parseMortgageStatement(items);
      if (!found.length) return setMsg(`No loan details found in ${file.name}${ocr ? " (read with OCR)" : ""}. Type them in below.`);
      const f = { ...fields };
      delete f.payment;
      fill(f, `Read ${found.length} detail${found.length === 1 ? "" : "s"} from ${file.name}${ocr ? " with OCR" : ""}: ${found.map((k) => NAMES[k] || k).join(", ")}. Check them, then fill in anything missing.`);
    } catch (err) {
      setMsg(`${file.name} couldn't be read (${err?.message || err}).`);
    }
  });

  results(root, ctx, tip, kn);
}
const NAMES = { balance: "balance", rate: "rate", pi: "principal & interest", escrow: "escrow", mi: "mortgage insurance", payment: "payment", maturity: "maturity", origAmount: "original amount", origDate: "start date", type: "loan type" };
const pick = (f) => Object.fromEntries(Object.entries(f).filter(([k]) => LOAN_FIELDS.some(([x]) => x === k) && k !== "homeValue"));
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""));

function results(root, ctx, tip, kn) {
  const q = (s) => root.querySelector(s);
  const day = today();
  const rates = state.rates;
  const loanIn = { ...state.doc.loan };
  if (!loanIn.homeValue && kn.fields.homeValue) loanIn.homeValue = kn.fields.homeValue;
  if (!loanIn.rate && kn.fields.rateEst) loanIn.rate = kn.fields.rateEst;
  const plan = { ...PLAN_DEFAULTS, ...state.doc.plan, today: day };
  if (!plan.limit) plan.limit = conformingLimit(day);
  const cur = currentLoan(loanIn, day);
  const ratesAt = rates?.at ? new Date(rates.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : null;

  // ---- today's market rates ----
  const ltvGuess = cur.error || !cur.homeValue ? 0.8 : (cur.balance - (+plan.cashDown || 0)) / cur.homeValue;
  const mr = marketRates(rates, { credit: plan.credit, ltv: ltvGuess });
  const rateRows = [
    ["c30", "30-year fixed, conventional (your credit and equity)"],
    ["c30avg", "30-year fixed, conventional (all borrowers)"],
    ["c20", "20-year fixed, conventional"],
    ["c15", "15-year fixed, conventional"],
    ["fha30", "30-year FHA"],
    ["va30", "30-year VA"],
    ["usda30", "30-year USDA"],
    ["jumbo30", "30-year jumbo"],
    ["pmms30", "30-year fixed, weekly survey"],
    ["pmms15", "15-year fixed, weekly survey"],
  ].filter(([k]) => mr[k]);
  q("#rfRates").innerHTML = `<div class="viz-head"><h2 class="fin-h">Today's mortgage rates</h2><button class="btn btn-sm" type="button" id="rfUpdate">Update rates now</button></div>
    ${
      rateRows.length
        ? `<div class="fin-scroll"><table class="viz-tbl rf-tbl rf-rates"><tr><th>Loan</th><th>Rate</th><th>As of</th><th>Source</th></tr>${rateRows.map(([k, n]) => `<tr><td>${esc(n)}</td><td><b>${pct(mr[k].rate)}</b></td><td>${esc(fmtDay(mr[k].at))}</td><td class="muted">${esc(mr[k].src)}${mr[k].key ? ` (FRED ${esc(rates.series[mr[k].key]?.id || "")})` : ""}</td></tr>`).join("")}</table></div>
      <p class="fin-note">Daily averages of rates lenders actually locked (Optimal Blue) and Freddie Mac's weekly survey, from the St. Louis Fed's FRED. ${ratesAt ? `Updated ${esc(ratesAt)}; ` : ""}they refresh every morning. Your own quote depends on your lender, points and the loan's details, so add real quotes below when you shop.</p>`
        : `<p>No rate data yet. Press <b>Update rates now</b> (it takes about a minute), or wait for tomorrow morning's sync.</p>`
    }
    <p class="muted" role="status" id="rfRateMsg"></p>`;
  q("#rfUpdate").onclick = async (e) => {
    e.target.disabled = true;
    const msg = q("#rfRateMsg");
    const before = state.rates?.at || "";
    try {
      await startWorkflow("rates");
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        msg.textContent = i < 5 ? "Waiting for GitHub to start the rate update…" : "Fetching rates…";
        const r = await readJsonDoc("fin_rates").catch(() => null);
        if (r?.at && r.at !== before) {
          state.rates = r;
          return results(root, ctx, tip, kn);
        }
      }
      msg.textContent = "The rate update is taking longer than usual. Check the Finance sync run under the repo's Actions tab.";
    } catch (err) {
      msg.textContent = err?.message || String(err);
    } finally {
      e.target.disabled = false;
    }
  };

  const how = `<h2 class="fin-h">How this is figured</h2><ul>
    <li><b>Monthly payment</b> is principal, interest and mortgage insurance. Escrow (property tax and homeowner's insurance) is left out of the comparison because refinancing doesn't change it.</li>
    <li><b>Total cost</b> is everything you'd pay from today until the loan is paid off: cash at closing (fees, points and any cash you put down) plus every monthly payment. The current loan's total is its remaining payments.</li>
    <li><b>Interest, insurance &amp; fees</b> is the total cost minus what you owe today: what borrowing costs from here on. Cash you put down isn't counted as a cost there, since it pays off principal.</li>
    <li><b>Break-even</b> is the month from which you're ahead for good, counting everything paid so far plus what's still owed. If you'll sell or refinance again before then, refinancing costs you money.</li>
    <li>Conventional loans over 80% of the home's value add PMI (an estimate by credit score) until you owe 78% of today's value. FHA adds a 1.75% upfront premium (added to the loan) and a yearly premium; VA adds a funding fee unless you're exempt; USDA adds a 1% fee and 0.35% a year.</li>
    <li>The 20-year rate is estimated between the 30-year and 15-year rates (there's no free 20-year index). Adjustable-rate loans only appear as lender quotes, since there's no free ARM index; enter what the rate may reset to.</li>
    <li>The timing outlook reads public economic data. It shows which way things lean, not a forecast; nobody can reliably call mortgage rates.</li>
  </ul>`;
  q("#rfHow").innerHTML = how;

  if (cur.error) {
    q("#rfTop").innerHTML = `<h2 class="fin-h">Should you refinance?</h2><p>${esc(cur.error)} Upload your latest mortgage statement or fill in your loan below to see how each refinance option compares.</p>`;
    q("#rfCompare").innerHTML = "";
    q("#rfMi").hidden = true;
    drawQuotes(q("#rfQuotes"), () => results(root, ctx, tip, kn));
    drawOutlook(q("#rfOutlook"), rates, day, null, null, tip, () => results(root, ctx, tip, kn));
    return;
  }

  // ---- options ----
  const templates = optionTemplates(mr, cur, plan);
  const quotes = (state.doc.quotes || []).filter((x) => +x.rate > 0 && +x.years > 0).map((x, i) => ({ key: `q${i}`, name: x.name || `Quote ${i + 1}`, kind: "quote", years: +x.years, rate: +x.rate, points: +x.points || 0, fees: x.fees, arm: +x.armYears > 0 ? { years: +x.armYears, rate: +x.armRate || +x.rate } : null, noMi: x.noMi }));
  const options = [...templates, ...quotes].map((o) => evaluate(o, cur, plan));
  const rc = recastOption(cur, plan);
  if (rc && cur.type !== "fha" && cur.type !== "va" && cur.type !== "usda") options.push(rc);
  const v = verdict(cur, options);
  const bench = templates.find((t) => t.key === "c30") || templates[0];
  const trig = bench ? triggerRate(bench, cur, plan) : null;
  const trig15 = templates.find((t) => t.key === "c15");
  const trigger15 = trig15 ? triggerRate(trig15, cur, plan) : null;

  // ---- verdict at the top ----
  const payoffYm = addMonths(day, cur.monthsLeft - 1);
  const head = `<div class="fin-tiles rf-cur">
      ${tile(money2(cur.payment), `Your monthly payment now${cur.mi ? " (P&amp;I + mortgage insurance)" : " (principal &amp; interest)"}${cur.escrow ? `, plus ${money0(cur.escrow)} escrow` : ""}`)}
      ${tile(pct(cur.rate), `Your rate${cur.arm ? " (adjustable)" : ""}${cur.ltv ? ` · you owe ${Math.round(cur.ltv * 100)}% of the home's value` : ""}`)}
      ${tile(money0(cur.totalPaid), `Left to pay, ${money0(cur.cost)} of it interest${cur.s.totalMI ? " and insurance" : ""}`)}
      ${tile(fmtMonth(payoffYm), `Paid off in ${yrsMos(cur.monthsLeft)}`)}
    </div>`;
  let banner;
  if (!rates) banner = `<p class="rf-banner amb">Rates haven't loaded yet. Press <b>Update rates now</b> under Today's mortgage rates.</p>`;
  else if (v.level === "yes") {
    const b = v.best;
    banner = `<p class="rf-banner pos"><b>Yes, refinancing is better in every way.</b> The ${esc(nm(b))} at ${pct(b.rate)}${b.arm ? ` (adjustable; this assumes ${pct(b.arm.rate)} after ${b.arm.years} years)` : ""} lowers your monthly payment by <b>${money0(-b.monthlyChange)}</b> and your total cost by <b>${money0(-b.totalChange)}</b>${b.breakEven !== null ? `, and pays for itself in ${yrsMos(b.breakEven)}` : ""}.${v.every.length > 1 ? ` ${v.every.length - 1} other option${v.every.length > 2 ? "s" : ""} (${v.every.slice(1).map((o) => esc(o.name)).join("; ")}) also win${v.every.length > 2 ? "" : "s"} on both.` : ""}${b.monthsChange > 0 ? ` It does add ${yrsMos(b.monthsChange)} to your payoff date, and still costs less overall.` : ""}</p>`;
  } else if (v.level === "mixed") {
    const parts = [];
    if (v.monthly?.lowerMonthly) parts.push(`The ${esc(nm(v.monthly))} would lower your payment by ${money0(-v.monthly.monthlyChange)} a month but cost ${money0(v.monthly.totalChange)} more in total${v.monthly.monthsChange > 0 ? `, mostly because it adds ${yrsMos(v.monthly.monthsChange)} of payments` : ""}.`);
    if (v.total?.lowerTotal && v.total !== v.monthly) parts.push(`The ${esc(nm(v.total))} would save ${money0(-v.total.totalChange)} in total but raise your payment by ${money0(v.total.monthlyChange)} a month.`);
    banner = `<p class="rf-banner amb"><b>Not a clear win yet.</b> No option lowers both your monthly payment and your total cost. ${parts.join(" ")}</p>`;
  } else banner = `<p class="rf-banner neg"><b>Keep your current loan for now.</b> At today's rates no option lowers your monthly payment or your total cost.</p>`;
  const trigLine =
    rates && bench
      ? trig
        ? `<p class="fin-note">A ${esc(bench.name.toLowerCase())} wins on both counts at <b>${pct(trig, 2)}</b> or lower (today ${pct(bench.rate)}${bench.rate > trig ? `, ${(bench.rate - trig).toFixed(2)} points to go` : ""})${trigger15 ? `; a 15-year at ${pct(trigger15, 2)} or lower (today ${pct(trig15.rate)})` : ""}, with the closing costs and cash in your plan.</p>`
        : `<p class="fin-note">With the closing costs and cash in your plan, a ${esc(bench.name.toLowerCase())} can't lower both your payment and your total cost at any rate${trigger15 ? `; a 15-year would at ${pct(trigger15, 2)} or lower (today ${pct(trig15.rate)})` : ""}.</p>`
      : "";
  const warn = [cur.prepayPenalty ? "Your loan has a prepayment penalty, which isn't counted here. Ask your servicer what it would cost." : "", cur.arm ? "Your loan is adjustable, so its payment can change; a fixed-rate refinance also buys certainty." : "", cur.monthsHow === null ? "" : "", loanIn.asOf && loanIn.asOf < `${+day.slice(0, 4) - 1}${day.slice(4)}` ? `The balance is from ${fmtDay(loanIn.asOf)}; update it from a recent statement for a closer comparison.` : ""].filter(Boolean);
  q("#rfTop").innerHTML = `<h2 class="fin-h">Should you refinance?</h2>${banner}${head}${trigLine}${warn.map((w) => `<p class="fin-alert warn">${esc(w)}</p>`).join("")}`;

  drawMi(q("#rfMi"), cur, loanIn, plan, day, tip);

  // ---- comparison ----
  const row = (o) => {
    const ev = o.everyWay ? `<span class="fin-pill rf-pill pos">Better in every way</span>` : o.lowerMonthly ? `<span class="fin-pill rf-pill amb">Lower payment only</span>` : o.lowerTotal ? `<span class="fin-pill rf-pill amb">Lower total only</span>` : `<span class="fin-pill rf-pill neg">Worse</span>`;
    return `<tr><td>${esc(o.name)}${o.est ? ' <span class="muted">(est.)</span>' : ""}<br>${ev}</td><td>${pct(o.rate)}${o.points ? `<br><small class="muted">${o.points} pt</small>` : ""}</td><td>${money0(o.payment)}<br><small class="${cls(o.monthlyChange)}">${signed0(o.monthlyChange)}</small></td><td>${money0(o.totalPaid)}<br><small class="${cls(o.totalChange)}">${signed0(o.totalChange)}</small></td><td>${money0(o.cost)}</td><td>${fmtMonth(addMonths(day, o.months - 1))}<br><small class="muted">${o.monthsChange ? `${o.monthsChange > 0 ? "+" : "−"}${yrsMos(Math.abs(o.monthsChange))}` : "same"}</small></td><td>${money0(o.cash)}</td><td>${o.breakEven === null ? "Never" : o.breakEven === 0 ? "Right away" : yrsMos(o.breakEven)}</td>${plan.stayYears ? `<td class="${cls(-o.stay?.ahead || 0)}">${o.stay ? signed0(o.stay.ahead) : "—"}</td>` : ""}</tr>`;
  };
  const sorted = [...options].sort((a, b) => b.everyWay - a.everyWay || a.totalChange - b.totalChange);
  const chartOpts = sorted.filter((o) => o.kind !== "recast").slice(0, 4);
  q("#rfCompare").innerHTML = `<h2 class="fin-h">Options compared with keeping your loan</h2>
    <div class="fin-scroll"><table class="viz-tbl rf-tbl">
      <tr><th>Option</th><th>Rate</th><th>Monthly</th><th>Total cost</th><th>Interest, insurance &amp; fees</th><th>Paid off</th><th>Cash at closing</th><th>Break-even</th>${plan.stayYears ? `<th>Ahead after ${esc(plan.stayYears)} yr</th>` : ""}</tr>
      <tr class="rf-curRow"><td>Keep your current loan</td><td>${pct(cur.rate)}</td><td>${money0(cur.payment)}</td><td>${money0(cur.totalPaid)}</td><td>${money0(cur.cost)}</td><td>${fmtMonth(payoffYm)}</td><td>$0</td><td>—</td>${plan.stayYears ? "<td>—</td>" : ""}</tr>
      ${sorted.map(row).join("")}
    </table></div>
    <p class="fin-note">Green is better than keeping your loan, red is worse. Rates are today's averages${plan.points ? ` less ${plan.points} point${plan.points === 1 ? "" : "s"} bought` : ""}; closing costs are ${plan.closingCost ? money0(plan.closingCost) : `${plan.closingPct}% of the loan`}${plan.roll ? ", rolled into the loan" : ", paid in cash"}${+plan.cashDown ? `, and ${money0(+plan.cashDown)} goes toward the balance` : ""}.</p>
    ${chartOpts.length ? `<h3>Ahead or behind, month by month</h3><p class="muted fin-sub">How far ahead (above the line) or behind each option leaves you compared with keeping your loan, counting everything paid plus what's still owed. Where a line crosses zero is its break-even.</p><div id="rfChart" class="viz-box"></div>${legend(chartOpts.map((o, i) => [`s${i + 1}`, o.name]))}` : ""}
    <h3>Each option in detail</h3>
    ${sorted.map((o) => details(o, cur, plan, day)).join("")}`;
  if (chartOpts.length) {
    const horizon = Math.min(Math.max(...chartOpts.map((o) => o.curNet.length - 1)), 480);
    lineChart(
      q("#rfChart"),
      chartOpts.map((o, i) => ({ name: o.name, cls: `s${i + 1}`, pts: o.curNet.slice(0, horizon + 1).map((c, m) => [m, c - o.newNet[m]]).filter((_, m) => m % 3 === 0 || m === horizon) })),
      tip,
      { kind: "months", fmt: (v) => (v === 0 ? "$0" : `${v > 0 ? "+" : "−"}${short(Math.abs(v))}`), zero: true },
    );
  }

  drawQuotes(q("#rfQuotes"), () => results(root, ctx, tip, kn));
  drawOutlook(q("#rfOutlook"), rates, day, cur, { v, bench, trig, trig15, trigger15, plan }, tip, () => results(root, ctx, tip, kn));
}

function details(o, cur, plan, day) {
  const lines = [];
  if (o.kind === "recast") {
    lines.push(`Put ${money0(o.cashDown)} toward your current loan and ask your servicer to recast (re-amortize) it: same rate and payoff date, lower payment. Recast fees are usually $150 to $500 (${money0(o.closing)} assumed). FHA, VA and USDA loans can't be recast, and not every servicer offers it.`);
    lines.push(`New monthly payment ${money2(o.payment)} (${signed0(o.monthlyChange)}), total cost ${money0(o.totalPaid)} (${signed0(o.totalChange)}).`);
    lines.push(`Compare it with the refinance options: it shows what the same cash does without a new loan.`);
  } else {
    const parts = [`what you owe today, ${money0(cur.balance)}`];
    if (o.cashDown) parts.push(`minus ${money0(o.cashDown)} you put down`);
    if (plan.roll && o.closing + o.pointsCost) parts.push(`plus ${money0(o.closing + o.pointsCost)} of closing costs${o.pointsCost ? " and points" : ""}`);
    if (o.upfront) parts.push(`plus the ${esc(o.upfrontWhat)}, ${money0(o.upfront)}`);
    lines.push(`New loan of <b>${money0(o.amount)}</b>: ${parts.join(", ")}.${o.ltv ? ` That's ${Math.round(o.ltv * 100)}% of the home's value.` : ""}`);
    lines.push(`Rate ${pct(o.rate)}${o.kind !== "quote" && o.points ? ` (${pct(o.marketRate)} today's average, less ${o.points} point${o.points === 1 ? "" : "s"})` : o.kind !== "quote" ? " (today's average)" : " (your quote)"}${o.arm ? `, fixed ${o.arm.years} years, then assumed ${pct(o.arm.rate)}` : ""}. Monthly principal and interest ${money2(o.pi)}${o.payment - o.pi > 0.5 ? ` plus ${money2(o.payment - o.pi)} ${o.kind === "fha" ? "MIP" : o.kind === "usda" ? "annual fee" : "PMI"} (${esc(o.miWhat)})` : ""}.`);
    lines.push(`Cash at closing <b>${money0(o.cash)}</b>${o.cash ? `: ${[o.cashDown ? `${money0(o.cashDown)} down` : "", !plan.roll && o.closing ? `${money0(o.closing)} closing costs` : "", !plan.roll && o.pointsCost ? `${money0(o.pointsCost)} for points` : ""].filter(Boolean).join(", ")}` : ""}.`);
    lines.push(`Over the life of the loan you'd pay ${money0(o.totalPaid)} (${money0(o.interest)} interest${o.s.totalMI ? `, ${money0(o.s.totalMI)} mortgage insurance` : ""}), ${o.totalChange < 0 ? `<b class="pos">${money0(-o.totalChange)} less</b>` : `<b class="neg">${money0(o.totalChange)} more</b>`} than keeping your loan, finishing ${fmtMonth(addMonths(day, o.months - 1))}.`);
    if (o.breakEven !== null) lines.push(`You're ahead for good after ${o.breakEven === 0 ? "the first month" : yrsMos(o.breakEven)}${o.stay ? `; if you sell or refinance again in ${plan.stayYears} years you'd be ${o.stay.ahead >= 0 ? `${money0(o.stay.ahead)} ahead` : `${money0(-o.stay.ahead)} behind`}` : ""}.`);
    else lines.push(`It never catches up with keeping your loan.`);
    if (o.matchPayoff)
      lines.push(`Paid off by your current payoff date instead (${money2(o.matchPayoff.payment)} a month, ${signed0(o.matchPayoff.monthlyChange)}): total ${money0(o.matchPayoff.totalPaid)}, ${o.matchPayoff.totalChange < 0 ? `${money0(-o.matchPayoff.totalChange)} less` : `${money0(o.matchPayoff.totalChange)} more`} than keeping your loan. Most loans let you pay extra like this without a penalty.`);
    const notes = {
      conv: o.years === 15 ? "Shorter term: a higher payment, but the lowest rate and by far the least interest." : o.years === 20 ? "A middle ground: a shorter payoff than 30 years with a payment between the two." : o.jumbo ? "The new loan is over the conforming limit, so it's priced as a jumbo, which usually needs more equity and stronger credit." : "The usual refinance: the lowest payment of the fixed-rate options, but the most interest over time.",
      fha: o.streamline ? "An FHA streamline refinance needs little paperwork and often no appraisal." : "FHA loans accept lower credit scores and less equity, but add mortgage insurance; usually worth it only if a conventional loan isn't available to you.",
      va: o.irrrl ? "A VA streamline (IRRRL) needs little paperwork and has a small 0.5% funding fee." : "VA loans have no monthly mortgage insurance; the funding fee is added to the loan.",
      usda: "A USDA streamline refinance needs little paperwork.",
      quote: o.arm ? `An adjustable rate: after ${o.arm.years} years the rate resets with the market, so the later numbers are a guess.` : "From a lender quote you added.",
    };
    if (notes[o.kind]) lines.push(esc(notes[o.kind]));
  }
  return `<details class="rf-opt"><summary><b>${esc(o.name)}</b> · ${pct(o.rate)} · ${money0(o.payment)}/mo <span class="${cls(o.monthlyChange)}">(${signed0(o.monthlyChange)})</span> · total <span class="${cls(o.totalChange)}">${signed0(o.totalChange)}</span></summary><ul>${lines.map((l) => `<li>${l}</li>`).join("")}</ul></details>`;
}

function drawMi(el, cur, loanIn, plan, day, tip) {
  const p = miPlan(cur, { origValue: loanIn.origValue, origDate: loanIn.origDate, termYears: loanIn.termYears, growth: plan.growth, appraisal: plan.appraisal, today: day });
  el.hidden = p.type === "va" && !p.mi;
  if (el.hidden) return;
  if (p.none) {
    el.innerHTML = `<h2 class="fin-h">Mortgage insurance</h2><p class="muted">${esc(p.none)}</p>`;
    return;
  }
  const ov = +loanIn.origValue || 0;
  const auto = p.autoEnd;
  const when = (r) => (r.now ? "Now" : r.when === null || r.when === undefined ? "—" : `${yrsMos(r.when)}<br><small class="muted">${fmtMonth(addMonths(day, r.when))}</small>`);
  el.innerHTML = `<h2 class="fin-h">Mortgage insurance</h2>
    <p class="rf-banner ${p.verdict.level === "act" ? "pos" : "amb"}">${esc(p.verdict.text)}</p>
    <div class="fin-tiles">
      ${tile(money2(p.mi), `${p.type === "fha" ? "FHA premium (MIP)" : p.type === "usda" ? "USDA annual fee" : "PMI"} a month, ${money0(p.mi * 12)} a year`)}
      ${tile(`${Math.round(p.ltv * 1000) / 10}%`, `You owe of today's ${money0(p.value)} value (equity ${money0(p.value - p.balance)})`)}
      ${ov ? tile(`${Math.round((p.balance / ov) * 1000) / 10}%`, `You owe of the original ${money0(ov)} value`) : ""}
      ${auto !== null && auto !== undefined ? tile(yrsMos(auto), `Until it ends on its own, about ${money0(p.mi * auto)} more`) : ""}
    </div>
    <div class="fin-scroll"><table class="viz-tbl rf-tbl rf-mi"><tr><th>Way to drop it</th><th>When</th><th>Pay down now to qualify</th><th>Saves</th></tr>
      ${p.routes.map((r) => `<tr><td><b>${esc(r.name)}</b><br><small class="muted">${esc(r.text)}</small></td><td>${when(r)}</td><td>${r.lump > 0 ? `${money0(r.lump)}${r.lumpSaves ? `<br><small class="muted">${money0(r.lumpSaves)} less insurance (~${(r.lumpYield * 100).toFixed(1)}%/yr)</small>` : ""}` : r.now ? "Nothing" : "—"}</td><td>${r.saves > 0 ? `<span class="pos">${money0(r.saves)}</span>${r.cost ? `<br><small class="muted">after the ${money0(r.cost)} appraisal</small>` : ""}` : "—"}</td></tr>`).join("")}
    </table></div>
    <h3>What you owe vs the home's value</h3>
    <div id="rfMiChart" class="viz-box"></div>
    ${legend([["s1", `Of today's value${p.growth ? `, growing ${(p.growth * 100).toFixed(1)}% a year` : ""}`], ...(ov ? [["s2", "Of the original value"]] : []), ["s5", "80%, 78% and 75% limits", true]])}
    <p class="fin-note">On your current payment schedule. Paying down to qualify saves the insurance until that route would have qualified anyway; the yearly percent is that saving plus your loan's rate, as a share of the extra payment. Servicers also require a good payment history (no payment 30+ days late in the last year) and no second mortgage, and may still order their own appraisal.</p>`;
  const rows = cur.s.rows;
  const g = p.growth;
  const H = Math.min(rows.length, Math.max(120, (auto || 0) + 24));
  const pts1 = [],
    pts2 = [];
  for (let m = 0; m <= H; m += 3) {
    const bal = m ? rows[m - 1]?.bal ?? 0 : cur.balance;
    pts1.push([m, (bal / (p.value * (1 + g) ** (m / 12))) * 100]);
    if (ov) pts2.push([m, (bal / ov) * 100]);
  }
  lineChart(el.querySelector("#rfMiChart"), [{ name: "Owed vs today's value", cls: "s1", pts: pts1 }, ...(ov ? [{ name: "Owed vs original value", cls: "s2", pts: pts2 }] : [])], tip, {
    kind: "months",
    fmt: (v) => `${Math.round(v)}%`,
    hlines: [
      { y: 80, label: "80%", cls: "s5" },
      { y: 78, label: "78%", cls: "s5" },
      { y: 75, label: "75%", cls: "s5" },
    ],
    H: 200,
  });
}

function drawQuotes(el, redraw) {
  const quotes = state.doc.quotes || [];
  const F = [
    ["name", "Lender / loan", "text"],
    ["rate", "Rate (%)", "number"],
    ["years", "Term (years)", "number"],
    ["points", "Points", "number"],
    ["fees", "Closing costs ($)", "number"],
    ["armYears", "ARM: fixed for (years)", "number"],
    ["armRate", "ARM: rate after (%)", "number"],
  ];
  el.innerHTML = `<h2 class="fin-h">Lender quotes</h2>
    <p class="muted fin-sub">Add real quotes as you shop (from each lender's Loan Estimate) to compare them with the market averages above. Leave the ARM fields blank for a fixed rate. Blank closing costs use your plan's.</p>
    <div id="rfQList" class="fin-grid">${
      quotes.length
        ? quotes.map((x, i) => `<fieldset class="manual-row" data-i="${i}"><legend>${esc(x.name || `Quote ${i + 1}`)}</legend><div class="set-grid">${F.map(([k, l, t]) => `<label>${esc(l)}<input data-q="${k}" type="${t}"${t === "number" ? ' step="any" min="0"' : ""} value="${esc(x[k] ?? "")}"></label>`).join("")}</div><div class="btn-row"><button class="btn btn-sm" type="button" data-drop="${i}">Remove</button></div></fieldset>`).join("")
        : `<p class="muted">None yet.</p>`
    }</div>
    <div class="btn-row"><button class="btn" type="button" id="rfAddQ">Add a quote</button></div>`;
  const collect = () =>
    el.querySelectorAll("fieldset[data-i]").forEach((fs) => {
      const x = quotes[+fs.dataset.i];
      fs.querySelectorAll("[data-q]").forEach((inp) => {
        x[inp.dataset.q] = inp.type === "number" ? (inp.value === "" ? undefined : +inp.value) : inp.value.trim() || undefined;
      });
    });
  const commit = async () => {
    collect();
    state.doc.quotes = quotes;
    redraw();
    try {
      await save();
    } catch (err) {
      el.insertAdjacentHTML("beforeend", `<p class="error">Couldn't save: ${esc(err?.message || err)}</p>`);
    }
  };
  el.querySelector("#rfQList").addEventListener("change", commit);
  el.querySelectorAll("[data-drop]").forEach((b) => (b.onclick = () => (collect(), quotes.splice(+b.dataset.drop, 1), commit())));
  el.querySelector("#rfAddQ").onclick = () => {
    collect();
    quotes.push({ years: 30 });
    state.doc.quotes = quotes;
    redraw();
    document.querySelector("#rfQList fieldset:last-of-type input")?.focus();
  };
}

function drawOutlook(el, rates, day, cur, ctx, tip, redraw) {
  if (!rates?.series) {
    el.innerHTML = `<h2 class="fin-h">When to refinance</h2><p class="muted">The timing outlook appears once rate data has loaded.</p>`;
    return;
  }
  const o = outlook(rates, day);
  const DIR = { down: ["Lower rates", "pos"], up: ["Higher rates", "neg"], flat: ["Neither way", ""] };
  const leanText = o.lean === "down" ? "lean toward lower mortgage rates ahead" : o.lean === "up" ? "lean toward higher mortgage rates ahead" : "are mixed";
  let advice = "";
  if (cur && ctx) {
    const { v, bench, trig, plan } = ctx;
    const closingNote = `Each refinance costs roughly ${plan.closingCost ? money0(plan.closingCost) : `${plan.closingPct}% of the loan`} in fees`;
    if (v.level === "yes") {
      const b = v.best;
      advice =
        o.lean === "down"
          ? `Refinancing already pays, and the signals hint rates could ease further. Waiting for a lower rate is a gamble; locking in the savings now and refinancing again later only makes sense if rates fall enough to cover another round of fees. ${closingNote}, so a second refinance usually needs about another point of rate drop. A lender's "float down" option can help.`
          : o.lean === "up"
            ? `Refinancing already pays and the signals lean toward higher rates, so this looks like a good time to lock. The ${esc(nm(b))} breaks even in ${b.breakEven === null ? "—" : yrsMos(b.breakEven)}.`
            : `Refinancing already pays at today's rates. The economic signals don't point clearly either way, so there's no strong reason to wait.`;
    } else if (trig && bench) {
      const gap = bench.rate - trig;
      advice = `Watch for the ${esc(bench.name.toLowerCase())} average to reach <b>${pct(trig, 2)}</b> (${gap.toFixed(2)} points below today's ${pct(bench.rate)}). ${o.lean === "down" ? "The signals lean toward lower rates, so that could come into reach; check back as the data updates each morning." : o.lean === "up" ? "The signals lean toward higher rates, so a drop that size may take a while." : "The signals are mixed, so there's no clear sign of when it might get there."} ${gap > 1.5 ? "A drop that large usually takes a recession or a sharp fall in inflation." : ""}`;
    } else advice = `With your plan's costs, refinancing into a fixed loan wouldn't lower both your payment and your total cost at any rate. Lower closing costs, a lender credit, or a shorter term would change that.`;
  }
  el.innerHTML = `<h2 class="fin-h">When to refinance</h2>
    <p>${o.down + o.up + 0 ? `Of ${o.signals.length} economic signals, <b>${o.down}</b> point to lower mortgage rates and <b>${o.up}</b> to higher; overall they ${leanText}.` : `The economic signals ${leanText}.`}${o.percentile !== null && o.p30 ? ` Today's ${pct(o.p30[1], 2)} average 30-year rate is higher than ${Math.round(o.percentile * 100)}% of the weeks in the last five years.` : ""}</p>
    ${advice ? `<p class="rf-banner ${ctx?.v?.level === "yes" ? "pos" : "amb"}">${advice}</p>` : ""}
    <div class="fin-scroll"><table class="viz-tbl rf-tbl rf-sig"><tr><th>Signal</th><th>Now</th><th>Points to</th><th>Why it matters</th></tr>${o.signals.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.value)}</td><td class="${DIR[s.dir][1]}">${DIR[s.dir][0]}</td><td class="muted">${esc(s.why)}</td></tr>`).join("")}</table></div>
    <div class="viz-head"><h3>Mortgage rates and the 10-year Treasury</h3><select id="rfRange">${[[1, "1 year"], [5, "5 years"], [25, "25 years"]].map(([y, t]) => `<option value="${y}"${state.range === y ? " selected" : ""}>${t}</option>`).join("")}</select></div>
    <div id="rfHist" class="viz-box"></div>
    ${legend([["s1", "30-year fixed"], ["s2", "15-year fixed"], ["s3", "10-year Treasury"], ...(cur ? [["s4", "Your rate", true]] : []), ...(ctx?.trig ? [["s5", "Rate where refinancing wins on both", true]] : [])])}
    <p class="fin-note">Mortgage rates track the 10-year Treasury yield plus a spread for lender risk and prepayment. Sources: Freddie Mac PMMS, Treasury yields, the effective fed funds rate, CPI, unemployment and 5-year breakeven inflation, all from FRED.</p>`;
  const since = new Date(Date.now() - state.range * 365.25 * 864e5).toISOString().slice(0, 10);
  const ser = (k, name, c) => ({ name, cls: c, pts: (rates.series[k]?.pts || []).filter((p) => p[0] >= since).map((p) => [Date.parse(`${p[0]}T00:00:00Z`), p[1]]) });
  const t10 = ser("t10", "10-year Treasury", "s3");
  if (state.range > 1) t10.pts = t10.pts.filter((_, i, a) => i % 5 === 0 || i === a.length - 1);
  lineChart(el.querySelector("#rfHist"), [ser("pmms30", "30-year fixed", "s1"), ser("pmms15", "15-year fixed", "s2"), t10], tip, {
    kind: "time",
    fmt: (v) => `${(+v).toFixed(v % 1 ? 1 : 0)}%`,
    hlines: [...(cur ? [{ y: cur.rate, label: "Your rate", cls: "s4" }] : []), ...(ctx?.trig ? [{ y: ctx.trig, label: "Refinancing wins on both", cls: "s5" }] : [])],
  });
  el.querySelector("#rfRange").onchange = (e) => {
    state.range = +e.target.value;
    redraw();
  };
}

export { latest };
