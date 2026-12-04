// Free mortgage-rate and economy data for the Refinance tab of /admin/finance/ (run by
// .github/workflows/finance-sync.yml each morning, and by the tab's "Update rates now" button). No API keys, no
// dependencies: every series is a public FRED CSV.
//
//   Mortgage rates: Freddie Mac's weekly survey (PMMS: MORTGAGE30US, MORTGAGE15US) and Optimal Blue's daily locked-rate
//   indexes (OBMMI*: 30-year and 15-year conforming, FHA, VA, USDA, jumbo, and 30-year conforming by credit score and
//   loan-to-value). Economy: 10-year and 2-year Treasury yields, the effective fed funds rate, 5-year breakeven
//   inflation, CPI and unemployment.
//
// Writes private/fin_rates: { at, series: { key: { id, pts: [["YYYY-MM-DD", value]] } }, problems }.
// Daily series keep every day of the last 120 days and one value a week before that, to keep the doc small.
// Nothing personal is read or logged: this repo and its logs are public.

import { createSign } from "node:crypto";

const env = process.env;
const log = (msg) => console.log(msg);

if (!env.FIREBASE_SERVICE_ACCOUNT) {
  log("Rate data isn't set up yet (no Firebase service account). Nothing to do.");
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

// ---------- series ----------

// key: [FRED id, years to keep]. years 0 = latest 120 days only (enough for today's value and a 30-day average).
const CREDIT = { GE740: "740+", B720A739: "720-739", B700A719: "700-719", B680A699: "680-699", LT680: "<680" };
export const SERIES = {
  pmms30: ["MORTGAGE30US", 25],
  pmms15: ["MORTGAGE15US", 25],
  c30: ["OBMMIC30YF", 4],
  c15: ["OBMMIC15YF", 4],
  fha30: ["OBMMIFHA30YF", 4],
  va30: ["OBMMIVA30YF", 4],
  usda30: ["OBMMIUSDA30YF", 4],
  jumbo30: ["OBMMIJUMBO30YF", 4],
  t10: ["DGS10", 25],
  t2: ["DGS2", 6],
  ff: ["DFF", 6],
  be5: ["T5YIE", 6],
  cpi: ["CPIAUCSL", 6],
  unrate: ["UNRATE", 6],
  ...Object.fromEntries(
    Object.keys(CREDIT).flatMap((c) => [
      [`c30_le80_${c}`, [`OBMMIC30YFLVLE80F${c}`, 0]],
      [`c30_gt80_${c}`, [`OBMMIC30YFLVGT80F${c}`, 0]],
    ]),
  ),
};

const UA = { "User-Agent": "Mozilla/5.0 (compatible; personal-dashboard/1.0)" };

async function fred(id) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`, { headers: UA });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const pts = [];
      for (const line of (await res.text()).split("\n").slice(1)) {
        const [d, v] = line.trim().split(",");
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && v !== "" && v !== "." && Number.isFinite(+v)) pts.push([d, +v]);
      }
      if (!pts.length) throw new Error("no data");
      return pts;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw last;
}

// Every point of the last 120 days, and the last point of each week before that, back `years` years.
export function thin(pts, years, today = new Date()) {
  const recent = new Date(today.getTime() - 120 * 864e5).toISOString().slice(0, 10);
  const start = new Date(today.getTime() - years * 365.25 * 864e5).toISOString().slice(0, 10);
  const out = [];
  let lastWeek = null;
  for (const p of pts) {
    if (p[0] >= recent) {
      out.push(p);
      continue;
    }
    if (!years || p[0] < start) continue;
    const t = new Date(`${p[0]}T00:00:00Z`);
    const wk = Math.floor((t.getTime() / 864e5 + 3) / 7); // weeks starting Monday
    if (wk === lastWeek) out[out.length - 1] = p;
    else out.push(p);
    lastWeek = wk;
  }
  return out;
}

// ---------- run ----------

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const prev = (await readJson("private/fin_rates")) || {};
  const out = { at: new Date().toISOString(), series: {}, problems: 0 };
  let ok = 0;
  for (const [key, [id, years]] of Object.entries(SERIES)) {
    try {
      out.series[key] = { id, pts: thin(await fred(id), years) };
      ok++;
    } catch (e) {
      out.problems++;
      if (prev.series?.[key]) out.series[key] = prev.series[key];
      log(`${id} failed (${e.message}); keeping the last copy.`);
    }
  }
  log(`Rates: ${ok} of ${Object.keys(SERIES).length} series updated.`);
  await writeJson("private/fin_rates", out);
  log("Done.");
}
