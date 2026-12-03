// Pure parsing shared by the Gmail page (in the browser) and the daily receipt scan (scripts/gmail/sync.mjs in Node).
// A receipt keeps only: Gmail message id, date, merchant name and domain, order total, up to 12 item names with prices,
// an Amazon order id when there is one, the payment service it went through (PayPal, Apple, Google Play…) with the
// real merchant behind it, a short subject line, and whether it reads like a subscription. Bodies, addresses and card
// digits are never kept.

export function parseFrom(from) {
  const s = String(from || "");
  const m = s.match(/<([^>]+)>/);
  const email = (m ? m[1] : s).trim().toLowerCase();
  let name = m ? s.slice(0, m.index).trim().replace(/^"|"$/g, "") : "";
  if (!name) name = email.split("@")[0];
  return { email, name, domain: email.split("@")[1] || "" };
}

// Added to every Trash search on the Gmail page so receipts are never trashed (they're kept for reconciling statements).
export const KEEP_RECEIPTS =
  '-label:^smartlabel_receipt -subject:(receipt OR "order confirmation" OR "your order" OR "order #" OR invoice OR "payment received" OR "thanks for your purchase" OR "thank you for your purchase" OR "purchase confirmation" OR "you paid" OR "payment confirmation" OR statement)';

// What gets filed into the Receipts label: Gmail's own Purchases smart label, plus receipt-like subjects outside the
// Promotions tab (so "your order of 20% off" ads stay out).
export const FILE_QUERY =
  '(label:^smartlabel_receipt OR (subject:(receipt OR "order confirmation" OR "your order" OR "order #" OR invoice OR "payment received" OR "thanks for your purchase" OR "thank you for your purchase" OR "purchase confirmation" OR "you paid" OR "payment confirmation") -category:promotions)) -in:sent -in:chats -in:drafts -in:spam';

export const RECEIPT_QUERY =
  '(label:^smartlabel_receipt OR subject:(receipt OR "order confirmation" OR "your order" OR "order #" OR invoice OR "payment received" OR "thanks for your purchase" OR "thank you for your purchase" OR "purchase confirmation" OR "you paid" OR "payment confirmation")) -in:sent -in:chats -in:drafts -in:spam';

const r2 = (n) => Math.round(n * 100) / 100;

// ---------- body text ----------

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", reg: "®", trade: "™", copy: "©", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", times: "×" };
const decodeEntities = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m,
  );

export function htmlToText(html) {
  return decodeEntities(
    String(html)
      .replace(/<(script|style|head|title)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6]|table|section|article|header|footer)>/gi, "\n")
      .replace(/<\/t[dh]>/gi, "\t")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[  ​‌‍﻿]+/g, " ")
    .split("\n")
    .map((l) => l.replace(/\s*\t\s*/g, "\t").replace(/^\t+|\t+$/g, "").trim())
    .filter(Boolean)
    .join("\n");
}

const b64 = (data) => {
  const bin = atob(String(data || "").replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

// Plain text of a Gmail "full" message: the text/plain part, or the HTML part turned into text when it's richer.
export function bodyText(payload) {
  const parts = { plain: "", html: "" };
  const walk = (p) => {
    if (!p) return;
    if (p.body?.data && p.mimeType === "text/plain" && !parts.plain) parts.plain = b64(p.body.data);
    if (p.body?.data && p.mimeType === "text/html" && !parts.html) parts.html = b64(p.body.data);
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  const html = parts.html ? htmlToText(parts.html) : "";
  return html.length > parts.plain.length * 0.8 ? html : parts.plain;
}

// ---------- parsing ----------

// Bump when what's saved for a receipt changes: the daily job reads its saved receipts again (payment services first).
export const PARSER_VERSION = 4;
// Bump when finding totals changes, so the daily job re-reads emails it once found no receipt in.
export const TOTALS_VERSION = 2;

// "$12.34", "US $12.34", "USD 12.34" or "12.34 USD".
const MONEY = /(?:(?:US\s?)?\$|\bUSD)\s?(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2}|\d{1,3}(?:,\d{3})+|\d+)(?![\d.,]*\d)|(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})\s?USD\b/g;
const amounts = (line) => [...line.matchAll(MONEY)].map((m) => parseFloat((m[1] || m[2]).replace(/,/g, "")));
// Lines whose amount is the order total, best first.
const TOTALS = [
  /\b(grand total|order total|total charged|amount charged|amount paid|total paid|payment total|you paid|charged to|total amount|purchase total|transaction amount|total due|amount due|order amount|total cost|total price|payment amount|amount billed|total billed|paid today)\b/i,
  /^\s*total\b|\btotal\s*(\(.*\))?\s*[:\t$]/i,
  /\b(total|amount)\b/i,
];
const NOT_TOTAL = /sub-?\s?total|before tax|savings|you saved|discount|items? total|merchandise total|total (items|before)|points|rewards|balance|refund|credit/i;
const NOT_ITEM =
  /sub-?\s?total|\btotal\b|\btax(es)?\b|shipping|delivery fee|handling|discount|promo|coupon|savings|you saved|\btip\b|gratuity|service fee|fees?\b|balance|refund|credit|payment|paid|charged|gift card|rewards|points|amount|deposit|change due|estimated/i;

function findTotal(lines) {
  for (const re of TOTALS) {
    let hit = null;
    lines.forEach((l, i) => {
      if (!re.test(l) || NOT_TOTAL.test(l)) return;
      const here = amounts(l);
      const v = here.length ? here.at(-1) : [lines[i + 1], lines[i + 2]].map((x) => amounts(x || "")[0]).find((x) => x > 0);
      if (v > 0) hit = v; // the last labelled total wins (after any partial ones)
    });
    if (hit) return hit;
  }
  const all = lines.flatMap(amounts).filter((v) => v > 0);
  return all.length && new Set(all).size === 1 ? all[0] : 0;
}

function findItems(lines, total) {
  const items = [];
  const seen = new Set();
  lines.forEach((l, i) => {
    if (items.length >= 12 || NOT_ITEM.test(l)) return;
    const vs = amounts(l);
    if (!vs.length) return;
    let title = l.replace(MONEY, " ").replace(/\bqty:?\s*\d+|\bquantity:?\s*\d+|\b\d+\s*[x×]\s*|\beach\b|\bprice:?|\bUSD\b/gi, " ").replace(/\s[–-]\s|[\t|:·•]+/g, " ").replace(/\s+/g, " ").trim();
    // Price alone on its line: the title is the line above (past notes like "Renews Dec 5" or "Report a Problem").
    if (!/[a-z]{3}/i.test(title))
      for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
        if (amounts(lines[j]).length || NOT_ITEM.test(lines[j])) break;
        if (/^(renews|renewal|expires|billed|next|starting|report a problem|write a review|ends|valid|qty|quantity|sold by)\b/i.test(lines[j])) continue;
        title = lines[j].trim();
        break;
      }
    if (!/[a-z]{3}/i.test(title) || title.length > 120 || /^(order|receipt|invoice|date|card|visa|mastercard|amex|discover)\b/i.test(title)) return;
    const v = vs.at(-1);
    if (!(v > 0) || (total && v > total + 0.01)) return;
    const t = title.slice(0, 90);
    const k = `${t.toLowerCase()}|${v}`;
    if (seen.has(k)) return;
    seen.add(k);
    items.push({ t, v: r2(v) });
  });
  return items;
}

const AMAZON_ORDER = /\b(\d{3}-\d{7}-\d{7})\b/;
const cleanMerchant = (name, domain) =>
  String(name || "")
    .replace(/\b(no-?reply|noreply|do-?not-?reply|receipts?|orders?|order confirmation|notifications?|billing|payments?|support|team|customer service|store|shop)\b/gi, "")
    .replace(/[|<>"]+/g, " ")
    .replace(/\s+/g, " ")
    .trim() || domain.split(".").slice(-2, -1)[0] || domain;

// Payment services that send their own receipt for someone else's sale. The receipt names the real merchant.
export const SERVICES = [
  [/(^|\.)paypal\.com$/, "PayPal"],
  [/(^|\.)venmo\.com$/, "Venmo"],
  [/(^|\.)apple\.com$/, "Apple"],
  [/(^|\.)google\.com$/, "Google"],
  [/(^|\.)(squareup|square)\.com$/, "Square"],
  [/(^|\.)(cash\.app|square\.cash)$/, "Cash App"],
  [/(^|\.)stripe\.com$/, "Stripe"],
  [/(^|\.)patreon\.com$/, "Patreon"],
  [/(^|\.)toasttab\.com$/, "Toast"],
  [/(^|\.)shopify\.com$/, "Shopify"],
  [/(^|\.)(afterpay|klarna|affirm)\.com$/, "Pay later"],
];
export const serviceOf = (domain) => SERVICES.find(([re]) => re.test(String(domain || "").toLowerCase()))?.[1] || "";

const SUFFIX = /[,\s]+(llc|l\.l\.c\.|inc\.?|incorporated|ltd\.?|limited|corp\.?|corporation|co\.|gmbh|s\.a\.|plc|pty|bv|b\.v\.)\.?$/i;
function cleanPayee(s) {
  let v = String(s || "")
    .split(/\s(?:for|on|has|have|was|with|using|from|at|is)\s|[\n\t$|(]|[.!:;](?:\s|$)|\s-\s/i)[0]
    .replace(/[“”"']/g, "")
    .replace(/\s+/g, " ")
    .trim();
  for (let i = 0; i < 2; i++) v = v.replace(SUFFIX, "").replace(/[,.\s]+$/, "").trim();
  if (v.length < 2 || v.length > 50 || !/[a-z]{2}/i.test(v)) return "";
  if (/^(you|your|the|a|an|us|our|this|it|paypal|venmo|apple|google|square|stripe|merchant|seller|store|account|card|bank|order|payment|receipt)$/i.test(v)) return "";
  if (/@|https?:|www\.|\d{5,}/i.test(v) || /^(your|my)\b/i.test(v)) return "";
  return v;
}

// The merchant a payment service paid: a "Merchant" / "Paid to" / "Seller" label, then sentences like
// "Receipt for your payment to Crunchyroll, LLC", "You sent a payment of $7.99 USD to …", "You paid Jane Doe $5.00".
const PAYEE_LABEL = /^(merchant|paid to|payee|seller|sold by|seller info|merchant name|business|vendor|recipient|sent to|creator)\s*:?\s*(.*)$/i;
const PAYEE_SENTENCE = [
  /\b(?:payment|paid|sent|purchase|subscription|order|donation|automatic payment|money)\b(?:\s+of\s+\S+(?:\s?USD)?)?\s+to\s+(.{2,70})/i,
  /\byou paid\s+(?!\$|USD)(.{2,60}?)\s+(?:US\s?)?\$\s?\d/i,
  /\b(?:receipt|invoice|order|purchase|subscription)\s+(?:from|with)\s+(.{2,60})/i,
];
function findPayee(lines) {
  for (let i = 0; i < Math.min(lines.length, 200); i++) {
    const m = lines[i].match(PAYEE_LABEL);
    if (!m) continue;
    const v = cleanPayee(m[2].replace(/^\s*[-:]\s*/, "") || lines[i + 1] || "");
    if (v) return v;
  }
  for (const re of PAYEE_SENTENCE)
    for (const l of lines.slice(0, 120)) {
      const m = l.match(re);
      const v = m && cleanPayee(m[1]);
      if (v) return v;
    }
  return "";
}

// Signs the charge repeats: a subscription, membership, automatic payment or renewal, and how often it's billed.
const SUB_WORDS =
  /\b(subscription|subscribed|recurring|automatic payment|auto-?pay|autopay|auto-?renew|billing agreement|pre-?approved payment|membership|renews?|renewal|next (billing|payment|charge|bill)|billing (period|cycle)|billed (monthly|annually|yearly|every)|per month|a month|\/\s?mo\b|\/\s?month|monthly plan|annual plan|premium plan|free trial)\b/i;
const FREQ = [
  ["annual", /\b(annual(ly)?|yearly|per year|a year|\/\s?yr\b|\/\s?year|12[- ]months?)\b/i],
  ["monthly", /\b(monthly|per month|a month|every month|\/\s?mo\b|\/\s?month|1[- ]month)\b/i],
  ["weekly", /\b(weekly|per week|every week|\/\s?wk\b)\b/i],
];

// The subject, without email addresses or long numbers (order and account numbers).
const cleanSubject = (s) =>
  String(s || "")
    .replace(/\S+@\S+/g, "")
    .replace(/#?\b[\dA-Z-]*\d{5,}[\dA-Z-]*\b/g, "")
    .replace(/^(fwd?|re):\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);

// ---------- dates in email text ----------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b|\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b|\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/gi;
const iso = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : "");
export function datesIn(line) {
  const out = [];
  for (const x of String(line).matchAll(DATE_RE)) {
    if (x[1]) out.push(iso(+x[3], MONTHS.indexOf(x[1].slice(0, 3).toLowerCase()) + 1, +x[2]));
    else if (x[4]) out.push(iso(x[6].length === 2 ? 2000 + +x[6] : +x[6], +x[4], +x[5]));
    else if (x[7]) out.push(iso(+x[7], +x[8], +x[9]));
    else if (x[10]) out.push(iso(+x[12], MONTHS.indexOf(x[11].slice(0, 3).toLowerCase()) + 1, +x[10]));
  }
  return out.filter(Boolean);
}
// The date next to words like "renews on", "next billing date", "trial ends": the first one after the email was sent.
const NEXT_WORDS = /\b(renew|renews|renewal|next (billing|payment|charge|bill)|will be (charged|billed)|auto-?renew|billing date|trial (ends|ending|expires)|expires|expiration|due (on|date)|starting|effective)\b/i;
function nextDate(lines, sent) {
  for (let i = 0; i < Math.min(lines.length, 300); i++) {
    if (!NEXT_WORDS.test(lines[i])) continue;
    const d = [lines[i], lines[i + 1] || ""].flatMap(datesIn).find((x) => x > sent);
    if (d) return d;
  }
  return "";
}

// ---------- renewal, trial-ending and price-change notices ----------

export const NOTICE_QUERY =
  'subject:("will renew" OR "renews on" OR "renewal" OR "auto-renew" OR "automatic renewal" OR "upcoming renewal" OR "trial ends" OR "trial ending" OR "trial is ending" OR "trial will end" OR "free trial" OR "price change" OR "price increase" OR "new price" OR "pricing update" OR "upcoming charge" OR "upcoming payment" OR "subscription") -category:promotions -in:sent -in:chats -in:drafts -in:spam';

// What a notice is about: a renewal coming up, a trial ending into a paid plan, or a price change.
export function parseNotice(msg, headers) {
  const from = parseFrom(headers.from);
  const subject = headers.subject || "";
  const text = bodyText(msg.payload);
  const lines = `${subject}\n${text}`.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 600);
  const head = lines.join("\n");
  const kind = /price (change|increase|update)|new price|pricing (change|update)|price is changing|going up/i.test(head)
    ? "price"
    : /trial (ends|ending|is ending|will end|expires)|end of (your|the) (free )?trial|free trial/i.test(head)
      ? "trial"
      : /renew|renewal|will be (charged|billed)|upcoming (charge|payment)|next (billing|payment)/i.test(head)
        ? "renewal"
        : "";
  if (!kind) return null;
  const d = new Date(+msg.internalDate || Date.now()).toISOString().slice(0, 10);
  // The new or upcoming amount: on a line about the price, charge or renewal, else the first amount in the email.
  const amtLine = lines.find((l) => amounts(l).length && /(new price|will be|renew|charged|billed|price|per (month|year)|\/\s?(mo|yr|month|year)|total|amount)/i.test(l) && !NOT_TOTAL.test(l));
  const vs = amtLine ? amounts(amtLine) : lines.flatMap(amounts);
  const amt = vs.length ? r2(kind === "price" ? Math.max(...vs) : vs.at(-1)) : 0;
  const fq = FREQ.find(([, re]) => re.test(head))?.[0];
  const via = serviceOf(from.domain);
  let m = cleanMerchant(from.name, from.domain).slice(0, 60);
  if (via) m = (findPayee(lines) || m).slice(0, 60);
  return {
    g: msg.id,
    d,
    m,
    dom: from.domain,
    kind,
    ...(amt > 0 && amt < 20000 ? { amt } : {}),
    ...(fq ? { fq } : {}),
    ...(nextDate(lines, d) ? { on: nextDate(lines, d) } : {}),
    ...(via ? { via } : {}),
    s: cleanSubject(subject),
  };
}

// One receipt from a Gmail message, or null when no total could be found.
export function parseReceipt(msg, headers) {
  const from = parseFrom(headers.from);
  const subject = headers.subject || "";
  const text = bodyText(msg.payload);
  const lines = `${subject}\n${text}`.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 4000);
  const total = r2(findTotal(lines));
  if (!(total > 0) || total > 50000) return null;
  const d = new Date(+msg.internalDate || Date.now()).toISOString().slice(0, 10);
  const amz = /amazon\./i.test(from.domain) ? (subject.match(AMAZON_ORDER) || text.match(AMAZON_ORDER) || [])[1] : undefined;
  const items = findItems(lines, total);
  let m = cleanMerchant(from.name, from.domain).slice(0, 60);
  // Sent by a payment service: name the merchant it paid. App stores list the app as the item.
  const via = serviceOf(from.domain) || (/\bvia (paypal|square|stripe|shopify|toast)\b/i.exec(from.name)?.[1] ?? "");
  let payee = "";
  if (via) {
    payee = findPayee(lines);
    if (!payee && /\bvia\b/i.test(from.name)) payee = cleanPayee(from.name.replace(/\s*\bvia\b.*$/i, ""));
    if (payee) m = payee.slice(0, 60);
  }
  const head = lines.slice(0, 250).join("\n");
  const sub = SUB_WORDS.test(head);
  const fq = sub ? FREQ.find(([, re]) => re.test(head))?.[0] : undefined;
  const s = cleanSubject(subject);
  const nb = sub ? nextDate(lines, d) : "";
  return {
    g: msg.id,
    d,
    m,
    dom: from.domain,
    total,
    items,
    ...(amz ? { amz } : {}),
    ...(via ? { via: via.replace(/^./, (c) => c.toUpperCase()) } : {}),
    ...(s ? { s } : {}),
    ...(sub ? { sub: 1 } : {}),
    ...(fq ? { fq } : {}),
    ...(nb ? { nb } : {}),
    pv: PARSER_VERSION,
  };
}

