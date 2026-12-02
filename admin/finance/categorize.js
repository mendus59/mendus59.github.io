// Category fixes applied to synced transactions before anything is counted:
//   1. your per-charge choices (private/fin_tx_overrides → { tx: { "<id>": "<CATEGORY_CODE>" } }),
//   2. Amazon charges matched to your Amazon order history (private/fin_amazon, plus Amazon order emails) and split by
//      item rules (config amazonRules: [{ cat, match }], amazonDefault),
//   2b. other charges matched to purchase receipts from Gmail (private/fin_receipts, from the Gmail receipt scan):
//      the receipt's merchant and items feed the item rules and text rules,
//   3. your text rules (config catRules: [{ cat, match }]) for everything else.
// Categories are stored as codes like Plaid's (HOUSEHOLD, FOOD_AND_DRINK); EXCLUDED means "not spending".

export const EXCLUDED = "EXCLUDED";
export const PLAID_CATEGORIES = [
  "BANK_FEES", "ENTERTAINMENT", "FOOD_AND_DRINK", "GENERAL_MERCHANDISE", "GENERAL_SERVICES", "GOVERNMENT_AND_NON_PROFIT",
  "HOME_IMPROVEMENT", "INCOME", "LOAN_PAYMENTS", "MEDICAL", "PERSONAL_CARE", "RENT_AND_UTILITIES", "TRANSFER_IN",
  "TRANSFER_OUT", "TRANSPORTATION", "TRAVEL",
];
export const catCode = (label) =>
  String(label || "")
    .trim()
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
const terms = (s) =>
  String(s || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
const textOf = (t) => `${t.n || ""} ${t.m || ""}`.toLowerCase();
const ruleFor = (rules, text) => (rules || []).find((r) => r.cat && terms(r.match).some((x) => text.includes(x)));
export const isAmazon = (t) => /amazon|amzn/i.test(`${t.n || ""} ${t.m || ""}`);
const days = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 864e5);
const r2 = (n) => Math.round(n * 100) / 100;

// Rules as text, one per line: "Category: word, word".
export const rulesToText = (rules) => (rules || []).map((r) => `${r.cat}: ${r.match}`).join("\n");
export const textToRules = (text) =>
  String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf(":");
      return i > 0 ? { cat: l.slice(0, i).trim(), match: l.slice(i + 1).trim() } : null;
    })
    .filter((r) => r && r.cat && r.match);

// Amazon charges one card payment per shipment. Candidates: each shipment's items, then each whole order.
function amazonGroups(orders) {
  const groups = [];
  for (const o of orders || []) {
    const byShip = new Map();
    for (const it of o.items || []) {
      const k = it.ship || o.date;
      if (!byShip.has(k)) byShip.set(k, []);
      byShip.get(k).push(it);
    }
    for (const [d, items] of byShip) groups.push({ order: o.id, d, items, total: r2(items.reduce((s, x) => s + x.v, 0)) });
    if (byShip.size > 1) groups.push({ order: o.id, d: o.date, items: o.items, total: r2(o.items.reduce((s, x) => s + x.v, 0)) });
  }
  return groups;
}

// Pairs Amazon charges with orders: first one charge per shipment or order (-3 to +14 days), then an order paid in
// two to four charges that add up to its total (up to 30 days), then a late single charge (up to 60 days, e.g. preorders).
function matchAmazon(charges, groups) {
  const near = (g, t, lo, hi) => {
    const n = days(g.d.slice(0, 10), t.d);
    return n >= lo && n <= hi;
  };
  const same = (a, b) => Math.abs(a - b) < 0.015;
  const usedG = new Set(),
    usedOrder = new Set(),
    match = new Map(); // tx id -> group
  const take = (t, g) => {
    match.set(t.id, g);
    usedG.add(g);
    usedOrder.add(g.order);
  };
  const free = () => charges.filter((t) => !match.has(t.id));
  for (const t of charges) {
    const g = groups
      .filter((x) => !usedG.has(x) && same(x.total, t.amt) && near(x, t, -3, 14))
      .sort((a, b) => Math.abs(days(a.d.slice(0, 10), t.d)) - Math.abs(days(b.d.slice(0, 10), t.d)))[0];
    if (g) take(t, g);
  }
  // Split payments: the order's whole-order group, if none of its shipments matched already.
  const whole = new Map();
  for (const g of groups) if (!whole.has(g.order) || g.items.length > whole.get(g.order).items.length) whole.set(g.order, g);
  for (const g of [...whole.values()].sort((a, b) => a.d.localeCompare(b.d))) {
    if (usedOrder.has(g.order)) continue;
    const pool = free().filter((t) => near(g, t, -3, 30) && t.amt < g.total).slice(0, 14);
    let best = null;
    const walk = (i, picked, sum) => {
      if (best) return;
      if (picked.length >= 2 && same(sum, g.total)) return void (best = [...picked]);
      if (picked.length === 4 || sum > g.total + 0.015) return;
      for (let j = i; j < pool.length; j++) walk(j + 1, [...picked, pool[j]], sum + pool[j].amt);
    };
    walk(0, [], 0);
    if (best) for (const t of best) take(t, g);
  }
  for (const t of free()) {
    const g = groups.filter((x) => !usedOrder.has(x.order) && same(x.total, t.amt) && near(x, t, -3, 60)).sort((a, b) => a.d.localeCompare(b.d))[0];
    if (g) take(t, g);
  }
  return match;
}

// Amazon order emails found by the Gmail receipt scan stand in for orders missing from the uploaded history.
// Their item prices exclude tax, so they're scaled to add up to the order total.
function withEmailOrders(amazon, receipts) {
  const orders = [...(amazon?.orders || [])];
  const have = new Set(orders.map((o) => o.id));
  for (const r of receipts || []) {
    if (!r.amz || have.has(r.amz)) continue;
    have.add(r.amz);
    const sum = r.items.reduce((s, x) => s + x.v, 0);
    const items = sum > 0 ? r.items.map((x) => ({ t: x.t, v: r2((x.v * r.total) / sum) })) : [{ t: "Amazon order", v: r.total }];
    orders.push({ id: r.amz, date: r.d, items, email: true });
  }
  return orders;
}

const STOP = new Set(["the", "and", "inc", "llc", "com", "www", "mail", "email", "order", "orders", "receipt", "receipts", "team", "store", "shop", "online", "official", "your", "from", "for", "via", "pay", "payment", "payments", "service", "services", "co"]);
const words = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));
const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
// A charge descriptor names the receipt's merchant (by name or email domain).
function sameMerchant(r, t) {
  const text = textOf(t),
    flat = squash(text);
  const names = [...words(r.m), ...words(String(r.dom || "").split(".").slice(-2, -1)[0])];
  return names.some((w) => text.includes(w)) || (squash(r.m).length >= 4 && flat.includes(squash(r.m)));
}
// Card processors that hide the real merchant; a matched receipt names it.
export const isProcessor = (t) => /paypal|^sq \*|\bsq \*|square|stripe|venmo|google \*|apple\.com\/bill|\btst\*|toast|shopify|patreon/i.test(textOf(t));

// Pairs other charges with email receipts: same amount, charged 3 days before to 10 days after the email, and either
// the charge names the merchant or it's the only receipt with that amount in that window.
function matchReceipts(charges, receipts) {
  const pool = (receipts || []).filter((r) => !r.amz && r.total > 0);
  const used = new Set(),
    match = new Map();
  for (const t of charges) {
    const near = pool.filter((r) => !used.has(r) && Math.abs(r.total - t.amt) < 0.015 && days(r.d, t.d) >= -3 && days(r.d, t.d) <= 10);
    if (!near.length) continue;
    const named = near.filter((r) => sameMerchant(r, t));
    const pick = (named.length ? named : near.length === 1 ? near : []).sort((a, b) => Math.abs(days(a.d, t.d)) - Math.abs(days(b.d, t.d)))[0];
    if (pick) {
      used.add(pick);
      match.set(t.id, pick);
    }
  }
  return match;
}

// Splits a charge across its items' categories in proportion to each one's share of the total.
// itemCat(title) gives an item's category code, or "" for none (then `fallback` applies).
function splitByItems(t, items, total, itemCat, fallback, extra) {
  const parts = new Map();
  for (const it of items) {
    const c = itemCat(it) || fallback;
    if (!parts.has(c)) parts.set(c, { v: 0, titles: [] });
    parts.get(c).v += it.v;
    parts.get(c).titles.push(it.t);
  }
  const entries = [...parts];
  let left = t.amt;
  return entries.map(([c, p], i) => {
    const amt = i === entries.length - 1 ? r2(left) : r2((t.amt * p.v) / (total || 1));
    left -= amt;
    return { ...t, id: entries.length > 1 ? `${t.id}#${i}` : t.id, src: t.id, amt, items: p.titles, ...extra(c) };
  });
}

export function categorize(list, cfg, amazon, overrides, receipts) {
  const fixes = overrides?.tx || {};
  const groups = amazonGroups(withEmailOrders(amazon, receipts?.receipts));
  const stats = { amazonCharges: 0, matched: 0, unmatched: [], receipts: 0, receiptMatched: 0 };
  const out = [];
  const sorted = [...list].sort((a, b) => a.d.localeCompare(b.d));
  const charges = groups.length ? sorted.filter((t) => !fixes[t.id] && isAmazon(t) && t.amt > 0) : [];
  const match = matchAmazon(charges, groups);
  const rmatch = matchReceipts(sorted.filter((t) => !fixes[t.id] && !isAmazon(t) && t.amt > 0), receipts?.receipts);
  stats.receipts = (receipts?.receipts || []).filter((r) => !r.amz).length;
  stats.receiptMatched = rmatch.size;
  const itemRule = (it) => {
    if (it.c) return catCode(it.c);
    const r = ruleFor(cfg.amazonRules, it.t.toLowerCase());
    return r ? catCode(r.cat) : "";
  };
  for (const t0 of sorted) {
    const t = { ...t0 };
    if (fixes[t.id]) {
      out.push({ ...t, c1: fixes[t.id], c2: undefined, via: "you" });
      continue;
    }
    // A charge matched to an email receipt: the receipt names the merchant (behind PayPal, Square and the like)
    // and its items; item rules split it, otherwise your text rules see the merchant and items too.
    const r = rmatch.get(t.id);
    if (r) {
      const named = isProcessor(t) ? { ...t, m: r.m } : t;
      const items = r.items.length ? r.items : [{ t: r.m, v: r.total }];
      const rule = ruleFor(cfg.catRules, `${textOf(named)} ${r.m} ${items.map((x) => x.t).join(" ")}`.toLowerCase());
      const fallback = rule ? catCode(rule.cat) : "";
      const itemTotal = items.reduce((s, x) => s + x.v, 0);
      out.push(
        ...splitByItems(named, items, itemTotal, itemRule, fallback, (c) => ({ c1: c || t.c1, c2: c ? undefined : t.c2, via: "receipt", rcpt: r.m, rg: r.g })),
      );
      continue;
    }
    // An Amazon charge matched to its order is categorized by its items; anything else by your text rules.
    const amz = isAmazon(t) && t.amt > 0 && groups.length;
    const g = match.get(t.id);
    if (amz) stats.amazonCharges++;
    if (!g) {
      const rule = ruleFor(cfg.catRules, textOf(t));
      if (amz && !rule && stats.unmatched.length < 50) stats.unmatched.push({ d: t.d, amt: t.amt, n: t.m || t.n });
      out.push(rule ? { ...t, c1: catCode(rule.cat), c2: undefined, via: "rule" } : t);
      continue;
    }
    stats.matched++;
    // Group the items by category, then split the charge in proportion to each group's share of the order
    // (for an order paid in several charges, each charge is split the same way).
    const dflt = cfg.amazonDefault ? catCode(cfg.amazonDefault) : "";
    out.push(...splitByItems(t, g.items, g.total, itemRule, dflt, (c) => ({ c1: c || t.c1, c2: c ? `${c}_AMAZON` : t.c2, order: g.order, via: "amazon" })));
  }
  // A per-charge choice can also target one part of a split charge.
  for (const t of out) if (t.src && t.id !== t.src && fixes[t.id]) Object.assign(t, { c1: fixes[t.id], c2: undefined, via: "you" });
  return { txs: out, amazon: stats };
}

// ---- Amazon order history file (Retail.OrderHistory.*.csv from "Request your data") ----

export function parseCsv(text) {
  const rows = [];
  let row = [],
    cell = "",
    q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

const num = (s) => {
  const v = parseFloat(String(s || "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(v) ? v : 0;
};
const isoDate = (s) => {
  const v = String(s || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  const d = new Date(v);
  return isNaN(d) ? "" : d.toISOString().slice(0, 10);
};

// Only the order id, dates, item titles and amounts are kept; addresses and payment details are dropped.
export function parseAmazonOrders(text) {
  const rows = parseCsv(text.replace(/^﻿/, ""));
  if (rows.length < 2) throw new Error("The file has no rows.");
  const head = rows[0].map((h) => h.trim().toLowerCase());
  // Retail orders (Retail.OrderHistory.*.csv) and digital orders such as Prime Video channels (Digital Items.csv) differ in names.
  const flat = head.map((h) => h.replace(/[^a-z]/g, ""));
  const col = (...names) => flat.findIndex((h) => names.includes(h));
  const cId = col("orderid"),
    cDate = col("orderdate", "date"),
    cShip = col("shipdate", "shipmentdate"),
    cTitle = col("productname", "title", "itemname", "description"),
    cTotal = col("totalowed", "itemtotal", "totalcharged", "transactionamount", "ourprice", "price", "amount"),
    cStatus = col("orderstatus"),
    // A list you categorized yourself (Date, Description, Amount, Category, Order ID): its Category wins over the rules.
    cCat = col("category"),
    cType = col("type");
  if (cId < 0 || cDate < 0 || cTitle < 0 || cTotal < 0)
    throw new Error("This doesn't look like Amazon order history. Use Retail.OrderHistory.1.csv (Your Orders) or Digital Items.csv (Digital-Ordering).");
  const orders = new Map();
  for (const r of rows.slice(1)) {
    if (cStatus >= 0 && /cancel/i.test(r[cStatus] || "")) continue;
    if (cType >= 0 && /refund|return/i.test(r[cType] || "")) continue;
    const id = (r[cId] || "").trim(),
      date = isoDate(r[cDate]);
    const v = num(r[cTotal]);
    if (!id || !date || v <= 0) continue;
    if (!orders.has(id)) orders.set(id, { id, date, items: [] });
    const ship = cShip >= 0 ? isoDate(r[cShip]) : "";
    const cat = cCat >= 0 ? (r[cCat] || "").trim() : "";
    const title = (r[cTitle] || "").trim().replace(/^amazon( digital)?:\s*/i, "");
    orders.get(id).items.push({ t: title.slice(0, 90), v: r2(v), ...(ship && ship !== date ? { ship } : {}), ...(cat ? { c: cat.slice(0, 40) } : {}) });
  }
  return [...orders.values()].sort((a, b) => a.date.localeCompare(b.date));
}
