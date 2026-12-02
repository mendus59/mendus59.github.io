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
export async function pdfItems(doc, maxPages = 8) {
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
  for (const g of segs) g.s = g.s.replace(/\s+/g, " ").trim().replace(/^(\d{1,2}[a-h]?)\s*[-–.:]\s*/i, "$1 ");
  return segs;
}

// A box's value: the dollar amount just below its label (IRS layout), else one on the same line to the right
// (statement layout, "Total ordinary dividends ..... 123.45").
function boxValue(items, lines, segs, spec) {
  const amounts = items.filter(isAmount);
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

function yearOf(text, today) {
  const max = +today.slice(0, 4);
  const m = text.match(/(?:calendar year|tax year|for year)\D{0,20}(20\d{2})/i);
  if (m && +m[1] <= max) return +m[1];
  const counts = {};
  for (const y of text.match(/\b20\d{2}\b/g) || []) if (+y <= max && +y >= max - 6) counts[y] = (counts[y] || 0) + 1;
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best ? +best[0] : max - 1;
}

// Every known form found in the document (a brokerage's combined 1099 can hold INT and DIV).
export function parseForms(items, today = new Date().toISOString().slice(0, 10)) {
  const lines = linesOf(items);
  const segs = segmentsOf(lines);
  const text = lines.map((l) => l.text).join("\n");
  const year = yearOf(text, today);
  const out = [];
  for (const [type, f] of Object.entries(FORMS)) {
    if (!f.detect.every((re) => re.test(text)) || (f.not && f.not.test(text))) continue;
    const boxes = {};
    for (const [k, spec] of Object.entries(f.boxes)) {
      const v = spec.code ? box12(items, segs, spec.code) : boxValue(items, lines, segs, spec);
      if (v != null && Math.abs(v) < 1e8) boxes[k] = r2(v);
    }
    const found = Object.keys(boxes).length;
    if (!found) continue;
    out.push({ type, year, issuer: issuerOf(lines, segs, f.issuer), boxes });
  }
  return out;
}
