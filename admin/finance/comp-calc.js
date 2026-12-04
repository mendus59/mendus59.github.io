// Math for the Compensation tab: year-over-year changes, raises against inflation (CPI-U), RSU vesting from a
// tracked stock, and a projection where bonus and LTI follow base salary. Pure functions, so they can be tested in
// Node. Nothing here holds numbers: the reviews live in private/fin_comp and prices/CPI in private/fin_market.
//
// Review record (private/fin_comp → reviews[]):
//   { id, fy, date, effective, title?, level?, salaryBefore, merit?, promo?, adjust?, salaryAfter, bonus?,
//     bonusTargetPct?, lti?, ltiTargetPct?, special?, specialNote?, sym?, vestYears?, vestPer?, specialVestYears?,
//     grantDate?, grantPrice?, note? }
// Market doc (private/fin_market): { at, cpi: { series, m: [["YYYY-MM", index]] }, stocks: { SYM: { name, price, priceAt, d: [["YYYY-MM-DD", close]] } } }

export const r2 = (n) => Math.round(n * 100) / 100;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const avg = (a) => (a.length ? sum(a) / a.length : null);
const ym = (d) => String(d).slice(0, 7);

export function addMonths(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

// ---------- CPI ----------

// The CPI index for a month, or the latest published before it (CPI comes out mid-month for the month before).
export function cpiAt(cpi, day) {
  const m = cpi?.m;
  if (!m?.length || !day) return null;
  const key = ym(day);
  let best = null;
  for (const [k, v] of m) {
    if (k <= key) best = { k, v };
    else break;
  }
  return best;
}

// Inflation between two days, using the latest CPI at or before each.
export function inflation(cpi, from, to) {
  const a = cpiAt(cpi, from),
    b = cpiAt(cpi, to);
  if (!a || !b || a.k === b.k) return null;
  return b.v / a.v - 1;
}

// 12-month inflation as of a day.
export const cpiYoY = (cpi, day) => {
  const b = cpiAt(cpi, day);
  if (!b) return null;
  return inflation(cpi, addMonths(`${b.k}-15`, -12), `${b.k}-15`);
};

// Average yearly inflation over the last n years of CPI.
export function avgInflation(cpi, years = 5) {
  const m = cpi?.m;
  if (!m || m.length < 13) return null;
  const last = m.at(-1);
  const first = m[Math.max(0, m.length - 1 - years * 12)];
  const n = (m.length - 1 - m.indexOf(first)) / 12;
  return (last[1] / first[1]) ** (1 / n) - 1;
}

// ---------- stock prices ----------

// Close on a day, or the nearest trading day before it (after it, if the day is before the history starts).
export function priceOn(stock, day) {
  const d = stock?.d;
  if (!d?.length || !day) return null;
  if (day < d[0][0]) return d[0][0].slice(0, 7) === day.slice(0, 7) ? d[0][1] : null;
  let lo = 0,
    hi = d.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (d[mid][0] <= day) lo = mid;
    else hi = mid - 1;
  }
  return d[lo][1];
}

// ---------- reviews ----------

export const salaryBeforeOf = (r, prev) => +r.salaryBefore || +prev?.salaryAfter || 0;
export const salaryAfterOf = (r, prev) => +r.salaryAfter || salaryBeforeOf(r, prev) + (+r.merit || 0) + (+r.promo || 0) + (+r.adjust || 0);
export const ltiOf = (r) => (+r.lti || 0) + (+r.special || 0);
const dayOf = (r) => r.effective || r.date || `${r.fy}-12-31`;

// Each review with its totals, its changes from the year before and how the raise compares with inflation.
export function analyze(reviews, cpi) {
  const list = [...reviews].sort((a, b) => a.fy - b.fy || String(a.date).localeCompare(String(b.date)));
  const out = [];
  list.forEach((r, i) => {
    const p = out[i - 1] || null;
    const before = salaryBeforeOf(r, p?.r);
    const after = salaryAfterOf(r, p?.r);
    const bonus = +r.bonus || 0;
    const lti = +r.lti || 0;
    const special = +r.special || 0;
    const x = {
      r,
      fy: r.fy,
      day: dayOf(r),
      before,
      after,
      raise: after - before,
      raisePct: before ? after / before - 1 : null,
      // The raise without a promotion, which is what a typical year looks like going forward.
      meritPct: before ? (after - (+r.promo || 0)) / before - 1 : null,
      bonus,
      bonusPct: before ? bonus / before : null,
      lti,
      special,
      ltiAll: lti + special,
      ltiPct: before ? lti / before : null,
      cash: after + bonus,
      direct: after + bonus + lti + special,
    };
    // Inflation the raise has to beat: since the last raise took effect, or the 12 months before this one.
    x.infl = p ? inflation(cpi, p.day, x.day) : null;
    x.inflBasis = x.infl !== null ? "since last raise" : "12 months";
    if (x.infl === null) x.infl = cpiYoY(cpi, x.day);
    x.realRaisePct = x.raisePct !== null && x.infl !== null ? (1 + x.raisePct) / (1 + x.infl) - 1 : null;
    if (p) {
      const ch = (a, b) => ({ amt: a - b, pct: b ? a / b - 1 : null, real: b && x.infl !== null ? a / b / (1 + x.infl) - 1 : null });
      x.vs = {
        salary: ch(after, p.after),
        bonus: ch(bonus, p.bonus),
        lti: ch(lti, p.lti),
        ltiAll: ch(lti + special, p.ltiAll),
        cash: ch(x.cash, p.cash),
        direct: ch(x.direct, p.direct),
      };
    }
    out.push(x);
  });
  // What the first salary would need to be at each review (and today) just to keep up with prices.
  if (out.length) {
    const base = out[0];
    for (const x of out) {
      const f = x === base ? 0 : inflation(cpi, base.day, x.day);
      x.keepUp = f === null ? null : base.after * (1 + f);
    }
  }
  return out;
}

// One verdict for a change: a real raise, keeping pace, or a cut once prices are counted.
export function verdict(realPct) {
  if (realPct === null || realPct === undefined) return { text: "No CPI yet", cls: "" };
  if (realPct >= 0.005) return { text: `Real raise ${(realPct * 100).toFixed(1)}%`, cls: "pos" };
  if (realPct > -0.005) return { text: "Kept pace with prices", cls: "amb" };
  return { text: `Real pay cut ${(realPct * 100).toFixed(1)}%`, cls: "neg" };
}

// ---------- LTI grants and vesting ----------

// The grant(s) a review makes: the regular award and, if it vests differently, the special award.
export function grantsOf(x, defaults = {}) {
  const r = x.r;
  const sym = (r.sym || defaults.sym || "").toUpperCase();
  const years = +r.vestYears || +defaults.vestYears || 3;
  const per = +r.vestPer || +defaults.vestPer || 1;
  const day = r.grantDate || (r.date ? `${r.date.slice(0, 4)}-12-15` : `${r.fy}-12-15`);
  const g = [];
  const sy = +r.specialVestYears || years;
  if (x.lti || x.special) {
    if (x.special && sy !== years) {
      if (x.lti) g.push({ id: `${r.id}:a`, fy: r.fy, label: `FY${String(r.fy).slice(2)} award`, value: x.lti, sym, years, per, day, price: +r.grantPrice || null });
      g.push({ id: `${r.id}:s`, fy: r.fy, label: `FY${String(r.fy).slice(2)} special`, value: x.special, sym, years: sy, per, day, price: +r.grantPrice || null });
    } else g.push({ id: `${r.id}:a`, fy: r.fy, label: `FY${String(r.fy).slice(2)} award${x.special ? " + special" : ""}`, value: x.lti + x.special, sym, years, per, day, price: +r.grantPrice || null });
  }
  return g;
}

// Tranches of a grant. Shares = value ÷ the price on the grant day (or the price entered). Past tranches are valued
// at the close on their vest day; future ones at today's price grown by `growth` a year.
export function vestSchedule(grant, stock, today, growth = 0) {
  const price = grant.price || priceOn(stock, grant.day);
  const n = grant.years * grant.per;
  const step = 12 / grant.per;
  const shares = price ? grant.value / price : null;
  const now = stock?.price || null;
  const tranches = [];
  for (let i = 1; i <= n; i++) {
    const day = addMonths(grant.day, Math.round(step * i));
    const past = day <= today;
    const yrs = (Date.parse(day) - Date.parse(today)) / (365.25 * 864e5);
    const px = past ? priceOn(stock, day) : now ? now * (1 + growth) ** Math.max(0, yrs) : null;
    const award = grant.value / n;
    const value = shares !== null && px ? (shares / n) * px : award;
    tranches.push({ day, past, shares: shares !== null ? shares / n : null, price: px, value, award, gain: value - award, est: !px || !price });
  }
  // A vested slice counts as sold on its vest day: its gain or loss is final and later moves aren't counted.
  // Unvested slices are marked at today's price (no growth assumption) for the paper gain or loss.
  const vested = tranches.filter((t) => t.past);
  const open = tranches.filter((t) => !t.past);
  const priced = shares !== null && now;
  const sold = { value: sum(vested.map((t) => t.value)), award: sum(vested.map((t) => t.award)), count: vested.length };
  sold.gain = sold.value - sold.award;
  const unvested = { award: sum(open.map((t) => t.award)), value: priced ? sum(open.map((t) => t.shares)) * now : null, count: open.length };
  unvested.gain = unvested.value !== null ? unvested.value - unvested.award : null;
  const known = vested.every((t) => !t.est) && (open.length === 0 || unvested.value !== null);
  return { ...grant, grantPrice: price, shares, tranches, sold, unvested, total: known ? sold.value + (unvested.value || 0) : null };
}

// ---------- projection ----------

// Next `years` reviews. Raises compound on base salary; bonus and LTI are a share of the salary they're paid on.
export function project(rows, opts) {
  const last = rows.at(-1);
  if (!last) return { rows: [] };
  const recent = rows.slice(-5);
  const raise = opts.raise ?? avg(recent.map((x) => x.meritPct).filter((v) => v !== null)) ?? 0.03;
  const bonusPct = opts.bonusPct ?? avg(recent.map((x) => x.bonusPct).filter((v) => v !== null && v > 0)) ?? (last.r.bonusTargetPct || 0) / 100;
  const ltiPct = opts.ltiPct ?? avg(recent.map((x) => x.ltiPct).filter((v) => v !== null && v > 0)) ?? (last.r.ltiTargetPct || 0) / 100;
  const infl = opts.inflation ?? 0.03;
  const out = [];
  // The inflation-only salary starts where real CPI left it (first salary grown by actual prices), so the projection
  // carries forward how far ahead or behind inflation the raises so far have left you.
  let sal = last.after,
    keep = opts.keepFrom ?? last.keepUp ?? last.after;
  for (let k = 1; k <= (opts.years || 5); k++) {
    const before = sal;
    sal = sal * (1 + raise);
    keep = keep * (1 + infl);
    const bonus = before * bonusPct,
      lti = before * ltiPct;
    out.push({ fy: last.fy + k, before, after: sal, bonus, lti, cash: sal + bonus, direct: sal + bonus + lti, keepUp: keep, real: sal / (1 + infl) ** k });
  }
  return { rows: out, raise, bonusPct, ltiPct, infl };
}

// LTI value that vests in each calendar year, from every grant (made and projected).
export function vestByYear(schedules) {
  const by = new Map();
  for (const s of schedules)
    for (const t of s.tranches) {
      const y = +t.day.slice(0, 4);
      const e = by.get(y) || { year: y, past: 0, future: 0, projected: 0 };
      if (s.projected) e.projected += t.value;
      else if (t.past) e.past += t.value;
      else e.future += t.value;
      by.set(y, e);
    }
  return [...by.values()].sort((a, b) => a.year - b.year);
}

// The first salary grown month by month with actual CPI, from its effective day to the latest CPI: what it would take
// just to keep up with prices. [[day, value]].
export function keepUpSeries(cpi, base) {
  const a = cpiAt(cpi, base?.day);
  if (!a) return [];
  return cpi.m.filter(([k]) => k >= a.k).map(([k, v]) => [`${k}-15`, base.after * (v / a.v)]);
}

// Every review's raise against the actual inflation of its year, the running gap to the inflation-only salary, and
// where things stand today (prices since the last raise, with no raise yet).
export function pastVsInflation(rows, cpi, today) {
  const out = rows.map((x) => ({
    fy: x.fy,
    day: x.day,
    salary: x.after,
    raise: x.raisePct,
    infl: x.infl,
    gapPct: x.raisePct !== null && x.infl !== null ? x.raisePct - x.infl : null,
    keepUp: x.keepUp,
    ahead: x.keepUp ? x.after / x.keepUp - 1 : null,
  }));
  const last = rows.at(-1);
  const base = rows[0];
  let now = null;
  if (last && cpiAt(cpi, today) && cpiAt(cpi, today).k !== cpiAt(cpi, last.day)?.k) {
    const f = inflation(cpi, base.day, today);
    const keep = f === null ? null : base.after * (1 + f);
    now = { since: inflation(cpi, last.day, today), cpiMonth: cpiAt(cpi, today).k, salary: last.after, keepUp: keep, ahead: keep ? last.after / keep - 1 : null };
  }
  let summary = null;
  if (rows.length > 1 && base.keepUp !== null && last.keepUp) {
    const yrs = (Date.parse(last.day) - Date.parse(base.day)) / (365.25 * 864e5);
    const pay = last.after / base.after,
      prices = last.keepUp / base.after;
    summary = { from: base.fy, to: last.fy, pay: pay - 1, prices: prices - 1, payYr: yrs > 0 ? pay ** (1 / yrs) - 1 : null, pricesYr: yrs > 0 ? prices ** (1 / yrs) - 1 : null, beat: out.filter((r) => r.gapPct !== null && r.gapPct >= 0).length, lagged: out.filter((r) => r.gapPct !== null && r.gapPct < 0).length };
  }
  return { rows: out, now, summary };
}

export { avg, sum };
