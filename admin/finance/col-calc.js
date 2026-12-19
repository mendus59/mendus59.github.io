// Math for the Cost of living tab: what class the household is in (against the local median and the national median,
// Pew Research's way), how its spending compares with typical households where it lives, what the same job would pay
// in other metros, and how far the same lifestyle would stretch there. Pure functions (testable in Node). The public
// statistics come from col-data.json (scripts/finance/col-data.mjs); the owner's numbers come from the dashboard and
// never live in this file.

import { tableFor, bracketTax } from "./taxes.js";

const sum = (a) => a.reduce((s, v) => s + v, 0);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// ---------- categories ----------

// Each spending category: which Plaid categories feed it, the BLS Consumer Expenditure items that are its national
// average, and which price level moves it between places (BEA price parities: 1 goods, 2 housing, 3 utilities,
// 4 other services, 0 all items; "home" = home prices or rents; null = costs the same anywhere).
export const CATS = [
  { key: "housing", name: "Housing", price: "home", ce: (d) => d.SHELTER - (d.OTHLODGE || 0), re: /^(LOAN_PAYMENTS_MORTGAGE|RENT_AND_UTILITIES_RENT$|HOME_IMPROVEMENT)/, note: "Mortgage or rent, property tax and insurance paid from your accounts, repairs and home improvement." },
  { key: "utilities", name: "Utilities, phone & internet", price: 3, ce: (d) => d.UTILS, re: /^RENT_AND_UTILITIES/ },
  { key: "groceries", name: "Groceries", price: 1, ce: (d) => d.FOODHOME + (d.ALCBEVG || 0), re: /^FOOD_AND_DRINK_(GROCERIES|BEER_WINE_AND_LIQUOR)/ },
  { key: "dining", name: "Dining out", price: 4, ce: (d) => d.FOODAWAY, re: /^FOOD_AND_DRINK/ },
  { key: "transport", name: "Cars & getting around", price: 1, ce: (d) => d.VEHPURCH + d.VEHOTHXP + (d.GAS || 0), re: /^(TRANSPORTATION|LOAN_PAYMENTS_CAR_PAYMENT|GENERAL_SERVICES_AUTOMOTIVE)/ },
  { key: "health", name: "Healthcare", price: 4, ce: (d) => d.HEALTH, re: /^MEDICAL/, note: "Health insurance taken out of your paycheck isn't in your bank data, so yours may look low." },
  { key: "clothing", name: "Clothing", price: 1, ce: (d) => d.APPAREL, re: /^GENERAL_MERCHANDISE_CLOTHING/ },
  { key: "household", name: "Shopping & household goods", price: 1, ce: (d) => d.HKPGSUPP + d.HHFURNSH, re: /^(GENERAL_MERCHANDISE|HOME)/ },
  { key: "fun", name: "Entertainment, pets & subscriptions", price: 4, ce: (d) => d.ENTRTAIN + (d.READING || 0), re: /^ENTERTAINMENT/ },
  { key: "personal", name: "Personal care", price: 4, ce: (d) => d.PERSCARE, re: /^PERSONAL_CARE/ },
  { key: "education", name: "Education & childcare", price: 4, ce: (d) => d.EDUCATN, re: /^(GENERAL_SERVICES_(EDUCATION|CHILDCARE)|LOAN_PAYMENTS_STUDENT_LOAN)/, note: "Student loan payments are counted here but left out of the comparison: the national survey doesn't count paying off loans as spending, and they cost the same wherever you live. The national average is mostly college tuition paid by families with students, so it runs high for higher-income households and means little without kids in school. Daycare is counted under household operations in the survey, so it isn't in these averages." },
  { key: "travel", name: "Travel", price: 0, ce: (d) => (d.OTHLODGE || 0) + d.PUBTRANS, re: /^TRAVEL/ },
  { key: "giving", name: "Gifts & donations", price: null, ce: (d) => d.CASHCONT, re: /^GOVERNMENT_AND_NON_PROFIT_DONATIONS/ },
  { key: "insurance", name: "Insurance (life, other)", price: null, ce: (d) => d.LIFEINSR, re: /^GENERAL_SERVICES_INSURANCE/, note: "Car and home insurance are counted in those categories in the national averages." },
  { key: "debt", name: "Other loan payments", price: null, ce: null, re: /^LOAN_PAYMENTS/, note: "Personal and other loans: not living costs in the national survey, and the same wherever you live." },
  { key: "taxes", name: "Taxes & government fees", price: null, ce: null, re: /^(GOVERNMENT_AND_NON_PROFIT|BANK_FEES)/, skip: true, note: "Left out of the lifestyle cost: income taxes are worked out separately for each place." },
  { key: "other", name: "Everything else", price: 0, ce: (d) => d.MISC + (d.TOBACCO || 0), re: /./ },
];
const PLAID = ["BANK_FEES", "ENTERTAINMENT", "FOOD_AND_DRINK", "GENERAL_MERCHANDISE", "GENERAL_SERVICES", "GOVERNMENT_AND_NON_PROFIT", "HOME_IMPROVEMENT", "INCOME", "LOAN_PAYMENTS", "MEDICAL", "PERSONAL_CARE", "RENT_AND_UTILITIES", "TRANSFER_IN", "TRANSFER_OUT", "TRANSPORTATION", "TRAVEL"];
// Your own categories (rules, per-charge picks, Amazon items) aren't Plaid codes: file them by the words in their name.
const WORDS = [
  ["housing", /MORTGAGE|(^|_)RENT($|_)|HOA|HOUSING|PROPERTY_TAX|ESCROW|HOME_(IMPROVEMENT|REPAIR|MAINTENANCE|INSURANCE)/],
  ["utilities", /UTILIT|ELECTRIC|(^|_)POWER|WATER|SEWER|GARBAGE|TRASH|INTERNET|PHONE|CELL|CABLE|WIRELESS/],
  ["groceries", /GROCER|SUPERMARKET/],
  ["dining", /DINING|RESTAURANT|FAST_FOOD|COFFEE|TAKE_?OUT|DOORDASH|FOOD/],
  ["transport", /(^|_)AUTO|(^|_)CARS?($|_)|VEHICLE|(^|_)GAS($|_)|FUEL|TRANSPORT|PARKING|TOLL|RIDESHARE/],
  ["health", /MEDICAL|HEALTH|DOCTOR|DENTAL|PHARMAC|VISION|THERAP/],
  ["clothing", /CLOTH|APPAREL|SHOES/],
  ["education", /EDUCATION|TUITION|SCHOOL|COLLEGE|UNIVERSITY|CHILD_?CARE|DAYCARE|COURSE|TRAINING|STUDENT/],
  ["fun", /SUBSCRIPT|STREAMING|ENTERTAIN|GAM(E|ING)|MUSIC|MOVIE|HOBB|(^|_)PETS?($|_)|BOOKS/],
  ["personal", /PERSONAL_CARE|HAIR|BEAUTY|GYM|FITNESS/],
  ["travel", /TRAVEL|HOTEL|FLIGHT|AIRLINE|VACATION|LODGING/],
  ["giving", /GIFT|DONAT|CHARIT|CHURCH|TITHE/],
  ["insurance", /INSURANCE/],
  ["debt", /LOAN|DEBT/],
  ["taxes", /(^|_)TAX|FEES?($|_)/],
  ["household", /HOUSEHOLD|SHOPPING|AMAZON|MERCHANDISE|(^|_)HOME($|_)|FURNI/],
];
// Which row a bank category code counts in. map: your own choices (code -> row key) from the tab.
export function catOf(code, map = {}) {
  const c = String(code || "OTHER").replace(/_AMAZON$/, "") || "OTHER";
  if (map[code] && CATS.some((x) => x.key === map[code])) return map[code];
  if (PLAID.some((p) => c === p || c.startsWith(p + "_"))) return CATS.find((x) => x.re.test(c)).key;
  return WORDS.find(([, re]) => re.test(c))?.[0] || "other";
}
export const prettyCode = (code) => {
  const c = String(code || "OTHER");
  const p = PLAID.find((x) => c.startsWith(x + "_"));
  const nice = (s) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ").replace(/ and /g, " & ");
  return p ? `${nice(p)}: ${nice(c.slice(p.length + 1)).toLowerCase()}` : nice(c);
};

// Average monthly household spending per category over the last `months` complete months (snapshot.household).
export function mySpending(household, months = 12, map = {}) {
  const list = (household?.months || []).slice(-months);
  const out = Object.fromEntries(CATS.map((c) => [c.key, 0]));
  const codes = Object.fromEntries(CATS.map((c) => [c.key, {}]));
  const loans = Object.fromEntries(CATS.map((c) => [c.key, 0])); // loan payments inside a row: same anywhere, not compared
  for (const m of list)
    for (const [code, amt] of Object.entries(m.cats || {})) {
      const k = catOf(code, map);
      out[k] += amt;
      codes[k][code] = (codes[k][code] || 0) + amt;
      if (k !== "debt" && /STUDENT/.test(code)) loans[k] += amt;
    }
  const n = list.length || 1;
  for (const k of Object.keys(out)) (out[k] = Math.max(0, out[k] / n)), (loans[k] = Math.max(0, Math.min(out[k], loans[k] / n)));
  for (const k of Object.keys(codes)) for (const c of Object.keys(codes[k])) codes[k][c] /= n;
  return { monthly: out, loans, months: list.map((m) => m.key), codes, top: household?.top || {}, loanAdded: household?.loanAdded || [] };
}

// ---------- places ----------

export const ownerCost = (acs, own) => (own ? acs?.ownMtg : acs?.rent) ?? null;

// The place's data, with the state's filled in where the metro has none.
export function place(data, code) {
  if (!code) return null;
  if (code.startsWith("s")) {
    const st = data.states[code.slice(1)];
    if (!st) return null;
    return { code, n: `${st.n} (outside a metro)`, short: st.n, st: [code.slice(1)], rpp: st.rppNonmetro || st.rpp, acs: st.acs, oes: st.oes, stateWide: true, csa: null, t: "state" };
  }
  const a = data.areas[code];
  if (!a) return null;
  const st = data.states[a.st[0]] || {};
  return { code, ...a, short: a.n.replace(/,.*$/, "").split("-")[0], rpp: a.rpp || st.rppNonmetro || st.rpp, rppFromState: !a.rpp, acs: a.acs || st.acs, oes: a.oes || null, stateOes: st.oes };
}

// ZIP -> metro code ("14740") or "s53" outside metros. zips: col-zip.json.
export function zipToPlace(zips, zip) {
  if (!/^\d{5}$/.test(zip || "")) return null;
  for (const [k, list] of Object.entries(zips)) {
    // Each group is a sorted run of 5-digit ZIPs: binary search.
    let lo = 0,
      hi = list.length / 5 - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1,
        z = list.slice(mid * 5, mid * 5 + 5);
      if (z === zip) return k;
      if (z < zip) lo = mid + 1;
      else hi = mid - 1;
    }
  }
  return null;
}
export const zipOf = (address) => String(address || "").match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1] || String(address || "").match(/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/)?.[1] || null;

// ---------- income and class ----------

// Household income distribution brackets in ACS table B19001 (lower bounds).
const BRACKETS = [0, 10000, 15000, 20000, 25000, 30000, 35000, 40000, 45000, 50000, 60000, 75000, 100000, 125000, 150000, 200000];

// Share of households with less income than `income` (0-100), from the 16 bracket counts. The $200k+ tail is a Pareto
// curve fitted to the $150k–$200k and $200k+ counts.
export function percentile(dist, income) {
  if (!dist?.length) return null;
  const total = sum(dist);
  let below = 0;
  for (let i = 0; i < BRACKETS.length; i++) {
    const lo = BRACKETS[i],
      hi = BRACKETS[i + 1];
    if (hi === undefined) {
      const top = dist[15],
        over150 = dist[14] + dist[15];
      const a = top > 0 && over150 > top ? Math.log(over150 / top) / Math.log(200 / 150) : 2;
      const shareAbove = top * Math.pow(200000 / Math.max(income, 200000), Math.max(a, 1.1));
      return clamp((100 * (total - shareAbove)) / total, 0, 99.9);
    }
    if (income < hi) return clamp((100 * (below + (dist[i] * (income - lo)) / (hi - lo))) / total, 0, 99.9);
    below += dist[i];
  }
  return 99.9;
}

// Pew Research's middle class: two-thirds to double the median, after scaling every household to three people
// (income × √(3 ÷ size)). Split further here so the label says where in the band you are.
export const TIERS = [
  { max: 2 / 3, name: "Lower income", short: "Lower" },
  { max: 1, name: "Lower middle class", short: "Lower middle" },
  { max: 1.5, name: "Middle class", short: "Middle" },
  { max: 2, name: "Upper middle class", short: "Upper middle" },
  { max: 3, name: "Upper income", short: "Upper" },
  { max: Infinity, name: "Upper income (affluent)", short: "Affluent" },
];
export const tierOf = (ratio) => TIERS.find((t) => ratio < t.max);
export const sizeAdj = (income, size) => income * Math.sqrt(3 / Math.max(1, size || 1));

// Local class: income against the place's own median (no price adjustment: everyone there pays the same prices).
// National class: income deflated by the place's price level against the national median (Pew's method).
export function classes(data, p, income, size) {
  const us = data.us.acs;
  const usMed3 = sizeAdj(us.mhi, us.size);
  const out = { income, size };
  if (p?.acs?.mhi) {
    const med3 = sizeAdj(p.acs.mhi, p.acs.size || us.size);
    const ratio = sizeAdj(income, size) / med3;
    out.local = { ratio, tier: tierOf(ratio), median: p.acs.mhi, med3, band: [med3 * (2 / 3), med3 * 2].map((v) => v / Math.sqrt(3 / size)), pct: percentile(p.acs.dist, income) };
  }
  const price = (p?.rpp?.[0] || 100) / 100;
  const real = income / price;
  const ratio = sizeAdj(real, size) / usMed3;
  out.national = { ratio, tier: tierOf(ratio), real, price, median: us.mhi, med3: usMed3, band: [usMed3 * (2 / 3) * price, usMed3 * 2 * price].map((v) => v / Math.sqrt(3 / size)), pct: percentile(us.dist, real) };
  return out;
}

// ---------- pay in your occupation ----------

const PCTS = [10, 25, 50, 75, 90];
// [emp, mean, p10, p25, p50, p75, p90] -> points; the top is often blank (BLS top-codes it), so stretch from the 75th.
function curve(o) {
  if (!o) return null;
  const v = o.slice(2);
  if (v[2] == null) return null;
  const pts = PCTS.map((p, i) => [p, v[i]]).filter(([, x]) => x != null);
  if (v[4] == null && v[3] != null) pts.push([90, v[3] * (v[3] / v[2]) ** 0.6]);
  return pts;
}
export const oesFor = (p, occ) => p?.oes?.[occ] || p?.stateOes?.[occ] || null;

// Where a salary falls in a place's wage curve (percentile 1-99; beyond the 90th it's stretched by the ratio).
export function wagePct(o, pay) {
  const pts = curve(o);
  if (!pts || !pay) return null;
  if (pay <= pts[0][1]) return Math.max(1, (pts[0][0] * pay) / pts[0][1]);
  for (let i = 1; i < pts.length; i++) if (pay <= pts[i][1]) return pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * (pay - pts[i - 1][1])) / (pts[i][1] - pts[i - 1][1]);
  const [p, top] = pts.at(-1);
  return Math.min(99, p + (100 - p) * (1 - top / pay));
}
// The salary at a percentile in a place's curve (inverse of wagePct).
export function wageAt(o, pct) {
  const pts = curve(o);
  if (!pts || pct == null) return null;
  if (pct <= pts[0][0]) return (pts[0][1] * pct) / pts[0][0];
  for (let i = 1; i < pts.length; i++) if (pct <= pts[i][0]) return pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * (pct - pts[i - 1][0])) / (pts[i][0] - pts[i - 1][0]);
  const [p, top] = pts.at(-1);
  return top / (1 - (pct - p) / (100 - p));
}
// A pay level's typical spot in an occupation (career-tool LEVELS: Entry, Mid, Senior, Staff/Lead, Principal, Manager, Director+).
export const LEVEL_PCT = [[5, 25], [25, 55], [50, 80], [70, 92], [85, 97], [60, 90], [80, 97]];

// ---------- taxes ----------

// Rough state income tax: the rate most of an income between about $150k and $400k (married) is taxed at, and
// whether the state is flat. Approximate on purpose (local and city income taxes left out); the tab says so.
const STATE_TAX = {
  AK: [0], AL: [5, 1], AR: [3.9], AZ: [2.5, 1], CA: [9.3], CO: [4.4, 1], CT: [6], DC: [8.5], DE: [6.6], FL: [0], GA: [5.19, 1], HI: [8.25], IA: [3.8, 1], ID: [5.3, 1], IL: [4.95, 1], IN: [4.3, 1], KS: [5.58], KY: [4, 1], LA: [3, 1], MA: [5, 1], MD: [7.5], ME: [7.15], MI: [4.25, 1], MN: [7.85], MO: [4.7], MS: [4.4, 1], MT: [5.9], NC: [4.25, 1], ND: [2.5], NE: [5.2], NH: [0], NJ: [6.37], NM: [4.9], NV: [0], NY: [6.85], OH: [3.5], OK: [4.75], OR: [9.9], PA: [3.07, 1], PR: [0], RI: [5.99], SC: [6.2], SD: [0], TN: [0], TX: [0], UT: [4.5, 1], VA: [5.75], VT: [7.6], WA: [0], WI: [5.3], WV: [4.82], WY: [0],
};
export const stateAbbr = (p, data) => data.states[p?.st?.[0]]?.ab || p?.n?.match(/, ([A-Z]{2})/)?.[1] || null;
export function stateTax(abbr, gross) {
  const [rate = 0, flat] = STATE_TAX[abbr] || [];
  return (gross * rate * (flat ? 0.92 : 0.78)) / 100;
}

// Federal income tax + payroll taxes on wages (each earner's Social Security capped) + self-employment tax on contract
// pay. Standard deduction; pre-tax 401(k) and health premiums aren't known, so taxes run a little high.
export function taxes({ wages = 0, partner = 0, contract = 0, other = 0, status = "mfj", abbr, year = new Date().getFullYear() }) {
  const T = tableFor(year);
  const se = contract * 0.9235;
  const seTax = Math.min(se, Math.max(0, T.ssBase - wages)) * 0.124 + se * 0.029;
  const gross = wages + partner + contract + other;
  const taxable = Math.max(0, gross - seTax / 2 - (T.std[status] || T.std.mfj));
  const fed = bracketTax(taxable, T.brackets[status] || T.brackets.mfj);
  const fica = Math.min(wages, T.ssBase) * 0.062 + Math.min(partner, T.ssBase) * 0.062 + (wages + partner) * 0.0145 + Math.max(0, wages + partner + se - (status === "mfj" ? 250000 : 200000)) * 0.009;
  const st = stateTax(abbr, gross);
  return { fed, fica: fica + seTax, state: st, total: fed + fica + seTax + st, gross, net: gross - fed - fica - seTax - st };
}

// ---------- typical spending in a place ----------

// Monthly typical spending per category for a household group (ce key: all, s1..s5, i0..i200), priced for the place.
// Housing comes from the census (median owner cost with a mortgage, or median rent, less typical utilities) scaled by
// how much more or less that group spends on shelter than the average household.
export function typical(data, p, group = "all", own = true) {
  const d = data.ce[group] || data.ce.all,
    all = data.ce.all;
  const rpp = p?.rpp || data.us.rpp;
  const out = {};
  for (const c of CATS) {
    if (!c.ce) {
      out[c.key] = null;
      continue;
    }
    const base = c.ce(d) / 12;
    if (c.price === "home") {
      const util = (all.UTILS / 12) * ((rpp[3] || 100) / 100);
      const cost = ownerCost(p?.acs, own);
      out[c.key] = cost ? Math.max(0, cost - util) * (c.ce(d) / c.ce(all)) : base * ((rpp[2] || 100) / 100);
    } else out[c.key] = base * (c.price == null ? 1 : (rpp[c.price] || 100) / 100);
  }
  return out;
}
export const sizeGroup = (n) => `s${clamp(Math.round(n || 2), 1, 5)}`;
export const incomeGroup = (inc) => (inc >= 200000 ? "i200" : inc >= 150000 ? "i150" : inc >= 100000 ? "i100" : inc >= 70000 ? "i70" : inc >= 50000 ? "i50" : inc >= 40000 ? "i40" : inc >= 30000 ? "i30" : inc >= 15000 ? "i15" : "i0");

// ---------- your lifestyle somewhere else ----------

// How much each category's prices change from home to there.
export function priceRatios(home, there, own = true) {
  const r = {};
  const ra = home?.rpp || [100, 100, 100, 100, 100],
    rb = there?.rpp || [100, 100, 100, 100, 100];
  for (const c of CATS) {
    if (c.price == null) r[c.key] = 1;
    else if (c.price === "home") {
      // Buying or renting there now: home values (owners) or rents, else the housing price parity.
      const ha = own ? home?.acs?.home : home?.acs?.rent,
        hb = own ? there?.acs?.home : there?.acs?.rent;
      r[c.key] = ha && hb ? hb / ha : rb[2] / ra[2];
    } else r[c.key] = rb[c.price] / ra[c.price];
  }
  return r;
}

// Everyone's income moved to `there`. inc: { base, bonus, lti, contract, other, partner }.
// opts: { occ, payMode: "local" | "keep", partnerMode: "scale" | "keep", pct (your spot in home's wage curve) }.
export function incomeThere(home, there, inc, opts) {
  const cash = (inc.base || 0) + (inc.bonus || 0);
  let factor = 1,
    how = "same pay (remote)";
  if (opts.payMode !== "keep") {
    const oh = oesFor(home, opts.occ),
      ot = oesFor(there, opts.occ);
    const pay = ot && opts.pct != null ? wageAt(ot, opts.pct) : null;
    const payHome = oh && opts.pct != null ? wageAt(oh, opts.pct) : null;
    if (pay && payHome) {
      factor = pay / payHome;
      how = there?.oes?.[opts.occ] ? "same standing in the local market" : "same standing, statewide wages";
    } else how = "no wage data: same pay";
  }
  let pf = 1;
  if (opts.partnerMode === "scale") {
    const a = oesFor(home, "000000")?.[6],
      b = oesFor(there, "000000")?.[6];
    if (a && b) pf = b / a;
  }
  const wages = cash * factor + (inc.lti || 0) * factor;
  return { wages, partner: (inc.partner || 0) * pf, contract: inc.contract || 0, other: inc.other || 0, factor, pf, how };
}

// Lifestyle cost, taxes, class and leftover money for one place.
export function evaluatePlace(data, home, there, me) {
  const ratios = priceRatios(home, there, me.own);
  const fixed = me.loans || {};
  const monthly = Object.fromEntries(CATS.filter((c) => !c.skip).map((c) => [c.key, ((me.spend[c.key] || 0) - (fixed[c.key] || 0)) * ratios[c.key] + (fixed[c.key] || 0)]));
  const cost = sum(Object.values(monthly)) * 12;
  const inc = incomeThere(home, there, me.inc, me.opts);
  const tx = taxes({ wages: inc.wages, partner: inc.partner, contract: inc.contract, other: inc.other, status: me.status, abbr: stateAbbr(there, data) });
  const cl = classes(data, there, tx.gross, me.size);
  const ratio = tx.net > 0 ? cost / tx.net : Infinity;
  // Gross income that would cover the same lifestyle with the same tax share.
  const need = tx.gross && tx.net > 0 ? (cost * tx.gross) / tx.net : null;
  return { code: there.code, place: there, ratios, monthly, cost, inc, tax: tx, cl, ratio, left: tx.net - cost, need, power: tx.net / ((there.rpp?.[0] || 100) / 100) };
}

export function rankPlaces(data, home, me, { minPop = 0, states = null, metroOnly = true } = {}) {
  const list = [];
  for (const code of Object.keys(data.areas)) {
    const p = place(data, code);
    if (!p.rpp || !p.acs?.mhi || (metroOnly && p.t !== "metro")) continue;
    if (code !== home.code && (p.acs.pop || 0) < minPop) continue;
    if (code !== home.code && states?.length && !p.st.some((s) => states.includes(s))) continue;
    list.push(evaluatePlace(data, home, p, me));
  }
  if (!list.some((x) => x.code === home.code)) list.push(evaluatePlace(data, home, home, me));
  return list;
}

export const SORTS = {
  ratio: { name: "Cost of your lifestyle ÷ take-home pay (lowest first)", f: (a, b) => a.ratio - b.ratio },
  left: { name: "Money left each year (most first)", f: (a, b) => b.left - a.left },
  local: { name: "Local class (highest first)", f: (a, b) => (b.cl.local?.ratio || 0) - (a.cl.local?.ratio || 0) },
  national: { name: "National class, price-adjusted (highest first)", f: (a, b) => b.cl.national.ratio - a.cl.national.ratio },
  power: { name: "Take-home pay in today's dollars (most first)", f: (a, b) => b.power - a.power },
};
