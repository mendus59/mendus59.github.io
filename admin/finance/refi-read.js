// Reads a mortgage statement (PDF text, or OCR of a scan or photo) into the Refinance tab's loan fields: principal
// balance, interest rate, principal and interest, escrow, mortgage insurance, maturity date, original amount and loan
// type. Only numbers, dates and the loan type are kept: never names, addresses or the loan number.
// Pure functions, so they can be tested in Node.

import { linesOf, parseDate } from "./comp-read.js";

const AMT = /\$?\s?\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\$?\s?\d+\.\d{2}/;
const num = (s) => {
  const v = parseFloat(String(s).replace(/[^0-9.]/g, ""));
  return Number.isFinite(v) ? v : null;
};
const amountIn = (t) => {
  const m = t.match(new RegExp(AMT.source, "g"));
  return m ? num(m[0]) : null;
};
const DATE = /([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/;

// Field rules: the first line that matches (and holds a value) wins. "after" means the value is after the label.
const RULES = [
  { k: "balance", re: /(unpaid|outstanding|current|remaining)?\s*principal balance|principal bal\b|loan balance/i, not: /original|escrow|interest|deferred/i, kind: "amt" },
  { k: "rate", re: /interest rate|note rate|current rate/i, not: /change|adjust(ment)? date|next/i, kind: "pct" },
  { k: "pi", re: /principal\s*(and|&)\s*interest|p\s*&\s*i\b/i, not: /paid|year to date|ytd|since/i, kind: "amt" },
  { k: "escrow", re: /escrow( payment| amount)?|taxes\s*(and|&)\s*insurance/i, not: /balance|refund|shortage|surplus|disbursement|paid|ytd|year to date/i, kind: "amt" },
  { k: "mi", re: /mortgage insurance|\bpmi\b|\bmip\b|\bfha insurance/i, not: /ytd|year to date|paid/i, kind: "amt" },
  { k: "payment", re: /(regular|total|current)?\s*monthly payment|payment amount|amount due|total payment/i, not: /past|late|overdue|unpaid|after|if received/i, kind: "amt" },
  { k: "maturity", re: /maturity date|loan matures|final payment date|payoff date/i, kind: "date" },
  { k: "origAmount", re: /original (loan|principal|mortgage) (amount|balance)|original amount|original loan/i, kind: "amt" },
  { k: "origDate", re: /(origination|closing|note|loan) date|date of (loan|note)/i, not: /statement|due|payment|maturity/i, kind: "date" },
];

export function parseMortgageStatement(items) {
  const lines = linesOf(items).map((l) => l.text);
  const text = lines.join("\n");
  const fields = {};
  const found = [];
  for (const rule of RULES) {
    for (let i = 0; i < lines.length && fields[rule.k] === undefined; i++) {
      const t = lines[i];
      const m = t.match(rule.re);
      if (!m || (rule.not && rule.not.test(t))) continue;
      // The value is after the label on the same line, or on the next line (statements often stack them).
      const rest = t.slice(m.index + m[0].length);
      const cands = [rest, lines[i + 1] || ""];
      for (const c of cands) {
        let v = null;
        if (rule.kind === "amt") v = amountIn(c);
        else if (rule.kind === "pct") {
          const p = c.match(/(\d{1,2}\.\d{1,5})\s*%?/);
          v = p ? +p[1] : null;
          if (v !== null && (v <= 0 || v > 20)) v = null;
        } else {
          const d = c.match(DATE);
          v = d ? parseDate(d[1]) : null;
        }
        if (v !== null && v !== undefined && (rule.kind !== "amt" || v > 0)) {
          fields[rule.k] = v;
          found.push(rule.k);
          break;
        }
      }
    }
  }
  if (fields.maturity) fields.maturity = fields.maturity.slice(0, 7);
  if (/\bfha\b/i.test(text)) fields.type = "fha";
  else if (/\bva (loan|guaranteed)|department of veterans/i.test(text)) fields.type = "va";
  else if (/\busda\b|rural development/i.test(text)) fields.type = "usda";
  else if (/conventional/i.test(text)) fields.type = "conventional";
  if (fields.type) found.push("type");
  if (/adjustable|\barm\b/i.test(text)) fields.arm = true;
  const st = text.match(/statement date[:\s]*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (st) fields.asOf = parseDate(st[1]);
  // A total payment without a P&I line: take out escrow and mortgage insurance.
  if (!fields.pi && fields.payment && (fields.escrow || fields.mi)) fields.pi = Math.round((fields.payment - (fields.escrow || 0) - (fields.mi || 0)) * 100) / 100;
  return { fields, found };
}
