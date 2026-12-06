// Finance sync for /admin/finance/ (run by .github/workflows/finance-sync.yml). No dependencies: Node 22's fetch and crypto.
//
// TASK=link      creates a Plaid Link token and saves it to private/plaid_link for the dashboard's "Link a bank" page.
// TASK=exchange  swaps the public token that page saved for an access token, keeps it in secret/plaid, then syncs.
// TASK=sync      (default, daily) copies accounts, 24 months of transactions and debt details into owner-only docs:
//                private/fin_accounts, private/fin_tx_YYYY-MM, private/fin_debts, private/fin_index, private/fin_status.
//
// Every number stays out of the logs: this repo is public, so the log shows only step names and Plaid error codes.
// Firestore is reached with a service account, which bypasses the security rules; "secret/plaid" has no rule at all,
// so no browser (not even the owner's) can read the access tokens.

import { createSign, createPrivateKey, sign as signRaw, randomBytes } from "node:crypto";

const env = process.env;
const TASK = env.TASK || "sync";
const PLAID_HOST = { production: "https://production.plaid.com", sandbox: "https://sandbox.plaid.com" }[env.PLAID_ENV || "production"];
const HISTORY_DAYS = 730;

const log = (msg) => console.log(msg);

if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET || !env.FIREBASE_SERVICE_ACCOUNT) {
  log("Finance sync isn't set up yet (missing secrets). Nothing to do.");
  process.exit(0);
}
if (!PLAID_HOST) {
  log("PLAID_ENV must be production or sandbox.");
  process.exit(1);
}

// ---------- Firestore over REST, as the service account ----------

const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
const DB = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
let accessToken = null;

async function googleToken() {
  if (accessToken) return accessToken;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`Google sign-in for the service account failed (HTTP ${res.status}).`);
  accessToken = (await res.json()).access_token;
  return accessToken;
}

async function fs(method, path, body) {
  const res = await fetch(`${DB}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`Firestore ${method} ${path.split("/")[0]}/… failed (HTTP ${res.status}).`);
  return res.status === 204 ? null : res.json();
}

const stamp = () => ({ updatedAt: { timestampValue: new Date().toISOString() } });

// Docs this script owns hold one field, "json", so nested data needs no Firestore type mapping.
async function readJson(path) {
  const doc = await fs("GET", path);
  const s = doc?.fields?.json?.stringValue;
  return s ? JSON.parse(s) : null;
}
const writeJson = (path, data) => fs("PATCH", path, { fields: { json: { stringValue: JSON.stringify(data) }, ...stamp() } });

// private/plaid_link is shared with the browser, which writes plain string fields.
async function readFields(path) {
  const doc = await fs("GET", path);
  return Object.fromEntries(Object.entries(doc?.fields || {}).map(([k, v]) => [k, v.stringValue ?? v.timestampValue ?? null]));
}
const writeFields = (path, obj) =>
  fs("PATCH", path, { fields: { ...Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, { stringValue: String(v) }])), ...stamp() } });

// ---------- Plaid ----------

class PlaidError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

async function plaid(path, body) {
  const res = await fetch(`${PLAID_HOST}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Plaid-Version": "2020-09-14" },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new PlaidError(data.error_code || `HTTP_${res.status}`);
  return data;
}

const isoDay = (d) => d.toISOString().slice(0, 10);

// ---------- status ----------

const status = { task: TASK, state: "running", startedAt: new Date().toISOString(), items: [] };
const saveStatus = () => writeJson("private/fin_status", status);

// ---------- tasks ----------

async function link() {
  // mode "investments": brokerages and crypto exchanges (e.g. Coinbase) that offer holdings but no bank transactions.
  // mode "update": the bank asks you to sign in again; Plaid's update mode reuses the item and its access token.
  const { mode, itemId } = await readFields("private/plaid_link");
  const item = mode === "update" ? ((await readJson("secret/plaid")) || { items: [] }).items.find((i) => i.itemId === itemId) : null;
  if (mode === "update" && !item) throw new Error("That bank isn't linked anymore; link it again instead.");
  const body = item
    ? { client_name: "Pat's dashboard", user: { client_user_id: "owner" }, access_token: item.accessToken, country_codes: ["US"], language: "en" }
    : mode === "investments"
      ? { client_name: "Pat's dashboard", user: { client_user_id: "owner" }, products: ["investments"], country_codes: ["US"], language: "en" }
      : {
          client_name: "Pat's dashboard",
          user: { client_user_id: "owner" },
          products: ["transactions"],
          optional_products: ["liabilities", "investments"],
          transactions: { days_requested: HISTORY_DAYS },
          country_codes: ["US"],
          language: "en",
        };
  if (env.PLAID_REDIRECT_URI) body.redirect_uri = env.PLAID_REDIRECT_URI;
  const { link_token, expiration } = await plaid("/link/token/create", body);
  await writeFields("private/plaid_link", { linkToken: link_token, expiration, state: "ready", ...(item ? { mode: "update" } : {}) });
  log("Link token ready.");
}

async function exchange() {
  const pending = await readFields("private/plaid_link");
  if (!pending.publicToken) {
    log("No bank waiting to be linked.");
    return;
  }
  const { access_token, item_id } = await plaid("/item/public_token/exchange", { public_token: pending.publicToken });
  const secret = (await readJson("secret/plaid")) || { items: [] };
  secret.items = secret.items.filter((i) => i.itemId !== item_id);
  secret.items.push({ itemId: item_id, accessToken: access_token, institution: pending.institution || "Bank", linkedAt: isoDay(new Date()) });
  await writeJson("secret/plaid", secret);
  await writeFields("private/plaid_link", { state: "linked", institution: pending.institution || "Bank" });
  log("Bank linked.");
}

async function getTransactions(token) {
  const end = new Date();
  const start = new Date(Date.now() - HISTORY_DAYS * 864e5);
  const out = [];
  for (let offset = 0; ; ) {
    const r = await plaid("/transactions/get", {
      access_token: token,
      start_date: isoDay(start),
      end_date: isoDay(end),
      options: { count: 500, offset, include_personal_finance_category: true },
    });
    out.push(...r.transactions);
    offset += r.transactions.length;
    if (offset >= r.total_transactions || !r.transactions.length) break;
  }
  return out;
}

async function sync() {
  const secret = (await readJson("secret/plaid")) || { items: [] };
  if (!secret.items.length) {
    log("No banks linked yet.");
    status.message = "No banks linked yet.";
    return;
  }
  const accounts = [];
  const txByMonth = new Map();
  const debts = [];
  const holdings = []; // private/fin_holdings
  const invTx = [];
  const invFailed = new Set(); // banks whose investment data failed this time: keep their old holdings
  const prevIndex = (await readJson("private/fin_index")) || {};

  for (const [n, item] of secret.items.entries()) {
    const st = { institution: item.institution, itemId: item.itemId, ok: true, errors: [] };
    status.items.push(st);
    log(`Bank ${n + 1} of ${secret.items.length}…`);
    let accts = [];
    try {
      accts = (await plaid("/accounts/get", { access_token: item.accessToken })).accounts;
      for (const a of accts)
        accounts.push({
          id: a.account_id,
          itemId: item.itemId,
          institution: item.institution,
          name: a.name,
          officialName: a.official_name,
          mask: a.mask,
          type: a.type,
          subtype: a.subtype,
          available: a.balances.available,
          current: a.balances.current,
          limit: a.balances.limit,
        });
    } catch (e) {
      st.ok = false;
      st.errors.push(`accounts: ${e.code || "failed"}`);
      log(`  accounts: ${e.code || "failed"}`);
      continue;
    }
    try {
      for (const t of await getTransactions(item.accessToken)) {
        const day = t.authorized_date || t.date;
        const key = day.slice(0, 7);
        if (!txByMonth.has(key)) txByMonth.set(key, []);
        txByMonth.get(key).push({
          id: t.transaction_id,
          a: t.account_id,
          amt: t.amount, // positive = money out, as Plaid sends it
          d: day,
          pd: t.date,
          n: t.name,
          m: t.merchant_name || null,
          p: t.pending || false,
          c1: t.personal_finance_category?.primary || null,
          c2: t.personal_finance_category?.detailed || null,
        });
      }
      st.transactionsAt = new Date().toISOString();
    } catch (e) {
      // Investment-only or retirement logins don't offer transactions; that's fine.
      if (!["PRODUCTS_NOT_SUPPORTED", "NO_ACCOUNTS", "PRODUCT_NOT_ENABLED", "INVALID_PRODUCT", "ADDITIONAL_CONSENT_REQUIRED"].includes(e.code)) {
        st.ok = false;
        st.errors.push(`transactions: ${e.code}`);
      }
      log(`  transactions: ${e.code}`);
    }
    try {
      const { liabilities } = await plaid("/liabilities/get", { access_token: item.accessToken });
      for (const c of liabilities.credit || [])
        debts.push({
          account: c.account_id,
          kind: "credit",
          apr: c.aprs?.find((x) => x.apr_type === "purchase_apr")?.apr_percentage ?? c.aprs?.[0]?.apr_percentage ?? null,
          minPayment: c.minimum_payment_amount,
          due: c.next_payment_due_date,
        });
      for (const m of liabilities.mortgage || [])
        debts.push({
          account: m.account_id,
          kind: "mortgage",
          apr: m.interest_rate?.percentage ?? null,
          minPayment: m.next_monthly_payment,
          due: m.next_payment_due_date,
          // Loan terms for the Refinance tab (never the address or account number).
          rateType: m.interest_rate?.type || null,
          loanType: m.loan_type_description || null,
          term: m.loan_term || null,
          maturity: m.maturity_date || null,
          origDate: m.origination_date || null,
          origAmount: m.origination_principal_amount ?? null,
          hasPmi: m.has_pmi ?? null,
          prepayPenalty: m.has_prepayment_penalty ?? null,
        });
      for (const s of liabilities.student || [])
        debts.push({ account: s.account_id, kind: "student", apr: s.interest_rate_percentage, minPayment: s.minimum_payment_amount, due: s.next_payment_due_date });
    } catch (e) {
      log(`  debt details: ${e.code}`);
    }
    // Investment value: what the holdings are worth (cash included), for brokerage and cash-management accounts.
    try {
      const inv = await plaid("/investments/holdings/get", { access_token: item.accessToken });
      const value = new Map();
      for (const h of inv.holdings || []) value.set(h.account_id, (value.get(h.account_id) || 0) + (h.institution_value || 0));
      for (const b of inv.accounts || []) if (!value.has(b.account_id) && b.balances?.current != null) value.set(b.account_id, b.balances.current);
      for (const a of accounts) if (a.itemId === item.itemId && value.has(a.id)) a.invValue = Math.round(value.get(a.id) * 100) / 100;
      // What each account holds, by security type, plus its largest holdings (for the investment breakdown).
      const sec = new Map((inv.securities || []).map((x) => [x.security_id, x]));
      for (const a of accounts.filter((x) => x.itemId === item.itemId)) {
        const hs = (inv.holdings || []).filter((h) => h.account_id === a.id && h.institution_value);
        if (!hs.length) continue;
        const mix = {};
        for (const h of hs) {
          const t = sec.get(h.security_id)?.is_cash_equivalent ? "cash" : sec.get(h.security_id)?.type || "other";
          mix[t] = Math.round(((mix[t] || 0) + h.institution_value) * 100) / 100;
        }
        a.mix = mix;
        a.top = hs
          .sort((x, y) => y.institution_value - x.institution_value)
          .slice(0, 8)
          .map((h) => {
            const x = sec.get(h.security_id) || {};
            return { s: x.ticker_symbol || (x.name || "Holding").slice(0, 40), name: (x.name || "").slice(0, 60), t: x.is_cash_equivalent ? "cash" : x.type || "other", v: Math.round(h.institution_value * 100) / 100 };
          });
      }
      log(`  investments: ${value.size} account${value.size === 1 ? "" : "s"}`);
      // Every holding, for the Investments tab: shares, price, value and cost basis (private/fin_holdings).
      for (const h of inv.holdings || []) {
        const x = sec.get(h.security_id) || {};
        holdings.push({
          i: item.itemId,
          a: h.account_id,
          sid: h.security_id,
          s: x.ticker_symbol || null,
          n: (x.name || "").slice(0, 80),
          t: x.is_cash_equivalent ? "cash" : x.type || "other",
          q: h.quantity ?? null,
          p: h.institution_price ?? null,
          pa: h.institution_price_as_of || null,
          v: Math.round((h.institution_value || 0) * 100) / 100,
          cb: h.cost_basis ?? null,
          cp: x.close_price ?? null,
          cpa: x.close_price_as_of || null,
        });
      }
      // Investment transactions for two years: fees for the breakdown, and buys, sells, deposits and dividends for
      // the Investments tab's history and performance.
      try {
        const fees = new Map();
        const yearAgo = isoDay(new Date(Date.now() - 365 * 864e5));
        for (let offset = 0; offset < 10000; ) {
          const r = await plaid("/investments/transactions/get", {
            access_token: item.accessToken,
            start_date: isoDay(new Date(Date.now() - HISTORY_DAYS * 864e5)),
            end_date: isoDay(new Date()),
            options: { count: 500, offset },
          });
          const rsec = new Map((r.securities || []).map((x) => [x.security_id, x]));
          for (const t of r.investment_transactions || []) {
            const x = rsec.get(t.security_id) || sec.get(t.security_id) || {};
            invTx.push({
              i: item.itemId,
              a: t.account_id,
              sid: t.security_id || null,
              s: x.ticker_symbol || null,
              n: x.name ? x.name.slice(0, 80) : null,
              cash: !!x.is_cash_equivalent,
              d: t.date,
              ty: t.type,
              st: t.subtype,
              q: t.quantity ?? 0,
              p: t.price ?? null,
              amt: t.amount ?? 0,
              f: t.fees ?? 0,
            });
            if (t.date < yearAgo) continue;
            if (t.type === "fee") fees.set(t.account_id, (fees.get(t.account_id) || 0) + Math.abs(t.amount || 0) + Math.abs(t.fees || 0));
            else if (t.fees) fees.set(t.account_id, (fees.get(t.account_id) || 0) + Math.abs(t.fees));
          }
          offset += (r.investment_transactions || []).length;
          if (offset >= r.total_investment_transactions || !(r.investment_transactions || []).length) break;
        }
        for (const a of accounts) if (a.itemId === item.itemId && a.mix) a.fees12 = Math.round((fees.get(a.id) || 0) * 100) / 100;
      } catch (e) {
        log(`  investment transactions: ${e.code}`);
        invFailed.add(item.itemId);
      }
    } catch (e) {
      log(`  investments: ${e.code}`);
      if (e.code !== "PRODUCTS_NOT_SUPPORTED" && e.code !== "NO_INVESTMENT_ACCOUNTS") invFailed.add(item.itemId);
    }
    // Keep the previous transactions for a bank whose transactions failed this time.
    if (st.errors.some((x) => x.startsWith("transactions"))) st.keepOld = true;
  }

  // If a bank's transactions failed, carry its old ones forward rather than dropping them.
  const failed = new Set(status.items.filter((s) => s.keepOld).map((s) => s.itemId));
  if (failed.size && prevIndex.months) {
    const oldAccounts = (await readJson("private/fin_accounts")) || [];
    const keep = new Set(oldAccounts.filter((a) => failed.has(a.itemId)).map((a) => a.id));
    for (const key of prevIndex.months) {
      const old = (await readJson(`private/fin_tx_${key}`)) || [];
      const carry = old.filter((t) => keep.has(t.a));
      if (!carry.length) continue;
      if (!txByMonth.has(key)) txByMonth.set(key, []);
      txByMonth.get(key).push(...carry);
    }
    for (const a of oldAccounts) if (failed.has(a.itemId) && !accounts.some((x) => x.id === a.id)) accounts.push({ ...a, stale: true });
  }

  await coinbase(accounts);
  await saveHoldings(accounts, holdings, invTx, invFailed);

  const months = [...txByMonth.keys()].sort();
  log(`Saving ${months.length} months…`);
  for (const key of months) await writeJson(`private/fin_tx_${key}`, txByMonth.get(key).sort((a, b) => a.d.localeCompare(b.d)));
  await writeJson("private/fin_accounts", accounts);
  await writeJson("private/fin_debts", debts);
  await writeJson("private/fin_index", { months, syncedAt: new Date().toISOString() });

  // Daily balances for the net worth history: { "YYYY-MM-DD": { accountId: balance } }, about three years kept.
  const history = (await readJson("private/fin_balances")) || {};
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  history[day] = Object.fromEntries(
    accounts.filter((a) => !a.stale).map((a) => [a.id, a.invValue ?? (a.type === "depository" ? (a.available ?? a.current ?? 0) : (a.current ?? 0))]),
  );
  for (const d of Object.keys(history).sort().slice(0, -1100)) delete history[d];
  await writeJson("private/fin_balances", history);
}

// ---------- holdings ----------
// private/fin_holdings: { at, day, holdings: [...], tx: [...] } (shapes above; Coinbase added with i/a "coinbase").
// private/fin_hold_YYYY: { "YYYY-MM-DD": { "<account id prefix>:<ticker or security id>": [shares, value] } }, one doc
// a year, so each holding's real daily value is kept even for funds with no public price.
async function saveHoldings(accounts, holdings, invTx, invFailed) {
  const prev = invFailed.size ? (await readJson("private/fin_holdings")) || {} : {};
  if (invFailed.size) {
    holdings.push(...(prev.holdings || []).filter((h) => invFailed.has(h.i)));
    if (!invTx.some((t) => invFailed.has(t.i))) invTx.push(...(prev.tx || []).filter((t) => invFailed.has(t.i)));
  }
  const cb = accounts.find((a) => a.id === "coinbase" && !a.stale);
  for (const h of cb?.holdings || [])
    holdings.push({ i: "coinbase", a: "coinbase", sid: `cb-${h.c}`, s: h.c, n: h.c, t: STABLE.includes(h.c) ? "cash" : "cryptocurrency", q: h.qty, p: h.qty ? h.usd / h.qty : null, v: h.usd, cb: null });
  if (!holdings.length && !invTx.length) return;
  invTx.sort((a, b) => b.d.localeCompare(a.d));
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  let doc = { at: new Date().toISOString(), day, holdings, tx: invTx };
  // Firestore docs top out at 1 MB: drop the oldest transactions if it comes to that.
  while (JSON.stringify(doc).length > 900000 && doc.tx.length > 100) doc = { ...doc, tx: doc.tx.slice(0, Math.floor(doc.tx.length * 0.8)), trimmed: true };
  await writeJson("private/fin_holdings", doc);
  const path = `private/fin_hold_${day.slice(0, 4)}`;
  const hist = (await readJson(path)) || {};
  const snap = {};
  for (const h of holdings) {
    if (!h.v && !h.q) continue;
    const k = `${h.a.slice(0, 8)}:${h.s || h.sid.slice(0, 10)}`;
    const cur = snap[k] || [0, 0];
    snap[k] = [Math.round((cur[0] + (h.q || 0)) * 1e4) / 1e4, Math.round((cur[1] + h.v) * 100) / 100];
  }
  hist[day] = snap;
  await writeJson(path, hist);
  log(`Holdings: ${holdings.length}, investment transactions: ${doc.tx.length}.`);
}

// ---------- Coinbase ----------
// Plaid can't read Coinbase holdings, so with a read-only Coinbase API key (secrets COINBASE_API_KEY_NAME and
// COINBASE_API_PRIVATE_KEY, an ECDSA key from the Coinbase Developer Platform) the sync adds one "Coinbase" account
// valued in USD at Coinbase's spot prices. Logs never print balances.
function coinbaseJwt(method, path) {
  const name = env.COINBASE_API_KEY_NAME;
  const key = createPrivateKey(env.COINBASE_API_PRIVATE_KEY.replace(/\\n/g, "\n"));
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "ES256", kid: name, nonce: randomBytes(16).toString("hex"), typ: "JWT" });
  const body = enc({ sub: name, iss: "cdp", nbf: now, exp: now + 120, uri: `${method} api.coinbase.com${path}` });
  const sig = signRaw("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${head}.${body}.${sig}`;
}

const STABLE = ["USD", "USDC", "USDT", "PYUSD", "DAI"];
async function coinbase(accounts) {
  if (!env.COINBASE_API_KEY_NAME || !env.COINBASE_API_PRIVATE_KEY) return;
  const st = { institution: "Coinbase", itemId: "coinbase", ok: true, errors: [] };
  status.items.push(st);
  try {
    const path = "/api/v3/brokerage/accounts";
    const held = new Map(); // currency -> amount
    let cursor = "";
    for (let page = 0; page < 10; page++) {
      const r = await fetch(`https://api.coinbase.com${path}?limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, {
        headers: { Authorization: `Bearer ${coinbaseJwt("GET", path)}` },
      });
      if (!r.ok) throw Object.assign(new Error("accounts"), { code: `HTTP_${r.status}` });
      const d = await r.json();
      for (const a of d.accounts || []) {
        const amt = (+a.available_balance?.value || 0) + (+a.hold?.value || 0);
        if (amt > 0) held.set(a.currency, (held.get(a.currency) || 0) + amt);
      }
      if (!d.has_next || !d.cursor) break;
      cursor = d.cursor;
    }
    let total = 0;
    const holdings = [];
    for (const [cur, qty] of held) {
      let price = STABLE.includes(cur) ? 1 : 0;
      if (!price) {
        const r = await fetch(`https://api.coinbase.com/v2/prices/${encodeURIComponent(cur)}-USD/spot`);
        price = r.ok ? +(await r.json()).data?.amount || 0 : 0;
      }
      const usd = Math.round(qty * price * 100) / 100;
      total += usd;
      holdings.push({ c: cur, qty, usd });
    }
    total = Math.round(total * 100) / 100;
    accounts.push({ id: "coinbase", itemId: "coinbase", institution: "Coinbase", name: "Crypto", type: "investment", subtype: "crypto exchange", available: null, current: total, invValue: total, holdings: holdings.sort((a, b) => b.usd - a.usd), mix: holdings.reduce((m, h) => {
      const t = STABLE.includes(h.c) ? "cash" : "cryptocurrency";
      m[t] = Math.round(((m[t] || 0) + h.usd) * 100) / 100;
      return m;
    }, {}), top: holdings.slice(0, 8).map((h) => ({ s: h.c, name: h.c, t: STABLE.includes(h.c) ? "cash" : "cryptocurrency", v: h.usd })) });
    log(`Coinbase: ${held.size} currenc${held.size === 1 ? "y" : "ies"}.`);
  } catch (e) {
    st.ok = false;
    st.errors.push(`coinbase: ${e.code || e.name}`);
    log(`Coinbase: ${e.code || e.name}`);
    const old = ((await readJson("private/fin_accounts")) || []).find((a) => a.id === "coinbase");
    if (old) accounts.push({ ...old, stale: true });
  }
}

// ---------- home value ----------
// A manual "property" account with an address gets a value estimate from RentCast (free plan: 50 lookups a month).
// Each home is looked up at most every 30 days, or when its address changes. Logs never print the address or value.
async function homeValues() {
  const cfg = await readJson("private/finance_config");
  const homes = (cfg?.manual || []).filter((m) => m.kind === "property" && m.address && m.autoValue !== false);
  if (!homes.length) return;
  if (!env.RENTCAST_API_KEY) {
    status.homeValue = "no key";
    log("Home value: no RENTCAST_API_KEY secret.");
    return;
  }
  const store = (await readJson("private/fin_property")) || {};
  let calls = 0;
  status.homeValue = "ok";
  for (const h of homes) {
    const cur = store[h.id];
    if (cur && cur.address === h.address && Date.now() - Date.parse(cur.at) < 30 * 864e5) continue;
    calls++;
    const r = await fetch(`https://api.rentcast.io/v1/avm/value?${new URLSearchParams({ address: h.address })}`, {
      headers: { "X-Api-Key": env.RENTCAST_API_KEY, accept: "application/json" },
    });
    if (!r.ok) {
      status.homeValue = `RentCast HTTP ${r.status}`;
      log(`Home value: HTTP ${r.status}`);
      continue;
    }
    const d = await r.json();
    if (!d.price) {
      status.homeValue = "no estimate for that address";
      continue;
    }
    const history = cur?.address === h.address ? cur.history || [] : [];
    history.push({ d: isoDay(new Date()), value: d.price });
    store[h.id] = { address: h.address, value: d.price, low: d.priceRangeLow ?? null, high: d.priceRangeHigh ?? null, at: new Date().toISOString(), history: history.slice(-60) };
  }
  if (calls) await writeJson("private/fin_property", store);
  log(`Home value: ${calls} lookup${calls === 1 ? "" : "s"}.`);
}

// ---------- run ----------

try {
  await saveStatus();
  if (TASK === "link") await link();
  else if (TASK === "exchange") {
    await exchange();
    await sync();
  } else await sync();
  if (TASK !== "link")
    await homeValues().catch((e) => {
      status.homeValue = "failed";
      log(`Home value failed: ${e.code || e.name}`);
    });
  status.state = status.items.some((i) => !i.ok) ? "partial" : "ok";
} catch (e) {
  status.state = "error";
  status.message = e instanceof PlaidError ? `Plaid: ${e.code}` : e.message;
  log(`Failed: ${status.message}`);
  if (TASK === "link" || TASK === "exchange") await writeFields("private/plaid_link", { state: "error", error: status.message }).catch(() => {});
}
status.finishedAt = new Date().toISOString();
for (const i of status.items) delete i.keepOld;
await saveStatus().catch(() => log("Couldn't save the status."));
log(`Done: ${status.state}.`);
if (status.state === "error") process.exit(1);
