// Derived views for the Week, Plan and Taxes tabs, the subscription audit and the investment breakdown.
// Everything here is computed in the browser from the synced data; nothing is stored.

const r2 = (n) => Math.round(n * 100) / 100;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const days = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 864e5);
export const shift = (d, n) => new Date(new Date(`${d}T12:00:00`).getTime() + n * 864e5).toISOString().slice(0, 10);
// Same day of the month n months later, clamped to the month's last day.
export const addMonthsDay = (d, n) => {
  const [y, m, day] = d.split("-").map(Number);
  const last = new Date(y, m - 1 + n + 1, 0).getDate();
  const x = new Date(y, m - 1 + n, Math.min(day, last), 12);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);
const mostCommon = (a) => {
  const m = new Map();
  for (const x of a) if (x != null) m.set(x, (m.get(x) || 0) + 1);
  return [...m].sort((x, y) => y[1] - x[1])[0]?.[0];
};
const money = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
export const PER_YEAR = { weekly: 52, monthly: 12, quarterly: 4, annual: 1 };

export function insights(c) {
  const alerts = [];
  const forecast = cashForecast(c);
  for (const f of forecast.accounts)
    if (f.low && days(c.today, f.low.d) <= 21)
      alerts.push({
        level: "warn",
        title: `${f.name} may run low:`,
        text: `projected ${money(f.low.b)} around ${fmtDay(f.low.d)} with expected bills and spending. See the Plan tab.`,
      });
  return {
    alerts,
    weekly: weeklySummary(c),
    forecast,
    subAudit: subscriptionAudit(c),
    taxes: taxReport(c),
    investments: investmentMix(c),
    goalsBase: goalsBase(c),
  };
}

// ---------- week by week ----------

function netOn(c, day) {
  const rec = Object.keys(c.raw.balances || {})
    .sort()
    .filter((d) => d <= day)
    .at(-1);
  if (!rec) return null;
  const vals = c.raw.balances[rec];
  let total = 0;
  for (const a of c.raw.accounts) {
    if (["ignore", "partner"].includes(c.role(a.id)) || vals[a.id] == null) continue;
    const t = c.typeOf(a);
    total += t === "credit" || t === "loan" ? -Math.abs(vals[a.id]) : vals[a.id];
  }
  return { d: rec, total: r2(total) };
}

function weeklySummary(c) {
  const monday = (d) => shift(d, -((new Date(`${d}T12:00:00`).getDay() + 6) % 7));
  const cur = monday(c.today);
  const first = c.spend.map((t) => t.d).sort()[0] || c.today;
  const inWeek = (d, s, e) => d >= s && d <= e;
  const cats = (l) => {
    const m = new Map();
    for (const t of l) m.set(c.pretty(t.c1), (m.get(c.pretty(t.c1)) || 0) + t.amt);
    return m;
  };
  const weeks = [];
  for (let i = 0; i < 9; i++) {
    const s = shift(cur, -7 * i);
    if (shift(s, 6) < first) break;
    const e = shift(s, 6);
    const end = e < c.today ? e : c.today;
    const l = c.spend.filter((t) => inWeek(t.d, s, e));
    // Typical week: the (up to) eight weeks before this one.
    const n = Math.max(1, Math.min(8, Math.floor(days(first, s) / 7)));
    const prev = c.spend.filter((t) => inWeek(t.d, shift(s, -7 * n), shift(s, -1)));
    const nowC = cats(l),
      prevC = cats(prev);
    const catRows = [...new Set([...nowC.keys(), ...prevC.keys()])]
      .map((k) => ({ cat: k, amount: r2(nowC.get(k) || 0), typical: r2((prevC.get(k) || 0) / n) }))
      .filter((r) => r.amount || r.typical >= 5)
      .sort((a, b) => b.amount - a.amount);
    const income = (list) => r2(sum(list.filter((x) => inWeek(x.d, s, e)).map((x) => x.amt)));
    const nw0 = netOn(c, shift(s, -1)),
      nw1 = netOn(c, end);
    weeks.push({
      start: s,
      end: e,
      elapsed: days(s, end) + 1,
      spend: r2(sum(l.map((t) => t.amt))),
      typical: r2(sum(prev.map((t) => t.amt)) / n),
      count: l.filter((t) => t.amt > 0).length,
      cats: catRows,
      income: { pay: income(c.pay), contract: income(c.contract), other: income(c.other), partner: income(c.partnerIn) },
      top: l
        .filter((t) => t.amt > 0)
        .sort((a, b) => b.amt - a.amt)
        .slice(0, 6)
        .map((t) => ({ d: t.d, n: t.m || t.n, amt: r2(t.amt), cat: c.pretty(t.c1) })),
      unusual: [
        ...c.unusual.charges.filter((u) => inWeek(u.d, s, e)).map((u) => ({ d: u.d, text: `${u.n} ${money(u.amt)}: ${u.why}` })),
        ...c.unusual.swings.filter((w) => inWeek(w.d1, s, e)).map((w) => ({ d: w.d1, text: `${w.account}: ${w.why}` })),
      ],
      renewed: c.recurring
        .map((r) => ({ r, h: r.hist.filter((h) => inWeek(h.d, s, e)).at(-1) }))
        .filter((x) => x.h)
        .map(({ r, h }) => ({ name: r.label || r.name, amt: h.amt, d: h.d, freq: r.freq })),
      upcoming: c.recurring
        .filter((r) => r.kind !== "reload" && r.next > end && r.next <= shift(end, 7))
        .sort((a, b) => a.next.localeCompare(b.next))
        .map((r) => ({ name: r.label || r.name, amt: r.amount, d: r.next, kind: r.kind })),
      netWorth: nw0 && nw1 && nw0.d !== nw1.d ? { from: nw0.total, to: nw1.total, d0: nw0.d, d1: nw1.d } : null,
    });
  }
  return weeks;
}

// ---------- cash forecast for checking accounts ----------

function cashForecast(c) {
  const H = 60;
  const end = shift(c.today, H);
  const lowAt = c.cfg.lowBalance === undefined || c.cfg.lowBalance === "" || c.cfg.lowBalance === null ? 100 : +c.cfg.lowBalance;
  const accts = c.raw.accounts.filter((a) => ["personal", "joint"].includes(c.role(a.id)) && c.typeOf(a) === "checking" && !a.stale);
  const ids = new Set(accts.map((a) => a.id));
  const ev = new Map(accts.map((a) => [a.id, []]));
  const add = (a, d, amt, label) => ids.has(a) && d > c.today && d <= end && ev.get(a).push({ d, amt: r2(amt), label });
  const modeled = new Set();

  // Paychecks into the account the last one landed in.
  for (const p of c.pay) modeled.add(p.id);
  if (c.lastPay && c.paycheck) {
    const step = c.cfg.payFrequency === "biweekly" ? 14 : 7;
    for (let d = shift(c.lastPay.d, step); d <= end; d = shift(d, step)) add(c.lastPay.a, d, c.paycheck, "Paycheck");
  }
  // Bills and subscriptions on the account they were last charged to.
  const step = { weekly: [0, 7], monthly: [1, 0], quarterly: [3, 0], annual: [12, 0] };
  for (const r of c.recurring) {
    for (const h of r.hist) modeled.add(h.id);
    if (!ids.has(r.a)) continue;
    if (!step[r.freq] || r.kind === "reload") continue; // auto reloads come at uneven times; their average is in everyday spending
    const [m, dd] = step[r.freq];
    for (let k = 0; k < 400; k++) {
      let d = m ? addMonthsDay(r.next, m * k) : shift(r.next, dd * k);
      if (d <= c.today) d = k === 0 ? shift(c.today, 1) : null;
      if (!d) continue;
      if (d > end) break;
      add(r.a, d, -r.amount, r.name);
    }
  }
  // Monthly joint contributions: yours (out of personal, into joint) and your partner's (into joint).
  for (const x of [...c.youToJoint, ...c.partnerIn]) for (const id of x.ids || []) modeled.add(id);
  const monthsAhead = [0, 1, 2].map((k) => addMonthsDay(`${c.today.slice(0, 7)}-01`, k).slice(0, 7));
  const plan = (list, amount, label, fromOut) => {
    const recent = list.filter((x) => x.d > shift(c.today, -120));
    if (!recent.length || !(amount > 0)) return;
    const day = median(recent.map((x) => +x.d.slice(8, 10)));
    const from = mostCommon(recent.map((x) => x.from)),
      to = mostCommon(recent.map((x) => x.to));
    for (const k of monthsAhead) {
      const paid = sum(list.filter((x) => x.d.slice(0, 7) === k).map((x) => x.amt));
      if (paid >= amount * 0.9) continue;
      const d = addMonthsDay(`${k}-01`, 0).slice(0, 8) + String(Math.min(day, 28)).padStart(2, "0");
      if (fromOut && from) add(from, d, -amount, label);
      if (to) add(to, d, amount, label);
    }
  };
  plan(c.youToJoint, +c.cfg.owed || 0, "Joint contribution", true);
  const partnerMonthly = sum(c.partnerIn.filter((x) => x.d > shift(c.today, -90)).map((x) => x.amt)) / 3;
  plan(c.partnerIn, r2(partnerMonthly), `From ${c.cfg.names.partner}`, false);

  const out = [];
  for (const a of accts) {
    // Everything else on the account, as a daily average of the last 90 days.
    const own = c.txs.filter((t) => t.a === a.id && !t.p && t.d > shift(c.today, -90) && t.d <= c.today && !modeled.has(t.src || t.id));
    const firstD = c.txs.filter((t) => t.a === a.id).map((t) => t.d).sort()[0];
    const span = Math.max(30, Math.min(90, firstD ? days(firstD, c.today) + 1 : 90));
    const daily = -sum(own.map((t) => t.amt)) / span;
    const evs = ev.get(a.id).sort((x, y) => x.d.localeCompare(y.d));
    let b = c.bankBalance(a);
    const points = [{ d: c.today, b: r2(b) }];
    for (let i = 1; i <= H; i++) {
      const d = shift(c.today, i);
      b += daily + sum(evs.filter((e) => e.d === d).map((e) => e.amt));
      points.push({ d, b: r2(b) });
    }
    const min = points.reduce((m, p) => (p.b < m.b ? p : m), points[0]);
    const low = points.slice(1).find((p) => p.b < lowAt) || null;
    out.push({ id: a.id, name: c.label(a), start: r2(c.bankBalance(a)), daily: r2(daily), points, min, low, events: evs.filter((e) => e.d <= shift(c.today, 31)) });
  }
  return { accounts: out, lowAt, horizon: H };
}

// ---------- subscriptions ----------

// Tags for filtering subscriptions, found from the name (you can change one in the audit). Two in the same tag overlap.
export const SUB_TAGS = ["Streaming", "Music", "Gaming", "Cloud storage", "News & reading", "AI tools", "Software"];
const OVERLAP = [
  ["Streaming", /netflix|hulu|disney|hbo|\bmax\b|paramount|peacock|apple tv|starz|showtime|mgm|prime video|youtube tv|sling|fubo|crunchyroll|britbox|amc\+|discovery|funimation|mubi|criterion|dropout|nebula|curiositystream|philo|frndly|tubi|pluto|espn\+|dazn/i],
  ["Music", /spotify|apple music|youtube music|youtube premium|pandora|tidal|amazon music|sirius/i],
  ["Cloud storage", /icloud|apple\.com\/bill|google one|google storage|dropbox|onedrive|box\.com/i],
  ["News & reading", /new york times|nytimes|washington post|wsj|wall street journal|atlantic|medium|substack|kindle unlimited|audible|scribd/i],
  ["AI tools", /openai|chatgpt|anthropic|claude|perplexity|copilot|cursor|midjourney/i],
  ["Gaming", /playstation|xbox|game pass|nintendo|ea play|ubisoft|humble|steam|geforce now|apple arcade|twitch/i],
  ["Software", /adobe|microsoft 365|office 365|1password|bitwarden|nordvpn|expressvpn|proton|jetbrains|github|notion|setapp|figma|canva/i],
];
export const tagOf = (text) => OVERLAP.find(([, re]) => re.test(text))?.[0] || null;

function subscriptionAudit(c) {
  const seen = c.raw.overrides?.seen || {};
  const items = c.recurring.map((r) => {
    const h = r.hist;
    const last = h.at(-1);
    const priorIdx = h.slice(0, -1).map((x) => Math.abs(x.amt - last.amt) > 0.005).lastIndexOf(true);
    const prior = priorIdx >= 0 ? h[priorIdx] : null;
    const increase = prior && last.amt > prior.amt * 1.02 && last.amt - prior.amt >= 0.5 ? { from: prior.amt, to: last.amt, d: h[priorIdx + 1].d } : null;
    const group = r.tag || null;
    return {
      key: r.key,
      name: r.name,
      kind: r.kind,
      freq: r.freq,
      amount: r.amount,
      yearly: r2(r.amount * (PER_YEAR[r.freq] || (r.every ? 365 / r.every : 0))),
      every: r.every,
      since: h[0].d,
      next: r.next,
      whose: r.whose,
      cat: r.cat,
      increase,
      group,
      kept: !!seen[`sub:${r.key}`],
      via: r.via,
      g: r.g,
      receipts: r.receipts,
      rsub: r.rsub,
      fromEmail: r.fromEmail,
      likely: r.likely,
      manual: r.manual,
      manualId: r.manualId,
      marked: r.marked,
      missed: r.missed,
      notice: r.notice,
      newAmount: r.newAmount,
      kindFixed: r.kindFixed,
      fixed: r.fixed,
      label: r.label,
      confirmed: r.confirmed,
      tag: r.tag,
      tagFixed: r.tagFixed,
    };
  });
  const groups = {};
  const OVERLAPPING = ["Streaming", "Music", "Cloud storage", "AI tools"];
  for (const i of items) if (OVERLAPPING.includes(i.group) && i.kind === "subscription") (groups[i.group] ||= []).push(i.label || i.name);
  for (const i of items) i.overlap = i.group && groups[i.group]?.length > 1 ? groups[i.group].filter((n) => n !== (i.label || i.name)) : null;
  return {
    items: items.sort((a, b) => b.yearly - a.yearly),
    subsYearly: r2(sum(items.filter((i) => i.kind === "subscription").map((i) => i.yearly))),
    billsYearly: r2(sum(items.filter((i) => i.kind === "bill").map((i) => i.yearly))),
    reloadsYearly: r2(sum(items.filter((i) => i.kind === "reload").map((i) => i.yearly))),
  };
}

// ---------- taxes and possible write-offs ----------

// Business expenses a software engineer doing contract work might deduct, with a default business-use share.
export const WRITE_OFFS = [
  { key: "phone", name: "Phone bill", pct: 50, c2: /TELEPHONE/, re: /verizon|t-mobile|tmobile|at&t|\batt\b|mint mobile|visible|google fi|cricket|us cellular|xfinity mobile|spectrum mobile/ },
  { key: "internet", name: "Internet", pct: 50, c2: /INTERNET_AND_CABLE/, re: /comcast|xfinity|spectrum|ziply|centurylink|lumen|frontier comm|google fiber|sonic\.net|starlink|astound|wave broadband|cox comm/ },
  {
    key: "hardware",
    name: "Computer & electronics",
    pct: 100,
    c2: /ELECTRONICS/,
    re: /best buy|b&h photo|bhphoto|newegg|micro center|apple store|apple online|dell\.com|lenovo|framework comp|system76|logitech|\blaptop|macbook|monitor|keyboard|\bmouse\b|\bssd\b|hard drive|usb-c|usb c hub|docking station|\bdock\b|webcam|headset|headphones|microphone|hdmi|displayport|raspberry pi|graphics card/,
  },
  {
    key: "software",
    name: "Software, cloud & domains",
    pct: 100,
    re: /github|amazon web services|\baws\b|google cloud|\bgcp\b|digitalocean|linode|akamai|heroku|vercel|netlify|cloudflare|jetbrains|openai|chatgpt|anthropic|claude\.ai|cursor|copilot|figma|notion|1password|bitwarden|namecheap|godaddy|porkbun|hover\.com|squarespace domains|google workspace|gsuite|zoom\.us|slack|docker|npmjs|apple developer|google play console|firebase|supabase|sentry|postman|tailscale/,
  },
  {
    key: "education",
    name: "Courses & books",
    pct: 100,
    re: /udemy|coursera|pluralsight|o'?reilly|egghead|frontend masters|educative|leetcode|manning|pragmatic|linkedin learning|codecademy|boot\.dev|programming|javascript|typescript|python|algorithms|kubernetes|software engineering|system design|clean code/,
  },
  { key: "office", name: "Office supplies & workspace", pct: 100, re: /staples|office depot|officemax|wework|regus|industrious|fedex office|ups store|\bdesk\b|office chair|ergonomic|printer|toner/ },
  { key: "pro", name: "Professional fees & events", pct: 100, re: /linkedin premium|linkedin|meetup|conference|summit pass|ieee|\bacm\b|toastmasters/ },
  // Home office: whole-home costs, deducted at the office's share of the home (Settings in the Taxes tab).
  // Internet and phone stay in their own groups above, so they aren't counted twice.
  {
    key: "home",
    name: "Home office: utilities & housing",
    pct: 0,
    home: true,
    c2: /RENT_AND_UTILITIES_(GAS_AND_ELECTRICITY|WATER|SEWAGE_AND_WASTE_MANAGEMENT|OTHER_UTILITIES|RENT)/,
    re: /puget sound energy|\bpse\b|pg&e|seattle city light|snohomish pud|tacoma public util|edison|duke energy|xcel energy|dominion energy|national grid|con ?ed|nw natural|cascade natural gas|water dist|utilities dept|city of .* util|sewer|waste management|\bwm\b.*(ezpay|corp)|republic services|recology|homeowners? ins|home insurance|renters ins|lemonade|hoa\b|homeowners assoc|pest control|terminix|orkin|home security|adt security|simplisafe/,
  },
];
const TAX_PAYMENT = /\b(irs|us treasury|u\.s\. treasury|eftps|usataxpymt|tax pymt|estimated tax|franchise tax|dept of revenue|department of revenue)\b/i;

// Payments on a kind of loan in year y: the bank side (Plaid's loan-payment category), else payments seen on the
// loan account itself (money in lowers what's owed).
function loanPaid(c, yt, y, code, subtype) {
  const bank = yt.filter((t) => t.amt > 0 && t.c2 === `LOAN_PAYMENTS_${code}_PAYMENT`);
  const onLoan = c.txs.filter((t) => t.d.slice(0, 4) === String(y) && t.amt < 0 && c.acct.get(t.a)?.type === "loan" && c.acct.get(t.a)?.subtype === subtype && c.role(t.a) !== "ignore");
  const l = bank.length ? bank : onLoan;
  return { total: r2(sum(l.map((t) => Math.abs(t.amt)))), count: l.length };
}

function taxReport(c) {
  const notBiz = c.raw.overrides?.notBiz || {};
  const mine = (t) => ["personal", "joint"].includes(c.role(t.a));
  const isSpend = (t) => t.amt > 0 && !c.moved.has(t.id) && !c.notSpending.has(t.c1) && !c.notSpending.has(t.c2);
  const y0 = +c.today.slice(0, 4);
  const years = {};
  for (const y of [y0, y0 - 1]) {
    const inY = (d) => d.slice(0, 4) === String(y);
    const yt = c.txs.filter((t) => inY(t.d) && mine(t));
    if (!yt.length) continue;
    const candidates = [];
    for (const t of yt.filter(isSpend)) {
      const text = `${t.n || ""} ${t.m || ""} ${(t.items || []).join(" ")}`.toLowerCase();
      const g = WRITE_OFFS.find((w) => (w.c2 && w.c2.test(t.c2 || "")) || w.re.test(text));
      if (!g) continue;
      const hit = text.match(g.re)?.[0];
      candidates.push({ id: t.id, d: t.d, n: t.m || t.n, amt: r2(t.amt), a: c.label(c.acct.get(t.a)), group: g.key, why: hit ? `matched “${hit.trim()}”` : "Plaid category", items: t.items?.slice(0, 3), off: !!notBiz[t.id] });
    }
    years[y] = {
      contract: r2(sum(c.contract.filter((x) => inY(x.d)).map((x) => x.amt))),
      contractCount: c.contract.filter((x) => inY(x.d)).length,
      otherIncome: r2(sum(c.other.filter((x) => inY(x.d)).map((x) => x.amt))),
      pay: r2(sum(c.pay.filter((x) => inY(x.d)).map((x) => x.amt))),
      taxPaid: yt.filter((t) => t.amt > 0 && TAX_PAYMENT.test(`${t.n} ${t.m || ""}`)).map((t) => ({ d: t.d, n: t.m || t.n, amt: r2(t.amt) })),
      // For checking tax forms against what the banks saw.
      mortgagePaid: loanPaid(c, yt, y, "MORTGAGE", "mortgage"),
      studentPaid: loanPaid(c, yt, y, "STUDENT_LOAN", "student"),
      interestIn: r2(-sum(c.txs.filter((t) => inY(t.d) && t.amt < 0 && t.c2 === "INCOME_INTEREST_EARNED" && c.role(t.a) !== "partner" && c.role(t.a) !== "ignore").map((t) => t.amt))),
      dividendsIn: r2(-sum(c.txs.filter((t) => inY(t.d) && t.amt < 0 && t.c2 === "INCOME_DIVIDENDS" && c.role(t.a) !== "partner" && c.role(t.a) !== "ignore").map((t) => t.amt))),
      charity: r2(sum(yt.filter((t) => isSpend(t) && (t.c2 || "").startsWith("GOVERNMENT_AND_NON_PROFIT_DONATIONS")).map((t) => t.amt))),
      medical: r2(sum(yt.filter((t) => isSpend(t) && t.c1 === "MEDICAL").map((t) => t.amt))),
      candidates: candidates.sort((a, b) => b.d.localeCompare(a.d)),
      due: [`${y}-04-15`, `${y}-06-15`, `${y}-09-15`, `${y + 1}-01-15`],
    };
  }
  return { years };
}

// ---------- investments ----------

function investmentMix(c) {
  const accounts = [];
  for (const a of c.raw.accounts) {
    if (["ignore", "partner"].includes(c.role(a.id))) continue;
    const t = c.typeOf(a);
    if (t !== "brokerage" && t !== "retirement" && !a.mix) continue;
    const value = r2(c.bankBalance(a));
    const raw = a.mix && sum(Object.values(a.mix)) > 0 ? a.mix : { unknown: value };
    const scale = value / (sum(Object.values(raw)) || 1);
    const mix = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, r2(v * scale)]));
    accounts.push({ id: a.id, name: c.label(a), institution: a.institution, type: t === "retirement" ? "retirement" : a.subtype === "crypto exchange" ? "crypto" : "taxable", value, mix, top: a.top || [], fees12: a.fees12 ?? null });
  }
  for (const m of c.manualAccounts || [])
    if (m.kind === "investment" || m.kind === "retirement")
      accounts.push({ id: m.id, name: m.name, institution: m.institution || "Manual", type: m.kind === "retirement" ? "retirement" : "taxable", value: r2(m.estBalance), mix: { unknown: r2(m.estBalance) }, top: [], fees12: null });
  // Money moved from your bank accounts into investments over the last year (payroll 401k deductions aren't visible).
  const names = new Set(accounts.map((a) => (a.institution || "").toLowerCase()).filter((n) => n && n !== "manual"));
  const since = shift(c.today, -365);
  const contrib = c.txs.filter(
    (t) =>
      t.d > since &&
      t.amt > 0 &&
      c.isBank(t.a) &&
      ["personal", "joint"].includes(c.role(t.a)) &&
      ((t.c1 || "").startsWith("TRANSFER") || /transfer|xfer|deposit|contribution/i.test(t.n || "")) &&
      ([...names].some((n) => `${t.n} ${t.m || ""}`.toLowerCase().includes(n.split(" ")[0])) || /vanguard|fidelity|schwab|merrill|robinhood|coinbase|e\*?trade|betterment|wealthfront|brokerage|\bira\b|401k/i.test(`${t.n} ${t.m || ""}`)),
  );
  return { accounts, total: r2(sum(accounts.map((a) => a.value))), monthlyIn: r2(sum(contrib.map((t) => t.amt)) / 12) };
}

// ---------- goals ----------

function goalsBase(c) {
  const k0 = c.today.slice(0, 7);
  const months = [1, 2, 3, 4, 5, 6].map((k) => addMonthsDay(`${k0}-01`, -k).slice(0, 7));
  const have = months.filter((k) => c.spend.some((t) => t.d.slice(0, 7) === k));
  const monthlySpend = have.length ? r2(sum(c.spend.filter((t) => have.includes(t.d.slice(0, 7))).map((t) => t.amt)) / have.length) : 0;
  return { monthlySpend, months: have.length };
}
