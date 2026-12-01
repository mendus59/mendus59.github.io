// Category fixes applied to synced transactions before anything is counted:
//   1. your per-charge choices (private/fin_tx_overrides → { tx: { "<id>": "<CATEGORY_CODE>" } }),
//   2. Amazon charges matched to your Amazon order history (private/fin_amazon) and split by item rules
//      (config amazonRules: [{ cat, match }], amazonDefault),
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

export function categorize(list, cfg, amazon, overrides) {
  const fixes = overrides?.tx || {};
  const groups = amazonGroups(amazon?.orders);
  const stats = { amazonCharges: 0, matched: 0, unmatched: [] };
  const out = [];
  const sorted = [...list].sort((a, b) => a.d.localeCompare(b.d));
  const charges = groups.length ? sorted.filter((t) => !fixes[t.id] && isAmazon(t) && t.amt > 0) : [];
  const match = matchAmazon(charges, groups);
  for (const t0 of sorted) {
    const t = { ...t0 };
    if (fixes[t.id]) {
      out.push({ ...t, c1: fixes[t.id], c2: undefined, via: "you" });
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
    const parts = new Map();
    for (const it of g.items) {
      const r = it.c ? { cat: it.c } : ruleFor(cfg.amazonRules, it.t.toLowerCase());
      const c = r ? catCode(r.cat) : cfg.amazonDefault ? catCode(cfg.amazonDefault) : "";
      if (!parts.has(c)) parts.set(c, { v: 0, titles: [] });
      parts.get(c).v += it.v;
      parts.get(c).titles.push(it.t);
    }
    const entries = [...parts];
    let left = t.amt;
    entries.forEach(([c, p], i) => {
      const amt = i === entries.length - 1 ? r2(left) : r2((t.amt * p.v) / (g.total || 1));
      left -= amt;
      out.push({
        ...t,
        id: entries.length > 1 ? `${t.id}#${i}` : t.id,
        src: t.id,
        amt,
        c1: c || t.c1,
        c2: c ? `${c}_AMAZON` : t.c2,
        items: p.titles,
        order: g.order,
        via: "amazon",
      });
    });
  }
  // A per-charge choice can also target one part of a split Amazon charge.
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
