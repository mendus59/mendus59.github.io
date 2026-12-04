// Reads an annual compensation statement (PDF text, or OCR of a scan or photo) into the fields of a comp review.
// It looks for the usual statement lines (fiscal-year-end salary, merit, promotion, new base salary, bonus, LTI award,
// special award, targets and vesting terms) by their wording, so it works on any employer's statement that labels
// them in plain words. Only dollar amounts, percents, dates, job title and level are kept: never the name or
// employee ID. Pure functions, so they can be tested in Node.

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const AMOUNT = /\(?-?\$?\s?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\)?|\(?-?\$?\s?\d+\.\d{2}\)?/g;
const num = (s) => {
  const v = parseFloat(String(s).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(v)) return null;
  return /^\(|-/.test(String(s).trim()) ? -v : v;
};
const iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

// "December 31, 2023", "Dec 31 2023", "12/31/2023" or "2023-12-31" → "2023-12-31".
export function parseDate(s) {
  if (!s) return null;
  let m = String(s).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return iso(m[1], +m[2], +m[3]);
  m = String(s).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return iso(m[3], +m[1], +m[2]);
  m = String(s).match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const i = MONTHS.findIndex((x) => x.startsWith(m[1].toLowerCase().slice(0, 3)));
    if (i >= 0) return iso(m[3], i + 1, +m[2]);
  }
  return null;
}

// Text pieces with positions ({ s, x, y, page }) → lines of text, top to bottom.
export function linesOf(items) {
  const lines = [];
  for (const it of [...items].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x)) {
    const l = lines.find((x) => x.page === it.page && Math.abs(x.y - it.y) < 3);
    if (l) l.items.push(it);
    else lines.push({ page: it.page, y: it.y, items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = l.items.map((i) => i.s).join(" ").replace(/\s+/g, " ").trim();
  }
  return lines;
}

// Each rule: a key, the wording of its line, wording that rules the line out. The first rule that matches a line
// (and has an amount on it) takes the line, so the more specific rules come first.
const RULES = [
  { k: "totalDirect", re: /total (planned )?(direct|annual|target) comp/i },
  { k: "totalCash", re: /total (planned )?cash/i },
  { k: "ltiTotal", re: /total (recommended )?(lti|long[- ]term incentive|equity)/i },
  { k: "special", re: /special (award|grant|recognition|lti|equity)|(lti|equity|stock) special|retention (award|grant)|spot (award|grant)/i },
  { k: "lti", re: /\blti\b|long[- ]term incentive|equity (award|grant)|rsu (award|grant)|stock (award|grant)/i, not: /target is|delivered in|will be made|program/i },
  { k: "bonus", re: /bonus|annual incentive|\baip\b|short[- ]term incentive/i, not: /target is|will be effective|eligible/i },
  { k: "salaryAfter", re: /new (annual )?(base )?(salary|pay)|(salary|base pay) after/i },
  { k: "totalInc", re: /total (annual )?increase/i },
  { k: "salaryBefore", re: /(fiscal year end|fye|current|prior|previous|old|present) (annual )?(base )?(salary|pay)/i },
  { k: "merit", re: /\bmerit\b/i },
  { k: "promo", re: /promotion/i },
  { k: "adjust", re: /market (adjustment|increase)|equity adjustment|\badjustment\b|cost of living|\bcola\b/i },
];

// Returns { fields, found } where found lists which fields came from the file.
export function parseStatement(items) {
  const lines = linesOf(items);
  const text = lines.map((l) => l.text).join("\n");
  const f = {};
  const pct = {};
  for (const l of lines) {
    const amounts = l.text.match(AMOUNT);
    if (!amounts) continue;
    const rule = RULES.find((r) => r.re.test(l.text) && !r.not?.test(l.text) && f[r.k] === undefined);
    if (!rule) continue;
    f[rule.k] = num(amounts[0]);
    const p = l.text.match(/(-?\d+(?:\.\d+)?)\s?%/);
    if (p) pct[rule.k] = +p[1];
  }
  // Raise amounts given only as a percent ("Merit 4.0%") are worked out from the old salary below.
  for (const k of ["merit", "promo", "adjust"])
    if (f[k] === undefined) {
      const l = lines.find((x) => RULES.find((r) => r.k === k).re.test(x.text) && /\d\s?%/.test(x.text) && !x.text.match(AMOUNT));
      if (l) pct[k] = +l.text.match(/(-?\d+(?:\.\d+)?)\s?%/)[1];
    }

  const m = (re) => text.match(re);
  let x;
  if ((x = m(/bonus target (?:is |of )?(\d+(?:\.\d+)?)\s?%/i))) f.bonusTargetPct = +x[1];
  if ((x = m(/(?:lti|long[- ]term incentive|equity) target (?:is |of )?(\d+(?:\.\d+)?)\s?%/i))) f.ltiTargetPct = +x[1];
  if ((x = m(/(fiscal year end|fye)[^\n]*?as of ([A-Za-z]+\.? \d{1,2},? \d{4})/i))) {
    f.fyEnd = parseDate(x[2]);
    f.fy = +f.fyEnd.slice(0, 4);
  }
  if (!f.fy && (x = m(/\bFY ?'?(\d{2}|\d{4})\b/))) f.fy = x[1].length === 2 ? 2000 + +x[1] : +x[1];
  if ((x = m(/salary increases? (?:will be |are |is )?effective (?:on |as of )?([A-Za-z]+\.? \d{1,2},? \d{4}|\d{1,2}\/\d{1,2}\/\d{4})/i))) f.effective = parseDate(x[1]);
  if ((x = m(/bonus (?:awards? )?(?:will be |is |are )?(?:effective|paid|payable) (?:on |by )?([A-Za-z]+\.? \d{1,2},? \d{4}|\d{1,2}\/\d{1,2}\/\d{4})/i))) f.bonusDate = parseDate(x[1]);
  if ((x = m(/(?:run|print|statement) date:?\s*(\d{1,2}\/\d{1,2}\/\d{4}|[A-Za-z]+\.? \d{1,2},? \d{4})/i))) f.date = parseDate(x[1]);
  if ((x = m(/(?:lti|equity|stock) awards? (?:will be |are |is )?(?:made|granted|awarded) in ([A-Za-z]+)/i))) {
    const i = MONTHS.indexOf(x[1].toLowerCase());
    if (i >= 0) f.grantMonth = i + 1;
  }
  if ((x = m(/(?:management|job|career|pay) (?:level|grade|band):?\s*([A-Z0-9][\w-]{0,5})/i))) f.level = x[1];
  // Vesting: "vesting semi-annually over 3 years", "vests annually over 4 years", "vest ratably over 3 years".
  if ((x = m(/vest\w*\s+(semi-?annually|annually|quarterly|monthly|ratably|evenly)?[^.\n]{0,30}?over (\d+|three|four|five|two) years/i))) {
    const words = { two: 2, three: 3, four: 4, five: 5 };
    f.vestYears = words[x[2].toLowerCase()] || +x[2];
    f.vestPer = { "semi-annually": 2, semiannually: 2, quarterly: 4, monthly: 12 }[(x[1] || "").toLowerCase()] || 1;
  }
  if (/restricted stock units|\brsus?\b/i.test(text)) f.ltiKind = "RSU";
  else if (/stock options/i.test(text)) f.ltiKind = "Options";
  // Job title: the line under the employee's name, if it reads like a title.
  const ei = lines.findIndex((l) => /^employee( name)?:/i.test(l.text));
  if (ei >= 0) {
    const t = lines[ei + 1]?.text || "";
    if (t && !/\d|:/.test(t) && t.length < 60) f.title = t;
  }

  // Fill the gaps from what was found.
  const before = f.salaryBefore;
  for (const k of ["merit", "promo", "adjust"]) if (f[k] === undefined && pct[k] !== undefined && before) f[k] = Math.round(before * pct[k]) / 100;
  if (f.salaryAfter === undefined && before !== undefined) {
    const inc = f.totalInc ?? (f.merit || 0) + (f.promo || 0) + (f.adjust || 0);
    if (inc) f.salaryAfter = Math.round((before + inc) * 100) / 100;
  }
  if (f.merit === undefined && f.promo === undefined && f.adjust === undefined && f.totalInc !== undefined) f.merit = f.totalInc;
  if (f.special === undefined && f.ltiTotal !== undefined && f.lti !== undefined && f.ltiTotal - f.lti > 0.5) f.special = Math.round((f.ltiTotal - f.lti) * 100) / 100;
  if (f.lti === undefined && f.ltiTotal !== undefined) f.lti = f.ltiTotal - (f.special || 0);
  if (!f.fy && f.date) f.fy = +f.date.slice(0, 4);
  // A statement dated after its fiscal year (Nov 2023 for FY23) is the review for that fiscal year.
  const found = Object.keys(f).filter((k) => f[k] !== undefined && f[k] !== null);
  delete f.totalInc;
  return { fields: f, found };
}
