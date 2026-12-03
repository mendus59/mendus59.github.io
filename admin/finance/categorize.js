// Category fixes applied to synced transactions before anything is counted:
//   1. your per-charge choices (private/fin_tx_overrides → { tx: { "<id>": "<CATEGORY_CODE>" } }),
//   2. Amazon charges matched to your Amazon order history (private/fin_amazon, plus Amazon order emails) and split by
//      item rules (config amazonRules: [{ cat, match }], amazonDefault),
//   2b. other charges matched to purchase receipts from Gmail (private/fin_receipts, from the Gmail receipt scan):
//      the receipt's merchant, subject and items feed the item rules and text rules; with no rule, a receipt that reads
//      like a subscription goes to your Subscriptions category (if you use one), and otherwise the receipt's words pick a
//      category (RECEIPT_HINTS) for charges whose Plaid category can't be trusted: ones paid through PayPal, Apple,
//      Square and the like (Plaid sees the payment service, not the merchant), or ones Plaid calls a transfer.
//      Charges through a payment service with no email of their own, but the same amount as one with a subscription
//      receipt, are named after it too (marked inferred),
//   3. your text rules (config catRules: [{ cat, match }]) for everything else.
// Categories are stored as codes like Plaid's (HOUSEHOLD, FOOD_AND_DRINK); EXCLUDED means "not spending".

export const EXCLUDED = "EXCLUDED";
// Opens a receipt's email in Gmail (the account signed in first in that browser).
export const receiptUrl = (g) => `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(g)}`;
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
    const g = o.g ? { g: o.g } : {};
    for (const [d, items] of byShip) groups.push({ order: o.id, d, items, total: r2(items.reduce((s, x) => s + x.v, 0)), ...g });
    if (byShip.size > 1) groups.push({ order: o.id, d: o.date, items: o.items, total: r2(o.items.reduce((s, x) => s + x.v, 0)), ...g });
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
    orders.push({ id: r.amz, date: r.d, items, email: true, g: r.g });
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
const PROCESSORS = [
  ["PayPal", /paypal|\bpp\*/i],
  ["Venmo", /venmo/i],
  ["Square", /^sq \*|\bsq \*|square/i],
  ["Cash App", /cash app|square cash/i],
  ["Stripe", /stripe/i],
  ["Google", /google \*|google play|googleplay/i],
  ["Apple", /apple\.com\/bill|apple\.com bill|itunes/i],
  ["Toast", /\btst\*|toast/i],
  ["Shopify", /shopify/i],
  ["Patreon", /patreon/i],
];
export const processorOf = (t) => PROCESSORS.find(([, re]) => re.test(textOf(t)))?.[0] || "";
export const isProcessor = (t) => !!processorOf(t);
const sameService = (a, b) => !!a && !!b && squash(a) === squash(b);

// Words in a receipt (merchant, subject, items) that point to a category, for charges Plaid can't see behind.
export const RECEIPT_HINTS = [
  ["ENTERTAINMENT", "ENTERTAINMENT_TV_AND_MOVIES", /crunchyroll|funimation|netflix|hulu|disney\+|disney plus|hbo max|\bhbo\b|paramount\+|paramount plus|peacock|youtube tv|sling tv|fubo|britbox|starz|showtime|apple tv|prime video|mubi|criterion channel|dropout|nebula|curiositystream|fandango|amc theatres|regal cinemas|cinemark|movie ticket/i],
  ["ENTERTAINMENT", "ENTERTAINMENT_MUSIC_AND_AUDIO", /spotify|apple music|youtube music|youtube premium|pandora|tidal|siriusxm|sirius xm|audible|bandcamp|soundcloud|deezer|qobuz/i],
  ["ENTERTAINMENT", "ENTERTAINMENT_VIDEO_GAMES", /steampowered|steam purchase|steam games|playstation|xbox|nintendo|epic games|humble bundle|gog\.com|blizzard|battle\.net|riot games|twitch|itch\.io|game pass|ea play|ubisoft|roblox|minecraft/i],
  ["ENTERTAINMENT", "ENTERTAINMENT_SPORTING_EVENTS_AMUSEMENT_PARKS_AND_MUSEUMS", /ticketmaster|stubhub|seatgeek|eventbrite|axs\.com|live nation|museum|admission/i],
  ["ENTERTAINMENT", "ENTERTAINMENT_OTHER_ENTERTAINMENT", /patreon|ko-fi|onlyfans|substack|kickstarter|backerkit/i],
  ["FOOD_AND_DRINK", "FOOD_AND_DRINK_GROCERIES", /instacart|grocery|groceries|safeway|kroger|whole foods|trader joe|fred meyer|qfc|albertsons|costco|winco|aldi|hellofresh|blue apron|factor_|thrive market/i],
  ["FOOD_AND_DRINK", "FOOD_AND_DRINK_COFFEE", /starbucks|coffee|espresso|latte|cafe|caf\u00e9|dutch bros|peet'?s/i],
  ["FOOD_AND_DRINK", "FOOD_AND_DRINK_RESTAURANT", /doordash|uber eats|ubereats|grubhub|postmates|seamless|caviar|restaurant|pizza|burger|taco|sushi|ramen|bistro|grill|kitchen|diner|brewing|taproom|toast tab/i],
  ["TRANSPORTATION", "TRANSPORTATION_TAXIS_AND_RIDE_SHARES", /\blyft\b|uber(?! eats)\b|your trip with|ride receipt/i],
  ["TRANSPORTATION", "TRANSPORTATION_PARKING", /parking|parkmobile|spothero|paybyphone/i],
  ["TRANSPORTATION", "TRANSPORTATION_GAS", /gasoline|fuel|chevron|shell oil|arco|exxon|76 station|ev charging|chargepoint|electrify america|tesla supercharg/i],
  ["TRAVEL", "TRAVEL_FLIGHTS", /airline|airlines|boarding pass|flight|alaska air|delta air|united\.com|southwest|jetblue|frontier air|spirit air/i],
  ["TRAVEL", "TRAVEL_LODGING", /hotel|airbnb|vrbo|marriott|hilton|hyatt|ihg|booking\.com|expedia|hotels\.com|motel|resort/i],
  ["TRAVEL", "TRAVEL_RENTAL_CARS", /rental car|car rental|hertz|enterprise rent|avis|budget rent|turo|zipcar/i],
  ["MEDICAL", "MEDICAL_PHARMACIES_AND_SUPPLEMENTS", /pharmacy|prescription|\brx\b|cvs|walgreens|rite aid|supplement|vitamin/i],
  ["MEDICAL", "MEDICAL_OTHER_MEDICAL", /clinic|copay|co-pay|medical|dental|dentist|orthodont|optometr|vision center|urgent care|hospital|therapy|counseling|mychart|lab corp|labcorp|quest diagnostics/i],
  ["PERSONAL_CARE", "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS", /\bgym\b|fitness|peloton|strava|yoga|planet fitness|climbing|crossfit|classpass|whoop|fitbit premium/i],
  ["PERSONAL_CARE", "PERSONAL_CARE_HAIR_AND_BEAUTY", /salon|haircut|barber|spa\b|massage|nail/i],
  ["RENT_AND_UTILITIES", "RENT_AND_UTILITIES_TELEPHONE", /verizon|t-mobile|tmobile|mint mobile|google fi|visible wireless|cricket wireless|at&t wireless/i],
  ["RENT_AND_UTILITIES", "RENT_AND_UTILITIES_INTERNET_AND_CABLE", /comcast|xfinity|spectrum|ziply|centurylink|starlink|google fiber|frontier internet/i],
  ["RENT_AND_UTILITIES", "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", /electric|power bill|energy bill|puget sound energy|pg&e|natural gas/i],
  ["RENT_AND_UTILITIES", "RENT_AND_UTILITIES_WATER", /water bill|sewer|utilities district/i],
  ["GOVERNMENT_AND_NON_PROFIT", "GOVERNMENT_AND_NON_PROFIT_DONATIONS", /donation|donate|charity|nonprofit|non-profit|wikimedia|wikipedia|gofundme|givebutter|church|tithe/i],
  ["GOVERNMENT_AND_NON_PROFIT", "GOVERNMENT_AND_NON_PROFIT_GOVERNMENT_DEPARTMENTS_AND_AGENCIES", /\bdmv\b|department of licensing|irs\b|tax payment|passport|permit fee|court fee/i],
  ["GENERAL_SERVICES", "GENERAL_SERVICES_INSURANCE", /insurance|geico|progressive|state farm|allstate|lemonade|policy premium/i],
  ["GENERAL_SERVICES", "GENERAL_SERVICES_OTHER_GENERAL_SERVICES", /openai|chatgpt|anthropic|claude\.ai|claude pro|github|gitlab|jetbrains|cursor|copilot|google one|google workspace|icloud|dropbox|onedrive|microsoft 365|office 365|adobe|canva|figma|notion|1password|lastpass|bitwarden|nordvpn|expressvpn|proton|namecheap|godaddy|squarespace|wix|cloudflare|digitalocean|linode|heroku|vercel|netlify|aws|amazon web services|domain|web hosting|backblaze|zoom|slack|grammarly|duolingo|headspace|calm\b/i],
  ["GENERAL_SERVICES", "GENERAL_SERVICES_POSTAGE_AND_SHIPPING", /usps|ups store|fedex|postage|shipping label|pirate ship/i],
  ["GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE_ELECTRONICS", /best buy|newegg|b&h photo|micro center|apple store|laptop|monitor|headphones|keyboard|graphics card/i],
  ["GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES", /clothing|apparel|shirt|jeans|shoes|sneakers|jacket|uniqlo|old navy|gap\.com|nordstrom|rei\b|patagonia|nike|adidas/i],
  ["GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE_PET_SUPPLIES", /chewy|petco|petsmart|pet food|dog food|cat food|veterinar|\bvet\b/i],
  ["GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE_BOOKSTORES_AND_NEWSSTANDS", /bookshop|barnes & noble|powell'?s|kindle|ebook|book order/i],
  ["GENERAL_MERCHANDISE", "GENERAL_MERCHANDISE_ONLINE_MARKETPLACES", /etsy|ebay|walmart\.com|target\.com|aliexpress|temu|wish\.com/i],
  ["HOME_IMPROVEMENT", "HOME_IMPROVEMENT_HARDWARE", /home depot|lowe'?s|ace hardware|true value|harbor freight|menards/i],
  ["HOME_IMPROVEMENT", "HOME_IMPROVEMENT_FURNITURE", /ikea|wayfair|furniture|mattress|west elm|crate & barrel|pottery barn/i],
];
export const receiptHint = (text) => RECEIPT_HINTS.find(([, , re]) => re.test(text)) || null;
// Plaid categories that say nothing about what was bought.
const vague = (t) => /^(|TRANSFER_OUT|TRANSFER_IN|OTHER)$/.test(t.c1 || "") || /OTHER_GENERAL_(MERCHANDISE|SERVICES)$/.test(t.c2 || "");
const receiptText = (r) => `${r.m || ""} ${r.s || ""} ${(r.items || []).map((x) => x.t).join(" ")}`.toLowerCase();
// A category from a receipt's words: its merchant and subject first, then (behind a payment service) its items.
const hintFor = (r, proc) => receiptHint(`${r.m || ""} ${r.s || ""}`) || (proc ? receiptHint(receiptText(r)) : null);
// What the transaction list shows for a charge's email: a link to it plus what it said.
const rcInfo = (r, inferred) => ({ g: r.g, m: r.m, d: r.d, ...(r.via ? { via: r.via } : {}), ...(r.s ? { s: r.s } : {}), ...(r.sub ? { sub: 1 } : {}), ...(r.fq ? { fq: r.fq } : {}), ...(inferred ? { inf: 1 } : {}) });
// The name to show for a receipt: its merchant, or for an app-store receipt with no merchant, the one item bought.
const receiptName = (r) => (r.via && sameService(r.m, r.via) && r.items?.length === 1 ? r.items[0].t.replace(/\s*\(.*$/, "").slice(0, 60) : r.m);

// Pairs other charges with email receipts: same amount, charged 3 days before to 10 days after the email, and either
// the charge names the merchant (or the payment service the receipt came through, like PayPal) or it's the only
// receipt with that amount in that window.
function matchReceipts(charges, receipts) {
  const pool = (receipts || []).filter((r) => !r.amz && r.total > 0);
  const used = new Set(),
    match = new Map();
  for (const t of charges) {
    const proc = processorOf(t);
    // A receipt from one payment service (Venmo, say) never pairs with a charge through another (PayPal).
    const near = pool.filter((r) => !used.has(r) && Math.abs(r.total - t.amt) < 0.015 && days(r.d, t.d) >= -3 && days(r.d, t.d) <= 10 && !(proc && r.via && !sameService(r.via, proc)));
    if (!near.length) continue;
    const named = near.filter((r) => sameMerchant(r, t) || sameService(r.via, proc));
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
  // Charges through a payment service with no email of their own take the name of a subscription receipt that matched
  // another charge through the same service for the same amount (a month's receipt missing, say).
  const inferred = new Map();
  const bySvcAmt = new Map();
  for (const t of sorted) {
    const r = rmatch.get(t.id);
    const proc = r && processorOf(t);
    if (proc && r.sub) bySvcAmt.set(`${proc}|${t.amt.toFixed(2)}`, r);
  }
  for (const t of sorted) {
    if (fixes[t.id] || rmatch.has(t.id) || !(t.amt > 0)) continue;
    const proc = processorOf(t);
    const r = proc && bySvcAmt.get(`${proc}|${t.amt.toFixed(2)}`);
    if (r) inferred.set(t.id, r);
  }
  stats.receiptInferred = inferred.size;
  // Your own Subscriptions category, if any rule uses one.
  const subsCat = [...(cfg.catRules || []), ...(cfg.amazonRules || [])].map((x) => catCode(x.cat)).find((c) => c === "SUBSCRIPTIONS") || "";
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
    // A charge matched to an email receipt (or, through a payment service, inferred from one): the receipt names the
    // merchant behind PayPal, Square and the like, and its subject and items; item rules split it, otherwise your text
    // rules, then a subscription receipt (to your Subscriptions category), then the receipt's own words decide.
    const r = rmatch.get(t.id) || inferred.get(t.id);
    if (r) {
      const inf = !rmatch.has(t.id);
      const proc = processorOf(t);
      const named = proc ? { ...t, m: receiptName(r) } : t;
      const items = r.items.length ? r.items : [{ t: receiptName(r), v: r.total }];
      const rule = ruleFor(cfg.catRules, `${textOf(named)} ${receiptText(r)}`);
      const hint = !rule && (proc || vague(t)) ? hintFor(r, proc) : null;
      const fallback = rule ? catCode(rule.cat) : r.sub && subsCat ? subsCat : hint ? hint[0] : "";
      const sub2 = (c) => (hint && c === hint[0] ? hint[1] : undefined);
      const itemTotal = items.reduce((s, x) => s + x.v, 0);
      out.push(
        ...splitByItems(named, items, itemTotal, itemRule, fallback, (c) => ({ c1: c || t.c1, c2: c ? sub2(c) : t.c2, via: "receipt", rc: rcInfo(r, inf), ...(proc ? { svc: proc } : {}) })),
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
    out.push(...splitByItems(t, g.items, g.total, itemRule, dflt, (c) => ({ c1: c || t.c1, c2: c ? `${c}_AMAZON` : t.c2, order: g.order, via: "amazon", ...(g.g ? { rc: { g: g.g, m: "Amazon", d: g.d.slice(0, 10) } } : {}) })));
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

// ---- Subscriptions found in email receipts ----
// Plaid only reaches back about two years, too short to see a yearly charge repeat. Receipts go back five, so the same
// merchant emailing a receipt for about the same amount every month, quarter or year is a subscription too, even when
// the bank history holds only one of those charges (or none).
const SERIES = [
  ["monthly", 30, 24, 37, 20],
  ["quarterly", 91, 78, 104, 45],
  ["annual", 365, 345, 390, 60],
];
export function receiptSeries(receipts, today) {
  const groups = new Map();
  for (const r of receipts || []) {
    if (r.amz || !(r.total > 0)) continue;
    const name = receiptName(r);
    // A payment-service receipt that doesn't name its merchant yet (read before the parser learned to) waits.
    if (r.via && sameService(name, r.via)) continue;
    // Payments to people (Venmo, Cash App) only count when the receipt says it's a subscription.
    if (/^(Venmo|Cash App)$/.test(r.via || "") && !r.sub) continue;
    const k = squash(name);
    if (k.length < 3) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ ...r, name });
  }
  const out = [];
  for (const [k, all] of groups) {
    if (all.length < 2) continue;
    all.sort((a, b) => a.d.localeCompare(b.d));
    // One receipt per charge: a second email for the same amount within a week (order + payment notice) is a repeat.
    const list = [];
    for (const r of all) {
      const prev = list.at(-1);
      if (prev && days(prev.d, r.d) <= 7 && Math.abs(prev.total - r.total) < 0.015) continue;
      list.push(r);
    }
    if (list.length < 2) continue;
    const sub = list.some((r) => r.sub);
    const fq = list.findLast((r) => r.fq)?.fq;
    const last = list.at(-1);
    let best = null;
    for (const [freq, period, lo, hi, grace] of SERIES) {
      // The receipts that fit this rhythm, counted back from the latest: each one period (give or take) before the next.
      // Skips stray one-off purchases from the same merchant in between.
      const run = [last];
      for (let i = list.length - 2; i >= 0; i--) {
        const n = days(list[i].d, run[0].d);
        if (n < lo) continue;
        if (n > hi) break;
        run.unshift(list[i]);
      }
      if (run.length < 2) continue;
      // Without a subscription receipt, it takes three in a row; for monthly ones, four.
      if (!sub && run.length < (freq === "monthly" ? 4 : 3)) continue;
      if (fq && fq !== freq && run.length < 3) continue;
      // About the same price each time (allowing a price rise).
      const recent = run.slice(-3).map((r) => r.total);
      if (Math.max(...recent) > Math.min(...recent) * 1.35) continue;
      const next = new Date(new Date(`${last.d}T12:00:00`).getTime() + period * 864e5).toISOString().slice(0, 10);
      if (days(next, today) > grace) continue; // stopped
      best = { freq, run, next };
      break;
    }
    // One receipt is enough when it says it's a quarterly or yearly subscription, or names its next billing date.
    if (!best && last.sub && (last.nb || ["annual", "quarterly"].includes(last.fq))) {
      const gap = last.nb ? days(last.d, last.nb) : 0;
      const freq = last.fq || SERIES.find(([, , lo, hi]) => gap >= lo && gap <= hi)?.[0];
      const row = SERIES.find(([f]) => f === freq);
      if (row) {
        const next = last.nb || new Date(new Date(`${last.d}T12:00:00`).getTime() + row[1] * 864e5).toISOString().slice(0, 10);
        if (days(next, today) <= row[4]) best = { freq, run: [last], next };
      }
    }
    if (!best) continue;
    // A next billing date in the latest receipt beats the projection.
    if (last.nb && last.nb >= today) best.next = last.nb;
    const hint = receiptHint(`${last.name} ${last.s || ""}`) || receiptHint(receiptText(last));
    out.push({
      key: k,
      name: last.name,
      amount: last.total,
      freq: best.freq,
      next: best.next,
      via: last.via,
      g: last.g,
      receipts: best.run.length,
      rsub: sub ? 1 : 0,
      hint: hint ? { c1: hint[0], c2: hint[1] } : null,
      hist: best.run.map((r) => ({ d: r.d, amt: r.total, g: r.g })),
    });
  }
  return out;
}

// Services that usually bill once a year: a single charge or receipt from one in the last 13 months is listed as a
// likely yearly renewal (marked "likely") until it repeats or you say otherwise.
export const KNOWN_YEARLY = /amazon prime(?! video)|prime membership|costco (executive |gold star )?membership|sam'?s club membership|bj'?s membership|\baaa\b|namecheap|godaddy|porkbun|hover\.com|google domains|squarespace domains|cloudflare registrar|domain (renewal|registration)|norton|mcafee|bitdefender|kaspersky|malwarebytes|avast|webroot|aura\.com|lifelock|1password|bitwarden|nordvpn|expressvpn|surfshark|protonvpn|private internet access|backblaze|carbonite|idrive|google one|icloud\+? annual|dropbox (plus|annual)|microsoft 365|office 365|adobe .*annual|jetbrains|setapp|parallels|rei (co-op )?membership|national parks pass|america the beautiful pass|nps pass|state parks? pass|discover pass|amazon kids\+|kindle unlimited annual|nintendo switch online|playstation plus|xbox game pass ultimate annual|audible annual|duolingo|headspace|calm\b|strava|alltrails|ynab|you need a budget|turbotax|hrblock|h&r block|aarp|zoo membership|museum membership|car registration|vehicle registration|department of licensing|dmv|passport|global entry|tsa precheck|clear secure|clearme/i;
