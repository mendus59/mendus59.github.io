// Tax forms on the Taxes tab: upload a PDF (read in this browser by taxforms.js), check and fix what was found, save
// only the form type, year, payer name and dollar boxes to private/fin_taxforms, and use them in a full-year
// federal estimate and against what Plaid saw. Nothing here is tax advice: the numbers are approximate.

import { FORMS, readFile, parseForms } from "./taxforms.js";

const r2 = (n) => Math.round(n * 100) / 100;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const money = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (n) => (n < 0 ? "−" : "") + "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const tile = (v, label, cls = "") => `<div class="fin-tile"><b class="${cls}">${v}</b><span>${label}</span></div>`;
const fmtDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

// ---------- federal tables (2025 and 2026; later years use the latest) ----------

export const STATUS = { single: "Single", mfj: "Married filing jointly", mfs: "Married filing separately", hoh: "Head of household" };
const TABLES = {
  2025: {
    std: { single: 15750, mfj: 31500, mfs: 15750, hoh: 23625 },
    // Top of each bracket for 10, 12, 22, 24, 32, 35% (37% above).
    brackets: {
      single: [11925, 48475, 103350, 197300, 250525, 626350],
      mfj: [23850, 96950, 206700, 394600, 501050, 751600],
      mfs: [11925, 48475, 103350, 197300, 250525, 375800],
      hoh: [17000, 64850, 103350, 197300, 250500, 626350],
    },
    // Qualified dividends and capital gains: 0% up to the first, 15% up to the second, 20% above.
    cg: { single: [48350, 533400], mfj: [96700, 600050], mfs: [48350, 300000], hoh: [64750, 566700] },
    ssBase: 176100,
    salt: 40000,
    pmi: false,
  },
  2026: {
    std: { single: 16100, mfj: 32200, mfs: 16100, hoh: 24150 },
    brackets: {
      single: [12400, 50400, 105700, 201775, 256225, 640600],
      mfj: [24800, 100800, 211400, 403550, 512450, 768700],
      mfs: [12400, 50400, 105700, 201775, 256225, 384350],
      hoh: [17700, 67450, 105700, 201750, 256200, 640600],
    },
    cg: { single: [49450, 545500], mfj: [98900, 613700], mfs: [49450, 306850], hoh: [66200, 579600] },
    ssBase: 184500,
    salt: 40400,
    pmi: true, // mortgage insurance premiums are deductible again from 2026
  },
};
const RATES = [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37];
export const tableFor = (y) => TABLES[y] || TABLES[Math.max(...Object.keys(TABLES).map(Number).filter((k) => k <= y))] || TABLES[2025];

export function bracketTax(income, tops) {
  let tax = 0,
    lo = 0;
  for (let i = 0; i < RATES.length; i++) {
    const hi = tops[i] ?? Infinity;
    if (income > lo) tax += (Math.min(income, hi) - lo) * RATES[i];
    lo = hi;
  }
  return tax;
}
export const marginalRate = (taxable, tops) => RATES[tops.findIndex((t) => taxable <= t)] ?? 0.37;

// ---------- saved forms ----------

// Sum of one box across a year's forms of a type (optionally only some forms).
const boxSum = (forms, type, key, pick = () => true) => r2(sum(forms.filter((f) => f.type === type && pick(f)).map((f) => +f.boxes?.[key] || 0)));
export const formsFor = (all, y) => (all || []).filter((f) => String(f.year) === String(y));

// What the 1098s add to the home office's regular method: mortgage interest, property tax and home insurance.
export function from1098(forms) {
  const l = forms.filter((f) => f.type === "1098");
  if (!l.length) return null;
  const interest = boxSum(l, "1098", "interest") + boxSum(l, "1098", "points");
  const propertyTax = boxSum(l, "1098", "propertyTax");
  const insurance = boxSum(l, "1098", "insurance");
  return { interest: r2(interest), propertyTax, insurance, mip: boxSum(l, "1098", "mip"), total: r2(interest + propertyTax + insurance) };
}

// ---------- projecting a year from the one before ----------

// For a year that's still underway (or whose forms haven't arrived), fill each form type it's missing from last
// year's forms (or last year's return), scaled by how this year's bank activity compares with last year's. Income
// seen so far this year is stretched to a full year. Projected forms are never saved.
export function projectYear(year, y, yPrev, all, today) {
  const yr = +year;
  const cur = formsFor(all, yr);
  const prev = formsFor(all, yr - 1);
  const ret = prev.find((f) => f.type === "1040");
  const start = new Date(`${yr}-01-01T00:00:00`),
    end = new Date(`${yr + 1}-01-01T00:00:00`);
  const now = new Date(`${today}T12:00:00`);
  const frac = now >= end ? 1 : Math.max(1 / 12, (now - start) / (end - start));
  const full = (v) => r2((v || 0) / frac);
  const yAdj = frac < 1 ? { ...y, contract: full(y.contract), pay: full(y.pay), interestIn: full(y.interestIn), dividendsIn: full(y.dividendsIn), projected: frac } : y;
  const notes = [];
  if (frac < 1 && (y.contract || y.pay)) notes.push(`Income your banks saw through ${fmtDay(today)} is stretched to the full year (×${(1 / frac).toFixed(2)}).`);
  const has = (t) => cur.some((f) => f.type === t);
  const ratio = (a, b) => (a > 0 && b > 0 ? a / b : 1);
  const scaleOf = { "W-2": ratio(yAdj.pay, yPrev?.pay), 1098: ratio(frac < 1 ? full(y.mortgagePaid?.total) : y.mortgagePaid?.total, yPrev?.mortgagePaid?.total), "1098-E": ratio(frac < 1 ? full(y.studentPaid?.total) : y.studentPaid?.total, yPrev?.studentPaid?.total), "1099-INT": ratio(yAdj.interestIn, yPrev?.interestIn), "1099-DIV": ratio(yAdj.dividendsIn, yPrev?.dividendsIn) };
  const pct = (r) => (Math.abs(r - 1) < 0.005 ? "same as last year" : `${r > 1 ? "up" : "down"} ${Math.round(Math.abs(r - 1) * 100)}% from what your banks saw last year`);
  const projected = [];
  for (const t of ["W-2", "1098", "1098-E", "1099-INT", "1099-DIV"]) {
    if (has(t)) continue;
    const src = prev.filter((f) => f.type === t);
    // Bank-seen interest and dividends only stand for the form when they covered most of it last year.
    const covered = t === "1099-INT" ? (yPrev?.interestIn || 0) >= 0.5 * boxSum(src, t, "interest") : t === "1099-DIV" ? (yPrev?.dividendsIn || 0) >= 0.5 * boxSum(src, t, "ordinary") : true;
    const r = covered ? Math.min(3, Math.max(0, scaleOf[t])) : 1;
    for (const f of src) projected.push({ ...f, id: `proj-${f.id}`, year: yr, projected: true, boxes: Object.fromEntries(Object.entries(f.boxes || {}).map(([k, v]) => [k, k === "principal" ? v : r2(v * r)])) });
    if (src.length) notes.push(`${FORMS[t].name.split(" · ")[0]}: from your ${yr - 1} form${src.length > 1 ? "s" : ""}, ${pct(r)}.`);
  }
  // No forms last year but a return: wages, withholding, interest and dividends from it.
  if (ret && !has("W-2") && !prev.some((f) => f.type === "W-2") && ret.boxes.wages) {
    const r = Math.min(3, ratio(yAdj.pay, yPrev?.pay));
    projected.push({ id: "proj-1040-w2", type: "W-2", year: yr, projected: true, issuer: `${yr - 1} return`, who: "me", boxes: { wages: r2(ret.boxes.wages * r), fedWithheld: r2((ret.boxes.withheld || 0) * r) } });
    notes.push(`W-2 wages and withholding: from your ${yr - 1} return, ${pct(r)}.`);
  }
  if (ret && !has("1099-INT") && !prev.some((f) => f.type === "1099-INT") && ret.boxes.interest) {
    projected.push({ id: "proj-1040-int", type: "1099-INT", year: yr, projected: true, issuer: `${yr - 1} return`, boxes: { interest: ret.boxes.interest } });
    notes.push(`Interest: ${money0(ret.boxes.interest)} from your ${yr - 1} return.`);
  }
  if (ret && !has("1099-DIV") && !prev.some((f) => f.type === "1099-DIV") && ret.boxes.ordinaryDiv) {
    projected.push({ id: "proj-1040-div", type: "1099-DIV", year: yr, projected: true, issuer: `${yr - 1} return`, boxes: { ordinary: ret.boxes.ordinaryDiv, qualified: ret.boxes.qualifiedDiv || 0 } });
    notes.push(`Dividends: ${money0(ret.boxes.ordinaryDiv)} from your ${yr - 1} return.`);
  }
  // Safe harbor: paying at least last year's total tax (110% above $150,000 AGI) avoids an underpayment penalty.
  const safe = ret?.boxes?.totalTax ? { lastTax: ret.boxes.totalTax, pct: (ret.boxes.agi || 0) > 150000 ? 110 : 100 } : null;
  return { y: yAdj, forms: [...cur.filter((f) => f.type !== "1040" && f.type !== "Sch C"), ...projected], projected, notes, safe, frac };
}

// ---------- the full-year federal estimate ----------

// y: the year's taxReport entry; est: plan.js taxEstimate (Schedule C write-offs incl. home office); prof: cfg.taxProfile.
export function fullEstimate(year, y, est, forms, prof = {}, homePct = 0) {
  const T = tableFor(+year);
  const status = STATUS[prof.status] ? prof.status : "mfj";
  const n = (k) => Math.max(0, +prof[k] || 0);
  const notes = [];

  const w2 = forms.filter((f) => f.type === "W-2");
  const mine = (f) => f.who !== "spouse";
  const wagesForms = boxSum(w2, "W-2", "wages");
  const wages = r2((w2.length ? wagesForms : y.pay) + n("otherWages"));
  if (!w2.length && y.pay) notes.push("No W-2 added yet, so wages use the take-home pay your bank saw, which is lower than the gross on a W-2.");

  const nec = forms.filter((f) => f.type === "1099-NEC");
  const necTotal = boxSum(nec, "1099-NEC", "nec");
  // A 1099-NEC can miss a client, and deposits can miss a 1099: use whichever is larger.
  const deposits = y.contractFrom ? y.deposits : y.contract;
  const contract = r2(Math.max(necTotal, y.contract));
  const writeOffs = r2(Math.min(est.deductible, contract));
  const profit = r2(Math.max(0, contract - est.deductible));

  const ints = forms.filter((f) => f.type === "1099-INT");
  const interest = ints.length ? r2(boxSum(ints, "1099-INT", "interest") + boxSum(ints, "1099-INT", "treasury")) : y.interestIn || 0;
  const divs = forms.filter((f) => f.type === "1099-DIV");
  const ordinary = divs.length ? boxSum(divs, "1099-DIV", "ordinary") : y.dividendsIn || 0;
  const qualified = Math.min(ordinary, boxSum(divs, "1099-DIV", "qualified"));
  const capGain = boxSum(divs, "1099-DIV", "capGain");
  const sec199a = boxSum(divs, "1099-DIV", "sec199a");

  // Self-employment tax: Social Security part only up to what your W-2 Social Security wages leave of the base.
  const seBase = profit * 0.9235;
  const ssLeft = Math.max(0, T.ssBase - boxSum(w2, "W-2", "ssWages", mine));
  const se = profit >= 400 ? r2(Math.min(seBase, ssLeft) * 0.124 + seBase * 0.029) : 0;

  const total = wages + profit + interest + ordinary + capGain;
  // Student loan interest: up to $2,500, phased out at higher incomes, not when married filing separately.
  const sli = Math.min(2500, boxSum(forms, "1098-E", "interest"));
  const magi = total - se / 2;
  const [p0, p1] = status === "mfj" ? [170000, 200000] : [85000, 100000];
  const sliDed = status === "mfs" ? 0 : r2(sli * Math.max(0, Math.min(1, (p1 - magi) / (p1 - p0))));
  const agi = r2(total - se / 2 - sliDed);

  // Itemized: the part of mortgage interest and property tax the home office didn't already use.
  const h = from1098(forms) || { interest: 0, propertyTax: 0, insurance: 0, mip: 0 };
  const personal = 1 - (est.groups.find((g) => g.home)?.method === "regular" ? homePct / 100 : 0);
  const mortgageInt = r2(h.interest * personal);
  const salt = r2(Math.min((status === "mfs" ? T.salt / 2 : T.salt), h.propertyTax * personal + n("stateTax")));
  const pmi = T.pmi ? r2(h.mip * personal) : 0;
  const medical = r2(Math.max(0, (y.medical || 0) - agi * 0.075));
  const itemized = r2(mortgageInt + salt + pmi + (y.charity || 0) + medical);
  const standard = T.std[status];
  const deduction = Math.max(itemized, standard);

  // Qualified business income: 20% of the contract profit (after half the SE tax), and of REIT (199A) dividends.
  const preQbi = Math.max(0, agi - deduction);
  const prefIncome = Math.min(preQbi, qualified + capGain);
  const qbi = r2(Math.min(0.2 * Math.max(0, profit - se / 2) + 0.2 * sec199a, 0.2 * Math.max(0, preQbi - prefIncome)));
  const taxable = r2(Math.max(0, preQbi - qbi));

  // Ordinary income at the brackets; qualified dividends and capital gain distributions at 0/15/20%.
  const pref = Math.min(taxable, qualified + capGain);
  const ordinaryTaxable = taxable - pref;
  const [c0, c1] = T.cg[status];
  const at0 = Math.max(0, Math.min(taxable, c0) - ordinaryTaxable);
  const at15 = Math.max(0, Math.min(taxable, c1) - ordinaryTaxable - at0);
  const at20 = Math.max(0, pref - at0 - at15);
  const incomeTax = r2(bracketTax(ordinaryTaxable, T.brackets[status]) + at15 * 0.15 + at20 * 0.2);
  const tax = r2(incomeTax + se);

  // Already paid: withholding on the forms (and what you entered), plus payments to the IRS your bank saw.
  const withheld = r2(
    boxSum(w2, "W-2", "fedWithheld") + boxSum(forms, "1099-NEC", "fedWithheld") + boxSum(forms, "1099-INT", "fedWithheld") + boxSum(forms, "1099-DIV", "fedWithheld") + n("otherWithheld"),
  );
  const estimated = r2(sum((y.taxPaid || []).map((t) => t.amt)));
  const paid = r2(withheld + estimated);
  if (!w2.length && wages) notes.push("Without a W-2, withholding from your paychecks isn't counted, so what's left to pay is overstated.");

  return {
    status, standard, itemized, deduction, usesItemized: itemized > standard,
    wages, contract, necTotal, deposits, writeOffs, profit, interest, ordinary, qualified, capGain,
    se, sliDed, agi, qbi, taxable, incomeTax, tax, withheld, estimated, paid,
    owed: r2(tax - paid),
    marginal: marginalRate(ordinaryTaxable, T.brackets[status]),
    parts: { mortgageInt, salt, pmi, charity: y.charity || 0, medical },
    notes,
  };
}

// ---------- the panel ----------

let pending = []; // forms read from a PDF, waiting to be checked and saved (kept across redraws)
let readMsg = "";

const boxInputs = (type, boxes, prefix) =>
  Object.entries(FORMS[type].boxes)
    .map(([k, spec]) => `<label>${esc(spec.label)}<input data-box="${prefix}:${k}" type="number" step="0.01" value="${boxes?.[k] ?? ""}"></label>`)
    .join("");

let savedForms = [];
// Same type, year and amounts as a saved form, or as an earlier card: another copy of the same form.
const dupOf = (p, i) => {
  const key = (f) => `${f.type}|${f.year}|${Object.entries(f.boxes || {}).filter(([, v]) => v).sort().map(([k, v]) => `${k}=${v}`).join(",")}`;
  return savedForms.some((f) => key(f) === key(p)) ? "saved" : pending.slice(0, i).some((f) => key(f) === key(p)) ? "card" : "";
};

function reviewCard(p, i) {
  const dup = dupOf(p, i);
  return `<form class="tf-card" data-pending="${i}">
    ${dup ? `<p class="fin-note amb">Same amounts as ${dup === "saved" ? "a form you already saved" : "the form above"}, so it's probably another copy of it. Discard it unless it's a separate form.</p>` : ""}
    <div class="set-grid">
      <label>Form<select data-f="type">${Object.entries(FORMS).map(([k, f]) => `<option value="${esc(k)}"${k === p.type ? " selected" : ""}>${esc(f.name)}</option>`).join("")}</select></label>
      <label>Tax year<input data-f="year" type="number" min="2000" max="2100" value="${esc(p.year)}"></label>
      ${FORMS[p.type].issuer === null ? "" : `<label>${p.type === "W-2" ? "Employer" : p.type.startsWith("1098") ? "Lender" : "Payer"}<input data-f="issuer" maxlength="50" value="${esc(p.issuer)}"></label>`}
      ${p.type === "W-2" ? `<label>Whose W-2<select data-f="who"><option value="me">Mine</option><option value="spouse"${p.who === "spouse" ? " selected" : ""}>Spouse's</option></select></label>` : ""}
      ${boxInputs(p.type, p.boxes, i)}
    </div>
    <div class="btn-row"><button class="btn btn-primary" type="submit">Save this form</button><button class="btn" type="button" data-discard="${i}">Discard</button><span class="muted">${esc(p.file || "")}</span></div>
  </form>`;
}

function crossCheck(f, y, deposits) {
  const b = f.boxes || {};
  const line = (text, warn) => `<small class="tx-sub ${warn ? "amb" : "muted"}">${text}</small>`;
  if (f.type === "1098") {
    const escrow = (+b.propertyTax || 0) + (+b.insurance || 0) + (+b.mip || 0);
    const m = y.mortgagePaid || { total: 0, count: 0 };
    if (!m.count) return line("No mortgage payments found in your synced banks for this year.", true);
    const principal = m.total - (+b.interest || 0) - escrow;
    return line(`Banks saw ${m.count} mortgage payment${m.count === 1 ? "" : "s"} totaling ${money0(m.total)}: ${money0(+b.interest || 0)} interest + ${money0(escrow)} escrow (taxes and insurance) per this form${principal > 0 ? `, leaving about ${money0(principal)} for principal` : ""}.`, principal < 0);
  }
  if (f.type === "1098-E") {
    const s = y.studentPaid || { total: 0, count: 0 };
    return s.count ? line(`Banks saw ${money0(s.total)} in student loan payments; ${money0(+b.interest || 0)} of the year's payments was interest.`) : line("No student loan payments found in your synced banks for this year.", true);
  }
  if (f.type === "W-2") {
    if (!y.pay) return line("No paychecks found in your synced banks for this year.", true);
    const pct = b.wages ? Math.round((y.pay / b.wages) * 100) : 0;
    return line(`Take-home pay your banks saw: ${money0(y.pay)}${pct ? `, ${pct}% of the W-2 wages (the rest is tax, 401(k), HSA and benefits)` : ""}. If you have more than one W-2, compare against all of them.`);
  }
  if (f.type === "1099-NEC") {
    const d = deposits - (+b.nec || 0);
    return line(
      Math.abs(d) < 1 ? `Matches the ${money0(deposits)} in contract deposits your banks saw.` : `Contract deposits your banks saw: ${money0(deposits)} (${d > 0 ? `${money0(d)} more than this form, maybe another client` : `${money0(-d)} less than this form, maybe paid outside a synced account or in another year`}).`,
      Math.abs(d) >= 1,
    );
  }
  if (f.type === "Sch C") {
    const dep = deposits ?? y.contract ?? 0;
    return line(`Contract deposits your banks saw that year: ${money0(dep)}${dep && Math.abs(dep - (+b.receipts || 0)) > 1 ? ` (the return reports ${money0(+b.receipts || 0)})` : ""}.`);
  }
  if (f.type === "1040") return line(`Used for next year's estimate and its penalty-free minimum (safe harbor).`);
  if (f.type === "1099-INT") return line(`Interest your banks recorded: ${money0(y.interestIn || 0)}${y.interestIn ? "" : " (brokerage and savings interest often isn't synced as a transaction)"}.`);
  if (f.type === "1099-DIV") return line(`Dividends your synced accounts recorded: ${money0(y.dividendsIn || 0)}${y.dividendsIn ? "" : " (reinvested dividends often don't show as transactions)"}.`);
  return "";
}

// Adds the federal estimate and the tax forms panels to the Taxes tab.
// ctx: { year, y, est, cfg, today, homePct, forms (all saved), actions: { saveTaxForms(list), saveCfg(patch) } }
export function appendTaxPanels(root, ctx) {
  const { year, y, est, cfg, today, actions } = ctx;
  const all = ctx.forms || [];
  savedForms = all;
  const forms = formsFor(all, year);
  const prof = cfg.taxProfile || {};
  const pj = projectYear(year, y, ctx.yPrev, all, today);
  const f = fullEstimate(year, pj.y, est, pj.forms, prof, ctx.homePct);
  // Safe harbor: the smaller of 90% of this year's tax and 100/110% of last year's.
  const safeNeed = pj.safe ? r2(Math.min(0.9 * f.tax, (pj.safe.lastTax * pj.safe.pct) / 100)) : null;
  const projectedWithholding = pj.projected.some((x) => x.type === "W-2");
  const due = y.due.filter((d) => d >= today);
  const canSave = !!actions.saveTaxForms;

  const fed = document.createElement("div");
  fed.className = "panel";
  fed.id = "fedEstimate";
  const row = (label, v, cls = "") => `<tr class="${cls}"><td>${label}</td><td>${typeof v === "number" ? money0(v) : v}</td></tr>`;
  fed.innerHTML = `
    <h2 class="fin-h">Federal tax for ${esc(year)}</h2>
    <p class="muted fin-sub">Everything together: your tax forms below, the contract income and write-offs above, and payments your banks saw. Forms win over bank data where both exist.</p>
    <div class="fin-tiles">
      ${tile(money0(f.tax), `estimated federal tax · ${money0(f.incomeTax)} income + ${money0(f.se)} self-employment`)}
      ${tile(money0(f.paid), `${projectedWithholding ? "paid by year end (withholding projected)" : "paid so far"} · ${money0(f.withheld)} withheld + ${money0(f.estimated)} estimated payments`)}
      ${tile(money0(Math.abs(f.owed)), f.owed > 0 ? "left to pay" : f.owed < 0 ? "likely refund" : "nothing left to pay", f.owed > 0 ? "amb" : f.owed < 0 ? "pos" : "")}
      ${tile(f.owed > 0 && due.length ? money0(f.owed / due.length) : "—", f.owed > 0 && due.length ? `per payment on ${due.map((d) => esc(fmtDay(d))).join(", ")}` : f.owed > 0 ? `due when you file (by Apr 15, ${+year + 1})` : "no estimated payments needed")}
    </div>
    ${
      safeNeed != null
        ? `<p class="fin-note">To avoid an underpayment penalty, withholding plus estimated payments should reach at least ${money0(safeNeed)} for ${esc(year)} (${safeNeed < 0.9 * f.tax ? `${pj.safe.pct}% of last year's ${money0(pj.safe.lastTax)} total tax` : "90% of this year's estimate"}). ${f.paid >= safeNeed ? "You're on track for that." : `That's ${money0(safeNeed - f.paid)} more than the payments counted here.`}</p>`
        : ""
    }
    ${pj.notes.length ? `<details${pj.projected.length ? " open" : ""}><summary>Projected for ${esc(year)}</summary><ul class="fin-list">${pj.notes.map((t) => `<li>${esc(t)}</li>`).join("")}</ul><p class="muted fin-sub">Add this year's forms as they arrive and they replace these guesses.</p></details>` : ""}
    <div class="viz-filters fin-gap" id="taxProfile">
      <label>Filing status<select data-p="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}"${k === f.status ? " selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
      <label>Other household wages not on a W-2 here ($)<input data-p="otherWages" type="number" min="0" step="1" value="${esc(prof.otherWages ?? "")}"></label>
      <label>Their federal tax withheld ($)<input data-p="otherWithheld" type="number" min="0" step="1" value="${esc(prof.otherWithheld ?? "")}"></label>
      <label>State/local income tax paid ($)<input data-p="stateTax" type="number" min="0" step="1" value="${esc(prof.stateTax ?? "")}"></label>
    </div>
    <details><summary>How it adds up</summary><div class="fin-scroll"><table class="viz-tbl">
      ${row(`Wages${forms.some((x) => x.type === "W-2") ? " (W-2 box 1)" : projectedWithholding ? ` (projected from ${+year - 1})` : " (take-home, no W-2 yet)"}`, f.wages)}
      ${row(`Contract income${f.necTotal ? ` (larger of 1099-NEC ${money0(f.necTotal)} and deposits ${money0(f.deposits)})` : " (deposits)"}`, f.contract)}
      ${row("− Write-offs incl. home office", -f.writeOffs)}
      ${row("Interest and dividends", r2(f.interest + f.ordinary + f.capGain))}
      ${row("− Half of self-employment tax", -r2(f.se / 2))}
      ${f.sliDed ? row("− Student loan interest", -f.sliDed) : ""}
      ${row("Adjusted gross income", f.agi, "tf-tot")}
      ${row(f.usesItemized ? `− Itemized deductions (mortgage interest ${money0(f.parts.mortgageInt)}, state & local tax ${money0(f.parts.salt)}${f.parts.pmi ? `, mortgage insurance ${money0(f.parts.pmi)}` : ""}, donations ${money0(f.parts.charity)}${f.parts.medical ? `, medical ${money0(f.parts.medical)}` : ""})` : `− Standard deduction (itemizing would be ${money0(f.itemized)})`, -f.deduction)}
      ${f.qbi ? row("− Qualified business income deduction (20%)", -f.qbi) : ""}
      ${row("Taxable income", f.taxable, "tf-tot")}
      ${row(`Income tax (top bracket ${Math.round(f.marginal * 100)}%${f.qualified + f.capGain ? ", qualified dividends at 0/15/20%" : ""})`, f.incomeTax)}
      ${row("Self-employment tax", f.se)}
      ${row("Total federal tax", f.tax, "tf-tot")}
    </table></div></details>
    ${f.notes.filter(() => !projectedWithholding).map((t) => `<p class="fin-note amb">${esc(t)}</p>`).join("")}
    ${(() => {
      const filed = forms.find((x) => x.type === "1040");
      if (!filed?.boxes?.totalTax) return "";
      const b = filed.boxes;
      return `<p class="fin-note">Your filed ${esc(year)} return: total tax ${money0(b.totalTax)}${b.refund ? `, ${money0(b.refund)} overpaid` : b.owed ? `, ${money0(b.owed)} owed at filing` : ""}. This estimate comes to ${money0(f.tax)}${Math.abs(f.tax - b.totalTax) > 50 ? ` (${money0(Math.abs(f.tax - b.totalTax))} ${f.tax > b.totalTax ? "higher" : "lower"}; the return has the final numbers)` : ""}.</p>`;
    })()}
    <p class="fin-note">Approximate: credits (child, education, energy), the additional Medicare tax, AMT and state tax aren't included, and ${esc(year)}'s tables are built in. The part of mortgage interest and property tax used by the home office isn't itemized again. Not tax advice.</p>`;

  const tf = document.createElement("div");
  tf.className = "panel";
  tf.id = "taxForms";
  tf.innerHTML = `
    <h2 class="fin-h">Tax forms</h2>
    <p class="muted fin-sub">Add a 1098, 1098-E, W-2, 1099-NEC, 1099-INT, 1099-DIV, or a past return (Form 1040 with Schedule C) as a PDF, or a scan or phone photo of one (read with OCR). The tax year is read from the form; check it before saving. Last year's forms and return fill in this year's estimate until this year's arrive. Everything, OCR included, runs here in your browser and nothing is uploaded; only the form type, year, payer name and dollar amounts are saved. Names, Social Security numbers, addresses, phone and account numbers aren't pulled out.</p>
    <div class="btn-row">
      <label class="btn btn-primary tf-pick">Add PDF or photo<input id="tfFile" type="file" accept="application/pdf,.pdf,image/*" multiple${canSave ? "" : " disabled"}></label>
      <select id="tfManual" aria-label="Enter a form by hand"${canSave ? "" : " disabled"}><option value="">Or enter one by hand…</option>${Object.entries(FORMS).map(([k, x]) => `<option value="${esc(k)}">${esc(x.name)}</option>`).join("")}</select>
    </div>
    <p class="muted" role="status" id="tfMsg">${esc(readMsg)}</p>
    ${pending.map(reviewCard).join("")}
    ${
      forms.length
        ? `<div class="fin-scroll"><table class="viz-tbl tx-tbl"><tr><th>Form</th><th>From</th><th>Amounts</th><th></th></tr>${forms
            .map(
              (x) =>
                `<tr><td>${esc(FORMS[x.type]?.name || x.type)}${x.who === "spouse" ? " (spouse)" : ""}</td><td>${esc(x.issuer || "—")}</td><td>${Object.entries(x.boxes || {})
                  .filter(([, v]) => v)
                  .map(([k, v]) => `${esc(FORMS[x.type]?.boxes[k]?.label || k)}: ${money(v)}`)
                  .join("<br>")}${crossCheck(x, y, f.deposits)}</td><td><button class="btn btn-sm" type="button" data-del="${esc(x.id)}"${canSave ? "" : " disabled"}>Remove</button></td></tr>`,
            )
            .join("")}</table></div>`
        : `<p class="muted">No forms for ${esc(year)} yet.${all.length ? ` Saved for other years: ${[...new Set(all.map((x) => x.year))].sort().join(", ")}.` : ""}</p>`
    }`;

  // The estimate goes right after the summary panel; the forms panel after it.
  const first = root.firstElementChild;
  first.after(fed);
  fed.after(tf);

  // ----- events -----
  const rerender = () => ctx.redraw();
  fed.querySelectorAll("[data-p]").forEach(
    (inp) => (inp.onchange = () => actions.saveCfg?.({ taxProfile: { ...prof, [inp.dataset.p]: inp.value === "" ? undefined : inp.dataset.p === "status" ? inp.value : Math.max(0, +inp.value) } })),
  );
  tf.querySelector("#tfFile").onchange = async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    readMsg = `Reading ${files.length} file${files.length === 1 ? "" : "s"}…`;
    tf.querySelector("#tfMsg").textContent = readMsg;
    const notes = [];
    for (const file of files) {
      try {
        const status = (t) => (tf.querySelector("#tfMsg").textContent = `${file.name}: ${t}`);
        const { items, ocr } = await readFile(file, status);
        if (!items.length) {
          notes.push(`${file.name}: no readable text, even with OCR. Try a sharper scan, or enter it by hand.`);
          continue;
        }
        const found = parseForms(items, today);
        if (!found.length) notes.push(`${file.name}: not a form this reads${ocr ? " (it was a scan, read with OCR)" : ""}, or its boxes couldn't be found. Enter it by hand.`);
        for (const p of found) pending.push({ ...p, file: `${file.name}${ocr ? " · read from a scan, check each amount" : ""}`, who: "me" });
      } catch (err) {
        notes.push(`${file.name}: couldn't be read (${err?.message || err}).`);
      }
    }
    readMsg = notes.join(" ") || "Check the amounts against the form, fix anything wrong, then save.";
    rerender();
  };
  tf.querySelector("#tfManual").onchange = (e) => {
    if (!e.target.value) return;
    pending.push({ type: e.target.value, year: +year, issuer: "", boxes: {}, who: "me", file: "Entered by hand" });
    readMsg = "";
    rerender();
  };
  const collect = (form, i) => {
    const p = pending[i];
    const get = (k) => form.querySelector(`[data-f="${k}"]`)?.value;
    p.issuer = (get("issuer") || "").replace(/\b\d[\d-]{3,}\b/g, "").trim().slice(0, 50);
    p.year = +get("year") || +year;
    p.who = get("who") || "me";
    const boxes = {};
    form.querySelectorAll("[data-box]").forEach((inp) => {
      const k = inp.dataset.box.split(":")[1];
      if (inp.value !== "" && Number.isFinite(+inp.value)) boxes[k] = r2(+inp.value);
    });
    p.boxes = boxes;
    const t = get("type");
    if (t && t !== p.type) {
      p.type = t;
      p.boxes = Object.fromEntries(Object.entries(boxes).filter(([k]) => FORMS[t].boxes[k]));
      return false;
    }
    return true;
  };
  tf.querySelectorAll("form[data-pending]").forEach((form) => {
    const i = +form.dataset.pending;
    form.querySelector('[data-f="type"]').onchange = () => (collect(form, i), rerender());
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (!collect(form, i)) return rerender();
      const p = pending[i];
      if (!Object.keys(p.boxes).length) return void (tf.querySelector("#tfMsg").textContent = "Enter at least one amount.");
      // Only these fields are saved: no names, numbers or addresses.
      const rec = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, type: p.type, year: p.year, issuer: p.issuer, boxes: p.boxes, addedAt: new Date().toISOString().slice(0, 10) };
      if (p.type === "W-2") rec.who = p.who === "spouse" ? "spouse" : "me";
      form.querySelector("button[type=submit]").disabled = true;
      try {
        await actions.saveTaxForms([...all, rec]);
        pending.splice(i, 1);
        readMsg = p.year !== +year ? `Saved under ${p.year}; pick that year to see it.` : "";
        rerender();
      } catch (err) {
        tf.querySelector("#tfMsg").textContent = err?.message || String(err);
        form.querySelector("button[type=submit]").disabled = false;
      }
    };
  });
  tf.querySelectorAll("[data-discard]").forEach((b) => (b.onclick = () => (pending.splice(+b.dataset.discard, 1), (readMsg = ""), rerender())));
  tf.querySelectorAll("[data-del]").forEach(
    (b) =>
      (b.onclick = async () => {
        b.disabled = true;
        await actions.saveTaxForms(all.filter((x) => x.id !== b.dataset.del));
        rerender();
      }),
  );
}
