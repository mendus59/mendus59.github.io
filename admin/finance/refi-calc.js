// Refinance math for the Refinance tab: amortization, today's market rates for each loan type, each refinance option
// compared with the current loan, the rate at which refinancing wins on every count, and a read of what the economy
// says about where mortgage rates are heading. Pure functions (no DOM, no Firestore), so they can be tested in Node.
// This public file holds no personal numbers; the loan comes from private/fin_refi and rates from private/fin_rates.

export const r2 = (n) => Math.round(n * 100) / 100;
const MAX_MONTHS = 480;

// Monthly principal and interest that pays off P over n months at apr (%).
export function pmt(P, apr, n) {
  if (!(P > 0)) return 0;
  if (!(n > 0)) return P;
  const r = (+apr || 0) / 1200;
  return r ? (P * r) / (1 - (1 + r) ** -n) : P / n;
}

// Months to pay off P with payment p at apr (%). null if the payment doesn't cover the interest.
export function monthsToPayOff(P, p, apr) {
  if (!(P > 0)) return 0;
  const r = (+apr || 0) / 1200;
  if (!(p > 0)) return null;
  if (!r) return Math.ceil(P / p);
  if (p <= P * r) return null;
  return Math.ceil(-Math.log(1 - (r * P) / p) / Math.log(1 + r) - 1e-9);
}

export function monthsBetween(a, b) {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return (y2 - y1) * 12 + (m2 - m1) + (d2 >= d1 ? 0 : -1);
}
export function addMonths(d, n) {
  const [y, m] = d.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return t.toISOString().slice(0, 7);
}

// Month-by-month payoff. mi: { monthly } fixed, or { pct } of the balance each year; it stops once the balance is at or
// below mi.stopBalance, or after mi.months. arm: { months, rate } re-amortizes at a new rate after the fixed period.
export function schedule({ balance, rate, payment, months, mi = null, arm = null }) {
  let bal = balance;
  let pay = payment ?? pmt(balance, rate, months);
  let apr = rate;
  const rows = [];
  let totalPI = 0,
    totalMI = 0,
    totalInt = 0;
  for (let m = 1; bal > 0.005 && m <= MAX_MONTHS; m++) {
    if (arm && m === arm.months + 1) {
      apr = arm.rate;
      pay = pmt(bal, apr, Math.max(1, months - arm.months));
    }
    const int = (bal * apr) / 1200;
    let pi = Math.min(pay, bal + int);
    if (m === months && pi < bal + int) pi = bal + int; // a last payment settles whatever is left
    let miAmt = 0;
    if (mi && (mi.monthly || mi.pct) && !(mi.stopBalance !== undefined && mi.stopBalance !== null && bal <= mi.stopBalance) && !(mi.months && m > mi.months))
      miAmt = mi.monthly || (bal * mi.pct) / 12;
    bal = bal + int - pi;
    totalPI += pi;
    totalMI += miAmt;
    totalInt += int;
    rows.push({ pi, mi: miAmt, int, bal: Math.max(0, bal) });
  }
  return { rows, months: rows.length, totalPI, totalMI, totalInt, firstPayment: rows.length ? rows[0].pi + rows[0].mi : 0, firstPI: rows[0]?.pi || 0 };
}

// ---------- the current loan ----------

// loan: { balance, rate, pi?, monthsLeft?, maturity? ("YYYY-MM"), origDate?, termYears?, type, mi?, miLife?, escrow?, homeValue }
// Returns the loan with monthsLeft, pi and its schedule from today, or { error } when something needed is missing.
export function currentLoan(loan, today) {
  const balance = +loan.balance;
  const rate = +loan.rate;
  if (!(balance > 0)) return { error: "Enter the loan's current principal balance." };
  if (!(rate > 0)) return { error: "Enter the loan's interest rate." };
  let monthsLeft = +loan.monthsLeft || null;
  let how = monthsLeft ? "entered" : null;
  if (!monthsLeft && loan.maturity) {
    monthsLeft = Math.max(1, monthsBetween(today.slice(0, 7) + "-01", loan.maturity.slice(0, 7) + "-01"));
    how = "maturity";
  }
  if (!monthsLeft && +loan.pi > 0) {
    monthsLeft = monthsToPayOff(balance, +loan.pi, rate);
    how = "payment";
  }
  if (!monthsLeft && loan.origDate && +loan.termYears > 0) {
    monthsLeft = Math.max(1, +loan.termYears * 12 - monthsBetween(loan.origDate.slice(0, 7) + "-01", today.slice(0, 7) + "-01"));
    how = "start";
  }
  if (!monthsLeft) return { error: "Enter the maturity date, the months left, or the monthly principal and interest." };
  const pi = +loan.pi > 0 ? +loan.pi : pmt(balance, rate, monthsLeft);
  const homeValue = +loan.homeValue || 0;
  const miMonthly = +loan.mi || 0;
  const mi = miMonthly ? { monthly: miMonthly, stopBalance: loan.miLife || !homeValue ? null : 0.78 * homeValue } : null;
  const s = schedule({ balance, rate, payment: pi, months: monthsLeft, mi });
  return { ...loan, balance, rate, pi, monthsLeft: s.months, monthsHow: how, homeValue, ltv: homeValue ? balance / homeValue : null, s, payment: s.firstPayment, totalPaid: s.totalPI + s.totalMI, cost: s.totalPI + s.totalMI - balance };
}

// ---------- market rates ----------

export const CREDIT = [
  ["GE740", "740 or higher"],
  ["B720A739", "720 to 739"],
  ["B700A719", "700 to 719"],
  ["B680A699", "680 to 699"],
  ["LT680", "Below 680"],
];
// Rough annual private mortgage insurance on a conventional loan above 80% of the home's value, by credit score.
const PMI = { GE740: 0.0035, B720A739: 0.005, B700A719: 0.0065, B680A699: 0.0085, LT680: 0.011 };

export const latest = (rates, key) => rates?.series?.[key]?.pts?.at(-1) || null;
// The value on or before day d.
export function valueOn(rates, key, d) {
  const pts = rates?.series?.[key]?.pts || [];
  let v = null;
  for (const p of pts) {
    if (p[0] > d) break;
    v = p;
  }
  return v;
}

// Today's rate for each loan type. ltv: the new loan over the home's value. Conventional rates use the credit-score and
// loan-to-value index when there is one, and the 15-year rate gets the same credit adjustment as the 30-year.
export function marketRates(rates, { credit = "GE740", ltv = 0.8 } = {}) {
  const out = {};
  const put = (k, key, src) => {
    const p = latest(rates, key);
    if (p) out[k] = { rate: p[1], at: p[0], src, key };
  };
  put("c30avg", "c30", "Optimal Blue 30-year conforming, all borrowers");
  put("pmms30", "pmms30", "Freddie Mac weekly survey, 30-year");
  put("pmms15", "pmms15", "Freddie Mac weekly survey, 15-year");
  const bucket = `c30_${ltv > 0.8 ? "gt80" : "le80"}_${credit}`;
  put("c30", bucket, `Optimal Blue 30-year conforming, credit ${CREDIT.find((c) => c[0] === credit)?.[1] || credit}, ${ltv > 0.8 ? "over" : "up to"} 80% of value`);
  if (!out.c30 && out.c30avg) out.c30 = { ...out.c30avg };
  if (!out.c30 && out.pmms30) out.c30 = { ...out.pmms30 };
  const adj = out.c30 && out.c30avg && out.c30.key !== out.c30avg.key ? out.c30.rate - out.c30avg.rate : 0;
  put("c15", "c15", "Optimal Blue 15-year conforming");
  if (!out.c15 && out.pmms15) out.c15 = { ...out.pmms15 };
  if (out.c15 && adj) out.c15 = { ...out.c15, rate: r3(out.c15.rate + adj), src: `${out.c15.src}, with the same credit adjustment` };
  if (out.c30 && out.c15)
    out.c20 = { rate: r3(out.c30.rate - 0.4 * (out.c30.rate - out.c15.rate)), at: out.c30.at, src: "Estimated between the 30-year and 15-year rates (no free 20-year index)", est: true };
  put("fha30", "fha30", "Optimal Blue 30-year FHA");
  put("va30", "va30", "Optimal Blue 30-year VA");
  put("usda30", "usda30", "Optimal Blue 30-year USDA");
  put("jumbo30", "jumbo30", "Optimal Blue 30-year jumbo");
  return out;
}
const r3 = (n) => Math.round(n * 1000) / 1000;

// Baseline Fannie/Freddie limit for one-unit homes (FHFA). Higher in high-cost counties; editable in the tab.
export const conformingLimit = (day) => (day >= "2027-01-01" ? 855400 : 832750);

// ---------- refinance options ----------

// The options worth showing for this loan. plan: { vaEligible, vaFirstUse, vaExempt, limit }.
export function optionTemplates(mr, cur, plan) {
  const t = [];
  const type = (cur.type || "").toLowerCase();
  const isVA = type === "va",
    isFHA = type === "fha",
    isUSDA = type === "usda";
  const jumbo = cur.balance - (+plan.cashDown || 0) > (+plan.limit || conformingLimit(plan.today || "2026-12-01"));
  const c30 = jumbo ? mr.jumbo30 : mr.c30;
  if (c30) t.push({ key: "c30", name: jumbo ? "30-year fixed, jumbo" : "30-year fixed, conventional", kind: "conv", years: 30, ...c30, jumbo });
  if (mr.c20 && !jumbo) t.push({ key: "c20", name: "20-year fixed, conventional", kind: "conv", years: 20, ...mr.c20 });
  if (mr.c15) t.push({ key: "c15", name: jumbo ? "15-year fixed (conforming rate; jumbo may differ)" : "15-year fixed, conventional", kind: "conv", years: 15, ...mr.c15, est: jumbo || mr.c15.est });
  if (mr.fha30) t.push({ key: "fha30", name: isFHA ? "30-year FHA (streamline)" : "30-year FHA", kind: "fha", years: 30, ...mr.fha30, streamline: isFHA });
  if (mr.va30 && (plan.vaEligible || isVA)) t.push({ key: "va30", name: isVA ? "30-year VA (IRRRL streamline)" : "30-year VA", kind: "va", years: 30, ...mr.va30, irrrl: isVA });
  if (mr.usda30 && isUSDA) t.push({ key: "usda30", name: "30-year USDA (streamline)", kind: "usda", years: 30, ...mr.usda30 });
  return t;
}

// Fills in how option o compares with the current loan: monthly and total change, where you stand each month
// (everything paid so far plus what's still owed), the break-even month, and the result after the planned stay.
function compare(o, cur, plan) {
  o.monthlyChange = o.payment - cur.payment;
  o.totalChange = o.totalPaid - cur.totalPaid;
  o.monthsChange = o.s.months - cur.monthsLeft;
  o.lowerMonthly = o.monthlyChange < -0.5;
  o.lowerTotal = o.totalChange < -0.5;
  o.everyWay = o.lowerMonthly && o.lowerTotal;
  const n = Math.max(cur.s.months, o.s.months);
  const curNet = [cur.balance],
    newNet = [o.cash + o.amount];
  let pc = 0,
    pn = o.cash;
  for (let m = 1; m <= n; m++) {
    const a = cur.s.rows[m - 1],
      b = o.s.rows[m - 1];
    pc += a ? a.pi + a.mi : 0;
    pn += b ? b.pi + b.mi : 0;
    curNet.push(pc + (a ? a.bal : 0));
    newNet.push(pn + (b ? b.bal : 0));
  }
  o.curNet = curNet;
  o.newNet = newNet;
  // Break-even: the month after which refinancing stays ahead for good.
  let lastBehind = -1;
  for (let m = 0; m <= n; m++) if (newNet[m] > curNet[m] + 0.5) lastBehind = m;
  o.breakEven = lastBehind < n ? lastBehind + 1 : null;
  const stay = Math.round((+plan.stayYears || 0) * 12);
  o.stay = stay > 0 ? { months: Math.min(stay, n), ahead: curNet[Math.min(stay, n)] - newNet[Math.min(stay, n)] } : null;
  return o;
}

// One refinance option against the current loan.
// o: { name, kind (conv|fha|va|usda|quote), years, rate, points?, fees?, arm?: { years, rate } }
// plan: { cashDown, closingPct, closingCost, roll, points, pointCut, credit, stayYears, vaFirstUse, vaExempt }
export function evaluate(o, cur, plan) {
  const cashDown = Math.min(+plan.cashDown || 0, cur.balance);
  const base = cur.balance - cashDown;
  const months = Math.round((+o.years || 30) * 12);
  const quote = o.kind === "quote";
  const points = quote ? +o.points || 0 : +plan.points || 0;
  const rate = Math.max(0, +o.rate - (quote ? 0 : points * (+plan.pointCut || 0.25)));
  const closing = quote && o.fees !== undefined && o.fees !== "" ? +o.fees : +plan.closingCost > 0 ? +plan.closingCost : base * ((plan.closingPct ?? 2.5) / 100);
  const pointsCost = base * (points / 100);
  const rolled = plan.roll ? closing + pointsCost : 0;
  let amount = base + rolled;
  const hv = cur.homeValue || 0;
  // Government loans: an upfront fee (usually added to the loan) and, for FHA and USDA, a yearly premium.
  let upfront = 0,
    upfrontWhat = "",
    mi = null,
    miWhat = "";
  if (o.kind === "fha") {
    upfront = amount * 0.0175;
    upfrontWhat = "FHA upfront premium (1.75%)";
  } else if (o.kind === "va" && !plan.vaExempt) {
    const pct = o.irrrl ? 0.005 : plan.vaFirstUse === false ? 0.033 : 0.0215;
    upfront = amount * pct;
    upfrontWhat = `VA funding fee (${(pct * 100).toFixed(2).replace(/0$/, "")}%)`;
  } else if (o.kind === "usda") {
    upfront = amount * 0.01;
    upfrontWhat = "USDA guarantee fee (1%)";
  }
  amount += upfront;
  const ltv = hv ? amount / hv : null;
  if (o.kind === "conv" || o.kind === "quote") {
    if (ltv && ltv > 0.8 && !(o.kind === "quote" && o.noMi)) {
      const pct = PMI[plan.credit] ?? PMI.GE740;
      mi = { monthly: (amount * pct) / 12, stopBalance: 0.78 * hv };
      miWhat = `PMI, about ${(pct * 100).toFixed(2)}% a year until you owe 78% of the home's value`;
    }
  } else if (o.kind === "fha") {
    const pct = months <= 180 ? (ltv && ltv > 0.9 ? 0.004 : 0.0015) : ltv && ltv > 0.95 ? 0.0055 : 0.005;
    mi = { pct, months: ltv && ltv <= 0.9 ? 132 : null };
    miWhat = `FHA yearly premium, ${(pct * 100).toFixed(2)}% of the balance${ltv && ltv <= 0.9 ? " for 11 years" : " for the life of the loan"}`;
  } else if (o.kind === "usda") {
    mi = { pct: 0.0035 };
    miWhat = "USDA yearly fee, 0.35% of the balance";
  }
  const arm = o.arm && +o.arm.years > 0 ? { months: Math.round(+o.arm.years * 12), rate: +o.arm.rate || rate } : null;
  const s = schedule({ balance: amount, rate, months, mi, arm });
  const cash = cashDown + (plan.roll ? 0 : closing + pointsCost);
  const totalPaid = cash + s.totalPI + s.totalMI;
  const res = {
    ...o,
    rate,
    marketRate: +o.rate,
    months: s.months,
    amount,
    cashDown,
    closing,
    pointsCost,
    points,
    upfront,
    upfrontWhat,
    miWhat,
    cash,
    ltv,
    s,
    payment: s.firstPayment,
    pi: s.firstPI,
    totalPaid,
    // What borrowing costs from here on: interest, mortgage insurance and fees (the cash put down isn't a cost).
    cost: totalPaid - cur.balance,
    interest: s.totalInt,
  };
  compare(res, cur, plan);
  // A longer new loan paid off by the current loan's payoff date instead.
  if (s.months > cur.monthsLeft + 1 && !arm) {
    const pay = pmt(amount, rate, cur.monthsLeft);
    const s2 = schedule({ balance: amount, rate, payment: pay, months: cur.monthsLeft, mi });
    res.matchPayoff = { payment: s2.firstPayment, totalPaid: cash + s2.totalPI + s2.totalMI, months: s2.months };
    res.matchPayoff.totalChange = res.matchPayoff.totalPaid - cur.totalPaid;
    res.matchPayoff.monthlyChange = res.matchPayoff.payment - cur.payment;
  }
  return res;
}

// Keep the current loan and put the same cash toward it, then have the lender recast (re-amortize) the payment.
export function recastOption(cur, plan) {
  const cash = Math.min(+plan.cashDown || 0, cur.balance);
  if (!(cash > 0)) return null;
  const fee = 300;
  const bal = cur.balance - cash;
  const pi = pmt(bal, cur.rate, cur.monthsLeft);
  const miMonthly = +cur.mi || 0;
  const mi = miMonthly ? { monthly: miMonthly, stopBalance: cur.miLife || !cur.homeValue ? null : 0.78 * cur.homeValue } : null;
  const s = schedule({ balance: bal, rate: cur.rate, payment: pi, months: cur.monthsLeft, mi });
  const totalPaid = cash + fee + s.totalPI + s.totalMI;
  const o = { key: "recast", name: "Keep your loan, pay it down and recast", kind: "recast", years: cur.monthsLeft / 12, rate: cur.rate, marketRate: cur.rate, months: s.months, amount: bal, cashDown: cash, closing: fee, pointsCost: 0, points: 0, upfront: 0, cash: cash + fee, s, payment: s.firstPayment, pi: s.firstPI, totalPaid, cost: totalPaid - cur.balance, interest: s.totalInt, ltv: cur.homeValue ? bal / cur.homeValue : null };
  compare(o, cur, plan);
  return o;
}

// The highest market rate at which this option would lower both the monthly payment and the total cost.
export function triggerRate(o, cur, plan) {
  const ok = (r) => evaluate({ ...o, rate: r, arm: null }, cur, plan).everyWay;
  if (!ok(0.01)) return null;
  let lo = 0.01,
    hi = Math.max(cur.rate, o.rate) + 2;
  if (ok(hi)) return hi;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid;
    else hi = mid;
  }
  return Math.floor(lo * 1000) / 1000;
}

// ---------- the verdict at the top ----------

export function verdict(cur, options) {
  const all = options.filter((o) => o.kind !== "recast");
  const every = all.filter((o) => o.everyWay).sort((a, b) => a.totalChange - b.totalChange);
  // A fixed rate is preferred: an adjustable quote's later years rest on a guess about where its rate resets.
  if (every.length) return { level: "yes", best: every.find((o) => !o.arm) || every[0], every: [every.find((o) => !o.arm) || every[0], ...every.filter((o) => o !== (every.find((x) => !x.arm) || every[0]))] };
  const monthly = [...all].sort((a, b) => a.monthlyChange - b.monthlyChange)[0];
  const total = [...all].sort((a, b) => a.totalChange - b.totalChange)[0];
  return { level: monthly?.lowerMonthly || total?.lowerTotal ? "mixed" : "no", monthly, total };
}

// ---------- where rates may be heading ----------

const yoy = (rates, key, d) => {
  const a = valueOn(rates, key, d);
  if (!a) return null;
  const y = `${+a[0].slice(0, 4) - 1}${a[0].slice(4)}`;
  const b = valueOn(rates, key, y);
  return b ? (a[1] / b[1] - 1) * 100 : null;
};
const back = (d, days) => new Date(new Date(`${d}T00:00:00Z`).getTime() - days * 864e5).toISOString().slice(0, 10);

// Each signal: { name, value, dir: "down" | "up" | "flat", why }. "down" points to lower mortgage rates ahead.
export function outlook(rates, today) {
  const sig = [];
  const L = (k) => latest(rates, k);
  const p30 = L("pmms30");
  if (p30) {
    const q = valueOn(rates, "pmms30", back(p30[0], 91));
    const y = valueOn(rates, "pmms30", back(p30[0], 365));
    const ch = q ? p30[1] - q[1] : 0;
    sig.push({
      key: "trend",
      name: "Mortgage rate trend",
      value: `${p30[1].toFixed(2)}% now, ${q ? `${fmtCh(ch)} in 3 months` : ""}${y ? `, ${fmtCh(p30[1] - y[1])} in a year` : ""}`,
      dir: ch <= -0.25 ? "down" : ch >= 0.25 ? "up" : "flat",
      why: ch <= -0.25 ? "Rates have been falling. Trends often run for months, though they can turn quickly." : ch >= 0.25 ? "Rates have been climbing, so waiting has recently cost money." : "Rates have moved sideways over the last three months.",
    });
  }
  const t10 = L("t10");
  if (p30 && t10) {
    // Long-run spread between the 30-year mortgage and the 10-year Treasury (weekly, all the history kept).
    const pts = rates.series.pmms30.pts;
    let sum = 0,
      n = 0;
    for (const [d, v] of pts) {
      if (d < back(today, 25 * 365)) continue;
      const t = valueOn(rates, "t10", d);
      if (t) {
        sum += v - t[1];
        n++;
      }
    }
    const avg = n ? sum / n : 1.7;
    const spread = p30[1] - (valueOn(rates, "t10", p30[0])?.[1] ?? t10[1]);
    sig.push({
      key: "spread",
      name: "Mortgage rates vs the 10-year Treasury",
      value: `${spread.toFixed(2)} points over the 10-year (${t10[1].toFixed(2)}%); the ${n > 500 ? "long-run" : "recent"} average is ${avg.toFixed(2)}`,
      dir: spread > avg + 0.35 ? "down" : spread < avg - 0.25 ? "up" : "flat",
      why:
        spread > avg + 0.35
          ? "Mortgages are priced well above Treasuries. If that gap narrows toward normal, mortgage rates can fall even if Treasury yields don't."
          : spread < avg - 0.25
            ? "The gap is unusually thin, leaving little room for mortgage rates to fall on their own."
            : "The gap is near normal, so mortgage rates will mostly follow the 10-year Treasury yield.",
    });
  }
  const t2 = L("t2"),
    ff = L("ff");
  if (t2 && ff) {
    const g = t2[1] - ff[1];
    sig.push({
      key: "fedpath",
      name: "What bond markets expect from the Fed",
      value: `2-year Treasury ${t2[1].toFixed(2)}% vs fed funds ${ff[1].toFixed(2)}%`,
      dir: g <= -0.25 ? "down" : g >= 0.25 ? "up" : "flat",
      why: g <= -0.25 ? "The 2-year yield is below the Fed's rate, which usually means markets expect rate cuts." : g >= 0.25 ? "The 2-year yield is above the Fed's rate, which usually means markets expect hikes or no cuts." : "Markets expect the Fed to hold roughly steady.",
    });
    const f6 = valueOn(rates, "ff", back(ff[0], 182));
    if (f6) {
      const c = ff[1] - f6[1];
      sig.push({
        key: "fed",
        name: "Fed policy, last 6 months",
        value: `Fed funds ${ff[1].toFixed(2)}%, ${fmtCh(c)} since ${monthName(f6[0])}`,
        dir: c <= -0.2 ? "down" : c >= 0.2 ? "up" : "flat",
        why: c <= -0.2 ? "The Fed has been cutting. Cuts lower short-term rates directly and tend to pull mortgage rates down over time." : c >= 0.2 ? "The Fed has been raising rates." : "The Fed hasn't changed rates recently.",
      });
    }
  }
  const cpiNow = yoy(rates, "cpi", today);
  const cpiLast = L("cpi");
  if (cpiNow !== null && cpiLast) {
    const prior = yoy(rates, "cpi", back(cpiLast[0], 182));
    const ch = prior === null ? 0 : cpiNow - prior;
    sig.push({
      key: "cpi",
      name: "Inflation",
      value: `${cpiNow.toFixed(1)}% over the past year${prior !== null ? ` (was ${prior.toFixed(1)}% six months earlier)` : ""}`,
      dir: ch <= -0.3 || (cpiNow < 2.6 && ch <= 0) ? "down" : ch >= 0.3 || cpiNow > 3.5 ? "up" : "flat",
      why: ch <= -0.3 ? "Inflation is cooling, which gives the Fed and bond markets room for lower rates." : ch >= 0.3 ? "Inflation is heating up, which tends to push long-term rates higher." : cpiNow > 3.5 ? "Inflation is still well above the Fed's 2% goal." : "Inflation is roughly steady.",
    });
  }
  const be = L("be5");
  if (be) {
    const b3 = valueOn(rates, "be5", back(be[0], 91));
    const ch = b3 ? be[1] - b3[1] : 0;
    sig.push({
      key: "be",
      name: "Inflation the bond market expects (5-year)",
      value: `${be[1].toFixed(2)}%${b3 ? `, ${fmtCh(ch)} in 3 months` : ""}`,
      dir: ch <= -0.15 ? "down" : ch >= 0.15 ? "up" : "flat",
      why: ch <= -0.15 ? "Investors expect less inflation than they did, which usually eases long-term yields." : ch >= 0.15 ? "Investors expect more inflation, which usually lifts long-term yields." : "Inflation expectations are steady.",
    });
  }
  const un = rates?.series?.unrate?.pts || [];
  if (un.length >= 15) {
    const avg3 = (un.at(-1)[1] + un.at(-2)[1] + un.at(-3)[1]) / 3;
    const low12 = Math.min(...un.slice(-15, -3).map((p) => p[1]));
    const rise = avg3 - low12;
    sig.push({
      key: "jobs",
      name: "Job market",
      value: `Unemployment ${un.at(-1)[1].toFixed(1)}% (3-month average ${rise >= 0 ? "+" : "−"}${Math.abs(rise).toFixed(1)} from its 12-month low)`,
      dir: rise >= 0.3 ? "down" : rise <= 0 && un.at(-1)[1] < 4 ? "up" : "flat",
      why: rise >= 0.5 ? "Unemployment has risen enough to trip the Sahm rule, a classic recession signal. Recessions usually bring lower rates." : rise >= 0.3 ? "Unemployment is creeping up, a sign the economy is cooling." : rise <= 0 && un.at(-1)[1] < 4 ? "The job market is tight, which keeps pressure on wages and rates." : "The job market is steady.",
    });
  }
  if (t10 && t2) {
    const c = t10[1] - t2[1];
    sig.push({
      key: "curve",
      name: "Yield curve (10-year minus 2-year)",
      value: `${c >= 0 ? "+" : "−"}${Math.abs(c).toFixed(2)} points`,
      dir: c < 0 ? "down" : "flat",
      why: c < 0 ? "The curve is inverted, which has come before most recessions (and the rate cuts that follow)." : "The curve is positive, which is normal and doesn't point either way.",
    });
  }
  // Where today's rate sits in its own recent history.
  let percentile = null;
  if (p30) {
    const five = rates.series.pmms30.pts.filter((p) => p[0] >= back(p30[0], 5 * 365)).map((p) => p[1]);
    percentile = five.length ? five.filter((v) => v < p30[1]).length / five.length : null;
  }
  const down = sig.filter((s) => s.dir === "down").length;
  const up = sig.filter((s) => s.dir === "up").length;
  const lean = down >= up + 2 ? "down" : up >= down + 2 ? "up" : "mixed";
  return { signals: sig, down, up, lean, percentile, p30 };
}
const monthName = (d) => `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;
const fmtCh = (c) => `${c > 0 ? "+" : c < 0 ? "−" : "±"}${Math.abs(c).toFixed(2)} pts`;

// ---------- mortgage insurance: when it can come off ----------

// cur: currentLoan(...). opts: { origValue, origDate ("YYYY-MM"), termYears, growth (% a year), appraisal ($), today }.
// Conventional PMI (Homeowners Protection Act, Fannie/Freddie rules):
//   - ask to cancel once the balance is 80% of the original value (on schedule or by paying extra), good payment history;
//   - it ends on its own at 78% of the original value on the original schedule, and at the loan's midpoint at the latest;
//   - on today's value with a new appraisal: 75% if the loan is 2 to 5 years old, 80% after 5 years (not before 2 years,
//     unless the value rose from improvements).
// FHA MIP (case numbers since June 2013): 11 years if the first loan-to-value was 90% or less, otherwise for life; the way
// out early is a conventional refinance at 80% or less of today's value. USDA's fee is for life, same way out.
export function miPlan(cur, o) {
  const type = (cur.type || "conventional").toLowerCase();
  const mi = +cur.mi || 0;
  const day = o.today;
  const value = cur.homeValue || 0;
  const g = (+o.growth || 0) / 100;
  const valueAt = (m) => value * (1 + g) ** (m / 12);
  const age = o.origDate ? monthsBetween(`${o.origDate.slice(0, 7)}-01`, `${day.slice(0, 7)}-01`) : null;
  const rows = cur.s.rows;
  const balAt = (m) => (m <= 0 ? cur.balance : rows[Math.min(m, rows.length) - 1]?.bal ?? 0);
  const firstMonth = (ok) => {
    for (let m = 0; m <= rows.length; m++) if (ok(m)) return m;
    return null;
  };
  const out = { type, mi, value, balance: cur.balance, ltv: value ? cur.balance / value : null, age, routes: [], growth: g };
  if (type === "va") return { ...out, none: "VA loans have no monthly mortgage insurance." };
  if (!mi) return { ...out, none: "Enter your monthly mortgage insurance (PMI or MIP) in Your current loan to see when it can come off." };
  if (!value) return { ...out, none: "Add the home's value (or a house in Settings) to compare it with what you owe." };
  // Interest saved by paying `lump` toward the balance today with the same payment.
  const interestSaved = (lump) => {
    const s = schedule({ balance: cur.balance - lump, rate: cur.rate, payment: cur.pi, months: cur.monthsLeft });
    return Math.max(0, cur.s.totalInt - s.totalInt);
  };
  const lumpFor = (target, m = 0) => Math.max(0, balAt(m) - target);

  if (type === "fha" || type === "usda") {
    const origLtv = o.origValue && cur.origAmount ? cur.origAmount / o.origValue : null;
    if (type === "fha" && origLtv !== null && origLtv <= 0.9 && age !== null) {
      const left = Math.max(0, 132 - age);
      out.routes.push({ key: "fha11", name: "FHA premium ends after 11 years", when: left, cost: 0, saves: mi * left, text: `Your first loan was ${Math.round(origLtv * 100)}% of the purchase value, so the premium stops after 11 years${left ? `, in ${fmtM(left)}` : " (it should already have stopped)"}.` });
    } else
      out.routes.push({ key: "life", name: type === "fha" ? "FHA premium is for the life of the loan" : "USDA fee is for the life of the loan", when: null, text: type === "fha" ? (origLtv === null ? "FHA loans since June 2013 keep the premium for life when the first loan was over 90% of the value (enter the original value and amount to check), or 11 years when it was 90% or less." : "Your first loan was over 90% of the value, so the premium never ends on its own.") : "The USDA annual fee never ends on its own." });
    // Refinance into a conventional loan at 80% or less of today's value.
    const target = 0.8 * value;
    const nowOk = cur.balance <= target;
    const m = firstMonth((k) => balAt(k) <= 0.8 * valueAt(k));
    out.routes.push({
      key: "refi",
      name: "Refinance into a conventional loan with no PMI",
      now: nowOk,
      when: m,
      lump: lumpFor(target),
      text: nowOk
        ? `You owe ${pctOf(cur.balance / value)} of today's value, so a conventional refinance needs no PMI. Check the 30-year and 15-year rows above to see if the new rate and closing costs make it worth it.`
        : `A conventional loan needs no PMI at 80% of value: owe ${money(target)} or less (now ${money(cur.balance)}). ${m !== null ? `At ${(g * 100).toFixed(1)}% a year home value growth that's in about ${fmtM(m)}` : ""}${lumpFor(target) ? `, or pay ${money(lumpFor(target))} toward the loan first` : ""}.`,
    });
    out.verdict = nowOk ? { level: "act", text: `You owe ${pctOf(cur.balance / value)} of your home's estimated value, so refinancing into a conventional loan would drop the ${money(mi)} a month ${type === "fha" ? "FHA premium" : "USDA fee"}. Compare the conventional options above.` } : null;
    return finish(out, mi);
  }

  // Conventional (and jumbo / other with PMI).
  const ov = +o.origValue || 0;
  const midpoint = +o.termYears > 0 && age !== null ? Math.max(0, (+o.termYears * 12) / 2 - age) : null;
  if (ov) {
    // The original schedule: balances from the original amount at the note rate. If unknown, today's schedule is used.
    const m80 = firstMonth((k) => balAt(k) <= 0.8 * ov);
    const m78 = firstMonth((k) => balAt(k) <= 0.78 * ov);
    out.routes.push({ key: "ask80", name: "Ask your servicer at 80% of the original value", now: m80 === 0, when: m80, lump: lumpFor(0.8 * ov), text: m80 === 0 ? `You owe ${pctOf(cur.balance / ov)} of the original value, so you can ask to cancel PMI now (in writing, with a good payment history; the servicer may still want proof the value hasn't dropped).` : `You reach 80% of the original ${money(ov)} value (${money(0.8 * ov)}) ${m80 !== null ? `in ${fmtM(m80)}, ${fmtYm(addMonths(day, m80))}` : "late in the loan"}. Paying ${money(lumpFor(0.8 * ov))} extra gets you there now.` });
    out.routes.push({ key: "auto78", name: "Ends on its own at 78% of the original value", now: m78 === 0, when: midpoint !== null && m78 !== null ? Math.min(m78, midpoint) : m78 ?? midpoint, text: `By law PMI ends automatically at 78% (${money(0.78 * ov)})${m78 !== null ? `, in ${fmtM(m78)}` : ""}${midpoint !== null ? `, and no later than the loan's midpoint (${fmtM(midpoint)})` : ""}.` });
  } else out.routes.push({ key: "need", name: "Original value needed", when: null, text: "Enter what the home was worth when you got the loan (purchase price or appraisal) to see the 80% and 78% dates." });
  // Today's value, with a new appraisal.
  const need = age === null ? 0.75 : age < 24 ? null : age < 60 ? 0.75 : 0.8;
  if (need === null)
    out.routes.push({ key: "appraise", name: "New appraisal (today's value)", when: 24 - age, text: `Lenders usually won't use a new appraisal until the loan is 2 years old (${fmtM(24 - age)} from now), unless the value rose from improvements you made.` });
  else {
    const target = need * value;
    const nowOk = cur.balance <= target;
    const m = firstMonth((k) => {
      const a = age === null ? 24 : age + k;
      const t = (a < 24 ? 0 : a < 60 ? 0.75 : 0.8) * valueAt(k);
      return a >= 24 && balAt(k) <= t;
    });
    out.routes.push({
      key: "appraise",
      name: `New appraisal at ${Math.round(need * 100)}% of today's value`,
      now: nowOk,
      when: m,
      lump: lumpFor(target),
      cost: +o.appraisal || 500,
      text: `${age === null ? "Assuming the loan is 2 to 5 years old (enter when it started to check). " : `Your loan is ${fmtM(age)} old, so lenders want ${Math.round(need * 100)}% or less of the appraised value${age < 60 ? ` (80% once it's 5 years old, in ${fmtM(60 - age)})` : ""}. `}At ${money(value)} that's ${money(target)} or less; you owe ${money(cur.balance)} (${pctOf(cur.balance / value)}). ${nowOk ? "You qualify now, if the appraisal comes in near the estimate." : `${lumpFor(target) ? `Pay ${money(lumpFor(target))} extra to qualify now` : ""}${m !== null ? `${lumpFor(target) ? ", or" : ""} with ${(g * 100).toFixed(1)}% a year value growth you'd qualify in about ${fmtM(m)} (${fmtYm(addMonths(day, m))})` : ""}.`} An appraisal costs about ${money(+o.appraisal || 500)}.`,
    });
  }
  // The earliest the PMI would come off without doing anything (automatic 78% / midpoint), for the savings figure.
  const auto = out.routes.find((r) => r.key === "auto78")?.when ?? null;
  out.autoEnd = auto;
  for (const r of out.routes) {
    if (r.when === null || r.when === undefined || auto === null) continue;
    const start = r.now ? 0 : r.when;
    r.saves = Math.max(0, mi * (auto - start)) - (r.cost || 0);
  }
  for (const r of out.routes)
    if (r.lump > 0 && auto !== null) {
      // Insurance saved by qualifying now instead of when this route would qualify anyway.
      r.lumpMonths = r.when !== null && r.when !== undefined ? r.when : auto;
      r.lumpSaves = mi * r.lumpMonths;
      r.lumpInterest = interestSaved(Math.min(r.lump, cur.balance));
      r.lumpYield = (mi * 12) / r.lump + cur.rate / 100;
    }
  const now = out.routes.filter((r) => r.now);
  if (now.length) {
    const r = now.sort((a, b) => (a.cost || 0) - (b.cost || 0))[0];
    out.verdict = { level: "act", text: `You can drop your ${money(mi)} a month PMI now: ${r.key === "ask80" ? "ask your servicer to cancel it, since you owe under 80% of the original value" : "order an appraisal through your servicer, since you owe under " + Math.round(need * 100) + "% of today's estimated value"}.${auto ? ` Left alone it would run ${fmtM(auto)} more, about ${money(mi * auto)}.` : ""}` };
  }
  return finish(out, mi);
}
function finish(out, mi) {
  if (!out.verdict) {
    const timed = out.routes.filter((r) => r.when !== null && r.when !== undefined && r.when > 0).sort((a, b) => a.when - b.when);
    const lump = out.routes.filter((r) => r.lump > 0).sort((a, b) => a.lump - b.lump)[0];
    out.verdict = {
      level: "wait",
      text: `Not yet. ${timed.length ? `The earliest way out is "${timed[0].name.toLowerCase()}", in about ${fmtM(timed[0].when)}.` : ""}${lump ? ` Paying ${money(lump.lump)} toward the balance would end it now${lump.lumpMonths ? `, ${fmtM(lump.lumpMonths)} sooner, saving about ${money(lump.lumpSaves)} of insurance${lump.lumpYield ? ` (about ${(lump.lumpYield * 100).toFixed(1)}% a year on that cash while it lasts, counting your loan's rate)` : ""}` : ""}.` : ""}`,
    };
  }
  return out;
}
const money = (n) => "$" + Math.round(n).toLocaleString("en-US");
const pctOf = (v) => `${Math.round(v * 1000) / 10}%`;
const fmtM = (m) => {
  const y = Math.floor(m / 12),
    mo = m % 12;
  return `${y ? `${y} yr${y === 1 ? "" : "s"}` : ""}${y && mo ? " " : ""}${mo || !y ? `${mo} mo` : ""}`;
};
const fmtYm = (ym) => `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;
