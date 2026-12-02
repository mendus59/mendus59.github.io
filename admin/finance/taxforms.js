// Tax form reader: a PDF is opened in this browser with pdf.js (vendored, nothing is uploaded), its text is matched
// to known IRS forms, and only the year, form type, issuer name and dollar boxes are kept. Names, SSNs/TINs,
// addresses, phone numbers and account numbers are never extracted, so they can't be saved.
//
// Saved as private/fin_taxforms → { forms: [{ id, type, year, issuer, boxes: { key: number }, addedAt }] }.

const r2 = (n) => Math.round(n * 100) / 100;

// Each form: how to recognize it, the issuer label, and its dollar boxes (label patterns, IRS box numbers first).
export const FORMS = {
  1098: {
    name: "1098 · Mortgage interest",
    detect: [/\b1098\b(?!-)/i, /mortgage interest/i],
    not: /1098-e|student loan interest/i,
    issuer: /recipient.s\s*\/\s*lender.s name|lender.s name/i,
    boxes: {
      interest: { label: "Mortgage interest (box 1)", re: [/^1\s*mortgage interest received/i, /mortgage interest received/i, /total interest (applied|paid)/i] },
      principal: { label: "Outstanding principal, Jan 1 (box 2)", re: [/^2\s*outstanding mortgage principal/i, /outstanding mortgage principal/i] },
      refund: { label: "Refund of overpaid interest (box 4)", re: [/^4\s*refund of overpaid/i] },
      mip: { label: "Mortgage insurance premiums (box 5)", re: [/^5\s*mortgage insurance premiums/i, /mtg ins\b|mortgage insurance/i] },
      points: { label: "Points paid (box 6)", re: [/^6\s*points paid/i] },
      propertyTax: { label: "Property taxes paid from escrow", re: [/property tax(es)?\b/i, /real estate tax(es)?/i, /county tax/i], sameLine: true },
      insurance: { label: "Homeowner's insurance paid from escrow", re: [/hazard insurance/i, /homeowner.?s? insurance/i, /home insurance/i], sameLine: true },
    },
  },
  "1098-E": {
    name: "1098-E · Student loan interest",
    detect: [/1098-e\b/i, /student loan interest/i],
    issuer: /recipient.s\s*\/\s*lender.s name|lender.s name/i,
    boxes: {
      interest: { label: "Student loan interest (box 1)", re: [/^1\s*student loan interest received/i, /student loan interest received/i] },
    },
  },
  "W-2": {
    name: "W-2 · Wages",
    detect: [/wage and tax statement/i],
    issuer: /employer.s name/i,
    boxes: {
      wages: { label: "Wages (box 1)", re: [/^1\s*wages,? tips/i, /wages,? tips,? other comp/i] },
      fedWithheld: { label: "Federal tax withheld (box 2)", re: [/^2\s*federal income tax withheld/i, /federal income tax withheld/i] },
      ssWages: { label: "Social Security wages (box 3)", re: [/^3\s*social security wages/i] },
      ssWithheld: { label: "Social Security tax withheld (box 4)", re: [/^4\s*social security tax withheld/i] },
      medWages: { label: "Medicare wages (box 5)", re: [/^5\s*medicare wages/i] },
      medWithheld: { label: "Medicare tax withheld (box 6)", re: [/^6\s*medicare tax withheld/i] },
      retirement401k: { label: "401(k) deferrals (box 12, code D)", code: "D" },
      hsa: { label: "HSA contributions (box 12, code W)", code: "W" },
    },
  },
  "1099-NEC": {
    name: "1099-NEC · Contract pay",
    detect: [/1099-nec/i, /nonemployee compensation/i],
    issuer: /payer.s name/i,
    boxes: {
      nec: { label: "Nonemployee compensation (box 1)", re: [/^1a?\s*nonemployee compensation/i, /nonemployee compensation/i] },
      fedWithheld: { label: "Federal tax withheld (box 4)", re: [/^4\s*federal income tax withheld/i] },
    },
  },
  "1099-INT": {
    name: "1099-INT · Interest",
    detect: [/1099-int\b/i, /interest income/i],
    issuer: /payer.s name/i,
    boxes: {
      interest: { label: "Interest income (box 1)", re: [/^1\s*interest income/i, /interest income/i] },
      treasury: { label: "U.S. savings bond / Treasury interest (box 3)", re: [/^3\s*interest on u\.?s\.? savings/i, /interest on u\.?s\.? savings bonds/i] },
      fedWithheld: { label: "Federal tax withheld (box 4)", re: [/^4\s*federal income tax withheld/i] },
    },
  },
  "1099-DIV": {
    name: "1099-DIV · Dividends",
    detect: [/1099-div\b/i, /dividends/i],
    issuer: /payer.s name/i,
    boxes: {
      ordinary: { label: "Total ordinary dividends (box 1a)", re: [/^1a\s*-?\s*total ordinary dividends/i, /total ordinary dividends/i] },
      qualified: { label: "Qualified dividends (box 1b)", re: [/^1b\s*-?\s*qualified dividends/i, /qualified dividends/i] },
      capGain: { label: "Capital gain distributions (box 2a)", re: [/^2a\s*-?\s*total capital gain/i, /total capital gain distr/i] },
      fedWithheld: { label: "Federal tax withheld (box 4)", re: [/^4\s*-?\s*federal income tax withheld/i] },
      sec199a: { label: "Section 199A dividends (box 5)", re: [/^5\s*-?\s*section 199a dividends/i, /section 199a dividends/i] },
    },
  },
  // A filed return: the lines that carry into next year's estimate. Labels are matched by wording, since the line
  // numbers move between years.
  1040: {
    name: "1040 · Tax return",
    detect: [/\b1040\b/i, /individual income tax return/i],
    only: true, // a return PDF mentions other forms (Schedule B names 1099-INT); keep just the return's own pages
    wrap: true,
    issuer: null,
    boxes: {
      wages: { label: "Wages (line 1z)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?add lines 1a through 1h/i, /^(\d{1,2}[a-z]? )?([a-z] )?(wages, salaries, tips|total amount from form\(s\) w-2)/i] },
      interest: { label: "Taxable interest (line 2b)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?taxable interest/i] },
      qualifiedDiv: { label: "Qualified dividends (line 3a)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?qualified dividends/i] },
      ordinaryDiv: { label: "Ordinary dividends (line 3b)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?ordinary dividends/i] },
      capGain: { label: "Capital gain or loss (line 7)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?capital gain or \(loss\)/i] },
      sched1: { label: "Other income, Schedule 1 (line 8)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?additional income from schedule 1/i, /^(\d{1,2}[a-z]? )?([a-z] )?other income from schedule 1/i] },
      totalIncome: { label: "Total income (line 9)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?add lines 1z, 2b/i] },
      adjustments: { label: "Adjustments to income (line 10)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?adjustments to income/i] },
      agi: { label: "Adjusted gross income (line 11)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?subtract line 10 from line 9/i] },
      deduction: { label: "Standard or itemized deduction (line 12)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?standard deduction or itemized deductions/i, /^(\d{1,2}[a-z]? )?([a-z] )?(standard|itemized) deduction/i] },
      qbi: { label: "Qualified business income deduction (line 13)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?qualified business income deduction/i] },
      taxable: { label: "Taxable income (line 15)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?subtract line 14 from line 11/i] },
      otherTaxes: { label: "Other taxes incl. self-employment (line 23)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?(other|additional) taxes, including self-employment/i] },
      totalTax: { label: "Total tax (line 24)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?add lines 22 and 23/i] },
      withheld: { label: "Federal tax withheld (line 25d)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?add lines 25a through 25c/i] },
      estPaid: { label: "Estimated payments (line 26)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?(20\d\d )?estimated tax payments and amount applied/i] },
      totalPaid: { label: "Total payments (line 33)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?add lines 25d, 26/i] },
      refund: { label: "Overpaid (line 34)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?if line 33 is more than line 24/i] },
      owed: { label: "Amount you owe (line 37)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?subtract line 33 from line 24/i] },
    },
  },
  "Sch C": {
    name: "Schedule C · Business profit",
    detect: [/schedule c\b/i, /profit or loss from business/i],
    wrap: true,
    issuer: null,
    boxes: {
      receipts: { label: "Gross receipts (line 1)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?gross receipts or sales/i] },
      grossIncome: { label: "Gross income (line 7)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?gross income\b/i] },
      expenses: { label: "Expenses before home office (line 28)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?total expenses\b/i] },
      homeOffice: { label: "Home office (line 30)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?expenses for business use of your home/i] },
      profit: { label: "Net profit or loss (line 31)", re: [/^(\d{1,2}[a-z]? )?([a-z] )?net profit or \(loss\)/i] },
    },
  },
};

// ---------- reading the PDF (browser) ----------

let pdfjs;
export async function readPdf(file) {
  if (!pdfjs) {
    pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  }
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false, disableFontFace: true }).promise;
  try {
    return await pdfItems(doc);
  } finally {
    doc.destroy();
  }
}

// Text pieces with positions, plus values typed into fillable form fields. Exported for tests (Node's pdf.js).
export async function pdfItems(doc, maxPages = 60) {
  const items = [];
  for (let i = 1; i <= Math.min(doc.numPages, maxPages); i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    for (const it of tc.items) if (it.str && it.str.trim()) items.push({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0, page: i });
    for (const a of await page.getAnnotations())
      if (a.subtype === "Widget" && typeof a.fieldValue === "string" && a.fieldValue.trim()) items.push({ s: a.fieldValue, x: a.rect[0] + 2, y: Math.max(a.rect[1], a.rect[3] - 12), w: a.rect[2] - a.rect[0], page: i, field: true });
  }
  return items;
}

// ---------- parsing ----------

const MONEY = /^\(?-?\$?\s*-?\d{1,3}(,?\d{3})*(\.\d{2})\)?$/;
const money = (s) => {
  const neg = /^\(|-/.test(s.trim());
  const v = parseFloat(s.replace(/[^0-9.]/g, ""));
  return Number.isFinite(v) ? (neg ? -v : v) : null;
};
const isAmount = (i) => {
  const t = i.s.trim().replace(/^\$\s*/, "");
  return MONEY.test(t) && /\.\d{2}\)?$/.test(t);
};

function linesOf(items) {
  const lines = [];
  for (const it of [...items].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x)) {
    const l = lines.find((x) => x.page === it.page && Math.abs(x.y - it.y) < 2.5);
    if (l) l.items.push(it);
    else lines.push({ page: it.page, y: it.y, items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = l.items.map((i) => i.s).join(" ").replace(/\s+/g, " ");
  }
  return lines;
}

// Printed text pieces that sit next to each other on a line, joined: a box number ("4") and its label
// ("Federal income tax withheld") are often separate pieces. Typed field values stay on their own.
function segmentsOf(lines) {
  const segs = [];
  for (const l of lines) {
    let cur = null;
    for (const it of l.items) {
      if (it.field) {
        cur = null;
        continue;
      }
      if (cur && it.x - cur.end < 14 && !/^\d{1,2}[a-h]?$/.test(it.s.trim())) {
        cur.s += " " + it.s;
        cur.end = it.x + it.w;
      } else segs.push((cur = { s: it.s, x: it.x, y: it.y, page: it.page, end: it.x + it.w }));
    }
  }
  // "1a- Total ordinary dividends" / "1a. ..." → "1a Total ordinary dividends"
  for (const g of segs) g.s = g.s.replace(/\s+/g, " ").trim().replace(/^(\d{1,2})\s([a-z])\s/i, "$1$2 ").replace(/^(\d{1,2}[a-h]?)\s*[-–.:]\s*/i, "$1 ");
  return segs;
}

// A box's value: the dollar amount just below its label (IRS layout), else one on the same line to the right
// (statement layout, "Total ordinary dividends ..... 123.45").
// Returns print whole dollars ("152,340." or "152,340"); only trusted there, and only with a comma or a trailing dot,
// so line numbers like "24" aren't taken for amounts.
const isWhole = (i) => /^\(?-?\$?\s*\d{1,3}(,\d{3})+\.?\)?$|^\(?-?\$?\s*\d{1,3}\.\)?$/.test(i.s.trim());
function boxValue(items, lines, segs, spec) {
  const amounts = items.filter((i) => isAmount(i) || (spec.wrap && isWhole(i)));
  for (const re of spec.re || []) {
    for (const l of lines.filter((l) => re.test(l.text) || l.items.some((i) => re.test(i.s)))) {
      const lab = segs.find((g) => g.page === l.page && Math.abs(g.y - l.y) < 2.5 && re.test(g.s));
      if (!lab) continue;
      const amt = l.items.find((i) => i.x > lab.end - 1 && amounts.includes(i));
      // Statement layouts put the amount far right ("Total ordinary dividends ....... 123.45"); take it unless
      // another label sits in between (then it belongs to that one).
      const between = amt && segs.some((g) => g !== lab && g.page === l.page && Math.abs(g.y - l.y) < 2.5 && g.x >= lab.end - 1 && g.x < amt.x && /[a-z]{3}/i.test(g.s));
      if (amt && !between && (spec.sameLine || amt.x - lab.end < 450)) return money(amt.s);
    }
    // A long label that wraps (returns, Schedule C): the amount sits at the right end of its last line.
    if (spec.wrap)
      for (const lab of segs.filter((g) => re.test(g.s))) {
        for (const l of lines.filter((l) => l.page === lab.page && l.y < lab.y - 2 && lab.y - l.y < 26).sort((a, b) => b.y - a.y)) {
          const first = segs.find((g) => g.page === l.page && Math.abs(g.y - l.y) < 2.5 && g.x < lab.x + 20);
          if (first && first.x < lab.x - 2) break; // the next numbered line has started
          const amt = l.items.filter((i) => amounts.includes(i) && i.x > lab.x + 250).at(-1);
          if (amt) return money(amt.s);
        }
      }
    for (const lab of segs.filter((g) => re.test(g.s))) {
      const below = amounts
        .filter((a) => a.page === lab.page && a.y < lab.y - 1 && lab.y - a.y < 34 && a.x > lab.x - 15 && a.x < lab.x + 200)
        .sort((a, b) => b.y - a.y || a.x - b.x);
      if (below.length) return money(below[0].s);
    }
  }
  return null;
}

// Box 12 on a W-2: a code letter in a "12a"–"12d" slot, with its amount to the right.
function box12(items, segs, code) {
  for (const slot of segs.filter((g) => /^12[a-d]\b/.test(g.s))) {
    const near = items.filter((i) => i.page === slot.page && slot.y - i.y >= -4 && slot.y - i.y < 24 && i.x > slot.x - 12 && i.x < slot.x + 140);
    // The printed "C o d e" letters run down the slot's left edge; the code itself sits just right of them.
    const c = near.find((i) => i.s.trim() === code && i.x > slot.x + 2 && i.x < slot.x + 50);
    if (!c) continue;
    const amt = near.filter((i) => isAmount(i) && i.x > c.x && Math.abs(i.y - c.y) < 8).sort((a, b) => a.x - b.x)[0];
    if (amt) return money(amt.s);
  }
  return null;
}

// The issuer's name: the first line under its label that isn't another label, a number or an address piece.
function issuerOf(lines, segs, re) {
  for (const lab of segs.filter((g) => re.test(g.s))) {
    const name = clean(underLabel(lines, lab)[0] || "");
    if (name) return name;
  }
  return "";
}
function underLabel(lines, lab) {
  return lines
    .filter((l) => l.page === lab.page && l.y < lab.y - 2 && lab.y - l.y < 60)
    .map((l) => l.items.filter((i) => i.x >= lab.x - 12 && i.x < lab.x + 200).map((i) => i.s).join(" ").trim())
    .filter(
      (t) =>
        /[a-z]{2}/i.test(t) &&
        !/^\d+[a-z]?\s|^\$|name|address|street|city|telephone|phone|zip|postal|province|country|recipient|payer|employer|borrower|lender|identification|\btin\b|\d{3}/i.test(t),
    );
}
// Keep only something that reads like a company name: no digit runs, no SSN/TIN shapes, short.
const clean = (s) =>
  s
    .replace(/\*{2,}|\b\d[\d-]{3,}\b/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 50);

// The tax year: a phrase that states it ("For calendar year 2025", "For the year Jan. 1–Dec. 31, 2025", "Tax year
// 2025"), else a year standing alone next to that phrase or the form's title, else the most common recent year once
// revision dates ("Rev. December 2026") and catalog lines are left out. Never later than this year.
function yearOf(lines, items, segs, today) {
  const max = +today.slice(0, 4);
  const ok = (y) => y >= 2000 && y <= max;
  const text = lines.map((l) => l.text).join("\n");
  for (const re of [/for (?:the )?(?:calendar |tax )?year\s+jan(?:uary|\.)?\s*1\s*[–—-]\s*dec(?:ember|\.)?\s*31,?\s*(20\d{2})/i, /(?:calendar year|tax year|for year|taxable year)[\s:]{0,4}(20\d{2})\b/i, /\b(20\d{2})\s+(?:form\s+)?(?:1098|1099|w-2|1040)\b/i, /\b(?:1098|1099-[a-z]+|w-2|1040)\s+(20\d{2})\b/i]) {
    const m = text.match(re);
    if (m && ok(+m[1])) return +m[1];
  }
  // A lone "2025" (printed or typed) near "For calendar year" or the form number.
  const anchors = segs.filter((g) => /calendar year|tax year|^form$|^form \S+$|^(1098|1099-\w+|w-2|1040)$/i.test(g.s));
  const lone = items.filter((i) => /^(20\d{2})$/.test(i.s.trim()) && ok(+i.s.trim()));
  for (const a of anchors) {
    const near = lone.filter((i) => i.page === a.page && Math.abs(i.y - a.y) < 40 && Math.abs(i.x - a.x) < 160).sort((p, q) => Math.abs(p.y - a.y) - Math.abs(q.y - a.y));
    if (near.length) return +near[0].s.trim();
  }
  const clean = text.replace(/\(?rev\.?[^)\n]*\)?/gi, " ").replace(/cat\.? no\.?[^\n]*/gi, " ").replace(/omb no\.?[^\n]*/gi, " ");
  const counts = {};
  for (const y of clean.match(/\b20\d{2}\b/g) || []) if (+y <= max && +y >= max - 8) counts[y] = (counts[y] || 0) + 1;
  // Ties go to the earlier year: forms mention the year after (when they're due) more than the year before.
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  return best ? +best[0] : max - 1;
}

// Every known form found in the document (a brokerage's combined 1099 can hold INT and DIV).
export function parseForms(items, today = new Date().toISOString().slice(0, 10)) {
  const lines = linesOf(items);
  const segs = segmentsOf(lines);
  const text = lines.map((l) => l.text).join("\n");
  const year = yearOf(lines, items, segs, today);
  const out = [];
  for (const [type, f] of Object.entries(FORMS)) {
    if (!f.detect.every((re) => re.test(text)) || (f.not && f.not.test(text))) continue;
    const boxes = {};
    for (const [k, spec] of Object.entries(f.boxes)) {
      const v = spec.code ? box12(items, segs, spec.code) : boxValue(items, lines, segs, f.wrap ? { ...spec, wrap: true, sameLine: true } : spec);
      if (v != null && Math.abs(v) < 1e8) boxes[k] = r2(v);
    }
    const found = Object.keys(boxes).length;
    if (!found) continue;
    out.push({ type, year, issuer: f.issuer ? issuerOf(lines, segs, f.issuer) : "", boxes });
  }
  const main = out.filter((f) => FORMS[f.type].only);
  return main.length ? out.filter((f) => FORMS[f.type].only || FORMS[f.type].wrap) : out;
}
