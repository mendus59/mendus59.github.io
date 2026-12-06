// Free market data for the Compensation tab of /admin/finance/ (run by .github/workflows/finance-sync.yml each
// morning, and by the tab's "Update prices & CPI now" button). No API keys and no dependencies.
//
//   CPI-U (CPIAUCNS, all urban consumers, not seasonally adjusted) from FRED's public CSV, with the BLS public API as
//   a fallback, and daily closes for each tracked ticker (Yahoo Finance's public chart data, 10 years).
//
// Reads the tickers from private/fin_comp (stocks[] and each review's sym) and writes private/fin_market:
//   { at, cpi: { series, m: [["YYYY-MM", index]] }, stocks: { SYM: { name, price, priceAt, d: [["YYYY-MM-DD", close]] } } }
// This repo is public, so its logs are too: the log shows only counts, never tickers, prices or anything from fin_comp.

import { createSign } from "node:crypto";

const env = process.env;
const log = (msg) => console.log(msg);

if (!env.FIREBASE_SERVICE_ACCOUNT) {
  log("Market data isn't set up yet (no Firebase service account). Nothing to do.");
  process.exit(0);
}

// ---------- Firestore over REST, as the service account (same as sync.mjs) ----------

const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
const DB = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
let accessToken = null;

async function googleToken() {
  if (accessToken) return accessToken;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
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
async function readJson(path) {
  const s = (await fs("GET", path))?.fields?.json?.stringValue;
  return s ? JSON.parse(s) : null;
}
const writeJson = (path, data) => fs("PATCH", path, { fields: { json: { stringValue: JSON.stringify(data) }, updatedAt: { timestampValue: new Date().toISOString() } } });

// ---------- sources ----------

const UA = { "User-Agent": "Mozilla/5.0 (compatible; personal-dashboard/1.0)" };

async function cpiFromFred() {
  const res = await fetch("https://fred.stlouisfed.org/graph/fredgraph.csv?id=CPIAUCNS&cosd=1990-01-01", { headers: UA });
  if (!res.ok) throw new Error(`FRED HTTP ${res.status}`);
  const m = [];
  for (const line of (await res.text()).split("\n").slice(1)) {
    const [d, v] = line.trim().split(",");
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(+v) && v !== "") m.push([d.slice(0, 7), +v]);
  }
  if (m.length < 24) throw new Error("FRED returned too little CPI data");
  return m;
}

// BLS public API (no key): at most 10 years per request.
async function cpiFromBls() {
  const end = new Date().getUTCFullYear();
  const out = new Map();
  for (let start = end - 19; start <= end; start += 10) {
    const res = await fetch("https://api.bls.gov/publicAPI/v1/timeseries/data/", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...UA },
      body: JSON.stringify({ seriesid: ["CUUR0000SA0"], startyear: String(start), endyear: String(Math.min(end, start + 9)) }),
    });
    const j = await res.json();
    if (j.status !== "REQUEST_SUCCEEDED") throw new Error("BLS refused the request");
    for (const p of j.Results.series[0].data) if (/^M(0[1-9]|1[0-2])$/.test(p.period)) out.set(`${p.year}-${p.period.slice(1)}`, +p.value);
  }
  return [...out].sort((a, b) => a[0].localeCompare(b[0]));
}

async function stock(sym, range = "10y") {
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d&includePrePost=false&events=split`, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const r = (await res.json())?.chart?.result?.[0];
  const ts = r?.timestamp || [];
  const close = r?.indicators?.quote?.[0]?.close || [];
  const off = (r?.meta?.gmtoffset || 0) * 1000;
  const d = [];
  ts.forEach((t, i) => {
    if (close[i] !== null && close[i] !== undefined) d.push([new Date(t * 1000 + off).toISOString().slice(0, 10), Math.round(close[i] * 100) / 100]);
  });
  if (!d.length) throw new Error("no prices");
  const price = r.meta.regularMarketPrice ?? d.at(-1)[1];
  const priceAt = r.meta.regularMarketTime ? new Date(r.meta.regularMarketTime * 1000 + off).toISOString().slice(0, 10) : d.at(-1)[0];
  return { name: r.meta.shortName || r.meta.longName || sym, price, priceAt, d };
}

// ---------- run ----------

const prev = (await readJson("private/fin_market")) || {};
const comp = (await readJson("private/fin_comp")) || {};
const syms = [...new Set([...(comp.stocks || []), ...(comp.reviews || []).map((r) => r.sym)].filter((s) => typeof s === "string").map((s) => s.toUpperCase()))].filter((s) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s));

const out = { at: new Date().toISOString(), cpi: prev.cpi || null, stocks: {} };
let problems = 0;

try {
  out.cpi = { series: "CPIAUCNS", m: await cpiFromFred() };
  log(`CPI: ${out.cpi.m.length} months from FRED.`);
} catch (e) {
  log(`CPI from FRED failed (${e.message}); trying BLS.`);
  try {
    out.cpi = { series: "CUUR0000SA0", m: await cpiFromBls() };
    log(`CPI: ${out.cpi.m.length} months from BLS.`);
  } catch (e2) {
    problems++;
    log(`CPI from BLS failed too (${e2.message}); keeping the last CPI.`);
  }
}

let ok = 0;
for (const s of syms) {
  try {
    out.stocks[s] = await stock(s);
    ok++;
  } catch (e) {
    problems++;
    // Keep yesterday's prices for that ticker rather than dropping it.
    if (prev.stocks?.[s]) out.stocks[s] = prev.stocks[s];
    log(`A ticker failed (${e.message}).`);
  }
}
log(`Stocks: ${ok} of ${syms.length} updated.`);
out.problems = problems;
await writeJson("private/fin_market", out);

// ---------- investment holdings (Investments tab) ----------
// Two years of daily closes for every ticker in private/fin_holdings (held now or traded in the last two years), plus
// the S&P 500 (SPY) to compare against. Crypto uses Yahoo's "BTC-USD" style symbols. → private/fin_prices:
//   { at, p: { SYM: { y: "yahoo symbol", name, d: [["YYYY-MM-DD", close]] } } }
const held = await readJson("private/fin_holdings").catch(() => null);
if (held) {
  const want = new Map([["SPY", "SPY"]]);
  for (const h of [...(held.holdings || []), ...(held.tx || [])]) {
    const s = (h.s || "").toUpperCase();
    if (!s || h.t === "cash" || h.cash || !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(s)) continue;
    const crypto = h.t === "cryptocurrency" || h.i === "coinbase";
    want.set(s, crypto ? `${s}-USD` : s.replace(".", "-"));
  }
  const prevP = (await readJson("private/fin_prices").catch(() => null))?.p || {};
  const p = {};
  let got = 0;
  for (const [s, y] of [...want].slice(0, 80)) {
    try {
      const r = await stock(y, "2y");
      p[s] = { y, name: r.name, d: r.d };
      got++;
    } catch {
      if (prevP[s]) p[s] = prevP[s];
    }
  }
  await writeJson("private/fin_prices", { at: new Date().toISOString(), p });
  log(`Holding prices: ${got} of ${want.size} updated.`);
}
log("Done.");
