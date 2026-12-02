// Pure parsing shared by the Gmail page (in the browser) and the daily receipt scan (scripts/gmail/sync.mjs in Node).
// A receipt keeps only: Gmail message id, date, merchant name and domain, order total, up to 12 item names with prices,
// and an Amazon order id when there is one. Bodies, addresses and card digits are never kept.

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

// Bump when parsing changes, so the daily job re-reads emails it once found no receipt in.
export const PARSER_VERSION = 2;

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
    // Price alone on its line: the title is the line above.
    if (!/[a-z]{3}/i.test(title) && i > 0 && !amounts(lines[i - 1]).length && !NOT_ITEM.test(lines[i - 1])) title = lines[i - 1].trim();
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
  return {
    g: msg.id,
    d,
    m: cleanMerchant(from.name, from.domain).slice(0, 60),
    dom: from.domain,
    total,
    items: findItems(lines, total),
    ...(amz ? { amz } : {}),
  };
}

